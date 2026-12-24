/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  BUILTIN_DFY_METADATA,
  BUILTIN_DFY_VOICE_ID,
  builtinDfyVoice,
  type CoverRequest,
  type JobRecord,
  type QQDeliveryFormat,
  type StateRoot,
  type TrackRecord,
} from "../src/core/model.ts";
import { MemoryConfigAccess, StateRepository } from "../src/core/store.ts";
import type { JobQueue } from "../src/jobs/queue.ts";
import { CoverCoordinator } from "../src/pipeline/coordinator.ts";
import { explicitMusicSite } from "../src/sources/configured-site.ts";
import { JsonApiClient } from "../src/sources/json-api.ts";
import { SongSource } from "../src/sources/import.ts";
import type { UploadStore } from "../src/web/uploads.ts";
import {
  WhaleSongActions,
  type BuiltinVoiceInstallAdapter,
  type RuntimeActionAdapter,
  type WebTrainingAdapter,
} from "../src/web/actions.ts";

const LOCAL = { remote: false, signal: new AbortController().signal };
const REMOTE = {
  remote: true,
  address: "http://192.168.10.8:9270/plugins/whale-song/",
  signal: new AbortController().signal,
};

function candidate(id: string, request: CoverRequest, status: JobRecord["status"] = "queued"): JobRecord {
  const now = new Date().toISOString();
  return {
    id,
    createdAt: now,
    updatedAt: now,
    status,
    progress: 0,
    stage: { name: "queued", label: "等待", progress: 0 },
    request,
    voiceId: request.voiceId,
    cancelRequested: false,
  };
}

function harness(options: {
  repo?: StateRepository;
  onEnqueue?: (request: CoverRequest) => JobRecord;
  onImport?: () => Promise<{ id: string; title: string; artist: string; bytes: number; sha256: string; durationSec?: number }>;
  onRetry?: (jobId: string, format?: QQDeliveryFormat) => JobRecord;
} = {}) {
  const repo = options.repo ?? new StateRepository(new MemoryConfigAccess());
  const requests: CoverRequest[] = [];
  const retryCalls: Array<{ jobId: string; format?: QQDeliveryFormat; argc: number }> = [];
  const queue = {
    async enqueue(request: CoverRequest) {
      requests.push(structuredClone(request));
      return options.onEnqueue?.(request) ?? candidate(`00000000-0000-4000-8000-${String(requests.length).padStart(12, "0")}`, request);
    },
    async cancel(jobId: string) {
      return candidate(jobId, {
        voiceId: "source-passthrough",
        outputKind: "voice",
        deliverToQQ: false,
      }, "cancelled");
    },
    async retryDelivery(jobId: string, format?: QQDeliveryFormat) {
      retryCalls.push({
        jobId,
        ...(format ? { format } : {}),
        argc: arguments.length,
      });
      return options.onRetry?.(jobId, format) ?? candidate(jobId, {
          voiceId: "source-passthrough",
          outputKind: "voice",
          deliverToQQ: true,
        }, "delivered");
    },
  } as unknown as JobQueue;
  const coordinator = {
    async importUploadedSong(id: string) {
      return {
        id,
        title: "上传歌曲",
        artist: "",
        bytes: 1024,
        sha256: "c".repeat(64),
      };
    },
  } as unknown as CoverCoordinator;
  const removedUploads: string[] = [];
  const uploads = {
    async remove(id: string) {
      removedUploads.push(id);
    },
  } as unknown as UploadStore;
  return { repo, queue, coordinator, uploads, requests, retryCalls, removedUploads };
}

test("remote state hides host paths and host-only directory writes are denied", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "whale-song-actions-"));
  const h = harness();
  await h.repo.update((state) => {
    state.settings.directories.tools = path.join(root, "tools");
    state.settings.directories.songs = path.join(root, "songs");
    state.settings.directories.exports = path.join(root, "exports");
    state.settings.directories.voices = path.join(root, "voices");
  });
  const actions = new WhaleSongActions({
    repo: h.repo,
    uploads: h.uploads,
    queue: h.queue,
    coordinator: h.coordinator,
    health: async () => ({
      components: [],
      onboardingComplete: true,
      qq: { available: false, voiceApi: false, detail: "offline" },
    }),
  });
  const state = await actions.state(REMOTE);
  assert.equal(state.remote, true);
  assert.deepEqual(state.paths, { tools: "", downloads: "", exports: "", voices: "" });
  assert.equal(JSON.stringify(state).includes(root), false);
  await assert.rejects(
    actions.action("save-config", { pathKey: "downloads", path: path.join(root, "other") }, REMOTE),
    /主机目录/,
  );
});

test("disabled remote search/import and old site settings are rejected", async () => {
  const h = harness();
  const actions = new WhaleSongActions({
    repo: h.repo,
    uploads: h.uploads,
    queue: h.queue,
    coordinator: h.coordinator,
    health: async () => ({
      components: [],
      onboardingComplete: false,
      qq: { available: false, voiceApi: false, detail: "offline" },
    }),
  });
  for (const method of ["search-jbsou", "import-song"]) {
    await assert.rejects(actions.action(method, {}, LOCAL), /不支持|未知|不存在/);
  }
  await assert.rejects(actions.action("save-config", {patch:{siteUrl:"https://example.invalid"}}, LOCAL), /未知字段/);
});

test("music site is off by default; explicit save, search, confirmed import, and clearing are enforced", async () => {
  const h = harness();
  const calls: string[] = [];
  Object.assign(h.coordinator, {
    async searchConfiguredMusicSources(query: string, revision: string) {
      assert.equal(query, "测试曲");
      const site=(await h.repo.read()).settings.musicSite!;
      assert.equal(revision,site.revision);
      calls.push("search");
      return {site,slot:"primary",songs:[{ id: "track", title: "测试曲", artist: "合成示例", downloadUrl: "https://fixture.invalid/media" }]};
    },
    async importConfiguredMusic(song: { id: string }, revision: string) {
      assert.equal(song.id, "track");
      assert.equal(revision, (await h.repo.read()).settings.musicSite?.revision);
      calls.push("download"); return { id: "stored", title: "测试曲" };
    },
  });
  const actions = actionHarness(h.repo, h);
  const q = { query: "测试曲", provider: "qq" };
  const site = "https://library.example.net/";
  await assert.rejects(actions.action("search-music-site", q, LOCAL), /尚未启用/);
  await assert.rejects(actions.action("save-music-site", {url: site, qqFallback:false}, LOCAL), /确认/);
  await assert.rejects(actions.action("save-music-site", {url:site,confirmed:true,qqFallback:false}, {remote:true}), /主机/);
  await assert.rejects(actions.action("save-music-site", {url:"https://www.jbsou.cn",confirmed:true,qqFallback:false}, LOCAL), /不是 OpenSubsonic/);
  assert.deepEqual(calls, []);
  await assert.rejects(actions.action("save-music-site",{url:site,confirmed:true,qqFallback:false},LOCAL), /API Key/);
  const testKey = "fixture-only-key-0123456789";
  await actions.action("save-music-site", {url:site,confirmed:true,qqFallback:false,apiKey:testKey}, LOCAL);
  assert.ok(!JSON.stringify(await h.repo.read()).includes(testKey));
  assert.ok(!JSON.stringify(await actions.state(LOCAL)).includes(testKey));
  await assert.rejects(actions.action("search-music-site", q, {remote:true}), /主机/);
  assert.equal((await actions.state({remote:true})).config.musicSite.url,"");
  assert.equal((await actions.state(LOCAL)).config.musicSite.url,site);
  const { results } = await actions.action("search-music-site", q, LOCAL) as {results:Array<{id:string,downloadUrl?:string}>};
  const resultId = results[0]!.id;
  assert.equal(results[0]!.downloadUrl, undefined);
  await assert.rejects(actions.action("import-music-site", {resultId}, LOCAL), /确认/);
  await actions.action("import-music-site", {resultId,confirmed:true}, LOCAL);
  const next = await actions.action("search-music-site", q, LOCAL) as {results:typeof results};
  await actions.action("save-music-site", {url:null}, LOCAL);
  await assert.rejects(actions.action("import-music-site", {resultId:next.results[0]!.id,confirmed:true}, LOCAL), /重新搜索/);
  await assert.rejects(actions.action("search-music-site", q, LOCAL), /尚未启用/);
  assert.deepEqual(calls, ["search","download","search"]);
  assert.equal((await h.repo.read()).settings.musicSite, undefined);
});

test("combined cover outputs expand into independent requests and keep processing choices", async () => {
  const h = harness();
  await h.repo.update((state) => {
    state.songs.push({
      id: "0000000000000000000000000000000000000000000000000000000000000001",
      title: "夜曲",
      artist: "周杰伦",
      source: "upload",
      sha256: "a".repeat(64),
      durationSec: 180,
      sizeBytes: 100,
      createdAt: new Date().toISOString(),
      localPath: path.join(tmpdir(), "song.mp3"),
    });
  });
  const actions = new WhaleSongActions({
    repo: h.repo,
    uploads: h.uploads,
    queue: h.queue,
    coordinator: h.coordinator,
    health: async () => ({
      components: [],
      onboardingComplete: true,
      qq: { available: false, voiceApi: false, detail: "offline" },
    }),
  });
  await assert.rejects(
    actions.action(
      "start-cover",
      {
        songId: "0000000000000000000000000000000000000000000000000000000000000001",
        voiceId: "source-passthrough",
        outputs: { full: true },
      },
      LOCAL,
    ),
    /原声伴唱已停用/,
  );
  await h.repo.update((state) => {
    state.voices.find((voice) => voice.id === BUILTIN_DFY_VOICE_ID)!.status = "ready";
  });
  await actions.action("save-config", { patch: { effects: { leadGain: 1.12, roomDb: -33 } } }, LOCAL);
  await assert.rejects(actions.action("save-config", { patch: { effects: { leadGain: 9 } } }, LOCAL), /范围/);
  await actions.action(
    "start-cover",
    {
      songId: "0000000000000000000000000000000000000000000000000000000000000001",
      voiceId: BUILTIN_DFY_VOICE_ID,
      outputs: { full: true, clip: true, voice: true },
      clip: { startSec: 12, seconds: 45 },
      voice: { mode: "clip", seconds: 300 },
      processing: {
        vocalMode: "main_only",
        effects: { roomDb: -50, stereo: false },
        pitch: 3,
        keepHarmony: false,
        eqDeblur: true,
        loudnessMatch: false,
        instrumental: false,
      },
    },
    LOCAL,
  );
  assert.deepEqual(h.requests.map((request) => request.outputKind), ["full", "clip", "voice"]);
  assert.equal(h.requests[1]?.clipStartSec, 12);
  assert.equal(h.requests[1]?.clipDurationSec, 45);
  assert.equal(h.requests[2]?.clipDurationSec, 300);
  assert.ok(h.requests.every((request) => request.instrumental === false && request.deliverToQQ === false));
  assert.ok(h.requests.every(r => r.effects?.leadGain === 1.12 && r.effects.roomDb === -50 && !r.effects.stereo));
  assert.equal((await h.repo.read()).settings.effects.roomDb, -33);
});

test("training and runtime adapters receive host-selected directories and bounded inputs", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "whale-song-actions-runtime-"));
  const tools = path.join(root, "tools");
  const downloads = path.join(root, "downloads");
  const exports = path.join(root, "exports");
  const voices = path.join(root, "voices");
  const h = harness();
  await h.repo.update((state) => {
    state.settings.directories.tools = tools;
    state.settings.directories.songs = downloads;
    state.settings.directories.exports = exports;
    state.settings.directories.voices = voices;
  });
  let trainingInput: unknown;
  const training: WebTrainingAdapter = {
    async start(input) {
      trainingInput = input;
      return { accepted: true };
    },
    async cancel() {
      return { cancelled: true };
    },
    async resume() {
      return { resumed: true };
    },
    async listJobs() {
      return [];
    },
    async estimate() {
      return { minutesFor100Steps: 12, measured: false };
    },
  };
  let runtimeInput: unknown;
  const runtime: RuntimeActionAdapter = {
    async prepare(input) {
      runtimeInput = input;
      return { prepared: true };
    },
  };
  const actions = new WhaleSongActions({
    repo: h.repo,
    uploads: h.uploads,
    queue: h.queue,
    coordinator: h.coordinator,
    training,
    runtime,
    health: async () => ({
      components: [],
      onboardingComplete: true,
      qq: { available: false, voiceApi: false, detail: "offline" },
    }),
  });
  await actions.action(
    "start-training",
    {
      name: "海盐",
      steps: 1800,
      uploadIds: ["00000000-0000-4000-8000-000000000010"],
      collectionId: "batch-0001",
      outputDirectory: exports,
    },
    LOCAL,
  );
  assert.deepEqual(trainingInput, {
    name: "海盐",
    steps: 1800,
    uploadIds: ["00000000-0000-4000-8000-000000000010"],
    collectionId: "batch-0001",
    outputDirectory: voices,
  });
  for (const invalidSteps of [499, 5001]) {
    await assert.rejects(
      actions.action(
        "start-training",
        {
          name: `无效步数 ${invalidSteps}`,
          steps: invalidSteps,
          uploadIds: ["00000000-0000-4000-8000-000000000010"],
          collectionId: "batch-0001",
          outputDirectory: exports,
        },
        LOCAL,
      ),
      /训练步数/,
    );
  }
  await actions.action(
    "start-training",
    {
      name: "高质量",
      steps: 5000,
      uploadIds: ["00000000-0000-4000-8000-000000000010"],
      collectionId: "batch-0001",
      outputDirectory: exports,
    },
    LOCAL,
  );
  assert.equal(
    (trainingInput as { steps: number }).steps,
    5000,
  );
  await actions.action(
    "prepare-runtime",
    { components: ["ffmpeg", "python"], mode: "repair" },
    LOCAL,
  );
  assert.deepEqual(runtimeInput, {
    components: ["ffmpeg", "python"],
    directory: tools,
    downloadDirectory: downloads,
    mode: "repair",
  });
  await assert.rejects(
    actions.action("prepare-runtime", { components: ["ffmpeg"] }, REMOTE),
    /主机页面/,
  );
});

test("import-voice delegates through the protected upload flow and redacts model paths", async () => {
  const h = harness();
  let received: Record<string, unknown> | undefined;
  const actions = new WhaleSongActions({
    repo: h.repo,
    uploads: h.uploads,
    queue: h.queue,
    coordinator: h.coordinator,
    voiceImports: {
      async importVoice(payload, signal) {
        received = structuredClone(payload);
        assert.equal(signal?.aborted, false);
        return {
          id: "voice-import-0001",
          name: "本机音色",
          kind: "custom-rvc",
          origin: "imported",
          status: "ready",
          stepCount: null,
          sourceDurationSec: null,
          clipCount: null,
          estimatedMinutes: null,
          createdAt: "2026-12-18T00:00:00.000Z",
          updatedAt: "2026-12-18T00:00:00.000Z",
          storageRoot: "/private/voices",
          modelPath: "/private/voices/model.pth",
          indexPath: "/private/voices/voice.index",
        };
      },
    },
    health: async () => ({
      components: [],
      onboardingComplete: true,
      qq: { available: false, voiceApi: false, detail: "offline" },
    }),
  });
  const imported = await actions.action(
    "import-voice",
    {
      name: "本机音色",
      modelUploadId: "00000000-0000-4000-8000-000000000020",
      indexUploadId: "00000000-0000-4000-8000-000000000021",
    },
    LOCAL,
  );
  assert.deepEqual(received, {
    name: "本机音色",
    modelUploadId: "00000000-0000-4000-8000-000000000020",
    indexUploadId: "00000000-0000-4000-8000-000000000021",
  });
  assert.equal(JSON.stringify(imported).includes("/private/"), false);
  assert.equal((imported as { origin: string }).origin, "imported");
});

test("cover submissions mark built-in RVC voices as RVC rather than passthrough", async () => {
  const h = harness();
  await h.repo.update((state) => {
    const builtinIndex = state.voices.findIndex(
      (voice) => voice.id === BUILTIN_DFY_VOICE_ID,
    );
    state.voices[builtinIndex] = builtinDfyVoice(
      "2026-12-18T00:00:00.000Z",
      { storageRoot: path.join(tmpdir(), "whale-song-actions-dfy") },
    );
    state.songs.push({
      id: "0000000000000000000000000000000000000000000000000000000000000002",
      title: "海风",
      artist: "",
      source: "upload",
      sha256: "e".repeat(64),
      durationSec: 120,
      sizeBytes: 100,
      createdAt: new Date().toISOString(),
      localPath: path.join(tmpdir(), "song.mp3"),
    });
  });
  const actions = new WhaleSongActions({
    repo: h.repo,
    uploads: h.uploads,
    queue: h.queue,
    coordinator: h.coordinator,
    health: async () => ({
      components: [],
      onboardingComplete: true,
      qq: { available: false, voiceApi: false, detail: "offline" },
    }),
  });
  await actions.action(
    "start-cover",
    {
      songId: "0000000000000000000000000000000000000000000000000000000000000002",
      voiceId: BUILTIN_DFY_VOICE_ID,
      outputs: { clip: true },
      clip: { startSec: 0, seconds: 20 },
      processing: { pitch: 0 },
    },
    LOCAL,
  );
  assert.equal(h.requests[0]?.voiceId, BUILTIN_DFY_VOICE_ID);
  assert.equal(h.requests[0]?.voiceMode, "rvc");
});

test("install-builtin-voice runs on the host with fixed input and returns a redacted voice", async () => {
  const h = harness();
  const storageRoot = path.join(tmpdir(), "whale-song-actions-builtin-install");
  const installed = builtinDfyVoice("2026-12-20T01:02:03.000Z", {
    storageRoot,
  });
  const installCalls: unknown[][] = [];
  const installer = {
    async install(...args: unknown[]) {
      installCalls.push(args);
      return installed;
    },
  } as BuiltinVoiceInstallAdapter;
  const actions = new WhaleSongActions({
    repo: h.repo,
    uploads: h.uploads,
    queue: h.queue,
    coordinator: h.coordinator,
    builtinVoiceInstaller: installer,
    health: async () => ({
      components: [],
      onboardingComplete: true,
      qq: { available: false, voiceApi: false, fileApi: false, detail: "offline" },
    }),
  });

  const result = await actions.action(
    "install-builtin-voice",
    {},
    LOCAL,
  );

  assert.equal(installCalls.length, 1);
  assert.deepEqual(installCalls[0], [LOCAL.signal]);
  assert.equal((result as { id: string }).id, BUILTIN_DFY_VOICE_ID);
  assert.equal((result as { status: string }).status, "ready");
  const serialised = JSON.stringify(result);
  assert.equal(serialised.includes(storageRoot), false);
  for (const key of ["storageRoot", "modelPath", "indexPath", "previewPath"]) {
    assert.equal(key in (result as Record<string, unknown>), false);
  }
});

test("install-builtin-voice rejects download, directory and storage payload injection", async () => {
  const h = harness();
  let installs = 0;
  const actions = new WhaleSongActions({
    repo: h.repo,
    uploads: h.uploads,
    queue: h.queue,
    coordinator: h.coordinator,
    builtinVoiceInstaller: {
      async install() {
        installs += 1;
        return builtinDfyVoice("2026-12-20T01:02:03.000Z", {
          storageRoot: path.join(tmpdir(), "whale-song-actions-injected-dfy"),
        });
      },
    },
    health: async () => ({
      components: [],
      onboardingComplete: true,
      qq: { available: false, voiceApi: false, fileApi: false, detail: "offline" },
    }),
  });

  for (const payload of [
    { url: "https://evil.example/model.pth" },
    { modelUrl: "https://evil.example/index.bin" },
    { directory: path.join(tmpdir(), "attacker-selected-directory") },
    { storageRoot: "C:\\private\\outside" },
    { command: "ignored" },
  ]) {
    await assert.rejects(
      actions.action("install-builtin-voice", payload, LOCAL),
      /不接受下载地址、安装目录或其他参数/,
    );
  }
  assert.equal(installs, 0);
});

test("install-builtin-voice rejects remote sessions before any host download", async () => {
  const h = harness();
  let installs = 0;
  const actions = new WhaleSongActions({
    repo: h.repo,
    uploads: h.uploads,
    queue: h.queue,
    coordinator: h.coordinator,
    builtinVoiceInstaller: {
      async install() {
        installs += 1;
        return builtinDfyVoice("2026-12-20T01:02:03.000Z", {
          storageRoot: path.join(tmpdir(), "whale-song-actions-remote-dfy"),
        });
      },
    },
    health: async () => ({
      components: [],
      onboardingComplete: true,
      qq: { available: false, voiceApi: false, fileApi: false, detail: "offline" },
    }),
  });

  await assert.rejects(
    actions.action(
      "install-builtin-voice",
      {
        url: "https://evil.example/model.pth",
        directory: "C:\\private\\outside",
      },
      REMOTE,
    ),
    /只能在主机页面下载并安装/,
  );
  assert.equal(installs, 0);
});

test("install-builtin-voice fails clearly when the host installer is unavailable", async () => {
  const h = harness();
  const actions = new WhaleSongActions({
    repo: h.repo,
    uploads: h.uploads,
    queue: h.queue,
    coordinator: h.coordinator,
    health: async () => ({
      components: [],
      onboardingComplete: true,
      qq: { available: false, voiceApi: false, fileApi: false, detail: "offline" },
    }),
  });
  await assert.rejects(
    actions.action("install-builtin-voice", {}, LOCAL),
    /内置大肥鱼音色安装服务尚未就绪/,
  );
});

test("detect-external-voice detects mounted builtin voice from engine and persists externalMountId (even remote)", async () => {
  const access = new MemoryConfigAccess();
  const repo = new StateRepository(access);
  const h = harness({ repo });
  let calls = 0;
  const mounted = {
    id: "dfy",
    name: "dfy",
    model: {
      filename: "yu01.pth",
      sizeBytes: BUILTIN_DFY_METADATA.modelSizeBytes,
      sha256: BUILTIN_DFY_METADATA.modelSha256,
    },
    index: {
      filename: "yu01_added_IVF902_Flat_nprobe_4_yu01_v2.index",
      sizeBytes: BUILTIN_DFY_METADATA.indexSizeBytes,
      sha256: BUILTIN_DFY_METADATA.indexSha256,
    },
  };
  const actions = new WhaleSongActions({
    repo,
    uploads: h.uploads,
    queue: h.queue,
    coordinator: h.coordinator,
    externalEngine: {
      async withMountedVoices(apply: (voices: typeof mounted[], id: string) => Promise<unknown>) {
        calls += 1;
        return apply([mounted], "config-voice-1");
      },
    } as any,
    health: async () => ({
      components: [],
      onboardingComplete: true,
      qq: { available: false, voiceApi: false, fileApi: false, detail: "offline" },
    }),
  });
  const result = (await actions.action("detect-external-voice", {}, REMOTE)) as Record<string, any>;
  assert.equal(calls, 1);
  assert.equal(result.id, BUILTIN_DFY_VOICE_ID);
  assert.equal(result.status, "ready");
  assert.equal(result.externalMountId, "dfy");
  assert.equal("externalMountConfigId" in result, false);
  for (const key of ["storageRoot", "modelPath", "indexPath", "previewPath"]) {
    assert.equal(key in result, false);
  }
  const reloaded = new StateRepository(access);
  const state = await reloaded.read();
  const voice = state.voices.find((item) => item.id === BUILTIN_DFY_VOICE_ID)!;
  assert.equal(voice.status, "ready");
  assert.equal(voice.externalMountId, "dfy");
  assert.equal(voice.externalMountConfigId, "config-voice-1");
  assert.equal(voice.storageRoot, undefined);
  assert.equal(state.settings.defaultVoiceId, BUILTIN_DFY_VOICE_ID);

  // Hash mismatch or missing adapter rejects clearly.
  const mismatch = new WhaleSongActions({
    repo: harness().repo,
    uploads: h.uploads,
    queue: h.queue,
    coordinator: h.coordinator,
    externalEngine: {
      async withMountedVoices(apply: (voices: typeof mounted[], id: string) => Promise<unknown>) {
        return apply([{ ...mounted, model: { ...mounted.model, sha256: "0".repeat(64) } }], "config-voice-1");
      },
    } as any,
    health: async () => ({
      components: [],
      onboardingComplete: true,
      qq: { available: false, voiceApi: false, fileApi: false, detail: "offline" },
    }),
  });
  await assert.rejects(
    mismatch.action("detect-external-voice", {}, LOCAL),
    /未检测到大肥鱼声线/,
  );
  const without = new WhaleSongActions({
    repo: harness().repo,
    uploads: h.uploads,
    queue: h.queue,
    coordinator: h.coordinator,
    health: async () => ({
      components: [],
      onboardingComplete: true,
      qq: { available: false, voiceApi: false, fileApi: false, detail: "offline" },
    }),
  });
  await assert.rejects(
    without.action("detect-external-voice", {}, LOCAL),
    /外部引擎服务尚未就绪/,
  );
});

test("send-track file validates live capability and ignores a client-supplied action ID", async (t) => {
  const h = harness();
  const trackId = "00000000-0000-4000-8000-000000000041";
  const now = "2026-12-18T00:00:00.000Z";
  const root = await mkdtemp(path.join(tmpdir(), "whale-song-actions-file-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const mp3Bytes = Buffer.from("ID3-send-track-action-file");
  const mp3Path = path.join(root, "song.mp3");
  await writeFile(mp3Path, mp3Bytes);
  await h.repo.update((state) => {
    state.settings.directories.exports = root;
    state.tracks.push({
      id: trackId,
      title: "夜航",
      artist: "阿澈",
      songId: "song-1",
      voiceId: "source-passthrough",
      voiceName: "原声伴唱",
      outputKind: "full",
      rangeStartSec: 0,
      rangeDurationSec: 120,
      durationSec: 120,
      format: "wav",
      mimeType: "audio/wav",
      sizeBytes: 4096,
      sha256: "a".repeat(64),
      createdAt: now,
      filePath: path.join(root, "song.wav"),
      mp3Path,
      mp3SizeBytes: mp3Bytes.length,
      mp3Sha256: createHash("sha256").update(mp3Bytes).digest("hex"),
      recipe: {},
      delivery: {
        state: "sent",
        actionId: `whale-song:${trackId}:voice`,
        fileSha256: "a".repeat(64),
        format: "voice",
        updatedAt: now,
      },
      deliveries: {
        voice: {
          state: "sent",
          actionId: `whale-song:${trackId}:voice`,
          fileSha256: "a".repeat(64),
          format: "voice",
          updatedAt: now,
        },
      },
    });
    state.jobs.push({
      id: trackId,
      createdAt: now,
      updatedAt: now,
      status: "delivered",
      progress: 100,
      stage: { name: "done", label: "完成", progress: 100 },
      request: {
        songId: "song-1",
        outputKind: "full",
        voiceId: "source-passthrough",
        deliverToQQ: true,
        deliveryFormat: "voice",
        qqTarget: {
          channel: "qq",
          account: "robot",
          peer: "direct:123456",
          sender: "123456",
          sessionId: "session-1",
        },
      },
      voiceId: "source-passthrough",
      trackId,
      cancelRequested: false,
    });
  });
  let refreshed: boolean | undefined;
  const actions = new WhaleSongActions({
    repo: h.repo,
    uploads: h.uploads,
    queue: h.queue,
    coordinator: h.coordinator,
    health: async (force) => {
      refreshed = force;
      return {
        components: [],
        onboardingComplete: true,
        qq: {
          available: true,
          voiceApi: true,
          fileApi: true,
          detail: "ready",
        },
      };
    },
  });
  await actions.action(
    "send-track",
    {
      trackId,
      format: "file",
      actionId: "client-random-action-id",
    },
    LOCAL,
  );
  assert.equal(refreshed, true);
  assert.deepEqual(h.retryCalls, [{ jobId: trackId, format: "file", argc: 2 }]);
  assert.equal(JSON.stringify(h.retryCalls).includes("client-random"), false);
});

test("send-track file blocks v0.31, absent metadata, missing files and untrusted paths before queuing", async (t) => {
  const h = harness();
  const trackId = "00000000-0000-4000-8000-000000000042";
  const now = "2026-12-18T00:00:00.000Z";
  const root = await mkdtemp(path.join(tmpdir(), "whale-song-actions-missing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await h.repo.update((state) => {
    state.settings.directories.exports = root;
    state.tracks.push({
      id: trackId,
      title: "夜航",
      artist: "",
      songId: null,
      voiceId: "source-passthrough",
      voiceName: "原声伴唱",
      outputKind: "full",
      rangeStartSec: 0,
      rangeDurationSec: 60,
      durationSec: 60,
      format: "wav",
      mimeType: "audio/wav",
      sizeBytes: 1024,
      sha256: "a".repeat(64),
      createdAt: now,
      filePath: path.join(tmpdir(), "song.wav"),
      recipe: {},
      delivery: {
        state: "not_requested",
        actionId: "not-requested",
        fileSha256: "a".repeat(64),
        format: "voice",
        updatedAt: now,
      },
    });
    state.jobs.push({
      id: trackId,
      createdAt: now,
      updatedAt: now,
      status: "ready",
      progress: 100,
      stage: { name: "done", label: "完成", progress: 100 },
      request: {
        outputKind: "full",
        voiceId: "source-passthrough",
        deliverToQQ: true,
        qqTarget: {
          channel: "qq",
          account: "robot",
          peer: "direct:123456",
          sender: "123456",
          sessionId: "session-1",
        },
      },
      voiceId: "source-passthrough",
      trackId,
      cancelRequested: false,
    });
  });
  let fileApi = false;
  const actions = new WhaleSongActions({
    repo: h.repo,
    uploads: h.uploads,
    queue: h.queue,
    coordinator: h.coordinator,
    health: async () => ({
      components: [],
      onboardingComplete: true,
      qq: { available: true, voiceApi: true, fileApi, detail: "ready" },
    }),
  });
  await assert.rejects(
    actions.action("send-track", { trackId, format: "file" }, LOCAL),
    /0\.32\.0/,
  );
  fileApi = true;
  await assert.rejects(
    actions.action("send-track", { trackId, format: "file" }, LOCAL),
    /MP3/,
  );
  const mp3Metadata = {
    mp3SizeBytes: 64,
    mp3Sha256: "b".repeat(64),
  };
  await h.repo.update((state) => {
    const saved = state.tracks.find((entry) => entry.id === trackId)!;
    saved.mp3Path = path.join(root, "missing.mp3");
    saved.mp3SizeBytes = mp3Metadata.mp3SizeBytes;
    saved.mp3Sha256 = mp3Metadata.mp3Sha256;
  });
  await assert.rejects(
    actions.action("send-track", { trackId, format: "file" }, LOCAL),
    (error: unknown) => {
      assert.match(String(error), /不存在|无法访问/);
      assert.equal(String(error).includes(root), false);
      return true;
    },
  );
  await h.repo.update((state) => {
    const saved = state.tracks.find((entry) => entry.id === trackId)!;
    saved.mp3Path = path.join(tmpdir(), "outside-export-root.mp3");
  });
  await assert.rejects(
    actions.action("send-track", { trackId, format: "file" }, LOCAL),
    (error: unknown) => {
      assert.match(String(error), /受信任的成品导出目录/);
      assert.equal(String(error).includes(root), false);
      return true;
    },
  );
  assert.equal(h.retryCalls.length, 0);
});

test("retry-delivery forwards an explicit format and rejects unknown formats", async () => {
  const h = harness();
  const jobId = "00000000-0000-4000-8000-000000000043";
  const actions = new WhaleSongActions({
    repo: h.repo,
    uploads: h.uploads,
    queue: h.queue,
    coordinator: h.coordinator,
    health: async () => ({
      components: [],
      onboardingComplete: false,
      qq: { available: false, voiceApi: false, fileApi: false, detail: "offline" },
    }),
  });
  await actions.action("retry-delivery", { jobId, format: "file" }, LOCAL);
  assert.deepEqual(h.retryCalls, [{ jobId, format: "file", argc: 2 }]);
  await assert.rejects(
    actions.action("retry-delivery", { jobId, format: "email" }, LOCAL),
    /voice 或 file/,
  );
});

async function trackFixture(
  exportsRoot: string,
  id: string,
  bytes = {
    wav: Buffer.from("RIFF-whale-song-delete-wav"),
    mp3: Buffer.from("ID3-whale-song-delete-mp3"),
  },
) {
  const directory = path.join(exportsRoot, id);
  await mkdir(directory, { recursive: true });
  const filePath = path.join(directory, "final.wav");
  const mp3Path = path.join(directory, "final.mp3");
  await Promise.all([writeFile(filePath, bytes.wav), writeFile(mp3Path, bytes.mp3)]);
  const sha = (value: Buffer) => createHash("sha256").update(value).digest("hex");
  const track: TrackRecord = {
    id,
    title: "可删除成品",
    artist: "测试歌手",
    songId: "song-delete-1",
    voiceId: BUILTIN_DFY_VOICE_ID,
    voiceName: "大肥鱼",
    outputKind: "full",
    rangeStartSec: 0,
    rangeDurationSec: 30,
    durationSec: 30,
    format: "wav",
    mimeType: "audio/wav",
    sizeBytes: bytes.wav.length,
    sha256: sha(bytes.wav),
    createdAt: "2026-12-18T00:00:00.000Z",
    filePath,
    mp3Path,
    mp3SizeBytes: bytes.mp3.length,
    mp3Sha256: sha(bytes.mp3),
    recipe: {},
    delivery: {
      state: "not_requested",
      actionId: "not-requested",
      fileSha256: sha(bytes.wav),
      format: "voice",
      updatedAt: "2026-12-18T00:00:00.000Z",
    },
    deliveries: {
      voice: {
        state: "not_requested",
        actionId: "not-requested",
        fileSha256: sha(bytes.wav),
        format: "voice",
        updatedAt: "2026-12-18T00:00:00.000Z",
      },
    },
  };
  return { directory, filePath, mp3Path, bytes, track };
}

function actionHarness(repo: StateRepository, h: ReturnType<typeof harness>) {
  return new WhaleSongActions({
    repo,
    uploads: h.uploads,
    queue: h.queue,
    coordinator: h.coordinator,
    health: async () => ({
      components: [],
      onboardingComplete: true,
      qq: { available: false, voiceApi: false, fileApi: false, detail: "offline" },
    }),
  });
}

test("delete-track removes only the verified published artifact and its library references", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "whale-song-delete-track-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const exportsRoot = path.join(root, "exports");
  const trackId = "00000000-0000-4000-8000-000000000051";
  const fixture = await trackFixture(exportsRoot, trackId);
  const h = harness();
  await h.repo.update((state) => {
    state.settings.directories.exports = exportsRoot;
    state.songs.push({
      id: "song-delete-1",
      title: "原曲",
      artist: "测试歌手",
      source: "upload",
      sha256: "d".repeat(64),
      durationSec: 30,
      sizeBytes: 128,
      createdAt: "2026-12-18T00:00:00.000Z",
      localPath: path.join(root, "source.wav"),
    });
    state.tracks.push(fixture.track);
    state.playlists.push({
      id: "playlist-delete-1",
      name: "待删除",
      trackIds: [trackId, "other-track"],
      createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-18T00:00:00.000Z",
    });
    state.jobs.push({
      id: trackId,
      createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-18T00:00:00.000Z",
      status: "ready",
      progress: 100,
      stage: { name: "exported", label: "成品已生成", progress: 100 },
      request: {
        outputKind: "full",
        voiceId: BUILTIN_DFY_VOICE_ID,
        deliverToQQ: false,
      },
      voiceId: BUILTIN_DFY_VOICE_ID,
      trackId,
      cancelRequested: false,
    });
  });
  const actions = actionHarness(h.repo, h);
  const result = await actions.action("delete-track", { trackId }, LOCAL);
  assert.deepEqual(result, {
    deleted: true,
    trackId,
    filesRemoved: true,
    removedFromPlaylists: 1,
  });
  const state = await h.repo.read();
  assert.equal(state.tracks.length, 0);
  assert.deepEqual(state.playlists[0]?.trackIds, ["other-track"]);
  assert.equal(state.songs[0]?.id, "song-delete-1");
  assert.equal(state.jobs[0]?.trackId, trackId);
  await assert.rejects(stat(fixture.directory), { code: "ENOENT" });
});

test("delete-track removes stale cache aliases and preserves audio until the last reference", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "whale-song-shared-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const h = harness();
  const actions = actionHarness(h.repo, h);
  const owner = await trackFixture(root, "00000000-0000-4000-8000-000000000031");
  const alias = { ...owner.track, id: "00000000-0000-4000-8000-000000000032", recipe: { cacheReused: true } };
  await h.repo.update((state) => {
    state.settings.directories.exports = root;
    state.tracks.push(owner.track, alias);
  });
  await actions.action("delete-track", { trackId: owner.track.id }, LOCAL);
  assert.equal((await stat(owner.filePath)).size, owner.bytes.wav.length);
  await actions.action("delete-track", { trackId: alias.id }, LOCAL);
  await assert.rejects(stat(owner.directory), { code: "ENOENT" });
  await h.repo.update((state) => { state.tracks.push(structuredClone(alias)); });
  await actions.action("delete-track", { trackId: alias.id }, LOCAL);
  assert.equal((await h.repo.read()).tracks.length, 0);
});

test("delete-track rejects forged paths, changed files, extra files and missing IDs", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "whale-song-delete-safe-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const exportsRoot = path.join(root, "exports");
  const trackId = "00000000-0000-4000-8000-000000000052";
  const fixture = await trackFixture(exportsRoot, trackId);
  const outsideDirectory = path.join(root, "outside", trackId);
  const outsideFile = path.join(outsideDirectory, "final.wav");
  await mkdir(outsideDirectory, { recursive: true });
  await writeFile(outsideFile, fixture.bytes.wav);
  const h = harness();
  await h.repo.update((state) => {
    state.settings.directories.exports = exportsRoot;
    state.tracks.push({ ...fixture.track, filePath: outsideFile });
  });
  const actions = actionHarness(h.repo, h);

  await assert.rejects(
    actions.action("delete-track", { trackId }, LOCAL),
    /导出目录|成品路径/,
  );
  assert.deepEqual(await readFile(outsideFile), fixture.bytes.wav);

  await h.repo.update((state) => {
    state.tracks[0]!.filePath = fixture.filePath;
  });
  await writeFile(fixture.filePath, Buffer.from("changed"));
  await assert.rejects(
    actions.action("delete-track", { trackId }, LOCAL),
    /大小与生成记录不一致/,
  );
  assert.equal((await h.repo.read()).tracks.length, 1);
  assert.ok(await stat(fixture.directory));

  await writeFile(fixture.filePath, fixture.bytes.wav);
  await writeFile(path.join(fixture.directory, "notes.txt"), "keep me");
  await assert.rejects(
    actions.action("delete-track", { trackId }, LOCAL),
    /附加文件/,
  );
  assert.equal((await h.repo.read()).tracks.length, 1);

  await assert.rejects(
    actions.action(
      "delete-track",
      { trackId: "00000000-0000-4000-8000-000000000099" },
      LOCAL,
    ),
    /找不到这首歌的成品/,
  );
  await assert.rejects(
    actions.action("delete-track", { trackId: "../escape" }, LOCAL),
    /成品 ID 无效/,
  );
});

test("delete-track refuses a symbolic link or junction at the artifact directory", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "whale-song-delete-link-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const exportsRoot = path.join(root, "exports");
  const trackId = "00000000-0000-4000-8000-000000000055";
  const victim = path.join(root, "victim");
  const victimFixture = await trackFixture(victim, "payload");
  const linkedDirectory = path.join(exportsRoot, trackId);
  await mkdir(exportsRoot, { recursive: true });
  try {
    await symlink(
      path.dirname(victimFixture.filePath),
      linkedDirectory,
      process.platform === "win32" ? "junction" : "dir",
    );
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      ["EPERM", "EACCES", "ENOTSUP"].includes(String(error.code))
    ) {
      t.skip("当前系统权限不允许创建目录链接。");
      return;
    }
    throw error;
  }
  const h = harness();
  await h.repo.update((state) => {
    state.settings.directories.exports = exportsRoot;
    state.tracks.push({
      ...victimFixture.track,
      id: trackId,
      filePath: path.join(linkedDirectory, "final.wav"),
      mp3Path: path.join(linkedDirectory, "final.mp3"),
    });
  });
  const actions = actionHarness(h.repo, h);
  await assert.rejects(
    actions.action("delete-track", { trackId }, LOCAL),
    /符号链接/,
  );
  assert.deepEqual(await readFile(victimFixture.filePath), victimFixture.bytes.wav);
  assert.deepEqual(await readFile(victimFixture.mp3Path), victimFixture.bytes.mp3);
  assert.equal((await h.repo.read()).tracks.length, 1);
});

test("delete-track blocks active, pending, uncertain and queue-busy deliveries", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "whale-song-delete-active-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const exportsRoot = path.join(root, "exports");
  const trackId = "00000000-0000-4000-8000-000000000053";
  const fixture = await trackFixture(exportsRoot, trackId);
  const h = harness();
  await h.repo.update((state) => {
    state.settings.directories.exports = exportsRoot;
    state.tracks.push(fixture.track);
    state.jobs.push({
      id: trackId,
      createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-18T00:00:00.000Z",
      status: "delivering",
      progress: 100,
      stage: { name: "deliver", label: "正在发送", progress: 100 },
      request: {
        outputKind: "full",
        voiceId: BUILTIN_DFY_VOICE_ID,
        deliverToQQ: true,
      },
      voiceId: BUILTIN_DFY_VOICE_ID,
      trackId,
      cancelRequested: false,
    });
  });
  const actions = actionHarness(h.repo, h);
  await assert.rejects(
    actions.action("delete-track", { trackId }, LOCAL),
    /正在处理或发送/,
  );

  await h.repo.update((state) => {
    const job = state.jobs[0]!;
    job.status = "ready";
    job.delivery = {
      state: "pending",
      actionId: `whale-song:${trackId}:voice`,
      fileSha256: fixture.track.sha256,
      format: "voice",
      updatedAt: "2026-12-18T00:00:00.000Z",
    };
  });
  await assert.rejects(
    actions.action("delete-track", { trackId }, LOCAL),
    /等待发送/,
  );

  await h.repo.update((state) => {
    state.jobs[0]!.delivery!.state = "uncertain";
  });
  await assert.rejects(
    actions.action("delete-track", { trackId }, LOCAL),
    /结果尚未确认/,
  );

  await h.repo.update((state) => {
    const job = state.jobs[0]!;
    job.status = "delivered";
    job.delivery!.state = "sent";
  });
  (h.queue as JobQueue & { isBusy: (jobId: string) => boolean }).isBusy = () => true;
  await assert.rejects(
    actions.action("delete-track", { trackId }, LOCAL),
    /正在处理或发送/,
  );
  assert.equal((await h.repo.read()).tracks.length, 1);
  assert.ok(await stat(fixture.filePath));
});

test("delete-track restores the artifact directory when saving state fails", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "whale-song-delete-rollback-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const exportsRoot = path.join(root, "exports");
  const trackId = "00000000-0000-4000-8000-000000000054";
  const fixture = await trackFixture(exportsRoot, trackId);
  class FailingAccess extends MemoryConfigAccess {
    failSaves = false;
    override async save<T>(file: string, value: T): Promise<void> {
      if (this.failSaves) throw new Error("simulated save failure");
      await super.save(file, value);
    }
  }
  const access = new FailingAccess();
  const repo = new StateRepository(access);
  const h = harness({ repo });
  await repo.update((state) => {
    state.settings.directories.exports = exportsRoot;
    state.tracks.push(fixture.track);
  });
  access.failSaves = true;
  const actions = actionHarness(repo, h);
  await assert.rejects(
    actions.action("delete-track", { trackId }, LOCAL),
    /删除成品失败：simulated save failure/,
  );
  const state = await repo.read();
  assert.equal(state.tracks[0]?.id, trackId);
  assert.ok(await stat(fixture.filePath));
  assert.deepEqual(await readdir(exportsRoot), [trackId]);
});

test("generic API action requires separate authority, keeps profiles host-only, and never persists Bearer secrets", async()=>{
  const h=harness();
  const accepted:string[]=[];
  Object.assign(h.coordinator, {
    setMusicCredential(_revision:string,_url:string,key:string){accepted.push(key);},
    configuredMusicReady(){return true;},
    canReuseMusicCredential(){return false;},
    async searchConfiguredMusicSources(){throw new Error("do not connect during save");},
  });
  const actions=actionHarness(h.repo,h);
  const profile={version:1,name:"Owned application source",documentationUrl:"https://fixture.example.net/docs",
    auth:"bearer",search:{method:"GET",path:"/api/search",queryParam:"q",itemsPointer:"/songs",
      fields:{id:"/id",title:"/title",artist:"/artist",downloadAllowed:"/allowed"}},
    download:{method:"GET",path:"/api/{id}/download"}};
  const secret="private-fixture-token-012345";
  const config={mode:"json-api",url:"https://fixture.example.net/",confirmed:true,qqFallback:false,
    studioLyricsConsent:false,apiProfile:JSON.stringify(profile),apiKey:secret};
  await assert.rejects(actions.action("save-music-site",config,LOCAL),/确认/);
  assert.equal(accepted.length,0);
  await assert.rejects(actions.action("save-music-site",{...config,apiAuthorityConfirmed:true},REMOTE),/主机/);
  await assert.rejects(actions.action("save-music-site",{...config,apiAuthorityConfirmed:true,apiProfile:"bad JSON"},LOCAL));
  await actions.action("save-music-site",{...config,apiAuthorityConfirmed:true},LOCAL);
  assert.equal(accepted[0],secret);
  const host=(await actions.state(LOCAL)).config.musicSite;
  assert.equal(host.mode,"json-api");assert.deepEqual(host.apiProfile,profile);assert.equal(host.apiAuthorityConfirmed,true);
  const remote=(await actions.state(REMOTE)).config.musicSite;
  assert.equal(remote.url,"");assert.equal(remote.apiProfile,undefined);assert.equal(remote.apiAuthorityConfirmed,undefined);
  assert.equal(JSON.stringify(await h.repo.read()).includes(secret),false);
  assert.equal(JSON.stringify(host).includes(secret),false);
  await assert.rejects(actions.action("save-music-site",{...config,apiAuthorityConfirmed:true,apiKey:undefined,
    apiProfile:JSON.stringify({...profile,search:{...profile.search,path:"/api/changed"}})},LOCAL),/API Key/);
  assert.equal(accepted.length,1);
  const noAuth={...profile,auth:"none"};
  await assert.rejects(actions.action("save-music-site",{...config,apiAuthorityConfirmed:true,apiProfile:JSON.stringify(noAuth)},LOCAL),/不接受密钥/);
  await actions.action("save-music-site",{...config,apiAuthorityConfirmed:true,apiProfile:JSON.stringify(noAuth),apiKey:""},LOCAL);
  assert.equal(accepted[1],"");
  assert.equal((await h.repo.read()).settings.musicSite?.apiProfile?.auth,"none");
});

test("generic API Studio search locks the requested artist, downloads one exact result, and binds only its lyrics", async t=>{
  const root=await mkdtemp(path.join(tmpdir(),"whale-song-json-actions-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const audio=Buffer.alloc(4096);audio.write("RIFF");audio.write("WAVE",8);
  const profile={version:1,name:"Owned fixture",documentationUrl:"https://fixture.example.net/docs",auth:"none",
    search:{method:"GET",path:"/api/search",queryParam:"q",artistParam:"artist",itemsPointer:"/items",
      fields:{id:"/id",title:"/title",artist:"/artist",durationSec:"/seconds",downloadAllowed:"/allowed",lyricsAvailable:"/lyrics"}},
    download:{method:"GET",path:"/api/tracks/{id}/audio"},
    lyrics:{method:"GET",path:"/api/tracks/{id}/lyrics",format:"lrc"},
  };
  const calls:string[]=[];
  const client=new JsonApiClient({resolve:async()=>[{address:"8.8.8.8",family:4}],transportForTests:async req=>{
    const url=req.target.url;calls.push(url.pathname);
    assert.equal(req.headers.Authorization,undefined);
    if(url.pathname==="/api/search"){
      assert.equal(url.searchParams.get("q"),"Fixture Song");
      assert.equal(url.searchParams.get("artist"),"Fixture Artist");
      return {status:200,headers:{"content-type":"application/json"},body:Buffer.from(JSON.stringify({items:[
        {id:"cover",title:"Fixture Song",artist:"Other Artist",seconds:42,allowed:true,lyrics:true},
        {id:"original",title:"Fixture Song",artist:"Fixture Artist",seconds:42,allowed:true,lyrics:true},
      ]}))};
    }
    if(url.pathname==="/api/tracks/original/audio")return {status:200,headers:{"content-type":"audio/wav"},body:audio};
    if(url.pathname==="/api/tracks/original/lyrics")return {status:200,headers:{"content-type":"text/plain"},
      body:Buffer.from("[00:00.00]fixture line\n[00:02.00]second line")};
    throw Error("unexpected path "+url.pathname);
  }});
  const repo=new StateRepository(new MemoryConfigAccess());
  await repo.update(state=>{state.settings.directories.songs=root;});
  const coordinator=new CoverCoordinator({repo,dataRoot:root,jsonMusicSite:client,source:new SongSource()});
  const actions=new WhaleSongActions({repo,queue:{} as JobQueue,uploads:{} as UploadStore,coordinator,
    health:async()=>({components:[],onboardingComplete:true,qq:{available:false,voiceApi:false,fileApi:false,detail:"offline"}})});
  const call=(action:string,body:Record<string,unknown>,remote=false)=>actions.action(action,body,{remote});
  await call("save-music-site",{mode:"json-api",url:"https://fixture.example.net/",confirmed:true,qqFallback:false,
    studioLyricsConsent:true,apiProfile:JSON.stringify(profile),apiAuthorityConfirmed:true,apiKey:""});
  const search=await call("search-music-site",{query:"Fixture Song",artist:"Fixture Artist"}) as {
    sourceSlot:string;results:Array<{id:string;artist:string;sourceMode:string;autoLyrics:boolean;durationSec?:number}>;
  };
  assert.equal(search.sourceSlot,"primary");
  assert.equal(search.results.length,1);
  assert.equal(search.results[0].artist,"Fixture Artist");
  assert.equal(search.results[0].sourceMode,"json-api");
  assert.equal(search.results[0].autoLyrics,true);
  assert.equal(search.results[0].durationSec,42);
  const imported=await call("import-music-site",{resultId:search.results[0].id,confirmed:true}) as {id:string;lyricStatus?:string};
  assert.equal(imported.lyricStatus,"saved");
  const song=(await repo.read()).songs.find(row=>row.id===imported.id);
  assert.equal(song?.source,"json-api");
  assert.equal(song?.artist,"Fixture Artist");
  assert.deepEqual(song?.attachedLyrics?.rows,[{ms:0,text:"fixture line"},{ms:2000,text:"second line"}]);
  assert.deepEqual(await readFile(song!.localPath!),audio);
  assert.deepEqual(calls,["/api/search","/api/tracks/original/audio","/api/tracks/original/lyrics"]);
});

test("site companion requires independent permission; a refused lyric does not lose saved audio",async ()=>{
  const h=harness();
  const calls: string[]=[];
  const song={title:"合成配对",artist:"原创",provider:"opensubsonic",id:"test",sourceIndex:0,page:1,
    downloadUrl:"",mayHaveCompanion:true};
  const id="9274b959-4c45-452b-a0a1-caf82fb992cb";
  let succeed=false, issued=true;
  Object.assign(h.coordinator,{
    async searchConfiguredMusicSources(){return {
      site:(await h.repo.read()).settings.musicSite!,slot:"primary",songs:[{...song,mayHaveCompanion:issued ? true : undefined}],
    };},
    async importConfiguredMusic(){
      calls.push("audio");
      await h.repo.update(s=>{
        if (!s.songs.some(x=>x.id===id)) s.songs.push({id,title:song.title,artist:song.artist,source:"opensubsonic",
          sha256:"b".repeat(64),durationSec:45,sizeBytes:42,createdAt:s.updatedAt,localPath:"audio-fixture.mp3"});
      });
      return {id,title:song.title,artist:song.artist,durationSec:45};
    },
    async downloadConfiguredCompanion(){
      calls.push("lyrics");
      if(!succeed) throw Error("403 mock");
      return {timed:true,rows:[{ms:0,text:"原创合成词"}]};
    },
  });
  const actions=actionHarness(h.repo,h);
  await actions.action("save-music-site",{url:"https://library.example.net/",confirmed:true,qqFallback:false,apiKey:"fixture-only-key-0123456789"},LOCAL);
  const run=async (lyricsConfirmed?:boolean)=>{
    const {results}=await actions.action("search-music-site",{query:song.title,provider:"qq"},LOCAL) as {results: Array<{id:string;mayHaveCompanion:boolean}>};
    assert.equal(results[0].mayHaveCompanion,issued);
    return await actions.action("import-music-site",{resultId:results[0].id,confirmed:true,...(lyricsConfirmed === undefined ? {} : {lyricsConfirmed})},LOCAL) as {id:string;lyricStatus?:string};
  };
  assert.equal((await run(false)).lyricStatus,undefined);assert.deepEqual(calls,["audio"]);
  const denied=await run(true);
  assert.equal(denied.id,id);assert.equal(denied.lyricStatus,"unavailable");
  assert.equal((await h.repo.read()).songs[0].attachedLyrics,undefined);
  succeed=true;
  assert.equal((await run(true)).lyricStatus,"saved");
  assert.deepEqual((await h.repo.read()).songs[0].attachedLyrics?.rows,[{ms:0,text:"原创合成词"}]);
  assert.equal((await run(true)).lyricStatus,"kept");
  assert.deepEqual(calls,["audio","audio","lyrics","audio","lyrics","audio"]);
  await actions.action("save-original-lyrics",{songId:id,lyrics:null},LOCAL);
  await actions.action("save-music-site",{url:"https://library.example.net/",confirmed:true,qqFallback:false,apiKey:"fixture-only-key-0123456789",studioLyricsConsent:true},LOCAL);
  assert.equal((await h.repo.read()).settings.musicSite?.studioAutoLyrics,true);
  issued=false;
  assert.equal((await run()).lyricStatus,"unavailable");
  issued=true;
  assert.equal((await run()).lyricStatus,"saved");
  await actions.action("save-music-site",{url:"https://library.example.net/",confirmed:true,qqFallback:false,apiKey:"fixture-only-key-0123456789",studioLyricsConsent:false},LOCAL);
  assert.equal((await run()).lyricStatus,undefined);
  assert.equal(calls.filter(x=>x==="lyrics").length,3);

});


test("backup has separate local consent and cannot reuse primary API Key; clearing primary revokes both", async ()=>{
  const h=harness(), actions=actionHarness(h.repo,h);
  const primary={url:"https://one.example.net/",confirmed:true,qqFallback:false,apiKey:"primary-fixture-401-321"};
  const backup={url:"https://two.example.net/",slot:"backup",confirmed:true,qqFallback:false,apiKey:"backup-fixture-402-322"};
  for (const ctx of [LOCAL,{remote:true}]) {
    const view=(await actions.state(ctx)).config;
    assert.equal(view.musicSite.url,"");
    assert.equal(view.musicSiteBackup.url,"");
    assert.equal(view.musicSiteBackup.enabled,false);
  }
  await assert.rejects(actions.action("save-music-site",backup,LOCAL),/先保存主来源/);
  await actions.action("save-music-site",primary,LOCAL);
  await assert.rejects(actions.action("save-music-site",backup,{remote:true}),/主机/);
  await assert.rejects(actions.action("save-music-site",{...backup,confirmed:false},LOCAL),/确认/);
  await assert.rejects(actions.action("save-music-site",{...backup,url:primary.url},LOCAL),/不同/);
  await assert.rejects(actions.action("save-music-site",{...backup,apiKey:undefined},LOCAL),/API Key/);
  await actions.action("save-music-site",backup,LOCAL);
  const settings = (await h.repo.read()).settings;
  assert.equal(settings.musicSite?.url,primary.url);
  assert.equal(settings.musicSiteBackup?.url,backup.url);
  assert.notEqual(settings.musicSite?.revision,settings.musicSiteBackup?.revision);
  assert.ok(!JSON.stringify(settings).includes("fixture-40"));
  assert.equal((await actions.state({remote:true})).config.musicSiteBackup.url,"");
  await actions.action("save-music-site",{url:null},LOCAL);
  assert.equal((await h.repo.read()).settings.musicSiteBackup,undefined);
});

test("legacy manual websites require re-saving while saved public websites search without an API Key",async()=>{
  const h=harness(), actions=actionHarness(h.repo,h);
  const legacyBase=explicitMusicSite("https://legacy.example.net/",true,false,false,"website");
  await h.repo.update(state=>{state.settings.musicSite={
    ...legacyBase,schema:"manual-website-v1",qqFallback:false,
  };});
  const backup={slot:"backup",mode:"library",url:"https://authorized.example.net/",confirmed:true,qqFallback:false,apiKey:"fixture-backup-key-000019"};
  const calls:string[]=[];
  Object.assign(h.coordinator,{
    async searchConfiguredMusicSources(query:string,revision:string,_signal:AbortSignal,
      selection?:{artist?:string;exact?:true;allowPreview?:boolean}){
      const site=(await h.repo.read()).settings.musicSite!;
      assert.equal(revision,site.revision);
      calls.push(`primary:${query}:${selection?.artist ?? ""}`);
      return {site,slot:"primary" as const,checked:["primary"] as const,songs:[{
        id:"website-other",title:"别的曲",artist:"合成歌手",provider:"website" as const,
        page:1,sourceIndex:0,downloadUrl:"",pageUrl:"https://music.example.net/play/other",durationSec:42,
      },{
        id:"website-fixture",title:"测试曲",artist:"合成歌手",provider:"website" as const,
        page:1,sourceIndex:0,downloadUrl:"",pageUrl:"https://music.example.net/play/1",durationSec:42,
        mayHaveCompanion:true,
      }]};
    },
    async searchConfiguredMusic(query:string,_provider:string,revision:string){
      assert.equal(revision,(await h.repo.read()).settings.musicSiteBackup?.revision);
      calls.push(`backup:${query}`); return [];
    },
  });
  await actions.action("save-music-site",backup,LOCAL);
  await assert.rejects(actions.action("search-music-site",{query:"fixture"},LOCAL),/旧版普通网站.*重新保存/);
  assert.deepEqual(calls,[]);
  const answer=await actions.action("search-music-site",{query:"fixture",slot:"backup"},LOCAL);
  assert.deepEqual(answer,{sourceSlot:"backup",results:[]});
  assert.deepEqual(calls,["backup:fixture"]);
  await assert.rejects(actions.action("search-music-site",{query:"fixture",slot:"backup"},{remote:true}),/主机/);
  const ordinary={mode:"website",provider:"qq",url:"https://music.example.net/",confirmed:true,
    qqFallback:false,studioLyricsConsent:false,qqLyricsConsent:true};
  await assert.rejects(actions.action("save-music-site",ordinary,LOCAL),/需同时允许 QQ 点歌搜索网站/);
  await assert.rejects(actions.action("save-music-site",{...ordinary,qqFallback:true,provider:"unknown"},LOCAL),/音源/);
  await actions.action("save-music-site",{...ordinary,qqFallback:true,studioLyricsConsent:true},LOCAL);
  const settings=(await h.repo.read()).settings;
  assert.equal(settings.musicSite?.schema,"public-website-v1");
  assert.equal(settings.musicSite?.provider,"qq");
  assert.equal(settings.musicSite?.qqFallback,true);
  assert.equal(settings.musicSite?.studioAutoLyrics,true);
  assert.equal(settings.musicSite?.qqAutoLyrics,true);
  const host=(await actions.state(LOCAL)).config.musicSite;
  assert.equal(host.mode,"website");
  assert.equal(host.automatic,true);
  assert.equal(host.credentialReady,true);
  assert.equal((await actions.state({remote:true})).config.musicSite.url,"");
  assert.equal((await actions.state({remote:true})).config.musicSiteBackup.url,"");
  const publicSearch=await actions.action("search-music-site",{query:"测试曲",artist:"合成歌手"},LOCAL) as {
    sourceSlot:string;results:Array<{sourceMode:string;autoLyrics:boolean;artist:string;durationSec?:number}>;
  };
  assert.equal(publicSearch.sourceSlot,"primary");
  assert.equal(publicSearch.results.length,1);
  assert.equal(publicSearch.results[0]?.sourceMode,"website");
  assert.equal(publicSearch.results[0]?.autoLyrics,true);
  assert.equal(publicSearch.results[0]?.artist,"合成歌手");
  assert.equal(publicSearch.results[0]?.durationSec,42);
  assert.deepEqual(calls,["backup:fixture","primary:测试曲:合成歌手"]);
  assert.equal("pageUrl" in publicSearch.results[0]!,true);
  assert.equal((publicSearch.results[0] as {pageUrl?:string}).pageUrl,"https://music.example.net/play/1");

  const backupSearch=await actions.action("search-music-site",
    {query:"测试曲",artist:"合成歌手",slot:"backup"},LOCAL);
  assert.deepEqual(backupSearch,{sourceSlot:"backup",results:[]});
  assert.deepEqual(calls,["backup:fixture","primary:测试曲:合成歌手","backup:测试曲"]);

  const aliasCalls:string[]=[];
  Object.assign(h.coordinator,{
    async searchConfiguredMusicSources(query:string,_revision:string,_signal:AbortSignal,selection?:{artist?:string}){
      aliasCalls.push(`alias:${query}:${selection?.artist ?? ""}`);
      const site=(await h.repo.read()).settings.musicSite!;
      return {site,slot:"primary" as const,checked:["primary"] as const,songs:[{
        id:"yorushika-other",title:"惑い",artist:"ヨルシカ",provider:"website" as const,
        page:1,sourceIndex:0,downloadUrl:"",pageUrl:"https://music.example.net/play/2",durationSec:180,
      },{
        id:"yorushika-alias",title:"アポリア",artist:"ヨルシカ",provider:"website" as const,
        page:1,sourceIndex:0,downloadUrl:"",pageUrl:"https://music.example.net/play/3",durationSec:180,
      }]};
    },
  });
  const aliasSearch=await actions.action("search-music-site",{query:"困惑",artist:"夜鹿"},LOCAL) as {
    results:Array<{title:string;artist:string}>;
  };
  assert.deepEqual(aliasSearch.results.map(result=>[result.title,result.artist]),[["アポリア","ヨルシカ"]]);
  assert.deepEqual(calls,["backup:fixture","primary:测试曲:合成歌手","backup:测试曲"]);
  assert.deepEqual(aliasCalls,["alias:困惑:夜鹿"]);
});

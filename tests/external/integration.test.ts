/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BUILTIN_DFY_METADATA, BUILTIN_DFY_VOICE_ID, DEFAULT_VOICE_ID, builtinDfyVoice } from "../../src/core/model.ts";
import type { ComponentHealth } from "../../src/core/redact.ts";
import { MemoryConfigAccess, StateRepository } from "../../src/core/store.ts";
import { ExternalEngineError } from "../../src/external/errors.ts";
import { ExternalEngineController } from "../../src/external/controller.ts";
import { ExternalEngineConfigRepository } from "../../src/external/repository.ts";
import { JobQueue, type CoverWorker } from "../../src/jobs/queue.ts";
import { CoverCoordinator } from "../../src/pipeline/coordinator.ts";
import { UploadStore } from "../../src/web/uploads.ts";
import { WhaleSongActions } from "../../src/web/actions.ts";
import { FakeExternalTransport, artifactDescriptor } from "./fixtures.ts";

const silentLogger = {
  log() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
};

const LOCAL = { remote: false, signal: new AbortController().signal };
const REMOTE = {
  remote: true,
  address: "http://192.168.10.8:9270/plugins/whale-song/",
  signal: new AbortController().signal,
};

type ExternalMode = "unconfigured" | "ready" | "error" | "unavailable";

function health(localReady: boolean): {
  components: ComponentHealth[];
  onboardingComplete: boolean;
  qq: {
    available: boolean;
    voiceApi: boolean;
    detail: string;
  };
} {
  const labels = [
    ["nvidia-gpu", "NVIDIA 显卡"],
    ["python", "Python 运行环境"],
    ["ffmpeg", "FFmpeg 音频工具"],
    ["rvc", "RVC 转换引擎"],
    ["msst", "MSST 人声分离"],
    ["qq", "官方 QQ 插件"],
  ] as const;
  return {
    components: labels.map(([id, label]) => ({
      id,
      label,
      status: localReady ? "ready" : id === "nvidia-gpu" ? "missing" : "ready",
      detail: localReady ? "已就绪。" : id === "nvidia-gpu" ? "未检测到显卡。" : "已就绪。",
      required: true,
    })),
    onboardingComplete: localReady,
    qq: {
      available: true,
      voiceApi: true,
      detail: "语音条接口可用",
    },
  };
}

async function harness(
  t: { after(fn: () => unknown): void },
  options: {
    mode: ExternalMode;
    localReady: boolean;
    access?: MemoryConfigAccess;
    healthHook?: () => Promise<void>;
  },
) {
  const root = await mkdtemp(join(tmpdir(), "whale-song-integration-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directories = {
    tools: join(root, "tools"),
    songs: join(root, "songs"),
    exports: join(root, "exports"),
    voices: join(root, "voices"),
  };
  await Promise.all(
    [...Object.values(directories), join(root, "uploads")].map((path) =>
      mkdir(path, { recursive: true }),
    ),
  );
  const sourceBytes = Buffer.from("integration-source-audio");
  const sourcePath = join(directories.songs, "song.mp3");
  await writeFile(sourcePath, sourceBytes);
  const access = options.access ?? new MemoryConfigAccess();
  const repo = new StateRepository(access);
  const songId = "1".repeat(64);
  await repo.update((state) => {
    state.settings.directories = directories;
    state.voices.find((voice) => voice.id === BUILTIN_DFY_VOICE_ID)!.status = "ready";
    state.songs.push({
      id: songId,
      title: "夜航",
      artist: "测试歌手",
      source: "upload",
      sha256: createHash("sha256").update(sourceBytes).digest("hex"),
      durationSec: 120,
      sizeBytes: sourceBytes.byteLength,
      createdAt: "2026-12-18T00:00:00.000Z",
      localPath: sourcePath,
    });
  });
  const transport = new FakeExternalTransport();
  let configId: string | undefined;
  const configs = new ExternalEngineConfigRepository(access);
  if (options.mode === "unavailable") {
    await access.save("external-engine.json", "damaged-config");
  } else if (options.mode !== "unconfigured") {
    const config = await configs.save({
      url: "http://127.0.0.1:8787/",
      token: "integration-secret-token",
    });
    configId = config.id;
    if (options.mode === "error") {
      transport.healthError = new ExternalEngineError("network");
    }
  }
  const controller = new ExternalEngineController({
    repo,
    configs,
    transport,
    logger: silentLogger,
    cacheTtlMs: -1,
  });
  const worker: CoverWorker = {
    async run() {
      throw new Error("this integration test only inspects queued routing");
    },
  };
  const queue = new JobQueue({
    repo,
    worker,
    logger: silentLogger,
    lifetime: new AbortController().signal,
    router: () => controller.route(),
    routeGuard: (work) => controller.withCoverRouteGuard(work),
  });
  const uploads = new UploadStore({
    root: join(root, "uploads"),
    repo,
    maxUploadBytes: () => 128 * 1024 * 1024,
    maxCollectionBytes: () => 256 * 1024 * 1024,
  });
  const actions = new WhaleSongActions({
    repo,
    uploads,
    queue,
    coordinator: {} as unknown as CoverCoordinator,
    externalEngine: controller,
    health: async () => {
      await options.healthHook?.();
      return health(options.localReady);
    },
  });
  return {
    root,
    access,
    repo,
    configs,
    configId,
    transport,
    controller,
    queue,
    actions,
    songId,
  };
}

const mountedVoice = {
  id: "dfy",
  model: { filename: "yu01.pth", sizeBytes: BUILTIN_DFY_METADATA.modelSizeBytes, sha256: BUILTIN_DFY_METADATA.modelSha256 },
  index: { filename: "yu01.index", sizeBytes: BUILTIN_DFY_METADATA.indexSizeBytes, sha256: BUILTIN_DFY_METADATA.indexSha256 },
};

test("an engine change invalidates only its own mounted voice and clears a mount-only default", async (t) => {
  const h = await harness(t, { mode: "ready", localReady: true });
  h.transport.voicesValue = { voices: [mountedVoice] };
  await h.actions.action("detect-external-voice", {}, REMOTE);
  await h.actions.action("save-external-engine", { url: "http://127.0.0.1:8787" }, LOCAL);
  assert.equal((await h.actions.state(REMOTE)).voices.find(v => v.id === BUILTIN_DFY_VOICE_ID)?.externalMountId, "dfy");
  await h.actions.action("save-external-engine", { url: "http://127.0.0.1:9999" }, LOCAL);
  const state = await h.actions.state(LOCAL);
  const voice = state.voices.find(v => v.id === BUILTIN_DFY_VOICE_ID)!;
  assert.equal(voice.status, "missing");
  assert.equal(voice.externalMountId, undefined);
  assert.equal(state.config.defaultVoiceId, DEFAULT_VOICE_ID);
  await h.actions.action("detect-external-voice", {}, LOCAL);
  await h.actions.action("clear-external-engine", {}, LOCAL);
  const reloaded = await new StateRepository(h.access).read();
  assert.equal(reloaded.voices.find(v => v.id === BUILTIN_DFY_VOICE_ID)?.status, "missing");
});

for (const change of ["save-external-engine", "clear-external-engine"]) {
  test(`late voice detection cannot restore a mount after ${change}`, async (t) => {
    const h = await harness(t, { mode: "ready", localReady: true });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    t.after(() => release.resolve());
    h.transport.voicesValue = { voices: [mountedVoice] };
    h.transport.voicesHook = async () => {
      entered.resolve();
      await release.promise;
    };
    const detection = h.actions.action("detect-external-voice", {}, REMOTE);
    await entered.promise;
    await h.actions.action(change, change === "save-external-engine" ? { url: "http://localhost:9999" } : {}, LOCAL);
    release.resolve();
    await assert.rejects(detection, /配置已变化|尚未配置/);
    assert.equal((await h.repo.read()).voices.find(v => v.id === BUILTIN_DFY_VOICE_ID)?.externalMountId, undefined);
  });
}

test("detecting an external mount preserves the local copy and the custom default across reload and clear", async (t) => {
  const h = await harness(t, { mode: "ready", localReady: true });
  h.transport.voicesValue = { voices: [mountedVoice] };
  const local = builtinDfyVoice(new Date().toISOString(), { storageRoot: join(h.root, "voices") });
  await h.repo.update((state) => {
    state.voices[state.voices.findIndex(v => v.id === local.id)] = local;
    state.voices.push({ ...local, kind: "custom-rvc", origin: "imported", id: "custom-ready", name: "海盐" });
    state.settings.defaultVoiceId = "custom-ready";
  });
  await h.actions.action("detect-external-voice", {}, REMOTE);
  await h.repo.reload();
  const state = await h.repo.read();
  const both = state.voices.find(v => v.id === local.id)!;
  assert.equal(both.externalMountId, "dfy");
  assert.equal(both.externalMountConfigId, h.configId);
  assert.equal(both.modelPath, local.modelPath);
  assert.equal(both.indexPath, local.indexPath);
  assert.equal(state.settings.defaultVoiceId, "custom-ready");
  await h.actions.action("clear-external-engine", {}, LOCAL);
  const cleared = await h.repo.read();
  const remaining = cleared.voices.find(v => v.id === local.id)!;
  assert.equal(remaining.externalMountId, undefined);
  assert.equal(remaining.externalMountConfigId, undefined);
  assert.equal(remaining.modelPath, local.modelPath);
  assert.equal(remaining.status, "ready");
  assert.equal(cleared.settings.defaultVoiceId, "custom-ready");
});

test("legacy mount identifiers without an engine binding require a fresh detection", async (t) => {
  const h = await harness(t, { mode: "ready", localReady: true });
  await h.repo.update((state) => {
    const voice = state.voices.find((v) => v.id === BUILTIN_DFY_VOICE_ID)!;
    voice.externalMountId = "old-engine-only";
    state.settings.defaultVoiceId = voice.id;
  });
  const state = await new StateRepository(h.access).read();
  const voice = state.voices.find((v) => v.id === BUILTIN_DFY_VOICE_ID)!;
  assert.equal(voice.status, "missing");
  assert.equal(voice.externalMountId, undefined);
  assert.equal(voice.externalMountConfigId, undefined);
});

for (const pause of ["local", "external"]) {
  test(`state cannot mix engines across a delayed ${pause} health check`, { timeout: 4000 }, async (t) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    t.after(() => release.resolve());
    let pending = true;
    const holdOnce = async () => {
      if (!pending) return;
      pending = false;
      entered.resolve();
      await release.promise;
    };
    const h = await harness(t, {
      mode: "ready", localReady: true, healthHook: pause === "local" ? holdOnce : undefined,
    });
    h.transport.voicesValue = { voices: [mountedVoice] };
    await h.actions.action("detect-external-voice", {}, LOCAL);
    if (pause === "external") h.transport.healthHook = holdOnce;
    const response = h.actions.state(LOCAL);
    await entered.promise;
    const url = "http://localhost:9999";
    await h.controller.save({ url });
    release.resolve();
    const state = await response;
    assert.equal(state.externalEngine.displayUrl, url);
    const voice = state.voices.find((v) => v.id === BUILTIN_DFY_VOICE_ID)!;
    assert.equal(voice.externalMountId, undefined);
    assert.equal(voice.status, "missing");
    assert.equal(state.config.defaultVoiceId, DEFAULT_VOICE_ID);
  });
}

class FlakyEngineAccess extends MemoryConfigAccess {
  unavailable = false;
  override async read<T = Record<string, unknown>>(file = "config.json"): Promise<T> {
    if (file === "external-engine.json" && this.unavailable) throw new Error("temporary read failure");
    return super.read<T>(file);
  }
}

for (const changed of [false, true]) {
  test(`startup read failure preserves mount until the ${changed ? "changed" : "original"} engine is confirmed`, async (t) => {
    const access = new FlakyEngineAccess();
    const h = await harness(t, { mode: "ready", localReady: true, access });
    h.transport.voicesValue = { voices: [mountedVoice] };
    await h.actions.action("detect-external-voice", {}, LOCAL);
    access.unavailable = true;
    await h.controller.reconcileMountedVoice();
    const unavailable = await h.actions.state(LOCAL);
    assert.equal(unavailable.externalEngine.reasonCode, "config_invalid");
    assert.equal(unavailable.voices.find(v => v.id === BUILTIN_DFY_VOICE_ID)?.status, "missing");
    assert.equal(unavailable.config.defaultVoiceId, DEFAULT_VOICE_ID);
    const saved = await new StateRepository(access).read();
    assert.equal(saved.voices.find(v => v.id === BUILTIN_DFY_VOICE_ID)?.externalMountId, "dfy");
    assert.equal(saved.settings.defaultVoiceId, BUILTIN_DFY_VOICE_ID);
    access.unavailable = false;
    if (changed) await h.configs.save({ url: "http://localhost:9999" });
    const restored = await h.actions.state(LOCAL);
    const expectedMount = changed ? undefined : "dfy";
    const expectedDefault = changed ? DEFAULT_VOICE_ID : BUILTIN_DFY_VOICE_ID;
    assert.equal(restored.voices.find(v => v.id === BUILTIN_DFY_VOICE_ID)?.externalMountId, expectedMount);
    assert.equal(restored.config.defaultVoiceId, expectedDefault);
    const reloaded = await new StateRepository(access).read();
    assert.equal(reloaded.voices.find(v => v.id === BUILTIN_DFY_VOICE_ID)?.externalMountId, expectedMount);
    assert.equal(reloaded.voices.find(v => v.id === BUILTIN_DFY_VOICE_ID)?.status, changed ? "missing" : "ready");
    // Loading a state without any ready RVC voice selects the builtin setup
    // placeholder. Check the actual persisted preference before that migration.
    const persisted = await access.read<typeof reloaded>("state.json");
    assert.equal(persisted.settings.defaultVoiceId, expectedDefault);
  });
}

test("startup discards a stale mount after an interrupted engine change", async (t) => {
  const h = await harness(t, { mode: "ready", localReady: true });
  h.transport.voicesValue = { voices: [mountedVoice] };
  await h.actions.action("detect-external-voice", {}, LOCAL);
  await h.configs.save({ url: "http://localhost:9999" });
  await h.repo.reload();
  await h.controller.reconcileMountedVoice();
  const state = await h.repo.read();
  assert.equal(state.voices.find(v => v.id === BUILTIN_DFY_VOICE_ID)?.status, "missing");
  assert.equal(state.settings.defaultVoiceId, DEFAULT_VOICE_ID);
});

async function legacyCover(t: Parameters<typeof harness>[0], url = "http://8.8.8.8:9880") {
  const h = await harness(t, { mode: "ready", localReady: true });
  const original = { ...await h.configs.read(), url };
  const job = await h.queue.enqueue({
    songQuery: "夜航", outputKind: "full", voiceId: BUILTIN_DFY_VOICE_ID,
    deliverToQQ: false,
  });
  await h.access.save("external-engine.json", original);
  await h.repo.update((state) => {
    const saved = state.jobs.find((item) => item.id === job.id)!;
    saved.status = "failed";
    saved.execution = saved.request.execution = {
      backend: "external", configId: h.configId, submitState: "submitted",
      externalJobId: "cover+old", resumeState: "poll",
    };
  });
  return { ...h, original, input: { sourceUrl: url, url: "https://8.8.8.8:8443" } };
}

test("only the host can verify and upgrade a blocked legacy HTTP origin with a suspended cover", async (t) => {
  const h = await legacyCover(t);
  const state = await h.actions.state(LOCAL);
  assert.equal(state.externalEngine.reasonCode, "address_blocked");
  assert.equal(state.externalEngine.displayUrl, h.input.sourceUrl);
  assert.equal(state.externalEngine.busy, true);
  assert.equal(h.transport.healthCalls, 0);
  assert.equal(JSON.stringify(await h.actions.state(REMOTE)).includes("8.8.8.8"), false);
  const upgrade = "upgrade-external-engine-https";
  await assert.rejects(h.actions.action(upgrade, h.input, REMOTE), { status: 403 });
  await assert.rejects(h.controller.clear(), { code: "config_busy" });
  await assert.rejects(h.controller.save({ url: h.input.url }), { code: "config_busy" });
  for (const url of ["http://8.8.8.8:8443", "https://other.example.test", "https://8.8.8.8:8443/path"]) {
    await assert.rejects(h.actions.action(upgrade, { ...h.input, url }, LOCAL));
  }
  assert.equal(h.transport.healthCalls, 0);
  h.transport.healthError = new ExternalEngineError("unauthorized");
  await assert.rejects(h.actions.action(upgrade, h.input, LOCAL), /身份验证/);
  h.transport.healthError = undefined;
  h.transport.statusResponses.push({ id: "different", status: "running", progress: 12 });
  await assert.rejects(h.actions.action(upgrade, h.input, LOCAL), /协议|编号/);
  assert.deepEqual(await h.access.read("external-engine.json"), h.original);
  h.transport.statusResponses.push({ id: "cover+old", status: "running", progress: 50 });
  const response = await h.actions.action(upgrade, { ...h.input, token: "new-token" }, LOCAL);
  assert.equal(JSON.stringify(response).includes("new-token"), false);
  assert.deepEqual(await h.configs.read(), { ...h.original, url: h.input.url, token: "new-token" });
  assert.equal(h.transport.pollCalls.at(-1), "/v1/cover-jobs/cover%2Bold");
  assert.equal(h.transport.getConfigs.every((item) => item.url === h.input.url && item.token !== h.original.token), true);
  assert.equal(h.transport.postCalls.length, 0);
  assert.equal((await h.repo.read()).jobs[0]?.execution?.externalJobId, "cover+old");
  await assert.rejects(h.controller.clear(), { code: "config_busy" });
  await h.controller.cancelCover({ configId: h.configId, externalJobId: "cover+old" });
  assert.deepEqual(h.transport.deleteCalls, ["/v1/cover-jobs/cover%2Bold"]);
});

test("a migration requires explicit confirmation of every pending ID before replacing credentials", async (t) => {
  const h = await legacyCover(t);
  await h.repo.update((state) => {
    const second = structuredClone(state.jobs[0]!);
    second.id = "second-legacy-job";
    second.execution!.externalJobId = "second-remote";
    second.request.execution = second.execution;
    state.jobs.push(second);
  });
  await h.actions.state(LOCAL);
  const first = { id: "cover+old", status: "running", progress: 10 };
  const noId = { status: "queued", progress: 0 };
  h.transport.statusResponses.push(first, noId);
  await assert.rejects(h.controller.upgradeToHttps({ ...h.input, token: "replacement" }), {
    code: "upgrade_unverified",
  });
  assert.deepEqual(h.transport.pollCalls, ["/v1/cover-jobs/cover%2Bold", "/v1/cover-jobs/second-remote"]);
  assert.deepEqual(await h.access.read("external-engine.json"), h.original);
  h.transport.statusResponses.push(first, { ...noId, id: "second-remote" });
  await h.controller.upgradeToHttps(h.input);
  assert.deepEqual(await h.configs.read(), { ...h.original, url: h.input.url, token: null });
  assert.equal(h.transport.postCalls.length, 0);
  assert.equal(h.transport.deleteCalls.length, 0);
});

test("an accepted legacy cover survives both HTTPS migration and removal of its unbound mount", async (t) => {
  const h = await legacyCover(t);
  await h.repo.update((state) => {
    const voice = state.voices.find((v) => v.id === BUILTIN_DFY_VOICE_ID)!;
    voice.externalMountId = "old-mount";
    const job = state.jobs[0]!;
    job.execution!.sourceSongId = h.songId;
    job.execution!.sourceSha256 = state.songs[0]!.sha256;
    job.request.execution = job.execution;
    state.songs[0]!.durationSec = 1;
  });
  await h.repo.reload();
  const state = await h.repo.read();
  assert.equal(state.voices.find((v) => v.id === BUILTIN_DFY_VOICE_ID)?.status, "missing");
  const job = state.jobs[0]!;
  h.transport.mp3Bytes = null;
  const completed = { id: "cover+old", status: "completed", progress: 100, wav: artifactDescriptor(h.transport.wavBytes, 1) };
  h.transport.statusResponses.push(completed, completed);
  await h.actions.state(LOCAL);
  await h.actions.action("upgrade-external-engine-https", h.input, LOCAL);
  const coordinator = new CoverCoordinator({
    repo: h.repo, dataRoot: h.root, external: h.controller, prepareWorkRoot: async () => {},
  });
  const progress = { signal: LOCAL.signal, async stage() {} };
  const result = await coordinator.run(await h.queue.resume(job.id), progress);
  assert.equal(result.track.voiceId, BUILTIN_DFY_VOICE_ID);
  assert.equal(result.track.voiceName, "大肥鱼");
  assert.equal(result.track.recipe.externalJobId, "cover+old");
  assert.equal(h.transport.postCalls.length, 0);
  assert.deepEqual(h.transport.pollCalls, Array(2).fill("/v1/cover-jobs/cover%2Bold"));
  assert.deepEqual(h.transport.downloadCalls, [
    "/v1/cover-jobs/cover%2Bold/wav",
    "/v1/cover-jobs/cover%2Bold/mp3",
  ]);
  const fresh = { ...job, execution: { backend: "external" as const, configId: h.configId } };
  fresh.request = { ...job.request, execution: fresh.execution, songId: h.songId };
  await assert.rejects(coordinator.run(fresh, progress), /尚未就绪/);
  assert.equal(h.transport.postCalls.length, 0);
});

test("a legacy random clip resumes without inventing a start or submitting again", async (t) => {
  const h = await harness(t, { mode: "ready", localReady: true });
  const job = await h.queue.enqueue({
    random: true,
    outputKind: "clip",
    clipDurationSec: 30,
    voiceId: BUILTIN_DFY_VOICE_ID,
    deliverToQQ: false,
  });
  await h.repo.update((state) => {
    const saved = state.jobs.find((item) => item.id === job.id)!;
    saved.status = "failed";
    saved.execution = saved.request.execution = {
      backend: "external",
      configId: h.configId,
      submitState: "submitted",
      externalJobId: "cover+legacy-clip",
      resumeState: "poll",
      sourceSongId: h.songId,
      sourceSha256: state.songs[0]!.sha256,
    };
    state.songs[0]!.durationSec = 1;
  });
  await h.repo.reload();
  h.transport.mp3Bytes = null;
  const completed = {
    id: "cover+legacy-clip",
    status: "completed",
    progress: 100,
    wav: artifactDescriptor(h.transport.wavBytes, 1),
  };
  h.transport.statusResponses.push(completed, completed);
  const coordinator = new CoverCoordinator({
    repo: h.repo,
    dataRoot: h.root,
    external: h.controller,
    prepareWorkRoot: async () => {},
  });
  const progress = { signal: LOCAL.signal, async stage() {} };
  const result = await coordinator.run(await h.queue.resume(job.id), progress);
  assert.equal(result.track.rangeStartSec, null);
  assert.deepEqual(result.track.recipe.selection, {
    kind: "clip",
    startSec: null,
    durationSec: 1,
  });
  assert.equal(h.transport.postCalls.length, 0);
  assert.deepEqual(h.transport.downloadCalls, [
    "/v1/cover-jobs/cover%2Blegacy-clip/wav",
    "/v1/cover-jobs/cover%2Blegacy-clip/mp3",
  ]);
  const resumed = (await h.repo.read()).jobs.find((item) => item.id === job.id)!;
  assert.equal(resumed.execution?.submittedClipStartSec, undefined);
});

test("a DNS-blocked legacy engine cannot migrate while a submission is uncertain", async (t) => {
  const h = await legacyCover(t, "http://engine.example.test:9880");
  h.transport.healthError = new ExternalEngineError("address_blocked");
  assert.equal((await h.actions.state(LOCAL)).externalEngine.reasonCode, "address_blocked");
  h.transport.healthError = undefined;
  const input = { ...h.input, url: "https://engine.example.test" };
  await h.repo.update((state) => {
    const job = state.jobs[0]!;
    job.execution = job.request.execution = { backend: "external", configId: h.configId, submitState: "uncertain" };
    job.error = { code: "external_submission_uncertain", message: "未知", retryable: false };
  });
  await assert.rejects(h.actions.action("upgrade-external-engine-https", input, LOCAL), /未结束|不能修改/);
  assert.deepEqual(await h.configs.read(), h.original);
  assert.equal(h.transport.postCalls.length, 0);
});

test("cover enqueue holds the configuration guard through durable job commit", async (t) => {
  let stateSaveEntered!: () => void;
  const waitingForStateSave = new Promise<void>((resolve) => {
    stateSaveEntered = resolve;
  });
  let releaseStateSave!: () => void;
  const blockedStateSave = new Promise<void>((resolve) => {
    releaseStateSave = resolve;
  });
  t.after(() => releaseStateSave());

  let blocked = false;
  class BlockingAccess extends MemoryConfigAccess {
    override async save<T>(file: string, value: T): Promise<void> {
      const candidate = value as { jobs?: unknown[] } | undefined;
      if (
        file === "state.json" &&
        Array.isArray(candidate?.jobs) &&
        candidate.jobs.length > 0 &&
        !blocked
      ) {
        blocked = true;
        stateSaveEntered();
        await blockedStateSave;
      }
      await super.save(file, value);
    }
  }

  const access = new BlockingAccess();
  const fixture = await harness(t, {
    mode: "ready",
    localReady: true,
    access,
  });
  const enqueue = fixture.queue.enqueue({
    songQuery: "夜航",
    outputKind: "voice",
    clipDurationSec: 30,
    voiceId: "source-passthrough",
    deliverToQQ: false,
  });
  await waitingForStateSave;
  const original = await fixture.configs.read();
  assert.ok(original);

  const saveAttempt = fixture.controller.save({
    url: "https://changed.example.test/",
  });
  const clearAttempt = fixture.controller.clear();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(await fixture.configs.read(), original);

  releaseStateSave();
  const job = await enqueue;
  assert.equal(job.execution?.backend, "external");
  assert.equal(job.execution?.configId, original.id);
  const results = await Promise.allSettled([saveAttempt, clearAttempt]);
  for (const result of results) {
    assert.equal(result.status, "rejected");
    if (result.status === "rejected") {
      assert.equal(result.reason instanceof ExternalEngineError, true);
      assert.equal(
        (result.reason as ExternalEngineError).code,
        "config_busy",
      );
    }
  }
  assert.deepEqual(await fixture.configs.read(), original);
});

test("real actions, external controller and queue keep backend ownership aligned across availability states", async (t) => {
  const modes: Array<{ mode: ExternalMode; localReady: boolean }> = [];
  for (const mode of [
    "unconfigured",
    "ready",
    "error",
    "unavailable",
  ] as const) {
    for (const localReady of [true, false]) modes.push({ mode, localReady });
  }

  for (const { mode, localReady } of modes) {
    const h = await harness(t, { mode, localReady });
    const state = await h.actions.state(LOCAL);
    const expectedExternal = mode !== "unconfigured";
    const expectedReady =
      mode === "ready" ? true : mode === "unconfigured" ? localReady : false;

    assert.equal(
      state.externalEngine.effectiveBackend,
      expectedExternal ? "external" : "local",
      `${mode}/${localReady}: effective backend`,
    );
    assert.equal(
      state.externalEngine.readyForCover,
      expectedReady,
      `${mode}/${localReady}: authoritative cover readiness`,
    );
    assert.equal(
      state.onboarding.complete,
      expectedReady,
      `${mode}/${localReady}: onboarding readiness`,
    );
    assert.equal(
      state.components.find((entry) => entry.id === "nvidia-gpu")?.status,
      localReady ? "ready" : "missing",
      "local component truth must remain visible",
    );
    assert.equal(
      JSON.stringify(state).includes("integration-secret-token"),
      false,
    );

    const action = h.actions.action(
      "start-cover",
      {
        songId: h.songId,
        voiceId: BUILTIN_DFY_VOICE_ID,
        outputs: { full: true },
        processing: { instrumental: true },
      },
      LOCAL,
    );
    if (mode === "unavailable") {
      await assert.rejects(
        action,
        (error: unknown) =>
          error instanceof Error &&
          /不会静默回退本机/.test(error.message),
      );
      assert.equal((await h.repo.read()).jobs.length, 0);
    } else {
      const result = (await action) as {
        jobs: Array<{ id: string }>;
      };
      assert.equal(result.jobs.length, 1);
      const job = (await h.repo.read()).jobs.find(
        (entry) => entry.id === result.jobs[0]!.id,
      );
      assert.deepEqual(
        job?.execution,
        expectedExternal
          ? {
              backend: "external",
              configId: h.configId,
              submitState: "pending",
            }
          : { backend: "local" },
        `${mode}/${localReady}: persisted queue execution`,
      );
    }
  }
});

test("external configuration actions require a host session and reject changes during active jobs", async (t) => {
  const h = await harness(t, { mode: "unconfigured", localReady: true });

  const localBefore = await h.actions.state(LOCAL);
  assert.equal(localBefore.externalEngine.effectiveBackend, "local");
  assert.equal(localBefore.externalEngine.readyForCover, true);
  assert.equal(localBefore.onboarding.complete, true);

  const saved = (await h.actions.action(
    "save-external-engine",
    {
      url: "https://engine.example.com/",
      token: "integration-secret-token",
    },
    LOCAL,
  )) as {
    saved: boolean;
    externalEngine: {
      effectiveBackend: string;
      readyForCover: boolean;
    };
  };
  assert.equal(saved.saved, true);
  assert.equal(saved.externalEngine.effectiveBackend, "external");
  assert.equal(saved.externalEngine.readyForCover, true);

  const config = await h.configs.read();
  for (const action of ["save-external-engine", "test-external-engine", "clear-external-engine"]) {
    await assert.rejects(
      h.actions.action(action, action === "save-external-engine" ? { url: "http://localhost:9999" } : {}, REMOTE),
      { name: "HttpError", status: 403 },
    );
  }
  assert.deepEqual(await h.configs.read(), config);
  assert.equal((await h.actions.state(LOCAL)).externalEngine.displayUrl, "https://engine.example.com");

  const remoteState = await h.actions.state(REMOTE);
  assert.equal(remoteState.remote, true);
  assert.equal(remoteState.externalEngine.displayUrl, undefined);
  assert.equal(remoteState.externalEngine.effectiveBackend, "external");
  assert.equal(remoteState.externalEngine.readyForCover, true);
  assert.equal(JSON.stringify(remoteState).includes("integration-secret-token"), false);

  const tested = (await h.actions.action(
    "test-external-engine",
    {},
    LOCAL,
  )) as {
    externalEngine: { effectiveBackend: string; readyForCover: boolean };
  };
  assert.equal(tested.externalEngine.effectiveBackend, "external");
  assert.equal(tested.externalEngine.readyForCover, true);

  const queued = (await h.actions.action(
    "start-cover",
    {
      songId: h.songId,
      voiceId: BUILTIN_DFY_VOICE_ID,
      outputs: { full: true },
      processing: { instrumental: true },
    },
    LOCAL,
  )) as { jobs: Array<{ id: string }> };
  assert.equal(queued.jobs.length, 1);
  const configBefore = await h.configs.read();
  await assert.rejects(
    h.actions.action(
      "save-external-engine",
      { url: "http://localhost:9999/" },
      LOCAL,
    ),
    /仍未结束|不能修改|外部引擎/,
  );
  await assert.rejects(
    h.actions.action("clear-external-engine", {}, LOCAL),
    /仍未结束|不能清除|外部引擎/,
  );
  assert.deepEqual(await h.configs.read(), configBefore);

  const busyTest = (await h.actions.action(
    "test-external-engine",
    {},
    LOCAL,
  )) as { externalEngine: { busy: boolean } };
  assert.equal(busyTest.externalEngine.busy, true);

  await h.repo.update((state) => {
    const job = state.jobs[0]!;
    job.status = "failed";
    job.stage = { name: "failed", label: "失败", progress: 1 };
  });
  const cleared = (await h.actions.action(
    "clear-external-engine",
    {},
    LOCAL,
  )) as {
    cleared: boolean;
    externalEngine: {
      effectiveBackend: string;
      readyForCover: boolean;
      status: string;
    };
  };
  assert.equal(cleared.cleared, true);
  assert.equal(cleared.externalEngine.effectiveBackend, "local");
  assert.equal(cleared.externalEngine.readyForCover, false);
  assert.equal(cleared.externalEngine.status, "unconfigured");

  const afterClear = await h.actions.state(LOCAL);
  assert.equal(afterClear.externalEngine.effectiveBackend, "local");
  assert.equal(afterClear.externalEngine.readyForCover, true);
  assert.equal(afterClear.onboarding.complete, true);
});

test("external routing remains external when health fails and never silently runs local", async (t) => {
  const h = await harness(t, { mode: "error", localReady: true });
  const queued = (await h.actions.action(
    "start-cover",
    {
      songId: h.songId,
      voiceId: BUILTIN_DFY_VOICE_ID,
      outputs: { full: true },
      processing: { instrumental: true },
    },
    LOCAL,
  )) as { jobs: Array<{ id: string }> };
  const job = (await h.repo.read()).jobs.find(
    (entry) => entry.id === queued.jobs[0]!.id,
  );
  assert.equal(job?.execution?.backend, "external");
  assert.equal(job?.execution?.configId, h.configId);
  assert.equal(
    (await h.actions.state(LOCAL)).externalEngine.effectiveBackend,
    "external",
  );
  assert.equal(
    (await h.actions.state(LOCAL)).onboarding.complete,
    false,
  );
});

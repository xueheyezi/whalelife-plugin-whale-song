/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  buildRecipe,
  computeRecipeHash,
  type CoverPipeline,
} from "../../src/audio/pipeline.ts";
import type { ProcessRunner } from "../../src/audio/runner.ts";
import { AudioPipelineError, type CoverInput } from "../../src/audio/types.ts";
import {
  BUILTIN_DFY_VOICE_ID,
  builtinDfyVoice,
  resolveBuiltinDfyPaths,
  type CoverRequest,
  type StateRoot,
} from "../../src/core/model.ts";
import { MemoryConfigAccess, StateRepository } from "../../src/core/store.ts";
import { ExternalEngineError } from "../../src/external/errors.ts";
import type { WorkerProgress } from "../../src/jobs/queue.ts";
import {
  CoverCoordinator,
  type CoverCoordinatorOptions,
} from "../../src/pipeline/coordinator.ts";
import {
  prepareWorkRootForAudioTools,
  WorkRootPreparationError,
} from "../../src/pipeline/work-root.ts";
import { SongSource } from "../../src/sources/import.ts";
import { explicitMusicSite } from "../../src/sources/configured-site.ts";
import { gequhaiFixture } from "../sources/gequhai-fixture.ts";
import type { RemoteSong } from "../../src/sources/types.ts";
import type { SongAsset } from "../../src/sources/types.ts";

async function fixture(
  t: { after(fn: () => unknown): void },
  overrides: Partial<CoverCoordinatorOptions> = {},
) {
  const root = await mkdtemp(join(process.cwd(), ".coordinator-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tools = join(root, "tools");
  const songs = join(root, "songs");
  const exports = join(root, "exports");
  const voices = join(root, "voices");
  const data = join(root, "data");
  await Promise.all(
    [tools, songs, exports, voices, data].map((path) =>
      mkdir(path, { recursive: true }),
    ),
  );
  const executable = join(tools, "ffmpeg.exe");
  const probe = join(tools, "ffprobe.exe");
  const python = join(tools, "python.exe");
  const script = join(tools, "inference.py");
  const config = join(tools, "model.yaml");
  const model = join(tools, "melbandroformer_kim.ckpt");
  await Promise.all(
    [executable, probe, python, script, config, model].map((path) =>
      writeFile(path, `fixture:${path}`),
    ),
  );
  const sourceFile = join(songs, "night.mp3");
  const sourceBytes = Buffer.from("synthetic source bytes");
  await writeFile(sourceFile, sourceBytes);
  const asset: SongAsset = {
    id: "song-1",
    title: "夜航",
    artist: "测试歌手",
    source: "local",
    filename: "night.mp3",
    hostPath: sourceFile,
    extension: ".mp3",
    mime: "audio/mpeg",
    bytes: sourceBytes.length,
    sha256: createHash("sha256").update(sourceBytes).digest("hex"),
    acquiredAt: "2026-12-18T00:00:00.000Z",
  };
  const repo = new StateRepository(new MemoryConfigAccess());
  await repo.update((state: StateRoot) => {
    state.settings.directories = { tools, songs, exports, voices };
    state.settings.runtime = {
      ...state.settings.runtime,
      ffmpegPath: executable,
      ffprobePath: probe,
      msstPythonPath: python,
      msstRoot: tools,
      msstScriptPath: script,
      msstConfigPath: config,
      msstModelPath: model,
    };

  });
  const calls = {
    find: [] as Array<Parameters<SongSource["findOrAcquire"]>[0]>,
    random: [] as Array<Parameters<SongSource["acquireRandom"]>[0]>,
    pipeline: [] as unknown[],
  };
  const source = {

    async findOrAcquire(options: Parameters<SongSource["findOrAcquire"]>[0]) {
      calls.find.push(structuredClone(options));
      return { asset, matched: "local" as const, reused: false };
    },
    async acquireRandom(options: Parameters<SongSource["acquireRandom"]>[0]) {
      calls.random.push(structuredClone(options));
      return { asset, matched: "local" as const, reused: false };
    },
  } as unknown as SongSource;
  const pipeline = {
    async run(input: unknown) {
      calls.pipeline.push(structuredClone(input));
      return {
        id: "cover-1",
        recipeHash: "a".repeat(64),
        recipe: {
          pipelineVersion: "1.0.0",
          sourceSha256: asset.sha256,
          selection: { kind: "full" },
          voice: { kind: "source-passthrough", id: "source-passthrough", fingerprint: "b".repeat(64) },
          voiceOptions: { pitchSemitones: 0, indexRate: 0.33, protect: 0.33, preset: "clean" },
          mix: {},
          exportMp3: true,
        },
        wavPath: join(exports, "final.wav"),
        mp3Path: join(exports, "final.mp3"),
        wavBytes: 1234,
        mp3Bytes: 456,
        wavSha256: "c".repeat(64),
        mp3Sha256: "d".repeat(64),
        durationSec: 120,
        workDir: join(data, "work"),
      };
    },
  } as unknown as CoverPipeline;
  const runner = {
    async run() {
      return {
        exitCode: 0,
        terminatingSignal: null,
        stdout: "120\n",
        stderr: "",
        durationMs: 1,
        timedOut: false,
        cancelled: false,
        outputTruncated: false,
        spawnError: null,
      };
    },
  } as unknown as ProcessRunner;
  const coordinator = new CoverCoordinator({
    repo,
    dataRoot: data,
    source,
    pipeline,
    runner,
    random: () => 0.5,
    prepareWorkRoot: async () => {},
    ...overrides,
  });
  return {
    coordinator,
    repo,
    calls,
    songs,
    asset,
    source,
    pipeline,
    runner,
    data,
    exports,
    voices,
    tools,
  };
}

function request(overrides: Partial<CoverRequest>): CoverRequest {
  return {
    outputKind: "voice",
    clipDurationSec: 30,
    voiceId: "source-passthrough",
    voiceMode: "source-passthrough",
    deliverToQQ: false,
    ...overrides,
  };
}

function progress(): WorkerProgress {
  return {
    signal: new AbortController().signal,
    async stage() {},
  };
}

test("a named QQ or web request reuses the selected songs directory and finds a matching track", async (t) => {
  const { coordinator, repo, calls, songs } = await fixture(t);
  const job = {
    id: "job-named",
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
    status: "resolving" as const,
    progress: 1,
    stage: { name: "resolving", label: "finding", progress: 1 },
    voiceId: "source-passthrough",
    cancelRequested: false,
    request: request({
      songQuery: "夜航",

    }),
  };
  const result = await coordinator.run(job, progress());
  assert.equal(calls.find.length, 1);
  assert.equal(calls.find[0]?.query, "夜航");
  assert.equal(Object.hasOwn(calls.find[0] ?? {}, "siteUrl"), false, "QQ must not configure a website");
  assert.equal(calls.find[0]?.localDirectory, songs);
  assert.equal(calls.random.length, 0);
  assert.equal(calls.pipeline.length, 1);
  const input = calls.pipeline[0] as {
    selection: { kind: string };
    mix: { channels: number; sampleRate: number };
  };
  assert.equal(input.selection.kind, "clip");
  assert.equal(input.mix.channels, 1);
  assert.ok([24000, 44100].includes(input.mix.sampleRate));
  assert.equal(result.track.title, "夜航");
  assert.equal((await repo.read()).songs[0]?.title, "夜航");
});

test("QQ 歌曲海点名搜歌可用歌手加歌名，自动获取 MP3，不打开浏览器、不调用歌词接口", async t=>{
  const {api,calls}=gequhaiFixture();
  const h=await fixture(t,{website:api,source:new SongSource({probeDuration:async()=>120})});
  const site=explicitMusicSite("gequhai.com",true,true,true,"website");
  await h.repo.update(s=>{s.settings.musicSite=site;});
  const good=await h.coordinator.run({
    id:"qq-gequhai-test",createdAt:"2026-12-18T00:00:00.000Z",updatedAt:"2026-12-18T00:00:00.000Z",
    status:"resolving",progress:1,stage:{name:"resolving",label:"finding",progress:1},voiceId:"source-passthrough",
    cancelRequested:false,request:request({songQuery:"歌手甲 测试曲",musicSiteRevision:site.revision,deliverToQQ:false,
      qqTarget:{channel:"qq",account:"fixture",sender:"123456789",peer:"direct:123456789",sessionId:"synthetic-private-qq"}}),
  },progress());
  assert.equal(good.track.title,"测试曲");
  assert.deepEqual(calls,["/search","/","/play/123","/api/music","/test.mp3"]);
  assert.equal((await h.repo.read()).songs.find(s=>s.title==="测试曲")?.attachedLyrics,undefined);
});

test("QQ named online fallback is opt-in, exact-match, local-first and revocable", async (t) => {
  const calls: string[] = [];
  const song: RemoteSong = {id:"remote", title:"站点合成曲",artist:"测试",provider:"opensubsonic", page:1,sourceIndex:0,
    downloadUrl:"https://fixture.invalid/media",durationSec:120};
  const bytes=Buffer.from("synthetic fixture bytes");
  const h=await fixture(t,{
    source:new SongSource(),
    musicSite:{
      async search(query) {
        calls.push(`search:${query}`); return [{...song,title:"站点合成曲（试听）"},song];
      },
      async download(result) {
        assert.equal(result.title, song.title);
        calls.push("download");
        return {bytes,extension:".wav",mime:"audio/wav",sha256:createHash("sha256").update(bytes).digest("hex"),sourceUrl:"https://fixture.invalid/media"};
      },
      async downloadIssuedLyrics() { calls.push("unexpected-qq-lyrics"); return undefined; },
    },
  });
  const run=(id:string, patch:Partial<CoverRequest>)=>h.coordinator.run({
    id,createdAt:"2026-12-18T00:00:00.000Z",updatedAt:"2026-12-18T00:00:00.000Z",
    status:"resolving",progress:1,stage:{name:"resolving",label:"finding",progress:1},voiceId:"source-passthrough",
    cancelRequested:false,request:request({songQuery:song.title, deliverToQQ:true,
      qqTarget:{channel:"qq",account:"fixture",sender:"123456789",peer:"direct:123456789",sessionId:"synthetic-private-qq"}, ...patch}),
  },progress());
  await assert.rejects(run("not-configured",{}), /本地曲库未找到/);
  assert.deepEqual(calls,[]);
  const onlyStudio=explicitMusicSite("https://library.example.net/",true,false);
  await h.repo.update(s=>{s.settings.musicSite=onlyStudio;});
  await assert.rejects(run("no-qq-opt-in",{musicSiteRevision:onlyStudio.revision}), /本地曲库未找到/);
  const enabled=explicitMusicSite("https://library.example.net/",true,true,true);
  await h.repo.update(s=>{s.settings.musicSite=enabled;});
  await run("existing-local",{songQuery:"night",musicSiteRevision:enabled.revision});
  await run("random-stays-local",{songQuery:undefined,random:true,musicSiteRevision:enabled.revision});
  await assert.rejects(run("old-request",{}),/本地曲库未找到/);
  await assert.rejects(run("no-authenticated-qq",{qqTarget:undefined,musicSiteRevision:enabled.revision}),/本地曲库未找到/);
  assert.deepEqual(calls,[]);
  const good=await run("opt-in",{musicSiteRevision:enabled.revision});
  assert.equal(good.track.title,song.title);
  assert.deepEqual(calls,[`search:${song.title}`,"download"]);
  await h.repo.update(s=>{delete s.settings.musicSite;});
  await assert.rejects(run("revoked",{songQuery:"不同合成曲",musicSiteRevision:enabled.revision}),/本地曲库未找到/);
  assert.equal(calls.length,2);
});

test("file delivery uses the normal stereo mix and persists verified MP3 metadata", async (t) => {
  const { coordinator, calls, repo } = await fixture(t);
  await repo.update((state) => {
    state.settings.maxQQVoiceBytes = 100;
  });
  const job = {
    id: "job-full-file",
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
    status: "resolving" as const,
    progress: 1,
    stage: { name: "resolving", label: "finding", progress: 1 },
    voiceId: "source-passthrough",
    cancelRequested: false,
    request: request({
      songQuery: "夜航",
      outputKind: "full",
      deliverToQQ: true,
      deliveryFormat: "file",
      qqTarget: {
        channel: "qq",
        account: "robot",
        peer: "direct:123456",
        sender: "123456",
        sessionId: "session-1",
      },
    }),
  };
  const result = await coordinator.run(job, progress());
  const input = calls.pipeline[0] as {
    mix: { channels: number; sampleRate: number };
    selection: { kind: string };
  };
  assert.equal(input.selection.kind, "full");
  assert.equal(input.mix.channels, 2);
  assert.equal(input.mix.sampleRate, 44_100);
  assert.equal(result.track.mp3SizeBytes, 456);
  assert.equal(result.track.mp3Sha256, "d".repeat(64));
  assert.equal(result.track.delivery.format, "file");
  assert.equal(result.track.delivery.actionId, "whale-song:job-full-file:file");
  assert.equal(result.track.delivery.fileSizeBytes, 456);
  assert.equal(result.track.delivery.fileSha256, "d".repeat(64));
});

test("cache reuse verifies and reconstructs old MP3 metadata without rerunning the pipeline", async (t) => {
  const f = await fixture(t);
  const wavBytes = Buffer.alloc(1234, 1);
  const mp3Bytes = Buffer.alloc(456, 2);
  const wavPath = join(f.exports, "cached.wav");
  const mp3Path = join(f.exports, "cached.mp3");
  await Promise.all([writeFile(wavPath, wavBytes), writeFile(mp3Path, mp3Bytes)]);
  const wavSha = createHash("sha256").update(wavBytes).digest("hex");
  const mp3Sha = createHash("sha256").update(mp3Bytes).digest("hex");
  let pipelineRuns = 0;
  f.pipeline.run = (async (input: CoverInput) => {
    pipelineRuns += 1;
    const recipeHash = computeRecipeHash(input);
    return {
      id: "cached-output",
      recipeHash,
      recipe: buildRecipe(input),
      wavPath,
      mp3Path,
      wavBytes: wavBytes.length,
      mp3Bytes: mp3Bytes.length,
      wavSha256: wavSha,
      mp3Sha256: mp3Sha,
      durationSec: 120,
      workDir: join(f.data, "work"),
    };
  });
  const makeJob = (id: string) => ({
    id,
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
    status: "resolving" as const,
    progress: 1,
    stage: { name: "resolving", label: "finding", progress: 1 },
    voiceId: "source-passthrough",
    cancelRequested: false,
    request: request({
      songQuery: "夜航",
      outputKind: "full",
      deliverToQQ: true,
      deliveryFormat: "file",
      qqTarget: {
        channel: "qq",
        account: "robot",
        peer: "direct:123456",
        sender: "123456",
        sessionId: "session-1",
      },
    }),
  });
  const first = await f.coordinator.run(makeJob("job-cache-first"), progress());
  const legacyTrack = structuredClone(first.track);
  delete legacyTrack.mp3SizeBytes;
  delete legacyTrack.mp3Sha256;
  await f.repo.update((state) => {
    state.tracks.push(legacyTrack);
  });
  const second = await f.coordinator.run(makeJob("job-cache-second"), progress());
  assert.equal(pipelineRuns, 1);
  assert.equal(second.track.recipe.cacheReused, true);
  assert.equal(second.track.mp3Path, join(f.exports, "job-cache-second", "final.mp3"));
  assert.equal(second.track.filePath, join(f.exports, "job-cache-second", "final.wav"));
  assert.equal(second.track.mp3SizeBytes, mp3Bytes.length);
  assert.equal(second.track.mp3Sha256, mp3Sha);
  assert.equal(second.track.delivery.format, "file");
  assert.equal(second.track.delivery.fileSha256, mp3Sha);
});

test("a QQ full song must not turn a 30 second legacy web import into a complete MP3", async (t) => {
  const f = await fixture(t);
  const song = { id: f.asset.id, source: "jbsou" as const, title: "夜航", artist: "歌手",
    localPath: f.asset.hostPath, sizeBytes: f.asset.bytes, sha256: f.asset.sha256, durationSec: null, createdAt: f.asset.acquiredAt };
  await f.repo.update(state => { state.songs.push(song); });
  const run = f.runner.run.bind(f.runner);
  f.runner.run = async spec => ({ ...await run(spec), stdout: "30.000000\n" });
  await assert.rejects(f.coordinator.run({
    id: "short-source", createdAt: song.createdAt, updatedAt: song.createdAt, status: "resolving",
    progress: 1, stage: { name: "resolving", label: "finding", progress: 1 },
    voiceId: "source-passthrough", cancelRequested: false,
    request: request({ outputKind: "full", songId: song.id, deliverToQQ: true, deliveryFormat: "file" }),
  }, progress()), /30 秒/);
  assert.equal(f.calls.pipeline.length, 0);
  assert.equal((await f.repo.read()).songs[0]?.durationSec, 30);
});

test("the built-in DFY RVC voice verifies managed assets and uses the recommended index rate", async (t) => {
  const modelBytes = Buffer.from("managed-builtin-dfy-model");
  const indexBytes = Buffer.from("managed-builtin-dfy-index");
  const modelSha256 = createHash("sha256").update(modelBytes).digest("hex");
  const indexSha256 = createHash("sha256").update(indexBytes).digest("hex");
  const { coordinator, calls, repo, voices } = await fixture(t, {
    builtinExpectedHashes: { modelSha256, indexSha256 },
  });
  const job = {
    id: "job-builtin-dfy",
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
    status: "resolving" as const,
    progress: 1,
    stage: { name: "resolving", label: "finding", progress: 1 },
    voiceId: BUILTIN_DFY_VOICE_ID,
    cancelRequested: false,
    request: request({
      songQuery: "夜航",
      voiceId: BUILTIN_DFY_VOICE_ID,
      voiceMode: "rvc",
      outputKind: "clip",
      clipDurationSec: 20,
      keepHarmony: false,
    }),
  };
  await assert.rejects(
    coordinator.run(job, progress()),
    /所选音色尚未就绪/,
  );

  const paths = resolveBuiltinDfyPaths(voices);
  await mkdir(paths.directory, { recursive: true });
  await Promise.all([
    writeFile(paths.modelPath, modelBytes),
    writeFile(paths.indexPath, indexBytes),
  ]);
  await repo.update((state) => {
    const index = state.voices.findIndex(
      (voice) => voice.id === BUILTIN_DFY_VOICE_ID,
    );
    state.voices[index] = builtinDfyVoice("2026-12-20T01:02:03.000Z", {
      storageRoot: voices,
      externalMountId: "dfy",
      externalMountConfigId: "config-ext-001",
    });
  });

  // This is the original silent-fallback case: an automatically inherited
  // setting asks to keep the harmony, but there is no dedicated separator.
  await assert.rejects(coordinator.run({
    ...job, request: {...job.request,keepHarmony:true,autoHarmony:true},
  }, progress()),{code:"harmony_config"});
  assert.equal(calls.pipeline.length,0,"the all-vocals stem was never routed to RVC");
  await coordinator.run(job, progress()); // Explicitly selected combined vocals remains supported.
  const input = calls.pipeline[0] as {
    voice: {
      kind: string;
      id: string;
      modelPath: string;
      indexPath: string;
      modelSha256: string;
      indexSha256: string;
    };
    voiceOptions: { speakerId: number; indexRate: number; protect: number; rmsMixRate: number };
  };
  assert.equal(input.voice.kind, "rvc");
  assert.equal(input.voice.id, BUILTIN_DFY_VOICE_ID);
  assert.equal(input.voice.modelPath, paths.modelPath);
  assert.equal(input.voice.indexPath, paths.indexPath);
  assert.equal(input.voice.modelSha256, modelSha256);
  assert.equal(input.voice.indexSha256, indexSha256);
  assert.equal(input.voiceOptions.indexRate, 0);
  assert.equal(input.voiceOptions.speakerId, 0);
  assert.equal(input.voiceOptions.protect, 0.33);
  assert.equal(input.voiceOptions.rmsMixRate, 0.75);
});

test("imported RVC voices default to the natural mix without an index while remaining hash-verified", async (t) => {
  const f = await fixture(t);
  const voiceId = "imported-voice-1";
  const voiceDir = join(f.voices, voiceId);
  await mkdir(voiceDir, { recursive: true });
  const modelBytes = Buffer.from("imported-model-bytes");
  const indexBytes = Buffer.from("imported-index-bytes");
  const modelPath = join(voiceDir, "model.pth");
  const indexPath = join(voiceDir, "voice.index");
  await Promise.all([
    writeFile(modelPath, modelBytes),
    writeFile(indexPath, indexBytes),
  ]);
  await f.repo.update((state) => {
    state.settings.runtime.rvcPythonPath = join(f.tools, "python.exe");
    state.settings.runtime.rvcCliPath = join(f.tools, "inference.py");
    state.settings.runtime.rvcRoot = f.tools;
    state.voices.push({
      id: voiceId,
      name: "导入音色",
      kind: "custom-rvc",
      origin: "imported",
      status: "ready",
      stepCount: null,
      sourceDurationSec: null,
      clipCount: null,
      estimatedMinutes: null,
      createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-18T00:00:00.000Z",
      storageRoot: f.voices,
      sizeBytes: modelBytes.length + indexBytes.length,
      modelPath,
      modelSha256: createHash("sha256").update(modelBytes).digest("hex"),
      indexPath,
      indexSha256: createHash("sha256").update(indexBytes).digest("hex"),
    });
  });
  const job = {
    id: "job-imported-rvc",
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
    status: "resolving" as const,
    progress: 1,
    stage: { name: "resolving", label: "finding", progress: 1 },
    voiceId,
    cancelRequested: false,
    request: request({
      songQuery: "夜航",
      voiceId,
      voiceMode: "rvc",
      outputKind: "clip",
      clipDurationSec: 20,
      keepHarmony: false,
    }),
  };
  await f.coordinator.run(job, progress());
  const input = f.calls.pipeline[0] as {
    voice: { kind: string; id: string; modelPath: string };
    voiceOptions: { speakerId: number; indexRate: number; rmsMixRate: number };
  };
  assert.equal(input.voice.kind, "rvc");
  assert.equal(input.voice.id, voiceId);
  assert.equal(input.voice.modelPath, modelPath);
  assert.equal(input.voiceOptions.indexRate, 0);
  assert.equal(input.voiceOptions.speakerId, 0);
  assert.equal(input.voiceOptions.rmsMixRate, 0.75);
});

test("a free-choice QQ request scans the local library first and forwards configured random terms", async (t) => {
  const { coordinator, calls, songs } = await fixture(t);
  const job = {
    id: "job-random",
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
    status: "resolving" as const,
    progress: 1,
    stage: { name: "resolving", label: "finding", progress: 1 },
    voiceId: "source-passthrough",
    cancelRequested: false,
    request: request({
      random: true,
      outputKind: "clip",
      clipDurationSec: 30,
    }),
  };
  const result = await coordinator.run(job, progress());
  assert.equal(calls.find.length, 0);
  assert.equal(calls.random.length, 1);
  assert.equal(calls.random[0]?.localDirectory, songs);
  assert.equal("searchTerms" in calls.random[0]!, false);
  assert.deepEqual(
    (calls.pipeline[0] as { selection: unknown }).selection,
    { kind: "clip", startSec: 45, durationSec: 30 },
  );
  assert.equal(result.track.rangeStartSec, 45);
});

test("a mount-only voice cannot be sent to another engine or used without a pinned config", async (t) => {
  const f = await fixture(t, {
    external: { async runCover() { throw new Error("unexpected submission"); } },
  });
  const now = "2026-12-18T00:00:00.000Z";
  await f.repo.update((state) => {
    const index = state.voices.findIndex(v => v.id === BUILTIN_DFY_VOICE_ID);
    state.voices[index] = builtinDfyVoice(now, {
      externalMountId: "dfy",
      externalMountConfigId: "config-engine-a",
    });
  });
  for (const configId of ["config-engine-b", undefined]) {
    await assert.rejects(f.coordinator.run({
      id: "job-wrong-engine",
      createdAt: now,
      updatedAt: now,
      status: "resolving",
      progress: 1,
      stage: { name: "resolving", label: "finding", progress: 1 },
      voiceId: BUILTIN_DFY_VOICE_ID,
      cancelRequested: false,
      request: request({ songQuery: "夜航", voiceId: BUILTIN_DFY_VOICE_ID }),
      execution: { backend: "external", configId },
    }, progress()), /重新检测/);
  }
});

test("external execution skips local runtime resolution and publishes the external result", async (t) => {
  const f = await fixture(t);
  await f.repo.update((state) => {
    state.settings.runtime = {
      ...state.settings.runtime,
      ffmpegPath: "",
      ffprobePath: "",
      msstPythonPath: "",
      msstRoot: "",
      msstScriptPath: "",
      msstConfigPath: "",
      msstModelPath: "",
      rvcPythonPath: "",
      rvcRoot: "",
      rvcCliPath: "",
    };
  });
  let runnerCalls = 0;
  const unavailableRunner = {
    async run() {
      runnerCalls += 1;
      throw new Error("local runner must not be used");
    },
  } as unknown as ProcessRunner;
  let observedUserCancellation: boolean | undefined;
  const inputs: unknown[] = [];
  const external = {
    async runCover(input: unknown, externalProgress: {
      isUserCancellation?: () => boolean;
    }) {
      inputs.push(structuredClone(input));
      observedUserCancellation = externalProgress.isUserCancellation?.();
      return {
        audio: {
          wavPath: join(f.exports, "external.wav"),
          mp3Path: join(f.exports, "external.mp3"),
          wavBytes: 1234,
          wavSha256: "c".repeat(64),
          mp3Bytes: 456,
          mp3Sha256: "d".repeat(64),
          durationSec: 120,
          wavInfo: {
            formatTag: 1,
            encoding: "pcm" as const,
            channels: 1,
            sampleRate: 44_100,
            byteRate: 88_200,
            blockAlign: 2,
            bitsPerSample: 16,
            dataBytes: 1234 - 44,
            durationSec: 120,
          },
        },
        recipe: {
          pipelineVersion: "external-v1",
          backend: "external",
          configId: "config-ext-001",
          externalJobId: "remote-job-1",
        },
        recipeHash: "e".repeat(64),
      };
    },
  };
  const coordinator = new CoverCoordinator({
    repo: f.repo,
    dataRoot: f.data,
    source: f.source,
    pipeline: f.pipeline,
    runner: unavailableRunner,
    random: () => 0.5,
    external,
    prepareWorkRoot: async () => {},
  });
  const job = {
    id: "job-external-1",
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
    status: "resolving" as const,
    progress: 1,
    stage: { name: "resolving", label: "finding", progress: 1 },
    voiceId: "source-passthrough",
    cancelRequested: false,
    request: request({
      songQuery: "夜航",

      outputKind: "full",
    }),
    execution: { backend: "external" as const, configId: "config-ext-001" },
  };
  const result = await coordinator.run(job, {
    ...progress(),
    isUserCancellation: () => true,
  });
  assert.equal(runnerCalls, 0);
  assert.equal(f.calls.pipeline.length, 0);
  assert.equal(inputs.length, 1);
  assert.equal(observedUserCancellation, true);
  const input = inputs[0] as {
    configId: string;
    maxResultBytes: number;
    selection: { kind: string };
    voice: { kind: string; modelPath?: string };
  };
  assert.equal(input.configId, "config-ext-001");
  assert.equal(input.maxResultBytes, (await f.repo.read()).settings.maxDownloadBytes);
  assert.deepEqual(input.selection, { kind: "full" });
  assert.equal(input.voice.kind, "source-passthrough");
  assert.equal(input.voice.modelPath, undefined);
  assert.equal(result.track.durationSec, 120);
  assert.equal(result.track.recipe.backend, "external");

  // A local copy may coexist, but a verified mount on this engine needs no upload.
  await f.repo.update((state) => {
    const index = state.voices.findIndex(v => v.id === BUILTIN_DFY_VOICE_ID);
    state.voices[index] = builtinDfyVoice(state.updatedAt, {
      storageRoot: f.voices,
      externalMountId: "dfy",
      externalMountConfigId: job.execution.configId,
    });
  });
  await coordinator.run({
    ...job,
    voiceId: BUILTIN_DFY_VOICE_ID,
    request: { ...job.request, voiceId: BUILTIN_DFY_VOICE_ID, voiceMode: "rvc" },
  }, progress());
  const mounted = inputs[1] as { voice: { mountedVoiceId?: string; modelPath: string } };
  assert.equal(mounted.voice.mountedVoiceId, "dfy");
  assert.equal(mounted.voice.modelPath, "");
});

test("external file delivery without an MP3 remains WAV-valid but file-ineligible", async (t) => {
  const f = await fixture(t);
  const external = {
    async runCover() {
      return {
        audio: {
          wavPath: join(f.exports, "external.wav"),
          wavBytes: 1234,
          wavSha256: "c".repeat(64),
          durationSec: 120,
          wavInfo: {
            formatTag: 1,
            encoding: "pcm" as const,
            channels: 2,
            sampleRate: 44_100,
            byteRate: 176_400,
            blockAlign: 4,
            bitsPerSample: 16,
            dataBytes: 1234 - 44,
            durationSec: 120,
          },
        },
        recipe: {
          pipelineVersion: "external-v1",
          backend: "external",
          configId: "config-ext-001",
          externalJobId: "remote-job-no-mp3",
        },
        recipeHash: "f".repeat(64),
      };
    },
  };
  const coordinator = new CoverCoordinator({
    repo: f.repo,
    dataRoot: f.data,
    source: f.source,
    pipeline: f.pipeline,
    runner: f.runner,
    external,
    prepareWorkRoot: async () => {},
  });
  const job = {
    id: "job-external-no-mp3",
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
    status: "resolving" as const,
    progress: 1,
    stage: { name: "resolving", label: "finding", progress: 1 },
    voiceId: "source-passthrough",
    cancelRequested: false,
    request: request({
      songQuery: "夜航",
      outputKind: "full",
      deliverToQQ: true,
      deliveryFormat: "file",
      qqTarget: {
        channel: "qq",
        account: "robot",
        peer: "direct:123456",
        sender: "123456",
        sessionId: "session-1",
      },
    }),
    execution: { backend: "external" as const, configId: "config-ext-001" },
  };
  const result = await coordinator.run(job, progress());
  assert.equal(result.track.mimeType, "audio/wav");
  assert.equal(result.track.mp3Path, undefined);
  assert.equal(result.track.mp3SizeBytes, undefined);
  assert.equal(result.track.mp3Sha256, undefined);
  assert.equal(result.track.delivery.state, "pending");
  assert.equal(result.track.delivery.format, "file");
});

test("an external resume uses the persisted source identity instead of choosing a new song", async (t) => {
  const f = await fixture(t);
  await f.repo.update((state) => {
    state.songs.push({
      id: f.asset.id,
      title: f.asset.title,
      artist: f.asset.artist,
      source: "jbsou",
      sourceSite: "jbsou",
      sourceUrl: "https://www.jbsou.cn/",
      sha256: f.asset.sha256,
      durationSec: null,
      sizeBytes: f.asset.bytes,
      createdAt: f.asset.acquiredAt,
      localPath: f.asset.hostPath,
    });
  });
  const inputs: Array<{
    configId?: string;
    externalJobId?: string;
    sourceSongId?: string;
    sourceSha256: string;
    voice: { name: string; fingerprint?: string };
    selection: { kind: string; startSec?: number | null; durationSec?: number };
  }> = [];
  const coordinator = new CoverCoordinator({
    repo: f.repo,
    dataRoot: f.data,
    source: f.source,
    pipeline: f.pipeline,
    runner: f.runner,
    external: {
      async runCover(input) {
        inputs.push(structuredClone(input));
        return {
          audio: {
            wavPath: join(f.exports, "resumed.wav"),
            wavBytes: 1234,
            wavSha256: "c".repeat(64),
            durationSec: 120,
            wavInfo: {
              formatTag: 1,
              encoding: "pcm" as const,
              channels: 1,
              sampleRate: 44_100,
              byteRate: 88_200,
              blockAlign: 2,
              bitsPerSample: 16,
              dataBytes: 1190,
              durationSec: 120,
            },
          },
          recipe: {
            pipelineVersion: "external-v1",
            backend: "external",
            externalJobId: "remote-job-resume",
            selection: structuredClone(input.selection),
          },
          recipeHash: "e".repeat(64),
        };
      },
    },
    prepareWorkRoot: async () => {},
  });
  const job = {
    id: "job-external-resume-source",
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
    status: "resolving" as const,
    progress: 20,
    stage: { name: "external-resume", label: "恢复外部任务", progress: 20 },
    voiceId: "source-passthrough",
    cancelRequested: false,
    request: request({ random: true, outputKind: "full" }),
    execution: {
      backend: "external" as const,
      configId: "config-ext-resume",
      externalJobId: "remote-job-resume",
      submitState: "submitted" as const,
      sourceSongId: f.asset.id,
      sourceSha256: f.asset.sha256,
    },
  };

  const result = await coordinator.run(job, progress());
  assert.equal(f.calls.find.length, 0);
  assert.equal(f.calls.random.length, 0);
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0]?.externalJobId, "remote-job-resume");
  assert.equal(inputs[0]?.sourceSongId, f.asset.id);
  assert.equal(inputs[0]?.sourceSha256, f.asset.sha256);
  assert.equal(result.track.title, f.asset.title);

  const submittedVoice = { name: "提交时的音色", fingerprint: "f".repeat(64) };
  const voiceId = "no-longer-installed";
  const resumed = await coordinator.run({
    ...job, voiceId,
    request: { ...job.request, voiceId, outputKind: "clip", clipDurationSec: 30 },
    execution: { ...job.execution, submittedVoice, submittedClipStartSec: 36.5 },
  }, progress());
  assert.equal(resumed.track.rangeStartSec, 36.5);
  assert.equal(resumed.track.voiceId, voiceId);
  assert.equal(resumed.track.voiceName, submittedVoice.name);
  assert.equal(inputs[1]?.voice.fingerprint, submittedVoice.fingerprint);
  assert.equal(inputs[1]?.externalJobId, "remote-job-resume");

  const legacyRandomClip = await coordinator.run({
    ...job,
    request: {
      ...job.request,
      random: true,
      outputKind: "clip",
      clipDurationSec: 30,
      clipStartSec: undefined,
    },
    execution: { ...job.execution, submittedVoice },
  }, progress());
  assert.equal(legacyRandomClip.track.rangeStartSec, null);
  assert.deepEqual(legacyRandomClip.track.recipe.selection, {
    kind: "clip",
    startSec: null,
    durationSec: 30,
  });
  assert.deepEqual(inputs[2]?.selection, {
    kind: "clip",
    startSec: null,
    durationSec: 30,
  });
  assert.equal(inputs[2]?.externalJobId, "remote-job-resume");
  assert.equal(f.calls.random.length, 0);
});

test("an external cancellation uses the frozen config and exact remote job ID", async (t) => {
  const f = await fixture(t);
  const calls: Array<{
    configId?: string;
    externalJobId: string;
    signal: AbortSignal | undefined;
  }> = [];
  const coordinator = new CoverCoordinator({
    repo: f.repo,
    dataRoot: f.data,
    source: f.source,
    pipeline: f.pipeline,
    runner: f.runner,
    external: {
      async runCover() {
        throw new Error("must not submit while cancelling");
      },
      async cancelCover(input, signal) {
        calls.push({
          ...(input.configId ? { configId: input.configId } : {}),
          externalJobId: input.externalJobId,
          signal,
        });
      },
    },
  });
  const job = {
    id: "job-external-cancel-known",
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
    status: "resolving" as const,
    progress: 40,
    stage: { name: "external-cancel", label: "正在取消", progress: 40 },
    voiceId: "source-passthrough",
    cancelRequested: true,
    request: request({ outputKind: "full" }),
    execution: {
      backend: "external" as const,
      configId: "config-ext-cancel",
      externalJobId: "remote-cancel-exact",
      submitState: "submitted" as const,
      resumeState: "download" as const,
    },
  };
  const cancellationProgress = progress();
  await coordinator.cancel(job, cancellationProgress);
  assert.deepEqual(calls, [
    {
      configId: "config-ext-cancel",
      externalJobId: "remote-cancel-exact",
      signal: cancellationProgress.signal,
    },
  ]);
});

test("an external execution without an external runner fails instead of using local tools", async (t) => {
  const f = await fixture(t);
  const job = {
    id: "job-external-missing",
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
    status: "resolving" as const,
    progress: 1,
    stage: { name: "resolving", label: "finding", progress: 1 },
    voiceId: "source-passthrough",
    cancelRequested: false,
    request: request({
      songQuery: "夜航",
      outputKind: "full",
    }),
    execution: { backend: "external" as const, configId: "config-ext-001" },
  };
  let failure: unknown;
  try {
    await f.coordinator.run(job, progress());
  } catch (error) {
    failure = error;
  }
  assert.equal(
    failure && typeof failure === "object" && "code" in failure
      ? failure.code
      : undefined,
    "external_unavailable",
  );
  assert.match(String(failure), /外部翻唱服务/);
  assert.equal(f.calls.pipeline.length, 0);
});

test("external submission uncertainty is surfaced as a non-retryable job failure", async (t) => {
  const f = await fixture(t);
  const coordinator = new CoverCoordinator({
    repo: f.repo,
    dataRoot: f.data,
    source: f.source,
    pipeline: f.pipeline,
    runner: f.runner,
    external: {
      async runCover() {
        throw new ExternalEngineError("network", { submissionUncertain: true });
      },
    },
    prepareWorkRoot: async () => {},
  });
  const job = {
    id: "job-external-uncertain",
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
    status: "resolving" as const,
    progress: 1,
    stage: { name: "resolving", label: "finding", progress: 1 },
    voiceId: "source-passthrough",
    cancelRequested: false,
    request: request({
      songQuery: "夜航",
      outputKind: "full",
    }),
    execution: { backend: "external" as const, configId: "config-ext-001" },
  };
  let failure: unknown;
  try {
    await coordinator.run(job, progress());
  } catch (error) {
    failure = error;
  }
  assert.equal(
    failure && typeof failure === "object" && "code" in failure
      ? failure.code
      : undefined,
    "external_submission_uncertain",
  );
  assert.equal(
    failure && typeof failure === "object" && "retryable" in failure
      ? failure.retryable
      : undefined,
    false,
  );
  assert.match(String(failure), /可能已经接收任务/);
});

test("each coordinator prepares its shared audio work root only once", async (t) => {
  const prepared: string[] = [];
  const f = await fixture(t, {
    prepareWorkRoot: async (root) => {
      prepared.push(root);
    },
  });
  const makeJob = (id: string) => ({
    id,
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
    status: "resolving" as const,
    progress: 1,
    stage: { name: "resolving", label: "finding", progress: 1 },
    voiceId: "source-passthrough",
    cancelRequested: false,
    request: request({ songQuery: "夜航", outputKind: "clip" }),
  });

  await f.coordinator.run(makeJob("job-prepared-1"), progress());
  await f.coordinator.run(makeJob("job-prepared-2"), progress());

  assert.deepEqual(prepared, [join(f.data, "work")]);
  assert.equal(f.calls.pipeline.length, 2);
});

test("a work-root preparation failure is surfaced without exposing the host path", async (t) => {
  const f = await fixture(t, {
    prepareWorkRoot: async () => {
      throw new Error("icacls failed under C:\\private-path");
    },
  });
  const job = {
    id: "job-work-root-denied",
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
    status: "resolving" as const,
    progress: 1,
    stage: { name: "resolving", label: "finding", progress: 1 },
    voiceId: "source-passthrough",
    cancelRequested: false,
    request: request({ songQuery: "夜航", outputKind: "clip" }),
  };
  let failure: unknown;
  try {
    await f.coordinator.run(job, progress());
  } catch (error) {
    failure = error;
  }
  assert.equal(
    failure && typeof failure === "object" && "code" in failure
      ? failure.code
      : undefined,
    "work_permissions",
  );
  assert.match(String(failure), /临时工作目录/);
  assert.doesNotMatch(String(failure), /private-path/);
  assert.equal(f.calls.pipeline.length, 0);
});

test("tool permission and GPU memory failures receive actionable messages", async (t) => {
  const messages = [
    {
      detail:
        "PermissionError: [Errno 13] Permission denied: 'C:\\private\\work\\job\\stages\\vocals.wav'",
      code: "audio_work_permissions",
      expected: /临时工作目录或所需文件/,
    },
    {
      detail: "RuntimeError: CUDA out of memory while converting the lead vocal",
      code: "audio_gpu_memory",
      expected: /显卡显存不足/,
    },
  ] as const;

  for (const [index, entry] of messages.entries()) {
    const f = await fixture(t, {
      pipeline: {
        async run() {
          throw new AudioPipelineError("TOOL_FAILED", entry.detail, {
            stage: index === 0 ? "separate" : "convert",
          });
        },
      } as unknown as CoverPipeline,
      prepareWorkRoot: async () => {},
    });
    const job = {
      id: `job-mapped-tool-error-${index}`,
      createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-18T00:00:00.000Z",
      status: "resolving" as const,
      progress: 1,
      stage: { name: "resolving", label: "finding", progress: 1 },
      voiceId: "source-passthrough",
      cancelRequested: false,
      request: request({ songQuery: "夜航", outputKind: "clip" }),
    };
    let failure: unknown;
    try {
      await f.coordinator.run(job, progress());
    } catch (error) {
      failure = error;
    }
    assert.equal(
      failure && typeof failure === "object" && "code" in failure
        ? failure.code
        : undefined,
      entry.code,
    );
    assert.match(String(failure), entry.expected);
    assert.doesNotMatch(String(failure), /private/);
  }
});

test("Windows work-root preparation invokes icacls directly with an inheritable Low label", async () => {
  const calls: Array<{
    executable: string;
    args: readonly string[];
    options: Record<string, unknown>;
  }> = [];
  const child = new EventEmitter() as EventEmitter & {
    kill: () => boolean;
  };
  child.kill = () => true;

  await prepareWorkRootForAudioTools("D:\\Whale Song\\work", {
    platform: "win32",
    environment: { SystemRoot: "D:\\Windows" },
    spawnProcess(executable, args, options) {
      calls.push({ executable, args, options: { ...options } });
      queueMicrotask(() => child.emit("close", 0, null));
      return child as never;
    },
  });

  assert.deepEqual(calls, [
    {
      executable: "D:\\Windows\\System32\\icacls.exe",
      args: [
        "D:\\Whale Song\\work",
        "/setintegritylevel",
        "(OI)(CI)L",
      ],
      options: {
        shell: false,
        windowsHide: true,
        stdio: "ignore",
      },
    },
  ]);
});

test("work-root preparation is a no-op outside Windows and reports icacls failures", async () => {
  let called = false;
  await prepareWorkRootForAudioTools("/tmp/whale-song", {
    platform: "linux",
    spawnProcess() {
      called = true;
      throw new Error("must not spawn");
    },
  });
  assert.equal(called, false);

  const child = new EventEmitter() as EventEmitter & {
    kill: () => boolean;
  };
  child.kill = () => true;
  await assert.rejects(
    prepareWorkRootForAudioTools("C:\\WhaleSong\\work", {
      platform: "win32",
      environment: { WINDIR: "C:\\Windows" },
      spawnProcess() {
        queueMicrotask(() => child.emit("close", 5, null));
        return child as never;
      },
    }),
    (error: unknown) =>
      error instanceof WorkRootPreparationError &&
      error.reason === "exit" &&
      error.exitCode === 5,
  );
});

test("website audio with embedded lyrics reaches a finished cover, persists after reopen, and never uses the lyric URL", async t => {
  const song: RemoteSong={id:"source",provider:"opensubsonic",title:"港湾样曲",artist:"原创测试",page:1,sourceIndex:0,
    durationSec:120,downloadUrl:"https://fixture.invalid/audio",mayHaveCompanion:true};
  const body=Buffer.concat([Buffer.from([3,122,104,111,0]),Buffer.from("[00:00.40]风声\n[00:01.20]月光")]);
  const frame=Buffer.alloc(10);frame.write("USLT");frame[7]=body.length;
  const bytes=Buffer.concat([Buffer.from([73,68,51,4,0,0,0,0,0,body.length+10]),frame,body,Buffer.from([0xff,0xfb])]);
  const calls: string[]=[];
  const h=await fixture(t,{source:new SongSource(),musicSite:{
    async search(){calls.push("search");return [song];},
    async download(s){assert.equal(s.id,song.id);calls.push("audio-only");return {bytes,extension:".mp3",mime:"audio/mpeg",sha256:createHash("sha256").update(bytes).digest("hex"),sourceUrl:s.downloadUrl};},
  }});
  const site=explicitMusicSite("https://library.example.net/",true,false);
  await h.repo.update(s=>{s.settings.musicSite=site;});
  const signal=new AbortController().signal;
  const [found]=await h.coordinator.searchConfiguredMusic(song.title,"opensubsonic",site.revision,signal);
  const asset=await h.coordinator.importConfiguredMusic(found,site.revision,signal);
  const job={id:"1234-1234-abcd-1234",createdAt:"2026-12-21T00:00:00.000Z",updatedAt:"2026-12-21T00:00:00.000Z",
    status:"resolving" as const,progress:1,stage:{name:"resolving",label:"test",progress:1},voiceId:"source-passthrough",
    cancelRequested:false,request:request({songId:asset.id,outputKind:"full"})};
  const {track}=await h.coordinator.run(job,progress());
  await h.repo.update(s=>{s.tracks.push(track);});
  const backup=new MemoryConfigAccess();
  const restored=new StateRepository(backup);
  await restored.update(s=>{s.tracks=(JSON.parse(JSON.stringify([track])) as StateRoot["tracks"]);});
  const reopened=new StateRepository(backup);
  assert.deepEqual((await reopened.read()).tracks[0].embeddedLyrics,
    {timed:true,rows:[{ms:400,text:"风声"},{ms:1200,text:"月光"}]});
  assert.equal((await h.repo.read()).songs[0].source,"opensubsonic");
  assert.deepEqual(calls,["search","audio-only"]);
});

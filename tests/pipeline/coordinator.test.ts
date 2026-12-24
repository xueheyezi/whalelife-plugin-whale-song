/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
import { JsonApiClient } from "../../src/sources/json-api.ts";
import { JbsouClient, type SafeHttpResponse } from "../../src/sources/jbsou.ts";
import { WebsiteClient } from "../../src/sources/public-website.ts";
import { SourceError, type RemoteSong, type SongAsset } from "../../src/sources/types.ts";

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

test("named QQ uses verified catalog artist and refuses an ambiguous local cover without any fallback", async (t) => {
  const source = new SongSource();
  let networkCalls = 0;
  const h = await fixture(t, {
    source,
    musicSite: {
      async search() { networkCalls++; return []; },
      async download() { throw new Error("unexpected download"); },
    },
  });
  const title = "海辺のテスト曲";
  const put = async (id: string, trackTitle: string, trackArtist: string) => {
    const inPath = join(h.data, id + ".wav");
    await writeFile(inPath, "synthetic audio stand-in for " + id);
    const asset = await source.importLocalFile(inPath, h.songs, {
      allowedRoots: [h.data], title: trackTitle, artist: trackArtist,
    });
    await h.repo.update(s => s.songs.push({
      id: asset.id, title: asset.title, artist: asset.artist, source: "local-folder",
      sha256: asset.sha256, durationSec: null, sizeBytes: asset.bytes, createdAt: asset.acquiredAt, localPath: asset.hostPath,
    }));
    return asset;
  };
  const cover = await put("cover", title, "例のカバー歌手");
  const original = await put("original", title, "例の原唱歌手");
  await writeFile(join(h.songs, "海辺.wav"), "another shorter unrelated title");
  const enabled = explicitMusicSite("https://library.example.net/",true,true);
  await h.repo.update(s => { s.settings.musicSite = enabled; });
  const run = (id: string, query: string, artist?: string, revision?: string) => h.coordinator.run({
    id, createdAt: "2026-12-18T00:00:00.000Z", updatedAt: "2026-12-18T00:00:00.000Z",
    status: "resolving", progress: 1, stage: { name: "resolving", label: "finding", progress: 1 },
    voiceId: "source-passthrough", cancelRequested: false,
    request: request({ songQuery: query, songArtist: artist, musicSiteRevision: revision,
      qqTarget: { channel: "qq", account: "fixture", sender: "123456789", peer: "direct:123456789", sessionId: "synthetic-private-qq" } }),
  }, progress());
  await assert.rejects(run("platform-suffix", title + " 例の原唱歌手 网易云", undefined, enabled.revision), /不能自动从网易云音乐取歌/);
  await assert.rejects(run("ambiguous", title, undefined, enabled.revision), /多个符合的版本/);
  await assert.rejects(run("wrong-artist", title, "并不存在的歌手"), /精确匹配/);
  await assert.rejects(run("only-substring", "海辺の不同曲"), /精确匹配/);
  assert.equal(networkCalls, 0);
  assert.equal(h.calls.pipeline.length, 0);
  const result = await run("structured", "《" + title + "》", "例の原唱歌手", enabled.revision);
  assert.equal(result.track.artist, "例の原唱歌手");
  assert.equal(result.track.songId, original.id);
  assert.notEqual(result.track.songId, cover.id);
  assert.equal(networkCalls, 0);
  const legacy = await run("legacy-pair", title + " 例の原唱歌手");
  assert.equal(legacy.track.songId, original.id);
  await writeFile(original.hostPath, "same catalog label, changed local bytes");
  await assert.rejects(run("changed-audio", title, "例の原唱歌手", enabled.revision), /原曲文件发生变化/);
  assert.equal(networkCalls, 0);
});

test("authorized QQ library requires the requested artist and will not pick either of two same-title matches", async (t) => {
  const title = "遠い海の試験曲";
  const singer = "架空の原唱";
  const hits: RemoteSong[] = [
    {id:"another-singer", title, artist:"架空の翻唱", provider:"opensubsonic", page:1, sourceIndex:0,
      downloadUrl:"https://fixture.invalid/another", durationSec:120},
    {id:"specified-singer", title, artist:singer, provider:"opensubsonic", page:1, sourceIndex:1,
      downloadUrl:"https://fixture.invalid/original", durationSec:120},
  ];
  const bytes = Buffer.from("authorized fixture only");
  const calls: string[] = [];
  const h = await fixture(t, {
    source:new SongSource(),
    musicSite:{
      async search(query) { calls.push("search:" + query); return hits; },
      async download(result) {
        calls.push("download:" + result.id);
        return {bytes,extension:".wav",mime:"audio/wav",sha256:createHash("sha256").update(bytes).digest("hex"),sourceUrl:result.downloadUrl};
      },
    },
  });
  const enabled = explicitMusicSite("https://library.example.net/",true,true);
  await h.repo.update(s => { s.settings.musicSite = enabled; });
  const run = (id: string, artist?: string) => h.coordinator.run({
    id, createdAt:"2026-12-18T00:00:00.000Z", updatedAt:"2026-12-18T00:00:00.000Z",
    status:"resolving", progress:1, stage:{name:"resolving",label:"finding",progress:1},
    voiceId:"source-passthrough", cancelRequested:false,
    request: request({songQuery:title, songArtist:artist, musicSiteRevision:enabled.revision,
      qqTarget:{channel:"qq",account:"fixture",sender:"123456789",peer:"direct:123456789",sessionId:"synthetic-private-qq"}}),
  }, progress());
  await assert.rejects(run("two-artists"), /多个符合/);
  await assert.rejects(run("missing-artist", "不是其一"), /唯一精确版本/);
  const chosen = await run("specified-artist", singer);
  assert.equal(chosen.track.artist, singer);
  assert.deepEqual(calls,["search:"+title,"search:"+title,"search:"+title,"download:specified-singer"]);
});

test("authorized QQ keeps requested Live and accompaniment versions distinct and recognizes known artist aliases", async (t) => {
  const title="版違いの合成曲";
  const artist="Yorushika";
  const hits:RemoteSong[]=[
    {id:"other",title,artist:"Other Synthetic Artist",provider:"opensubsonic",page:1,sourceIndex:0,
      downloadUrl:"https://fixture.invalid/other",durationSec:100},
    {id:"live",title:title+" Live",artist,provider:"opensubsonic",page:1,sourceIndex:1,
      downloadUrl:"https://fixture.invalid/live",durationSec:100},
    {id:"instrumental",title:title+" 伴奏",artist,provider:"opensubsonic",page:1,sourceIndex:2,
      downloadUrl:"https://fixture.invalid/instrumental",durationSec:100},
    {id:"studio",title,artist,provider:"opensubsonic",page:1,sourceIndex:3,
      downloadUrl:"https://fixture.invalid/studio",durationSec:100},
  ];
  const calls:string[]=[];
  const h=await fixture(t,{source:new SongSource(),musicSite:{
    async search(){calls.push("search");return hits;},
    async download(result){
      calls.push("download:"+result.id);
      const bytes=Buffer.from("authorized version fixture:"+result.id);
      return {bytes,extension:".wav",mime:"audio/wav",sha256:createHash("sha256").update(bytes).digest("hex"),
        sourceUrl:result.downloadUrl};
    },
  }});
  const site=explicitMusicSite("https://library.example.net/",true,true);
  await h.repo.update(state=>{state.settings.musicSite=site;});
  const run=(id:string,query:string,singer:string)=>h.coordinator.run({
    id,createdAt:"2026-12-18T00:00:00.000Z",updatedAt:"2026-12-18T00:00:00.000Z",
    status:"resolving",progress:1,stage:{name:"resolving",label:"finding",progress:1},
    voiceId:"source-passthrough",cancelRequested:false,request:request({
      songQuery:query,songArtist:singer,musicSiteRevision:site.revision,
      qqTarget:{channel:"qq",account:"fixture",sender:"123456789",peer:"direct:123456789",sessionId:"synthetic-private-qq"},
    }),
  },progress());
  const studio=await run("studio-alias",title,"夜鹿");
  assert.equal(studio.track.artist,artist);
  assert.deepEqual(calls,["search","download:studio"]);
  calls.length=0;
  const live=await run("live-alias",title+" Live","ヨルシカ");
  assert.equal(live.track.title,title+" Live");
  assert.equal(live.track.artist,artist);
  assert.deepEqual(calls,["search","download:live"]);
  calls.length=0;
  const instrumental=await run("instrumental",title+" 伴奏","Yorushika");
  assert.equal(instrumental.track.title,title+" 伴奏");
  assert.deepEqual(calls,["search","download:instrumental"]);
});

test("QQ public website ignores other artists and unnamed versions while deduplicating the same version", async (t) => {
  const title="公開サイトの試験曲";
  const artist="架空の原唱";
  const hits:RemoteSong[]=[
    {id:"other-artist",title,artist:"架空の翻唱",provider:"qq",page:1,sourceIndex:0,
      downloadUrl:"",pageUrl:"https://music.example.net/play/other",durationSec:100},
    {id:"studio",title,artist,provider:"qq",page:1,sourceIndex:1,
      downloadUrl:"",pageUrl:"https://music.example.net/play/studio",durationSec:100,mayHaveCompanion:true},
    {id:"studio-duplicate",title,artist,provider:"qq",page:1,sourceIndex:2,
      downloadUrl:"",pageUrl:"https://music.example.net/play/studio-duplicate",durationSec:100,mayHaveCompanion:true},
    {id:"live",title:title+" Live",artist,provider:"qq",page:1,sourceIndex:3,
      downloadUrl:"",pageUrl:"https://music.example.net/play/live",durationSec:100,mayHaveCompanion:true},
    {id:"cover",title:title+" 翻唱版",artist,provider:"qq",page:1,sourceIndex:4,
      downloadUrl:"",pageUrl:"https://music.example.net/play/cover",durationSec:100},
    {id:"instrumental",title:title+" 伴奏",artist,provider:"qq",page:1,sourceIndex:5,
      downloadUrl:"",pageUrl:"https://music.example.net/play/instrumental",durationSec:100},
  ];
  const calls={
    search:[] as Array<{query:string;provider:string;artist:string}>,
    download:[] as Array<{id:string;lyrics:boolean}>,
    lyrics:0,
  };
  const website={
    async search(_site:string,query:string,_signal:AbortSignal,provider:string,requestedArtist?:string){
      calls.search.push({query,provider,artist:requestedArtist ?? ""});
      return hits;
    },
    async download(_site:string,song:RemoteSong,_signal:AbortSignal,_limit:number,options?:{lyrics:boolean}){
      calls.download.push({id:song.id,lyrics:options?.lyrics===true});
      const bytes=Buffer.from("public website audio:"+song.id);
      return {bytes,extension:".wav",mime:"audio/wav",sha256:createHash("sha256").update(bytes).digest("hex"),
        sourceUrl:"https://music.example.net/"};
    },
    async companion(_site:string,_song:RemoteSong){
      calls.lyrics++;
      return {timed:true,rows:[{ms:0,text:"never requested"}]};
    },
    async duration(){return 100;},
  } as unknown as WebsiteClient;
  const h=await fixture(t,{source:new SongSource(),website});
  const site=explicitMusicSite("https://music.example.net/",true,true,true,"website",
    undefined,undefined,"qq",false);
  await h.repo.update(state=>{state.settings.musicSite=site;});
  const run=(id:string,query:string,singer?:string)=>h.coordinator.run({
    id,createdAt:"2026-12-18T00:00:00.000Z",updatedAt:"2026-12-18T00:00:00.000Z",
    status:"resolving",progress:1,stage:{name:"resolving",label:"finding",progress:1},
    voiceId:"source-passthrough",cancelRequested:false,request:request({
      songQuery:query,songArtist:singer,musicSiteRevision:site.revision,
      qqTarget:{channel:"qq",account:"fixture",sender:"123456789",peer:"direct:123456789",sessionId:"synthetic-private-qq"},
    }),
  },progress());
  await assert.rejects(run("wrong-artist",title,"存在しない歌手"),/唯一精确版本/);
  await assert.rejects(run("ambiguous-title-only",title),/多个符合/);
  assert.deepEqual(calls.download,[]);
  const studio=await run("exact-studio",title,artist);
  assert.equal(studio.track.title,title);
  assert.equal(studio.track.artist,artist);
  assert.deepEqual(calls.download,[{id:"studio",lyrics:false}]);
  assert.equal((await h.repo.read()).songs.find(row=>row.id===studio.track.songId)?.attachedLyrics,undefined);
  const live=await run("requested-live",title+" Live",artist);
  assert.equal(live.track.title,title+" Live");
  assert.deepEqual(calls.download.at(-1),{id:"live",lyrics:false});
  const instrumental=await run("requested-instrumental",title+" 伴奏",artist);
  assert.equal(instrumental.track.title,title+" 伴奏");
  assert.deepEqual(calls.download.at(-1),{id:"instrumental",lyrics:false});
  assert.equal(calls.lyrics,0);
  assert.deepEqual(calls.search.slice(-3),[
    {query:title,provider:"qq",artist},
    {query:title+" Live",provider:"qq",artist},
    {query:title+" 伴奏",provider:"qq",artist},
  ]);
});

test("QQ public website takes lyrics only with independent QQ consent and keeps audio when lyrics fail", async (t) => {
  const titleNoConsent="歌词未授权の合成曲";
  const titleConsent="歌词已授权の合成曲";
  const titleLyricFault="歌词取得失败の合成曲";
  const artist="架空の原唱";
  const makeHit=(id:string,title:string):RemoteSong=>({id,title,artist,provider:"website",page:1,sourceIndex:0,
    downloadUrl:"",pageUrl:`https://music.example.net/play/${id}`,durationSec:100,mayHaveCompanion:true});
  const hits=new Map<string,RemoteSong>([
    [titleNoConsent,makeHit("no-consent",titleNoConsent)],
    [titleConsent,makeHit("with-consent",titleConsent)],
    [titleLyricFault,makeHit("lyric-fault",titleLyricFault)],
  ]);
  const calls={
    download:[] as Array<{id:string;lyrics:boolean}>,
    lyrics:[] as string[],
  };
  const website={
    async search(_site:string,query:string){return hits.has(query)?[hits.get(query)!]:[];},
    async download(_site:string,song:RemoteSong,_signal:AbortSignal,_limit:number,options?:{lyrics:boolean}){
      calls.download.push({id:song.id,lyrics:options?.lyrics===true});
      const bytes=Buffer.from("public website retained audio:"+song.id);
      return {bytes,extension:".wav",mime:"audio/wav",sha256:createHash("sha256").update(bytes).digest("hex"),
        sourceUrl:"https://music.example.net/"};
    },
    async companion(_site:string,song:RemoteSong){
      calls.lyrics.push(song.id);
      if(song.id==="lyric-fault")throw new Error("synthetic lyric refusal");
      return {timed:true,rows:[{ms:0,text:"公开网站同步歌词"},{ms:1500,text:"第二行"}]};
    },
    async duration(){return 100;},
  } as unknown as WebsiteClient;
  const h=await fixture(t,{source:new SongSource(),website});
  const studioOnly=explicitMusicSite("https://music.example.net/",true,true,true,"website",
    undefined,undefined,"netease",false);
  await h.repo.update(state=>{state.settings.musicSite=studioOnly;});
  const run=(id:string,title:string,revision:string)=>h.coordinator.run({
    id,createdAt:"2026-12-18T00:00:00.000Z",updatedAt:"2026-12-18T00:00:00.000Z",
    status:"resolving",progress:1,stage:{name:"resolving",label:"finding",progress:1},
    voiceId:"source-passthrough",cancelRequested:false,request:request({
      songQuery:title,songArtist:artist,musicSiteRevision:revision,
      qqTarget:{channel:"qq",account:"fixture",sender:"123456789",peer:"direct:123456789",sessionId:"synthetic-private-qq"},
    }),
  },progress());
  const noConsent=await run("qq-no-consent",titleNoConsent,studioOnly.revision);
  assert.deepEqual(calls.download,[{id:"no-consent",lyrics:false}]);
  assert.equal(calls.lyrics.length,0);
  assert.equal((await h.repo.read()).songs.find(row=>row.id===noConsent.track.songId)?.attachedLyrics,undefined);
  const qqConsent=explicitMusicSite("https://music.example.net/",true,true,false,"website",
    undefined,undefined,"netease",true);
  await h.repo.update(state=>{state.settings.musicSite=qqConsent;});
  const consented=await run("qq-consent",titleConsent,qqConsent.revision);
  assert.deepEqual(calls.download.at(-1),{id:"with-consent",lyrics:true});
  assert.deepEqual((await h.repo.read()).songs.find(row=>row.id===consented.track.songId)?.attachedLyrics?.rows,
    [{ms:0,text:"公开网站同步歌词"},{ms:1500,text:"第二行"}]);
  const fault=await run("qq-lyric-fault",titleLyricFault,qqConsent.revision);
  const saved=(await h.repo.read()).songs.find(row=>row.id===fault.track.songId);
  assert.ok(saved?.localPath);
  assert.equal(saved.attachedLyrics,undefined);
  assert.equal(await readFile(saved.localPath,"utf8"),"public website retained audio:lyric-fault");
  assert.deepEqual(calls.lyrics,["with-consent","lyric-fault"]);
});

test("real JbsouClient through WebsiteClient resolves the selected QQ provider and binds issued lyrics before cover generation", async (t) => {
  const title="煎饼搜完整链路回归曲";
  const artist="指定原唱歌手";
  const targetId="target-101";
  const audio=Buffer.alloc(4096);
  audio.write("RIFF");
  audio.write("WAVE",8);
  const audioUrl=`https://www.jbsou.cn/api.php?get=url&id=${targetId}&type=qq`;
  const lyricUrl=`https://www.jbsou.cn/api.php?get=lrc&id=${targetId}&type=qq`;
  const searchForms:string[]=[];
  const downloaded:string[]=[];
  const lyrics:string[]=[];
  const jbsou=new JbsouClient({
    resolve:async()=>[{address:"8.8.8.8",family:4}],
    transportForTests:async (request):Promise<SafeHttpResponse>=>{
      const url=request.target.url;
      if(url.origin!=="https://www.jbsou.cn")throw new Error("unexpected origin "+url.origin);
      if(url.pathname==="/" && request.method==="GET") {
        return {
          status:200,
          headers:{"set-cookie":"mk_visit=fixture-guest; Path=/; HttpOnly; Secure"},
          body:Buffer.from("<html>煎饼搜</html>"),
        };
      }
      if(url.pathname==="/" && request.method==="POST") {
        assert.equal(request.headers.Cookie,"mk_visit=fixture-guest");
        const form=new URLSearchParams(request.body ?? "");
        searchForms.push(form.toString());
        assert.equal(form.get("input"),title);
        assert.equal(form.get("filter"),"name");
        assert.equal(form.get("type"),"qq");
        assert.equal(form.get("page"),"1");
        return {
          status:200,
          headers:{"content-type":"application/json"},
          body:Buffer.from(JSON.stringify({code:200,data:[
            {songid:"wrong-artist",name:title,artist:"另一位歌手",durationSec:180,
              url:"https://www.jbsou.cn/api.php?get=url&id=wrong-artist&type=qq"},
            {songid:targetId,name:title,artist,durationSec:180,url:audioUrl,lrc:lyricUrl},
            {songid:"live-version",name:title+" Live",artist,durationSec:180,
              url:"https://www.jbsou.cn/api.php?get=url&id=live-version&type=qq"},
          ]})),
        };
      }
      if(url.pathname==="/api.php" && url.searchParams.get("get")==="url") {
        downloaded.push(url.searchParams.get("id") ?? "");
        assert.equal(url.searchParams.get("id"),targetId);
        assert.equal(url.searchParams.get("type"),"qq");
        assert.equal(request.headers.Cookie,"mk_visit=fixture-guest");
        return {
          status:200,
          headers:{"content-type":"audio/wav","content-length":String(audio.length)},
          body:audio,
        };
      }
      if(url.pathname==="/api.php" && url.searchParams.get("get")==="lrc") {
        lyrics.push(url.searchParams.get("id") ?? "");
        assert.equal(url.searchParams.get("id"),targetId);
        assert.equal(url.searchParams.get("type"),"qq");
        return {
          status:200,
          headers:{"content-type":"text/plain; charset=utf-8"},
          body:Buffer.from("[00:00.00]煎饼搜歌词开始\n[00:03.00]第二行"),
        };
      }
      throw new Error("unexpected request "+request.method+" "+url.href);
    },
  });
  const website=new WebsiteClient(
    async()=>[{address:"8.8.8.8",family:4}],
    async()=>{throw new Error("generic website transport must not be used for Jbsou");},
    jbsou,
  );
  const h=await fixture(t,{source:new SongSource(),website});
  const site=explicitMusicSite("https://www.jbsou.cn/",true,true,false,"website",
    undefined,undefined,"qq",true);
  await h.repo.update(state=>{state.settings.musicSite=site;});
  const result=await h.coordinator.run({
    id:"qq-jbsou-real-client",
    createdAt:"2026-12-18T00:00:00.000Z",
    updatedAt:"2026-12-18T00:00:00.000Z",
    status:"resolving",
    progress:1,
    stage:{name:"resolving",label:"finding",progress:1},
    voiceId:"source-passthrough",
    cancelRequested:false,
    request:request({
      songQuery:title,
      songArtist:artist,
      musicSiteRevision:site.revision,
      qqTarget:{channel:"qq",account:"fixture",sender:"123456789",
        peer:"direct:123456789",sessionId:"synthetic-private-qq"},
    }),
  },progress());
  assert.equal(result.track.title,title);
  assert.equal(result.track.artist,artist);
  assert.deepEqual(searchForms,[new URLSearchParams({
    input:title,filter:"name",type:"qq",page:"1",
  }).toString()]);
  assert.deepEqual(downloaded,[targetId]);
  assert.deepEqual(lyrics,[targetId]);
  const saved=(await h.repo.read()).songs.find(song=>song.id===result.track.songId);
  assert.deepEqual(saved?.attachedLyrics?.rows,[
    {ms:0,text:"煎饼搜歌词开始"},
    {ms:3000,text:"第二行"},
  ]);
  assert.deepEqual(await readFile(saved!.localPath!),audio);
  assert.equal(h.calls.pipeline.length,1);
});

test("QQ full output rejects a 30 second website candidate even when no singer was supplied", async (t) => {
  let downloads=0;
  const hit:RemoteSong={
    id:"thirty-second-preview",
    title:"只有三十秒的候选",
    artist:"",
    provider:"website",
    page:1,
    sourceIndex:0,
    downloadUrl:"",
    pageUrl:"https://music.example.net/play/preview",
    durationSec:30,
  };
  const website={
    async search(){return [hit];},
    async download(){downloads+=1;throw new Error("preview must not be downloaded");},
    async companion(){return undefined;},
    async duration(){return 30;},
  } as unknown as WebsiteClient;
  const h=await fixture(t,{source:new SongSource(),website});
  const site=explicitMusicSite("https://music.example.net/",true,true,true,"website",
    undefined,undefined,"qq",false);
  await h.repo.update(state=>{state.settings.musicSite=site;});
  await assert.rejects(h.coordinator.run({
    id:"qq-full-rejects-preview",
    createdAt:"2026-12-18T00:00:00.000Z",
    updatedAt:"2026-12-18T00:00:00.000Z",
    status:"resolving",
    progress:1,
    stage:{name:"resolving",label:"finding",progress:1},
    voiceId:"source-passthrough",
    cancelRequested:false,
    request:request({
      songQuery:hit.title,
      outputKind:"full",
      musicSiteRevision:site.revision,
      qqTarget:{channel:"qq",account:"fixture",sender:"123456789",
        peer:"direct:123456789",sessionId:"synthetic-private-qq"},
    }),
  },progress()),/唯一精确版本/);
  assert.equal(downloads,0);
  assert.equal(h.calls.pipeline.length,0);
});

test("QQ resolves controlled title aliases across an authorized backup and reports only checked sources", async (t) => {
  const primary=explicitMusicSite("https://primary.example.com/",true,true,false,"website",undefined,undefined,"netease",false);
  const backup=explicitMusicSite("https://backup.example.com/",true,true,false,"website",undefined,undefined,"netease",false);
  const wrong:RemoteSong={
    id:"wrong",title:"惑い",artist:"ヨルシカ",provider:"website",page:1,sourceIndex:0,
    downloadUrl:"",pageUrl:"https://primary.example.com/play/1",durationSec:180,
  };
  const exact:RemoteSong={
    id:"exact",title:"アポリア",artist:"ヨルシカ",provider:"website",page:1,sourceIndex:0,
    downloadUrl:"",pageUrl:"https://backup.example.com/play/2",durationSec:180,
  };
  const bytes=Buffer.from("synthetic alias audio");
  const calls:string[]=[];
  const website={
    async search(site:string){
      calls.push(`search:${new URL(site).hostname}`);
      return site.includes("primary") ? [wrong] : [exact];
    },
    async download(site:string,song:RemoteSong){
      calls.push(`download:${new URL(site).hostname}:${song.id}`);
      return {bytes,extension:".wav",mime:"audio/wav",sha256:createHash("sha256").update(bytes).digest("hex"),
        sourceUrl:song.pageUrl};
    },
    async companion(){return undefined;},
    async duration(_site:string,song:RemoteSong){return song.durationSec;},
  } as unknown as WebsiteClient;
  const source=new SongSource();
  source.findOrAcquire=async():Promise<never>=>{throw new SourceError("not_found","本地曲库未找到。");};
  const h=await fixture(t,{source,website});
  await h.repo.update(state=>{state.settings.musicSite=primary;state.settings.musicSiteBackup=backup;});
  const run=(id:string,query:string,artist:string)=>h.coordinator.run({
    id,createdAt:"2026-12-18T00:00:00.000Z",updatedAt:"2026-12-18T00:00:00.000Z",
    status:"resolving",progress:1,stage:{name:"resolving",label:"finding",progress:1},
    voiceId:"source-passthrough",cancelRequested:false,
    request:request({
      songQuery:query,songArtist:artist,outputKind:"full",
      musicSiteRevision:primary.revision,musicSiteBackupRevision:backup.revision,
      qqTarget:{channel:"qq",account:"fixture",sender:"123456789",
        peer:"direct:123456789",sessionId:"synthetic-private-qq"},
    }),
  },progress());

  const result=await run("chinese-alias","困惑","夜鹿");
  assert.equal(result.track.title,"アポリア");
  assert.equal(result.track.artist,"ヨルシカ");
  assert.deepEqual(calls,["search:primary.example.com","search:backup.example.com","download:backup.example.com:exact"]);
  await assert.rejects(run("both-unrelated","不存在的歌","不存在的歌手"),
    /本地、主来源、备选来源均未找到.*唯一精确版本/);
  assert.equal(calls.filter(call=>call.startsWith("download:")).length,1);
});

test("QQ named generic API resolves only the exact artist and ambiguity never downloads", async (t) => {
  const title="Synthetic Japanese Fixture";
  const artist="Original Synthetic Artist";
  const profile={version:1,name:"Owned fixture",documentationUrl:"https://fixture.example.net/docs",auth:"none",
    search:{method:"GET",path:"/search",queryParam:"q",itemsPointer:"/songs",
      fields:{id:"/id",title:"/title",artist:"/artist",durationSec:"/duration",downloadAllowed:"/allowed"}},
    download:{method:"GET",path:"/tracks/{id}/audio"},
  };
  const calls:string[]=[];
  const audio=Buffer.alloc(64);audio.write("RIFF");audio.write("WAVE",8);
  const api=new JsonApiClient({resolve:async()=>[{address:"8.8.8.8",family:4}],transportForTests:async req=>{
    const p=req.target.url.pathname;calls.push(p);
    if(p==="/search")return {status:200,headers:{"content-type":"application/json"},body:Buffer.from(JSON.stringify({songs:[
      {id:"cover",title,artist:"Other Synthetic Cover",duration:40,allowed:true},
      {id:"original",title,artist,duration:40,allowed:true},
    ]}))};
    assert.equal(p,"/tracks/original/audio");
    return {status:200,headers:{"content-type":"audio/wav"},body:audio};
  }});
  const h=await fixture(t,{source:new SongSource(),jsonMusicSite:api});
  const site=explicitMusicSite("https://fixture.example.net/",true,true,false,"json-api",profile,true);
  await h.repo.update(s=>{s.settings.musicSite=site;});
  const run=(id:string,singer?:string)=>h.coordinator.run({
    id,createdAt:"2026-12-18T00:00:00.000Z",updatedAt:"2026-12-18T00:00:00.000Z",
    status:"resolving",progress:1,stage:{name:"resolving",label:"finding",progress:1},
    voiceId:"source-passthrough",cancelRequested:false,request:request({
      songQuery:title,songArtist:singer,musicSiteRevision:site.revision,
      qqTarget:{channel:"qq",account:"fixture",sender:"123456789",peer:"direct:123456789",sessionId:"synthetic-private-qq"},
    }),
  },progress());
  await assert.rejects(run("ambiguous"),/多个符合/);
  await assert.rejects(run("wrong","Nonexistent Artist"),/唯一精确版本/);
  const chosen=await run("right",artist);
  assert.equal(chosen.track.artist,artist);
  assert.equal((await h.repo.read()).songs.find(s=>s.id===chosen.track.songId)?.source,"json-api");
  assert.deepEqual(calls,["/search","/search","/search","/tracks/original/audio"]);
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

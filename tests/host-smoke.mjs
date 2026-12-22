/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import assert from "node:assert/strict";
import {
  copyFile,
  cp,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pluginRoot = resolve(process.env.WHALE_SONG_PLUGIN_ROOT ?? repositoryRoot);
const hostRoot = resolve(
  process.env.WHALE_HOST_ROOT ?? join(repositoryRoot, "..", "whalelife"),
);
const { boot } = await import(pathToFileURL(join(hostRoot, "core", "index.ts")).href);
const { initialiseState } = await import(
  pathToFileURL(join(pluginRoot, "src", "core", "store.ts")).href
);

const logger = {
  info() {},
  warn() {},
  error() {},
};

async function rawRequest(url, input = {}) {
  const target = new URL(url);
  return await new Promise((resolveRequest, reject) => {
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method: input.method ?? "GET",
        headers: input.headers ?? {},
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolveRequest(
            new Response(Buffer.concat(chunks), {
              status: res.statusCode ?? 0,
              headers: res.headers,
            }),
          ),
        );
      },
    );
    req.on("error", reject);
    if (input.body !== undefined) req.write(input.body);
    req.end();
  });
}

async function waitFor(check, timeoutMs = 10_000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  throw new Error(`等待超时：${label}`);
}

async function linkTree(source, target) {
  await mkdir(target, { recursive: true });
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    if (entry.isDirectory()) {
      await linkTree(from, to);
    } else if (entry.isFile()) {
      try {
        await link(from, to);
      } catch {
        await copyFile(from, to);
      }
    } else {
      throw new Error(`发行资产包含特殊文件：${from}`);
    }
  }
}

async function createHost(withQQ) {
  // Keep the probe below the real workspace path. Some Windows temp aliases
  // traverse the short-name junction that WhaleLife correctly rejects.
  const root = await mkdtemp(join(repositoryRoot, ".host-smoke-"));
  const plugin = join(root, "plugins", "whale-song");
  await mkdir(plugin, { recursive: true });
  for (const name of ["plugin.yaml", "index.ts"]) {
    await cp(join(pluginRoot, name), join(plugin, name));
  }
  for (const name of ["src", "web"]) {
    await cp(join(pluginRoot, name), join(plugin, name), { recursive: true });
  }
  const assets = join(pluginRoot, "assets");
  const assetsInfo = await lstat(assets).catch(() => undefined);
  assert.ok(assetsInfo?.isDirectory(), "缺少内置音色资产目录 assets");
  await linkTree(assets, join(plugin, "assets"));
  await mkdir(join(root, "config"), { recursive: true });
  await writeFile(
    join(root, "config", "config.json"),
    JSON.stringify({
      log: { level: "error" },
      web: { port: 0, open_browser_on_start: false },
      providers: [
        {
          id: "test",
          name: "Test",
          base_url: "https://unused.example/v1",
          api_key: "synthetic-secret",
        },
      ],
      models: [
        {
          id: "chat",
          name: "测试模型",
          provider: "test",
          model: "test",
          type: "chat",
          enabled: true,
          context_window: 200000,
        },
      ],
      model_bindings: { chat: "chat" },
      personas: {
        a: {
          name: "A",
          file: "a.md",
          model: "chat",
          permission: "full",
        },
      },
      channels: { web: { persona: "a", permission: "full" } },
      memory: { root: "memory", budget_tokens: 6000 },
      plugin_runtime: { startupTimeoutMs: 15_000 },
    }),
  );
  if (withQQ) {
    const qq = join(root, "plugins", "qq");
    await mkdir(qq, { recursive: true });
    await writeFile(
      join(qq, "plugin.yaml"),
      [
        "id: qq",
        "name: Smoke QQ",
        "description: Real-host optional service fixture.",
        "version: 1.0.0",
        "depends: [web]",
      ].join("\n"),
    );
    await writeFile(
      join(qq, "index.ts"),
      `
export function apply(ctx) {
  const calls = [];
  ctx.provide("qq", {
    outboundVoiceApiVersion: "1.0.0",
    status: () => ({ state: "online" }),
    getSelfId: async () => "robot",
    async sendMedia(input) {
      calls.push({
        kind: "media",
        sessionId: input.sessionId,
        userId: input.userId,
        personaId: input.personaId ?? null,
        actionId: input.actionId,
      });
      return { status: "not_submitted", confirmed: false };
    },
    async mediaDelivery(input) {
      calls.push({ kind: "delivery", actionId: input.actionId });
      return { status: "not_found", confirmed: false };
    },
    async sendText(input) {
      calls.push({
        kind: "text",
        userId: input.userId,
        messageId: input.messageId,
        text: input.text,
      });
      return { status: "sent", messageId: "smoke-note" };
    },
  });
  ctx.web.page("/plugins/qq/smoke", (_req, res) => {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ calls }));
  });
}
`,
    );
  }
  return root;
}

const lyricTrackId = "dda01130-5d3b-42ff-aec1-5551b802fa52";
const linkedSongId = "4cf5ada2-9f04-418f-8efa-3c761f40c112";
const linkedTrackId = "f622ecf7-6371-41f5-8238-a513080d1b21";
const lyricRows = [{ms:0,text:"宿主试验词"},{ms:500,text:"灯塔照水面"}];

async function seedReadyQQVoice(root) {
  // The real host smoke must not depend on the 158.7 MiB optional voice
  // assets or on ModelScope availability. Seed one schema-valid managed voice
  // and one matching local WAV so QQ can queue a job offline; the worker still
  // fails honestly because the RVC/MSST tools are intentionally absent.
  const state = initialiseState("2026-12-20T01:02:03.000Z");
  const voicesRoot = join(root, "plugin-data", "workspace", "voices");
  const songsRoot = join(root, "plugin-data", "workspace", "songs");
  const voiceId = "smoke-ready-voice";
  const directory = join(voicesRoot, voiceId);
  const wavSamples = 16_000;
  const wavDataBytes = wavSamples * 2;
  const wav = Buffer.alloc(44 + wavDataBytes);
  wav.write("RIFF", 0, "ascii");
  wav.writeUInt32LE(36 + wavDataBytes, 4);
  wav.write("WAVE", 8, "ascii");
  wav.write("fmt ", 12, "ascii");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16_000, 24);
  wav.writeUInt32LE(32_000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36, "ascii");
  wav.writeUInt32LE(wavDataBytes, 40);
  await mkdir(songsRoot, { recursive: true });
  await writeFile(join(songsRoot, "夜航.wav"), wav);
  state.voices.push({
    id: voiceId,
    name: "宿主烟测音色",
    kind: "custom-rvc",
    origin: "imported",
    status: "ready",
    stepCount: null,
    sourceDurationSec: null,
    clipCount: null,
    estimatedMinutes: null,
    createdAt: state.updatedAt,
    updatedAt: state.updatedAt,
    storageRoot: voicesRoot,
    modelPath: join(directory, "model.pth"),
    modelSha256: "b".repeat(64),
    description: "仅用于真实宿主烟测的受管音色。",
    modelVersion: "v2",
    sampleRateHz: 40000,
  });
  state.settings.defaultVoiceId = voiceId;
  state.tracks.push({
    id: lyricTrackId, title: "港湾试验成品", artist: "", songId: null, voiceId, voiceName: "宿主烟测音色",
    outputKind: "full", rangeStartSec: 0, rangeDurationSec: 1, durationSec: 1,
    format: "wav", mimeType: "audio/wav", sizeBytes: wav.length, sha256: "c".repeat(64),
    createdAt: state.updatedAt, filePath: join(songsRoot,"夜航.wav"), recipe: {},
    embeddedLyrics: {timed:true,rows:lyricRows},
    delivery: {state:"not_requested",actionId:"not-requested",format:"voice",fileSha256:"c".repeat(64),updatedAt:state.updatedAt},
  });
  state.songs.push({id:linkedSongId,title:"配对原曲测试",artist:"夹具",source:"upload",sha256:"c".repeat(64),
    durationSec:1,sizeBytes:wav.length,createdAt:state.updatedAt,localPath:join(songsRoot,"夜航.wav")});
  const linkedTrack = {...state.tracks[0],id:linkedTrackId,songId:linkedSongId,title:"验证原曲歌词",embeddedLyrics:undefined};
  state.tracks.push(linkedTrack);
  const stateFile = join(root, "plugins", "whale-song", "data", "state.json");
  await mkdir(dirname(stateFile), { recursive: true });
  await writeFile(stateFile, JSON.stringify(state, null, 2));
}

async function runScenario(withQQ) {
  const root = await createHost(withQQ);
  const previousDataRoot = process.env.WHALE_SONG_DATA_DIR;
  process.env.WHALE_SONG_DATA_DIR = join(root, "plugin-data");
  if (withQQ) await seedReadyQQVoice(root);
  let app;
  try {
    app = await boot(root);
    const record = app.runtime.records.get("whale-song");
    assert.equal(record?.status, "active", record?.error ?? "鲸鱼歌声未激活");
    const port = app.web.server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const login = await fetch(`${baseUrl}/api/login`, {
      method: "POST",
      body: "{}",
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie);
    const headers = { Cookie: cookie };

    const page = await fetch(`${baseUrl}/plugins/whale-song/settings`, { headers });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /鲸鱼歌声/);
    const script = await fetch(`${baseUrl}/plugins/whale-song/app.js`, { headers });
    assert.equal(script.status, 200);
    assert.match(await script.text(), /createMediaElementSource/);
    const lyricsModule = await fetch(`${baseUrl}/plugins/whale-song/player-lyrics.js`, { headers });
    assert.equal(lyricsModule.status, 200);
    assert.match(lyricsModule.headers.get("content-type") || "", /javascript/);
    assert.match(await lyricsModule.text(), /function createLyricsPlayer/);
    const stateResponse = await fetch(`${baseUrl}/plugins/whale-song/api/state`, {
      headers,
    });
    assert.equal(stateResponse.status, 200);
    const stateBody = await stateResponse.json();
    assert.equal(stateBody.ok, true);
    const lyricRoute = `${baseUrl}/plugins/whale-song/api/lyrics?id=${lyricTrackId}`;
    if (withQQ) {
      const track = stateBody.state.tracks.find(item=>item.id===lyricTrackId);
      assert.equal(track?.hasEmbeddedLyrics,true);
      assert.equal(track.embeddedLyrics,undefined);
      const response = await fetch(lyricRoute,{headers});
      assert.equal(response.status,200);
      assert.equal(response.headers.get("cache-control"),"no-store");
      assert.deepEqual((await response.json()).lyrics,{timed:true,rows:lyricRows});
    } else {
      assert.equal((await fetch(lyricRoute,{headers})).status,404);
    }
    const linkedRoute = `${baseUrl}/plugins/whale-song/api/lyrics?id=${linkedTrackId}`;
    if (withQQ) {
      assert.equal((await (await fetch(linkedRoute,{headers})).json()).lyrics,null);
      const attached = await fetch(`${baseUrl}/plugins/whale-song/api/action`,{
        method:"POST",headers:{...headers,Origin:baseUrl,"Content-Type":"application/json","x-whale-song-csrf":stateBody.state.csrfToken},
        body:JSON.stringify({action:"save-original-lyrics",songId:linkedSongId,lyrics:"[00:00.500]测试绑定"}),
      });
      assert.equal(attached.status,200);
      assert.deepEqual((await (await fetch(linkedRoute,{headers})).json()).lyrics,{timed:true,rows:[{ms:500,text:"测试绑定"}]});
      const linkedState=(await (await fetch(`${baseUrl}/plugins/whale-song/api/state`,{headers})).json()).state;
      assert.equal(linkedState.songs.find(row=>row.id===linkedSongId).hasAttachedLyrics,true);
      assert.equal(linkedState.songs.find(row=>row.id===linkedSongId).attachedLyrics,undefined);
      assert.equal(linkedState.tracks.find(row=>row.id===linkedTrackId).hasAttachedLyrics,true);
    }
    const onlineRoute = `${baseUrl}/plugins/whale-song/api/online-lyrics`;
    const lookup = (consent, extra = {}) => fetch(onlineRoute,{
      method:"POST", headers:{...headers,Origin:baseUrl,"Content-Type":"application/json",
        "x-whale-song-csrf":stateBody.state.csrfToken,...extra},
      body:JSON.stringify({trackId:lyricTrackId,consent}),
    });
    assert.equal((await lookup(false)).status,403);
    assert.equal((await lookup(true,{"x-whale-song-csrf":"missing-session-token"})).status,403);
    assert.deepEqual((await (await lookup(true)).json()).result,{state:"not-eligible"});
    assert.equal(stateBody.state.qq.available, withQQ);
    assert.equal(stateBody.state.qq.voiceApi, withQQ);
    assert.equal(stateBody.state.qq.fileApi, false);
    assert.equal(stateBody.state.config.directories?.tools?.configured ?? false, true);
    assert.match(stateBody.state.paths.tools, /workspace[\\/]tools$/i);
    const builtin = stateBody.state.voices.find(
      (voice) => voice.origin === "builtin",
    );
    assert.equal(builtin?.id, "builtin-dfy-yu01");
    assert.equal(builtin?.kind, "builtin-rvc");
    assert.equal(builtin?.status, "missing");
    assert.equal(builtin?.author, "铭言sir");
    assert.equal(builtin?.license, "CC BY-NC-SA 4.0");
    assert.equal(
      Object.hasOwn(builtin ?? {}, "modelPath") ||
        Object.hasOwn(builtin ?? {}, "indexPath") ||
        Object.hasOwn(builtin ?? {}, "storageRoot"),
      false,
    );

    if (!withQQ) {
      const csrfToken = stateBody.state.csrfToken;
      assert.match(csrfToken, /^[a-f0-9]{64}$/);
      const toolsDir = join(root, "user-tools");
      const saved = await fetch(`${baseUrl}/plugins/whale-song/api/action`, {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
          Origin: baseUrl,
          "x-whale-song-csrf": csrfToken,
        },
        body: JSON.stringify({
          action: "choose-dir",
          pathKey: "tools",
          path: toolsDir,
        }),
      });
      assert.equal(saved.status, 200, await saved.text());
      const configured = await (
        await fetch(`${baseUrl}/plugins/whale-song/api/state`, { headers })
      ).json();
      assert.equal(configured.state.config.directories.tools.configured, true);
      assert.equal(configured.state.paths.tools, toolsDir);

      assert.deepEqual(configured.state.config.musicSite, {url:"",enabled:false,qqFallback:false});
      async function musicAction(action, fields = {}) {
        return fetch(`${baseUrl}/plugins/whale-song/api/action`, {
          method:"POST", headers:{...headers,"Content-Type":"application/json",Origin:baseUrl,"x-whale-song-csrf":csrfToken},
          body:JSON.stringify({action,...fields}),
        });
      }
      const beforeMusic = await musicAction("search-music-site",{query:"合成测试"});
      assert.equal(beforeMusic.status,400);
      assert.match((await beforeMusic.json()).error,/尚未启用/);
      const savedMusic = await musicAction("save-music-site", {url:"https://library.example.net/",confirmed:true,qqFallback:false,apiKey:"fixture-only-key-0123456789",studioLyricsConsent:true});
      assert.equal(savedMusic.status,200);
      assert.equal((await (await fetch(`${baseUrl}/plugins/whale-song/api/state`,{headers})).json()).state.config.musicSite.studioAutoLyrics,true);
      const clearedMusic = await musicAction("save-music-site", {url:null});
      assert.equal(clearedMusic.status,200);
      assert.deepEqual((await (await fetch(`${baseUrl}/plugins/whale-song/api/state`,{headers})).json()).state.config.musicSite,{url:"",enabled:false,qqFallback:false});
      const effectsSaved = await fetch(`${baseUrl}/plugins/whale-song/api/action`, {
        method: "POST", headers: { ...headers, "Content-Type": "application/json", Origin: baseUrl,
          "x-whale-song-csrf": csrfToken },
        body: JSON.stringify({ action: "save-config", patch: {
          defaultKeySemitones: 3, effects: { stereo: false, leadGain: 0.84, roomDb: -28 },
        } }),
      });
      assert.equal(effectsSaved.status, 200, await effectsSaved.text());
      const effectsConfig = (await (await fetch(`${baseUrl}/plugins/whale-song/api/state`, { headers })).json()).state.config;
      assert.equal(effectsConfig.defaultKeySemitones, 3);
      assert.equal(effectsConfig.effects.stereo, false);
      assert.equal(effectsConfig.effects.leadGain, 0.84);
      assert.equal(effectsConfig.effects.roomDb, -28);
      assert.equal(effectsConfig.naturalEffects.stereo, true);

      const uploaded = await fetch(
        `${baseUrl}/plugins/whale-song/api/upload?purpose=voice-model&batch=smoke-upload-batch&name=smoke.pth`,
        {
          method: "POST",
          headers: {
            ...headers,
            "Content-Type": "application/octet-stream",
            Origin: baseUrl,
            "x-whale-song-csrf": csrfToken,
          },
          body: Buffer.from("not-a-real-model"),
        },
      );
      assert.equal(uploaded.status, 201, await uploaded.text());
    } else {
      await waitFor(
        () => app.tools.entries.has("whale_song_sing"),
        5_000,
        "QQ 点歌工具注册",
      );
      const session = {
        id: await app.sessions.current(),
        permission: "full",
        channel: "qq",
        account: "robot",
        peer: "direct:123456",
        sender: "123456",
        personaId: "a",
      };
      const legacy = await app.tools.call(
        "whale_song_sing",
        { song: "夜航", voice: "原声伴唱", kind: "voice" },
        session,
      );
      assert.equal(legacy.ok, true);
      assert.equal(legacy.result.ok, false);
      assert.match(legacy.result.message, /原声伴唱已停用/);
      const first = await app.tools.call(
        "whale_song_sing",
        { song: "夜航", kind: "voice" },
        session,
      );
      assert.equal(first.ok, true, JSON.stringify(first));
      assert.equal(first.result.ok, true);
      const persistedState = JSON.parse(
        await readFile(
          join(root, "plugins", "whale-song", "data", "state.json"),
          "utf8",
        ),
      );
      assert.equal(
        persistedState.jobs.find((job) => job.id === first.result.jobId)?.voiceId,
        "smoke-ready-voice",
      );

      const denied = await app.tools.call(
        "whale_song_sing",
        { song: "夜航" },
        { ...session, permission: "ask" },
      );
      assert.equal(denied.ok, false);

      await waitFor(
        async () => {
          const status = await app.tools.call(
            "whale_song_status",
            { job_id: first.result.jobId },
            session,
          );
          return status.ok && status.result.job?.status === "failed";
        },
        8_000,
        "后台点歌任务自动执行并失败",
      );
      const qqLog = await waitFor(
        async () => {
          const response = await fetch(`${baseUrl}/plugins/qq/smoke`, { headers });
          assert.equal(response.status, 200);
          const body = await response.json();
          return body.calls.some((entry) => entry.kind === "text") ? body.calls : null;
        },
        5_000,
        "失败消息反馈原 QQ 私聊",
      );
      const notices = qqLog.filter((entry) => entry.kind === "text");
      assert.equal(notices.length, 1);
      assert.equal(notices[0].userId, "123456");
      assert.match(notices[0].text, /没有完成/);
      assert.equal(qqLog.some((entry) => entry.kind === "media"), false);

      const transient = await app.tools.call(
        "whale_song_sing",
        { song: "夜航" },
        { ...session, id: "other-session", transientContext: true },
      );
      assert.equal(transient.ok, true);
      assert.equal(transient.result.ok, false);
      assert.match(transient.result.message, /临时外部资料/);
    }

    await app.runtime.action("whale-song", "stop");
    assert.equal(app.runtime.records.get("whale-song")?.status, "stopped");
    const stopped = await rawRequest(`${baseUrl}/plugins/whale-song/settings`, {
      headers,
    });
    assert.notEqual(stopped.status, 200);
    await app.runtime.action("whale-song", "start");
    assert.equal(app.runtime.records.get("whale-song")?.status, "active");
    const restarted = await fetch(`${baseUrl}/plugins/whale-song/settings`, { headers });
    assert.equal(restarted.status, 200);
    if (withQQ) {
      assert.deepEqual((await (await fetch(lyricRoute,{headers})).json()).lyrics.rows,lyricRows);
      assert.deepEqual((await (await fetch(linkedRoute,{headers})).json()).lyrics.rows,[{ms:500,text:"测试绑定"}]);
    }
  } finally {
    if (previousDataRoot === undefined) delete process.env.WHALE_SONG_DATA_DIR;
    else process.env.WHALE_SONG_DATA_DIR = previousDataRoot;
    await app?.close().catch((error) => logger.warn(error));
    await rm(root, { recursive: true, force: true });
  }
}

await runScenario(false);
await runScenario(true);
console.log("Whale Song real-host smoke: PASS (without and with optional QQ)");

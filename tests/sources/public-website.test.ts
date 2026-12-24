/*! Copyright (c) 2026 Whale Song contributors. SPDX-License-Identifier: AGPL-3.0-only */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WebsiteClient } from "../../src/sources/public-website.ts";
import {
  explicitMusicSite,
  sanitiseSavedMusicSite,
  websiteUrl,
} from "../../src/sources/configured-site.ts";
import { initialiseState, MemoryConfigAccess, StateRepository } from "../../src/core/store.ts";
import { CoverCoordinator } from "../../src/pipeline/coordinator.ts";
import { SongSource } from "../../src/sources/import.ts";
import { WhaleSongActions } from "../../src/web/actions.ts";
import type { JobQueue } from "../../src/jobs/queue.ts";
import type { UploadStore } from "../../src/web/uploads.ts";
import type { SafeTransport } from "../../src/sources/pinned-https.ts";

const dns = async () => [{ address: "8.8.8.8", family: 4 as const }];
const ok = (source: string | Buffer) => ({ status: 200, headers: {}, body: Buffer.from(source) });
const signal = AbortSignal.timeout(15000);
const home = "https://music.example.org/";
const form = '<form action="/find"><input type="search" name="keyword"></form>';
const table = '<ul><li><a href="/song/101">测试原曲</a><span class="artist">作者</span><span>03:12</span></li></ul>';
const siteInput = {
  url: "music.example.org",
  mode: "website",
  confirmed: true,
  qqFallback: false,
  studioLyricsConsent: true,
};

test("普通公开网站默认留空，保存来源、音源与两项歌词授权", async () => {
  assert.equal(initialiseState().settings.musicSite, undefined);
  const cfg = explicitMusicSite(
    siteInput.url,
    true,
    true,
    true,
    "website",
    undefined,
    undefined,
    "qq",
    true,
  );
  assert.equal(cfg.schema, "public-website-v1");
  assert.equal(cfg.url, home);
  assert.equal(cfg.provider, "qq");
  assert.equal(cfg.qqFallback, true);
  assert.equal(cfg.studioAutoLyrics, true);
  assert.equal(cfg.qqAutoLyrics, true);
  assert.deepEqual(sanitiseSavedMusicSite(cfg), cfg);
  assert.throws(
    () => explicitMusicSite(home, true, false, true, "website", undefined, undefined, "netease", true),
    /QQ 点歌/,
  );
  assert.throws(
    () => explicitMusicSite(home, true, false, false, "website", undefined, undefined, "bad"),
    /搜索音源/,
  );
  for (const url of [
    "127.0.0.1",
    "file:///x",
    "http://example.org",
    "user@site.example.net",
    "localhost",
    "example.org/?token=secret",
    "https://site.example.org:8080",
  ]) {
    assert.throws(() => websiteUrl(url));
  }
});

test("公开网站只跟随同站详情，并在主动请求时读取同一页面提供的 LRC", async () => {
  const audio = Buffer.alloc(4096);
  audio.write("RIFF");
  audio.write("WAVE", 8);
  const api = new WebsiteClient(dns, async (request) => {
    const url = request.target.url;
    if (url.pathname === "/") return ok(form);
    if (url.pathname === "/find") {
      assert.equal(url.searchParams.get("keyword"), "测试原曲");
      return ok(table);
    }
    if (url.pathname === "/song/101") {
      return ok('<a download href="/music.wav">下载歌曲</a><a href="/music.lrc">下载歌词</a>');
    }
    if (url.pathname === "/music.wav") return ok(audio);
    if (url.pathname === "/music.lrc") return ok("[00:00.00]开始\n[00:03.00]测试");
    throw new Error("unexpected URL " + url.href);
  });
  const [song] = await api.search(home, "测试原曲", signal, "netease", "作者");
  assert.equal(song.title, "测试原曲");
  assert.equal(song.artist, "作者");
  assert.equal(song.durationSec, 192);
  assert.equal(song.pageUrl, home + "song/101");
  const downloaded = await api.download(home, song, signal, 8192);
  assert.deepEqual(downloaded.bytes, audio);
  assert.equal(downloaded.extension, ".wav");
  assert.equal(song.lyricUrl, home + "music.lrc");
  assert.deepEqual((await api.companion(home, song, signal))?.rows, [
    { ms: 0, text: "开始" },
    { ms: 3000, text: "测试" },
  ]);
});

test("搜索结果不会被误绑定到外站、伪造文件或其他歌曲的歌词", async () => {
  for (const response of [
    ok("<body>not audio</body>"),
    { status: 302, headers: { location: "https://cdn.example.net/x.wav" }, body: Buffer.alloc(0) },
  ]) {
    const api = new WebsiteClient(dns, async (request) => {
      const url = request.target.url;
      if (url.pathname === "/") return ok(form);
      if (url.pathname === "/find") {
        return ok(
          '<ul><li><a href="//other.example.net/song/99">不匹配</a></li>' +
          '<li><a href="/song/1">原曲</a></li></ul>',
        );
      }
      if (url.pathname === "/song/1") {
        return ok(
          '<a download href="/music.wav">下载</a>' +
          '<a href="/a.lrc">歌词</a><a href="/b.lrc">歌词</a>',
        );
      }
      return response;
    });
    const hits = await api.search(home, "原曲", signal);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].lyricUrl, undefined);
    await assert.rejects(api.download(home, hits[0], signal, 4096), /有效音频|跳转/);
  }
});

test("手动原站域名（歌曲海）保存与旧配置升级都保持纯手动，不在后台发请求", async () => {
  const saved = explicitMusicSite("https://www.gequhai.com/", true, true, true, "website", undefined, undefined, "qq", true);
  assert.equal(saved.schema, "manual-website-v1");
  assert.equal(saved.qqFallback, false);
  assert.equal(saved.provider, undefined);
  assert.equal(saved.studioAutoLyrics, undefined);
  assert.equal(saved.qqAutoLyrics, undefined);
  assert.deepEqual(sanitiseSavedMusicSite(saved), saved);

  const legacyAuto = {
    ...saved,
    schema: "public-website-v1" as const,
    qqFallback: true,
    provider: "netease" as const,
    studioAutoLyrics: true as const,
    qqAutoLyrics: true as const,
  };
  const upgraded = sanitiseSavedMusicSite(legacyAuto);
  assert.deepEqual(upgraded, {
    schema: "manual-website-v1",
    url: "https://www.gequhai.com/",
    revision: saved.revision,
    qqFallback: false,
  });

  // Full action layer: saving gequhai never contacts it, and neither search, measure, QQ fallback nor import can.
  let calls = 0;
  const repo = new StateRepository(new MemoryConfigAccess());
  const coordinator = new CoverCoordinator({
    repo,
    dataRoot: join(tmpdir(), "ws-manual-only-unit"),
    website: new WebsiteClient(dns, async () => {
      calls += 1;
      throw new Error("manual-only site must never be contacted by host actions");
    }),
    source: new SongSource({ probeDuration: async () => 192 }),
  });
  const actions = new WhaleSongActions({
    repo,
    queue: {} as JobQueue,
    uploads: {} as UploadStore,
    coordinator,
    health: async () => ({
      components: [],
      onboardingComplete: true,
      qq: { available: false, voiceApi: false, detail: "offline" },
    }),
  });
  await actions.action("save-music-site", {
    url: "https://www.gequhai.com/", mode: "website", confirmed: true,
    qqFallback: true, studioLyricsConsent: true, qqLyricsConsent: true, provider: "qq",
  }, { remote: false });
  const view = await actions.state({ remote: false });
  assert.equal(view.config.musicSite.schema, "manual-website-v1");
  assert.equal(view.config.musicSite.automatic, false);
  assert.equal(view.config.musicSite.qqFallback, false);
  await assert.rejects(actions.action("search-music-site", { query: "测试曲" }, { remote: false }), /手动原站模式/);
  assert.deepEqual(await actions.action("measure-music-site", { ids: ["0123456789abcdef"], confirmed: true }, { remote: false }), { measured: {} });
  await assert.rejects(actions.action("import-music-site", { resultId: "x", confirmed: true }, { remote: false }), /重新搜索|搜索/);
  assert.equal(calls, 0);

  // A pre-existing automatic gequhai config on disk is downgraded on repository load with zero requests.
  const access = new MemoryConfigAccess();
  const diskState = initialiseState();
  diskState.settings.musicSite = legacyAuto;
  await access.save("state.json", diskState);
  const freshRepo = new StateRepository(access);
  const reloaded = (await freshRepo.read()).settings.musicSite;
  assert.equal(reloaded?.schema, "manual-website-v1");
  assert.equal(reloaded?.qqFallback, false);
  assert.equal(reloaded?.studioAutoLyrics, undefined);
  assert.equal(calls, 0);
});

test("普通网站返回 401/403/407/429 时不带 Cookie 重试、不触发备选切换错误码", async () => {
  for (const status of [401, 403, 407, 429]) {
    const seen: Array<{ path: string; cookie?: string }> = [];
    const api = new WebsiteClient(dns, async (request) => {
      seen.push({ path: request.target.url.pathname, cookie: request.headers.Cookie });
      if (request.target.url.pathname === "/") {
        return { status: 200, headers: { "set-cookie": "challenge=abc; Path=/; Secure" }, body: Buffer.from(form) };
      }
      return { status, headers: { "set-cookie": "challenge=next; Path=/; Secure" }, body: new Uint8Array() };
    });
    await assert.rejects(api.search(home, "测试曲", signal), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "invalid_response");
      assert.equal((error as { retryable?: boolean }).retryable, false);
      return true;
    });
    assert.deepEqual(seen.map((entry) => entry.path), ["/", "/find"]);
    assert.equal(seen.some((entry) => entry.cookie), false);
  }

  // Even if someone calls WebsiteClient directly with gequhai, a 403 challenge is never retried.
  let gequhaiCalls = 0;
  const direct = new WebsiteClient(dns, async () => {
    gequhaiCalls += 1;
    return { status: 403, headers: { "set-cookie": "gequhai_guest=x; Path=/" }, body: new Uint8Array() };
  });
  await assert.rejects(direct.search("https://www.gequhai.com/", "测试曲", signal), /HTTP 403/);
  assert.equal(gequhaiCalls, 1);
});

test("创作室从普通网站搜索、下载、设为当前原曲并绑定同曲 LRC", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "song-site-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const audio = Buffer.alloc(4096);
  audio.write("RIFF");
  audio.write("WAVE", 8);
  const transport: SafeTransport = async (request) => {
    assert.equal(request.method, "GET");
    assert.equal(request.body, undefined);
    const url = request.target.url;
    if (url.pathname === "/") return ok(form);
    if (url.pathname === "/find") {
      assert.equal(url.searchParams.get("keyword"), "测试原曲");
      return ok(table);
    }
    if (url.pathname === "/song/101") {
      return ok('<a download href="/music.wav">下载歌曲</a><a href="/music.lrc">下载歌词</a>');
    }
    if (url.pathname === "/music.wav") return ok(audio);
    if (url.pathname === "/music.lrc") return ok("[00:00.00]开始\n[00:03.00]测试");
    throw Error("unexpected path " + url.pathname);
  };
  const repo = new StateRepository(new MemoryConfigAccess());
  await repo.update((state) => {
    state.settings.directories.songs = dir;
  });
  const coordinator = new CoverCoordinator({
    repo,
    dataRoot: dir,
    website: new WebsiteClient(dns, transport),
    source: new SongSource({ probeDuration: async () => 192 }),
  });
  const actions = new WhaleSongActions({
    repo,
    queue: {} as JobQueue,
    uploads: {} as UploadStore,
    coordinator,
    health: async () => ({
      components: [],
      onboardingComplete: true,
      qq: { available: false, voiceApi: false, detail: "offline" },
    }),
  });
  const call = (action: string, body: Record<string, unknown>) =>
    actions.action(action, body, { remote: false });
  await call("save-music-site", {
    ...siteInput,
    provider: "netease",
    qqLyricsConsent: false,
  });
  const view = await actions.state({ remote: false });
  assert.equal(view.config.musicSite.mode, "website");
  assert.equal(view.config.musicSite.automatic, true);
  assert.equal(view.config.musicSite.credentialReady, true);
  assert.equal(view.config.musicSite.provider, "netease");
  const searched = await call("search-music-site", {
    query: "测试原曲",
    artist: "作者",
  }) as {
    results: Array<{
      id: string;
      sourceMode: string;
      autoLyrics: boolean;
      durationSec?: number;
    }>;
  };
  assert.equal(searched.results.length, 1);
  assert.equal(searched.results[0].sourceMode, "website");
  assert.equal(searched.results[0].autoLyrics, true);
  assert.equal(searched.results[0].durationSec, 192);
  const imported = await call("import-music-site", {
    resultId: searched.results[0].id,
    confirmed: true,
  }) as { id: string; lyricStatus?: string };
  assert.equal(imported.lyricStatus, "saved");
  const song = (await repo.read()).songs[0];
  assert.equal(song.source, "website");
  assert.equal(song.durationSec, 192);
  assert.deepEqual(song.attachedLyrics?.rows, [
    { ms: 0, text: "开始" },
    { ms: 3000, text: "测试" },
  ]);
  assert.deepEqual(await readFile(song.localPath!), audio);
  await assert.rejects(
    call("import-music-site", {
      resultId: searched.results[0].id,
      confirmed: true,
    }),
    /重新搜索/,
  );
});

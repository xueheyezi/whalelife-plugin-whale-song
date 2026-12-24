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
import { JbsouClient } from "../../src/sources/jbsou.ts";
import { matchesNamedSong } from "../../src/sources/named-song.ts";
import { WhaleSongActions } from "../../src/web/actions.ts";
import type { JobQueue } from "../../src/jobs/queue.ts";
import type { UploadStore } from "../../src/web/uploads.ts";
import type { SafeHttpResponse, SafeTransport } from "../../src/sources/pinned-https.ts";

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

test("歌曲海保存与旧配置升级保持自动搜索、QQ 回退和歌词授权", async () => {
  const saved = explicitMusicSite("https://www.gequhai.com/", true, true, true, "website", undefined, undefined, "qq", true);
  assert.equal(saved.schema, "public-website-v1");
  assert.equal(saved.qqFallback, true);
  assert.equal(saved.provider, "qq");
  assert.equal(saved.studioAutoLyrics, true);
  assert.equal(saved.qqAutoLyrics, true);
  assert.deepEqual(sanitiseSavedMusicSite(saved), saved);
  const bare = explicitMusicSite("https://gequhai.com/", true, true, false, "website", undefined, undefined, "netease", true);
  assert.equal(bare.schema, "public-website-v1");
  assert.equal(bare.url, "https://gequhai.com/");
  assert.equal((bare as { qqAutoLyrics?: boolean }).qqAutoLyrics, true);

  const legacyAuto = {
    ...saved,
    schema: "public-website-v1" as const,
    qqFallback: true,
    provider: "netease" as const,
    studioAutoLyrics: true as const,
    qqAutoLyrics: true as const,
  };
  assert.deepEqual(sanitiseSavedMusicSite(legacyAuto), legacyAuto);

  const repo = new StateRepository(new MemoryConfigAccess());
  await repo.update((state) => {
    state.settings.musicSite = legacyAuto;
  });
  const calls: Array<{ path: string; cookie?: string; method: string }> = [];
  const transport: SafeTransport = async (request) => {
    const url = request.target.url;
    calls.push({ path: url.pathname, cookie: request.headers.Cookie, method: request.method });
    if (url.pathname === "/" && !request.headers.Cookie) {
      return { status: 403, headers: { "set-cookie": "gequhai_guest=fixture; Path=/" }, body: new Uint8Array() };
    }
    if (url.pathname === "/") return ok("home");
    if (url.pathname === "/search") {
      assert.equal(url.searchParams.get("s"), "测试曲");
      return ok('<table><tr><td>1</td><td><a href="/play/123">测试曲</a></td><td>歌手甲</td></tr></table>');
    }
    throw new Error("unexpected URL " + url.href);
  };
  const coordinator = new CoverCoordinator({
    repo,
    dataRoot: join(tmpdir(), "ws-gequhai-unit"),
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
  const view = await actions.state({ remote: false });
  assert.equal(view.config.musicSite.schema, "public-website-v1");
  assert.equal(view.config.musicSite.automatic, true);
  assert.equal(view.config.musicSite.qqFallback, true);
  assert.equal(view.config.musicSite.studioAutoLyrics, true);
  assert.equal(view.config.musicSite.qqAutoLyrics, true);
  const searched = await actions.action("search-music-site", { query: "测试曲" }, { remote: false }) as {
    results: Array<{ title: string; artist: string }>;
  };
  assert.deepEqual(searched.results.map(({ title, artist }) => ({ title, artist })), [
    { title: "测试曲", artist: "歌手甲" },
  ]);
  assert.deepEqual(calls.map(({ path, method }) => [path, method]), [
    ["/", "GET"],
    ["/", "GET"],
    ["/search", "GET"],
  ]);
  assert.match(calls[2].cookie ?? "", /gequhai_guest=fixture/);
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

  // 歌曲海只允许一次匿名访客 Cookie 重试，连续 403 不会无限循环。
  const gequhaiCalls: string[] = [];
  const direct = new WebsiteClient(dns, async () => {
    gequhaiCalls.push("home");
    return { status: 403, headers: { "set-cookie": "gequhai_guest=x; Path=/" }, body: new Uint8Array() };
  });
  await assert.rejects(direct.search("https://www.gequhai.com/", "测试曲", signal), /HTTP 403/);
  assert.deepEqual(gequhaiCalls, ["home", "home"]);
});

test("歌曲海返回 403 或 429 后会短暂冷却，避免立即重试放大限流", async () => {
  let calls = 0;
  const api = new WebsiteClient(dns, async (request) => {
    calls += 1;
    if (request.target.url.pathname === "/") return ok(form);
    return {
      status: 429,
      headers: { "retry-after": "12" },
      body: new Uint8Array(),
    };
  });
  await assert.rejects(
    api.search("https://www.gequhai.com/", "测试曲", signal),
    /HTTP 429/,
  );
  assert.equal(calls, 2);
  await assert.rejects(
    api.search("https://www.gequhai.com/", "测试曲", signal),
    /刚拒绝或限制了请求/,
  );
  assert.equal(calls, 2);
});

test("歌曲海冷却覆盖旧结果下载，并阻止下载拒绝后的新请求", async () => {
  const gequhaiHome = "https://www.gequhai.com/";
  const result = '<table><tr><td>1</td><td><a href="/play/123">测试曲</a></td><td>歌手甲</td></tr></table>';

  let searchCalls = 0;
  const legacyCalls: string[] = [];
  const legacy = new WebsiteClient(dns, async (request) => {
    legacyCalls.push(request.target.url.pathname);
    if (request.target.url.pathname === "/search") {
      searchCalls += 1;
      if (searchCalls === 1) return ok(result);
      return { status: 429, headers: { "retry-after": "12" }, body: new Uint8Array() };
    }
    return ok("home");
  });
  const [oldResult] = await legacy.search(gequhaiHome, "测试曲", signal);
  await assert.rejects(legacy.search(gequhaiHome, "测试曲", signal), /HTTP 429/);
  const callsAfterLimit = legacyCalls.length;
  await assert.rejects(legacy.download(gequhaiHome, oldResult, signal, 500000), /刚拒绝或限制了请求/);
  assert.equal(legacyCalls.length, callsAfterLimit);

  const downloadCalls: string[] = [];
  const direct = new WebsiteClient(dns, async (request) => {
    const path = request.target.url.pathname;
    downloadCalls.push(path);
    if (path === "/search") return ok(result);
    if (path === "/play/123") {
      return { status: 403, headers: { "retry-after": "9" }, body: new Uint8Array() };
    }
    if (path === "/") return ok("home");
    throw new Error("unexpected URL " + request.target.url.href);
  });
  const [selected] = await direct.search(gequhaiHome, "测试曲", signal);
  await assert.rejects(direct.download(gequhaiHome, selected, signal, 500000), /刚拒绝或限制了请求/);
  const callsAfterDownload = downloadCalls.length;
  await assert.rejects(direct.search(gequhaiHome, "另一首", signal), /刚拒绝或限制了请求/);
  assert.equal(downloadCalls.length, callsAfterDownload);
});

test("受控译名只用正名搜索一次，并仍能精确匹配站点原曲", async () => {
  const calls: string[] = [];
  const jbsou = new JbsouClient({
    resolve: dns,
    transportForTests: async (request): Promise<SafeHttpResponse> => {
      if (request.method === "GET") {
        calls.push("GET");
        return {
          status: 200,
          headers: { "set-cookie": "mk_visit=fixture-guest; Path=/; Secure" },
          body: Buffer.from("<html>煎饼搜</html>"),
        };
      }
      calls.push("POST");
      const form = new URLSearchParams(request.body ?? "");
      assert.equal(form.get("input"), "ただ君に晴れ");
      assert.equal(form.get("type"), "kuwo");
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        body: Buffer.from(
          JSON.stringify({
            code: 200,
            data: [
              {
                songid: "76667716",
                name: "ただ君に晴れ",
                artist: "ヨルシカ",
                durationSec: 231,
                url: "https://www.jbsou.cn/api.php?get=url&id=76667716&type=kw",
              },
            ],
          }),
        ),
      };
    },
  });
  const api = new WebsiteClient(
    dns,
    async () => {
      throw new Error("unexpected fallback transport");
    },
    jbsou,
  );
  const rows = await api.search(
    "https://www.jbsou.cn/",
    "仅予你的晴天",
    signal,
    "kuwo",
    "夜鹿",
  );
  assert.deepEqual(calls, ["GET", "POST"]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.title, "ただ君に晴れ");
  assert.equal(rows[0]?.artist, "ヨルシカ");
  assert.equal(
    matchesNamedSong(
      { title: "仅予你的晴天", artist: "夜鹿" },
      rows[0]!.title,
      rows[0]!.artist,
    ),
    true,
  );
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

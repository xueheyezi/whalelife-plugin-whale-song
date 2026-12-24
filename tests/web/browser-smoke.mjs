import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { createServer } from "node:http";
import { validateExternalEngineUrl } from "../../src/external/url.ts";
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const explicitBrowser = process.env.WHALE_SONG_BROWSER?.trim() ?? "";
const browserRequired = /^(?:1|true|yes|on)$/i.test(process.env.WHALE_SONG_BROWSER_REQUIRED ?? "");
const browserPath = await findBrowser(explicitBrowser);
const screenshotDirectory = process.env.WHALE_SONG_SCREENSHOT_DIR;
if (screenshotDirectory) await mkdir(screenshotDirectory, { recursive: true });
const publicFiles = new Map([
  ["index.html", "index.html"],
  ["app.js", "app.js"],
  ["player-lyrics.js", "player-lyrics.js"],
  ["styles.css", "styles.css"],
  ["assets/dafeiyu-chibi-avatar.png", "assets/dafeiyu-chibi-avatar.png"],
  ["assets/dafeiyu-chibi-transparent.png", "assets/dafeiyu-chibi-transparent.png"],
  ["assets/dfy-conduct.png", "assets/dfy-conduct.png"],
  ["assets/dfy-guide.png", "assets/dfy-guide.png"],
  ["assets/dfy-heart.png", "assets/dfy-heart.png"],
  ["assets/dfy-hug.png", "assets/dfy-hug.png"],
  ["assets/dfy-humming.png", "assets/dfy-humming.png"],
  ["assets/dfy-icon.png", "assets/dfy-icon.png"],
  ["assets/dfy-library.png", "assets/dfy-library.png"],
  ["assets/dfy-listen.png", "assets/dfy-listen.png"],
  ["assets/dfy-ready.png", "assets/dfy-ready.png"],
  ["assets/dfy-sing.png", "assets/dfy-sing.png"],
  ["assets/dfy-trumpet.png", "assets/dfy-trumpet.png"],
  ["assets/dfy-vinyl.png", "assets/dfy-vinyl.png"],
  ["assets/dfy-wave.png", "assets/dfy-wave.png"],
  ["assets/UPSTREAM-LICENSE.txt", "assets/UPSTREAM-LICENSE.txt"],
]);

if (!browserPath) {
  const message = explicitBrowser
    ? `WHALE_SONG_BROWSER 不是可执行的受支持浏览器：${explicitBrowser}`
    : "未找到受支持的无头浏览器（可通过 WHALE_SONG_BROWSER 指定）";
  if (explicitBrowser || browserRequired) {
    console.error(`FAIL: ${message}`);
    process.exit(1);
  }
  console.log(`SKIP: ${message}`);
  process.exit(0);
}

const actions = [];
const missing = [];
const uploads = [];
const runtimePrepareTimers = new Set();
const builtinInstallTimers = new Set();
let holdNextRuntimePrepare = false;
let holdNextBuiltinInstall = false;
let failNextBuiltinInstall = false;
let abortedPrepareResponses = 0;
let abortedBuiltinInstallResponses = 0;
let stateRequests = 0;
let externalEngineSavedToken = "";
let externalEngineSavedUrl = "";
let failNextVoiceModelUpload = false;
let failNextExternalAuth = false;
let state = fixtureState();
const onlineLyricsCalls = [];
assert.deepEqual(validateMockExternalEngineUrl("https://engine.example.test/"), {
  url: "https://engine.example.test",
  mode: "remote-https",
});
assert.deepEqual(validateMockExternalEngineUrl("http://127.0.0.1:9880/"), {
  url: "http://127.0.0.1:9880",
  mode: "local-docker",
});
assert.deepEqual(validateMockExternalEngineUrl("http://engine.example.test:8080/"), {
  url: "http://engine.example.test:8080",
  mode: "local-docker",
});
assert.deepEqual(validateMockExternalEngineUrl("https://10.0.0.5:9443/"), {
  url: "https://10.0.0.5:9443",
  mode: "remote-https",
});
for (const invalid of [
  "https://engine.example.test/whale",
  "https://engine.example.test/?token=hidden",
  "https://user:pass@engine.example.test/",
  "ftp://engine.example.test/",
  "http://8.8.8.8:9880/",
  "http://engine.example.test:0/",
  "http://engine.example.test:70000/",
]) {
  assert.throws(() => validateMockExternalEngineUrl(invalid));
}
const wav = tinyWav();
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname.startsWith("/plugins/whale-song/api/")) {
      await handleApi(request, response, url);
      return;
    }
    const name = url.pathname === "/plugins/whale-song/" || url.pathname === "/plugins/whale-song"
      ? "index.html"
      : url.pathname.replace("/plugins/whale-song/", "");
    const file = publicFiles.get(name);
    if (!file) {
      missing.push(url.pathname);
      response.writeHead(404).end("not found");
      return;
    }
    const body = await readFile(resolve(root, "web", file));
    response.writeHead(200, {
      "Content-Type": mime(file),
      "Content-Length": body.length,
      "Cache-Control": "no-store",
      ...(file === "index.html"
        ? {
            "Content-Security-Policy":
              "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'",
          }
        : {}),
    });
    response.end(body);
  } catch (error) {
    response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
    response.end(String(error?.stack ?? error));
  }
});
await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
const address = server.address();
const baseUrl = `http://127.0.0.1:${address.port}`;
const profile = await mkdtemp(join(tmpdir(), "whale-song-web-"));
const debugPort = await freePort();
const linuxRoot = process.platform === "linux" && process.getuid?.() === 0;
const browser = spawn(browserPath, [
  "--headless=new",
  "--disable-gpu",
  ...(process.platform === "linux" ? ["--disable-dev-shm-usage"] : []),
  ...(linuxRoot || process.env.WHALE_SONG_BROWSER_NO_SANDBOX === "1" ? ["--no-sandbox"] : []),
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-sync",
  `--remote-debugging-port=${debugPort}`,
  `--user-data-dir=${profile}`,
  "about:blank",
], { stdio: "ignore", windowsHide: true });

try {
  for (const [requestPath, fileName] of publicFiles) {
    if (!fileName.startsWith("assets/")) continue;
    const response = await fetch(`${baseUrl}/plugins/whale-song/${requestPath}`);
    assert.equal(response.status, 200, requestPath);
    assert.equal(response.headers.get("content-type"), mime(fileName));
    const actual = Buffer.from(await response.arrayBuffer());
    const expected = await readFile(resolve(root, "web", fileName));
    assert.equal(actual.length, expected.length, requestPath);
  }
  await waitFor(async () => {
    const response = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
    return response.ok;
  }, 12_000, "headless browser debugging endpoint");
  const targetResponse = await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(`${baseUrl}/plugins/whale-song/?stage=first`)}`, { method: "PUT" });
  assert.equal(targetResponse.ok, true);
  const target = await targetResponse.json();
  const cdp = await connectCdp(target.webSocketDebuggerUrl);
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Log.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Page.navigate", { url: `${baseUrl}/plugins/whale-song/?stage=first` });

  await cdp.wait(`document.querySelector('[data-view="first"]') && !document.querySelector('.loading-shell')`, 10_000);
  await cdp.wait(`[
    ".brand-a img", ".rail-mascot-a", ".voice-current img",
    ".mascot-orb--chibi", '[data-training-mode="default"] .voice-face img',
    ".default-voice-sample .sample-icon img"
  ].every((selector) => {
    const image = document.querySelector(selector);
    return image?.complete && image.naturalWidth > 0;
  })`, 5_000);
  assert.equal(await cdp.value(`(() => {
    const references = {
      ".brand-a img": "dfy-wave.png",
      ".rail-mascot-a": "dfy-hug.png",
      ".voice-current img": "dfy-listen.png",
      ".mascot-orb--chibi": "dfy-guide.png",
      '[data-training-mode="default"] .voice-face img': "dfy-heart.png",
      ".default-voice-sample .sample-icon img": "dfy-vinyl.png",
      ".whale-mark img": "dfy-trumpet.png"
    };
    return Object.entries(references).every(([selector, file]) =>
      document.querySelector(selector)?.getAttribute("src")?.endsWith("/assets/" + file));
  })()`), true);
  assert.equal(await cdp.value(`document.querySelector('link[rel="icon"]')?.getAttribute("href")`),
    "/plugins/whale-song/assets/dfy-icon.png");
  assert.equal(await cdp.value(`document.querySelectorAll('.environment-card').length`), 6);
  assert.equal(await cdp.value(`document.querySelectorAll('.env-icon .icon').length`), 6);
  assert.equal(await cdp.value(`document.querySelector('[data-view="first"] .first-hero h1').textContent`), "把鲸鱼娘的声音，唱成你的歌。");
  assert.equal(await cdp.value(`document.documentElement.scrollWidth <= innerWidth + 1`), true);
  assert.equal(await cdp.value(`(() => {
    const environment = document.querySelector('.first-env-card');
    const voice = document.querySelector('.first-voice-card');
    const environmentBox = environment.getBoundingClientRect();
    const voiceBox = voice.getBoundingClientRect();
    const selectedMode = voice.querySelector('[data-training-mode="default"]');
    const panel = voice.querySelector('.default-voice-panel');
    return environmentBox.left < voiceBox.left
      && environment.querySelector('.card-index').textContent.trim() === '1'
      && voice.querySelector('.card-index').textContent.trim() === '2'
      && selectedMode.textContent.includes('大肥鱼')
      && !selectedMode.textContent.includes('海盐')
      && !voice.textContent.includes('海盐')
      && panel.dataset.builtinVoiceState === 'missing'
      && Boolean(panel.querySelector('[data-install-builtin-voice]'))
      && !panel.querySelector('[data-first-use-builtin="builtin-dfy-yu01"]')
      && Boolean(panel.querySelector('a[href="https://modelscope.cn/models/seed200/MYSIR_DFY_YU1"]'));
  })()`), true);
  assert.equal(await cdp.value(`document.querySelector('[data-install-builtin-voice]')?.textContent.trim()`), "一键下载并安装");
  assert.match(await cdp.value(`document.querySelector('.default-voice-panel')?.textContent ?? ''`), /第一次使用点一下即可自动下载并安装/);
  assert.equal(await cdp.value(`(() => {
    const panel = document.querySelector('.default-voice-panel');
    const copy = panel.querySelector('.sample-copy');
    const actions = panel.querySelector('.default-voice-actions');
    if (!panel || !copy || !actions) return false;
    const copyBox = copy.getBoundingClientRect();
    const actionsBox = actions.getBoundingClientRect();
    return copyBox.width >= 220
      && actionsBox.top >= copyBox.bottom - 1
      && actionsBox.left >= panel.getBoundingClientRect().left + 16;
  })()`), true);
  assert.equal(await cdp.value(`document.querySelectorAll('[data-directory-form]').length`), 4);
  assert.equal(await cdp.value(`document.querySelectorAll('[data-runtime-path-form]').length`), 3);
  assert.equal(await cdp.value(`document.querySelectorAll('[data-runtime-path-form] input').length`), 10);
  assert.equal(await cdp.value(`document.querySelector('[data-prepare-runtime="ffmpeg"]')?.textContent.trim()`), "一键安装");
  assert.equal(await cdp.value(`document.querySelector('[data-prepare-runtime="python"]')?.textContent.trim()`), "修复");
  assert.match(await cdp.value(`document.querySelector('[data-runtime-offer="ffmpeg"]')?.textContent ?? ""`), /固定版本 9\.0\.2.*GPL-3\.0-or-later/);
  assert.equal(await cdp.value(`[...document.querySelectorAll('.env-icon')].every((box) => {
    const glyph = box.querySelector('.icon');
    if (!glyph) return false;
    const outer = box.getBoundingClientRect();
    const inner = glyph.getBoundingClientRect();
    return Math.abs((outer.left + outer.width / 2) - (inner.left + inner.width / 2)) <= 1
      && Math.abs((outer.top + outer.height / 2) - (inner.top + inner.height / 2)) <= 1;
  })`), true);
  assert.equal(await cdp.value(`(() => {
    const face = document.querySelector('.voice-face--mine');
    const glyph = face?.querySelector('.icon');
    if (!face || !glyph) return false;
    const outer = face.getBoundingClientRect();
    const inner = glyph.getBoundingClientRect();
    return getComputedStyle(face, '::after').content === 'none'
      && Math.abs((outer.left + outer.width / 2) - (inner.left + inner.width / 2)) <= 1
      && Math.abs((outer.top + outer.height / 2) - (inner.top + inner.height / 2)) <= 1;
  })()`), true);
  assert.equal(await cdp.value(`(() => {
    const zone = document.querySelector('.install-zone');
    const copy = zone.querySelector('.install-copy');
    const button = zone.querySelector(':scope > .primary-warm');
    const zoneBox = zone.getBoundingClientRect();
    const copyBox = copy.getBoundingClientRect();
    const buttonBox = button.getBoundingClientRect();
    const style = getComputedStyle(zone);
    const padding = ['Top', 'Right', 'Bottom', 'Left'].map((side) => parseFloat(style[\`padding\${side}\`]));
    return padding.every((value) => value >= 12)
      && copyBox.right <= buttonBox.left
      && buttonBox.right <= zoneBox.right - padding[1] + 1
      && buttonBox.left >= zoneBox.left + padding[3] - 1
      && Math.abs((copyBox.top + copyBox.height / 2) - (buttonBox.top + buttonBox.height / 2)) <= 2;
  })()`), true);
  await captureScreenshot(cdp, "first-builtin-missing-desktop.png");

  const installActionsBefore = actions.filter((item) => item.action === "install-builtin-voice").length;
  holdNextBuiltinInstall = true;
  await cdp.value(`document.querySelector('[data-install-builtin-voice]').click()`);
  await cdp.wait(`document.querySelector('[data-builtin-install-operation]')`, 3_000);
  await cdp.wait(`Number(document.querySelector('[data-builtin-elapsed]')?.textContent.match(/\\d+/)?.[0] ?? 0) >= 1`, 3_500);
  assert.match(await cdp.value(`document.querySelector('[data-builtin-install-operation]')?.textContent ?? ''`), /约 158\.7 MiB.*SHA-256/);
  await cdp.value(`document.querySelector('[data-cancel-builtin-voice]').click()`);
  await cdp.wait(`document.querySelector('[data-builtin-install-outcome="warning"]') && !document.querySelector('[data-builtin-install-operation]')`, 4_000);
  await waitFor(() => abortedBuiltinInstallResponses >= 1, 3_000, "built-in voice installation abort");
  const cancelledInstall = actions.filter((item) => item.action === "install-builtin-voice").at(-1);
  assert.ok(cancelledInstall);
  assert.deepEqual(Object.keys(cancelledInstall).sort(), ["action", "csrf"]);
  assert.match(await cdp.value(`document.querySelector('[data-builtin-install-outcome="warning"]')?.textContent ?? ''`), /取消/);
  assert.equal(await cdp.value(`document.querySelector('[data-install-builtin-voice]').disabled`), false);
  assert.equal(await cdp.value(`document.querySelector('.default-voice-panel').dataset.builtinVoiceState`), "missing");

  failNextBuiltinInstall = true;
  await cdp.value(`document.querySelector('[data-install-builtin-voice]').click()`);
  await cdp.wait(`document.querySelector('[data-builtin-install-outcome="error"]')`, 4_000);
  assert.match(await cdp.value(`document.querySelector('[data-builtin-install-outcome="error"]')?.textContent ?? ''`), /模拟下载中断，请重试/);
  assert.equal(await cdp.value(`document.querySelector('[data-install-builtin-voice]').disabled`), false);
  assert.equal(await cdp.value(`document.querySelector('.default-voice-panel').dataset.builtinVoiceState`), "missing");

  const stateReadsBeforeInstall = stateRequests;
  await cdp.value(`document.querySelector('[data-install-builtin-voice]').click()`);
  await cdp.wait(`document.querySelector('[data-builtin-install-outcome="success"]') && document.querySelector('[data-first-use-builtin="builtin-dfy-yu01"]')`, 6_000);
  await waitFor(() => stateRequests > stateReadsBeforeInstall, 3_000, "built-in voice state refresh after install");
  assert.equal(actions.filter((item) => item.action === "install-builtin-voice").length, installActionsBefore + 3);
  assert.equal(await cdp.value(`document.querySelector('.default-voice-panel').dataset.builtinVoiceState`), "ready");
  assert.match(await cdp.value(`document.querySelector(".default-voice-sample .sample-icon img")?.getAttribute("src") ?? ""`),
    /\/assets\/dfy-ready\.png$/);
  assert.match(await cdp.value(`document.querySelector('[data-builtin-install-outcome="success"]')?.textContent ?? ''`), /SHA-256 校验并设为默认/);
  assert.equal(state.voices.find((item) => item.id === "builtin-dfy-yu01")?.status, "ready");
  assert.equal(state.config.defaultVoiceId, "builtin-dfy-yu01");
  await captureScreenshot(cdp, "first-desktop.png");

  await cdp.value(`document.querySelector('[data-first-use-builtin="builtin-dfy-yu01"]').click()`);
  await cdp.wait(`document.querySelector('[data-view="create"]')`, 5_000);
  assert.equal(await cdp.value(`document.querySelector('[data-select-cover-voice="builtin-dfy-yu01"]').classList.contains('active')`), true);
  assert.equal(await cdp.value(`document.querySelector('#coverVoice').value`), "builtin-dfy-yu01");
  await cdp.value(`document.querySelector('[data-stage-nav="first"]').click()`);
  await cdp.wait(`document.querySelector('[data-view="first"]')`, 5_000);

  assert.equal(await cdp.value(`document.querySelectorAll('[data-local-engine-panel]').length`), 1);
  assert.equal(await cdp.value(`document.querySelectorAll('[data-external-engine-panel]').length`), 1);
  assert.equal(await cdp.value(`document.querySelectorAll('.environment-card').length`), 6);
  assert.equal(await cdp.value(`document.querySelector('[data-local-engine-panel]').open`), true);
  assert.equal(await cdp.value(`document.querySelector('[data-external-engine-panel]').open`), false);
  assert.equal(await cdp.value(`document.querySelector('[data-local-engine-panel] .engine-radio').classList.contains('is-on')`), true);
  assert.equal(await cdp.value(`document.querySelector('[data-external-engine-panel] .engine-radio').classList.contains('is-on')`), false);
  assert.equal(await cdp.value(`document.querySelector('[data-local-engine-panel]').dataset.localEngineStatus`), "incomplete");
  assert.equal(await cdp.value(`document.querySelector('[data-external-engine-panel]').dataset.externalEngineStatus`), "unconfigured");
  await cdp.value(`document.querySelector('[data-external-engine-panel] > summary').click()`);
  await cdp.wait(`document.querySelector('[data-external-engine-panel]').open`, 3_000);
  await cdp.wait(`!document.querySelector('[data-local-engine-panel]').open`, 3_000);
  assert.equal(await cdp.value(`document.querySelector('#externalEngineToken').type`), "password");
  assert.equal(await cdp.value(`document.querySelector('#externalEngineToken').value`), "");
  assert.equal(await cdp.value(`document.querySelector('#externalEngineProtocol').value`), "http");
  assert.equal(await cdp.value(`document.querySelector('[data-external-engine-test]').disabled`), true);
  assert.equal(await cdp.value(`document.querySelector('[data-external-engine-clear]').disabled`), true);
  assert.equal(await cdp.value(`(() => {
    const result = document.querySelector('[data-external-engine-detail]');
    const style = getComputedStyle(result);
    const bg = style.backgroundColor.match(/[\\d.]+/g)?.map(Number) ?? [];
    const fg = style.color.match(/[\\d.]+/g)?.map(Number) ?? [];
    return bg[0] <= 20 && bg[3] < .7 && fg.slice(0, 3).reduce((sum, value) => sum + value, 0) / 3 > 165;
  })()`), true);
  assert.equal(await cdp.value(`document.querySelector('#externalEngineHost').getBoundingClientRect().width >= 160`), true);
  assert.equal(await cdp.value(`document.querySelector('#externalEnginePort').getBoundingClientRect().width >= 80`), true);

  await cdp.value(`(() => {
    const protocol = document.querySelector('#externalEngineProtocol');
    const host = document.querySelector('#externalEngineHost');
    const port = document.querySelector('#externalEnginePort');
    protocol.value = 'http';
    protocol.dispatchEvent(new Event('change', { bubbles: true }));
    host.value = '192.168.1.11';
    host.dispatchEvent(new Event('input', { bubbles: true }));
    port.value = '9880';
    port.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  assert.equal(await cdp.value(`document.querySelector('[data-external-engine-transfer-note]').dataset.transferMode`), "local-docker");
  assert.match(await cdp.value(`document.querySelector('[data-external-engine-transfer-note]').textContent`), /发送到所配置的外部 HTTP 引擎/);

  const savesBeforeInvalid = actions.filter((item) => item.action === "save-external-engine").length;
  for (const value of ["http://engine.example.test", "ftp://engine.example.test", "https://engine.example.test:8443"]) {
    await cdp.value(`(() => {
      const form = document.querySelector('[data-external-engine-form]');
      form.querySelector('#externalEngineProtocol').value = 'https';
      const host = form.querySelector('#externalEngineHost');
      host.value = ${JSON.stringify(value)};
      host.dispatchEvent(new Event('input', { bubbles: true }));
      form.requestSubmit();
    })()`);
    assert.equal(await cdp.value(`document.querySelector('[data-external-engine-transfer-note]').dataset.transferMode`), "");
    assert.match(await cdp.value(`document.querySelector('[data-external-transfer-copy]').textContent`), /协议|端口/);
    assert.equal(actions.filter((item) => item.action === "save-external-engine").length, savesBeforeInvalid);
  }

  const beforeValidExternal = actions.filter((item) => item.action === "save-external-engine").length;
  await cdp.value(`(() => {
    const form = document.querySelector('[data-external-engine-form]');
    const protocol = form.querySelector('#externalEngineProtocol');
    const host = form.querySelector('#externalEngineHost');
    const port = form.querySelector('#externalEnginePort');
    const token = form.querySelector('#externalEngineToken');
    protocol.value = 'https';
    protocol.dispatchEvent(new Event('change', { bubbles: true }));
    host.value = 'https://engine.example.test:8443/';
    host.dispatchEvent(new Event('input', { bubbles: true }));
    port.value = '8443';
    port.dispatchEvent(new Event('input', { bubbles: true }));
    if (document.querySelector('[data-external-engine-transfer-note]').dataset.transferMode !== 'remote-https') throw Error('Expected HTTPS preview');
    token.value = 'engine-token-very-secret';
    form.requestSubmit();
  })()`);
  await waitFor(() => actions.filter((item) => item.action === "save-external-engine").length > beforeValidExternal, 5_000, "save-external-engine action");
  const saveExternalAction = actions.filter((item) => item.action === "save-external-engine").at(-1);
  assert.equal(saveExternalAction.url, "https://engine.example.test:8443");
  assert.equal(saveExternalAction.token, "engine-token-very-secret");
  assert.equal(saveExternalAction.clearToken, false);
  assert.equal(externalEngineSavedToken, "engine-token-very-secret");
  await cdp.wait(`document.querySelector('[data-external-engine-panel]').dataset.externalEngineStatus === 'ready'`, 5_000);
  assert.equal(await cdp.value(`document.querySelector('[data-external-engine-panel]').dataset.effectiveBackend`), "external");
  assert.equal(await cdp.value(`document.querySelector('[data-external-engine-panel]').dataset.coverReady`), "true");
  assert.equal(await cdp.value(`document.querySelector('[data-external-engine-effective-backend]').dataset.externalEngineEffectiveBackend`), "external");
  assert.equal(await cdp.value(`document.querySelector('[data-local-engine-panel]').open`), false);
  assert.equal(await cdp.value(`document.querySelector('#externalEngineToken').value`), "");
  assert.equal(await cdp.value(`document.querySelector('#externalEngineProtocol').value`), "https");
  assert.equal(await cdp.value(`document.querySelector('#externalEngineHost').value`), "engine.example.test");
  assert.equal(await cdp.value(`document.querySelector('#externalEnginePort').value`), "8443");
  assert.equal(await cdp.value(`document.querySelector('[data-external-engine-panel]').outerHTML.includes('engine-token-very-secret')`), false);
  assert.equal(await cdp.value(`document.querySelector('[data-external-engine-panel]').outerHTML.includes('engine.example.test')`), true);
  const externalReadyText = await cdp.value(`document.querySelector('[data-external-engine-panel]').textContent`);
  assert.match(externalReadyText, /外部翻唱可用/);
  assert.match(externalReadyText, /训练本机执行/);
  assert.match(externalReadyText, /版本 2\.4\.1/);
  assert.match(externalReadyText, /最近检测/);
  assert.match(externalReadyText, /外部引擎检测通过：翻唱能力可用，训练仍在本机执行/);
  assert.match(externalReadyText, /翻唱会上传歌曲以及所选 RVC 模型\/索引；若引擎声明训练能力，人声样本也会上传到该 HTTPS 外部引擎/);
  assert.equal(await cdp.value(`document.querySelector('[data-external-engine-test]').disabled`), false);
  assert.equal(await cdp.value(`document.querySelector('[data-external-engine-clear]').disabled`), false);
  assert.equal(await cdp.value(`(() => {
    const result = document.querySelector('[data-external-engine-detail]');
    const style = getComputedStyle(result);
    const fg = style.color.match(/[\\d.]+/g)?.map(Number) ?? [];
    return fg.slice(0, 3).reduce((sum, value) => sum + value, 0) / 3 > 190;
  })()`), true);
  assert.equal(await cdp.value(`Object.entries(localStorage).map(([key, value]) => key + ':' + value).join('|').includes('engine-token-very-secret')`), false);
  assert.equal(await cdp.value(`Object.entries(localStorage).map(([key, value]) => key + ':' + value).join('|').includes('engine.example.test')`), false);
  assert.equal(await cdp.value(`document.documentElement.scrollWidth <= innerWidth + 1`), true);
  await cdp.value(`document.querySelector('[data-external-engine-panel]').scrollIntoView({ block: 'center' })`);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
  await captureScreenshot(cdp, "external-engine-desktop.png");

  const beforeExternalTest = actions.filter((item) => item.action === "test-external-engine").length;
  await cdp.value(`document.querySelector('[data-external-engine-test]').click()`);
  await waitFor(() => actions.filter((item) => item.action === "test-external-engine").length > beforeExternalTest, 5_000, "test-external-engine action");
  await cdp.wait(`document.querySelector('[data-external-engine-detail]').textContent.includes('重新检测通过')`, 5_000);
  assert.equal(actions.find((item) => item.action === "test-external-engine").csrf, "test-csrf-token");

  await cdp.value(`document.querySelector('[data-external-engine-clear]').click()`);
  await waitFor(() => actions.some((item) => item.action === "clear-external-engine"), 5_000, "clear-external-engine action");
  await cdp.wait(`document.querySelector('[data-external-engine-panel]').dataset.externalEngineStatus === 'unconfigured'`, 5_000);
  assert.equal(await cdp.value(`document.querySelector('[data-external-engine-clear]').disabled`), true);
  assert.equal(await cdp.value(`document.querySelector('[data-external-engine-test]').disabled`), true);
  assert.equal(externalEngineSavedToken, "");
  assert.equal(await cdp.value(`document.querySelector('[data-external-engine-effective-backend]').dataset.externalEngineEffectiveBackend`), "local");
  assert.equal(await cdp.value(`document.querySelector('[data-external-engine-panel]').open`), false);
  assert.equal(await cdp.value(`document.querySelector('[data-local-engine-panel]').open`), true);

  // Inspecting local tools must leave the external engine and credentials untouched.
  const beforeExternalResave = actions.filter((item) => item.action === "save-external-engine").length;
  await cdp.value(`(() => {
    const form = document.querySelector('[data-external-engine-form]');
    form.querySelector('#externalEngineProtocol').value = 'https';
    form.querySelector('#externalEngineHost').value = 'engine.example.test';
    form.querySelector('#externalEngineToken').value = 'keep-me';
    form.querySelector('#externalEnginePort').value = '8443';
    form.requestSubmit();
  })()`);
  await waitFor(() => actions.filter((item) => item.action === "save-external-engine").length > beforeExternalResave, 5_000, "resave external engine");
  await cdp.wait(`document.querySelector('[data-external-engine-panel]').dataset.effectiveBackend === 'external'`, 5_000);
  assert.equal(await cdp.value(`document.querySelector('[data-local-engine-panel]').open`), false);
  const beforeLocalSummarySwitch = actions.filter((item) => item.action === "clear-external-engine").length;
  await cdp.value(`document.querySelector('[data-local-engine-panel] > summary').click()`);
  await cdp.wait(`document.querySelector('[data-local-engine-panel]').open && !document.querySelector('[data-external-engine-panel]').open`, 3_000);
  assert.equal(await cdp.value(`document.querySelector('[data-external-engine-panel]').dataset.effectiveBackend`), "external");
  assert.equal(actions.filter((item) => item.action === "clear-external-engine").length, beforeLocalSummarySwitch);
  assert.equal(externalEngineSavedToken, "keep-me");
  assert.equal(externalEngineSavedUrl, "https://engine.example.test:8443");
  await cdp.value(`document.querySelector('[data-external-engine-panel] > summary').click()`);
  await cdp.wait(`document.querySelector('[data-external-engine-panel]').open`, 3_000);
  await cdp.value(`document.querySelector('[data-external-engine-clear]').click()`);
  await waitFor(() => actions.filter((item) => item.action === "clear-external-engine").length > beforeLocalSummarySwitch, 5_000, "explicitly switch to local");
  await cdp.wait(`document.querySelector('[data-external-engine-panel]').dataset.effectiveBackend === 'local'`, 5_000);
  assert.equal(await cdp.value(`document.querySelector('[data-local-engine-panel]').open`), true);
  assert.equal(await cdp.value(`document.querySelector('[data-external-engine-panel]').open`), false);
  assert.equal(await cdp.value(`document.querySelector('[data-local-engine-panel] .engine-radio').classList.contains('is-on')`), true);
  assert.equal(await cdp.value(`document.querySelector('[data-local-engine-panel]').textContent.includes('本机引擎当前未启用')`), false);

  // Rejected external credentials keep the typed protocol/host/port so the user can retry directly.
  await cdp.value(`document.querySelector('[data-external-engine-panel] > summary').click()`);
  await cdp.wait(`document.querySelector('[data-external-engine-panel]').open`, 3_000);
  failNextExternalAuth = true;
  await cdp.value(`(() => {
    const form = document.querySelector('[data-external-engine-form]');
    form.querySelector('#externalEngineProtocol').value = 'http';
    form.querySelector('#externalEngineHost').value = '192.168.1.11';
    form.querySelector('#externalEnginePort').value = '9880';
    form.querySelector('#externalEngineToken').value = 'wrong-token';
    form.requestSubmit();
  })()`);
  await cdp.wait(`document.querySelector('[data-external-engine-panel]').dataset.externalEngineStatus === 'error'`, 5_000);
  assert.match(await cdp.value(`document.querySelector('[data-external-engine-detail]').textContent`), /外部引擎拒绝了身份验证/);
  assert.equal(await cdp.value(`document.querySelector('#externalEngineProtocol').value`), "http");
  assert.equal(await cdp.value(`document.querySelector('#externalEngineHost').value`), "192.168.1.11");
  assert.equal(await cdp.value(`document.querySelector('#externalEnginePort').value`), "9880");
  assert.equal(await cdp.value(`document.querySelector('#externalEngineToken').value`), "");
  await cdp.value(`document.querySelector('[data-external-engine-clear]').click()`);
  await cdp.wait(`document.querySelector('[data-external-engine-panel]').dataset.effectiveBackend === 'local'`, 5_000);

  await cdp.value(`document.querySelector('[data-training-mode="train"]').click()`);
  await cdp.wait(`document.querySelector('#trainingSteps')`, 3_000);
  assert.equal(await cdp.value(`document.querySelector('#trainingSteps').value`), "1800");
  assert.equal(await cdp.value(`document.querySelector('#trainingSteps').min`), "500");
  assert.equal(await cdp.value(`document.querySelector('#trainingSteps').max`), "5000");
  assert.equal(await cdp.value(`document.querySelector('#trainingSteps').step`), "100");
  assert.equal(await cdp.value(`document.querySelectorAll('[data-step-preset]').length`), 4);
  assert.equal(await cdp.value(`document.querySelector('[data-step-preset="1800"]').classList.contains('active')`), true);
  assert.match(await cdp.value(`document.querySelector('[data-training-estimate]')?.textContent ?? ""`), /预计约.*分钟.*范围约/);

  await cdp.value(`(() => {
    const form = document.querySelector('[data-runtime-path-form="ffmpeg"]');
    form.querySelector('input[name="ffprobePath"]').value = 'D:/WhaleTools/ffprobe.exe';
    form.requestSubmit();
  })()`);
  await waitFor(() => actions.some((item) => item.action === "save-config"), 4_000, "save runtime paths");
  const runtimePathAction = actions.find((item) => item.action === "save-config");
  assert.deepEqual(runtimePathAction.patch, { runtime: { ffprobePath: "D:/WhaleTools/ffprobe.exe" } });
  await cdp.wait(`document.querySelector('[data-existing-runtime-paths]')`, 3_000);
  await cdp.value(`document.querySelector('[data-existing-runtime-paths] > summary').click()`);
  await cdp.wait(`document.querySelector('[data-existing-runtime-paths]').open`, 3_000);
  assert.equal(await cdp.value(`(() => {
    const drawer = document.querySelector('[data-existing-runtime-paths]');
    const card = drawer.querySelector('.runtime-path-card');
    const heading = drawer.querySelector('.runtime-path-head h3');
    const input = drawer.querySelector('.runtime-path-field input');
    const cardStyle = getComputedStyle(card);
    const inputStyle = getComputedStyle(input);
    const cardBg = cardStyle.backgroundColor.match(/[\\d.]+/g)?.map(Number) ?? [];
    const inputBg = inputStyle.backgroundColor.match(/[\\d.]+/g)?.map(Number) ?? [];
    const headingRgb = getComputedStyle(heading).color.match(/[\\d.]+/g)?.map(Number) ?? [];
    return cardBg[0] < 30
      && inputBg[0] < 30
      && headingRgb.slice(0, 3).reduce((sum, value) => sum + value, 0) / 3 > 180
      && card.getBoundingClientRect().height < 560;
  })()`), true);
  await cdp.value(`document.querySelector('[data-existing-runtime-paths]').scrollIntoView({ block: 'start' })`);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
  await captureScreenshot(cdp, "existing-runtime-paths-desktop.png");
  assert.equal(await cdp.value(`document.querySelector('[data-existing-runtime-paths]').open`), true);
  await cdp.value(`document.querySelector('[data-existing-runtime-paths]').open = false`);
  await cdp.wait(`!document.querySelector('[data-existing-runtime-paths]').open`, 3_000);

  const beforeRepairConfirm = actions.filter((item) => item.action === "prepare-runtime").length;
  await cdp.value(`document.querySelector('[data-prepare-runtime="python"]').click()`);
  await cdp.wait(`document.querySelector('#confirmDialog').open`, 3_000);
  assert.equal(await cdp.value(`document.querySelector('#confirmTitle').textContent`), "修复 Python 运行环境");
  await cdp.value(`document.querySelector('[data-confirm-value="cancel"]').click()`);
  await cdp.wait(`!document.querySelector('#confirmDialog').open`, 3_000);
  assert.equal(actions.filter((item) => item.action === "prepare-runtime").length, beforeRepairConfirm);

  holdNextRuntimePrepare = true;
  await cdp.value(`document.querySelector('[data-prepare-runtime="ffmpeg"]').click()`);
  await cdp.wait(`document.querySelector('[data-runtime-operation="ffmpeg"]')`, 3_000);
  await cdp.wait(`Number(document.querySelector('[data-runtime-elapsed]')?.textContent.match(/\\d+/)?.[0] ?? 0) >= 1`, 3_500);
  await cdp.value(`document.querySelector('[data-cancel-runtime]').click()`);
  await cdp.wait(`document.querySelector('[data-runtime-outcome="cancelled"]') && !document.querySelector('[data-runtime-operation]')`, 4_000);
  await waitFor(() => abortedPrepareResponses >= 1, 3_000, "runtime preparation abort");
  const cancelledPrepare = actions.find((item) => item.action === "prepare-runtime");
  assert.deepEqual(cancelledPrepare.components, ["ffmpeg"]);
  assert.equal(cancelledPrepare.directory, "D:\\WhaleSong\\tools");
  assert.equal(cancelledPrepare.downloadDirectory, "D:\\WhaleSong\\songs");
  assert.equal(cancelledPrepare.mode, "install");

  await cdp.value(`document.querySelector('[data-prepare-runtime="ffmpeg"]').click()`);
  await cdp.wait(`document.querySelector('[data-runtime-outcome="success"]')`, 6_000);
  assert.match(await cdp.value(`document.querySelector('[data-runtime-outcome="success"]')?.textContent ?? ""`), /FFmpeg 音频工具 9\.0\.2 已安装并通过启动校验/);
  assert.equal(await cdp.value(`document.querySelector('[data-prepare-runtime="ffmpeg"]')?.textContent.trim()`), "修复");
  await captureScreenshot(cdp, "first-training-desktop.png");

  state.externalEngine = unavailableExternalEngine();
  state.onboarding.installed = true;
  await cdp.send("Page.navigate", { url: `${baseUrl}/plugins/whale-song/?stage=first` });
  await cdp.wait(`document.querySelector('[data-view="first"]') && document.querySelector('[data-external-engine-panel]').dataset.externalEngineStatus === 'error'`, 6_000);
  assert.match(await cdp.value(`document.querySelector('.env-summary').textContent`), /外部引擎未就绪/);
  assert.match(await cdp.value(`document.querySelector('[data-cover-backend-banner][data-surface="first"]').textContent`), /当前翻唱后端：外部翻唱引擎不可用/);
  assert.match(await cdp.value(`document.querySelector('[data-cover-backend-banner][data-surface="first"]').textContent`), /在下方外部引擎面板重新检测或修复配置.*停用外部引擎后恢复本机引擎/);
  assert.equal(await cdp.value(`document.querySelector('[data-external-engine-panel]').dataset.effectiveBackend`), "external");
  assert.equal(await cdp.value(`document.querySelector('[data-external-engine-panel]').dataset.coverReady`), "false");
  assert.equal(await cdp.value(`document.querySelector('.first-next [data-stage-nav="voices"]').disabled`), true);

  await cdp.value(`document.querySelector('[data-stage-nav="create"]').click()`);
  await cdp.wait(`document.querySelector('[data-view="create"]')`, 5_000);
  assert.equal(await cdp.value(`document.querySelector('[data-view="create"]').dataset.effectiveBackend`), "external");
  assert.equal(await cdp.value(`document.querySelector('[data-view="create"]').dataset.coverReady`), "false");
  assert.match(await cdp.value(`document.querySelector('.create-health').textContent`), /外部翻唱引擎不可用/);
  assert.doesNotMatch(await cdp.value(`document.querySelector('.create-health').textContent`), /本机环境已就绪|只在本机处理/);
  assert.match(await cdp.value(`document.querySelector('[data-cover-backend-banner][data-surface="create"]').textContent`), /修复外部引擎.*停用外部引擎后恢复本机引擎/);
  assert.equal(await cdp.value(`document.querySelector('[data-cover-backend-banner][data-surface="create"] [data-stage-nav="first"]').textContent.trim()`), "到首次准备页修复");
  assert.match(await cdp.value(`document.querySelector('.local-import-panel').textContent`), /当前外部翻唱引擎不可用.*开始翻唱前请到首次准备页修复外部引擎或改用本机引擎/);
  assert.equal(await cdp.value(`document.querySelector('.start-sing').disabled`), true);
  assert.equal(await cdp.value(`document.querySelector('.start-sing').textContent.trim()`), "外部翻唱引擎不可用");
  const beforeBlockedCover = actions.filter((item) => item.action === "start-cover").length;
  await cdp.value(`document.querySelector('[data-cover-form]').requestSubmit()`);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 220));
  assert.equal(actions.filter((item) => item.action === "start-cover").length, beforeBlockedCover);
  assert.match(await cdp.value(`document.querySelector('.toast')?.textContent ?? ''`), /外部翻唱引擎不可用；请到首次准备页修复外部引擎，或停用外部引擎后恢复本机引擎/);
  await captureScreenshot(cdp, "external-engine-error-create-desktop.png");

  state.externalEngine = unconfiguredExternalEngine();
  state.externalEngine.readyForCover = true;
  state.onboarding.installed = true;
  await cdp.send("Page.navigate", { url: `${baseUrl}/plugins/whale-song/?stage=first` });
  await cdp.wait(`document.querySelector('[data-view="first"]') && document.querySelector('[data-external-engine-panel]').dataset.effectiveBackend === 'local'`, 6_000);

  await cdp.value(`document.querySelector('[data-stage-nav="voices"]').click()`);
  await cdp.wait(`document.querySelector('[data-view="voices"]') && document.querySelectorAll('.voice-card').length >= 2`, 5_000);
  assert.equal(await cdp.value(`document.documentElement.scrollWidth <= innerWidth + 1`), true);
  assert.equal(await cdp.value(`getComputedStyle(document.querySelector('.voices-hero'), "::after").backgroundImage.includes("/assets/dfy-library.png")`), true);
  assert.match(await cdp.value(`document.querySelector('[data-voice-origin="builtin"] .voice-character')?.getAttribute("src") ?? ""`),
    /\/assets\/dfy-sing\.png$/);
  assert.equal(await cdp.value(`Boolean(document.querySelector('[data-open-voice-import]'))`), true);
  assert.equal(await cdp.value(`Boolean(document.querySelector('#voiceImportDialog'))`), true);
  assert.equal(await cdp.value(`(() => {
    const card = document.querySelector('[data-voice-origin="builtin"]');
    if (!card) return false;
    const text = card.textContent;
    return text.includes('大肥鱼')
      && text.includes('铭言sir')
      && text.includes('CC BY-NC-SA 4.0')
      && text.includes('300 epoch')
      && !text.includes('已训练')
      && card.querySelector('a[href="https://modelscope.cn/models/seed200/MYSIR_DFY_YU1"]')
      && !card.querySelector('[data-rename-voice], [data-delete-voice]');
  })()`), true);
  await captureScreenshot(cdp, "voices-desktop.png");

  await cdp.value(`document.querySelector('[data-stage-nav="create"]').click()`);
  await cdp.wait(`document.querySelector('[data-view="create"]')`, 5_000);
  assert.equal(await cdp.value(`getComputedStyle(document.querySelector('.create-hero'), "::after").backgroundImage.includes("/assets/dfy-conduct.png")`), true);
  assert.match(await cdp.value(`document.querySelector(".voice-choice-avatar.is-builtin img")?.getAttribute("src") ?? ""`),
    /\/assets\/dfy-humming\.png$/);
  assert.equal(await cdp.value(`document.querySelector('[data-pitch-hint]')?.textContent.trim()`), "女声唱男声歌曲时，可先尝试升 2 个半音（+2）；建议根据试听微调。");
  assert.equal(await cdp.value(`document.querySelector('#pitch').getAttribute('aria-describedby')`), "pitchHint");
  assert.equal(await cdp.value(`(() => {
    const actions = document.querySelector('.render-actions-a');
    const start = actions.querySelector('.start-sing');
    const refresh = actions.querySelector('.icon-only');
    const startBox = start.getBoundingClientRect();
    const refreshBox = refresh.getBoundingClientRect();
    return Math.abs(startBox.top - refreshBox.top) <= 1
      && Math.abs(startBox.height - refreshBox.height) <= 1
      && Math.abs(startBox.height - 50) <= 1
      && Math.abs(refreshBox.width - refreshBox.height) <= 1
      && getComputedStyle(start).marginTop === '0px';
  })()`), true);
  await cdp.value(`document.querySelector('[data-source-tab="site"]').click()`);
  await cdp.wait(`document.querySelector('[data-music-config]')`, 4000);
  assert.equal(await cdp.value(`document.querySelector('#musicSiteUrl').value`), "");
  assert.equal(await cdp.value(`!document.querySelector('#musicSiteQuery') || document.querySelector('#musicSiteQuery').disabled`), true);
  assert.equal(await cdp.value(`document.querySelector('[data-music-config] [name="studioLyricsConsent"]').checked`),false);
  assert.equal(await cdp.value(`document.querySelector('[data-music-config] [name="confirmed"]').checked`),false);
  assert.equal(await cdp.value(`document.querySelector('#musicSiteBackupUrl').value`),"");
  assert.equal(await cdp.value(`document.querySelector('[data-music-mode="library"]').getAttribute('aria-pressed')`),"true");
  assert.equal(await cdp.value(`document.querySelector('#musicSiteKey').value`),"");
  assert.equal(await cdp.value(`Boolean(document.querySelector('[data-music-open-primary], [data-music-open-backup]'))`),false);
  await cdp.value(`(() => {
    document.querySelector('[data-music-mode="website"]').click();
    const f = document.querySelector('[data-music-config]');
    f.elements.url.value = 'music.example.org';
    f.elements.url.dispatchEvent(new Event('input',{bubbles:true}));
    if (f.elements.provider.value !== 'netease') throw Error('website search provider must default to netease');
    f.elements.provider.value = 'kugou';
    f.elements.provider.dispatchEvent(new Event('input',{bubbles:true}));
    f.elements.confirmed.checked = true;
    if (!f.elements.qqLyricsConsent.disabled) throw Error('QQ lyric consent must stay disabled before QQ website fallback is enabled');
    f.elements.qqFallback.checked = true;
    f.elements.qqFallback.dispatchEvent(new Event('input',{bubbles:true}));
    f.elements.studioLyricsConsent.checked = true;
    if (f.elements.qqLyricsConsent.disabled) throw Error('QQ lyric consent stayed disabled after enabling QQ fallback');
    f.elements.qqLyricsConsent.checked = true;
    f.requestSubmit();
  })()`);
  await cdp.wait(`document.querySelector('[data-music-search] button:enabled')`,4000);
  const webSave = actions.filter(row=>row.action==="save-music-site").at(-1);
  assert.equal(webSave.mode,"website");
  assert.equal(webSave.apiKey,undefined);
  assert.equal(webSave.provider,"kugou");
  assert.equal(webSave.qqFallback,true);
  assert.equal(webSave.studioLyricsConsent,true);
  assert.equal(webSave.qqLyricsConsent,true);
  assert.equal(state.config.musicSite.automatic,true);
  assert.equal(state.config.musicSite.provider,"kugou");
  assert.equal(state.config.musicSite.qqAutoLyrics,true);
  assert.equal(state.config.musicSite.studioAutoLyrics,true);
  assert.equal(await cdp.value(`document.querySelector('#musicSiteProvider').value`),"kugou");
  assert.equal(await cdp.value(`document.querySelector('[data-music-config]').closest('details').open`),false);
  assert.equal(await cdp.value(`Boolean(document.querySelector('[data-music-open-primary], [data-music-open-backup]'))`),false);
  assert.equal(await cdp.value(`Boolean(document.querySelector('[data-switch-to-library]'))`),false);
  assert.match(await cdp.value(`document.querySelector('.music-workflow').textContent`), /支持普通音乐网站、授权音乐库和其他网站 API/);
  assert.equal(await cdp.value(`!!document.querySelector('[data-pick-song]')`),true);
  assert.equal(actions.some(row=>row.action==="search-music-site" || row.action==="import-music-site"),false);
  await cdp.value(`(() => {
    const f = document.querySelector('[data-music-search]');
    f.elements.query.value = '合成网站';
    f.elements.artist.value = '网站歌手';
    f.requestSubmit();
  })()`);
  await cdp.wait(`document.querySelector('[data-music-download="test-website-track"]')`,4000);
  assert.equal(actions.filter(row=>row.action==="search-music-site").at(-1).artist,"网站歌手");
  assert.equal(await cdp.value(`document.querySelector('.opt-in-results').textContent.includes('公开音乐网站')`),true);
  assert.equal(await cdp.value(`document.querySelector('.opt-in-results').textContent.includes('music.example.org')`),true);
  assert.equal(await cdp.value(`document.querySelector('.opt-in-results li [data-music-download="test-website-track"]').textContent.trim()`),"音频＋同步歌词 · 下载并选用");
  assert.equal(await cdp.value(`document.querySelector('.opt-in-results li [data-music-download="test-website-audio-only"]').textContent.trim()`),"下载并设为原曲");
  await cdp.value(`document.querySelector('[data-music-download="test-website-track"]').click()`);
  await cdp.wait(`document.querySelector('#confirmDialog').open`,4000);
  assert.match(await cdp.value(`document.querySelector('#confirmMessage').textContent`), /合成网站歌曲/);
  await cdp.value(`document.querySelector('#confirmAccept').click()`);
  await cdp.wait(`document.querySelector('[data-music-selected]')`,4000);
  assert.equal(actions.filter(row=>row.action==="import-music-site").at(-1).resultId,"test-website-track");
  assert.match(await cdp.value(`document.querySelector('.source-current').textContent`), /合成网站歌曲/);
  assert.match(await cdp.value(`document.querySelector('.source-current').textContent`), /网站原曲 · 已保存本机/);
  assert.match(await cdp.value(`document.querySelector('.opt-in-results').textContent`), /音频和同步歌词已保存/);
  await captureScreenshot(cdp,"website-search-desktop.png");
  await cdp.value(`document.querySelector('[data-music-clear]').click()`);
  await cdp.wait(`document.querySelector('#musicSiteUrl')?.value === '' && !document.querySelector('#musicSiteQuery')`,4000);
  state.songs=state.songs.filter(song=>song.id!=="test-website-import");
  // Legacy manual websites remain read-only entry links and can be migrated by saving again.
  state.config.musicSite={
    url:"https://legacy.example.org/",enabled:true,mode:"website",automatic:false,
    credentialReady:true,qqFallback:false,
  };
  await cdp.send("Page.navigate",{url:`${baseUrl}/plugins/whale-song/?stage=create`});
  await cdp.wait(`document.querySelector('[data-source-tab="site"]')`,5000);
  await cdp.value(`document.querySelector('[data-source-tab="site"]').click()`);
  await cdp.wait(`document.querySelector('[data-music-config]')`,4000);
  assert.equal(await cdp.value(`document.querySelector('[data-music-config]').closest('details').open`),true);
  assert.equal(await cdp.value(`document.querySelector('[data-music-open-primary]').href`),"https://legacy.example.org/");
  assert.equal(await cdp.value(`document.querySelector('[data-music-open-primary]').rel`),"noopener noreferrer");
  assert.equal(await cdp.value(`Boolean(document.querySelector('[data-music-search]'))`),false);
  assert.match(await cdp.value(`document.querySelector('.music-workflow').textContent`), /旧版手动网站入口/);
  assert.match(await cdp.value(`document.querySelector('[data-music-config] [type="submit"]').textContent`), /重新保存并启用搜索/);
  // Backup websites keep an independent provider and QQ lyric consent.
  const actionsBeforeLegacyBackup=actions.length;
  await cdp.value(`(() => {
    document.querySelector('.station-backup').open=true;
    document.querySelector('[data-backup-mode="website"]').click();
  })()`);
  await cdp.wait(`document.querySelector('#musicSiteBackupProvider')`,4000);
  assert.equal(await cdp.value(`document.querySelector('#musicSiteBackupProvider').value`),"netease");
  assert.equal(await cdp.value(`document.querySelector('[data-music-backup-config] [name="qqLyricsConsent"]').disabled`),true);
  await cdp.value(`(() => {
    const f=document.querySelector('[data-music-backup-config]');
    f.elements.url.value='https://backup-web.example.org/';
    f.elements.url.dispatchEvent(new Event('input',{bubbles:true}));
    f.elements.provider.value='kuwo';
    f.elements.provider.dispatchEvent(new Event('input',{bubbles:true}));
    f.elements.confirmed.checked=true;
    f.elements.qqFallback.checked=true;
    f.elements.qqFallback.dispatchEvent(new Event('input',{bubbles:true}));
    f.elements.studioLyricsConsent.checked=true;
    f.elements.qqLyricsConsent.checked=true;
    f.requestSubmit();
  })()`);
  await cdp.wait(`document.querySelector('[data-music-search][data-search-slot="backup"] button:enabled')`,4000);
  const backupWebSave=actions.filter(row=>row.action==="save-music-site").at(-1);
  assert.equal(backupWebSave.slot,"backup");
  assert.equal(backupWebSave.mode,"website");
  assert.equal(backupWebSave.provider,"kuwo");
  assert.equal(backupWebSave.qqFallback,true);
  assert.equal(backupWebSave.studioLyricsConsent,true);
  assert.equal(backupWebSave.qqLyricsConsent,true);
  assert.equal(await cdp.value(`document.querySelector('[data-music-search] button').textContent.includes('搜索备选网站')`),true);
  await cdp.value(`document.querySelector('[data-music-backup-clear]').click()`);
  await cdp.wait(`!document.querySelector('[data-music-backup-clear]')`,4000);
  // Configure a generic, no-key API backup while the legacy manual primary remains read-only.
  // The browser only calls the fixture host, never these illustrative URLs.
  await cdp.value(`(() => {
    document.querySelector('.station-backup').open=true;
    document.querySelector('[data-backup-mode="json-api"]').click();
    const f=document.querySelector('[data-music-backup-config]');
    f.elements.url.value='https://backup.example.net/';
    f.elements.url.dispatchEvent(new Event('input',{bubbles:true}));
    f.querySelector('[data-music-api-example]').click();
    const profile=JSON.parse(f.elements.apiProfile.value);
    profile.documentationUrl='https://backup.example.net/docs';
    f.elements.apiProfile.value=JSON.stringify(profile);
    f.elements.apiProfile.dispatchEvent(new Event('input',{bubbles:true}));
    f.elements.apiAuthorized.checked=true;
    f.elements.studioLyricsConsent.checked=true;
    f.elements.confirmed.checked=true;
    f.requestSubmit();
  })()`);
  await cdp.wait(`document.querySelector('[data-music-search][data-search-slot="backup"] button:enabled')`,4000);
  assert.equal(actions.slice(actionsBeforeLegacyBackup).some(row=>row.action==="search-music-site"),false);
  assert.equal(await cdp.value(`document.querySelector('[data-music-search] button').textContent.includes('搜授权备选音乐库')`),true);
  await cdp.value(`(() => { const f=document.querySelector('[data-music-search]'); f.elements.query.value='备选测试'; f.requestSubmit(); })()`);
  await cdp.wait(`document.querySelector('.opt-in-results')?.textContent.includes('备选来源')`,4000);
  assert.equal(actions.filter(row=>row.action==="search-music-site").at(-1).slot,"backup");
  const backupSave=actions.filter(row=>row.action==="save-music-site").at(-1);
  assert.equal(backupSave.mode,"json-api");
  assert.equal(backupSave.apiAuthorityConfirmed,true);
  assert.equal(backupSave.apiKey,undefined);
  assert.equal(backupSave.provider,undefined);
  assert.equal(backupSave.qqLyricsConsent,undefined);
  assert.equal(JSON.parse(backupSave.apiProfile).auth,"none");
  await cdp.value(`document.querySelector('[data-music-clear]').click()`);
  await cdp.wait(`document.querySelector('#confirmDialog').open`,4000);
  await cdp.value(`document.querySelector('#confirmAccept').click()`);
  await cdp.wait(`document.querySelector('#musicSiteUrl')?.value === '' && !document.querySelector('#musicSiteQuery')`,4000);
  // Generic primary: fresh fields blank, example does not supply any URL,
  // invalid JSON and separate authority do not save; an explicit search
  // tests the configured origin, exact artist, refusal, and no-result state.
  const beforeGeneric=actions.filter(row=>row.action==="save-music-site").length;
  await cdp.value(`document.querySelector('[data-music-mode="json-api"]').click()`);
  assert.equal(await cdp.value(`document.querySelector('#musicSiteUrl').value`),"");
  assert.equal(await cdp.value(`document.querySelector('#musicSiteProfile').value`),"");
  await cdp.value(`(() => {
    const f=document.querySelector('[data-music-config]');
    f.querySelector('[data-music-api-example]').click();
    f.elements.url.value='https://generic.example.org/';
    f.elements.url.dispatchEvent(new Event('input',{bubbles:true}));
    f.elements.apiProfile.value='{';
    f.elements.apiProfile.dispatchEvent(new Event('input',{bubbles:true}));
    f.elements.confirmed.checked=true; f.elements.apiAuthorized.checked=true;
    f.requestSubmit();
  })()`);
  assert.equal(actions.filter(row=>row.action==="save-music-site").length,beforeGeneric);
  await cdp.value(`(() => {
    const f=document.querySelector('[data-music-config]');
    f.querySelector('[data-music-api-example]').click();
    const profile=JSON.parse(f.elements.apiProfile.value);
    profile.documentationUrl='https://generic.example.org/docs';
    profile.auth='bearer';
    f.elements.apiProfile.value=JSON.stringify(profile);
    f.elements.apiProfile.dispatchEvent(new Event('input',{bubbles:true}));
    f.elements.apiKey.value='fixture-generic-key-0123456789';
    f.elements.confirmed.checked=true;
    f.elements.studioLyricsConsent.checked=true;
    f.requestSubmit();
  })()`);
  assert.equal(actions.filter(row=>row.action==="save-music-site").length,beforeGeneric);
  await cdp.value(`(() => {
    const f=document.querySelector('[data-music-config]');
    f.elements.apiAuthorized.checked=true; f.requestSubmit();
  })()`);
  await cdp.wait(`document.querySelector('#musicSiteQuery')?.disabled === false`,4000);
  const genericSave=actions.filter(row=>row.action==="save-music-site").at(-1);
  assert.equal(genericSave.mode,"json-api");
  assert.equal(genericSave.apiAuthorityConfirmed,true);
  assert.equal(genericSave.provider,undefined);
  assert.equal(genericSave.qqLyricsConsent,undefined);
  assert.equal(JSON.parse(genericSave.apiProfile).auth,"bearer");
  assert.equal(await cdp.value(`document.querySelector('#musicSiteKey').value`),"");
  assert.equal(await cdp.value(`document.body.textContent.includes('fixture-generic-key-0123456789') || JSON.stringify(localStorage).includes('fixture-generic-key-0123456789')`),false);
  const genericLocation=await cdp.value("location.href");
  const genericSearch=async (title,artist="")=>{
    await cdp.value(`(() => { const f=document.querySelector('[data-music-search]'); f.elements.query.value=${JSON.stringify(title)}; f.elements.artist.value=${JSON.stringify(artist)}; f.requestSubmit(); })()`);
  };
  await genericSearch("fixture-empty");
  await cdp.wait(`document.querySelector('.station-help')?.textContent.includes('没有找到')`,4000);
  assert.equal(await cdp.value(`!!document.querySelector('[data-music-download]')`),false);
  const expected403Start=cdp.errors.length;
  await genericSearch("fixture-refused");
  await cdp.wait(`document.querySelector('.station-help')?.textContent.includes('403')`,4000);
  assert.equal(await cdp.value(`!!document.querySelector('[data-music-download]')`),false);
  await waitFor(()=>cdp.errors.length>expected403Start,3000,"expected refusal HTTP console log");
  assert.equal(cdp.errors.length,expected403Start+1);
  assert.match(cdp.errors[expected403Start],/403/);
  cdp.errors.splice(expected403Start,1); // Only the explicitly injected refusal is expected.
  await genericSearch("合成 API 测试","合成歌手");
  await cdp.wait(`document.querySelector('[data-music-download="generic-track"]')`,4000);
  assert.equal(actions.filter(row=>row.action==="search-music-site").at(-1).artist,"合成歌手");
  await cdp.value(`document.querySelector('[data-music-download="generic-track"]').click()`);
  await cdp.wait(`document.querySelector('#confirmDialog').open`,4000);
  await cdp.value(`document.querySelector('#confirmAccept').click()`);
  await cdp.wait(`document.querySelector('[data-music-selected]')`,4000);
  assert.equal(actions.filter(row=>row.action==="import-music-site").at(-1).resultId,"generic-track");
  assert.equal(await cdp.value("location.href"),genericLocation);
  assert.match(await cdp.value(`document.querySelector('.opt-in-results').textContent`),/音频和同步歌词已保存/);
  await cdp.value(`document.querySelector('[data-music-clear]').click()`);
  await cdp.wait(`document.querySelector('#musicSiteUrl')?.value === '' && !document.querySelector('#musicSiteQuery')`,4000);
  // The generic audio is a fixture; isolate it from later library/UI assertions.
  state.songs=state.songs.filter(song=>song.id!=="test-generic-import");
  await cdp.value(`document.querySelector('[data-source-tab="file"]').click()`);
  await cdp.value(`(() => {
    document.querySelector('[data-source-tab="site"]').click();
    document.querySelector('[data-music-mode="library"]').click();
    const f = document.querySelector('[data-music-config]');
    f.elements.url.value = 'https://library.example.net/';
    f.elements.apiKey.value = 'fixture-only-key-0123456789';
    f.elements.url.dispatchEvent(new Event('input',{bubbles:true}));
    f.elements.confirmed.checked = true;
    f.elements.studioLyricsConsent.checked = true;
    f.requestSubmit();
  })()`);
  await cdp.wait(`document.querySelector('#musicSiteQuery')?.disabled === false`, 4000);
  await cdp.value(`(() => {
    const f=document.querySelector('[data-music-search]'); f.elements.query.value='合成测试';f.requestSubmit();
  })()`);
  await cdp.wait(`document.querySelector('[data-music-download]')`,4000);
  assert.equal(await cdp.value(`document.querySelector('.opt-in-results').textContent.includes('未声明同步歌词')`),true);
  assert.equal(await cdp.value(`!!document.querySelector('[data-music-with-lyrics]')`),false);
  const studioLocation = await cdp.value(`location.href`);
  assert.equal(await cdp.value(`Boolean(document.querySelector('[data-music-open-primary], [data-music-open-backup]'))`),false);
  await cdp.value(`document.querySelector('[data-music-auto-lyrics]').click()`);
  await cdp.wait(`document.querySelector('#confirmAccept').closest('dialog')?.open`,4000);
  await cdp.value(`document.querySelector('#confirmAccept').click()`);
  await cdp.wait(`document.querySelector('.source-current').textContent.includes('合成测试') && document.querySelector('.source-lyrics-actions').textContent.includes('已绑定原曲歌词')`,4000);
  assert.equal(actions.filter(row=>row.action==="save-music-site").at(-1).studioLyricsConsent,true);
  assert.equal(actions.filter(row=>row.action==="import-music-site").at(-1).lyricsConfirmed,undefined);
  assert.equal(await cdp.value(`location.href`), studioLocation);
  assert.equal(await cdp.value(`document.querySelector('[data-source-tab="site"]').getAttribute('aria-selected')`),"true");
  assert.equal(await cdp.value(`!!document.querySelector('[data-music-selected]')`),true);
  assert.match(await cdp.value(`document.querySelector('.opt-in-results').textContent`), /音频和同步歌词已保存/);
  assert.equal(await cdp.value(`!!document.querySelector('[data-music-download="test-audio-only"]')`),true);
  await cdp.value(`document.querySelector('[data-music-download="test-audio-only"]').click()`);
  await cdp.wait(`document.querySelector('#confirmDialog').open`,4000);
  await cdp.value(`document.querySelector('#confirmAccept').click()`);
  await cdp.wait(`document.querySelector('.source-current').textContent.includes('无词样本') && document.querySelector('.opt-in-results').textContent.includes('音频已保存，未取得同步歌词')`,4000);
  assert.equal(await cdp.value(`location.href`), studioLocation);
  await cdp.value(`document.querySelector('[data-music-use-imported="test-site-import"]').click()`);
  await cdp.wait(`document.querySelector('.source-current').textContent.includes('合成测试')`,4000);
  await captureScreenshot(cdp,"website-companion-desktop.png");
  await cdp.value(`document.querySelector('[data-source-tab="site"]').click()`);
  await cdp.value(`document.querySelector('[data-music-clear]').click()`);
  await cdp.wait(`document.querySelector('#musicSiteUrl')?.value === '' && !document.querySelector('#musicSiteQuery')`,4000);
  await cdp.value(`document.querySelector('[data-source-tab="file"]').click()`);
  await captureScreenshot(cdp, "create-desktop.png");
  assert.equal(await cdp.value(`(() => {
    const f = document.querySelector('[data-cover-form]');
    const el = f.elements;
    if (!el.keepHarmony.checked || !el.stereo.checked || el.rmsMixRate.value !== '0.75'
      || el.leadGain.value !== '100' || el.instrumentalGain.value !== '100') return [...el].map(e => [e.name,e.value,e.checked,e.disabled]);
    f.querySelector('[data-fx-group="gain"]').open = true;
    const slider = f.querySelector('[data-slider="leadGain"]');
    if (!el.smartHarmony.checked || el.softenDb.value!=="2.5") return "smart defaults missing";
    el.eqDeblur.click();
    if (!el.softenDb.closest(".fx-control").hidden) return "softening visible without EQ";
    el.eqDeblur.click();
    slider.value = '87';
    slider.dispatchEvent(new Event('input',{bubbles:true}));
    el.keepHarmony.click();
    if (!el.smartHarmony.closest("label").hidden) return "smart harmony visible without split";
    if (!el.leadGain.closest('.fx-control').hidden || el.soloGain.closest('.fx-control').hidden) return "harmony rows failed to switch";
    el.keepHarmony.click();
    if (el.smartHarmony.closest("label").hidden) return "smart harmony not restored";
    el.smartHarmony.click();
    el.softenDb.value="3.5";
    if (!f.checkValidity()) return [...f.querySelectorAll(':invalid')].map(e => [e.name,e.value,e.validationMessage]);
    return el.leadGain.value === '87' || el.leadGain.value;
  })()`), true);
  await cdp.value(`document.querySelector('[data-fx-group="gain"]').scrollIntoView({block:"center"})`);
  await captureScreenshot(cdp, "effects-desktop.png");
  await cdp.value(`document.querySelector('[data-fx-save]').click()`);
  await waitFor(() => actions.some(a => a.action === "save-config" && a.patch?.effects?.leadGain === .87), 4000, "save singing defaults");
  assert.ok(actions.some(a=>a.patch?.effects?.smartHarmony===false&&a.patch.effects.softenDb===3.5));
  await cdp.value(`document.querySelector('[data-fx-reset]').click()`);
  assert.equal(await cdp.value(`document.querySelector('[name=leadGain]').value`), "100");
  assert.ok(await cdp.value(`document.querySelector('[name=smartHarmony]').checked && document.querySelector('[name=softenDb]').value==="2.5"`));

  // Real browser: this studio must not enqueue combined vocals by default.
  state.config.runtime.karaokeModelPath=false;
  await cdp.send("Page.navigate", {url:`${baseUrl}/plugins/whale-song/?stage=create`});
  await cdp.wait(`document.querySelector('[name="keepHarmony"]')?.disabled`,5000);
  const beforeCombined=actions.filter(a=>a.action==="start-cover").length;
  await cdp.value(`(() => {
    const f=document.querySelector('[data-cover-form]');
    f.elements.outputFull.checked=true;
    f.requestSubmit();
  })()`);
  await cdp.wait(`document.querySelector('#confirmDialog')?.open && document.querySelector('#confirmTitle').textContent==='不能只换主唱'`,4000);
  assert.equal(actions.filter(a=>a.action==="start-cover").length,beforeCombined);
  await captureScreenshot(cdp,"harmony-stop-desktop.png");
  await cdp.value(`document.querySelector('button[data-confirm-value="cancel"]').click()`);
  assert.equal(actions.filter(a=>a.action==="start-cover").length,beforeCombined);
  await cdp.value(`document.querySelector('[data-cover-form]').requestSubmit()`);
  await cdp.wait(`document.querySelector('#confirmDialog')?.open`,4000);
  await cdp.value(`document.querySelector('#confirmAccept').click()`);
  await waitFor(()=>actions.filter(a=>a.action==="start-cover").length===beforeCombined+1,4000,"explicit combined-vocal cover");
  assert.equal(actions.filter(a=>a.action==="start-cover").at(-1).processing.keepHarmony,false);
  state.config.runtime.karaokeModelPath=true;
  await cdp.send("Page.navigate", {url:`${baseUrl}/plugins/whale-song/?stage=create`});
  await cdp.wait(`document.querySelector('[name="keepHarmony"]') && !document.querySelector('[name="keepHarmony"]').disabled`,5000);


  await cdp.value(`document.querySelector('[data-stage-nav="player"]').click()`);
  await cdp.wait(`document.querySelector('[data-view="player"]') && document.querySelector('[data-play-track="track-1"]')`, 5_000);
  assert.match(await cdp.value(`document.querySelector(".rail-mascot-a")?.getAttribute("src") ?? ""`), /\/assets\/dfy-trumpet\.png$/);
  assert.equal(await cdp.value(`document.querySelector(".rail-mascot-a")?.alt`), "大肥鱼吹小号");
  assert.equal(await cdp.value(`document.querySelectorAll('.queue-row').length`), 2);
  assert.equal(await cdp.value(`(() => {
    const library = document.querySelector('.player-panel.library');
    return library.dataset.queueCollapsed === 'false'
      && !library.querySelector('.queue-view').hidden
      && !library.querySelector('[data-queue-collapsed-summary]')
      && library.querySelector('[data-queue-match]').textContent.trim() === '共 2 首'
      && library.querySelector('[data-toggle-queue]').getAttribute('aria-expanded') === 'true';
  })()`), true);
  await cdp.value(`(() => {
    const input = document.querySelector('[data-queue-search]');
    input.value = '潮汐';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  assert.equal(await cdp.value(`(() => {
    const rows = [...document.querySelectorAll('[data-queue-row]')];
    return rows.filter((row) => !row.hidden).length === 1
      && rows.find((row) => row.querySelector('[data-play-track="track-2"]'))?.hidden === false
      && rows.find((row) => row.querySelector('[data-play-track="track-1"]'))?.hidden === true
      && document.querySelector('[data-queue-match]').textContent.trim() === '显示 1 / 2 首'
      && document.querySelector('.player-panel.library').dataset.queueTotal === '2'
      && document.querySelector('[data-queue-search-empty]').hidden === true;
  })()`), true);
  await cdp.value(`(() => {
    const input = document.querySelector('[data-queue-search]');
    input.value = '海盐';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  assert.equal(await cdp.value(`(() => {
    const rows = [...document.querySelectorAll('[data-queue-row]')];
    return rows.find((row) => row.querySelector('[data-play-track="track-1"]'))?.hidden === false
      && rows.find((row) => row.querySelector('[data-play-track="track-2"]'))?.hidden === true;
  })()`), true);
  await cdp.value(`(() => {
    const input = document.querySelector('[data-queue-search]');
    input.value = '不存在的成品';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  assert.equal(await cdp.value(`(() => {
    const rows = [...document.querySelectorAll('[data-queue-row]')];
    const empty = document.querySelector('[data-queue-search-empty]');
    return rows.every((row) => row.hidden)
      && empty.hidden === false
      && empty.textContent.includes('没有找到匹配的成品')
      && document.querySelector('[data-queue-match]').textContent.trim() === '显示 0 / 2 首';
  })()`), true);
  await cdp.value(`document.querySelector('[data-queue-search-empty] [data-clear-queue-search]').click()`);
  assert.equal(await cdp.value(`(() => {
    const value = document.querySelector('[data-queue-search]').value;
    const visible = [...document.querySelectorAll('[data-queue-row]')].filter((row) => !row.hidden).length;
    const match = document.querySelector('[data-queue-match]').textContent.trim();
    const emptyHidden = document.querySelector('[data-queue-search-empty]').hidden;
    return value === '' && visible === 2 && match === '共 2 首' && emptyHidden;
  })()`), true);
  await cdp.value(`document.querySelector('[data-toggle-queue]').click()`);
  await cdp.wait(`document.querySelector('.player-panel.library')?.dataset.queueCollapsed === 'true'`, 3_000);
  assert.equal(await cdp.value(`(() => {
    const library = document.querySelector('.player-panel.library');
    const summary = library.querySelector('[data-queue-collapsed-summary]');
    return library.querySelector('.queue-view').hidden
      && summary.textContent.includes('晚风告白')
      && summary.textContent.includes('海盐')
      && localStorage.getItem('whale-song:queue-collapsed') === '1'
      && library.querySelector('[data-toggle-queue]').getAttribute('aria-expanded') === 'false';
  })()`), true);
  await cdp.value(`document.querySelector('.mobile-nav [data-stage-nav="create"]').click()`);
  await cdp.wait(`document.querySelector('[data-view="create"]')`, 5_000);
  assert.match(await cdp.value(`document.querySelector(".rail-mascot-a")?.getAttribute("src") ?? ""`), /\/assets\/dfy-hug\.png$/);
  await cdp.value(`document.querySelector('.mobile-nav [data-stage-nav="player"]').click()`);
  await cdp.wait(`document.querySelector('[data-view="player"]') && document.querySelector('.player-panel.library')`, 5_000);
  assert.equal(await cdp.value(`document.querySelector('.player-panel.library').dataset.queueCollapsed`), "true");
  await cdp.value(`document.querySelector('[data-toggle-queue]').click()`);
  await cdp.wait(`document.querySelector('.player-panel.library')?.dataset.queueCollapsed === 'false'`, 3_000);
  assert.equal(await cdp.value(`localStorage.getItem('whale-song:queue-collapsed')`), "0");
  assert.equal(await cdp.value(`document.querySelector('[data-send-track="file"]').disabled`), false);
  assert.match(await cdp.value(`document.querySelector('.delivery-panel').textContent`), /官方 QQ 文件接口已经可用/);
  assert.equal(await cdp.value(`(() => {
    const panel = document.querySelector('.delivery-panel');
    const exportLink = panel.querySelector('[data-export-track]');
    const directory = panel.querySelector('[data-directory-form="exports"]');
    return Boolean(exportLink?.getAttribute('href'))
      && exportLink.textContent.includes('导出音频文件')
      && exportLink.download.endsWith('.wav')
      && Boolean(directory)
      && panel.querySelector('.delivery-actions-a').getBoundingClientRect().width < 340;
  })()`), true);
  const beforeFileSend = actions.length;
  const fileActions = () => actions.slice(beforeFileSend).filter(({ action }) =>
    ["player-qq-targets", "send-player-track", "send-track"].includes(action));
  await cdp.value(`document.querySelector('.player-qq[data-track-ref="track-1"]').click()`);
  await cdp.wait(`document.querySelector('#confirmDialog').open`, 5_000);
  const message = await cdp.value(`document.querySelector('#confirmMessage').textContent`);
  assert.match(message, /晚风告白/);
  assert.match(message, /原点歌私聊 · QQ 尾号 456/);
  assert.deepEqual(fileActions().map(({action}) => action), ["player-qq-targets"]);
  await cdp.value(`document.querySelector('#confirmDialog .dialog-actions [data-confirm-value="cancel"]').click()`);
  await cdp.wait(`!document.querySelector('#confirmDialog').open && !document.querySelector('.player-qq').disabled`, 5_000);
  assert.deepEqual(fileActions().map(({action}) => action), ["player-qq-targets"]);
  await cdp.value(`document.querySelector('.delivery-panel [data-send-track="file"]').click()`);
  await cdp.wait(`document.querySelector('#confirmDialog').open`, 5_000);
  assert.deepEqual(fileActions().map(({action}) => action), ["player-qq-targets", "player-qq-targets"]);
  await cdp.value(`document.querySelector('#confirmAccept').click()`);
  await cdp.wait(`document.querySelector('.delivery-panel').textContent.includes('音频文件 · QQ 已确认送达')`, 5_000);
  assert.deepEqual(fileActions().map(({action}) => action), ["player-qq-targets", "player-qq-targets", "send-player-track"]);
  const fileSendAction = fileActions().at(-1);
  assert.equal(fileSendAction.trackId, "track-1");
  assert.equal(fileSendAction.recipientJobId, "job-delivery");
  assert.equal(fileSendAction.confirmed, true);
  assert.equal(await cdp.value(`document.querySelectorAll('[data-send-track="file"]:disabled').length`), 2);
  assert.equal(await cdp.value(`document.querySelector('[data-send-track="voice"]').disabled`), false);
  const beforeVoiceSend = actions.filter((item) => item.action === "send-track").length;
  await cdp.value(`document.querySelector('[data-send-track="voice"]').click()`);
  await waitFor(() => actions.filter((item) => item.action === "send-track").length > beforeVoiceSend, 5_000, "send-track voice action");
  assert.equal(actions.filter((item) => item.action === "send-track").at(-1).format, "voice");
  await cdp.wait(`document.querySelector('.delivery-panel').textContent.includes('QQ 语音条 · QQ 已确认送达')`, 5_000);
  await cdp.value(`document.querySelector('[data-play-track="track-1"]').click()`);
  await cdp.wait(`document.querySelector('#audioEngine') && !document.querySelector('#audioEngine').paused`, 8_000);
  await cdp.wait(`document.querySelector('#spectrumCanvas')?.width > 0`, 4_000);
  await cdp.wait(`document.querySelector('#audioEngine').readyState >= 1`, 4_000);
  assert.equal(await cdp.value(`document.querySelector('#audioEngine').readyState >= 1`), true);
  await cdp.value(`document.querySelector('[data-player-control="play"]').click()`);
  await cdp.wait(`document.querySelector('#audioEngine').paused`, 4_000);
  assert.equal(await cdp.value(`document.querySelector('.album-sleeve use').getAttribute('href')`), "#sea-print");
  await cdp.value(`(() => { const d=document.querySelector('#volume');d.value='0';d.dispatchEvent(new Event('input',{bubbles:true})); })()`);
  await cdp.value(`document.querySelector('[data-stage-nav="create"]').click()`);
  await cdp.wait(`document.querySelector('[data-view="create"]')`, 4000);
  await cdp.value(`document.querySelector('[data-stage-nav="player"]').click()`);
  await cdp.wait(`document.querySelector('[data-view="player"] #volume')`, 4000);
  assert.equal(await cdp.value(`document.querySelector('#volume').value`), "0");
  await cdp.value(`(() => { const d=document.querySelector('#volume');d.value='0.8';d.dispatchEvent(new Event('input',{bubbles:true})); })()`);
  await cdp.value(`document.querySelector('[data-player-control="play"]').click()`);
  await cdp.wait(`document.querySelector('#nowSourceState').textContent==='正在播放'`, 4000);
  await cdp.value(`document.querySelector('[data-player-control="play"]').click()`);
  await cdp.wait(`document.querySelector('#nowSourceState').textContent==='已暂停'`, 4000);
  await captureScreenshot(cdp, "player-desktop.png");
  await lyricsBrowserCases(cdp, "desktop");
  await onlineLyricsBrowserCases(cdp,"desktop");
  const beforeExportDirectory = actions.filter((item) => item.action === "save-config").length;
  await cdp.value(`document.querySelector('.delivery-dir-editor > summary').click()`);
  await cdp.wait(`document.querySelector('.delivery-dir-editor').open`, 3_000);
  await cdp.value(`(() => {
    const input = document.querySelector('#deliveryExportPath');
    input.value = 'D:/WhaleSong/exports-a';
    document.querySelector('[data-directory-form="exports"]').requestSubmit();
  })()`);
  await waitFor(
    () => actions.filter((item) => item.action === "save-config").length > beforeExportDirectory,
    5_000,
    "delivery export directory save",
  );
  const exportDirectoryAction = actions.filter((item) => item.action === "save-config").at(-1);
  assert.deepEqual(exportDirectoryAction.patch, { paths: { exports: "D:/WhaleSong/exports-a" } });

  await cdp.value(`document.querySelector('[data-new-playlist]').click()`);
  await cdp.wait(`document.querySelector('#playlistDialog').open`, 3_000);
  const playlistChecks=await cdp.value(`(() => {
    const dialog=document.querySelector('#playlistDialog');
    const row=dialog.querySelector('.member-check');
    const checkbox=row.querySelector('input');
    const inspect=()=>{
      const rgb=color=>color.match(/[\\d.]+/g).map(Number);
      const surface=rgb(getComputedStyle(row).backgroundColor);
      const base=rgb(getComputedStyle(dialog).backgroundColor);
      const bg=base.slice(0,3).map((x,i)=>x+(surface[i]-x)*(surface[3]??1));
      const luminance=values=>values.slice(0,3).reduce((sum,v,i)=>{
        const n=v/255;
        return sum+[.2126,.7152,.0722][i]*(n<=.04045?n/12.92:((n+.055)/1.055)**2.4);
      },0);
      return ['b','span>span'].map(selector=>{
        const style=getComputedStyle(row.querySelector(selector));
        const a=luminance(rgb(style.color)),b=luminance(bg);
        return {ratio:(Math.max(a,b)+.05)/(Math.min(a,b)+.05),size:parseFloat(style.fontSize)};
      });
    };
    const off=inspect(); checkbox.checked=true;
    const on=inspect(); checkbox.checked=false;
    return [...off,...on];
  })()`);
  assert.ok(playlistChecks.every(({ratio,size})=>ratio>=4.5&&size>=12),JSON.stringify(playlistChecks));
  await captureScreenshot(cdp,"playlist-create.png");
  await cdp.value(`(() => {
    document.querySelector('#playlistName').value = '夜航循环';
    document.querySelector('#playlistMembers input[value="track-2"]').checked = true;
    document.querySelector('#playlistForm').requestSubmit();
  })()`);
  await cdp.wait(`document.querySelector('#playlistDialog') && !document.querySelector('#playlistDialog').open && [...document.querySelectorAll('.playlist-select b')].some(node => node.textContent === '夜航循环')`, 6_000);
  assert.equal(actions.some((item) => item.action === "create-playlist" && item.csrf), true);
  await cdp.value(`document.querySelector('[data-track-playlists="track-2"]').click()`);
  await cdp.wait(`document.querySelector('#playlistDialog').open && document.querySelector('#playlistMembers input[value="playlist-new"]').checked`,3000);
  assert.equal(await cdp.value(`(() => {
    const row=document.querySelector('#playlistMembers input[value="playlist-new"]').closest('label');
    const title=getComputedStyle(row.querySelector('b'));
    const count=getComputedStyle(row.querySelector('span>span'));
    return document.querySelector('#playlistDialogTitle').textContent==="加入歌单" &&
      row.textContent.includes("夜航循环") && parseFloat(title.fontSize)>=14 &&
      parseFloat(count.fontSize)>=12 && !document.querySelector('#playlistName').required &&
      getComputedStyle(row).backgroundColor!=="rgba(255, 255, 255, 0.42)";
  })()`),true);
  await captureScreenshot(cdp,"playlist-quick-add.png");
  await cdp.value(`document.querySelector('#playlistForm [data-close-dialog]').click()`);
  await cdp.wait(`!document.querySelector('#playlistDialog').open`,3000);

  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  const builtinVoiceState = state.voices.find((item) => item.id === "builtin-dfy-yu01");
  builtinVoiceState.status = "missing";
  await cdp.send("Page.navigate", { url: `${baseUrl}/plugins/whale-song/?stage=first` });
  await cdp.wait(`document.querySelector('.default-voice-panel')?.dataset.builtinVoiceState === 'missing'`, 6_000);
  assert.equal(await cdp.value(`(() => {
    const voice = document.querySelector('.first-voice-card');
    const panel = voice.querySelector('.default-voice-panel');
    const install = panel.querySelector('[data-install-builtin-voice]');
    const controls = [...panel.querySelectorAll('.default-voice-actions > *')];
    const voiceBox = voice.getBoundingClientRect();
    return voice.getBoundingClientRect().top > document.querySelector('.first-env-card').getBoundingClientRect().top
      && Boolean(install)
      && !install.disabled
      && install.textContent.includes('一键下载并安装')
      && Boolean(panel.querySelector('a[href="https://modelscope.cn/models/seed200/MYSIR_DFY_YU1"]'))
      && controls.every((control) => control.getBoundingClientRect().height >= 44
        && control.getBoundingClientRect().right <= voiceBox.right + 1);
  })()`), true);
  assert.equal(await cdp.value(`document.documentElement.scrollWidth <= window.innerWidth + 1`), true);
  builtinVoiceState.status = "ready";
  await cdp.send("Page.navigate", { url: `${baseUrl}/plugins/whale-song/?stage=first` });
  await cdp.wait(`document.querySelector('.default-voice-panel')?.dataset.builtinVoiceState === 'ready'`, 6_000);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 150));
  assert.equal(await cdp.value(`(() => {
    const environment = document.querySelector('.first-env-card');
    const voice = document.querySelector('.first-voice-card');
    return environment.getBoundingClientRect().top < voice.getBoundingClientRect().top
      && environment.querySelector('.card-index').textContent.trim() === '1'
      && voice.querySelector('.card-index').textContent.trim() === '2'
      && voice.querySelector('.default-voice-panel').dataset.builtinVoiceState === 'ready'
      && [...voice.querySelectorAll('.default-voice-actions > *')].every((control) => control.getBoundingClientRect().height >= 44);
  })()`), true);
  assert.equal(await cdp.value(`document.documentElement.scrollWidth <= window.innerWidth + 1`), true);
  assert.equal(await cdp.value(`getComputedStyle(document.querySelector('.mobile-nav')).display !== 'none'`), true);
  assert.equal(await cdp.value(`[...document.querySelectorAll('.mobile-nav button')].every(button => button.getBoundingClientRect().height >= 44)`), true);
  assert.equal(await cdp.value(`[...document.querySelectorAll('.env-icon')].every((box) => {
    const glyph = box.querySelector('.icon');
    if (!glyph) return false;
    const outer = box.getBoundingClientRect();
    const inner = glyph.getBoundingClientRect();
    return Math.abs((outer.left + outer.width / 2) - (inner.left + inner.width / 2)) <= 1
      && Math.abs((outer.top + outer.height / 2) - (inner.top + inner.height / 2)) <= 1;
  })`), true);
  assert.equal(await cdp.value(`new Set([...document.querySelectorAll('[data-directory-form]')].map(node => Math.round(node.getBoundingClientRect().left))).size`), 1);
  assert.equal(await cdp.value(`new Set([...document.querySelectorAll('[data-runtime-path-form]')].map(node => Math.round(node.getBoundingClientRect().left))).size`), 1);
  assert.equal(await cdp.value(`[...document.querySelectorAll('.runtime-action-button')].every(button => button.getBoundingClientRect().height >= 44)`), true);
  assert.equal(await cdp.value(`[...document.querySelectorAll('.directory-btn')].every(button => button.getBoundingClientRect().height >= 44)`), true);
  assert.equal(await cdp.value(`!document.querySelector('#trainingAudioInput').hasAttribute('accept')`), true);
  assert.equal(await cdp.value(`!document.querySelector('#trainingFolderInput').hasAttribute('webkitdirectory')`), true);
  assert.equal(await cdp.value(`(() => {
    const zone = document.querySelector('.install-zone');
    const copy = zone.querySelector('.install-copy').getBoundingClientRect();
    const button = zone.querySelector(':scope > .primary-warm').getBoundingClientRect();
    const zoneBox = zone.getBoundingClientRect();
    const paddingLeft = parseFloat(getComputedStyle(zone).paddingLeft);
    return button.top >= copy.bottom
      && Math.abs(button.left - (zoneBox.left + paddingLeft)) <= 1
      && Math.abs(button.right - (zoneBox.right - paddingLeft)) <= 1;
  })()`), true);
  await captureScreenshot(cdp, "first-mobile.png");
  await cdp.value(`document.querySelector('[data-external-engine-panel] > summary').click()`);
  await cdp.wait(`document.querySelector('[data-external-engine-panel]').open`, 3_000);
  assert.equal(await cdp.value(`document.documentElement.scrollWidth <= window.innerWidth + 1`), true);
  assert.equal(await cdp.value(`[...document.querySelectorAll('.external-engine-form select, .external-engine-form input[type="text"], .external-engine-form input[type="number"], .external-engine-form input[type="password"]')].every(input => input.getBoundingClientRect().height >= 44)`), true);
  assert.equal(await cdp.value(`document.querySelector('.external-engine-clear-token').getBoundingClientRect().height >= 44`), true);
  assert.equal(await cdp.value(`[...document.querySelectorAll('.external-engine-actions button')].map(button => button.getBoundingClientRect().height).every(height => height >= 44)`), true);
  assert.equal(await cdp.value(`document.querySelector('#externalEngineToken').value`), "");
  assert.equal(await cdp.value(`(() => {
    const result = document.querySelector('[data-external-engine-detail]');
    const style = getComputedStyle(result);
    const bg = style.backgroundColor.match(/[\\d.]+/g)?.map(Number) ?? [];
    const fg = style.color.match(/[\\d.]+/g)?.map(Number) ?? [];
    return bg[0] <= 20
      && bg[3] < .7
      && fg.slice(0, 3).reduce((sum, value) => sum + value, 0) / 3 > 165
      && document.querySelector('#externalEngineHost').getBoundingClientRect().width >= 280
      && document.querySelector('#externalEnginePort').getBoundingClientRect().width >= 100;
  })()`), true);
  await cdp.value(`(() => {
    document.querySelector('[data-external-engine-panel]').scrollIntoView({ block: 'start' });
    window.scrollBy(0, -62);
  })()`);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
  await captureScreenshot(cdp, "external-engine-mobile.png");
  await cdp.value(`document.querySelector('[data-external-engine-panel] > summary').click()`);
  await cdp.wait(`!document.querySelector('[data-external-engine-panel]').open`, 3_000);
  await cdp.value(`document.querySelector('[data-existing-runtime-paths] > summary').click()`);
  await cdp.wait(`document.querySelector('[data-existing-runtime-paths]').open`, 3_000);
  assert.equal(await cdp.value(`(() => {
    const drawer = document.querySelector('[data-existing-runtime-paths]');
    return drawer.querySelectorAll('.runtime-path-card').length === 3
      && [...drawer.querySelectorAll('.runtime-path-field input')].every(input => input.getBoundingClientRect().height >= 44)
      && [...drawer.querySelectorAll('.runtime-path-save')].every(button => button.getBoundingClientRect().height >= 44)
      && document.documentElement.scrollWidth <= window.innerWidth + 1;
  })()`), true);
  await cdp.value(`document.querySelector('[data-existing-runtime-paths]').scrollIntoView({ block: 'start' })`);
  await cdp.value(`window.scrollBy(0, -22)`);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
  await captureScreenshot(cdp, "existing-runtime-paths-mobile.png");
  assert.equal(await cdp.value(`document.querySelector('[data-existing-runtime-paths]').open`), true);
  await cdp.value(`document.querySelector('[data-existing-runtime-paths]').open = false`);
  await cdp.wait(`!document.querySelector('[data-existing-runtime-paths]').open`, 3_000);

  await cdp.value(`document.querySelector('[data-training-mode="train"]').click()`);
  await cdp.wait(`document.querySelector('[data-start-training]') && document.querySelector('#trainingSteps')`, 4_000);
  assert.equal(await cdp.value(`document.querySelector('#trainingSteps').value`), "1800");
  assert.equal(await cdp.value(`[...document.querySelectorAll('.training-source-actions button')].every(button => button.getBoundingClientRect().height >= 44)`), true);
  assert.equal(await cdp.value(`document.querySelector('[data-start-training]').getBoundingClientRect().height >= 44`), true);
  assert.equal(await cdp.value(`document.documentElement.scrollWidth <= window.innerWidth + 1`), true);
  await cdp.value(`document.querySelector('.training-panel')?.scrollIntoView({ block: 'start' })`);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
  await captureScreenshot(cdp, "first-training-mobile.png");

  await cdp.value(`(() => {
    const file = new File([new Uint8Array(2048)], '长音频样本.wav', { type: 'audio/wav' });
    const transfer = new DataTransfer();
    transfer.items.add(file);
    const input = document.querySelector('#trainingAudioInput');
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await cdp.wait(`document.querySelector('.upload-item')?.textContent.includes('长音频样本.wav')`, 6_000);
  await waitFor(() => uploads.length === 1, 4_000, "raw training upload");
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].purpose, "training");
  assert.equal(uploads[0].csrf, "test-csrf-token");
  assert.equal(uploads[0].bytes, 2048);
  await cdp.wait(`!document.querySelector('[data-start-training]').disabled`, 3_000);
  await cdp.value(`document.querySelector('[data-start-training]').click()`);
  await cdp.wait(`document.querySelector('#globalNotice')?.textContent === ''`, 3_000).catch(() => {});
  await waitFor(() => actions.some((item) => item.action === "start-training"), 4_000, "start-training action");
  const trainingAction = actions.find((item) => item.action === "start-training");
  assert.equal(trainingAction.uploadIds[0], "upload-1");
  assert.equal(trainingAction.name, "我的新声音");
  assert.equal(trainingAction.steps, 1800);

  await cdp.value(`document.querySelector('[data-stage-nav="voices"]').click()`);
  await cdp.wait(`document.querySelector('[data-view="voices"]') && document.querySelectorAll('.voice-card').length >= 2`, 5_000);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 150));
  assert.equal(await cdp.value(`document.documentElement.scrollWidth <= window.innerWidth + 1`), true);
  assert.equal(await cdp.value(`[...document.querySelectorAll('.voice-action')].every(button => button.getBoundingClientRect().height >= 44)`), true);
  assert.equal(await cdp.value(`document.querySelector('[data-open-voice-import]').getBoundingClientRect().height >= 44`), true);
  await cdp.value(`document.querySelector('[data-open-voice-import]').click()`);
  await cdp.wait(`document.querySelector('#voiceImportDialog').open`, 3_000);
  assert.equal(await cdp.value(`document.querySelector('#voiceImportDialog').getBoundingClientRect().width <= window.innerWidth`), true);
  assert.equal(await cdp.value(`document.documentElement.scrollWidth <= window.innerWidth + 1`), true);
  assert.equal(await cdp.value(`[...document.querySelectorAll('#voiceImportDialog .file-picker')].every(picker => picker.getBoundingClientRect().height >= 44)`), true);
  assert.equal(await cdp.value(`[...document.querySelectorAll('#voiceImportDialog .dialog-actions button')].every(button => button.getBoundingClientRect().height >= 44)`), true);
  await captureScreenshot(cdp, "voice-import-mobile.png");
  await cdp.value(`document.querySelector('[data-voice-import-close]').click()`);
  await cdp.wait(`!document.querySelector('#voiceImportDialog').open`, 3_000);
  await captureScreenshot(cdp, "voices-mobile.png");

  await cdp.value(`document.querySelector('[data-stage-nav="player"]').click()`);
  await cdp.wait(`document.querySelector('[data-view="player"]') && document.querySelector('.transport-button')`, 5_000);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 150));
  assert.equal(await cdp.value(`document.documentElement.scrollWidth <= window.innerWidth + 1`), true);
  assert.equal(await cdp.value(`[...document.querySelectorAll('.transport-button')].every(button => button.getBoundingClientRect().height >= 44)`), true);
  assert.equal(await cdp.value(`(() => {
    const eyebrow = document.querySelector('.now-head .eyebrow');
    const source = document.querySelector('.now-source');
    const repeat = document.querySelector('[data-player-control="repeat"]');
    return eyebrow.scrollWidth <= eyebrow.clientWidth + 1
      && source.scrollWidth <= source.clientWidth + 1
      && eyebrow.getBoundingClientRect().right <= source.getBoundingClientRect().left
      && getComputedStyle(repeat, '::after').display === 'none';
  })()`), true);
  await captureScreenshot(cdp, "player-mobile.png");
  await lyricsBrowserCases(cdp, "mobile");
  await onlineLyricsBrowserCases(cdp,"mobile");
  for (const [label, glyph, active] of [["单曲循环", "repeat-one", true], ["关闭循环", "repeat", false], ["列表循环", "repeat", true]]) {
    const mode = await cdp.value(`(() => {
      const selector = '[data-player-control="repeat"]';
      document.querySelector(selector).click();
      const button = document.querySelector(selector);
      const text = document.querySelector('.mode-label');
      return [text.offsetWidth > 0 && text.textContent, button.querySelector('use').getAttribute('href'),
        button.classList.contains('active'), button.getAttribute('aria-label')];
    })()`);
    assert.deepEqual(mode, [`随机 关 · ${label}`, `#i-${glyph}`, active, `循环模式：${label}`]);
  }
  const mobileDeliveryDebug = await cdp.value(`(() => {
    const panel = document.querySelector('.delivery-panel');
    const action = panel.querySelector('.delivery-actions-a');
    return {
      panel: Boolean(panel),
      exportLink: Boolean(panel.querySelector('[data-export-track]')),
      exportText: panel.querySelector('[data-export-track]')?.textContent,
      directoryEditor: Boolean(panel.querySelector('.delivery-dir-editor')),
      actionWidth: action?.getBoundingClientRect().width,
      innerWidth,
    };
  })()`);
  assert.equal(
    mobileDeliveryDebug.exportLink
      && mobileDeliveryDebug.exportText.includes('导出音频文件')
      && mobileDeliveryDebug.directoryEditor
      && mobileDeliveryDebug.actionWidth <= mobileDeliveryDebug.innerWidth - 60,
    true,
    JSON.stringify(mobileDeliveryDebug),
  );
  await cdp.value(`document.querySelector('.delivery-panel').scrollIntoView({ block: 'start' })`);
  await cdp.value(`window.scrollBy(0, -22)`);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
  await captureScreenshot(cdp, "delivery-mobile.png");

  await cdp.value(`window.scrollTo(0, 0)`);
  await cdp.value(`document.querySelector('[data-stage-nav="player"]').click()`);
  await cdp.wait(`document.querySelector('[data-view="player"]') && document.querySelector('[data-delete-track="track-2"]')`, 5_000);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 150));
  const mobileLibraryAudit = await cdp.value(`(() => {
    const panel = document.querySelector('.player-panel.library');
    const box = panel.querySelector('.playlist-box');
    const heading = box.querySelector('.playlist-box-head h3');
    const add = box.querySelector('.playlist-add');
    const toggle = panel.querySelector('[data-toggle-queue]');
    const search = panel.querySelector('[data-queue-search]');
    const rows = [...panel.querySelectorAll('.queue-row')];
    const panelBox = panel.getBoundingClientRect();
    const boxBox = box.getBoundingClientRect();
    const headingBox = heading.getBoundingClientRect();
    const addBox = add.getBoundingClientRect();
    const boxStyle = getComputedStyle(box);
    const actions = [...panel.querySelectorAll('.queue-row .queue-manage')].map((button) => {
      const rect = button.getBoundingClientRect();
      return { width: rect.width, height: rect.height, disabled: button.disabled };
    });
    return {
      viewportSafe: document.documentElement.scrollWidth <= window.innerWidth + 1,
      panelPadding: parseFloat(getComputedStyle(panel).paddingLeft),
      controls: toggle.getBoundingClientRect().height >= 44
        && search.getBoundingClientRect().height >= 44
        && search.getBoundingClientRect().right <= panelBox.right + 1,
      boxPadding: ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft']
        .every((property) => parseFloat(boxStyle[property]) >= 12),
      headingInside: headingBox.left >= boxBox.left + 10
        && headingBox.right <= addBox.left
        && headingBox.top >= boxBox.top + 10
        && heading.scrollWidth <= heading.clientWidth + 1,
      headingFont: parseFloat(getComputedStyle(heading).fontSize),
      footerFont: parseFloat(getComputedStyle(panel.querySelector('.library-foot p')).fontSize),
      rowsContained: rows.length === 2 && rows.every((row) => {
        const rowBox = row.getBoundingClientRect();
        const itemBox = row.querySelector('.queue-item').getBoundingClientRect();
        const actionsBox = row.querySelector('.queue-actions').getBoundingClientRect();
        return rowBox.left >= panelBox.left
          && rowBox.right <= panelBox.right + 1
          && itemBox.right <= actionsBox.left + 1
          && actionsBox.right <= rowBox.right + 1;
      }),
      actions,
    };
  })()`);
  assert.equal(mobileLibraryAudit.viewportSafe, true, JSON.stringify(mobileLibraryAudit));
  assert.equal(mobileLibraryAudit.panelPadding >= 16, true, JSON.stringify(mobileLibraryAudit));
  assert.equal(mobileLibraryAudit.controls, true, JSON.stringify(mobileLibraryAudit));
  assert.equal(mobileLibraryAudit.boxPadding, true, JSON.stringify(mobileLibraryAudit));
  assert.equal(mobileLibraryAudit.headingInside, true, JSON.stringify(mobileLibraryAudit));
  assert.equal(mobileLibraryAudit.headingFont >= 14, true, JSON.stringify(mobileLibraryAudit));
  assert.equal(mobileLibraryAudit.footerFont >= 10, true, JSON.stringify(mobileLibraryAudit));
  assert.equal(mobileLibraryAudit.rowsContained, true, JSON.stringify(mobileLibraryAudit));
  assert.equal(
    mobileLibraryAudit.actions.length === 4
      && mobileLibraryAudit.actions.every((button) => button.width >= 44 && button.height >= 44),
    true,
    JSON.stringify(mobileLibraryAudit.actions),
  );

  await cdp.value(`document.querySelector('[data-play-track="track-2"]').click()`);
  await cdp.wait(`document.querySelector('[data-play-track="track-2"]')?.closest('.queue-row')?.classList.contains('current')`, 5_000);
  await cdp.value(`document.querySelector('[data-delete-track="track-2"]').click()`);
  await cdp.wait(`document.querySelector('#confirmDialog').open`, 3_000);
  const deleteTrackConfirm = await cdp.value(`document.querySelector('#confirmMessage').textContent`);
  assert.match(deleteTrackConfirm, /永久删除本机成品文件、作品记录和歌单归属/);
  assert.match(deleteTrackConfirm, /不会撤回已发送到 QQ 的消息/);
  await cdp.value(`document.querySelector('[data-confirm-value="accept"]').click()`);
  await cdp.wait(`!document.querySelector('#confirmDialog').open && !document.querySelector('[data-delete-track="track-2"]') && document.querySelector('[data-play-track="track-1"]')?.closest('.queue-row')?.classList.contains('current')`, 8_000);
  assert.equal(actions.filter((item) => item.action === "delete-track").at(-1).trackId, "track-2");
  assert.equal(state.tracks.length, 1);
  assert.deepEqual(state.playlists.find((playlist) => playlist.id === "playlist-new").trackIds, []);
  assert.match(await cdp.value(`document.querySelector('.now-title').textContent`), /晚风告白/);
  await cdp.value(`document.querySelector('.player-panel.library').scrollIntoView({ block: 'start' })`);
  await cdp.value(`window.scrollBy(0, -12)`);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
  await captureScreenshot(cdp, "player-library-after-delete-mobile.png");

  await cdp.value(`document.querySelector('[data-stage-nav="create"]').click()`);
  await cdp.wait(`document.querySelector('[data-view="create"]')`, 4_000);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 150));
  assert.equal(await cdp.value(`document.documentElement.scrollWidth <= window.innerWidth + 1`), true);
  assert.equal(await cdp.value(`[...document.querySelectorAll('.import-tab')].every(button => button.getBoundingClientRect().height >= 44)`), true);
  await cdp.value(`document.querySelector('[data-source-tab="site"]').click()`);
  await cdp.wait(`document.querySelector('[data-music-config]')`, 4000);
  assert.equal(await cdp.value(`document.querySelector('#musicSiteUrl').value`), "");
  assert.equal(await cdp.value(`!document.querySelector('#musicSiteQuery') || document.querySelector('#musicSiteQuery').disabled`), true);
  await cdp.value(`document.querySelector('[data-music-mode="website"]').click()`);
  await cdp.wait(`document.querySelector('#musicSiteProvider')`, 4000);
  assert.equal(await cdp.value(`document.querySelector('#musicSiteProvider').value`),"netease");
  assert.equal(await cdp.value(`document.querySelector('[data-music-config] [name="qqLyricsConsent"]').disabled`),true);
  assert.equal(await cdp.value(`document.querySelector('#musicSiteProvider').getBoundingClientRect().height >= 44`),true);
  assert.equal(await cdp.value(`document.documentElement.scrollWidth <= window.innerWidth + 1`),true);
  await captureScreenshot(cdp,"website-search-mobile.png");
  await cdp.value(`document.querySelector('[data-music-config] [name="qqLyricsConsent"]').scrollIntoView({block:"center"})`);
  await captureScreenshot(cdp,"website-search-mobile-consent.png");
  await cdp.value(`document.querySelector('[data-source-tab="file"]').click()`);
  await cdp.value(`document.querySelector('[data-source-tab="file"]').click()`);
  await cdp.wait(`document.querySelector('[data-pick-song]')`, 4_000);
  assert.equal(await cdp.value(`document.querySelector('[data-select-song="song-download"]').textContent.includes('网站原曲 · 已保存本机')`), true);
  await cdp.value(`document.querySelector('[data-select-song="song-folder"]').click()`);
  assert.equal(await cdp.value(`document.querySelector('.source-current').textContent.includes('时长待检测') &&
    !document.querySelector('.source-current').textContent.includes('local-folder')`), true);
  assert.equal(await cdp.value(`document.querySelector('[data-pitch-hint]').textContent.includes('女声唱男声歌曲时，可先尝试升 2 个半音（+2）')`), true);
  assert.equal(await cdp.value(`Boolean(document.querySelector('[data-pick-song-folder]'))`), false);
  await cdp.value(`document.querySelector('[data-source-tab="folder"]').click()`);
  await cdp.wait(`document.querySelector('[data-pick-song-folder]')`, 4_000);
  await cdp.value(`(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([new Uint8Array(512)], '原曲一.wav', { type: 'audio/wav' }));
    transfer.items.add(new File([new Uint8Array(1024)], '原曲二.wav', { type: 'audio/wav' }));
    transfer.items.add(new File(['[00:00.00]同选的原创歌词'], '原曲二.lrc', { type: 'text/plain' }));
    const input = document.querySelector('#localSongFolderInput');
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitFor(() => uploads.length === 3, 5_000, "two-file local song upload");
  assert.equal(uploads[1].purpose, "song");
  assert.equal(uploads[2].purpose, "song");
  assert.equal(uploads[1].batch, uploads[2].batch);
  await waitFor(() => actions.some((item) => item.action === "import-local-song"), 4_000, "import-local-song action");
  const importAction = actions.find((item) => item.action === "import-local-song");
  assert.deepEqual(importAction.uploadIds, ["upload-2", "upload-3"]);
  assert.equal(importAction.collectionId, uploads[1].batch);
  assert.deepEqual(importAction.lyricPairs,[{uploadId:"upload-3",name:"原曲二.lrc",lyrics:"[00:00.00]同选的原创歌词"}]);
  await cdp.wait(`document.querySelector('.source-lyrics-actions').textContent.includes('已绑定原曲歌词')`,4000);
  await captureScreenshot(cdp,"local-companion-mobile.png");
  assert.equal(await cdp.value(`document.documentElement.scrollWidth <= window.innerWidth + 1`), true);
  await captureScreenshot(cdp, "create-mobile.png");
  await cdp.value(`(() => {
    const panel=document.querySelector('[data-fx-group="tone"]');
    panel.open=true;
    panel.scrollIntoView({block:"center"});
  })()`);
  assert.equal(await cdp.value(`document.documentElement.scrollWidth <= innerWidth + 1`), true);
  await captureScreenshot(cdp, "effects-mobile.png");

  state.components.find((component) => component.id === "rvc").trainingReady = false;
  state.components.find((component) => component.id === "rvc").message = "RVC 推理入口已就绪，原声伴唱可用；训练脚本或预训练资源尚不完整，补全后才能训练音色。";
  await cdp.send("Page.navigate", { url: `${baseUrl}/plugins/whale-song/?stage=first` });
  await cdp.wait(`document.querySelector('[data-view="first"]')`, 6_000);
  await cdp.value(`document.querySelector('[data-training-mode="train"]').click()`);
  await cdp.wait(`document.querySelector('[data-start-training]')`, 4_000);
  assert.match(await cdp.value(`document.querySelector('[data-start-training]')?.parentElement?.textContent ?? ""`), /RVC 推理入口已就绪；请补齐 RVC 训练脚本与预训练资源/);
  assert.equal(await cdp.value(`document.querySelector('[data-start-training]').disabled`), true);
  await cdp.value(`(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([new Uint8Array(128)], '待训练样本.wav', { type: 'audio/wav' }));
    const input = document.querySelector('#trainingAudioInput');
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitFor(() => uploads.length === 4, 4_000, "training readiness upload");
  await cdp.wait(`document.querySelector('.upload-item')?.textContent.includes('待训练样本.wav')`, 4_000);
  assert.equal(await cdp.value(`document.querySelector('[data-start-training]').disabled`), true);

  const rvcComponent = state.components.find((component) => component.id === "rvc");
  rvcComponent.status = "missing";
  rvcComponent.trainingReady = false;
  rvcComponent.message = "本机 RVC 转换引擎尚未就绪。";
  state.externalEngine = readyExternalEngine();
  state.onboarding.installed = true;
  await cdp.send("Page.navigate", { url: `${baseUrl}/plugins/whale-song/?stage=first` });
  await cdp.wait(`document.querySelector('[data-view="first"]') && document.querySelector('[data-external-engine-panel]').dataset.externalEngineStatus === 'ready'`, 6_000);
  assert.equal(await cdp.value(`document.querySelector('[data-external-engine-panel]').dataset.effectiveBackend`), "external");
  assert.equal(await cdp.value(`document.querySelector('[data-external-engine-panel]').dataset.coverReady`), "true");
  assert.match(await cdp.value(`document.querySelector('[data-cover-backend-banner][data-surface="first"]').textContent`), /当前翻唱后端：外部翻唱引擎/);
  assert.match(await cdp.value(`document.querySelector('[data-cover-backend-banner][data-surface="first"]').textContent`), /HTTPS 外部引擎上传提示.*歌曲以及所选 RVC 模型\/索引会上传到该 HTTPS 外部引擎/);
  assert.equal(await cdp.value(`document.querySelector('.first-next [data-stage-nav="voices"]').disabled`), false);
  assert.match(await cdp.value(`document.querySelector('.first-next-copy').textContent`), /外部翻唱引擎已就绪/);
  await cdp.value(`document.querySelector('[data-training-mode="train"]').click()`);
  await cdp.wait(`document.querySelector('[data-start-training]')`, 4_000);
  assert.equal(await cdp.value(`document.querySelector('[data-start-training]').disabled`), true);
  const externalTrainingText = await cdp.value(`document.querySelector('.first-voice-card').textContent`);
  assert.match(externalTrainingText, /外部 URL 只声明了翻唱能力；声音训练继续使用本机 RVC/);
  assert.match(externalTrainingText, /本机 RVC 转换引擎尚未就绪/);
  await cdp.value(`document.querySelector('.mobile-nav [data-stage-nav="create"]').click()`);
  await cdp.wait(`document.querySelector('[data-view="create"]')`, 5_000);
  assert.match(await cdp.value(`document.querySelector('.create-health').textContent`), /外部翻唱引擎/);
  assert.equal(await cdp.value(`document.querySelector('[data-view="create"]').dataset.effectiveBackend`), "external");
  assert.equal(await cdp.value(`document.querySelector('[data-view="create"]').dataset.coverReady`), "true");
  assert.equal(await cdp.value(`document.querySelector('[data-view="create"]').dataset.externalMode`), "remote-https");
  assert.match(await cdp.value(`document.querySelector('[data-create-processing-mode]').textContent`), /HTTPS 外部引擎上传/);
  assert.match(await cdp.value(`document.querySelector('[data-cover-backend-banner][data-surface="create"]').textContent`), /歌曲以及所选 RVC 模型\/索引会上传到该 HTTPS 外部引擎/);
  assert.match(await cdp.value(`document.querySelector('.local-import-panel').textContent`), /歌曲以及所选 RVC 模型\/索引会上传到该 HTTPS 外部引擎/);
  assert.equal(await cdp.value(`document.querySelector('.start-sing').disabled`), false);

  rvcComponent.status = "ready";
  rvcComponent.trainingReady = false;
  rvcComponent.message = "RVC 推理入口已就绪，原声伴唱可用；训练脚本或预训练资源尚不完整，补全后才能训练音色。";
  state.externalEngine = readyExternalEngine({
    status: "checking",
    effectiveBackend: "external",
    readyForCover: false,
    detail: "主机正在检测外部引擎；结果返回后页面会自动刷新。",
    checkedAt: "",
    capabilities: { cover: false, training: false, harmony: false },
  });
  await cdp.send("Page.navigate", { url: `${baseUrl}/plugins/whale-song/?stage=first` });
  await cdp.wait(`document.querySelector('[data-external-engine-panel]').dataset.externalEngineStatus === 'checking'`, 6_000);
  assert.equal(await cdp.value(`document.querySelector('[data-external-engine-panel]').dataset.coverReady`), "false");
  assert.equal(await cdp.value(`document.querySelector('.first-next [data-stage-nav="voices"]').disabled`), true);
  const readsAfterCheckingLoad = stateRequests;
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 400));
  state.externalEngine = readyExternalEngine({ detail: "轮询返回：外部翻唱能力已就绪。" });
  await cdp.wait(`document.querySelector('[data-external-engine-panel]').dataset.externalEngineStatus === 'ready' && document.querySelector('[data-external-engine-detail]').textContent.includes('轮询返回')`, 7_000);
  assert.equal(stateRequests > readsAfterCheckingLoad, true);
  assert.equal(await cdp.value(`document.querySelector('.first-next [data-stage-nav="voices"]').disabled`), false);

  state.externalEngine = readyExternalEngine({ busy: true, detail: "外部翻唱任务正在执行。" });
  await cdp.send("Page.navigate", { url: `${baseUrl}/plugins/whale-song/?stage=first` });
  await cdp.wait(`document.querySelector('[data-view="first"]') && document.querySelector('[data-external-engine-busy]')`, 6_000);
  assert.equal(await cdp.value(`document.querySelector('[data-external-engine-panel] > summary .external-engine-status').textContent`), "外部任务中");
  assert.equal(await cdp.value(`[...document.querySelectorAll('.external-engine-form input, .external-engine-actions button')].every(control => control.disabled)`), true);
  assert.match(await cdp.value(`document.querySelector('[data-external-engine-busy]').textContent`), /请等待完成或在任务中心取消/);
  state.externalEngine.busy = false;

  state.externalEngine = unavailableExternalEngine({
    busy: true, displayUrl: "http://engine.example.test:9880", mode: "local-docker",
    reasonCode: "address_blocked", detail: "外部引擎地址没有通过本机网络安全检查。",
  });
  await cdp.send("Page.navigate", { url: `${baseUrl}/plugins/whale-song/?stage=first` });
  await cdp.wait(`document.querySelector('[data-external-engine-detail]')?.textContent.includes('安全检查')`, 6_000);
  assert.equal(await cdp.value(`Boolean(document.querySelector('[data-upgrade-https]'))`), true);
  assert.equal(await cdp.value(`document.querySelector('[data-external-engine-save]').disabled`), true);
  assert.equal(await cdp.value(`document.querySelector('[data-external-engine-clear]').disabled`), true);
  await cdp.value(`(() => {
    const form = document.querySelector('[data-upgrade-https]');
    form.elements.port.value = '8443';
    form.elements.token.value = 'new-https-secret';
    form.requestSubmit();
  })()`);
  await cdp.wait(`document.querySelector('#externalEngineProtocol')?.value === 'https' && !document.querySelector('[data-upgrade-https]')`, 5_000);
  const upgrade = actions.find(item => item.action === "upgrade-external-engine-https");
  assert.equal(upgrade.sourceUrl, "http://engine.example.test:9880");
  assert.equal(upgrade.url, "https://engine.example.test:8443");
  assert.equal(upgrade.token, "new-https-secret");
  assert.equal(upgrade.csrf, "test-csrf-token");
  assert.equal(await cdp.value(`document.documentElement.outerHTML.includes("new-https-secret")`), false);

  const remoteBuiltinVoice = state.voices.find((item) => item.id === "builtin-dfy-yu01");
  remoteBuiltinVoice.status = "ready";
  delete remoteBuiltinVoice.externalMountId;
  state.config.defaultVoiceId = "voice-1";
  state.remote = true;
  state.externalEngine = readyExternalEngine({
    displayUrl: "https://secret-engine.example.test/",
  });
  state.paths = { tools: "", downloads: "", exports: "", voices: "" };
  state.config.paths = { tools: "", downloads: "", exports: "", voices: "" };
  await cdp.send("Page.navigate", { url: `${baseUrl}/plugins/whale-song/?stage=first` });
  await cdp.wait(`document.querySelector('[data-view="first"]') && document.querySelector('[data-runtime-remote-disabled]')`, 6_000);
  assert.equal(await cdp.value(`document.querySelectorAll('[data-runtime-remote-disabled]').length`), 2);
  assert.equal(await cdp.value(`document.querySelectorAll('[data-prepare-runtime]').length`), 0);
  assert.equal(await cdp.value(`document.querySelectorAll('[data-existing-runtime-paths]').length`), 0);
  assert.equal(await cdp.value(`document.querySelectorAll('[data-directory-form]').length`), 0);
  assert.equal(await cdp.value(`[...document.querySelectorAll('[data-runtime-remote-disabled]')].every(button => button.disabled && button.textContent.includes('仅主机可安装'))`), true);
  assert.equal(await cdp.value(`document.querySelector('.default-voice-panel').dataset.builtinVoiceState`), "ready");
  assert.equal(await cdp.value(`Boolean(document.querySelector('[data-first-use-builtin]'))`), true);
  assert.equal(await cdp.value(`(() => {
    const button = document.querySelector('[data-detect-external-voice]');
    return Boolean(button) && !button.disabled && button.textContent.includes('检测声线') && !document.querySelector('[data-install-builtin-voice]');
  })()`), true);
  await cdp.value(`document.querySelector('[data-stage-nav="voices"]').click()`);
  await cdp.wait(`document.querySelector('[data-view="voices"]')`, 5_000);
  assert.equal(await cdp.value(`Boolean(document.querySelector('[data-use-voice="builtin-dfy-yu01"]') && document.querySelector('[data-detect-external-voice]'))`), true);
  await cdp.value(`document.querySelector('[data-stage-nav="first"]').click()`);
  await cdp.wait(`document.querySelector('.default-voice-panel [data-detect-external-voice]')`, 5_000);
  const beforeDetectVoice = actions.filter((item) => item.action === "detect-external-voice").length;
  await cdp.value(`document.querySelector('[data-detect-external-voice]').click()`);
  await waitFor(() => actions.filter((item) => item.action === "detect-external-voice").length > beforeDetectVoice, 5_000, "detect-external-voice action");
  await cdp.wait(`document.querySelector('[data-builtin-install-outcome="success"]')`, 5_000);
  assert.equal(await cdp.value(`document.querySelector('[data-first-use-builtin]')?.textContent.includes('直接使用')`), true);
  assert.equal(await cdp.value(`Boolean(document.querySelector('[data-detect-external-voice]'))`), false);
  assert.equal(remoteBuiltinVoice.status, "ready");
  assert.equal(remoteBuiltinVoice.externalMountId, "dfy");
  const detectionMessage = await cdp.value(`document.querySelector('[data-builtin-install-outcome="success"]').textContent`);
  assert.match(detectionMessage, /外部引擎检测到大肥鱼声线/);
  assert.doesNotMatch(detectionMessage, /设为默认/);
  assert.match(detectionMessage, /保留.*默认/);
  assert.equal(state.config.defaultVoiceId, "voice-1");
  assert.equal(await cdp.value(`document.querySelectorAll('[data-external-engine-panel]').length`), 1);
  assert.equal(await cdp.value(`document.querySelectorAll('[data-external-engine-remote-note]').length`), 1);
  assert.equal(await cdp.value(`document.querySelectorAll('[data-upgrade-https], [data-external-engine-form], #externalEngineHost, #externalEnginePort, #externalEngineToken, [data-external-engine-test], [data-external-engine-clear]').length`), 0);
  const remoteExternalText = await cdp.value(`document.querySelector('[data-external-engine-panel]').textContent`);
  assert.match(remoteExternalText, /当前翻唱后端：外部翻唱引擎/);
  assert.equal(await cdp.value(`document.querySelector('[data-external-engine-panel]').outerHTML.includes('secret-engine.example.test')`), false);
  assert.equal(await cdp.value(`Object.entries(localStorage).map(([key, value]) => key + ':' + value).join('|').includes('secret-engine.example.test')`), false);
  assert.equal(await cdp.value(`document.documentElement.scrollWidth <= window.innerWidth + 1`), true);

  // Without a previous selection the server promotes the mounted voice to default.
  remoteBuiltinVoice.status = "missing";
  delete remoteBuiltinVoice.externalMountId;
  state.config.defaultVoiceId = "source-passthrough";
  await cdp.send("Page.navigate", { url: `${baseUrl}/plugins/whale-song/?stage=first` });
  await cdp.wait(`document.querySelector('.default-voice-panel')?.dataset.builtinVoiceState === 'missing'`, 5_000);
  await cdp.value(`document.querySelector('[data-detect-external-voice]').click()`);
  await cdp.wait(`document.querySelector('[data-builtin-install-outcome="success"]')`, 5_000);
  assert.match(await cdp.value(`document.querySelector('[data-builtin-install-outcome="success"]').textContent`), /设为默认/);
  assert.equal(state.config.defaultVoiceId, remoteBuiltinVoice.id);
  state.remote = false;
  state.paths = {
    tools: "D:\\WhaleSong\\tools",
    downloads: "D:\\WhaleSong\\songs",
    exports: "D:\\WhaleSong\\exports",
    voices: "D:\\WhaleSong\\voices",
  };
  state.config.paths = { ...state.paths };
  state.jobs = [
    {
      id: "job-ui-recover",
      status: "failed",
      progress: 42,
      outputKind: "full",
      createdAt: "2026-12-18T10:02:00.000Z",
      stage: { name: "external-resume", label: "无法连接外部引擎", progress: 42 },
      error: { code: "external_network", message: "无法连接外部引擎。", retryable: false },
      cancelRequested: false,
      execution: {
        backend: "external",
        configId: "config-ui-remote",
        externalJobId: "remote-ui-job-1",
        submitState: "submitted",
        resumeState: "poll",
      },
    },
    {
      id: "job-ui-cancel-wait",
      status: "queued",
      progress: 40,
      outputKind: "clip",
      createdAt: "2026-12-18T10:01:00.000Z",
      stage: { name: "external-cancel", label: "正在请求外部引擎取消任务", progress: 40 },
      cancelRequested: true,
      execution: {
        backend: "external",
        configId: "config-ui-remote",
        externalJobId: "remote-ui-job-2",
        submitState: "submitted",
        resumeState: "poll",
      },
    },
    {
      id: "job-ui-cancel-retry",
      status: "failed",
      progress: 38,
      outputKind: "voice",
      createdAt: "2026-12-18T10:00:00.000Z",
      stage: { name: "external-resume", label: "远端取消尚未确认", progress: 38 },
      error: { code: "external_cancel_unconfirmed", message: "无法连接外部引擎。", retryable: false },
      cancelRequested: true,
      execution: {
        backend: "external",
        configId: "config-ui-remote",
        externalJobId: "remote-ui-job-3",
        submitState: "submitted",
        resumeState: "publish",
      },
    },
  ];
  await cdp.send("Page.navigate", { url: `${baseUrl}/plugins/whale-song/?stage=first` });
  await cdp.wait(`document.querySelector('[data-view="first"]') && document.querySelector('[data-open-jobs]')`, 6_000);
  await cdp.value(`document.querySelector('[data-open-jobs]').click()`);
  await cdp.wait(`document.querySelector('#jobsDialog').open && document.querySelector('[data-resume-job="job-ui-recover"]')`, 4_000);
  assert.match(await cdp.value(`document.querySelector('#jobsDialog').textContent`), /待恢复/);
  assert.match(await cdp.value(`document.querySelector('#jobsDialog').textContent`), /取消待确认/);
  assert.match(await cdp.value(`document.querySelector('#jobsDialog').textContent`), /外部引擎已经接收过这项任务/);
  assert.equal(await cdp.value(`document.querySelector('[data-cancel-job="job-ui-recover"]').dataset.cancelUncertain`), "external-known");
  assert.equal(await cdp.value(`document.querySelector('[data-cancel-job="job-ui-cancel-retry"]').dataset.cancelUncertain`), "external-known");

  const resumeActionCount = actions.filter((item) => item.action === "resume-job").length;
  await cdp.value(`document.querySelector('[data-resume-job="job-ui-recover"]').click()`);
  await cdp.wait(`document.querySelector('#confirmDialog').open`, 3_000);
  assert.match(await cdp.value(`document.querySelector('#confirmMessage').textContent`), /沿用已经保存的远端任务编号/);
  await cdp.value(`document.querySelector('#confirmAccept').click()`);
  await waitFor(() => actions.filter((item) => item.action === "resume-job").length > resumeActionCount, 4_000, "resume-job action");
  assert.equal(actions.filter((item) => item.action === "resume-job").at(-1).jobId, "job-ui-recover");
  await cdp.wait(`document.querySelector('[data-cancel-job="job-ui-recover"]')`, 3_000);

  const cancelActionCount = actions.filter((item) => item.action === "cancel-job").length;
  await cdp.value(`document.querySelector('[data-cancel-job="job-ui-recover"]').click()`);
  await cdp.wait(`document.querySelector('#confirmDialog').open`, 3_000);
  assert.match(await cdp.value(`document.querySelector('#confirmMessage').textContent`), /沿用已保存的远端任务编号请求取消/);
  await cdp.value(`document.querySelector('#confirmAccept').click()`);
  await waitFor(() => actions.filter((item) => item.action === "cancel-job").length > cancelActionCount, 4_000, "known remote cancel-job action");
  assert.equal(actions.filter((item) => item.action === "cancel-job").at(-1).jobId, "job-ui-recover");

  await cdp.value(`document.querySelector('[data-stage-nav="voices"]').click()`);
  await cdp.wait(`document.querySelector('[data-view="voices"]')`, 5_000);
  const uploadsBeforeVoiceImport = uploads.length;
  const voiceImportsBefore = actions.filter((item) => item.action === "import-voice").length;
  await cdp.value(`document.querySelector('[data-open-voice-import]').click()`);
  await cdp.wait(`document.querySelector('#voiceImportDialog').open`, 3_000);
  await cdp.value(`(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([new Uint8Array(16)], '错误扩展名.txt', { type: 'text/plain' }));
    const input = document.querySelector('#voiceImportModel');
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await cdp.wait(`document.querySelector('[data-voice-import-error]')?.textContent.includes('请选择扩展名为 .pth')`, 3_000);
  await cdp.value(`(() => {
    const modelTransfer = new DataTransfer();
    modelTransfer.items.add(new File([new Uint8Array(2048)], '已有音色.pth', { type: 'application/octet-stream' }));
    const modelInput = document.querySelector('#voiceImportModel');
    modelInput.files = modelTransfer.files;
    modelInput.dispatchEvent(new Event('change', { bubbles: true }));
    const indexTransfer = new DataTransfer();
    indexTransfer.items.add(new File([new Uint8Array(1024)], '已有音色.index', { type: 'application/octet-stream' }));
    const indexInput = document.querySelector('#voiceImportIndex');
    indexInput.files = indexTransfer.files;
    indexInput.dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('#voiceImportName').value = '测试导入音色';
  })()`);
  assert.match(
    await cdp.value(`document.querySelector('[data-voice-import-file-meta="model"]').textContent`),
    /2\.0 KB.*提交后才会传到主机临时目录/,
  );
  assert.equal(await cdp.value(`document.querySelector('[data-voice-import-file="model"]').classList.contains('has-file')`), true);
  assert.equal(await cdp.value(`document.querySelector('[data-voice-import-file="index"]').classList.contains('has-file')`), true);
  assert.equal(await cdp.value(`document.querySelector('[data-voice-import-error]').hidden`), true);
  await captureScreenshot(cdp, "voice-import-selected-mobile.png");
  await cdp.value(`document.querySelector('#voiceImportForm').requestSubmit()`);
  await waitFor(() => uploads.length === uploadsBeforeVoiceImport + 2, 6_000, "voice model and index uploads");
  const importedModelUpload = uploads.at(-2);
  const importedIndexUpload = uploads.at(-1);
  assert.equal(importedModelUpload.purpose, "voice-model");
  assert.equal(importedModelUpload.name, "已有音色.pth");
  assert.equal(importedModelUpload.bytes, 2048);
  assert.equal(importedIndexUpload.purpose, "voice-index");
  assert.equal(importedIndexUpload.name, "已有音色.index");
  assert.equal(importedIndexUpload.bytes, 1024);
  assert.equal(importedModelUpload.batch, importedIndexUpload.batch);
  assert.equal(importedModelUpload.csrf, "test-csrf-token");
  await waitFor(() => actions.filter((item) => item.action === "import-voice").length > voiceImportsBefore, 6_000, "import-voice action");
  const importVoiceAction = actions.filter((item) => item.action === "import-voice").at(-1);
  assert.equal(importVoiceAction.name, "测试导入音色");
  assert.equal(importVoiceAction.modelUploadId, importedModelUpload.id);
  assert.equal(importVoiceAction.indexUploadId, importedIndexUpload.id);
  assert.equal(importVoiceAction.csrf, "test-csrf-token");
  await cdp.wait(`!document.querySelector('#voiceImportDialog').open && document.querySelector('[data-voice-origin="imported"]')`, 6_000);
  assert.equal(await cdp.value(`document.querySelector('[data-voice-origin="imported"]')?.textContent.includes('测试导入音色')`), true);
  assert.equal(await cdp.value(`Boolean(document.querySelector('[data-voice-origin="imported"] [data-rename-voice]'))`), true);
  assert.equal(await cdp.value(`Boolean(document.querySelector('[data-voice-origin="imported"] [data-delete-voice]'))`), true);
  assert.equal(await cdp.value(`(() => {
    const card = document.querySelector('[data-voice-origin="imported"]');
    const style = getComputedStyle(card);
    const firstRgb = style.backgroundImage.match(/rgba?\\(([^)]+)\\)/)?.[1]
      ?.split(',')
      .slice(0, 3)
      .map(Number) ?? [];
    const descriptionRgb = getComputedStyle(card.querySelector('.voice-desc')).color
      .match(/[\\d.]+/g)?.slice(0, 3).map(Number) ?? [];
    return firstRgb.length === 3
      && firstRgb.reduce((sum, value) => sum + value, 0) / 3 < 90
      && descriptionRgb.reduce((sum, value) => sum + value, 0) / 3 > 130;
  })()`), true);
  assert.equal(await cdp.value(`document.documentElement.scrollWidth <= window.innerWidth + 1`), true);

  assert.equal(cdp.errors.length, 0, `browser errors before injected upload failure: ${cdp.errors.join("; ")}`);
  failNextVoiceModelUpload = true;
  const uploadsBeforeVoiceRetry = uploads.length;
  const voiceImportsBeforeRetry = actions.filter((item) => item.action === "import-voice").length;
  await cdp.value(`document.querySelector('[data-open-voice-import]').click()`);
  await cdp.wait(`document.querySelector('#voiceImportDialog').open`, 3_000);
  await cdp.value(`(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([new Uint8Array(1536)], '可选索引留空.pth', { type: 'application/octet-stream' }));
    const input = document.querySelector('#voiceImportModel');
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('#voiceImportName').value = '重试音色';
    document.querySelector('#voiceImportForm').requestSubmit();
  })()`);
  await cdp.wait(`document.querySelector('[data-voice-import-error]')?.textContent.includes('模拟上传中断')`, 4_000);
  assert.equal(uploads.length, uploadsBeforeVoiceRetry);
  assert.equal(await cdp.value(`document.querySelector('[data-voice-import-progress]').hidden`), true);
  assert.equal(await cdp.value(`document.querySelector('[data-voice-import-file="model"]').classList.contains('has-file')`), true);
  assert.equal(await cdp.value(`document.querySelector('#voiceImportModel').disabled`), false);
  assert.equal(await cdp.value(`document.querySelector('#voiceImportSubmit').disabled`), false);
  assert.match(await cdp.value(`document.querySelector('[data-voice-import-file-meta="model"]').textContent`), /1\.5 KB.*提交后才会传到主机临时目录/);
  await cdp.value(`document.querySelector('#voiceImportForm').requestSubmit()`);
  await waitFor(() => uploads.length === uploadsBeforeVoiceRetry + 1, 5_000, "voice retry upload without optional index");
  const retryUpload = uploads.at(-1);
  assert.equal(retryUpload.purpose, "voice-model");
  assert.equal(retryUpload.name, "可选索引留空.pth");
  await waitFor(() => actions.filter((item) => item.action === "import-voice").length > voiceImportsBeforeRetry, 5_000, "voice retry import action");
  const retryImportAction = actions.filter((item) => item.action === "import-voice").at(-1);
  assert.equal(retryImportAction.name, "重试音色");
  assert.equal("indexUploadId" in retryImportAction, false);
  await cdp.wait(`!document.querySelector('#voiceImportDialog').open && [...document.querySelectorAll('[data-voice-origin="imported"]')].some(card => card.textContent.includes('重试音色'))`, 6_000);
  assert.equal(await cdp.value(`document.documentElement.scrollWidth <= window.innerWidth + 1`), true);

  assert.equal(cdp.errors.length, 1, `browser errors other than injected 503: ${cdp.errors.join("; ")}`);
  assert.match(cdp.errors[0], /status of 503/);
  assert.deepEqual(missing, []);
  await Promise.race([cdp.send("Browser.close").catch(() => {}),new Promise(resolve=>setTimeout(resolve,500))]);
  console.log(`PASS: desktop/mobile browser smoke (${browserPath})`);
} finally {
  for (const timer of runtimePrepareTimers) clearTimeout(timer);
  runtimePrepareTimers.clear();
  for (const timer of builtinInstallTimers) clearTimeout(timer);
  builtinInstallTimers.clear();
  server.close();
  if (!browser.killed) browser.kill();
  const resolvedProfile = resolve(profile);
  const resolvedTmp = resolve(tmpdir());
  const profileDistance = relative(resolvedTmp, resolvedProfile);
  if (
    profileDistance
    && profileDistance !== ".."
    && !profileDistance.startsWith(`..${sep}`)
    && !isAbsolute(profileDistance)
  ) {
    await rm(resolvedProfile, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 }).catch(() => {});
  }
}

async function handleApi(request, response, url) {
  if (url.pathname === "/plugins/whale-song/api/state" && request.method === "GET") {
    stateRequests += 1;
    return json(response, 200, { ok: true, state: { ...state, csrfToken: "test-csrf-token" } });
  }
  if (url.pathname === "/plugins/whale-song/api/online-lyrics") {
    onlineLyricsCalls.push(url.pathname);
    return json(response,404,{ok:false});
  }
  if (url.pathname === "/plugins/whale-song/api/lyrics" && request.method === "GET") {
    const rows = [{ms:0,text:"港湾夜色"},{ms:460,text:"灯塔照亮水面"},{ms:1040,text:"小船归来"}];
    return json(response,200,{ok:true,lyrics:url.searchParams.get("id")==="track-1" ? {timed:true,rows} : null});
  }
  if (url.pathname === "/plugins/whale-song/api/audio" && request.method === "GET") {
    const range = request.headers.range;
    let start = 0;
    let end = wav.length - 1;
    let status = 200;
    if (range?.startsWith("bytes=")) {
      const [rawStart, rawEnd] = range.slice(6).split("-");
      start = Number(rawStart || 0);
      end = rawEnd ? Math.min(Number(rawEnd), wav.length - 1) : end;
      status = 206;
    }
    response.writeHead(status, {
      "Content-Type": "audio/wav",
      "Content-Length": end - start + 1,
      "Accept-Ranges": "bytes",
      ...(status === 206 ? { "Content-Range": `bytes ${start}-${end}/${wav.length}` } : {}),
    });
    response.end(wav.subarray(start, end + 1));
    return;
  }
  if (url.pathname === "/plugins/whale-song/api/upload" && request.method === "POST") {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    if (url.searchParams.get("purpose") === "voice-model" && failNextVoiceModelUpload) {
      failNextVoiceModelUpload = false;
      return json(response, 503, { ok: false, error: "模拟上传中断，请保留所选文件后重试。" });
    }
    const id = `upload-${uploads.length + 1}`;
    const upload = {
      id,
      purpose: url.searchParams.get("purpose"),
      batch: url.searchParams.get("batch"),
      name: url.searchParams.get("name"),
      relative: url.searchParams.get("relative"),
      csrf: request.headers["x-whale-song-csrf"],
      bytes: body.length,
    };
    uploads.push(upload);
    if (upload.csrf !== "test-csrf-token") return json(response, 403, { ok: false, error: "bad csrf" });
    return json(response, 200, { ok: true, result: { uploadId: id, size: body.length, name: upload.name } });
  }
  if (url.pathname === "/plugins/whale-song/api/action" && request.method === "POST") {
    const body = await readBody(request);
    const input = JSON.parse(body || "{}");
    actions.push({ ...input, csrf: request.headers["x-whale-song-csrf"] });
    if (request.headers["x-whale-song-csrf"] !== "test-csrf-token") return json(response, 403, { ok: false, error: "bad csrf" });
    if (input.action === "detect-external-voice") {
      const voice = state.voices.find((item) => item.id === "builtin-dfy-yu01");
      voice.status = "ready";
      voice.externalMountId = "dfy";
      if (state.config.defaultVoiceId === "source-passthrough") state.config.defaultVoiceId = voice.id;
      return json(response, 200, { ok: true, result: { ...voice } });
    }
    if (input.action === "upgrade-external-engine-https") {
      state.externalEngine = readyExternalEngine({ busy: true, displayUrl: input.url });
      return json(response, 200, { ok: true, result: { upgraded: true } });
    }
    if (input.action === "save-external-engine") {
      let endpoint;
      try {
        endpoint = validateMockExternalEngineUrl(input.url);
      } catch {
        return json(response, 400, { ok: false, error: "外部引擎地址无效，请检查协议、主机和端口。" });
      }
      const url = endpoint.url;
      if (input.clearToken) externalEngineSavedToken = "";
      else if (input.token) externalEngineSavedToken = String(input.token);
      else if (url !== externalEngineSavedUrl) externalEngineSavedToken = "";
      externalEngineSavedUrl = url;
      if (failNextExternalAuth) {
        failNextExternalAuth = false;
        state.externalEngine = {
          configured: true,
          effectiveBackend: "external",
          readyForCover: false,
          readyForTraining: false,
          trainingBackend: "external",
          status: "error",
          mode: endpoint.mode,
          version: "",
          detail: "外部引擎拒绝了身份验证，请检查访问令牌。",
          reasonCode: "unauthorized",
          checkedAt: "2026-12-18T08:30:00.000Z",
          busy: false,
          capabilities: { cover: false, training: false, harmony: false },
        };
        return json(response, 200, {
          ok: true,
          result: { saved: true, externalEngine: { ...state.externalEngine } },
        });
      }
      state.externalEngine = {
        configured: true,
        effectiveBackend: "external",
        readyForCover: true,
        status: "ready",
        mode: endpoint.mode,
        displayUrl: url,
        version: "2.4.1",
        detail: "外部引擎检测通过：翻唱能力可用，训练仍在本机执行。",
        reasonCode: "",
        checkedAt: "2026-12-18T08:30:00.000Z",
        busy: false,
        capabilities: { cover: true, training: false, harmony: true, harmonyRouting:"lead-only-v1" },
      };
      state.onboarding.installed = true;
      return json(response, 200, {
        ok: true,
        result: {
          status: "ready",
          externalEngine: { ...state.externalEngine, capabilities: { ...state.externalEngine.capabilities } },
        },
      });
    }
    if (input.action === "test-external-engine") {
      state.externalEngine.checkedAt = "2026-12-18T08:35:00.000Z";
      state.externalEngine.detail = "重新检测通过：外部翻唱接口可用，训练仍由本机 RVC 执行。";
      state.externalEngine.status = "ready";
      state.externalEngine.effectiveBackend = "external";
      state.externalEngine.readyForCover = true;
      state.externalEngine.capabilities = { cover: true, training: false, harmony: true };
      return json(response, 200, { ok: true, result: { status: "ready", externalEngine: { ...state.externalEngine } } });
    }
    if (input.action === "clear-external-engine") {
      state.externalEngine = unconfiguredExternalEngine();
      delete state.onboarding.installed;
      externalEngineSavedToken = "";
      externalEngineSavedUrl = "";
      return json(response, 200, { ok: true, result: { status: "unconfigured", externalEngine: { ...state.externalEngine } } });
    }
    if (input.action === "create-playlist") {
      state.playlists.push({ id: "playlist-new", name: input.name, trackIds: [...input.trackIds] });
      return json(response, 200, { ok: true, result: { id: "playlist-new" } });
    }
    if (input.action === "delete-track") {
      const trackIndex = state.tracks.findIndex((item) => item.id === input.trackId);
      if (trackIndex < 0) return json(response, 404, { ok: false, error: "成品不存在或已经删除。" });
      state.tracks.splice(trackIndex, 1);
      for (const playlist of state.playlists) {
        playlist.trackIds = playlist.trackIds.filter((trackId) => trackId !== input.trackId);
      }
      return json(response, 200, { ok: true, result: { trackId: input.trackId } });
    }
    if (input.action === "player-qq-targets") {
      if (input.trackId !== "track-1") {
        return json(response, 400, { ok: false, error: "unexpected recipient lookup" });
      }
      return json(response, 200, {
        ok: true, result: [{ jobId: "job-delivery", label: "原点歌私聊 · QQ 尾号 456" }],
      });
    }
    if (input.action === "send-track" || input.action === "send-player-track") {
      const track = state.tracks.find((item) => item.id === input.trackId);
      const manual = input.action === "send-player-track";
      const format = manual ? "file" : input.format;
      if (!track || !["voice", "file"].includes(format)) {
        return json(response, 400, { ok: false, error: "invalid send-track request" });
      }
      if (manual && (input.trackId !== "track-1" || input.confirmed !== true || input.recipientJobId !== "job-delivery")) {
        return json(response, 400, { ok: false, error: "unconfirmed player delivery" });
      }
      const delivery = {
        state: "sent",
        actionId: `whale-song:job-delivery:${format}`,
        fileSha256: "a".repeat(64),
        format,
        ...(format === "file" ? { attempt: 0, fileSizeBytes: 2048 } : {}),
        messageId: `${format}-message`,
        updatedAt: "2026-12-18T12:00:00.000Z",
      };
      track.deliveries = { ...(track.deliveries ?? {}), [format]: delivery };
      track.delivery = delivery;
      let job = state.jobs.find((item) => item.id === "job-delivery");
      if (!job) {
        job = {
          id: "job-delivery",
          type: "delivery",
          trackId: track.id,
          status: "delivered",
          stage: "已确认送达",
          progress: 100,
          request: { outputKind: "voice", voiceId: "builtin-dfy-yu01", deliverToQQ: true, qqTarget: { channel: "qq" } },
          delivery,
          deliveries: {},
        };
        state.jobs.push(job);
      }
      job.status = "delivered";
      job.stage = format === "file" ? "QQ 音频文件已确认送达" : "QQ 语音条已确认送达";
      job.delivery = delivery;
      job.deliveries = { ...(job.deliveries ?? {}), [format]: delivery };
      return json(response, 200, { ok: true, result: job });
    }
    if (input.action === "import-voice") {
      const modelUpload = uploads.find((item) => item.id === input.modelUploadId);
      const indexUpload = input.indexUploadId ? uploads.find((item) => item.id === input.indexUploadId) : null;
      if (
        !modelUpload?.name?.endsWith(".pth")
        || modelUpload.purpose !== "voice-model"
        || (input.indexUploadId && (!indexUpload?.name?.endsWith(".index") || indexUpload.purpose !== "voice-index"))
        || (indexUpload && modelUpload.batch !== indexUpload.batch)
      ) {
        return json(response, 400, { ok: false, error: "测试导入文件或上传用途无效。" });
      }
      const voice = {
        id: `voice-imported-${state.voices.filter((item) => item.origin === "imported").length + 1}`,
        name: input.name,
        kind: "custom-rvc",
        origin: "imported",
        status: "ready",
        stepCount: 0,
        modelVersion: "RVC v2",
        sampleRateHz: 40000,
        sizeBytes: (modelUpload.bytes ?? 0) + (indexUpload?.bytes ?? 0),
        createdAt: "2026-12-18T12:00:00.000Z",
        deletable: true,
      };
      state.voices = state.voices.filter((item) => item.id !== voice.id);
      state.voices.push(voice);
      return json(response, 200, { ok: true, result: voice });
    }
    if (input.action === "save-music-site") {
      const field=input.slot==="backup"?"musicSiteBackup":"musicSite";
      let apiProfile;
      if(input.mode==="json-api" && input.url) {
        try { apiProfile=JSON.parse(input.apiProfile); } catch { return json(response,400,{ok:false,error:"invalid JSON"}); }
        if(!input.apiAuthorityConfirmed || !apiProfile.documentationUrl) return json(response,400,{ok:false,error:"API authority required"});
      }
      state.config[field] = {
        url:input.url ? new URL(input.url.includes("://")?input.url:"https://"+input.url).href : "",
        mode:input.url ? input.mode : undefined,
        enabled:Boolean(input.url),
        automatic:Boolean(input.url),
        credentialReady:input.mode==="website" || Boolean(input.apiKey)||apiProfile?.auth==="none",
        ...(apiProfile ? {apiProfile,apiAuthorityConfirmed:true}:{}),
        ...(input.mode==="website" && input.url ? {
          provider:input.provider??"netease",
          ...(input.qqLyricsConsent===true?{qqAutoLyrics:true}:{}),
        }:{}),
        qqFallback:input.qqFallback===true,
        studioAutoLyrics:["library","json-api","website"].includes(input.mode) && input.studioLyricsConsent===true && Boolean(input.url),
      };
      if (!input.url && field==="musicSite") state.config.musicSiteBackup={url:"",enabled:false,qqFallback:false};
      return json(response,200,{ok:true,result:{enabled:state.config[field].enabled}});
    }
    if (input.action === "search-music-site") {
      const slot=input.slot==="backup"?"backup":"primary";
      const site=state.config[slot==="backup"?"musicSiteBackup":"musicSite"];
      if(!["library","json-api"].includes(site?.mode) && !(site?.mode==="website" && site.automatic===true)) {
        return json(response,400,{ok:false,error:"旧版普通网站仅支持手动打开"});
      }
      const provenance={sourceSlot:slot,sourceMode:site.mode,sourceLabel:new URL(site.url).hostname,autoLyrics:site.studioAutoLyrics===true};
      if(input.query==="fixture-empty") return json(response,200,{ok:true,result:{sourceSlot:slot,results:[]}});
      if(input.query==="fixture-refused") return json(response,403,{ok:false,error:"HTTP 403"});
      if(site.mode==="json-api") return json(response,200,{ok:true,result:{sourceSlot:slot,results:[{id:"generic-track",title:"合成 API 测试",artist:"合成歌手",durationSec:4,mayHaveCompanion:true,...provenance}]}});
      if(site.mode==="website") return json(response,200,{ok:true,result:{sourceSlot:slot,results:[
        {id:"test-website-track",title:"合成网站歌曲",artist:"网站歌手",durationSec:4,mayHaveCompanion:true,...provenance},
        {id:"test-website-audio-only",title:"网站无词样本",artist:"网站歌手",durationSec:3,mayHaveCompanion:false,...provenance},
      ]}});
      return json(response,200,{ok:true,result:{sourceSlot:slot,results:[{id:"test-track",title:"合成测试",artist:"合成",durationSec:4,mayHaveCompanion:true,...provenance},{id:"test-audio-only",title:"无词样本",artist:"合成",durationSec:3,mayHaveCompanion:false,...provenance}]}});
    }
    if (input.action === "import-music-site") {
      if(input.resultId==="test-website-track" || input.resultId==="test-website-audio-only"){
        const audioOnly=input.resultId==="test-website-audio-only";
        const wantsLyrics=input.lyricsConfirmed===true || state.config.musicSite.studioAutoLyrics===true;
        const song={id:audioOnly?"test-website-audio-import":"test-website-import",title:audioOnly?"网站无词样本":"合成网站歌曲",artist:"网站歌手",source:"website",durationSec:audioOnly?3:4,hasAttachedLyrics:wantsLyrics&&!audioOnly,lyricStatus:wantsLyrics?(audioOnly?"unavailable":"saved"):undefined};
        state.songs.push(song);
        return json(response,200,{ok:true,result:song});
      }
      if(input.resultId==="generic-track"){
        const song={id:"test-generic-import",title:"合成 API 测试",artist:"合成歌手",source:"json-api",durationSec:4,hasAttachedLyrics:true,lyricStatus:"saved"};
        state.songs.push(song);
        return json(response,200,{ok:true,result:song});
      }
      const audioOnly = input.resultId === "test-audio-only";
      const wantsLyrics=input.lyricsConfirmed===true || state.config.musicSite.studioAutoLyrics===true;
      const song={id:audioOnly?"test-site-audio-only":"test-site-import",title:audioOnly?"无词样本":"合成测试",artist:"合成",source:"opensubsonic",durationSec:audioOnly?3:4,hasAttachedLyrics:wantsLyrics&&!audioOnly,lyricStatus:wantsLyrics ? (audioOnly?"unavailable":"saved") : undefined};
      state.songs.push(song);
      return json(response,200,{ok:true,result:song});
    }
    if (input.action === "import-local-song" && input.lyricPairs?.length) {
      const song={id:"local-paired",title:"原曲二",artist:"合成",source:"upload",durationSec:60,hasAttachedLyrics:true};
      state.songs.unshift(song);
      return json(response,200,{ok:true,result:{imported:[{...song,lyricLinked:true}]}});
    }
    if (input.action === "save-config") {
      if (input.patch?.effects) state.config.effects = input.patch.effects;
      if (input.patch?.runtime && typeof input.patch.runtime === "object") {
        for (const key of Object.keys(input.patch.runtime)) state.config.runtime[key] = true;
      }
      if (input.patch?.paths && typeof input.patch.paths === "object") {
        Object.assign(state.config.paths, input.patch.paths);
      }
      return json(response, 200, { ok: true, result: { saved: true } });
    }
    if (input.action === "install-builtin-voice") {
      if (holdNextBuiltinInstall) {
        holdNextBuiltinInstall = false;
        const timer = setTimeout(() => {
          builtinInstallTimers.delete(timer);
          if (!response.destroyed && !response.writableEnded) {
            const voice = state.voices.find((item) => item.id === "builtin-dfy-yu01");
            voice.status = "ready";
            state.config.defaultVoiceId = voice.id;
            return json(response, 200, { ok: true, result: { ...voice } });
          }
        }, 5_000);
        builtinInstallTimers.add(timer);
        response.once("close", () => {
          if (!response.writableEnded) {
            abortedBuiltinInstallResponses += 1;
            builtinInstallTimers.delete(timer);
            clearTimeout(timer);
          }
        });
        return;
      }
      if (failNextBuiltinInstall) {
        failNextBuiltinInstall = false;
        return json(response, 200, {
          ok: false,
          error: "模拟下载中断，请重试。",
        });
      }
      const voice = state.voices.find((item) => item.id === "builtin-dfy-yu01");
      if (!voice) return json(response, 404, { ok: false, error: "找不到内置大肥鱼音色。" });
      voice.status = "ready";
      state.config.defaultVoiceId = voice.id;
      return json(response, 200, { ok: true, result: { ...voice } });
    }
    if (input.action === "prepare-runtime") {
      if (holdNextRuntimePrepare) {
        holdNextRuntimePrepare = false;
        const timer = setTimeout(() => {
          runtimePrepareTimers.delete(timer);
          if (!response.destroyed && !response.writableEnded) {
            return json(response, 200, { ok: true, result: { accepted: true } });
          }
        }, 5_000);
        runtimePrepareTimers.add(timer);
        response.once("close", () => {
          if (!response.writableEnded) {
            abortedPrepareResponses += 1;
            runtimePrepareTimers.delete(timer);
            clearTimeout(timer);
          }
        });
        return;
      }
      if (input.components?.includes("ffmpeg")) {
        const component = state.components.find((item) => item.id === "ffmpeg");
        component.status = "ready";
        component.version = "9.0.2";
        component.message = "FFmpeg 与 FFprobe 启动校验通过。";
      }
      const localReady = state.components
        .filter((component) => component.required !== false)
        .every((component) => component.status === "ready");
      state.onboarding.installed = localReady;
      if (state.externalEngine.effectiveBackend === "local") {
        state.externalEngine.readyForCover = localReady;
      }
      return json(response, 200, { ok: true, result: { accepted: true, components: input.components } });
    }
    return json(response, 200, { ok: true, result: { accepted: true } });
  }
  response.writeHead(404, { "Content-Type": "application/json" });
  response.end(JSON.stringify({ ok: false, error: "not found" }));
}

async function captureScreenshot(cdp, name) {
  if (!screenshotDirectory) return;
  await cdp.value(`document.querySelectorAll('.toast-region .toast').forEach((node) => node.remove())`);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 80));
  const screenshot = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  await writeFile(join(screenshotDirectory, name), Buffer.from(screenshot.data, "base64"));
}

function fixtureState() {
  return {
    remote: false,
    onboarding: {},
    externalEngine: unconfiguredExternalEngine(),
    components: [
      {
        id: "gpu",
        status: "ready",
        version: "12.4",
        install: { mode: "manual", sourcePage: "https://www.nvidia.com/Download/index.aspx", note: "请从 NVIDIA 官方页面安装或更新驱动，然后重新检查。" },
      },
      {
        id: "python",
        status: "ready",
        version: "3.11.9",
        install: {
          mode: "managed",
          packageId: "python-3.11.9-embed-win64",
          version: "3.11.9",
          license: "PSF-2.0",
          maxDownloadBytes: 13 * 1024 * 1024,
          sourcePage: "https://www.python.org/downloads/release/python-3119/",
          note: "将下载固定版本 3.11.9，核对 SHA-256 后安装到所选工具目录。",
        },
      },
      {
        id: "ffmpeg",
        status: "missing",
        message: "未找到可用的 FFmpeg 与 FFprobe。",
        install: {
          mode: "managed",
          packageId: "ffmpeg-9.0.2-win64-essentials",
          version: "9.0.2",
          license: "GPL-3.0-or-later",
          maxDownloadBytes: 130 * 1024 * 1024,
          sourcePage: "https://www.gyan.dev/ffmpeg/builds/",
          note: "将下载固定版本 9.0.2，核对 SHA-256 后安装到所选工具目录。",
        },
      },
      {
        id: "rvc",
        status: "ready",
        version: "2.2",
        trainingReady: true,
        message: "RVC 推理、训练脚本与预训练文件已就绪，可开始训练专属音色。",
      },
      { id: "msst", status: "ready", version: "1.0" },
      { id: "qq", status: "ready", version: "0.32.0" },
    ],
    voices: [
      {
        id: "source-passthrough",
        name: "清澈原声",
        kind: "source-passthrough",
        origin: "source",
        status: "ready",
        deletable: false,
      },
      {
        id: "builtin-dfy-yu01",
        name: "大肥鱼",
        kind: "builtin-rvc",
        origin: "builtin",
        status: "missing",
        author: "铭言sir",
        sourceUrl: "https://modelscope.cn/models/seed200/MYSIR_DFY_YU1",
        license: "CC BY-NC-SA 4.0",
        licenseUrl: "https://creativecommons.org/licenses/by-nc-sa/4.0/",
        description: "开源 RVC v2 内置音色，40 kHz、f0、300 epoch。",
        modelVersion: "RVC v2",
        sampleRateHz: 40000,
        epochCount: 300,
        speakerId: 0,
        deletable: false,
      },
      {
        id: "voice-1",
        name: "海盐",
        kind: "custom-rvc",
        origin: "trained",
        status: "ready",
        clipCount: 48,
        stepCount: 1800,
        sampleDurationSec: 600,
        deletable: true,
      },
    ],
    songs: [
      { id: "song-1", title: "晚风告白", artist: "测试歌手", durationSec: 214, source: "upload" },
      { id: "song-download", title: "历史原曲", artist: "合成测试", durationSec: 45, source: "jbsou" },
      { id: "song-folder", title: "文件夹原曲", artist: "", durationSec: null, source: "local-folder" },
    ],
    tracks: [
      { id: "track-1", hasEmbeddedLyrics: true, title: "晚风告白", artist: "测试歌手", voiceName: "海盐", durationSec: 2, voiceEligible: true, fileEligible: true, qqDeliveryAvailable: true },
      { id: "track-2", title: "潮汐来信", artist: "测试歌手", voiceName: "清澈原声", durationSec: 180, voiceEligible: true, fileEligible: false },
    ],
    playlists: [],
    jobs: [],
    config: {
      directories: {
        tools: { configured: true, displayName: "tools" },
        songs: { configured: true, displayName: "songs" },
        exports: { configured: true, displayName: "exports" },
        voices: { configured: true, displayName: "voices" },
      },
      paths: {
        tools: "D:\\WhaleSong\\tools",
        downloads: "D:\\WhaleSong\\songs",
        exports: "D:\\WhaleSong\\exports",
        voices: "D:\\WhaleSong\\voices",
      },
      runtime: {
        ffmpegPath: true,
        ffprobePath: true,
        msstPythonPath: true,
        msstRoot: true,
        msstScriptPath: true,
        msstConfigPath: true,
        msstModelPath: true,
        karaokeModelPath: true,
        karaokeScriptPath: true,
        rvcPythonPath: true,
        rvcRoot: true,
        rvcCliPath: true,
      },
      defaultVoiceId: "builtin-dfy-yu01",
    },
    paths: {
      tools: "D:\\WhaleSong\\tools",
      downloads: "D:\\WhaleSong\\songs",
      exports: "D:\\WhaleSong\\exports",
      voices: "D:\\WhaleSong\\voices",
    },
    qq: { available: true, version: "0.32.0", voice: true, file: true },
    lan: { enabled: false },
  };
}

function unconfiguredExternalEngine() {
  return {
    configured: false,
    effectiveBackend: "local",
    readyForCover: false,
    status: "unconfigured",
    mode: null,
    displayUrl: "",
    version: "",
    detail: "当前使用本机处理流程；保存外部引擎 URL 后由主机执行检测。",
    reasonCode: "",
    checkedAt: "",
    busy: false,
    capabilities: { cover: false, training: false, harmony: false },
  };
}

function readyExternalEngine(overrides = {}) {
  return {
    configured: true,
    effectiveBackend: "external",
    readyForCover: true,
    status: "ready",
    mode: "remote-https",
    version: "2.4.1",
    detail: "外部引擎检测通过：翻唱能力可用，训练仍在本机执行。",
    reasonCode: "",
    checkedAt: "2026-12-18T08:30:00.000Z",
    busy: false,
    capabilities: { cover: true, training: false, harmony: true, harmonyRouting:"lead-only-v1" },
    ...overrides,
  };
}

function unavailableExternalEngine(overrides = {}) {
  return readyExternalEngine({
    status: "error",
    effectiveBackend: "external",
    readyForCover: false,
    mode: "remote-https",
    detail: "健康检查失败：无法连接外部翻唱引擎。",
    reasonCode: "unavailable",
    checkedAt: "2026-12-18T09:00:00.000Z",
    capabilities: { cover: false, training: false, harmony: false },
    ...overrides,
  });
}

function validateMockExternalEngineUrl(raw) {
  const { url, mode } = validateExternalEngineUrl(raw);
  return { url, mode };
}

function tinyWav() {
  const sampleRate = 16000;
  const seconds = 2;
  const samples = sampleRate * seconds;
  const dataBytes = samples * 2;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(dataBytes, 40);
  for (let index = 0; index < samples; index += 1) {
    buffer.writeInt16LE(Math.round(Math.sin(index * Math.PI * 2 * 220 / sampleRate) * 1200), 44 + index * 2);
  }
  return buffer;
}

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function json(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body), "Cache-Control": "no-store" });
  response.end(body);
}

function mime(file) {
  return {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".png": "image/png",
    ".txt": "text/plain; charset=utf-8",
  }[extname(file)] ?? "application/octet-stream";
}

async function findBrowser(explicit) {
  if (explicit) return await resolveBrowser(explicit);
  const fixedCandidates = process.platform === "win32"
    ? [
        "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files\\Chromium\\Application\\chrome.exe",
      ]
    : process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
        ]
      : [
          "/usr/bin/google-chrome",
          "/usr/bin/google-chrome-stable",
          "/usr/bin/chromium",
          "/usr/bin/chromium-browser",
          "/snap/bin/chromium",
        ];
  const pathCandidates = process.platform === "win32"
    ? ["chrome.exe", "msedge.exe", "chromium.exe"]
    : ["google-chrome", "google-chrome-stable", "chrome", "chromium", "chromium-browser"];
  const checked = new Set();
  for (const candidate of [...fixedCandidates, ...pathCandidates]) {
    const key = process.platform === "win32" ? candidate.toLowerCase() : candidate;
    if (checked.has(key)) continue;
    checked.add(key);
    const resolved = await resolveBrowser(candidate);
    if (resolved) return resolved;
  }
  return "";
}

async function resolveBrowser(candidate) {
  if (candidate.includes("/") || candidate.includes("\\") || isAbsolute(candidate)) {
    const options = [resolve(candidate)];
    if (process.platform === "win32" && !/\.exe$/i.test(candidate)) {
      options.push(`${resolve(candidate)}.exe`);
    }
    for (const option of options) {
      if (await isExecutableFile(option)) return option;
    }
    return "";
  }
  const names = process.platform === "win32" && !/\.exe$/i.test(candidate)
    ? [`${candidate}.exe`]
    : [candidate];
  for (const rawDirectory of (process.env.PATH ?? "").split(delimiter)) {
    const directory = rawDirectory.trim().replace(/^"(.*)"$/, "$1");
    if (!directory) continue;
    for (const name of names) {
      const option = join(directory, name);
      if (await isExecutableFile(option)) return option;
    }
  }
  return "";
}

async function isExecutableFile(candidate) {
  try {
    const info = await stat(candidate);
    if (!info.isFile()) return false;
    await access(candidate, process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function freePort() {
  const probe = createServer();
  await new Promise((resolveListen) => probe.listen(0, "127.0.0.1", resolveListen));
  const port = probe.address().port;
  await new Promise((resolveClose) => probe.close(resolveClose));
  return port;
}

async function waitFor(predicate, timeoutMs, label) {
  const until = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < until) {
    try {
      if (await predicate()) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`);
}

async function connectCdp(url) {
  const socket = new WebSocket(url);
  await new Promise((resolveOpen, rejectOpen) => {
    socket.addEventListener("open", resolveOpen, { once: true });
    socket.addEventListener("error", () => rejectOpen(new Error("CDP socket failed")), { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  const errors = [];
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    if (message.id) {
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
      return;
    }
    if (message.method === "Runtime.exceptionThrown") {
      errors.push(message.params.exceptionDetails?.exception?.description ?? message.params.exceptionDetails?.text ?? "exception");
    }
    if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") {
      errors.push(message.params.args?.map((arg) => arg.value ?? arg.description).join(" ") ?? "console error");
    }
    if (message.method === "Log.entryAdded" && message.params.entry?.level === "error") {
      errors.push(message.params.entry.text ?? "log error");
    }
  });
  const send = (method, params = {}) => new Promise((resolveSend, rejectSend) => {
    const id = nextId++;
    pending.set(id, { resolve: resolveSend, reject: rejectSend });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "evaluation failed");
    return result.result?.value;
  };
  return {
    errors,
    send,
    value: evaluate,
    async wait(expression, timeoutMs = 5_000) {
      await waitFor(async () => Boolean(await evaluate(expression)), timeoutMs, expression);
    },
  };
}

async function lyricsBrowserCases(cdp, device) {
  const sel = name => `document.querySelector('[data-lyrics-${name}]')`;
  const inject = (name, text) => cdp.value(`(() => {
    const input=${sel("file")}, transfer=new DataTransfer();
    transfer.items.add(new File([${JSON.stringify(text)}], ${JSON.stringify(name)}, {type:"text/plain"}));
    input.files=transfer.files;input.dispatchEvent(new Event("change",{bubbles:true}));
  })()`);
  const wait = expression => cdp.wait(expression,5000);
  const words = "晚风吹过码头|船笛轻轻响|潮水拍着旧木桩|海鸟向南方|我把今天的月光|折进一封信|不写远方的地址|只画一朵云|风停的那一刻|海面亮了起来|水纹轻轻摇|银色一路铺开|灯塔不说话|替我眨眨眼|小船刚好靠岸|夜色还很浅|明天的海风|还会来敲窗|带来清晨第一束光|落在你的手掌|晚安吧小港湾|潮声渐远".split("|");
  const rows = words.map((line,i)=>`[00:0${Math.floor(i/10)}.${i%10}0]${line}`).join("\n");
  // Use real media and a long-enough list to cover touch/keyboard scroll,
  // click seek, forward/backward playback and association switching.
  await cdp.value(`document.querySelector('[data-play-track="track-1"]').click()`);
  await wait(`document.querySelector('#audioEngine').readyState >= 1 && document.querySelector('#audioEngine').dataset.trackId === 'track-1'`);
  await cdp.value(`(() => {const a=document.querySelector('#audioEngine');a.pause();a.currentTime=0;})()`);
  try {
  await wait(`!${sel("body")}.hidden && ${sel("summary")}.textContent==='自动继承 · 逐行同步'`);
  } catch (error) {
    console.error(await cdp.value(`({summary:${sel("summary")}.textContent, bodyHidden:${sel("body")}.hidden, empty:${sel("empty")}.textContent, track:document.querySelector('#audioEngine').dataset.trackId, local:localStorage.getItem('whale-song:local-lyrics:v1:track-1')})`),cdp.errors);
    throw error;
  }
  assert.equal(await cdp.value(`localStorage.getItem('whale-song:local-lyrics:v1:track-1')`),null);
  await cdp.value(`document.querySelector('[data-lyric-index="1"]').click()`);
  await wait(`Math.abs(document.querySelector('#audioEngine').currentTime-.46)<.06 && document.querySelector('[data-lyric-index="1"][aria-current=true]').textContent.includes('灯塔照亮水面')`);
  await cdp.value(`${sel("panel")}.scrollIntoView({behavior:"instant",block:"center"})`);
  await captureScreenshot(cdp,"embedded-lyrics-"+device+".png");
  await cdp.value(`document.querySelector('#audioEngine').currentTime=0`);
  await inject("测试.lrc",rows);
  await wait(`${sel("summary")}.textContent==='逐行同步' && ${sel("list")}.children.length===22`);
  await wait(`document.querySelector('[data-lyric-index="0"]').getAttribute('aria-current')==='true'`);
  await cdp.value(`document.querySelector('[data-lyric-index="15"]').click()`);
  await wait(`Math.abs(document.querySelector('#audioEngine').currentTime-1.5)<0.06 && document.querySelector('[data-lyric-index="15"]').getAttribute('aria-current')==='true' && ${sel("scroll")}.scrollTop>0`);
  assert.equal(await cdp.value(`document.querySelector('#audioEngine').paused`),true);
  await cdp.value(`${sel("scroll")}.dispatchEvent(new WheelEvent('wheel',{deltaY:-30,bubbles:true}))`);
  assert.equal(await cdp.value(`${sel("follow")}.getAttribute('aria-pressed')`),"false");
  await cdp.value(`${sel("follow")}.click()`);
  await cdp.value(`(() => {const t=document.querySelector('#timeline');t.value=0.3;t.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await wait(`document.querySelector('[data-lyric-index="3"]').getAttribute('aria-current')==='true'`);
  await cdp.value(`document.querySelector('[data-player-control="play"]').click()`);
  await wait(`Number(document.querySelector('button[data-lyric-index][aria-current=true]')?.dataset.lyricIndex) >= 5`);
  await cdp.value(`document.querySelector('#audioEngine').pause()`);
  await cdp.value(`(() => {const b=document.querySelector('[data-player-control="shuffle"]');b.focus();b.click();})()`);
  const shuffleState = () => cdp.value(`(() => {
    const button = document.querySelector('[data-player-control="shuffle"]');
    return {
      pressed: button.getAttribute('aria-pressed'),
      label: document.querySelector('.mode-label .shuffle-label b').textContent.trim(),
      focused: button === document.activeElement,
      saved: localStorage.getItem('whale-song:shuffle'),
    };
  })()`);
  assert.deepEqual(await shuffleState(), { pressed: "true", label: "开", focused: true, saved: "1" });
  // Scroll the test viewport as a user would when opening the lower player panel.
  await cdp.value(`${sel("panel")}.scrollIntoView({behavior:"instant",block:"center"})`);
  const pageY=await cdp.value("scrollY");
  await cdp.value(`document.querySelector('[data-lyric-index="9"]').click()`);
  await wait(`document.querySelector('[data-lyric-index="9"]').getAttribute('aria-current')==='true'`);
  assert.equal(await cdp.value("scrollY"),pageY,"synchronized lyrics must never scroll the page");
  await captureScreenshot(cdp,"lyrics-"+device+".png");
  await inject("无时间.lrc","只有文字");
  await wait(`${sel("message")}.textContent.includes('时间戳') && ${sel("list")}.children.length===22`);
  await cdp.value(`document.querySelector('[data-player-control="next"]').click()`);
  await wait(`document.querySelector('#audioEngine').dataset.trackId==='track-2' && ${sel("summary")}.textContent==='尚未关联'`);
  await cdp.value(`document.querySelector('#audioEngine').pause()`);
  // Tracks without lyrics start collapsed. Open the panel before importing,
  // just as a user would, so the text rows are rendered.
  if (await cdp.value(`${sel("body")}.hidden`)) await cdp.value(`${sel("toggle")}.click()`);
  await wait(`!${sel("body")}.hidden && ${sel("import")}.getBoundingClientRect().width > 0`);
  await inject("另一首.txt","没有时间轴\n也可以读");
  await wait(`${sel("summary")}.textContent==='纯文本' && ${sel("list")}.children.length===2 && ${sel("follow")}.hidden`);
  await cdp.value(`${sel("remove")}.click()`);
  await wait(`document.querySelector('#confirmDialog').open`);
  await cdp.value(`document.querySelector('#confirmAccept').click()`);
  await wait(`${sel("summary")}.textContent==='尚未关联' && !document.querySelector('#confirmDialog').open`);
  await cdp.value(`document.querySelector('[data-player-control="prev"]').click()`);
  await wait(`document.querySelector('#audioEngine').dataset.trackId==='track-1' && ${sel("list")}.children.length===22`);
  await cdp.value(`document.querySelector('#audioEngine').pause()`);
  // Verify a genuine full page reload, including the local LRC binding and shuffle preference.
  await cdp.send("Page.reload",{ignoreCache:true});
  await wait(`document.querySelector('[data-view="player"] [data-lyrics-toggle]') && ${sel("summary")}.textContent==='逐行同步'`);
  assert.equal(await cdp.value(`document.querySelector('[data-player-control="shuffle"]').getAttribute('aria-pressed')`),"true");
  await cdp.value(`(() => {const b=document.querySelector('[data-player-control="shuffle"]');b.focus();b.click();})()`);
  assert.deepEqual(await shuffleState(), { pressed: "false", label: "关", focused: true, saved: "0" });
  assert.equal(await cdp.value(`${sel("remove")}.textContent`),"恢复内嵌歌词");
  await cdp.value(`${sel("remove")}.click()`);
  await wait(`document.querySelector('#confirmDialog').open`);
  await cdp.value(`document.querySelector('#confirmAccept').click()`);
  await wait(`${sel("summary")}.textContent==='自动继承 · 逐行同步' && ${sel("list")}.children.length===3`);
  assert.equal(await cdp.value(`document.documentElement.scrollWidth <= innerWidth+1`),true);
  await cdp.value(`${sel("toggle")}.click()`);
}

async function onlineLyricsBrowserCases(cdp,device) {
  const sel = name => `document.querySelector('[data-lyrics-${name}]')`;
  const wait = expression => cdp.wait(expression,5000);
  const before = onlineLyricsCalls.length;
  await cdp.value(`document.querySelector('[data-play-track="track-2"]').click()`);
  await wait(`document.querySelector('#audioEngine').dataset.trackId==='track-2'`);
  await cdp.value(`document.querySelector('#audioEngine').pause()`);
  await cdp.value("localStorage.setItem('whale-song:online-lyrics:lrclib:v1','1');localStorage.setItem('whale-song:online-lyrics:lrclib:v2','1')");
  await cdp.send("Page.reload",{ignoreCache:true});
  await wait(`document.querySelector('[data-view="player"] [data-lyrics-toggle]')`);
  if (await cdp.value(`${sel("body")}.hidden`)) await cdp.value(`${sel("toggle")}.click()`);
  assert.equal(await cdp.value(`!!document.querySelector('[data-lyrics-online]')`),false);
  assert.equal(await cdp.value(`localStorage.getItem('whale-song:online-lyrics:lrclib:v1') === null && localStorage.getItem('whale-song:online-lyrics:lrclib:v2') === null`),true);
  assert.equal(onlineLyricsCalls.length,before);
  const localBody = device==="mobile" ? "手动手机词" : "手动桌面词";
  await cdp.value(`(() => {
    const input=${sel("file")}, x=new DataTransfer();
    x.items.add(new File([${JSON.stringify(localBody)}],"my.txt")); input.files=x.files;
    input.dispatchEvent(new Event("change",{bubbles:true}));
  })()`);
  await wait(`${sel("summary")}.textContent==='纯文本'`);
  await cdp.value(`${sel("remove")}.click()`);
  await wait(`document.querySelector('#confirmDialog').open`);
  await cdp.value(`document.querySelector('#confirmAccept').click()`);
  await wait(`${sel("summary")}.textContent==='尚未关联'`);
  assert.equal(onlineLyricsCalls.length,before);
  await cdp.value(`document.querySelector('[data-play-track="track-1"]').click()`);
  await wait(`${sel("summary")}.textContent==='自动继承 · 逐行同步'`);
  await cdp.value(`document.querySelector('#audioEngine').pause()`);
  await cdp.value(`${sel("toggle")}.click()`);
}

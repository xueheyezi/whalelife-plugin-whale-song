/*! Copyright (c) 2026 Whale Song contributors. SPDX-License-Identifier: AGPL-3.0-only */
import { isIP } from "node:net";
import { SourceError, abortError, type MusicProvider } from "./types.ts";
import type { Browser, Response } from "playwright-core";

type SearchOptions = {
  origin: string; address: string; keyword: string; provider: MusicProvider;
  maxBytes: number; signal?: AbortSignal;
};

// Run the site's normal search page in a fresh profile. No cookies, browser
// state, scripts, or signed links cross into the studio UI.
export async function searchSitePage(options: SearchOptions): Promise<Uint8Array> {
  const { origin, address, keyword, provider, maxBytes, signal } = options;
  if (origin !== "https://www.jbsou.cn" || !isIP(address)) throw new SourceError("unsafe_url","网站地址无效。");
  if (signal?.aborted) throw abortError(signal);
  const deadline = AbortSignal.timeout(35_000);
  const cancel = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const destination = new URL(origin);
  destination.search = new URLSearchParams({ name:keyword, type:provider }).toString();
  const ip = isIP(address) === 6 ? "[" + address + "]" : address;
  let browser: Browser | undefined;
  const close = () => { void browser?.close().catch(() => {}); };
  cancel.addEventListener("abort",close,{once:true});
  try {
    const { chromium } = await import("playwright-core");
    cancel.throwIfAborted();
    browser = await chromium.launch({
      channel:"msedge", headless:true, chromiumSandbox:true, timeout:12_000,
      handleSIGINT:false, handleSIGHUP:false, handleSIGTERM:false,
      args:["--mute-audio","--no-proxy-server","--disable-quic",
        `--host-resolver-rules=MAP www.jbsou.cn ${ip}, MAP * ~NOTFOUND`],
    });
    cancel.throwIfAborted();
    const context = await browser.newContext({
      acceptDownloads:false, serviceWorkers:"block", permissions:[], javaScriptEnabled:true,
    });
    const page = await context.newPage();
    await context.routeWebSocket("**/*", socket => socket.close());
    await context.route("**/*", async route => {
      const req = route.request();
      const url = new URL(req.url());
      const sameSite = url.origin === origin && !url.username && !url.password;
      const method = req.method();
      const kind = req.resourceType();
      let allow = false;
      if (sameSite && !cancel.aborted) {
        if (kind === "document") allow = method === "GET" && url.pathname === "/" && req.frame() === page.mainFrame();
        if (kind === "script") allow = method === "GET" && url.pathname.startsWith("/static/");
        if (url.pathname === "/" && method === "POST" && (kind === "xhr" || kind === "fetch")) {
          const form = new URLSearchParams(req.postData() ?? "");
          allow = form.get("input") === keyword && form.get("type") === provider && form.get("filter") === "name";
        }
      }
      await (allow ? route.continue() : route.abort()).catch(() => {});
    });
    const result = page.waitForResponse(res =>
      res.request().method() === "POST" && new URL(res.url()).origin === origin && new URL(res.url()).pathname === "/",
      {timeout:25_000}).catch(() => null);
    const check = (response: Response | null) => {
      if (response && !response.ok()) {
        throw new SourceError("invalid_response",`网站搜索返回 HTTP ${response.status()}。`);
      }
    };
    check(await page.goto(destination.href, {waitUntil:"commit",timeout:15_000}));
    const response = await result;
    cancel.throwIfAborted();
    if (!response) throw new SourceError("network","网站暂未返回搜索结果，请在浏览器中检查站点是否可用。");
    check(response);
    if (Number(response.headers()["content-length"]) > maxBytes) throw new SourceError("file_size","网站响应过大。");
    const bytes = await response.body();
    if (bytes.byteLength > maxBytes) throw new SourceError("file_size","网站响应过大。");
    return bytes;
  } catch (error) {
    if (signal?.aborted) throw abortError(signal);
    if (deadline.aborted) throw new SourceError("network","音乐网站搜索超时，请稍后再试。");
    if (error instanceof SourceError) throw error;
    throw new SourceError("network",browser ? "网站搜索暂不可用，请稍后重试。" : "无法启动独立的 Edge 搜索窗口，请检查主机 Edge 是否可用。");
  } finally {
    cancel.removeEventListener("abort",close);
    await browser?.close().catch(() => {});
  }
}

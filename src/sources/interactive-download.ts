/*! Copyright (c) 2026 Whale Song contributors. SPDX-License-Identifier: AGPL-3.0-only */
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import type { Browser, Download } from "playwright-core";
import { detectAudio } from "./remote-media.ts";
import { resolvePublicTarget, systemDns } from "./pinned-https.ts";
import { SourceError, type DownloadedAudio } from "./types.ts";
import { readOriginalLrc } from "./attached-lyrics.ts";

// Invoked only after the host user chooses the interactive import button.
// The user operates the original site. Do not solve challenges, call private
// endpoints, read browser profiles or scan the user's Downloads directory.
export async function collectSiteDownload(address:string, maxBytes:number, signal:AbortSignal, withLyrics:boolean) {
  const url=new URL(address);
  if (url.origin!=="https://www.gequhai.com" || !/^\/play\/\d+\/?$/.test(url.pathname) || url.search || url.hash || url.username || url.password) {
    throw new SourceError("unsafe_url","请重新选择歌曲。");
  }
  const limit=Math.min(maxBytes,128*1024*1024);
  const servers=await Promise.all([url.origin,"https://lib.baomitu.com"].map(async origin=>{
    const {address,family}=await resolvePublicTarget(origin,systemDns,signal);
    return `MAP ${new URL(origin).hostname} ${family===6 ? "["+address+"]" : address}`;
  }));
  let browser: Browser | undefined;
  const close=()=>{void browser?.close().catch(()=>{});};
  signal.addEventListener("abort",close,{once:true});
  try {
    const {chromium}=await import("playwright-core");
    signal.throwIfAborted();
    browser=await chromium.launch({
      ...(process.platform==="win32" ? {channel:"msedge"} : {}),
      headless:false,chromiumSandbox:true,timeout:15000,
      handleSIGINT:false,handleSIGTERM:false,handleSIGHUP:false,
      args:["--no-proxy-server","--disable-quic","--mute-audio",
        "--host-resolver-rules="+servers.join(", ")+", MAP * ~NOTFOUND"],
    });
    signal.throwIfAborted();
    const ctx=await browser.newContext({serviceWorkers:"block",acceptDownloads:true,permissions:[]});
    const page=await ctx.newPage();
    const received=Promise.withResolvers<Download | undefined>();
    let armed=false;
    page.on("close",()=>received.resolve(undefined));
    const onDownload=(d:Download)=>{
      if(!armed || page.url()!==url.href || !/\.(mp3|flac|wav|m4a|ogg|aac|opus)$/i.test(d.suggestedFilename())){
        void d.cancel().catch(()=>{}); return;
      }
      received.resolve(d);
    };
    page.on("download",onDownload);
    ctx.on("page",child=>child.on("download",onDownload));
    await ctx.routeWebSocket("**/*",socket=>socket.close());
    await ctx.route("**/*", async r=>{
      const req=r.request(),u=new URL(req.url());
      const dependency=u.origin==="https://lib.baomitu.com" && ["script","stylesheet","font"].includes(req.resourceType()) && req.method()==="GET";
      const same=u.origin===url.origin && !u.username && !u.password && ["GET","POST"].includes(req.method());
      const otherTrack=u.pathname.startsWith("/play/") && u.pathname!==url.pathname;
      await ((dependency || (same && !otherTrack)) ? r.continue() : r.abort()).catch(()=>{});
    });
    const response=await page.goto(address,{waitUntil:"domcontentloaded",timeout:20000});
    if(!response?.ok()) throw new SourceError("network","原站未能打开，请在普通浏览器中打开歌曲页面。");
    armed=true;
    const download=await received.promise;
    signal.throwIfAborted();
    if(!download) throw new SourceError("cancelled","已关闭下载窗口，未导入歌曲。");
    const file=await download.path();
    if(!file || (await stat(file)).size>limit) throw new SourceError("file_size","文件过大或下载未完成。");
    const bytes=await readFile(file,{signal});
    const media=detectAudio(bytes);
    if(!media || bytes.length>limit) throw new SourceError("file_type","网站未返回有效音频，未保存文件。");
    const audio:DownloadedAudio={...media,bytes,sourceUrl:url.origin,sha256:createHash("sha256").update(bytes).digest("hex")};
    const lyrics=withLyrics && page.url()===address
      ? await page.locator("#content-lrc2").innerText({timeout:1500}).then(readOriginalLrc).catch(()=>undefined)
      : undefined;
    return {audio,lyrics};
  } catch(e) {
    if(e instanceof SourceError) throw e;
    throw new SourceError("network",signal.aborted ? "原站下载已取消或超时。" : "无法接收原站下载，请打开原站下载后手动导入。");
  } finally {
    signal.removeEventListener("abort",close);
    await browser?.close().catch(()=>{});
  }
}

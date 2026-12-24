/*! Copyright (c) 2026 Whale Song contributors. SPDX-License-Identifier: AGPL-3.0-only */
import { createHash } from "node:crypto";
import { assertSafeHttpsUrl, resolvePublicTarget, type DnsResolver, type SafeTransport } from "./pinned-https.ts";
import { detectAudio } from "./remote-media.ts";
import { SourceError, type DownloadedAudio } from "./types.ts";

export const GEQUHAI = "https://www.gequhai.com";
const MAX_MP3 = 90 * 1024 * 1024;
const userAgent = "WhaleSong/0.4.27 (+https://github.com/xueheyezi/whalelife-plugin-whale-song)";
const unavailable = () => new SourceError("invalid_response", "歌曲海未提供可用的普通 MP3，请打开原站确认或选择其他版本。");
const decode = (body: Uint8Array) => new TextDecoder().decode(body);

/** Each selection gets its own anonymous session. No site cookies or signed URLs leave this call. */
export async function fetchGequhai(
  address: string, resolve: DnsResolver, transport: SafeTransport, signal: AbortSignal, limit: number,
): Promise<{ audio: DownloadedAudio; page: string }> {
  const page = assertSafeHttpsUrl(address);
  const uid = /^\/play\/(\d{1,16})\/?$/.exec(page.pathname)?.[1];
  if (page.origin !== GEQUHAI || page.search || !uid) throw unavailable();
  const cookies = new Map<string,string>();
  const siteRequest = async (path: string, body?: string) => {
    for (let attempt=0; ; attempt++) {
      signal.throwIfAborted();
      const headers: Record<string,string> = { "User-Agent":userAgent };
      if (cookies.size) headers.Cookie = [...cookies.values()].join("; ");
      if (body) Object.assign(headers, {
        "Content-Type":"application/x-www-form-urlencoded; charset=UTF-8", "Content-Length":String(Buffer.byteLength(body)),
        "X-Requested-With":"http", "X-Custom-Header":"Key", Referer:page.href, Origin:GEQUHAI,
      });
      const maxBytes = body ? 65536 : 1500000;
      const res = await transport({
        target:await resolvePublicTarget(new URL(path,GEQUHAI),resolve,signal), signal,
        method:body ? "POST" : "GET", headers, body, timeoutMs:12000, maxBytes,
        purpose:body ? "download" : "bootstrap",
      });
      for (const line of [res.headers["set-cookie"] ?? []].flat().slice(0,12)) {
        const pair = line.split(";",1)[0] ?? "";
        if (/^[A-Za-z0-9_.-]{1,80}=[!#-:<-~]{0,1024}$/.test(pair)) cookies.set(pair.slice(0,pair.indexOf("=")),pair);
      }
      // The public homepage may issue an anonymous challenge cookie with 403;
      // one cookie-bearing retry completes the normal visitor session.
      if (!body && path==="/" && attempt===0 && res.status===403 && cookies.size) continue;
      if (res.status!==200 || res.body.length>maxBytes) throw unavailable();
      return decode(res.body);
    }
  };
  await siteRequest("/");
  const html = await siteRequest(page.pathname);
  // Read only literal fields from the selected track. Never evaluate page scripts.
  const id = /window\.play_id\s*=\s*['"]([a-zA-Z0-9_-]{1,128})['"]\s*;/.exec(html)?.[1];
  const track = /window\.mp3_id\s*=\s*['"]?(\d+)['"]?\s*;/.exec(html)?.[1];
  if (!id || track!==uid || !/window\.mp3_type\s*=\s*['"]?0['"]?\s*;/.test(html)) throw unavailable();
  const data = await siteRequest("/api/music",new URLSearchParams({id,type:"0",uid}).toString());
  let reply;
  try { reply=JSON.parse(data); } catch { throw unavailable(); }
  if (reply?.code!==200 || typeof reply.data?.url!=="string" || reply.data.url.length>4096) throw unavailable();
  const media = assertSafeHttpsUrl(reply.data.url);
  // Only the observed HTTPS audio host. Never forward cookies, referrer or site headers.
  if (media.hostname!=="car-er.kuwo.cn") throw unavailable();
  const maxBytes = Math.min(limit,MAX_MP3);
  const res = await transport({
    target:await resolvePublicTarget(media,resolve,signal), signal, method:"GET",
    headers:{"User-Agent":userAgent}, timeoutMs:50000, maxBytes, purpose:"download",
  });
  if (res.status!==200) throw unavailable();
  const bytes=res.body, type=String(res.headers["content-type"] ?? "").split(";")[0].trim();
  if (bytes.length<200*1024 || bytes.length>maxBytes || !/^(audio\/(mpeg|mp3)|application\/octet-stream)$/i.test(type)
      || detectAudio(bytes)?.extension!==".mp3") {
    throw new SourceError("file_type","歌曲海返回的文件不是有效的普通 MP3，未导入。");
  }
  return {page:html, audio:{extension:".mp3",mime:"audio/mpeg",sourceUrl:GEQUHAI,minimumDurationSec:20,
    bytes,sha256:createHash("sha256").update(bytes).digest("hex")}};
}

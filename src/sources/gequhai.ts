/*! Copyright (c) 2026 Whale Song contributors. SPDX-License-Identifier: AGPL-3.0-only */
import { createHash } from "node:crypto";
import { assertSafeHttpsUrl, resolvePublicTarget, type DnsResolver, type SafeTransport } from "./pinned-https.ts";
import { detectAudio } from "./remote-media.ts";
import { SourceError, type DownloadedAudio } from "./types.ts";

export const GEQUHAI = "https://www.gequhai.com";
const GEQUHAI_HOSTS = new Set(["gequhai.com", "www.gequhai.com"]);
const GEQUHAI_MEDIA_HOSTS = new Set(["car-er.kuwo.cn", "car-lv.kuwo.cn"]);
const MAX_MP3 = 90 * 1024 * 1024;
const userAgent = "WhaleSong/0.4.30 (+https://github.com/xueheyezi/whalelife-plugin-whale-song)";
const unavailable = () => new SourceError("invalid_response", "歌曲海未提供可用的普通 MP3，请打开原站确认或选择其他版本。");
const decode = (body: Uint8Array) => new TextDecoder().decode(body);

export class GequhaiCooldown {
  #until = 0;

  assertAvailable(signal?: AbortSignal): void {
    signal?.throwIfAborted();
    const remainingMs = this.#until - Date.now();
    if (remainingMs <= 0) return;
    throw new SourceError(
      "invalid_response",
      `歌曲海刚拒绝或限制了请求（状态 403/429），请约 ${Math.ceil(remainingMs / 1000)} 秒后再试；不会自动换站。`,
      { retryable: false },
    );
  }

  noteResponse(status: number, headers: Record<string, string | string[] | undefined>): boolean {
    if (status !== 403 && status !== 429) return false;
    const header = headers["retry-after"];
    const raw = Array.isArray(header) ? header[0] : header;
    const seconds = /^\d{1,4}$/.test(raw ?? "") ? Number(raw) : undefined;
    const waitMs = Math.min(300_000, Math.max(5_000, (seconds ?? (status === 429 ? 60 : 30)) * 1000));
    this.#until = Math.max(this.#until, Date.now() + waitMs);
    return true;
  }
}

export function isGequhaiSite(value: string | URL): boolean {
  try {
    const url = value instanceof URL ? value : new URL(value);
    return url.protocol === "https:" && GEQUHAI_HOSTS.has(url.hostname.toLowerCase().replace(/\.$/, ""));
  } catch {
    return false;
  }
}

/** Each selection gets its own anonymous session. No site cookies or signed URLs leave this call. */
export async function fetchGequhai(
  address: string, resolve: DnsResolver, transport: SafeTransport, signal: AbortSignal, limit: number,
  cooldown?: GequhaiCooldown,
): Promise<{ audio: DownloadedAudio; page: string }> {
  const requested = assertSafeHttpsUrl(address);
  const uid = /^\/play\/(\d{1,16})\/?$/.exec(requested.pathname)?.[1];
  if (!isGequhaiSite(requested) || requested.search || !uid) throw unavailable();
  const page = new URL(`/play/${uid}`, GEQUHAI);
  const cookies = new Map<string,string>();
  const siteRequest = async (path: string, body?: string) => {
    for (let attempt=0; ; attempt++) {
      cooldown?.assertAvailable(signal);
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
      if (res.status!==200 || res.body.length>maxBytes) {
        if (res.body.length<=maxBytes && cooldown?.noteResponse(res.status,res.headers)) {
          cooldown.assertAvailable(signal);
        }
        throw unavailable();
      }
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
  // Only observed HTTPS audio hosts. Never forward cookies, referrer or site headers.
  if (!GEQUHAI_MEDIA_HOSTS.has(media.hostname)) throw unavailable();
  const maxBytes = Math.min(limit,MAX_MP3);
  cooldown?.assertAvailable(signal);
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

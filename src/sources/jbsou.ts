/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { MAX_ORIGINAL_LRC_BYTES, readOriginalLrc } from "./attached-lyrics.ts";
import type { EmbeddedLyrics } from "./embedded-lyrics.ts";
import { request as httpsRequest } from "node:https";
import { lookup } from "node:dns/promises";
import { createHash } from "node:crypto";
import { BlockList, isIP } from "node:net";
import { searchSitePage } from "./site-browser.ts";
import {
  SourceError,
  abortError,
  type AudioExtension,
  type DownloadedAudio,
  type MusicProvider,
  type RemoteSong,
} from "./types.ts";

export const JBSOU_ORIGIN = "https://www.jbsou.cn";
export const JBSOU_HOSTS = new Set(["jbsou.cn", "www.jbsou.cn"]);

const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_DOWNLOAD_BYTES = 128 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 5;
// Redirects remain public HTTPS and are restricted to the provider's known media families.
const MEDIA_DOMAINS = ["music.126.net", "music.163.com", "y.qq.com", "qqmusic.qq.com",
  "music.tc.qq.com", "kuwo.cn", "kugou.com"];

export type DnsAnswer = { address: string; family: number };
export type DnsResolver = (hostname: string, signal?: AbortSignal) => Promise<readonly DnsAnswer[]>;

export type HttpPurpose = "bootstrap" | "search" | "download" | "lyrics";
export type ResolvedTarget = {
  url: URL;
  address: string;
  family: 4 | 6;
};

export type SafeHttpRequest = {
  target: ResolvedTarget;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  timeoutMs: number;
  maxBytes: number;
  purpose: HttpPurpose;
};

export type SafeHttpResponse = {
  status: number;
  headers: Record<string, string | string[]>;
  body: Uint8Array;
};

export type SafeTransport = (request: SafeHttpRequest) => Promise<SafeHttpResponse>;

export type JbsouClientOptions = {
  browserSearch?: typeof searchSitePage;
  transport?: SafeTransport;
  resolve?: DnsResolver;
  timeoutMs?: number;
  maxSearchBytes?: number;
  maxDownloadBytes?: number;
  /**
   * Test seam. Production callers should leave this undefined so the default
   * pinning transport connects to the exact address checked by the resolver.
   */
  transportForTests?: SafeTransport;
};

const blocked = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blocked.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96],
  ["100::", 64],
  ["2001:2::", 48],
  ["2001:db8::", 32],
  ["2001:10::", 28],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
] as const) {
  blocked.addSubnet(network, prefix, "ipv6");
}

function normaliseMappedIpv4(address: string): string | null {
  const zoneFree = address.split("%")[0].toLowerCase();
  const dotted = zoneFree.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return dotted[1];
  const halves = zoneFree.split("::");
  if (halves.length !== 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  const groups = [...left, ...Array(missing).fill("0"), ...right].map((part) =>
    /^[0-9a-f]{1,4}$/.test(part) ? Number.parseInt(part, 16) : -1,
  );
  if (groups.length !== 8 || groups.some((part) => part < 0)) return null;
  if (!groups.slice(0, 5).every((part) => part === 0) || groups[5] !== 0xffff) return null;
  const hi = groups[6];
  const lo = groups[7];
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/** Rejects loopback, private, link-local, documentation, multicast and unspecified addresses. */
export function isPublicIpAddress(address: string): boolean {
  const mapped = normaliseMappedIpv4(address);
  const candidate = mapped ?? address.split("%")[0];
  const version = isIP(candidate);
  if (version === 4) return !blocked.check(candidate, "ipv4");
  if (version === 6) return !blocked.check(candidate, "ipv6");
  return false;
}

export function assertSafeHttpsUrl(value: string | URL): URL {
  let url: URL;
  try {
    url = value instanceof URL ? new URL(value.href) : new URL(value);
  } catch {
    throw new SourceError("unsafe_url", "网站地址格式不正确。");
  }
  if (url.protocol !== "https:") {
    throw new SourceError("unsafe_url", "只允许访问 HTTPS 网站。");
  }
  if (url.username || url.password || url.hash || (url.port && url.port !== "443")) {
    throw new SourceError("unsafe_url", "下载地址不能包含账号、密码、片段或自定义端口。");
  }
  return url;
}

/** Only checks adapter compatibility. It never opens a connection. */
export function isSupportedMusicSite(value: string): boolean {
  if (!value) return false;
  try {
    resolveSupportedSiteUrl(value);
    return true;
  } catch {
    return false;
  }
}

/** Parses the one site URL accepted by the current adapter; arbitrary sites are rejected. */
export function resolveSupportedSiteUrl(value: string): { adapter: "jbsou"; url: URL } {
  const url = assertSafeHttpsUrl(value.trim());
  if (!JBSOU_HOSTS.has(url.hostname.toLowerCase())) {
    throw new SourceError(
      "unsupported_site",
      "这个网站尚未适配，无法自动搜索和下载。请改用本地音频或已适配的网站。",
    );
  }
  if (url.pathname !== "/" || url.search) throw new SourceError("unsupported_site", "请填写已适配网站的 HTTPS 首页地址，不要带查询参数。");
  return { adapter: "jbsou", url: new URL(`${JBSOU_ORIGIN}/`) };
}

export async function resolvePublicTarget(
  value: string | URL,
  resolve: DnsResolver,
  signal?: AbortSignal,
): Promise<ResolvedTarget> {
  const url = assertSafeHttpsUrl(value);
  let answers: readonly DnsAnswer[];
  try {
    answers = await resolve(url.hostname, signal);
  } catch (error) {
    if (signal?.aborted) throw abortError(signal);
    if (error instanceof SourceError) throw error;
    throw new SourceError("network", `无法解析网站地址 ${url.hostname}。`, {
      retryable: true,
      cause: error,
    });
  }
  if (!answers.length || answers.some((answer) => !answer || (answer.family !== 4 && answer.family !== 6) || !isPublicIpAddress(answer.address))) {
    throw new SourceError("unsafe_url", "目标网站解析到了本机、私有网络或保留地址，已阻止访问。");
  }
  const first = answers[0];
  return { url, address: first.address, family: first.family as 4 | 6 };
}

function headerValues(
  headers: Record<string, string | string[] | undefined>,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) out[key.toLowerCase()] = value;
  }
  return out;
}

/**
 * Default transport. It connects to the already-validated IP and uses the
 * original hostname only for SNI/Host, eliminating a second DNS lookup.
 */
export function createPinnedHttpsTransport(): SafeTransport {
  return async (input) => {
    if (input.signal?.aborted) throw abortError(input.signal);
    const { target } = input;
    if (target.url.protocol !== "https:" || !isPublicIpAddress(target.address)) {
      throw new SourceError("unsafe_url", "连接目标没有通过公网地址校验。");
    }
    return await new Promise<SafeHttpResponse>((resolvePromise, reject) => {
      let settled = false;
      const finish = (error: unknown, response?: SafeHttpResponse) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        input.signal?.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolvePromise(response!);
      };
      const req = httpsRequest(
        {
          protocol: "https:",
          hostname: target.address,
          family: target.family,
          port: 443,
          servername: target.url.hostname,
          path: `${target.url.pathname}${target.url.search}`,
          method: input.method,
          headers: {
            ...input.headers,
            Host: target.url.host,
            "Accept-Encoding": "identity",
            Connection: "close",
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let bytes = 0;
          res.on("data", (chunk: Buffer) => {
            bytes += chunk.byteLength;
            if (bytes > input.maxBytes) {
              res.destroy(new SourceError("file_size", "网站响应超过允许的大小。"));
              return;
            }
            chunks.push(chunk);
          });
          res.on("error", (error) => finish(error));
          res.on("end", () =>
            finish(null, {
              status: res.statusCode ?? 0,
              headers: headerValues(res.headers),
              body: Buffer.concat(chunks),
            }),
          );
        },
      );
      const onAbort = () => {
        req.destroy(abortError(input.signal));
      };
      const timer = setTimeout(() => {
        req.destroy(new SourceError("network", "网站请求超时。", { retryable: true }));
      }, input.timeoutMs);
      input.signal?.addEventListener("abort", onAbort, { once: true });
      req.on("error", (error) => {
        if (input.signal?.aborted) finish(abortError(input.signal));
        else if (error instanceof SourceError) finish(error);
        else finish(new SourceError("network", "连接网站失败。", { retryable: true, cause: error }));
      });
      if (input.body !== undefined) req.write(input.body);
      req.end();
    });
  };
}

function redirectLocation(headers: Record<string, string | string[]>): string | undefined {
  const value = headers.location;
  return Array.isArray(value) ? value[0] : value;
}

function responseHeader(headers: Record<string, string | string[]>, name: string): string | undefined {
  const value = headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function parseSetCookies(headers: Record<string, string | string[]>): string[] {
  const raw = headers["set-cookie"];
  if (raw === undefined) return [];
  return Array.isArray(raw) ? raw : [raw];
}

function safeAnonymousCookie(value: string): string | null {
  const first = value.split(";", 1)[0]?.trim();
  return first && /^mk_visit=[\x21-\x3a\x3c-\x7e]+$/.test(first) ? first : null;
}

const providerCodes: Partial<Record<MusicProvider,string>> = {netease:"wy",qq:"qq",kugou:"kg",kuwo:"kw"};
function single(url: URL, name: string) {
  const values = url.searchParams.getAll(name);
  return values.length === 1 ? values[0] : undefined;
}
function isAudioLink(url: URL, provider: MusicProvider, id: string): boolean {
  const source = single(url,"type");
  return url.origin === JBSOU_ORIGIN && url.pathname === "/api.php" &&
    single(url,"get") === "url" && /^[A-Za-z0-9_-]{1,80}$/.test(id) && single(url,"id") === id &&
    (source === provider || source === providerCodes[provider]);
}

/** Never synthesize a lyric endpoint from an audio link. Only accept the two issued, same-item links. */
export function issuedJbsouLyricUrl(song: RemoteSong): URL | undefined {
  if (typeof song.lyricUrl !== "string" || !song.lyricUrl || song.lyricUrl.length > 4096 || /[\s\x00-\x1f]/u.test(song.lyricUrl)) return;
  try {
    const audio = assertSafeHttpsUrl(song.downloadUrl);
    const lyrics = assertSafeHttpsUrl(new URL(song.lyricUrl,JBSOU_ORIGIN));
    if (audio.origin !== lyrics.origin || !JBSOU_HOSTS.has(lyrics.hostname) ||
      audio.pathname !== "/api.php" || lyrics.pathname !== "/api.php") return;
    if (!isAudioLink(audio,song.provider,song.id) || single(lyrics,"id") !== song.id ||
        single(lyrics,"type") !== single(audio,"type") || single(lyrics,"get") !== "lrc") return;
    return lyrics;
  } catch { return undefined; }
}

export class JbsouClient {
  readonly #transport: SafeTransport;
  readonly #browserSearch?: typeof searchSitePage;
  readonly #pageResults = new WeakSet<RemoteSong>();
  readonly #resolve: DnsResolver;
  readonly #timeoutMs: number;
  readonly #maxSearchBytes: number;
  readonly #maxDownloadBytes: number;
  #anonymousCookie = "";
  #guestUntil = 0;

  constructor(options: JbsouClientOptions = {}) {
    this.#browserSearch = options.browserSearch ??
      (process.platform === "win32" && !options.transportForTests && !options.transport ? searchSitePage : undefined);
    this.#resolve = options.resolve ?? ((name) => lookup(name, { all: true, verbatim: true }));
    this.#transport = options.transportForTests ?? options.transport ?? createPinnedHttpsTransport();
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#maxSearchBytes = options.maxSearchBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.#maxDownloadBytes = options.maxDownloadBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
  }

  /** True only for the in-memory anonymous site visitor cookie. */
  hasAnonymousCookie(): boolean {
    return this.#anonymousCookie.length > 0;
  }

  async #request(
    value: string | URL,
    kind: {
      method: "GET" | "POST";
      body?: string;
      headers: Record<string, string>;
      maxBytes: number;
      purpose: HttpPurpose;
      signal?: AbortSignal;
    },
  ): Promise<{ response: SafeHttpResponse; finalUrl: URL }> {
    let current = assertSafeHttpsUrl(value);
    const headers = { ...kind.headers };
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
      if (kind.signal?.aborted) throw abortError(kind.signal);
      const host = current.hostname;
      const allowed = JBSOU_HOSTS.has(host) || (kind.purpose === "download" && MEDIA_DOMAINS.some(
        domain => host === domain || host.endsWith("." + domain)));
      if (!allowed) throw new SourceError("unsafe_url", "网站音频跳转地址未受支持。");
      const target = await resolvePublicTarget(current, this.#resolve, kind.signal);
      if (kind.signal?.aborted) throw abortError(kind.signal);
      let response: SafeHttpResponse;
      try {
        response = await this.#transport({
          target,
          method: kind.method,
          headers: {
            "User-Agent": "WhaleSong/0.4.27 (+https://github.com/xueheyezi/whalelife-plugin-whale-song)",
            Accept: "application/json, text/html, audio/*;q=0.9, */*;q=0.1",
            ...headers,
          },
          body: kind.body,
          signal: kind.signal,
          timeoutMs: this.#timeoutMs,
          maxBytes: kind.maxBytes,
          purpose: kind.purpose,
        });
      } catch (error) {
        if (kind.signal?.aborted) throw abortError(kind.signal);
        if (error instanceof SourceError) throw error;
        throw new SourceError("network", "访问网站失败。", { retryable: true, cause: error });
      }
      if (response.body.byteLength > kind.maxBytes) {
        throw new SourceError("file_size", "网站响应超过允许的大小。");
      }
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        if (kind.method !== "GET" || redirects === MAX_REDIRECTS) {
          throw new SourceError("network", "网站重定向次数过多。", { retryable: false });
        }
        const location = redirectLocation(response.headers);
        if (!location) throw new SourceError("invalid_response", "网站重定向缺少目标地址。");
        const previousHostname = current.hostname.toLowerCase();
        try {
          current = assertSafeHttpsUrl(new URL(location, current));
        } catch (error) {
          if (error instanceof SourceError) throw error;
          throw new SourceError("unsafe_url", "网站返回了无效的重定向地址。");
        }
        if (response.status === 303) {
          kind.method = "GET";
          kind.body = undefined;
        }
        if (current.hostname.toLowerCase() !== previousHostname) {
          for (const header of Object.keys(headers)) {
            if (["cookie", "authorization", "proxy-authorization", "referer"].includes(header.toLowerCase())) {
              delete headers[header];
            }
          }
        }
        continue;
      }
      return { response, finalUrl: current };
    }
    throw new SourceError("network", "网站重定向次数过多。");
  }

  async #ensureCookie(signal?: AbortSignal): Promise<void> {
    if (this.#guestUntil > Date.now()) return;
    this.#anonymousCookie = "";
    const { response, finalUrl } = await this.#request(`${JBSOU_ORIGIN}/`, {
      method: "GET",
      headers: { Referer: `${JBSOU_ORIGIN}/` },
      maxBytes: this.#maxSearchBytes,
      purpose: "bootstrap",
      signal,
    });
    if (response.status < 200 || response.status >= 300 || finalUrl.origin !== JBSOU_ORIGIN) {
      throw new SourceError("invalid_response", `煎饼搜首页返回 HTTP ${response.status}。`, {
        retryable: response.status >= 500,
      });
    }
    this.#guestUntil = Date.now() + 5 * 60_000;
    for (const candidate of parseSetCookies(response.headers)) {
      const cookie = safeAnonymousCookie(candidate);
      if (cookie) {
        this.#anonymousCookie = cookie;
        return;
      }
    }
    // A public endpoint may not need a cookie. Never derive one from page scripts.

  }

  async search(
    query: string,
    options: { provider?: MusicProvider; page?: number; signal?: AbortSignal } = {},
  ): Promise<RemoteSong[]> {
    const keyword = query.trim();
    if (!keyword) throw new SourceError("not_found", "请输入想找的歌曲名。");
    if (Array.from(keyword).length > 120) {
      throw new SourceError("not_found", "歌曲搜索词太长。");
    }
    const provider = options.provider ?? "netease";
    const page = options.page ?? 1;
    if (!Number.isInteger(page) || page < 1 || page > 100) {
      throw new SourceError("invalid_response", "搜索页码必须在 1 到 100 之间。");
    }
    if (this.#browserSearch && page === 1) {
      const target = await resolvePublicTarget(JBSOU_ORIGIN, this.#resolve, options.signal);
      const body = await this.#browserSearch({
        origin:JBSOU_ORIGIN,address:target.address,keyword,provider,maxBytes:this.#maxSearchBytes,signal:options.signal,
      });
      return this.#parseSearch(body,provider,page,true);
    }
    await this.#ensureCookie(options.signal);
    const form = new URLSearchParams({
      input: keyword,
      filter: "name",
      type: provider,
      page: String(page),
    }).toString();
    const { response, finalUrl } = await this.#request(`${JBSOU_ORIGIN}/`, {
      method: "POST",
      body: form,
      headers: {
        Accept: "application/json, text/javascript, */*; q=0.01",
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        Referer: `${JBSOU_ORIGIN}/`,
        "X-Requested-With": "XMLHttpRequest",
        ...(this.#anonymousCookie ? { Cookie: this.#anonymousCookie } : {}),
      },
      maxBytes: this.#maxSearchBytes,
      purpose: "search",
      signal: options.signal,
    });
    if (response.status < 200 || response.status >= 300 || finalUrl.origin !== JBSOU_ORIGIN) {
      throw new SourceError("invalid_response", `煎饼搜搜索返回 HTTP ${response.status}。`, {
        retryable: response.status >= 500,
      });
    }
    return this.#parseSearch(response.body,provider,page,false);
  }

  #parseSearch(bytes: Uint8Array,provider: MusicProvider,page: number,fromPage: boolean): RemoteSong[] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(bytes).toString("utf8"));
    } catch (error) {
      throw new SourceError("invalid_response", "煎饼搜搜索没有返回可识别的 JSON。", { cause: error });
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new SourceError("invalid_response", "煎饼搜搜索响应结构无效。");
    }
    const record = parsed as { code?: unknown; data?: unknown };
    if (record.code === 403) {
      this.#anonymousCookie = "";
      this.#guestUntil = 0;
      throw new SourceError("invalid_response", "网站拒绝了请求；请直接在网站查看下载权限。");
    }
    if (record.code !== 200 || !Array.isArray(record.data)) {
      throw new SourceError("invalid_response", "煎饼搜没有返回有效的歌曲列表。");
    }
    const songs: RemoteSong[] = [];
    for (const [sourceIndex, raw] of record.data.slice(0, 100).entries()) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const item = raw as Record<string, unknown>;
      const title = typeof item.name === "string" ? item.name.trim() : "";
      const urlText = typeof item.url === "string" ? item.url.trim() : "";
      const durationSec = optionalDurationSec(item.durationSec ?? item.duration);
      const quality = optionalQuality(item.quality);
      if (!title || !urlText || item.download_allowed === false || item.downloadable === false) continue;
      let downloadUrl: URL;
      try {
        downloadUrl = assertSafeHttpsUrl(new URL(urlText, JBSOU_ORIGIN));
      } catch {
        continue;
      }
      if (!JBSOU_HOSTS.has(downloadUrl.hostname.toLowerCase())) continue;
      const song: RemoteSong = {
        provider,
        id:
          typeof item.songid === "string"
            ? item.songid
            : typeof item.songid === "number"
              ? String(item.songid)
              : `${provider}:${page}:${sourceIndex}`,
        title,
        artist: typeof item.artist === "string" ? item.artist.trim() : "",
        downloadUrl: downloadUrl.href,
        ...(durationSec === undefined ? {} : { durationSec }),
        ...(quality === undefined ? {} : { quality }),
        ...(typeof item.cover === "string" ? { coverUrl: item.cover } : {}),
        ...(typeof item.lrc === "string" ? { lyricUrl: item.lrc } : {}),
        page,
        sourceIndex,
      };
      if (fromPage) {
        if (!isAudioLink(downloadUrl,provider,song.id)) continue;
        this.#pageResults.add(song);
      }
      songs.push(song);
    }
    if (!songs.length) throw new SourceError("not_found", "煎饼搜没有找到这首歌。");
    return songs;
  }

  async probeDuration(song: RemoteSong, options: { signal?: AbortSignal } = {}): Promise<number | undefined> {
    const timeout = AbortSignal.timeout(9000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const { response } = await this.#audioRequest(song, signal, true);
    if (response.status >= 500 || response.status === 408) {
      throw new SourceError("network", "音频头暂时不可用。", { retryable: true });
    }
    const range = /^bytes 0-(\d+)\/(\d+)$/i.exec(responseHeader(response.headers, "content-range") ?? "");
    if (response.status !== 206 || !range || Number(range[1]) + 1 !== response.body.byteLength) return;
    const bytes = Number(range[2]);
    if (bytes < response.body.byteLength || bytes > this.#maxDownloadBytes) return;
    const seconds = headerDuration(Buffer.from(response.body), bytes);
    return seconds && seconds > 0 && seconds <= 86400 ? seconds : undefined;
  }

  async #audioRequest(song: RemoteSong, signal?: AbortSignal, probe = false, limit = this.#maxDownloadBytes) {
    const initial = assertSafeHttpsUrl(song.downloadUrl);
    if (!JBSOU_HOSTS.has(initial.hostname.toLowerCase())) {
      throw new SourceError("unsafe_url", "歌曲下载必须从已适配的煎饼搜域名开始。");
    }
    const fromPage = this.#pageResults.has(song);
    if (fromPage && !isAudioLink(initial,song.provider,song.id)) throw new SourceError("unsafe_url","歌曲链接与搜索结果不一致。");
    if (!fromPage) await this.#ensureCookie(signal);
    return this.#request(initial, {
      method: "GET",
      headers: {
        Referer: `${JBSOU_ORIGIN}/`,
        ...(!fromPage && this.#anonymousCookie ? { Cookie: this.#anonymousCookie } : {}),
        ...(probe ? { Range: "bytes=0-16383" } : {}),
      },
      maxBytes: probe ? 16384 : Math.min(limit,this.#maxDownloadBytes),
      purpose: "download",
      signal,
    });
  }

  async downloadIssuedLyrics(song: RemoteSong, signal?: AbortSignal): Promise<EmbeddedLyrics | undefined> {
    const url = issuedJbsouLyricUrl(song);
    if (!url) return;
    const deadline = AbortSignal.any([AbortSignal.timeout(8_000), ...(signal ? [signal] : [])]);
    try {
      const target = await resolvePublicTarget(url,this.#resolve,deadline);
      deadline.throwIfAborted();
      const response = await this.#transport({
        target, method:"GET", headers:{Accept:"text/plain, application/octet-stream, text/x-lrc",
          "User-Agent":"WhaleSong/0.4.27 (+https://github.com/xueheyezi/whalelife-plugin-whale-song)"},
        signal:deadline, timeoutMs:7000, maxBytes:MAX_ORIGINAL_LRC_BYTES, purpose:"lyrics",
      });
      // A denial, expired link, HTML wrapper, or any redirect is terminal. No cookies or retries.
      if (response.status !== 200 || response.body.byteLength > MAX_ORIGINAL_LRC_BYTES) return;
      const mime = responseHeader(response.headers,"content-type")?.split(";",1)[0].trim().toLowerCase();
      if (mime && !["text/plain","text/x-lrc","application/x-lrc","application/octet-stream","text/html"].includes(mime)) return;
      const text = new TextDecoder("utf-8",{fatal:true}).decode(response.body);
      // A few plain-text download routes label LRC as text/html. Never parse HTML; accept raw LRC lines only.
      if (!text.trimStart().startsWith("[") || text.split(/\r\n?|\n/).some(line=>line.trim() && !line.trimStart().startsWith("["))) return;
      return readOriginalLrc(text);
    } catch { return undefined; }
  }

  async download(song: RemoteSong, options: { signal?: AbortSignal; maxBytes?: number } = {}): Promise<DownloadedAudio> {
    const { response, finalUrl } = await this.#audioRequest(song, options.signal,false,options.maxBytes);
    if (response.status !== 200) {
      throw new SourceError("network", `歌曲下载返回 HTTP ${response.status}。`, {
        retryable: response.status >= 500 || response.status === 429,
      });
    }
    const declared = Number(responseHeader(response.headers, "content-length") ?? 0);
    if (Number.isFinite(declared) && declared > this.#maxDownloadBytes) {
      throw new SourceError("file_size", "歌曲文件超过允许的大小。");
    }
    const bytes = new Uint8Array(response.body);
    if (!bytes.byteLength) throw new SourceError("invalid_response", "下载到的歌曲文件是空的。");
    const detected = detectAudio(bytes, finalUrl.pathname, responseHeader(response.headers, "content-type"));
    if (!detected) {
      throw new SourceError("file_type", "下载到的文件不是受支持的音频，已拒绝保存。");
    }
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    return {
      bytes,
      extension: detected.extension,
      mime: detected.mime,
      sha256,
      sourceUrl: finalUrl.href,
    };
  }
}

function normaliseSearchText(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, "");
}

// Bounded stream estimate for search results only. FFprobe measures saved audio.
function headerDuration(data: Buffer, total: number): number | undefined {
  if (data.length < 26) return;
  if (data.toString("ascii", 0, 4) === "fLaC" && (data[4] & 127) === 0) {
    const info = data.readBigUInt64BE(18);
    return Number(info & 0xfffffffffn) / Number(info >> 44n);
  }
  let start = 0;
  if (data.toString("ascii", 0, 3) === "ID3") {
    const size = data.subarray(6, 10);
    if (size.some(n => n > 127)) return;
    start = 10 + size.reduce((sum, n) => sum * 128 + n, 0);
  }
  if (start + 52 > data.length) return;
  const h = data.readUInt32BE(start);
  const version = (h >>> 19) & 3;
  const sampleIndex = (h >>> 10) & 3;
  if (h >>> 21 !== 2047 || ((h >>> 17) & 3) !== 1 || version === 1 || sampleIndex === 3) return;
  const rate = [44100, 48000, 32000][sampleIndex] / (version === 3 ? 1 : version === 2 ? 2 : 4);
  const mono = ((h >>> 6) & 3) === 3;
  const side = version === 3 ? (mono ? 17 : 32) : (mono ? 9 : 17);
  const offset = start + 4 + side + (h & 0x10000 ? 0 : 2);
  if (["Info", "Xing"].includes(data.toString("ascii", offset, offset + 4))) {
    if (!(data.readUInt32BE(offset + 4) & 1)) return;
    return data.readUInt32BE(offset + 8) * (version === 3 ? 1152 : 576) / rate;
  }
  // Estimate constant bitrate only after verifying consecutive frame headers.
  const rates = version === 3 ? [0,32,40,48,56,64,80,96,112,128,160,192,224,256,320]
    : [0,8,16,24,32,40,48,56,64,80,96,112,128,144,160];
  const kbps = rates[(h >>> 12) & 15];
  if (!kbps) return;
  let pos = start;
  for (let frame = 0; frame < 5; frame++) {
    if (pos + 4 > data.length || data.readUInt32BE(pos) >>> 10 !== h >>> 10) return;
    pos += Math.floor((version === 3 ? 144000 : 72000) * kbps / rate) + ((data[pos + 2] >>> 1) & 1);
  }
  return (total - start) / (125 * kbps);
}

function optionalDurationSec(value: unknown): number | undefined {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim())
        ? Number(value.trim())
        : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 24 * 60 * 60
    ? parsed
    : undefined;
}

function optionalQuality(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const quality = value.trim();
  return quality && quality.length <= 32 && !/[\u0000-\u001f\u007f]/.test(quality)
    ? quality
    : undefined;
}

const liveVariants = /(?:\blive\b|演唱会|现场|翻唱|cover)/iu;
const accompanimentVariants = /(?:伴奏|instrumental|remix|dj版|纯音乐|铃声|试听|片段)/iu;

export function scoreRemoteSong(query: string, song: RemoteSong): number {
  const q = normaliseSearchText(query);
  const title = normaliseSearchText(song.title);
  const artist = normaliseSearchText(song.artist);
  if (!q || !title) return 0;
  let score = 0;
  if (title === q) score += 100;
  else if (title.includes(q)) score += 65;
  else if (q.includes(title) && Array.from(title).length >= 2) score += 45;
  if (q.includes(title) && artist && q.includes(artist)) score += 25;
  for (const token of query
    .normalize("NFKC")
    .toLocaleLowerCase()
    .split(/\s+/u)
    .filter((part) => part.length >= 2)) {
    if (title.includes(token)) score += 8;
    if (artist.includes(token)) score += 4;
  }
  if (liveVariants.test(song.title) && !liveVariants.test(query)) score -= 55;
  if (accompanimentVariants.test(song.title) && !accompanimentVariants.test(query)) score -= 70;
  return score;
}

export function rankRemoteSongs(query: string, songs: readonly RemoteSong[]): RemoteSong[] {
  return songs
    .map((song, order) => ({ song, order, score: scoreRemoteSong(query, song) }))
    .sort((left, right) => right.score - left.score || left.order - right.order)
    .map((item) => item.song);
}

export function detectAudio(
  bytes: Uint8Array,
  pathOrName = "",
  contentType = "",
): { extension: AudioExtension; mime: string } | null {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b.length >= 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WAVE") {
    return { extension: ".wav", mime: "audio/wav" };
  }
  if (b.length >= 4 && b.subarray(0, 4).toString("latin1") === "fLaC") {
    return { extension: ".flac", mime: "audio/flac" };
  }
  if (b.length >= 4 && b.subarray(0, 4).toString("latin1") === "OggS") {
    return { extension: ".ogg", mime: "audio/ogg" };
  }
  if (b.length >= 12 && b.subarray(4, 8).toString("latin1") === "ftyp") {
    return { extension: ".m4a", mime: "audio/mp4" };
  }
  if (
    (b.length >= 3 && b.subarray(0, 3).toString("latin1") === "ID3") ||
    (b.length >= 2 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && (b[1] & 0x06) !== 0)
  ) {
    return { extension: ".mp3", mime: "audio/mpeg" };
  }
  const extension = pathOrName.toLowerCase().match(/\.(aac|flac|m4a|mp3|ogg|opus|wav)$/)?.[0];
  const declared = contentType.split(";", 1)[0].trim().toLowerCase();
  // Extension or a generic audio MIME never overrides the required magic check.
  void extension;
  void declared;
  return null;
}

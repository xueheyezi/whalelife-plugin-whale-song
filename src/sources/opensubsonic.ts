/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { validateEmbeddedLyrics, type EmbeddedLyrics } from "./embedded-lyrics.ts";
import { createPinnedHttpsTransport, resolvePublicTarget, systemDns, trustedOpenSubsonicLoopback,
  type DnsResolver, type SafeTransport, type ResolvedTarget, type HttpPurpose } from "./pinned-https.ts";
import { detectAudio, rankRemoteSongs } from "./remote-media.ts";
import { SourceError, type RemoteSong, type MusicProvider, type DownloadedAudio } from "./types.ts";

export function resolveOpenSubsonicUrl(input: string, trusted = trustedOpenSubsonicLoopback()): URL {
  let url: URL;
  const value = input.trim();
  try { url = new URL(value); } catch { throw new SourceError("unsafe_url","请填写有效的 OpenSubsonic HTTPS 服务地址。"); }
  const loopback = trustedOpenSubsonicLoopback(trusted ?? "") === url.origin && url.hostname === "127.0.0.1";
  if (value.length > 240 || url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      value.includes("\\") || !/^\/(?:[a-z0-9][a-z0-9_.~-]*\/)*[a-z0-9_.~-]*$/i.test(url.pathname) ||
      (!loopback && (url.port || isIP(url.hostname.replace(/^\[|\]$/g,"")) ||
        !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/i.test(url.hostname) ||
        /(?:^|\.)(?:localhost|local|internal|test|invalid|onion|lan|home|arpa)$/i.test(url.hostname)))) {
    throw new SourceError("unsafe_url","请填写有可信证书的 OpenSubsonic HTTPS 服务域名；不能包含账号、参数、片段或任意内网地址。");
  }
  if (/(?:^|\.)(?:jbsou\.cn|gequhai\.com)$/i.test(url.hostname)) {
    throw new SourceError("unsupported_site","该网页不是 OpenSubsonic 服务。可以手动导入有权使用的音频与同名 LRC。");
  }
  if (/\/rest\/?$/i.test(url.pathname)) throw new SourceError("unsupported_site","请填服务首页地址，不要在末尾加 /rest。");
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url;
}

export function readMusicApiKey(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9._~+-]{16,160}$/.test(value.trim())) {
    throw new SourceError("unsupported_site","请输入服务为这个客户端生成的 API Key，不要输入网站账号密码。");
  }
  return value.trim();
}

type Credential = { revision: string; base: string; apiKey: string; lyricExtension?: boolean };
type Entry = Record<string,unknown>;
const clientId = "WhaleSong";
const clientAgent = "WhaleSong/0.4.30";
const apiVersion = "1.16.1";
const JSON_MAX = 512 * 1024;
const LYRIC_MAX = 320 * 1024;
const MAX_DOWNLOAD = 128 * 1024 * 1024;
const endpoints = {
  getOpenSubsonicExtensions: "bootstrap",
  search3: "search", getSong: "search", download: "download", getLyricsBySongId: "lyrics",
} as const satisfies Record<string,HttpPurpose>;
type Route = keyof typeof endpoints;
const record = (value: unknown): Entry | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Entry : undefined;

function clean(value: unknown, size: number): string {
  return typeof value === "string" ? value.replace(/[\x00-\x1f\x7f]/g,"").trim().slice(0,size) : "";
}

function seconds(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 24*3600 ? value : undefined;
}

function trackId(id: unknown): id is string {
  return typeof id === "string" && /^[a-z0-9_.:-]{1,160}$/i.test(id);
}

function readJson(bytes: Uint8Array) {
  try { return record(JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes))) }
  catch { return undefined; }
}

function jsonError(err: unknown): SourceError {
  const num=record(err)?.code;
  if (num === 40 || num === 41 || num === 42 || num === 43 || num === 44) {
    return new SourceError("unsafe_url","音乐库没有接受 API Key。请在主机检查或重新输入；不会自动重试。");
  }
  if (num === 50) return new SourceError("unsafe_url","音乐库未授权此操作（例如没有启用下载）。");
  if (num === 70) return new SourceError("not_found","音乐库没有找到这一首原曲。");
  return new SourceError("invalid_response","音乐库没有返回可用的 OpenSubsonic 数据。");
}

function parseLyrics(obj: Entry, duration?: number): EmbeddedLyrics | undefined {
  const items=record(obj.lyricsList)?.structuredLyrics;
  if (!Array.isArray(items) || items.length > 24) return;
  for (const item of items) {
    const lyr = record(item);
    if (lyr?.synced !== true || (lyr.kind && lyr.kind !== "main") || !Array.isArray(lyr.line) || lyr.line.length > 800) continue;
    const offset=lyr.offset ?? 0;
    if (typeof offset !== "number" || !Number.isFinite(offset) || Math.abs(offset)>15_000) continue;
    const collected = new Map<number,string>();
    let valid=true;
    for (const raw of lyr.line) {
      const line=record(raw);
      const start=line?.start;
      if (typeof start !== "number" || !Number.isInteger(start) || start<0 || typeof line?.value!=="string" || line.value.length > 800) { valid=false; break; }
      // OpenSubsonic applies its LRC offset by subtracting it from line timestamps.
      const ms=Math.max(0,Math.round(start-offset));
      if (duration && line.value.trim() && ms>(duration+3)*1000) { valid=false; break; }
      if (!collected.has(ms)) collected.set(ms,line.value);
      else if (collected.get(ms)!==line.value) {
        const combined=(collected.get(ms) ?? "") + "\n" + line.value;
        if(combined.length>800){valid=false;break;}
        collected.set(ms,combined);
      }
    }
    if (!valid) continue;
    const validated=validateEmbeddedLyrics({
      timed:true, rows:[...collected].sort(([a],[b])=>a-b).map(([ms,text])=>({ms,text})),
    });
    if (validated) return validated;
  }
}

export type OpenSubsonicOptions = {
  resolve?: DnsResolver;
  transportForTests?: SafeTransport;
  /** Operator-only setting: exact TLS loopback origin; not an editable plugin preference. */
  trustedLoopback?: string;
};

export class OpenSubsonicClient {
  #credential?: Credential;
  readonly #trusted?: string;
  readonly #resolve: DnsResolver;
  readonly #transport: SafeTransport;

  constructor(options: OpenSubsonicOptions = {}) {
    this.#trusted = trustedOpenSubsonicLoopback(options.trustedLoopback ?? process.env.WHALE_SONG_OPENSUBSONIC_LOOPBACK_ORIGIN);
    this.#resolve = options.resolve ?? systemDns;
    this.#transport = options.transportForTests ?? createPinnedHttpsTransport(this.#trusted);
  }

  setCredential(revision: string, url: string, key: string): void {
    const base=resolveOpenSubsonicUrl(url,this.#trusted).href;
    this.#credential={revision,base,apiKey:readMusicApiKey(key)};
  }

  canReuseCredential(revision: string, url: string): boolean {
    return this.#credential?.revision===revision && this.#credential.base===url;
  }
  reuseCredential(previous: string, revision: string, url: string): void {
    if (!this.canReuseCredential(previous,url) || !this.#credential) return;
    this.#credential = {...this.#credential,revision};
  }
  clearCredential(): void { this.#credential=undefined; }
  ready(revision: string): boolean { return this.#credential?.revision === revision; }

  #session(revision: string | undefined) {
    if (!revision || this.#credential?.revision !== revision) throw new SourceError("unsupported_site","音频库的 API Key 只保存在当前宿主会话；请在主机页面重新输入。");
    return this.#credential;
  }

  async #get(route: Route, session: Credential, params: Record<string,string>, signal?: AbortSignal, maxBytes = JSON_MAX) {
    signal?.throwIfAborted();
    const url=new URL("rest/"+route,session.base);
    let target: ResolvedTarget;
    if (this.#trusted===url.origin && url.hostname==="127.0.0.1") target={url,address:"127.0.0.1",family:4};
    else target=await resolvePublicTarget(url,this.#resolve,signal);
    // If the operator cleared/replaced credentials while DNS was pending, never send the stale key.
    if (session!==this.#credential) throw new SourceError("unsupported_site","音乐库设置已更改，请重新搜索。");
    const form=new URLSearchParams({v:apiVersion,c:clientId,f:"json",...params});
    if (route!=="getOpenSubsonicExtensions") form.set("apiKey",session.apiKey);
    const body=form.toString();
    const response=await this.#transport({
      target, method:"POST", body, purpose:endpoints[route], signal,maxBytes,
      timeoutMs:route==="download"?55_000:12_000,
      headers:{"Content-Type":"application/x-www-form-urlencoded","Content-Length":String(Buffer.byteLength(body)),
        "User-Agent":clientAgent, "Accept":route==="download"?"audio/*,application/octet-stream":"application/json"},
    });
    if (session!==this.#credential) throw new SourceError("unsupported_site","音乐库设置已更改，请重新搜索。");
    const status=response.status;
    if (status>=300 && status<400) throw new SourceError("unsafe_url","音乐库返回了重定向；不会向其他地址发送 API Key。请填写正确的 HTTPS 服务地址。");
    if (status===401 || status===403) throw new SourceError("unsafe_url","音乐库拒绝了请求（HTTP "+status+"）。");
    // Only explicit temporary gateway statuses are eligible for a different
    // authorized library search. Authentication, policy, TLS and rate limits
    // are never a reason to send the user's search to another service.
    if (route === "search3" && [502, 503, 504].includes(status)) {
      throw new SourceError("search_unavailable","主音乐库暂时不可用（HTTP "+status+"）。");
    }
    if (status!==200) throw new SourceError("network","音乐库请求未成功（HTTP "+status+"）。");
    return response;
  }

  async #json(route: Exclude<Route,"download">, session: Credential, params: Record<string,string>, signal?: AbortSignal, max?: number) {
    const res=await this.#get(route,session,params,signal,max);
    const envelope=record(readJson(res.body)?.["subsonic-response"]);
    if (envelope?.status==="failed") throw jsonError(envelope.error);
    if (envelope?.status!=="ok") throw new SourceError("invalid_response","此地址没有返回受支持的 OpenSubsonic 数据。");
    return envelope;
  }

  async search(query: string, opts: {provider?: MusicProvider; signal?: AbortSignal; revision?: string}): Promise<RemoteSong[]> {
    const session=this.#session(opts.revision);
    const text=query.trim();
    if (!text || Array.from(text).length>120 || /[\x00-\x1f\x7f]/.test(text)) throw new SourceError("not_found","请输入有效的曲名或歌手。");
    const data=await this.#json("search3",session,{query:text,artistCount:"0",albumCount:"0",songCount:"30"},opts.signal);
    const result = record(data.searchResult3);
    if (!result || (result.song !== undefined && !Array.isArray(result.song))) {
      throw new SourceError("invalid_response","音乐库搜索响应缺少有效结果。");
    }
    const rows = result.song ?? [];
    if (!rows.length) return []; // Successful, structurally valid search.
    if (session.lyricExtension===undefined) {
      try {
        const ext=(await this.#json("getOpenSubsonicExtensions",session,{},opts.signal)).openSubsonicExtensions;
        session.lyricExtension=Array.isArray(ext) && ext.some(item=>record(item)?.name==="songLyrics");
      } catch { if (opts.signal?.aborted) opts.signal.throwIfAborted(); }
    }
    const songs: RemoteSong[]=[];
    const seen=new Set<string>();
    for (const raw of rows.slice(0,30)) {
      const row=record(raw);
      const id=row?.id;
      const title=clean(row?.title,160);
      if (!row || !trackId(id) || !title || seen.has(id) || row.isVideo===true || row.type==="video" || row.isDir===true) continue;
      seen.add(id);
      const durationSec=seconds(row.duration);
      songs.push({provider:"opensubsonic",id,title,artist:clean(row.artist,100),downloadUrl:"",page:1,
        sourceIndex:songs.length,durationSec,quality:clean(row.suffix,12).toUpperCase() || undefined,
        ...(session.lyricExtension ? {mayHaveCompanion:true as const} : {}),
      });
    }
    if (!songs.length) throw new SourceError("invalid_response","音乐库未返回可用曲目，无法确认搜索结果。");
    return rankRemoteSongs(text,songs);
  }

  async download(song: RemoteSong, opts: {signal?: AbortSignal; revision?: string; maxBytes?: number}): Promise<DownloadedAudio> {
    const session=this.#session(opts.revision);
    this.#track(song);
    const {body}=await this.#get("download",session,{id:song.id},opts.signal,Math.min(opts.maxBytes ?? MAX_DOWNLOAD,MAX_DOWNLOAD));
    const media=detectAudio(Buffer.from(body.subarray(0,4096)),"",undefined);
    if (!media) {
      const response=record(readJson(body.subarray(0,JSON_MAX))?.["subsonic-response"]);
      if (response?.status==="failed") throw jsonError(response.error);
      throw new SourceError("file_type","音乐库没有返回能识别的音频文件。");
    }
    return {...media,bytes:body,sourceUrl:session.base,sha256:createHash("sha256").update(body).digest("hex")};
  }

  async probeDuration(song: RemoteSong, opts: {signal?: AbortSignal; revision?: string}) {
    const session=this.#session(opts.revision);
    this.#track(song);
    const row=record((await this.#json("getSong",session,{id:song.id},opts.signal)).song);
    return row?.id===song.id ? seconds(row?.duration) : undefined;
  }

  async downloadIssuedLyrics(song: RemoteSong, signal?: AbortSignal, revision?: string) {
    const session=this.#session(revision);
    this.#track(song);
    if (!song.mayHaveCompanion) return;
    return parseLyrics(await this.#json("getLyricsBySongId",session,{id:song.id},signal,LYRIC_MAX),song.durationSec);
  }

  #track(song: RemoteSong) {
    if (song.provider!=="opensubsonic" || !trackId(song.id)) throw new SourceError("unsupported_site","请重新搜索并选择此音乐库的原曲。");
  }
}


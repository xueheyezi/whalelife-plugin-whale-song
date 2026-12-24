/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { readOriginalLrc, MAX_ORIGINAL_LRC_BYTES } from "./attached-lyrics.ts";
import { detectAudio, rankRemoteSongs } from "./remote-media.ts";
import { createPinnedHttpsTransport, resolvePublicTarget, systemDns, trustedOpenSubsonicLoopback,
  type DnsResolver, type SafeTransport, type ResolvedTarget, type HttpPurpose } from "./pinned-https.ts";
import { SourceError, type RemoteSong, type MusicProvider, type DownloadedAudio } from "./types.ts";

type Method = "GET" | "POST";
type Fields = { id:string; title:string; artist:string; durationSec?:string; downloadAllowed:string; lyricsAvailable?:string };
type Search = { method:Method; bodyEncoding?:"form"|"json"; path:string; queryParam:string; artistParam?:string; itemsPointer:string; fields:Fields };
type ById = { method:Method; bodyEncoding?:"form"|"json"; path:string; idParam?:string };
type Lyrics = ById & ({ format:"lrc" } | { format:"json-lrc"; textPointer:string });

/** A declarative, versioned contract for a user-authorized documented API. No code, redirects, or response URLs. */
export type JsonApiProfile = { version:1; name:string; documentationUrl:string; auth:"none"|"bearer"; search:Search; download:ById; lyrics?:Lyrics };

const jsonMax = 512 * 1024;
const downloadMax = 128 * 1024 * 1024;
const maxRows = 200;
const maxIssued = 30;
const ttlMs = 5 * 60_000;
const domainPattern=/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/i;
const internalTld=/(?:^|\.)(?:localhost|local|internal|test|invalid|onion|lan|home|arpa)$/i;
const forbiddenWebsites=/(?:^|\.)(?:jbsou\.cn|gequhai\.com|music\.163\.com|y\.qq\.com)$/i;
const control=/[\u0000-\u001f\u007f-\u009f]/u;
const dangerousKeys=new Set(["__proto__","constructor","prototype"]);
const profileError=()=>new SourceError("unsupported_site","JSON 音乐库的接口配置无效，请按已授权的官方 API 文档检查配置。");
const responseError=()=>new SourceError("invalid_response","音乐库没有返回可验证、可下载的曲目数据。");
const sessionError=()=>new SourceError("unsupported_site","音乐库会话或接口配置已变更，请在主机页面重新确认并搜索。");

type Entry=Record<string,unknown>;
function record(v:unknown):Entry|undefined {
  if (!v || typeof v!=="object" || Array.isArray(v)) return;
  if (Object.getPrototypeOf(v)!==Object.prototype && Object.getPrototypeOf(v)!==null) return;
  return v as Entry;
}
function shape(raw:unknown, keys:readonly string[]):Entry {
  const obj=record(raw);
  if (!obj || Reflect.ownKeys(obj).some(k=>typeof k!=="string" || !keys.includes(k) ||
    !Object.hasOwn(Object.getOwnPropertyDescriptor(obj,k)??{},"value"))) throw profileError();
  return obj;
}
function token(v:unknown,max:number):string {
  if(typeof v!=="string" || control.test(v) || !v.trim() || Array.from(v.trim()).length>max) throw profileError();
  return v.trim();
}
function method(v:unknown):Method {if(v!=="GET"&&v!=="POST") throw profileError();return v}
function bodyEncoding(v:unknown,m:Method) {
  if(v===undefined)return;
  if(m!=="POST"||(v!=="form"&&v!=="json"))throw profileError();
  return v;
}
function param(v:unknown):string {
  if(typeof v!=="string" || !/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(v)||dangerousKeys.has(v)) throw profileError();
  return v;
}
function pointer(v:unknown, root=false):string {
  if(typeof v!=="string"||v.length>256||control.test(v)||(!v&&!root)|| (v&&!v.startsWith("/"))) throw profileError();
  if (!v) return v;
  const segments=v.slice(1).split("/");
  if(segments.length>12 || segments.some(s=>!s || s.length>80 || /~(?![01])/.test(s) ||
    dangerousKeys.has(s.replace(/~1/g,"/").replace(/~0/g,"~")))) throw profileError();
  return v;
}
function path(v:unknown, allowId=false):string {
  if(typeof v!=="string" || v.length>180 || !v.startsWith("/") || v==="/" || v.endsWith("/")) throw profileError();
  const segments=v.slice(1).split("/");
  let templates=0;
  if(segments.length>12 || segments.some(s=>{
    if(s==="{id}" && allowId){templates++;return false;}
    return !/^[A-Za-z0-9_.~-]{1,60}$/.test(s)||s==="."||s==="..";
  }) || templates>1) throw profileError();
  return v;
}
function byId(raw:unknown, extras:readonly string[]=[]):ById {
  const p=shape(raw,["method","bodyEncoding","path","idParam",...extras]);
  const endpoint=path(p.path,true);
  const usesTemplate=endpoint.split("/").includes("{id}");
  if (usesTemplate && p.idParam!==undefined || !usesTemplate && p.idParam===undefined) throw profileError();
  const m=method(p.method),encoding=bodyEncoding(p.bodyEncoding,m);
  return {method:m,...(encoding?{bodyEncoding:encoding}:{}),path:endpoint,...(!usesTemplate ? {idParam:param(p.idParam)} : {})};
}
function publicHost(host:string) {
  return !isIP(host.replace(/^\[|\]$/g,"")) && domainPattern.test(host) && !internalTld.test(host);
}
function documentation(raw:unknown) {
  const text=token(raw,500);
  if(/[\\\s]/u.test(text))throw profileError();
  let url:URL;
  try{url=new URL(text)}catch{throw profileError()}
  if(url.protocol!=="https:"||url.username||url.password||url.port||url.search||!publicHost(url.hostname)||
    forbiddenWebsites.test(url.hostname)|| (url.hash&&!/^#[A-Za-z0-9_.~%-]{1,160}$/.test(url.hash))) throw profileError();
  return url.href;
}

/** The API address is a fixed HTTPS origin. The only exception is a host operator's exact scoped TLS test origin. */
export function resolveJsonApiUrl(input:string, trusted = process.env.WHALE_SONG_JSON_API_LOOPBACK_ORIGIN):URL {
  const value=typeof input==="string"?input.trim():"";
  let url:URL;
  try{url=new URL(value)}catch{throw new SourceError("unsafe_url","请填写有效的 JSON API HTTPS 服务地址。")}
  const loopback=trustedOpenSubsonicLoopback(trusted??"")===url.origin && url.hostname==="127.0.0.1";
  if(!value||value.length>240||/[\\\s]/u.test(value)||url.protocol!=="https:"||url.username||url.password||
      url.search||url.hash||url.pathname!=="/"||(!loopback&&(url.port||!publicHost(url.hostname)))) {
    throw new SourceError("unsafe_url","请填写 JSON API 的 HTTPS 服务 origin，不含账号、端口、路径或参数。");
  }
  if (forbiddenWebsites.test(url.hostname)) throw new SourceError("unsupported_site","普通音乐网站不支持自动访问，请手动导入有权使用的音频与同名 LRC。");
  return url;
}

export function parseJsonApiProfile(raw:unknown):JsonApiProfile {
  if (typeof raw === "string") {
    if (Buffer.byteLength(raw,"utf8")>16*1024) throw profileError();
    try { raw=JSON.parse(raw); } catch { throw profileError(); }
  }
  const obj=shape(raw,["version","name","documentationUrl","auth","search","download","lyrics"]);
  if(obj.version!==1 || (obj.auth!=="none"&&obj.auth!=="bearer")) throw profileError();
  const search=shape(obj.search,["method","bodyEncoding","path","queryParam","artistParam","itemsPointer","fields"]);
  const fields=shape(search.fields,["id","title","artist","durationSec","downloadAllowed","lyricsAvailable"]);
  const queryParam=param(search.queryParam);
  const artistParam=search.artistParam===undefined?undefined:param(search.artistParam);
  if(artistParam===queryParam) throw profileError();
  const normalizedFields:Fields={id:pointer(fields.id),title:pointer(fields.title),artist:pointer(fields.artist),
    downloadAllowed:pointer(fields.downloadAllowed),
    ...(fields.durationSec!==undefined?{durationSec:pointer(fields.durationSec)}:{}),
    ...(fields.lyricsAvailable!==undefined?{lyricsAvailable:pointer(fields.lyricsAvailable)}:{})};
  if(new Set(Object.values(normalizedFields)).size!==Object.keys(normalizedFields).length)throw profileError();
  let lyrics:Lyrics|undefined;
  if(obj.lyrics!==undefined) {
    const l=shape(obj.lyrics,["method","bodyEncoding","path","idParam","format","textPointer"]);
    const endpoint=byId(l,["format","textPointer"]);
    if(l.format==="lrc"&&l.textPointer===undefined)lyrics={...endpoint,format:"lrc"};
    else if(l.format==="json-lrc"&&l.textPointer!==undefined)lyrics={...endpoint,format:"json-lrc",textPointer:pointer(l.textPointer,true)};
    else throw profileError();
  }
  const m=method(search.method),encoding=bodyEncoding(search.bodyEncoding,m);
  return {version:1,name:token(obj.name,80),documentationUrl:documentation(obj.documentationUrl),auth:obj.auth,
    search:{method:m,...(encoding?{bodyEncoding:encoding}:{}),path:path(search.path),queryParam,
      ...(artistParam!==undefined?{artistParam}:{}),itemsPointer:pointer(search.itemsPointer,true),fields:normalizedFields},
    download:byId(obj.download),...(lyrics?{lyrics}:{})};
}

export function readJsonApiKey(raw:unknown):string {
  if(typeof raw!=="string"||raw.length<16||raw.length>512||!/^[A-Za-z0-9._~+\/-]+={0,2}$/.test(raw)) {
    throw new SourceError("unsupported_site","请输入为此已授权 JSON 音乐库生成的 Bearer Token（16–512 个有效字符）。");
  }
  return raw;
}

function at(root:unknown,p:string):unknown {
  if(!p)return root;
  let value=root;
  for(const token of p.slice(1).split("/")) {
    const key=token.replace(/~1/g,"/").replace(/~0/g,"~");
    if(dangerousKeys.has(key)||!value||typeof value!=="object"||!Object.hasOwn(value,key))return;
    value=(value as Record<string,unknown>)[key];
  }
  return value;
}
// A provider might return a structured failure with HTTP 200. Do not allow
// apparent empty rows to turn such an explicit denial into cross-source fallback.
function explicitFailure(value:unknown):boolean {
  const obj=record(value);
  if(!obj)return false;
  const error=obj.error,errors=obj.errors,status=obj.status;
  // Common JSON APIs express denial/failure via a code even with HTTP 200.
  // Unknown codes are not evidence of a successful result and never permit fallback.
  const validCode=(v:unknown)=>v===undefined||v===null||v===0||v===200||
    (typeof v==="string" && /^(?:0|200|ok|success)$/i.test(v.trim()));
  return obj.ok===false || obj.success===false || !validCode(obj.code) || !validCode(obj.errorCode) ||
    (error!==false&&error!==0&&error!==""&&error!==null&&error!==undefined) ||
    (Array.isArray(errors)?errors.length>0:errors!==false&&errors!==0&&errors!==""&&errors!==null&&errors!==undefined) ||
    (typeof status==="string"&&/^(?:error|failed|failure|denied|unauthorized|forbidden|rate[_ -]?limited|[45]\d\d)$/i.test(status)) ||
    (typeof status==="number"&&status>=400&&status<=599);
}
function rowsAt(root:unknown,p:string):unknown {
  if(explicitFailure(root))throw responseError();
  if(!p)return root;
  let value=root;
  for(const token of p.slice(1).split("/")){
    const key=token.replace(/~1/g,"/").replace(/~0/g,"~");
    if(!value||typeof value!=="object"||!Object.hasOwn(value,key))return;
    value=(value as Record<string,unknown>)[key];
    if(explicitFailure(value))throw responseError();
  }
  return value;
}
function decode(bytes:Uint8Array):string|undefined {
  try{return new TextDecoder("utf-8",{fatal:true}).decode(bytes)}catch{return}
}
function json(bytes:Uint8Array):unknown {
  const text=decode(bytes);
  if(text===undefined)throw responseError();
  try{return JSON.parse(text)}catch{throw responseError()}
}
function display(raw:unknown,max:number,required=false):string {
  if(typeof raw!=="string"||control.test(raw)||Array.from(raw).length>max|| (required&&!raw.trim()))throw responseError();
  return raw.trim();
}
function trackId(raw:unknown):string {
  const id=typeof raw==="number" && Number.isSafeInteger(raw)&&raw>=0?String(raw):raw;
  if(typeof id!=="string"||!/^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,159}$/.test(id))throw responseError();
  return id;
}
function durationValue(raw:unknown):number|undefined {
  if(raw===undefined||raw===null)return;
  if(typeof raw!=="number"||!Number.isFinite(raw)||raw<=0||raw>24*3600)throw responseError();
  return raw;
}
function searchText(input:string,max:number):string {
  if(typeof input!=="string"||control.test(input)||!input.trim()||Array.from(input.trim()).length>max)
    throw new SourceError("not_found","请输入有效的歌名或歌手。");
  return input.trim();
}
type Issued={id:string;duration?:number;lyrics:boolean;expires:number};
type Credential={revision:string;base:string;key?:string;profile:JsonApiProfile;fingerprint:string;abort:AbortController;issued:WeakMap<RemoteSong,Issued>};
export type JsonApiOptions={resolve?:DnsResolver;transportForTests?:SafeTransport;trustedLoopback?:string};

export class JsonApiClient {
  #credential?:Credential;
  readonly #trusted?:string;
  readonly #resolve:DnsResolver;
  readonly #transport:SafeTransport;
  constructor(options:JsonApiOptions={}) {
    this.#trusted=trustedOpenSubsonicLoopback(options.trustedLoopback??process.env.WHALE_SONG_JSON_API_LOOPBACK_ORIGIN??"");
    this.#resolve=options.resolve??systemDns;
    this.#transport=options.transportForTests??createPinnedHttpsTransport(this.#trusted);
  }
  setCredential(revision:string,url:string,key:string|undefined,profile:unknown):void {
    const base=resolveJsonApiUrl(url,this.#trusted??"").href;
    const parsed=parseJsonApiProfile(profile);
    const secret=parsed.auth==="bearer"?readJsonApiKey(key):undefined;
    if(parsed.auth==="none" && key!==undefined && key!=="")throw profileError();
    if(typeof revision!=="string"||!revision||revision.length>160||control.test(revision))throw profileError();
    const previous=this.#credential;
    this.#credential={revision,base,key:secret,profile:parsed,fingerprint:JSON.stringify(parsed),
      abort:new AbortController(),issued:new WeakMap()};
    previous?.abort.abort();
  }
  canReuseCredential(previous:string,url:string,profile:unknown):boolean {
    try{return this.#credential?.revision===previous &&
      this.#credential.base===resolveJsonApiUrl(url,this.#trusted??"").href &&
      this.#credential.fingerprint===JSON.stringify(parseJsonApiProfile(profile))}catch{return false}
  }
  reuseCredential(previous:string,revision:string,url:string,profile:unknown):void {
    if(!this.canReuseCredential(previous,url,profile)||!this.#credential)throw sessionError();
    this.setCredential(revision,url,this.#credential.key,profile);
  }
  clearCredential():void {
    const previous=this.#credential;
    this.#credential=undefined;
    previous?.abort.abort();
  }
  ready(revision:string):boolean {return this.#credential?.revision===revision && !this.#credential.abort.signal.aborted}
  #session(revision?:string) {
    const session=this.#credential;
    if(!revision||session?.revision!==revision||session.abort.signal.aborted)throw sessionError();
    return session;
  }
  #check(session:Credential) {
    if(this.#credential!==session||session.abort.signal.aborted)throw sessionError();
  }
  #track(song:RemoteSong,session:Credential):Issued {
    const issued=session.issued.get(song);
    if(!issued||issued.id!==song.id||song.provider!=="json-api"||issued.expires<Date.now())throw sessionError();
    return issued;
  }
  async #request(session:Credential,endpoint:{method:Method;bodyEncoding?:"form"|"json";path:string},params:Record<string,string>,purpose:HttpPurpose,
      signal:AbortSignal|undefined,maxBytes:number) {
    this.#check(session);
    const combined=signal?AbortSignal.any([session.abort.signal,signal]):session.abort.signal;
    try {
      combined.throwIfAborted();
      const url=new URL(endpoint.path,session.base);
      if(url.origin!==new URL(session.base).origin||url.protocol!=="https:")throw sessionError();
      const form=new URLSearchParams(params).toString();
      const body=endpoint.method==="POST"?(endpoint.bodyEncoding==="json"?JSON.stringify(params):form):undefined;
      if(endpoint.method==="GET"&&form)url.search=form;
      const target:ResolvedTarget=this.#trusted===url.origin && url.hostname==="127.0.0.1"
        ? {url,address:"127.0.0.1",family:4}:await resolvePublicTarget(url,this.#resolve,combined);
      this.#check(session);
      combined.throwIfAborted();
      const result=await this.#transport({target,method:endpoint.method,body,purpose,signal:combined,
        timeoutMs:purpose==="download"?55_000:12_000,maxBytes,
        headers:{"User-Agent":"WhaleSong/0.4.30",
          Accept:purpose==="download"?"audio/*,application/octet-stream":purpose==="lyrics"?"text/plain,application/json,*/*":"application/json",
          ...(session.key?{Authorization:"Bearer "+session.key}:{}),
          ...(body!==undefined?{"Content-Type":endpoint.bodyEncoding==="json"?"application/json":"application/x-www-form-urlencoded","Content-Length":String(Buffer.byteLength(body))}:{})}});
      this.#check(session);
      combined.throwIfAborted();
      if(result.status>=300&&result.status<400)throw new SourceError("unsafe_url","音乐库返回了重定向；不会向其他地址发送凭据。");
      if([401,403].includes(result.status))throw new SourceError("unsafe_url","音乐库拒绝了 API 请求。");
      if(purpose==="search"&&[502,503,504].includes(result.status))
        throw new SourceError("search_unavailable","音乐库暂时不可用（HTTP "+result.status+"）。");
      if(result.status!==200)throw new SourceError("network","音乐库请求未成功（HTTP "+result.status+"）。");
      if(result.body.byteLength>maxBytes)throw new SourceError("file_size","音乐库响应超过允许的大小。");
      return result;
    } catch(error) {
      this.#check(session);
      if(combined.aborted)throw new SourceError("cancelled","音乐库请求已取消。");
      // Do not return lower-level network causes, which may contain local routing details.
      if(error instanceof SourceError)throw new SourceError(error.code,error.message,{retryable:error.retryable});
      throw new SourceError("network","无法使用宿主网络设置访问音乐库。");
    }
  }
  #endpoint(route:ById,issued:Issued) {
    if(route.idParam!==undefined)return {endpoint:route,params:{[route.idParam]:issued.id}};
    return {endpoint:{...route,path:route.path.replace("{id}",encodeURIComponent(issued.id))},params:{}};
  }
  async search(query:string,opts:{provider?:MusicProvider;signal?:AbortSignal;revision?:string;artist?:string}):Promise<RemoteSong[]> {
    const session=this.#session(opts.revision), text=searchText(query,120);
    const artist=opts.artist===undefined?undefined:searchText(opts.artist,120);
    const search=session.profile.search;
    const params:Record<string,string>={[search.queryParam]:text};
    if(artist&&search.artistParam)params[search.artistParam]=artist;
    const response=await this.#request(session,search,params,"search",opts.signal,jsonMax);
    const rows=rowsAt(json(response.body),search.itemsPointer);
    if(!Array.isArray(rows)||rows.length>maxRows)throw responseError();
    // Only an explicitly successful, well-shaped empty result allows a different authorized source.
    if(rows.length===0)return [];
    const songs:RemoteSong[]=[];
    const seen=new Set<string>();
    const fields=search.fields;
    for(const row of rows) {
      if(!record(row) || explicitFailure(row))throw responseError();
      const id=trackId(at(row,fields.id));
      const title=display(at(row,fields.title),160,true);
      const artistName=display(at(row,fields.artist),100);
      const allowed=at(row,fields.downloadAllowed);
      if(typeof allowed!=="boolean"||seen.has(id))throw responseError();
      seen.add(id);
      const durationSec=fields.durationSec ? durationValue(at(row,fields.durationSec)) : undefined;
      const lyricFlag=fields.lyricsAvailable ? at(row,fields.lyricsAvailable) : undefined;
      if(lyricFlag!==undefined&&typeof lyricFlag!=="boolean")throw responseError();
      if(!allowed)continue;
      const mayHaveCompanion=Boolean(session.profile.lyrics&&lyricFlag!==false);
      const song:RemoteSong=Object.freeze({provider:"json-api",id,title,artist:artistName,downloadUrl:"",page:1,
        sourceIndex:songs.length,...(durationSec!==undefined?{durationSec}:{}),
        ...(mayHaveCompanion?{mayHaveCompanion:true as const}:{})});
      session.issued.set(song,{id,duration:durationSec,lyrics:mayHaveCompanion,expires:Date.now()+ttlMs});
      songs.push(song);
    }
    if(!songs.length)throw responseError();
    return rankRemoteSongs(artist ? text+" "+artist : text,songs).slice(0,maxIssued);
  }
  async download(song:RemoteSong,opts:{signal?:AbortSignal;revision?:string;maxBytes?:number}):Promise<DownloadedAudio> {
    const session=this.#session(opts.revision),issued=this.#track(song,session);
    const limit=opts.maxBytes??downloadMax;
    if(!Number.isFinite(limit)||limit<1)throw new SourceError("file_size","音乐库下载大小配置无效。");
    const {endpoint,params}=this.#endpoint(session.profile.download,issued);
    const {body}=await this.#request(session,endpoint,params,"download",opts.signal,Math.min(Math.floor(limit),downloadMax));
    const media=detectAudio(body.subarray(0,4096));
    if(!media)throw new SourceError("file_type","音乐库没有返回可识别的音频文件。");
    return {...media,bytes:body,sourceUrl:session.base,sha256:createHash("sha256").update(body).digest("hex")};
  }
  async probeDuration(song:RemoteSong,opts:{signal?:AbortSignal;revision?:string}) {
    opts.signal?.throwIfAborted();
    return this.#track(song,this.#session(opts.revision)).duration;
  }
  async downloadIssuedLyrics(song:RemoteSong,signal?:AbortSignal,revision?:string) {
    const session=this.#session(revision),issued=this.#track(song,session);
    const route=session.profile.lyrics;
    if(!route||!issued.lyrics)return;
    const {endpoint,params}=this.#endpoint(route,issued);
    const maxBytes=route.format==="lrc"?MAX_ORIGINAL_LRC_BYTES:jsonMax;
    const {body}=await this.#request(session,endpoint,params,"lyrics",signal,maxBytes);
    const raw=route.format==="lrc"?decode(body):rowsAt(json(body),route.textPointer);
    const parsed=readOriginalLrc(raw);
    if(!parsed)return;
    if(issued.duration!==undefined && parsed.rows.some(row=>row.text.trim() && Number(row.ms)>(issued.duration!+3)*1000))return;
    return parsed;
  }
}

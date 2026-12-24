/*! Copyright (c) 2026 Whale Song contributors. SPDX-License-Identifier: AGPL-3.0-only */
import { createHash, randomUUID } from "node:crypto";
import { parse, type DefaultTreeAdapterMap } from "parse5";
import { MAX_ORIGINAL_LRC_BYTES, readOriginalLrc } from "./attached-lyrics.ts";
import type { EmbeddedLyrics } from "./embedded-lyrics.ts";
import { websiteUrl } from "./configured-site.ts";
import { GequhaiCooldown, fetchGequhai, isGequhaiSite } from "./gequhai.ts";
import { JBSOU_ORIGIN, JbsouClient, issuedJbsouLyricUrl } from "./jbsou.ts";
import { canonicalNamedSearch } from "./named-song.ts";
import { detectAudio, rankRemoteSongs } from "./remote-media.ts";
import { assertSafeHttpsUrl, createPinnedHttpsTransport, resolvePublicTarget, systemDns,
  type DnsResolver, type HttpPurpose, type SafeTransport } from "./pinned-https.ts";
import { SourceError, type RemoteSong, type DownloadedAudio } from "./types.ts";
import type { SearchPlatform } from "../core/model.ts";

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];
const audioExt = /\.(mp3|wav|ogg|flac|m4a|opus|aac)$/i;
const attr = (e:Element, key:string) => e.attrs.find(a=>a.name===key)?.value ?? "";
const error = (message:string) => new SourceError("invalid_response",message);

// Parse inert HTML. No third-party scripts, forms or HTML enter the studio.
function elements(node:Node): Element[] {
  const queue=[node], out:Element[]=[];
  let visited=0;
  while(queue.length) {
    if (++visited>30000) throw error("页面过于复杂，无法识别歌曲。");
    const next=queue.pop()!;
    if ("tagName" in next) {
      if (["script","style","template","noscript","iframe","svg"].includes(next.tagName)) continue;
      out.push(next);
    }
    if ("childNodes" in next) for(let i=next.childNodes.length-1;i>=0;i--) queue.push(next.childNodes[i]);
  }
  return out;
}
function text(node:Node,depth=0):string {
  if(depth>12) return "";
  if ("value" in node && node.nodeName==="#text") return node.value;
  if ("tagName" in node && ["script","style","template"].includes(node.tagName)) return "";
  if ("tagName" in node && node.tagName==="br") return "\n";
  return "childNodes" in node ? node.childNodes.map(n=>text(n,depth+1)).join("") : "";
}
const label=(node:Node)=>text(node).trim().replace(/\s+/g," ").slice(0,160);
function link(home:URL,href:string) {
  if(!href || href.startsWith("#") || href.length>2048) return;
  try {
    const url=assertSafeHttpsUrl(new URL(href,home));
    if(url.origin===home.origin) return url;
  } catch { /* Ignore non-web links, inline actions and links to other sites. */ }
}
function searchAddress(home:URL,html:string,query:string) {
  if(isGequhaiSite(home)) {
    const url=new URL("/search",home); url.searchParams.set("s",query); return url;
  }
  const nodes=elements(parse(html));
  for(const form of nodes.filter(n=>n.tagName==="form").slice(0,30)) {
    if ((attr(form,"method")||"get").toLowerCase()!=="get") continue;
    const action=link(home,attr(form,"action")||home.href);
    if(!action) continue;
    const fields=elements(form).filter(n=>n.tagName==="input");
    if(fields.some(f=>/^password$/i.test(attr(f,"type")))) continue;
    const input=fields.find(f=>/^search$/i.test(attr(f,"type")) && /^[a-z0-9_-]{1,50}$/i.test(attr(f,"name"))) ??
      fields.find(f=>/^(text|)$/i.test(attr(f,"type")) &&
      /^(q|s|query|search|searchword|search_query|keyword|keywords|wd|word|key|music|song|name)$/i.test(attr(f,"name")));
    if(!input) continue;
    for(const f of fields) {
      if(attr(f,"type")==="hidden" && /^(type|cat|category|post_type|filter|mod|action)$/i.test(attr(f,"name")) &&
          /^[a-z0-9_-]{1,50}$/i.test(attr(f,"value"))) action.searchParams.set(attr(f,"name"),attr(f,"value"));
    }
    action.searchParams.set(attr(input,"name"),query);
    return action;
  }
  // A public example search link also describes the site's search format.
  for(const anchor of nodes.filter(n=>n.tagName==="a")) {
    const url=link(home,attr(anchor,"href"));
    if(!url || !/\/search\/?$/i.test(url.pathname)) continue;
    const field=[...url.searchParams.keys()].find(k=>/^(s|q|keyword|query)$/i.test(k));
    if(field){url.search="";url.searchParams.set(field,query);return url;}
  }
  throw error("没有识别到公开搜索框。此站可能需要登录或使用动态搜索，请在原站搜索后导入。");
}

function isDownload(a:Element,url:URL) {
  return audioExt.test(url.pathname) || (!/歌词|lrc|lyric/i.test(label(a)+" "+url.pathname) &&
    (a.attrs.some(t=>t.name==="download") || /^(下载(歌曲|音频|音乐|原曲|MP3)?|download( mp3)?)$/i.test(label(a))));
}
function lrcLink(nodes:Element[],base:URL) {
  const matches=new Set(nodes.filter(n=>n.tagName==="a").map(a=>link(base,attr(a,"href")))
    .filter(u=>u && /\.lrc$/i.test(u.pathname)).map(u=>u!.href));
  return matches.size===1 ? [...matches][0] : undefined;
}
function parseResults(base:URL,html:string) {
  const songs:RemoteSong[]=[], seen=new Set<string>();
  for(const a of elements(parse(html)).filter(e=>e.tagName==="a").slice(0,1000)) {
    const url=link(base,attr(a,"href"));
    if(!url || seen.has(url.href)) continue;
    const gequhai=isGequhaiSite(base);
    const direct=!gequhai && isDownload(a,url);
    if(gequhai ? !/^\/play\/\d+\/?$/.test(url.pathname)
      : !direct && !/\/(play|music|mp3|song|track|audio|listen|detail)(\/[^/]+|\.php$|\.html?$)/i.test(url.pathname)) continue;
    let row:Element|undefined;
    for(let parent=a.parentNode,d=0;parent && d<5 && "tagName" in parent;parent=parent.parentNode,d++) {
      if(["li","tr","article"].includes(parent.tagName) || /(?:^|\s)(song|track|music|result)(-item|-row)?(?:$|\s)/.test(attr(parent,"class"))){row=parent;break;}
    }
    if(gequhai && row?.tagName!=="tr") continue;
    const children=row ? elements(row) : [];
    const cells=children.filter(n=>n.tagName==="td");
    const titleNode=children.find(n=>/(?:^|\s)(song-|track-)?title(\s|$)/.test(attr(n,"class")));
    const artistNode=children.find(n=>/(?:^|\s)(artist|singer|author)(\s|$)/.test(attr(n,"class"))) ?? cells[2];
    let title=attr(a,"data-title") || (titleNode && label(titleNode)) || label(a) || attr(a,"title");
    if(direct && /^(下载|download|mp3|$)/i.test(title)) title=attr(a,"title") || url.pathname.split("/").pop()!.replace(audioExt,"");
    if(!title) continue;
    const artist=attr(a,"data-artist") || (artistNode ? label(artistNode) : "");
    const duration=row && label(row).match(/\b(\d{1,2}):([0-5]\d)\b/);
    const lyricUrl=lrcLink(children,base);
    seen.add(url.href);
    songs.push({id:randomUUID(),provider:"website",title:title.trim().slice(0,160),artist:artist.slice(0,100),
      sourceIndex:songs.length,page:1,downloadUrl:direct ? url.href : "",
      ...(direct ? {} : {pageUrl:url.href}),...(lyricUrl ? {lyricUrl} : {}),
      ...(lyricUrl || !direct ? {mayHaveCompanion:true as const} : {}),
      ...(duration ? {durationSec:Number(duration[1])*60+Number(duration[2])} : {})});
    if(songs.length===30) break;
  }
  return songs;
}

function searchQueryParts(query:string):string[] {
  const normalised=query.normalize("NFKC").trim();
  return [...new Set(normalised.split(/[\s\-–—_·|｜()[\]{}（）【】《》]+/u)
    .map(part=>part.trim()).filter(part=>part.length>1 && part!==normalised))].slice(0,4);
}
function searchResultCovers(row:RemoteSong,parts:readonly string[]):boolean {
  const haystack=`${row.title} ${row.artist}`.normalize("NFKC").toLowerCase();
  return parts.every(part=>haystack.includes(part.normalize("NFKC").toLowerCase()));
}
function appendUniqueResults(rows:RemoteSong[],hits:readonly RemoteSong[]):void {
  for(const hit of hits) if(!rows.some(row=>row.provider===hit.provider &&
    (row.id===hit.id || (row.pageUrl && row.pageUrl===hit.pageUrl) ||
      (row.downloadUrl && row.downloadUrl===hit.downloadUrl)))) rows.push(hit);
}

export class WebsiteClient {
  readonly #resolve:DnsResolver;
  readonly #transport:SafeTransport;
  readonly #issued=new WeakMap<RemoteSong,{site:string;home:URL}>();
  readonly #lyrics=new WeakMap<RemoteSong,EmbeddedLyrics>();
  readonly #jbsou:JbsouClient;
  readonly #gequhaiCooldown=new GequhaiCooldown();
  constructor(
    resolve:DnsResolver=systemDns,
    transport:SafeTransport=createPinnedHttpsTransport(),
    jbsou?:JbsouClient,
  ){
    this.#resolve=resolve; this.#transport=transport; this.#jbsou=jbsou ?? new JbsouClient({resolve,transport});
  }
  async #get(
    base:URL,
    url:URL,
    purpose:HttpPurpose,
    maxBytes:number,
    signal:AbortSignal,
    cookies?:Map<string,string>,
  ) {
    let cookieGateRetried=false;
    for(let i=0;i<4;i++) {
      signal.throwIfAborted();
      const wwwRedirect=purpose==="bootstrap" && (url.hostname==="www."+base.hostname || "www."+url.hostname===base.hostname);
      if(url.origin!==base.origin && !wwwRedirect) throw error("站点跳转到其他域名，请在原站确认下载。");
      const target=await resolvePublicTarget(url,this.#resolve,signal);
      const res=await this.#transport({target,method:"GET",headers:{
        Accept:purpose==="download"?"audio/*,application/octet-stream":"text/html,text/plain,*/*",
        "User-Agent":"WhaleSong/0.4.30 (+https://github.com/xueheyezi/whalelife-plugin-whale-song)",
        ...(cookies?.size ? {Cookie:[...cookies.values()].join("; ")} : {}),
      },
        signal,timeoutMs:purpose==="download"?60000:15000,maxBytes,purpose});
      if(cookies){
        const setCookies=res.headers["set-cookie"];
        for(const line of (Array.isArray(setCookies) ? setCookies : setCookies ? [setCookies] : []).slice(0,20)){
          const pair=line.split(";",1)[0]?.trim() ?? "";
          if(/^[A-Za-z0-9_.-]{1,80}=[!#-:<-~]{0,1024}$/.test(pair)) cookies.set(pair.slice(0,pair.indexOf("=")),pair);
        }
      }
      // 歌曲海 issues an anonymous visitor cookie with its first 403 and
      // serves the same public page with that cookie on the immediate retry.
      if(!cookieGateRetried && purpose==="bootstrap" && isGequhaiSite(base) &&
          res.status===403 && Boolean(cookies?.size)){
        cookieGateRetried=true;
        continue;
      }
      if([301,302,303,307,308].includes(res.status) && typeof res.headers.location==="string") {
        url=assertSafeHttpsUrl(new URL(res.headers.location,url));continue;
      }
      if(res.status!==200) {
        // Only an explicit temporary gateway failure may switch to an authorized backup.
        // 401/403/407/429 and every other status are terminal: no cookie retry, no backup switch.
        const searchGate=purpose!=="download" && [502,503,504].includes(res.status);
        if(isGequhaiSite(base)) this.#gequhaiCooldown.noteResponse(res.status,res.headers);
        throw new SourceError(
          searchGate ? "search_unavailable" : "invalid_response",
          `网站返回 HTTP ${res.status}，请在原站检查访问权限；不会自动重试或换站。`,
          {retryable:false},
        );
      }
      if(!res.body.length || res.body.length>maxBytes) throw error("网站返回空内容或文件超出大小限制。");
      return {body:res.body,url};
    }
    throw error("网站跳转次数过多，请检查首页地址。");
  }
  async search(
    site:string,
    query:string,
    signal:AbortSignal,
    provider:SearchPlatform="netease",
    artist?:string,
  ) {
    let home=websiteUrl(site);
    if(isGequhaiSite(home)) this.#gequhaiCooldown.assertAvailable(signal);
    const named=canonicalNamedSearch({title:query, ...(artist?.trim() ? {artist:artist.trim()} : {})});
    const searchQuery=named.title;
    const rankedQuery=named.artist ? `${searchQuery} ${named.artist}` : searchQuery;
    const initial=searchQuery.normalize("NFKC").trim().toLowerCase();
    const parts=searchQueryParts(rankedQuery)
      .filter(part=>part.normalize("NFKC").trim().toLowerCase()!==initial);
    const cookies=isGequhaiSite(home) ? new Map<string,string>() : undefined;
    if(home.origin===JBSOU_ORIGIN) {
      const jbsouSearch=async(keyword:string)=>{
        try { return await this.#jbsou.search(keyword,{signal,provider}); }
        catch(error){
          if(error instanceof SourceError && error.code==="not_found") return [];
          if(error instanceof SourceError && error.retryable && /HTTP 50[234]/i.test(error.message)) {
            throw new SourceError("search_unavailable",error.message,{retryable:true,cause:error});
          }
          throw error;
        }
      };
      let rows=await jbsouSearch(searchQuery);
      if(parts.length && !rows.some(row=>searchResultCovers(row,parts))) {
        for(const part of parts) appendUniqueResults(rows,await jbsouSearch(part));
      }
      rows=rankRemoteSongs(rankedQuery,rows).slice(0,30);
      for(const row of rows){
        this.#issued.set(row,{site,home});
        if(issuedJbsouLyricUrl(row)) row.mayHaveCompanion=true;
      }
      return rows;
    }
    const landing=await this.#get(home,home,"bootstrap",1_500_000,signal,cookies);
    home=landing.url;
    const html=new TextDecoder().decode(landing.body);
    const search=async (keyword:string) => {
      const address=searchAddress(home,html,keyword);
      const res=await this.#get(home,address,"search",2_000_000,signal,cookies);
      return parseResults(res.url,new TextDecoder().decode(res.body));
    };
    let rows=await search(searchQuery);
    // Some sites index only titles. Retry a combined artist/title query in
    // parts when the first page contains no candidate covering every token.
    if(parts.length && !rows.some(row=>searchResultCovers(row,parts))) {
      for(const part of parts){
        const hits=await search(part);
        appendUniqueResults(rows,hits);
        if(hits.some(row=>searchResultCovers(row,parts))) break;
      }
    }
    rows=rankRemoteSongs(rankedQuery,rows).slice(0,30);
    for(const row of rows) this.#issued.set(row,{site,home});
    return rows;
  }
  async download(site:string,song:RemoteSong,signal:AbortSignal,limit:number,options?:{lyrics:boolean}):Promise<DownloadedAudio> {
    const issued=this.#issued.get(song);
    if(issued?.site!==site) throw error("请重新搜索并选择歌曲。");
    const base=issued.home;
    if(isGequhaiSite(base) && song.pageUrl){
      this.#gequhaiCooldown.assertAvailable(signal);
      this.#lyrics.delete(song);
      const result=await fetchGequhai(
        song.pageUrl,this.#resolve,this.#transport,signal,limit,this.#gequhaiCooldown,
      );
      if(options?.lyrics){
        try {
          const node=elements(parse(result.page)).find(n=>attr(n,"id")==="content-lrc2");
          const lrc=node && readOriginalLrc(text(node).trim());
          if(lrc) this.#lyrics.set(song,lrc);
        } catch { /* A missing or malformed LRC must never discard a valid audio file. */ }
      }
      return result.audio;
    }
    if(base.origin===JBSOU_ORIGIN) return this.#jbsou.download(song,{signal,maxBytes:limit});
    let url=link(base,song.downloadUrl);
    if(!url && song.pageUrl) {
      const detail=await this.#get(base,new URL(song.pageUrl),"search",1_500_000,signal);
      const nodes=elements(parse(new TextDecoder().decode(detail.body)));
      const links=nodes.filter(n=>n.tagName==="a").flatMap(a=>{
        const u=link(detail.url,attr(a,"href"));return u && isDownload(a,u) ? [u.href] : [];
      });
      if(new Set(links).size===1) url=new URL(links[0]);
      song.lyricUrl=lrcLink(nodes,detail.url) ?? song.lyricUrl;
    }
    if(!url) throw error("这首歌需要在原站完成下载。请点击「打开原站」，下载后选择「导入音频和歌词」。");
    const {body}=await this.#get(base,url,"download",Math.min(limit,128*1024*1024),signal);
    const media=detectAudio(body);
    if(!media) throw error("网站未提供有效音频文件，请在原站确认。");
    return {...media,sourceUrl:base.origin,bytes:body,sha256:createHash("sha256").update(body).digest("hex")};
  }
  async companion(site:string,song:RemoteSong,signal:AbortSignal) {
    const issued=this.#issued.get(song);
    if(issued?.site!==site) return;
    const home=issued.home;
    if(home.origin===JBSOU_ORIGIN) return this.#jbsou.downloadIssuedLyrics(song,signal);
    if(isGequhaiSite(home)) return this.#lyrics.get(song);
    const url=link(home,song.lyricUrl ?? "");
    if(!url) return;
    const res=await this.#get(home,url,"lyrics",MAX_ORIGINAL_LRC_BYTES,signal);
    return readOriginalLrc(new TextDecoder().decode(res.body));
  }
  async duration(site:string,song:RemoteSong,signal:AbortSignal) {
    if(this.#issued.get(song)?.site===site && websiteUrl(site).origin===JBSOU_ORIGIN) return this.#jbsou.probeDuration(song,{signal});
    return song.durationSec;
  }
}

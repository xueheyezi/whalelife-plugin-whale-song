/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { explicitMusicSite, sanitiseSavedMusicSite } from "../../src/sources/configured-site.ts";
import { initialiseState, MemoryConfigAccess, StateRepository } from "../../src/core/store.ts";
import { OpenSubsonicClient, resolveOpenSubsonicUrl } from "../../src/sources/opensubsonic.ts";
import { createPinnedHttpsTransport, trustedOpenSubsonicLoopback, type SafeHttpRequest, type SafeHttpResponse } from "../../src/sources/pinned-https.ts";

const key = "fixture-only-key-0123456789";
const base = "https://library.example.net/music/";
const sound = Buffer.alloc(64); sound.write("RIFF"); sound.write("WAVE", 8);
const ok = (fields: Record<string,unknown> = {}): SafeHttpResponse => ({
  status:200,headers:{"content-type":"application/json"},body:Buffer.from(JSON.stringify({"subsonic-response":{status:"ok",...fields}})),
});

test("operation has no default and drops obsolete v1/v2 settings without losing the library", async () => {
  const state=initialiseState();
  Object.assign(state.settings,{siteUrl:"https://legacy.example.net/",siteUrlConfigured:true,randomSearchTerms:["旧值"]});
  const access=new MemoryConfigAccess();
  await access.save("state.json",state);
  const repo=new StateRepository(access);
  assert.equal((await repo.read()).settings.musicSite,undefined);
  assert.equal(explicitMusicSite(base,true,false).studioAutoLyrics,undefined);
  const chosen=explicitMusicSite(base,true,false,true);
  await repo.update(s=>{s.settings.musicSite=chosen;});
  assert.deepEqual((await new StateRepository(access).read()).settings.musicSite,chosen);
  for (const schema of ["explicit-music-site-v1","explicit-music-site-v2"]) {
    const old=await repo.read();
    Object.assign(old.settings,{musicSite:{...chosen,schema}});
    const isolated=new MemoryConfigAccess();
    await isolated.save("state.json",old);
    assert.equal((await new StateRepository(isolated).read()).settings.musicSite,undefined);
  }
  assert.equal((await new StateRepository(access).read()).settings.musicSite?.studioAutoLyrics,true);
  assert.throws(()=>explicitMusicSite(base,true,false,"true"));
});

test("official POST search, same-id download and synced lyrics keep credentials in an ephemeral origin-bound session", async () => {
  const seen: SafeHttpRequest[]=[];
  const client=new OpenSubsonicClient({resolve:async()=>[{address:"8.8.8.8",family:4}],
    transportForTests:async req=>{
      seen.push(req);
      const path=req.target.url.pathname;
      if (path.endsWith("/search3")) return ok({searchResult3:{song:[
        {id:"same",title:"未来原曲",artist:"原创",duration:22,suffix:"wav"},
        {id:"same",title:"错误同 ID",artist:"原创",duration:999},
        {id:"skip",title:"不是音频",isVideo:true},
      ]}});
      if (path.endsWith("/getOpenSubsonicExtensions")) return ok({openSubsonicExtensions:[{name:"songLyrics",versions:[1]}]});
      if (path.endsWith("/getLyricsBySongId")) return ok({lyricsList:{structuredLyrics:[
        {synced:false,line:[{value:"不当作同步歌词"}]},
        {synced:true,offset:100,line:[{start:600,value:"原创第一行"},{start:2100,value:"原创第二行"}]},
      ]}});
      if (path.endsWith("/getSong")) return ok({song:{id:"same",duration:22}});
      assert.ok(path.endsWith("/download"));
      return {status:200,headers:{"content-type":"audio/wav"},body:sound};
    },
  });
  assert.equal(client.ready("one"),false);
  await assert.rejects(client.search("未来原曲",{revision:"one"}),/API Key/);
  assert.equal(seen.length,0);
  client.setCredential("one",base,key);
  const [pick]=await client.search("未来原曲",{revision:"one"});
  assert.equal(pick.id,"same");assert.equal(pick.durationSec,22);assert.equal(pick.mayHaveCompanion,true);
  assert.equal(pick.downloadUrl,"");
  const audio=await client.download(pick,{revision:"one"});
  assert.deepEqual(audio.bytes,sound);
  assert.deepEqual(await client.downloadIssuedLyrics(pick,undefined,"one"),{
    timed:true,rows:[{ms:500,text:"原创第一行"},{ms:2000,text:"原创第二行"}],
  });
  assert.equal(await client.probeDuration(pick,{revision:"one"}),22);
  for (const req of seen) {
    assert.equal(req.method,"POST");
    assert.equal(req.target.url.origin,"https://library.example.net");
    assert.ok(req.target.url.pathname.startsWith("/music/rest/"));
    assert.equal(req.target.url.search,"");
    assert.ok(!JSON.stringify(req.headers).includes(key));
    const form=new URLSearchParams(req.body);
    assert.equal(form.get("apiKey"),req.purpose==="bootstrap"?null:key);
    if (["download","lyrics"].includes(req.purpose)) assert.equal(form.get("id"),"same");
  }
  assert.equal(client.canReuseCredential("one","https://second.example.net/"),false);
  client.reuseCredential("one","two",base);
  assert.equal(client.ready("one"),false); assert.equal(client.ready("two"),true);
  client.clearCredential();
  await assert.rejects(client.download(pick,{revision:"two"}),/API Key/);
});

test("approved provider returns a clear refusal with no retry or redirect", async () => {
  const refusals: SafeHttpResponse[] = [
    {status:302,headers:{location:"https://different.example.net/"},body:new Uint8Array()},
    {status:403,headers:{},body:new Uint8Array()},
    {...ok(),body:Buffer.from(JSON.stringify({"subsonic-response":{status:"failed",error:{code:44,message:"untrusted diagnostic"}}}))},
  ];
  for (const response of refusals) {
    let count=0;
    const client=new OpenSubsonicClient({resolve:async()=>[{address:"8.8.8.8",family:4}],
      transportForTests:async ()=>{ count++; return response; }});
    client.setCredential("new",base,key);
    await assert.rejects(client.search("sample",{revision:"new"}),/重定向|拒绝|API Key/);
    assert.equal(count,1);
  }
});

test("arbitrary private targets are unavailable; loopback needs explicit operator same-origin TLS consent", async()=>{
  for (const value of ["http://library.example.net","https://u:p@library.example.net","https://library.example.net?x=1",
        "https://library.example.net:8888/","https://127.0.0.1:8888/","https://library.internal/",
        "https://10.0.0.10/","https://[::1]/","https://www.jbsou.cn/"]) {
    assert.throws(()=>resolveOpenSubsonicUrl(value,""),/HTTPS|OpenSubsonic/);
  }
  assert.equal(trustedOpenSubsonicLoopback("https://127.0.0.1:1234"),"https://127.0.0.1:1234");
  assert.throws(()=>resolveOpenSubsonicUrl("https://127.0.0.1:1235/","https://127.0.0.1:1234"));
  assert.equal(resolveOpenSubsonicUrl("https://127.0.0.1:1234/","https://127.0.0.1:1234").origin,"https://127.0.0.1:1234");
  let called=false;
  const client=new OpenSubsonicClient({
    resolve:async()=>[{address:"8.8.8.8",family:4},{address:"192.168.5.1",family:4}],
    transportForTests:async()=>{called=true;return ok();},
  });
  client.setCredential("unsafe",base,key);
  await assert.rejects(client.search("sample",{revision:"unsafe"}),/私有网络/);
  assert.equal(called,false);
  await assert.rejects(createPinnedHttpsTransport()({target:{url:new URL("https://127.0.0.1:1234/"),address:"127.0.0.1",family:4},
    method:"POST",headers:{},maxBytes:1024,timeoutMs:1000,purpose:"search"}),/校验/);
});

test("public websites persist explicit search consent while legacy manual entries remain manual-only",async()=>{
  const site=explicitMusicSite("https://music.example.net/",true,true,true,"website",
    undefined,undefined,"kugou",true);
  assert.equal(site.schema,"public-website-v1");
  assert.equal(site.provider,"kugou");
  assert.equal(site.url,"https://music.example.net/");
  assert.equal(site.qqFallback,true);
  assert.equal(site.studioAutoLyrics,true);
  assert.equal(site.qqAutoLyrics,true);
  assert.deepEqual(sanitiseSavedMusicSite(site),site);
  const defaults=explicitMusicSite("https://music.example.net/",true,false,false,"website");
  assert.equal(defaults.provider,"netease");
  assert.equal(defaults.studioAutoLyrics,undefined);
  assert.equal(defaults.qqAutoLyrics,undefined);
  assert.throws(()=>explicitMusicSite("https://music.example.net/",true,false,false,"website",
    undefined,undefined,"netease",true),/需同时允许 QQ 点歌搜索网站/);
  assert.throws(()=>explicitMusicSite("https://music.example.net/",true,true,false,"website",
    undefined,undefined,"unknown"),/音源/);
  const state = initialiseState();
  const legacy = {...defaults,schema:"manual-website-v1" as const,qqFallback:false};
  Object.assign(state.settings,{musicSite:legacy});
  const access=new MemoryConfigAccess();
  await access.save("state.json",state);
  const repo=new StateRepository(access);
  const reopened=(await repo.read()).settings.musicSite;
  assert.deepEqual(reopened,{schema:"manual-website-v1",url:"https://music.example.net/",
    revision:legacy.revision,qqFallback:false});
  assert.equal(reopened?.provider,undefined);
  assert.equal(reopened?.qqAutoLyrics,undefined);
  assert.equal(reopened?.studioAutoLyrics,undefined);
  assert.equal((await access.read<typeof state>("state.json")).settings.musicSite?.schema,"manual-website-v1");
});

test("JSON API mode alone accepts a declarative profile and requires separate automatic-access authority",()=>{
  const profile={
    version:1,name:"Owned fixture",documentationUrl:"https://fixture.example.net/docs",auth:"none",
    search:{method:"GET",path:"/search",queryParam:"q",itemsPointer:"/songs",
      fields:{id:"/id",title:"/title",artist:"/artist",downloadAllowed:"/allowed"}},
    download:{method:"GET",path:"/audio/{id}"},
  };
  const site=explicitMusicSite("https://fixture.example.net/",true,true,false,"json-api",JSON.stringify(profile),true);
  assert.equal(site.schema,"authorized-json-api-v1");
  assert.equal(site.apiAuthorityConfirmed,true);
  assert.deepEqual(site.apiProfile,profile);
  assert.deepEqual(sanitiseSavedMusicSite(site),site);
  assert.throws(()=>explicitMusicSite("https://fixture.example.net/",true,true,false,"website",profile,true),/其他授权网站 API/);
  assert.throws(()=>explicitMusicSite("https://fixture.example.net/",true,true,false,"library",profile,true));
  assert.throws(()=>explicitMusicSite("https://fixture.example.net/",true,true,false,"json-api",profile,false),/自动接口/);
  assert.throws(()=>explicitMusicSite("http://fixture.example.net/",true,true,false,"json-api",profile,true));
  assert.throws(()=>explicitMusicSite("https://fixture.example.net/",true,true,false,"json-api",
    JSON.stringify({...profile,script:"run()"}),true));
  assert.equal(sanitiseSavedMusicSite({...site,apiAuthorityConfirmed:undefined}),undefined);
  assert.equal(sanitiseSavedMusicSite({...site,apiProfile:{...profile,script:"run()"}}),undefined);
});

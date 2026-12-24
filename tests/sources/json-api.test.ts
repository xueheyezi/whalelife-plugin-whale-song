/*! Copyright (c) 2026 Whale Song contributors. SPDX-License-Identifier: AGPL-3.0-only */
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { JsonApiClient,parseJsonApiProfile,readJsonApiKey,resolveJsonApiUrl,type JsonApiProfile } from "../../src/sources/json-api.ts";
import type { SafeHttpRequest,SafeHttpResponse } from "../../src/sources/pinned-https.ts";
import type { RemoteSong } from "../../src/sources/types.ts";

const url="https://api.example.org/";
const key="fixture-token-0123456789";
const revision="fixture-revision-one";
const profile=():JsonApiProfile=>({
  version:1,name:"Authorized QA fixture",documentationUrl:"https://docs.example.org/guide#download",
  auth:"bearer",search:{method:"GET",path:"/api/search",queryParam:"q",artistParam:"artist",itemsPointer:"/data/songs",
    fields:{id:"/id",title:"/title",artist:"/artist",durationSec:"/seconds",downloadAllowed:"/downloadAllowed",lyricsAvailable:"/lyrics"}},
  download:{method:"GET",path:"/api/track/{id}/audio"},
  lyrics:{method:"POST",path:"/api/lyrics",idParam:"track",format:"json-lrc",textPointer:"/result/lrc"},
});
const songData={id:"exact:1",title:"Fixture Song",artist:"Fixture Artist",seconds:12,downloadAllowed:true,lyrics:true};
const wave=Buffer.from("524946462400000057415645666d7420","hex");
const lrc="[00:00.50]hello fixture\n[00:02.00]authorized test";
const searchData=(...rows:unknown[])=>({data:{songs:rows}});
const reply=(value:unknown,status=200):SafeHttpResponse=>({status,headers:{"content-type":"application/json"},body:Buffer.from(JSON.stringify(value))});
const raw=(body:Buffer|string,status=200):SafeHttpResponse=>({status,headers:{},body:typeof body==="string"?Buffer.from(body):body});
const fixture=(handler:(request:SafeHttpRequest)=>SafeHttpResponse|Promise<SafeHttpResponse>,p=profile())=>{
  const calls:SafeHttpRequest[]=[];
  const client=new JsonApiClient({resolve:async()=>[{address:"93.184.216.34",family:4}],
    transportForTests:async req=>{calls.push(req);return await handler(req)}});
  client.setCredential(revision,url,p.auth==="bearer"?key:"",p);
  return {client,calls};
};

test("declarative API profile accepts only documented fixed routes and named parameters",()=>{
  assert.deepEqual(parseJsonApiProfile(profile()),profile());
  const json={...profile(),search:{...profile().search,method:"POST",bodyEncoding:"json"}};
  assert.equal(parseJsonApiProfile(json).search.bodyEncoding,"json");
  for(const raw of [
    {...profile(),version:2},
    {...profile(),script:"console.log(1)"},
    {...profile(),documentationUrl:"http://docs.example.org/"},
    {...profile(),documentationUrl:"https://user:pass@docs.example.org/"},
    {...profile(),search:{...profile().search,headers:{Authorization:"secret"}}},
    {...profile(),search:{...profile().search,path:"//other.example.org/route"}},
    {...profile(),search:{...profile().search,path:"/api/../admin"}},
    {...profile(),search:{...profile().search,path:"/api/find?q=literal"}},
    {...profile(),search:{...profile().search,path:"/api/%2e%2e/find"}},
    {...profile(),search:{...profile().search,bodyEncoding:"json"}},
    {...profile(),search:{...profile().search,artistParam:"q"}},
    {...profile(),search:{...profile().search,queryParam:"constructor"}},
    {...profile(),search:{...profile().search,fields:{...profile().search.fields,id:"/__proto__/value"}}},
    {...profile(),search:{...profile().search,fields:{...profile().search.fields,id:"/x~5"}}},
    {...profile(),search:{...profile().search,fields:{...profile().search.fields,id:"/title"}}},
    {...profile(),download:{method:"GET",path:"/api/download"}},
    {...profile(),download:{method:"POST",path:"/api/{id}/audio",idParam:"id"}},
    {...profile(),lyrics:{method:"GET",path:"/api/{id}/lyrics",format:"json-lrc"}},
    {...profile(),lyrics:{method:"GET",path:"/api/{id}/lyrics",format:"lrc",textPointer:"/x"}},
  ])assert.throws(()=>parseJsonApiProfile(raw),{code:"unsupported_site"});
  for(const unsafe of ["http://api.example.org/","https://127.0.0.1:8443/","https://192.168.1.15/",
    "https://10.0.0.1/","https://[::1]/","https://api.example.org:8443/","https://api.example.org/path",
    "https://api.example.org/?access_token=secret","https://account@api.example.org/",
    "https://jbsou.cn/","https://api.gequhai.com/","https://music.163.com/","https://y.qq.com/"]) {
    assert.throws(()=>resolveJsonApiUrl(unsafe,""),{name:"SourceError"});
  }
  assert.equal(resolveJsonApiUrl("https://127.0.0.1:8443","https://127.0.0.1:8443").origin,"https://127.0.0.1:8443");
  assert.throws(()=>resolveJsonApiUrl("https://127.0.0.1:8444","https://127.0.0.1:8443"));
  for(const invalid of ["", "fixture short","a".repeat(513), "0123456789abcdef\r\nX", "0123456789abcdef=oops"])assert.throws(()=>readJsonApiKey(invalid));
  assert.equal(readJsonApiKey("abcdefghijklmnop+/=="),"abcdefghijklmnop+/==");
});

test("search GET -> same issued ID audio -> JSON LRC; never follows arbitrary response URL or leaks Bearer in URL",async()=>{
  const {client,calls}=fixture(req=>{
    if(req.purpose==="search")return reply(searchData({...songData,downloadUrl:"https://different.example.org/audio",lyricUrl:"https://different.example.org/lrc"}));
    if(req.purpose==="download")return raw(wave);
    return reply({result:{lrc}});
  });
  const found=await client.search("Fixture Song",{revision,artist:"Fixture Artist"});
  assert.equal(found.length,1);
  assert.equal(found[0].provider,"json-api");
  assert.equal(found[0].downloadUrl,"");
  assert.equal(found[0].mayHaveCompanion,true);
  assert.equal(await client.probeDuration(found[0],{revision}),12);
  assert.equal(calls.length,1,"metadata duration should not trigger another request");
  const audio=await client.download(found[0],{revision,maxBytes:1234});
  assert.equal(audio.mime,"audio/wav");
  assert.equal(audio.extension,".wav");
  assert.equal(audio.sha256,createHash("sha256").update(wave).digest("hex"));
  assert.deepEqual(audio.bytes,wave);
  const lyrics=await client.downloadIssuedLyrics(found[0],undefined,revision);
  assert.ok(lyrics?.timed&&lyrics.rows.some(row=>row.ms===2000&&row.text==="authorized test"));
  assert.equal(calls[0].target.url.searchParams.get("q"),"Fixture Song");
  assert.equal(calls[0].target.url.searchParams.get("artist"),"Fixture Artist");
  assert.equal(calls[1].target.url.pathname,"/api/track/exact%3A1/audio");
  assert.equal(calls[1].maxBytes,1234);
  assert.equal(calls[2].target.url.pathname,"/api/lyrics");
  assert.equal(calls[2].body,"track=exact%3A1");
  for(const request of calls){
    assert.equal(request.target.url.origin,new URL(url).origin);
    assert.equal(request.target.address,"93.184.216.34");
    assert.equal(request.headers.Authorization,"Bearer "+key);
    assert.ok(!request.target.url.href.includes(key));
    assert.ok(!request.body?.includes(key));
  }
  await assert.rejects(client.download({...found[0]},{revision}),{code:"unsupported_site"});
  assert.throws(()=>{found[0].id="different";});
  await assert.rejects(client.download(found[0],{revision:"wrong"}),{code:"unsupported_site"});
  assert.equal(calls.length,3);
});

test("auth none, POST JSON, numeric IDs, and optional lyrics availability use no credentials",async()=>{
  const p:JsonApiProfile={...profile(),auth:"none",
    search:{...profile().search,method:"POST",bodyEncoding:"json",artistParam:undefined},
    download:{method:"POST",bodyEncoding:"json",path:"/api/audio",idParam:"id"},
    lyrics:{method:"GET",path:"/api/lyrics/{id}",format:"lrc"},
  };
  const {client,calls}=fixture(req=>{
    if(req.purpose==="search")return reply(searchData({...songData,id:42,lyrics:undefined},{...songData,id:43,lyrics:false}));
    if(req.purpose==="download")return raw(wave);
    return raw(lrc);
  },p);
  assert.throws(()=>client.setCredential("bad",url,key,p),{code:"unsupported_site"});
  const songs=await client.search("Fixture Song",{revision,artist:"Fixture Artist"});
  const found=songs.find(s=>s.id==="42")!,noLyrics=songs.find(s=>s.id==="43")!;
  assert.equal(noLyrics.mayHaveCompanion,undefined);
  assert.equal(await client.downloadIssuedLyrics(noLyrics,undefined,revision),undefined);
  assert.equal(calls.length,1);
  await client.download(found,{revision});
  assert.ok(await client.downloadIssuedLyrics(found,undefined,revision));
  assert.equal(calls[0].headers["Content-Type"],"application/json");
  assert.deepEqual(JSON.parse(calls[0].body!),{q:"Fixture Song"});
  assert.deepEqual(JSON.parse(calls[1].body!),{id:"42"});
  assert.equal(calls[2].target.url.pathname,"/api/lyrics/42");
  for(const req of calls)assert.equal(req.headers.Authorization,undefined);
});

test("root JSON pointers work for a top-level result array and a JSON string LRC",async()=>{
  const p:JsonApiProfile={...profile(),
    search:{...profile().search,itemsPointer:""},
    lyrics:{method:"GET",path:"/api/lyrics/{id}",format:"json-lrc",textPointer:""},
  };
  const {client,calls}=fixture(req=>{
    if(req.purpose==="search")return reply([{...songData,lyrics:true}]);
    if(req.purpose==="lyrics")return reply(lrc);
    throw Error("unexpected "+req.purpose);
  },p);
  const [found]=await client.search("Fixture Song",{revision,artist:"Fixture Artist"});
  assert.equal(found.id,"exact:1");
  assert.equal(found.mayHaveCompanion,true);
  assert.deepEqual(await client.downloadIssuedLyrics(found,undefined,revision),
    {timed:true,rows:[{ms:500,text:"hello fixture"},{ms:2000,text:"authorized test"}]});
  assert.equal(calls[0].target.url.searchParams.get("q"),"Fixture Song");
  assert.equal(calls[0].target.url.searchParams.get("artist"),"Fixture Artist");
  assert.equal(calls[1].target.url.pathname,"/api/lyrics/exact%3A1");
  assert.equal(calls.length,2);
});

test("only explicit healthy empty list (or temporary 502/503/504 search) is eligible for authorized fallback",async()=>{
  const cases=[
    {response:reply(searchData()),returnsEmpty:true},
    {response:reply(searchData({...songData,downloadAllowed:false})),code:"invalid_response"},
    {response:reply(searchData({...songData,downloadAllowed:"true"})),code:"invalid_response"},
    {response:reply(searchData({...songData,id:"../other"})),code:"invalid_response"},
    {response:reply(searchData(songData,songData)),code:"invalid_response"},
    {response:reply(searchData({...songData,lyrics:"false"})),code:"invalid_response"},
    {response:reply({data:{songs:[]},error:{code:403}}),code:"invalid_response"},
    {response:reply({data:{songs:[],status:"denied"}}),code:"invalid_response"},
    {response:reply({success:false,data:{songs:[]}}),code:"invalid_response"},
    {response:reply({data:{songs:{}}}),code:"invalid_response"},
    {response:raw("{invalid"),code:"invalid_response"},
    {response:raw("not json",401),code:"unsafe_url"},
    {response:raw("not json",403),code:"unsafe_url"},
    {response:raw("not json",429),code:"network"},
    {response:raw("not json",302),code:"unsafe_url"},
    {response:raw("not json",502),code:"search_unavailable"},
    {response:raw("not json",503),code:"search_unavailable"},
    {response:raw("not json",504),code:"search_unavailable"},
  ];
  for(const item of cases) {
    const {client,calls}=fixture(()=>item.response);
    if(item.returnsEmpty)assert.deepEqual(await client.search("Fixture",{revision}),[]);
    else await assert.rejects(client.search("Fixture",{revision}),{code:item.code});
    assert.equal(calls.length,1);
  }
  const {client}=fixture(()=>reply(searchData({...songData,downloadAllowed:false},{...songData,id:2})));
  assert.deepEqual((await client.search("Fixture",{revision})).map(s=>s.id),["2"]);
});

test("audio MIME, size limits, lyric duration and wrong source checks fail safely",async()=>{
  let mode:"short"|"invalid"|"denied"|"ok"="invalid";
  const {client,calls}=fixture(req=>{
    if(req.purpose==="search")return reply(searchData(songData));
    if(req.purpose==="lyrics")return reply({result:{lrc:"[00:45.00]wrong time"}});
    if(mode==="denied")return raw("denied",503);
    return mode==="invalid"?raw("not audio"):raw(wave);
  });
  const [found]=await client.search("Fixture",{revision});
  await assert.rejects(client.download(found,{revision}),{code:"file_type"});
  mode="ok";
  await assert.rejects(client.download(found,{revision,maxBytes:1}),{code:"file_size"});
  mode="denied";
  await assert.rejects(client.download(found,{revision}),{code:"network"});
  assert.equal(await client.downloadIssuedLyrics(found,undefined,revision),undefined);
  const other=fixture(()=>reply(searchData(songData))).client;
  await assert.rejects(other.download(found,{revision}),{code:"unsupported_site"});
  assert.ok(calls.length>1);
});

test("credential reuse requires identical origin, canonical profile and revision; revoking cancels in-flight work",async()=>{
  let entered!:()=>void, release!:()=>void;
  const pending=new Promise<void>(resolve=>release=resolve);
  const seen=new Promise<void>(resolve=>entered=resolve);
  let captured:SafeHttpRequest|undefined;
  const {client,calls}=fixture(async req=>{captured=req;entered();await pending;return reply(searchData(songData))});
  assert.ok(client.ready(revision));
  assert.ok(client.canReuseCredential(revision,url,profile()));
  assert.equal(client.canReuseCredential(revision,"https://other.example.org/",profile()),false);
  assert.equal(client.canReuseCredential(revision,url,{...profile(),download:{method:"POST",path:"/api/audio/{id}"}}),false);
  assert.throws(()=>client.reuseCredential(revision,"wrong",url,{...profile(),name:"changed"}),{code:"unsupported_site"});
  const task=client.search("Fixture",{revision});
  await seen;
  client.clearCredential();
  assert.equal(client.ready(revision),false);
  assert.equal(captured?.signal?.aborted,true);
  release();
  await assert.rejects(task,{code:"unsupported_site"});
  assert.equal(calls.length,1);
  client.setCredential(revision,url,key,profile());
  client.reuseCredential(revision,"next",url,profile());
  assert.equal(client.ready(revision),false);
  assert.equal(client.ready("next"),true);
});

test("mixed/private DNS and aborted resolution never transmit credential; explicit loopback origin is scoped",async()=>{
  let called=0;
  const unsafe=new JsonApiClient({resolve:async()=>[{address:"93.184.216.34",family:4},{address:"127.0.0.1",family:4}],
    transportForTests:async()=>{called++;return reply(searchData())}});
  unsafe.setCredential(revision,url,key,profile());
  await assert.rejects(unsafe.search("Fixture",{revision}),{code:"unsafe_url"});
  assert.equal(called,0);
  let finish!:()=>void,entered!:()=>void;
  const p=new Promise<void>(resolve=>finish=resolve),e=new Promise<void>(resolve=>entered=resolve);
  const resolving=new JsonApiClient({resolve:async()=>{entered();await p;return [{address:"93.184.216.34",family:4}]},
    transportForTests:async()=>{called++;return reply(searchData())}});
  resolving.setCredential(revision,url,key,profile());
  const task=resolving.search("Fixture",{revision});
  await e;resolving.clearCredential();finish();
  await assert.rejects(task,{code:"unsupported_site"});
  assert.equal(called,0);
  const local=new JsonApiClient({trustedLoopback:"https://127.0.0.1:8443",
    resolve:async()=>{throw new Error("exact loopback should be pre-pinned")},
    transportForTests:async req=>{assert.equal(req.target.address,"127.0.0.1");assert.equal(req.target.url.origin,"https://127.0.0.1:8443");return reply(searchData())}});
  local.setCredential(revision,"https://127.0.0.1:8443","",{...profile(),auth:"none"});
  assert.deepEqual(await local.search("Fixture",{revision}),[]);
  assert.throws(()=>local.setCredential(revision,"https://127.0.0.1:8444","",{...profile(),auth:"none"}),{code:"unsafe_url"});
});

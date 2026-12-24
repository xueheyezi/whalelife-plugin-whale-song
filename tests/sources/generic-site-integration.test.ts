/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { MemoryConfigAccess, StateRepository, initialiseState } from "../../src/core/store.ts";
import { explicitMusicSite, isAutomaticMusicSite } from "../../src/sources/configured-site.ts";
import { CoverCoordinator } from "../../src/pipeline/coordinator.ts";
import { JsonApiClient } from "../../src/sources/json-api.ts";
import { OpenSubsonicClient } from "../../src/sources/opensubsonic.ts";
import type { WebsiteClient } from "../../src/sources/public-website.ts";
import type { SafeHttpRequest, SafeHttpResponse } from "../../src/sources/pinned-https.ts";

const profile = (auth: "none"|"bearer" = "none") => ({
  version:1, name:"Owned test catalogue", documentationUrl:"https://fixture.example.net/docs",
  auth, search:{method:"GET",path:"/api/search",queryParam:"q",artistParam:"artist",itemsPointer:"/songs",
    fields:{id:"/id",title:"/title",artist:"/artist",durationSec:"/duration",downloadAllowed:"/allowed",lyricsAvailable:"/lyricsAvailable"}},
  download:{method:"GET",path:"/api/track/{id}/audio"},
  lyrics:{method:"GET",path:"/api/track/{id}/lyrics",format:"lrc"},
});
const base="https://fixture.example.net/";
const key="fixture-backup-key-only-01234";
const makeSite=(auth:"none"|"bearer"="none",qq=true)=>explicitMusicSite(base,true,qq,true,"json-api",JSON.stringify(profile(auth)),true);
const signal=new AbortController().signal;
const response=(status:number,body:unknown):SafeHttpResponse=>({status,headers:{"content-type":"application/json"},body:Buffer.from(JSON.stringify(body))});
const result={id:"fixture1",title:"Synthetic",artist:"Original Artist",duration:40,allowed:true,lyricsAvailable:true};
const net=async()=>[{address:"8.8.8.8",family:4 as const}];

test("generic site config is revocable, no defaults and independent explicit material/API permissions",async()=>{
  const original=initialiseState();
  assert.equal(original.settings.musicSite,undefined);
  assert.equal(original.settings.musicSiteBackup,undefined);
  assert.throws(()=>explicitMusicSite(base,true,true,true,"json-api",JSON.stringify(profile()),false),/确认/);
  assert.throws(()=>explicitMusicSite(base,false,true,true,"json-api",JSON.stringify(profile()),true),/确认/);
  assert.throws(()=>explicitMusicSite(base,true,true,true,"json-api",JSON.stringify({...profile(),script:"x"}),true));
  const auto=makeSite();
  assert.equal(auto.schema,"authorized-json-api-v1");
  assert.equal(auto.apiAuthorityConfirmed,true);
  assert.equal(isAutomaticMusicSite(auto),true);
  assert.equal(auto.apiProfile?.auth,"none");
  const access=new MemoryConfigAccess();
  const repo=new StateRepository(access);
  await repo.update(s=>{
    s.settings.musicSite=auto;
    s.settings.musicSiteBackup=explicitMusicSite("https://ordinary.example.org/",true,false,false,"website");
  });
  const reopened = new StateRepository(access);
  assert.deepEqual((await reopened.read()).settings.musicSite,auto);
  assert.equal((await reopened.read()).settings.musicSiteBackup?.schema,"public-website-v1");
  const invalid=await reopened.read();
  invalid.settings.musicSite={...auto,apiAuthorityConfirmed:undefined};
  await access.save("state.json",invalid);
  assert.equal((await new StateRepository(access).read()).settings.musicSite,undefined);
  assert.equal(JSON.stringify(await access.read("state.json")).includes(key),false);
});

test("generic to authorized Subsonic backup uses separate consent only after valid empty or transient status",async()=>{
  const repo=new StateRepository(new MemoryConfigAccess());
  const primary=makeSite(); const backup=explicitMusicSite("https://second.example.net/",true,true,true);
  await repo.update(s=>{s.settings.musicSite=primary;s.settings.musicSiteBackup=backup;});
  let status=200, body:unknown={songs:[result]};const seen:string[]=[];
  const api = new JsonApiClient({resolve:net,transportForTests:async req=>{
    assert.equal(req.headers.Authorization ?? req.headers.authorization,undefined);
    seen.push("generic:"+req.target.url.pathname);
    return response(status,body);
  }});
  const second = new OpenSubsonicClient({resolve:net,transportForTests:async req=>{
    seen.push("subsonic:"+req.target.url.pathname);
    const fields=new URLSearchParams(req.body);
    const bootstrap=req.target.url.pathname.endsWith("getOpenSubsonicExtensions");
    assert.equal(fields.get("apiKey"),bootstrap?null:key);
    const outcome=bootstrap?{openSubsonicExtensions:[]}:{searchResult3:{song:[{id:"id2",title:"Synthetic",artist:"Back Artist",duration:30}]}};
    return response(200,{"subsonic-response":{status:"ok",...outcome}});
  }});
  const coordinator=new CoverCoordinator({repo,dataRoot:"isolated-generic-fixtures",jsonMusicSite:api,backupMusicSite:second});
  coordinator.setMusicCredential(backup.revision,backup.url,key,"backup");
  assert.ok(isAutomaticMusicSite(primary));assert.ok(coordinator.configuredMusicReady(primary.revision,"primary",primary));
  const lookup=()=>coordinator.searchConfiguredMusicSources("Synthetic",primary.revision,signal);
  const primaryCalls=()=>seen.filter(x=>x.startsWith("generic:")).length;
  const backupCalls=()=>seen.filter(x=>x.includes("search3")).length;
  let selected=await lookup();assert.equal(selected.slot,"primary");assert.equal(selected.songs[0].provider,"json-api");
  assert.equal(primaryCalls(),1);assert.equal(backupCalls(),0);
  for (const failure of [401,403,429,302,404,407]){
    seen.length=0;status=failure;await assert.rejects(lookup());assert.equal(primaryCalls(),1);assert.equal(backupCalls(),0);
  }
  status=200;
  for(const malformed of [{songs:[{...result,allowed:false}]},{songs:"bad"},{songs:[{...result,allowed:"true"}]},{code:403,songs:[]},{code:50001,songs:[]}]){
    seen.length=0;body=malformed;await assert.rejects(lookup());assert.equal(primaryCalls(),1);assert.equal(backupCalls(),0);
  }
  seen.length=0;body={songs:[]};selected=await lookup();
  assert.equal(selected.slot,"backup"); assert.equal(selected.songs[0].provider,"opensubsonic");
  assert.equal(primaryCalls(),1);assert.equal(backupCalls(),1);
  seen.length=0;status=503;assert.equal((await lookup()).slot,"backup");
  assert.equal(primaryCalls(),1);assert.equal(backupCalls(),1);
  seen.length=0;status=200;
  const qq=await coordinator.searchConfiguredMusicSources("Synthetic",primary.revision,signal,{qq:true,backupRevision:"stale"});
  assert.equal(qq.slot,"primary");assert.equal(backupCalls(),0);
  const valid=await coordinator.searchConfiguredMusicSources("Synthetic",primary.revision,signal,{qq:true,backupRevision:backup.revision});
  assert.equal(valid.slot,"backup");assert.equal(backupCalls(),1);
  seen.length=0;
  await assert.rejects(coordinator.importConfiguredMusic(valid.songs[0],primary.revision,signal),/来源已更改/);
  assert.equal(seen.length,0);
});

test("a restarted public website uses WebsiteClient while a legacy manual entry still requires re-saving",async()=>{
  const repo=new StateRepository(new MemoryConfigAccess());
  const primary=explicitMusicSite("https://ordinary.example.org/",true,false,false,"website");
  const backup=makeSite();
  await repo.update(s=>{s.settings.musicSite=primary;s.settings.musicSiteBackup=backup;});
  const websiteCalls:string[]=[];
  const websiteHit={id:"website-fixture",title:"Synthetic",artist:"Original Artist",provider:"website" as const,
    page:1,sourceIndex:0,downloadUrl:"",pageUrl:"https://ordinary.example.org/play/1",durationSec:45};
  const website={
    async search(site:string,query:string,_signal:AbortSignal,provider:string,artist?:string){
      websiteCalls.push(`${site}|${query}|${provider}|${artist ?? ""}`);
      return [websiteHit];
    },
  } as unknown as WebsiteClient;
  const coordinator=new CoverCoordinator({repo,dataRoot:"isolated-generic-fixture",website});
  const found=await coordinator.searchConfiguredMusicSources("Synthetic",primary.revision,signal,{artist:"Original Artist"});
  assert.equal(found.slot,"primary");
  assert.equal(found.songs[0]?.provider,"website");
  assert.deepEqual(websiteCalls,["https://ordinary.example.org/|Synthetic|netease|Original Artist"]);
  const legacy={...primary,schema:"manual-website-v1" as const,qqFallback:false};
  await repo.update(s=>{s.settings.musicSite=legacy;});
  await assert.rejects(coordinator.searchConfiguredMusicSources("Synthetic",legacy.revision,signal),
    /旧版普通网站只支持手动打开原站.*重新保存/);
  assert.equal(websiteCalls.length,1);
});

test("revoking or replacing a backup while primary search is in flight prevents stale fallback",async()=>{
  const repo=new StateRepository(new MemoryConfigAccess());
  const primary=makeSite();
  const backup=explicitMusicSite("https://second.example.net/",true,true,true);
  await repo.update(s=>{s.settings.musicSite=primary;s.settings.musicSiteBackup=backup;});
  let started!:()=>void, release!:()=>void;
  const entered=new Promise<void>(resolve=>{started=resolve;});
  const finished=new Promise<void>(resolve=>{release=resolve;});
  let primaryCalls=0,backupCalls=0;
  const api=new JsonApiClient({resolve:net,transportForTests:async()=>{
    primaryCalls++;started();await finished;return response(200,{songs:[]});
  }});
  const subsonic=new OpenSubsonicClient({resolve:net,transportForTests:async req=>{
    backupCalls++;
    const bootstrap=req.target.url.pathname.endsWith("getOpenSubsonicExtensions");
    return response(200,{"subsonic-response":{status:"ok",
      ...(bootstrap?{openSubsonicExtensions:[]}:{searchResult3:{song:[]}})}});
  }});
  const coordinator=new CoverCoordinator({repo,dataRoot:"isolated-generic-race",jsonMusicSite:api,backupMusicSite:subsonic});
  coordinator.setMusicCredential(backup.revision,backup.url,key,"backup");
  const lookup=coordinator.searchConfiguredMusicSources("Synthetic",primary.revision,signal);
  await entered;
  await repo.update(s=>{delete s.settings.musicSiteBackup;});
  release();
  await assert.rejects(lookup,/备选来源已更改/);
  assert.equal(primaryCalls,1);
  assert.equal(backupCalls,0);
});

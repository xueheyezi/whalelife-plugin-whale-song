import assert from "node:assert/strict";
import test from "node:test";
import { MemoryConfigAccess, StateRepository } from "../../src/core/store.ts";
import { CoverCoordinator } from "../../src/pipeline/coordinator.ts";
import { explicitMusicSite } from "../../src/sources/configured-site.ts";
import { OpenSubsonicClient } from "../../src/sources/opensubsonic.ts";
import { SourceError } from "../../src/sources/types.ts";
import type { SafeTransport } from "../../src/sources/pinned-https.ts";

const firstKey="fixture-primary-key-0001", secondKey="fixture-backup-key-0002";
const signal=new AbortController().signal;
const empty={searchResult3:{}};
const hits={searchResult3:{song:[{id:"local-fixture-id",title:"Synthetic",artist:"Fixture",duration:45}]}};
function json(value:unknown) {return Buffer.from(JSON.stringify({"subsonic-response":value}));}

test("authorized source switches only after valid empty or explicit transient response", async()=>{
  const repo=new StateRepository(new MemoryConfigAccess());
  const primary=explicitMusicSite("https://primary.example.com/",true,true);
  const backup=explicitMusicSite("https://backup.example.com/",true,true,true);
  await repo.update(s=>{s.settings.musicSite=primary;s.settings.musicSiteBackup=backup;});
  let primaryResponse: unknown=empty;
  let transportStatus=200, privateDNS=false, tlsFault=false;
  const seen:Array<{slot:string;method:string}>=[];
  const transport: SafeTransport=async input=>{
    const slot=input.target.url.hostname.split(".")[0];
    const path=input.target.url.pathname;
    seen.push({slot,method:path});
    assert.equal(input.target.url.protocol,"https:");
    const key = new URLSearchParams(input.body).get("apiKey");
    assert.equal(key,path.endsWith("getOpenSubsonicExtensions")?null:slot==="primary"?firstKey:secondKey);
    if(slot==="primary" && tlsFault) throw new SourceError("network","TLS verification refused",{retryable:true,cause:{code:"CERT_HAS_EXPIRED"}});
    const status=slot==="primary"?transportStatus:200;
    const body=path.endsWith("getOpenSubsonicExtensions") ? json({status:"ok",openSubsonicExtensions:[]})
      : slot==="backup"?json({status:"ok",...hits}):json(primaryResponse);
    return {status,headers:{},body};
  };
  const resolve=async (host:string)=> [{address:host.startsWith("primary")&&privateDNS?"127.0.0.1":"8.8.8.8",family:4 as const}];
  const coordinator=new CoverCoordinator({repo,dataRoot:"isolated-fixture-only",
    musicSite:new OpenSubsonicClient({resolve,transportForTests:transport}),
    backupMusicSite:new OpenSubsonicClient({resolve,transportForTests:transport})});
  coordinator.setMusicCredential(primary.revision,primary.url,firstKey);
  coordinator.setMusicCredential(backup.revision,backup.url,secondKey,"backup");
  const search=()=>coordinator.searchConfiguredMusicSources("Synthetic",primary.revision,signal);
  const attempts=()=>seen.filter(x=>x.method.endsWith("search3")).map(x=>x.slot);
  for(const status of [401,403,407,429,451,404,301,302,307,308]){
    seen.length=0;transportStatus=status;
    await assert.rejects(search());
    assert.deepEqual(attempts(),["primary"],"must not switch after HTTP "+status);
  }
  transportStatus=200; seen.length=0; privateDNS=true;
  await assert.rejects(search(),{code:"unsafe_url"});
  assert.deepEqual(attempts(),[]);
  privateDNS=false; tlsFault=true;
  await assert.rejects(search(),/TLS/);
  assert.deepEqual(attempts(),["primary"]);
  tlsFault=false;
  for(const invalid of [
    {status:"failed",error:{code:40,message:"fixture auth denial"}},
    {status:"ok"}, {status:"ok",searchResult3:{song:"invalid"}},
    {status:"ok",searchResult3:{song:[{id:"",isVideo:true}]}},
  ]){
    seen.length=0;primaryResponse=invalid;
    await assert.rejects(search());
    assert.deepEqual(attempts(),["primary"]);
  }
  seen.length=0;primaryResponse={status:"ok",...hits};
  assert.equal((await search()).slot,"primary");
  assert.deepEqual(attempts(),["primary"]);
  seen.length=0;primaryResponse={status:"ok",...empty};
  const fallback=await search();
  assert.equal(fallback.slot,"backup");assert.equal(fallback.site.revision,backup.revision);
  assert.equal(fallback.songs[0].id,"local-fixture-id");
  assert.deepEqual(attempts(),["primary","backup"]);
  for(const status of [502,503,504]){
    seen.length=0;transportStatus=status;
    assert.equal((await search()).slot,"backup");
    assert.deepEqual(attempts(),["primary","backup"]);
  }
  transportStatus=200;seen.length=0;
  const stale=await coordinator.searchConfiguredMusicSources("Synthetic",primary.revision,signal,{qq:true,backupRevision:"stale"});
  assert.equal(stale.slot,"primary");assert.deepEqual(attempts(),["primary"]);
  seen.length=0;
  assert.equal((await coordinator.searchConfiguredMusicSources("Synthetic",primary.revision,signal,{qq:true,backupRevision:backup.revision})).slot,"backup");
  assert.deepEqual(attempts(),["primary","backup"]);
  seen.length=0;coordinator.clearMusicCredential("backup");
  assert.equal((await search()).slot,"primary");
  assert.deepEqual(attempts(),["primary"]);
});

test("an ordinary website never starts an authorized or ordinary request",async()=>{
  const repo=new StateRepository(new MemoryConfigAccess());
  const primary=explicitMusicSite("https://ordinary.example.com/",true,false,false,"website");
  const backup=explicitMusicSite("https://backup.example.com/",true,false);
  await repo.update(s=>{s.settings.musicSite=primary;s.settings.musicSiteBackup=backup;});
  const fake={async search(){throw new Error("must not search");},async download(){throw new Error("unused");}};
  const coordinator=new CoverCoordinator({repo,dataRoot:"isolated-fixture-only",musicSite:fake,backupMusicSite:fake});
  await assert.rejects(coordinator.searchConfiguredMusicSources("Synthetic",primary.revision,signal),/手动导入/);
});

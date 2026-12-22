/*! Copyright (c) 2026 Whale Song contributors. SPDX-License-Identifier: AGPL-3.0-only */
import assert from "node:assert/strict";
import test from "node:test";
import type { SongRecord, TrackRecord } from "../../src/core/model.ts";
import type { SafeHttpResponse } from "../../src/sources/pinned-https.ts";
import { OnlineLyricsClient, onlineLyricsSignature } from "../../src/sources/online-lyrics.ts";

const clip = {id:"cover",songId:"original",outputKind:"clip",rangeStartSec:9,rangeDurationSec:10,durationSec:10} as TrackRecord;
const song = {id:"original",title:" 港湾 样曲 ",artist:"原创歌手",durationSec:45,source:"jbsou"} as SongRecord;
const original = {id:12,trackName:"港湾 样曲",artistName:"原创歌手",duration:45,instrumental:false,hasSyncedLyrics:true,hasPlainLyrics:false};
const json = (status:number, result:unknown, headers: Record<string,string> = {}): SafeHttpResponse =>
  ({status,body:Buffer.from(JSON.stringify(result)),headers:{"content-type":"application/json",...headers}});

test("only an identified website song with an intact time range can be looked up",()=>{
  assert.deepEqual(onlineLyricsSignature(clip,song),{title:"港湾 样曲",artist:"原创歌手",duration:45});
  assert.equal(onlineLyricsSignature(clip,{...song,source:"upload"}),undefined);
  assert.equal(onlineLyricsSignature(clip,{...song,artist:" "}),undefined);
  assert.equal(onlineLyricsSignature(clip,{...song,durationSec:null}),undefined);
  assert.equal(onlineLyricsSignature({...clip,rangeStartSec:null},song),undefined);
  assert.equal(onlineLyricsSignature({...clip,durationSec:7},song),undefined);
  assert.equal(onlineLyricsSignature({...clip,embeddedLyrics:{timed:false,rows:[{ms:null,text:"本地词"}]}},song),undefined);
});
test("one close signature from the official summary API, then one ID read with clip-relative lyrics",async()=>{
  const hit: string[]=[];
  const client=new OnlineLyricsClient(async url=>{
    assert.equal(url.origin,"https://lrclib.net");
    hit.push(url.pathname);
    if (url.pathname==="/api/v2/search"){
      assert.deepEqual(Object.fromEntries(url.searchParams),{track_name:"港湾 样曲",artist_name:"原创歌手"});
      return json(200,[{...original,id:96,artistName:"其他歌手"},{...original,id:33,duration:142},original]);
    }
    assert.equal(url.search,"");
    return json(200,{...original,syncedLyrics:"[00:06.00]上一句\n[00:11.00]灯塔照水面\n[00:15.00]船靠岸\n[00:25.00]裁切外"});
  });
  assert.deepEqual(await client.find(onlineLyricsSignature(clip,song)!,clip,new AbortController().signal),
    {state:"found",lyrics:{timed:true,rows:[{ms:0,text:"上一句"},{ms:2000,text:"灯塔照水面"},{ms:6000,text:"船靠岸"}]}});
  assert.deepEqual(hit,["/api/v2/search","/api/get/12"]);
});
test("ambiguous versions, impermissible alternatives and changed results do not get displayed",async()=>{
  const key=onlineLyricsSignature(clip,song)!, signal=new AbortController().signal;
  const duplicate=new OnlineLyricsClient(async url=>{
    assert.equal(url.pathname,"/api/v2/search");return json(200,[original,{...original,id:123,duration:44}]);
  });
  assert.deepEqual(await duplicate.find(key,clip,signal),{state:"ambiguous"});
  const noTime=new OnlineLyricsClient(async url=>{
    assert.equal(url.pathname,"/api/v2/search");return json(200,[{...original,hasSyncedLyrics:false,hasPlainLyrics:true}]);
  });
  assert.deepEqual(await noTime.find(key,clip,signal),{state:"not-found"});
  const changed=new OnlineLyricsClient(async url=>
    url.pathname==="/api/v2/search" ? json(200,[original]) : json(200,{...original,artistName:"另一版本"}));
  assert.deepEqual(await changed.find(key,clip,signal),{state:"not-found"});
});
test("a missing response never retries an external source; blocked and rate-limited responses stop",async()=>{
  const key=onlineLyricsSignature(clip,song)!, signal=new AbortController().signal;
  let calls=0;
  const limited=new OnlineLyricsClient(async()=>{calls++;return json(429,{},{"retry-after":"80"});});
  assert.deepEqual(await limited.find(key,clip,signal),{state:"rate-limited"});
  assert.deepEqual(await limited.find(key,clip,signal),{state:"rate-limited"});
  assert.equal(calls,1);
  const blocked=new OnlineLyricsClient(async()=>{calls++;return json(403,{});});
  assert.deepEqual(await blocked.find(key,clip,signal),{state:"unavailable"});
  assert.equal(calls,2);
});

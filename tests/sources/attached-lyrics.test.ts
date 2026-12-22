/*! Copyright (c) 2026 Whale Song contributors. SPDX-License-Identifier: AGPL-3.0-only */
import assert from "node:assert/strict";
import test from "node:test";
import type { SongRecord, TrackRecord } from "../../src/core/model.ts";
import { attachedLyricsForTrack, readOriginalLrc, sameLrcName } from "../../src/sources/attached-lyrics.ts";

test("attached LRC can only be matched to the explicitly selected song or one same-name audio",()=>{
  assert.ok(sameLrcName("杨柳.LRC","杨柳.mp3"));
  assert.equal(sameLrcName("../杨柳.lrc","杨柳.mp3"),false);
  assert.equal(sameLrcName("杨柳（现场版）.lrc","杨柳.mp3"),false);
  assert.equal(readOriginalLrc("没有时间戳"),undefined);
});

test("an attached source LRC reaches the linked cover only and offsets a known selection",()=>{
  const song={id:"song1",durationSec:40,attachedLyrics:readOriginalLrc("[00:02.00]风声\n[00:04.00]晚风\n[00:09.00]灯塔\n[00:21.00]月升")} as SongRecord;
  const track={songId:"song1",rangeStartSec:3,rangeDurationSec:9,durationSec:9,outputKind:"clip"} as TrackRecord;
  assert.deepEqual(attachedLyricsForTrack(track,song),{timed:true,rows:[{ms:0,text:"风声"},{ms:1000,text:"晚风"},{ms:6000,text:"灯塔"}]});
  assert.equal(attachedLyricsForTrack({...track,songId:"song2"},song),undefined);
  assert.equal(attachedLyricsForTrack({...track,rangeStartSec:null},song),undefined);
  assert.equal(attachedLyricsForTrack(track,{...song,durationSec:15}),undefined);
});

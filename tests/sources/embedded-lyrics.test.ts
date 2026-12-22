/*! Copyright (c) 2026 Whale Song contributors. SPDX-License-Identifier: AGPL-3.0-only */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { lyricsForOutput, readEmbeddedLyrics } from "../../src/sources/embedded-lyrics.ts";

function safeSize(n: number) { return Buffer.from([n>>>21,(n>>>14)&127,(n>>>7)&127,n&127]); }
function frame(id: string, data: Buffer, version: number) {
  const header = Buffer.alloc(10);
  header.write(id);
  if (version===3) header.writeUInt32BE(data.length,4);
  else safeSize(data.length).copy(header,4);
  return Buffer.concat([header,data]);
}

async function audio(t: {after(f:()=>unknown):void}, bytes: Buffer) {
  const root = await mkdtemp(join(tmpdir(),"whale-lyrics-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const path = join(root,"example.audio");
  await writeFile(path,bytes);
  return path;
}
const id3 = (body: Buffer, version=4) =>
  Buffer.concat([Buffer.from([73,68,51,version,0,0]),safeSize(body.length),body,Buffer.from([0xff,0xfb])]);

test("ID3 SYLT groups syllables by line and produces a clip-relative timeline", async t => {
  const rows = [[300,"小"],[400,"船"],[900,"\n已靠岸"],[1200,"\n夜色浅"],[3900,"\n下一句"]] as const;
  const entries = rows.map(([ms,text])=>{
    const stamp=Buffer.alloc(4);stamp.writeUInt32BE(ms);
    return Buffer.concat([Buffer.from(text+"\0"),stamp]);
  });
  const path=await audio(t,id3(frame("SYLT",Buffer.concat([Buffer.from([3,122,104,111,2,1,0]),...entries]),4)));
  const parsed=await readEmbeddedLyrics(path);
  assert.deepEqual(parsed,{timed:true,rows:[{ms:300,text:"小船"},{ms:900,text:"已靠岸"},{ms:1200,text:"夜色浅"},{ms:3900,text:"下一句"}]});
  assert.deepEqual(lyricsForOutput(parsed,{full:false,startSec:1,plannedSec:2,actualSec:2}),
    {timed:true,rows:[{ms:0,text:"已靠岸"},{ms:200,text:"夜色浅"}]});
  assert.deepEqual(lyricsForOutput(parsed,{full:true,startSec:0,plannedSec:4,actualSec:3}),
    {timed:false,rows:["小船","已靠岸","夜色浅","下一句"].map(text=>({ms:null,text}))});
  assert.equal(lyricsForOutput(parsed,{full:false,startSec:null,plannedSec:2,actualSec:2}),undefined);
});

test("ID3v2.3 UTF-16 plain lyrics are displayed on full outputs only", async t => {
  const payload=Buffer.concat([Buffer.from([1,122,104,111,0,0,0xff,0xfe]),Buffer.from("晚风\n划过码头","utf16le")]);
  const parsed=await readEmbeddedLyrics(await audio(t,id3(frame("USLT",payload,3),3)));
  assert.deepEqual(parsed,{timed:false,rows:[{ms:null,text:"晚风"},{ms:null,text:"划过码头"}]});
  assert.equal(lyricsForOutput(parsed,{full:false,startSec:0,plannedSec:4,actualSec:4}),undefined);
});

test("FLAC lyrics comments understand embedded LRC with offsets and ignore package artwork", async t => {
  const le=(n:number)=>{const b=Buffer.alloc(4);b.writeUInt32LE(n);return b;};
  const comment=Buffer.from("LYRICS=[offset:50]\n[00:00.350]潮水\n[00:01.050]月光");
  const block=Buffer.concat([le(0),le(1),le(comment.length),comment]);
  const header=Buffer.alloc(4);header[0]=128|4;header.writeUIntBE(block.length,1,3);
  assert.deepEqual(await readEmbeddedLyrics(await audio(t,Buffer.concat([Buffer.from("fLaC"),header,block]))),
    {timed:true,rows:[{ms:300,text:"潮水"},{ms:1000,text:"月光"}]});
});

test("ordinary tagless audio and incomplete tag leave the cover without embedded lyrics", async t => {
  assert.equal(await readEmbeddedLyrics(await audio(t,Buffer.from("RIFF-no-lyrics"))),undefined);
  assert.equal(await readEmbeddedLyrics(await audio(t,Buffer.from([73,68,51,4,0,0,0,0,5,0]))),undefined);
});

test("FFmpeg-style TXXX/USLT with embedded LRC inherits timestamps", async t => {
  const payload = Buffer.concat([Buffer.from([3]),Buffer.from("USLT\0[00:00.50]灯亮\n[00:02.25]小船归来\0")]);
  const parsed=await readEmbeddedLyrics(await audio(t,id3(frame("TXXX",payload,4))));
  assert.deepEqual(parsed,{timed:true,rows:[{ms:500,text:"灯亮"},{ms:2250,text:"小船归来"}]});
});

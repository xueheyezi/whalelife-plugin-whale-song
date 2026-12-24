import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GEQUHAI } from "../../src/sources/gequhai.ts";
import { gequhaiFixture, page, audio, target } from "./gequhai-fixture.ts";
import { SongSource } from "../../src/sources/import.ts";

const signal=AbortSignal.timeout(20000);
const url=GEQUHAI+"/";

test("普通 MP3 只在选择歌词时绑定同曲时间轴，拒绝复用旧歌词",async()=>{
  const {api}=gequhaiFixture();
  const [row]=await api.search(url,"测试曲",signal);
  const file=await api.download(url,row,signal,500000,{lyrics:true});
  assert.equal(file.sourceUrl,GEQUHAI);
  assert.equal((await api.companion(url,row,signal))?.rows[1].ms,2000);
  await api.download(url,row,signal,500000);
  assert.equal(await api.companion(url,row,signal),undefined);
  const absent=gequhaiFixture(page.split("<div")[0]).api;
  const [noLyrics]=await absent.search(url,"测试曲",signal);
  assert.equal((await absent.download(url,noLyrics,signal,500000,{lyrics:true})).extension,".mp3");
  assert.equal(await absent.companion(url,noLyrics,signal),undefined);
});

test("歌曲海首页匿名 Cookie 握手同时适用于搜索和普通 MP3 下载",async()=>{
  const {api}=gequhaiFixture(page,target,audio,true);
  const [row]=await api.search(url,"测试曲",signal);
  const file=await api.download(url,row,signal,500000,{lyrics:true});
  assert.equal(file.extension,".mp3");
  assert.equal((await api.companion(url,row,signal))?.rows[1].ms,2000);
});

test("歌曲海拒绝站点拒绝响应、网盘、错曲、外域、假文件和超限文件",async()=>{
  for(const sample of [
    gequhaiFixture(page,""),gequhaiFixture(page.replace("'0'","'1'")),gequhaiFixture(page.replace("'123'","'321'")),
    gequhaiFixture(page,"https://untrusted.example/test.mp3"),gequhaiFixture(page,"https://127.0.0.1/test.mp3"),
    gequhaiFixture(page,target,Buffer.alloc(210000)),gequhaiFixture(page,target,Buffer.alloc(2)),
    gequhaiFixture(page,target,Buffer.concat([audio,audio])),
  ]){
    const [row]=await sample.api.search(url,"测试曲",signal);
    await assert.rejects(sample.api.download(url,row,signal,300000),/原站|普通 MP3/);
  }
});

test("临时音频通过时长校验才入库，失败无残留",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"gequhai-test-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const {api}=gequhaiFixture();
  const [row]=await api.search(url,"测试曲",signal);
  const file=await api.download(url,row,signal,500000);
  for(const seconds of [undefined,12,NaN]){
    const source=new SongSource({probeDuration:async path=>{assert.match(path,/\.mp3\.part$/);return seconds;}});
    await assert.rejects(source.importDownloadedAudio(row,file,dir,{signal,maxBytes:500000}),/时长|不足/);
    assert.deepEqual(await readdir(dir),[]);
  }
  const source=new SongSource({probeDuration:async()=>180});
  const asset=await source.importDownloadedAudio(row,file,dir,{signal,maxBytes:500000});
  assert.equal(asset.durationSec,180);
  assert.deepEqual(await readdir(dir),[asset.filename]);
});

/*! Copyright (c) 2026 Whale Song contributors. SPDX-License-Identifier: AGPL-3.0-only */
import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GEQUHAI } from "../../src/sources/gequhai.ts";
import { gequhaiFixture, page, audio, target } from "./gequhai-fixture.ts";
import { SongSource } from "../../src/sources/import.ts";
import { WebsiteClient } from "../../src/sources/public-website.ts";
import type { SafeHttpResponse } from "../../src/sources/pinned-https.ts";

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

test("歌曲海接受当前观察到的两个固定媒体主机",async()=>{
  for(const host of ["car-er.kuwo.cn","car-lv.kuwo.cn"]){
    const {api}=gequhaiFixture(page,`https://${host}/test.mp3`,audio);
    const [row]=await api.search(url,"测试曲",signal);
    const file=await api.download(url,row,signal,500000);
    assert.equal(file.extension,".mp3");
    assert.equal(file.sourceUrl,GEQUHAI);
  }
});

test("歌曲海裸域经 www 跳转仍完成握手，下载标记不会吞掉曲目详情页",async()=>{
  const calls:Array<{host:string,path:string,cookie?:string}>=[];
  const api=new WebsiteClient(async()=>[{address:"8.8.8.8",family:4}],async (request):Promise<SafeHttpResponse>=>{
    const u=request.target.url;
    calls.push({host:u.hostname,path:u.pathname,cookie:request.headers.Cookie});
    const ok=(body:string)=>({status:200,headers:{"content-type":"text/html"},body:Buffer.from(body)});
    if(u.hostname==="gequhai.com") return {status:301,headers:{location:"https://www.gequhai.com/"},body:Buffer.alloc(0)};
    if(u.pathname==="/" && !request.headers.Cookie) {
      return {status:403,headers:{"set-cookie":"gequhai_guest=fixture; Path=/; Secure"},body:Buffer.alloc(0)};
    }
    if(u.pathname==="/") return ok("home");
    if(u.pathname==="/search") {
      assert.equal(u.searchParams.get("s"),"测试曲");
      return ok('<table><tr><td>1</td><td><a href="/play/123" download>测试曲</a></td><td>歌手甲</td></tr></table>');
    }
    throw new Error("unexpected URL " + u.href);
  });
  const [row]=await api.search("https://gequhai.com/","测试曲",signal);
  assert.equal(row.pageUrl,"https://www.gequhai.com/play/123");
  assert.equal(row.downloadUrl,"");
  assert.deepEqual(calls.map(({host,path})=>[host,path]),[
    ["gequhai.com","/"],
    ["www.gequhai.com","/"],
    ["www.gequhai.com","/"],
    ["www.gequhai.com","/search"],
  ]);
  assert.equal(calls[1].cookie,undefined);
  assert.match(calls[2].cookie ?? "",/gequhai_guest=fixture/);
  assert.match(calls[3].cookie ?? "",/gequhai_guest=fixture/);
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

/*! Copyright (c) 2026 Whale Song contributors. SPDX-License-Identifier: AGPL-3.0-only */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WebsiteClient } from "../../src/sources/public-website.ts";
import { websiteUrl, explicitMusicSite, sanitiseSavedMusicSite } from "../../src/sources/configured-site.ts";
import { MemoryConfigAccess, StateRepository } from "../../src/core/store.ts";
import { CoverCoordinator } from "../../src/pipeline/coordinator.ts";
import { SongSource } from "../../src/sources/import.ts";
import { WhaleSongActions } from "../../src/web/actions.ts";
import type { JobQueue } from "../../src/jobs/queue.ts";
import type { UploadStore } from "../../src/web/uploads.ts";
import type { SafeTransport } from "../../src/sources/pinned-https.ts";

const dns=async()=>[{address:"8.8.8.8",family:4}];
const ok=(source:string|Buffer)=>({status:200,headers:{},body:Buffer.from(source)});
const signal=AbortSignal.timeout(15000);
const home="https://music.example.org/";
const form='<form action="/find"><input type="search" name="keyword"></form>';
const table='<ul><li><a href="/song/101">测试原曲</a><span class="artist">作者</span><span>03:12</span></li></ul>';
const settings={url:"music.example.org",mode:"website",confirmed:true,qqFallback:false,studioLyricsConsent:true};

test("普通网站接受裸域名，拒绝私网、账号和非 HTTPS，保留独立授权",async()=>{
  const cfg=explicitMusicSite(settings.url,true,false,true,"website");
  assert.equal(cfg.url,home);
  assert.deepEqual(sanitiseSavedMusicSite(cfg),cfg);
  assert.throws(()=>explicitMusicSite(home,false,false,true,"website"));
  for(const url of ["127.0.0.1","file:///x","http://example.org","user@site.example.net","localhost","example.org/?token=secret","https://site.example.org:8080"]){
    assert.throws(()=>websiteUrl(url));
  }
  let contacted=false;
  const api=new WebsiteClient(async()=>[{address:"192.168.1.5",family:4}],async()=>{contacted=true;return ok(form)});
  await assert.rejects(api.search(home,"歌名",signal),/私有网络/);
  assert.equal(contacted,false);
});

test("搜索结果只允许同站下载，不采信伪造链接和非音频文件",async()=>{
  for(const fake of [ok("<body>not audio</body>"),{status:302,headers:{location:"https://cdn.example.org/x.mp3"},body:Buffer.alloc(0)}]){
    const api=new WebsiteClient(dns,async req=>{
      assert.equal(req.target.url.origin,new URL(home).origin);
      if(req.purpose==="bootstrap")return ok(form);
      if(req.purpose==="search")return ok('<a href="//other.example.org/song/99">不匹配</a><a download href="/sound.mp3">原曲</a>');
      return fake;
    });
    const hits=await api.search(home,"原曲",signal);
    assert.equal(hits.length,1);
    await assert.rejects(api.download(home,{...hits[0]},signal,4096),/重新搜索/);
    await assert.rejects(api.download(home,hits[0],signal,4096),/有效音频|跳转/);
  }
});

test("首页可以规范化到 www，搜索和音频固定在该站，多首歌词不随意绑定",async()=>{
  const audio=Buffer.alloc(4096); audio.write("RIFF"); audio.write("WAVE",8);
  const api=new WebsiteClient(dns,async req=>{
    const u=req.target.url;
    if(u.href===home) return {status:301,headers:{location:"https://www.music.example.org/app/"},body:Buffer.alloc(0)};
    assert.equal(u.origin,"https://www.music.example.org");
    if(u.pathname==="/app/")return ok('<form action="search"><input type="search" name="songName"></form>');
    if(u.pathname==="/app/search"){
      assert.equal(u.searchParams.get("songName"),"测试");
      return ok('<li><a href="test.wav">测试</a><a href="a.lrc">歌词</a><a href="b.lrc">歌词</a></li>');
    }
    assert.equal(u.pathname,"/app/test.wav");
    return ok(audio);
  });
  const [row]=await api.search(home,"测试",signal);
  assert.equal(row.lyricUrl,undefined);
  assert.equal((await api.download(home,row,signal,8192)).bytes.length,4096);
});

test("歌曲海缺少普通 MP3 播放信息时提示原站处理，不启动浏览器",async()=>{
  const site=websiteUrl("gequhai.com").href;
  const api=new WebsiteClient(dns,async req=>{
    if(req.target.url.pathname==="/search"){
      assert.equal(req.target.url.searchParams.get("s"),"茉莉花");
      return ok('<table><tr><td>1</td><td><a href="/play/123">茉莉花</a></td><td>测试</td></tr></table>');
    }
    return ok('<a id="btn-download-mp3">下载歌曲</a>');
  });
  const [row]=await api.search(site,"茉莉花",signal);
  assert.equal(row.artist,"测试"); assert.equal(row.pageUrl,site+"play/123");
  await assert.rejects(api.download(site,row,signal,4096),/原站/);
});

test("创作室从普通网站搜索、下载、导入、绑定歌词，且不泄露或沿用音乐库密钥",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"song-site-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const audio=Buffer.alloc(4096);audio.write("RIFF");audio.write("WAVE",8);
  const transport:SafeTransport=async req=>{
    assert.equal(req.method,"GET");
    assert.equal(req.body,undefined);
    assert.ok(!JSON.stringify(req.headers).includes("fixture-only"));
    const u=req.target.url;
    if(u.pathname==="/") return ok(form);
    if(u.pathname==="/find"){assert.equal(u.searchParams.get("keyword"),"测试原曲");return ok(table);}
    if(u.pathname==="/song/101") return ok('<a download href="/music.wav">下载歌曲</a><a href="/music.lrc">下载歌词</a>');
    if(u.pathname==="/music.wav") return ok(audio);
    if(u.pathname==="/music.lrc")return ok("[00:00.00]开始\n[00:03.00]测试");
    throw Error("wrong URL");
  };
  const repo=new StateRepository(new MemoryConfigAccess());
  await repo.update(state=>{state.settings.directories.songs=dir});
  const coordinator=new CoverCoordinator({repo,dataRoot:dir,website:new WebsiteClient(dns,transport),
    source:new SongSource({probeDuration:async()=>192})});
  const actions=new WhaleSongActions({repo,queue:{} as JobQueue,uploads:{} as UploadStore,coordinator,
    health:async()=>({components:[],onboardingComplete:true,qq:{available:false,voiceApi:false,detail:"offline"}})});
  const call=(action:string,body:Record<string,unknown>,remote=false)=>actions.action(action,body,{remote});
  await call("save-music-site",{...settings,mode:"library",url:"https://library.example.org/",apiKey:"fixture-only-1234567"});
  const old=(await repo.read()).settings.musicSite!;
  await assert.rejects(call("save-music-site",{...settings,apiKey:"fixture-only-1234567"}),/密钥/);
  await call("save-music-site",settings);
  assert.equal(coordinator.configuredMusicReady(old.revision),false);
  assert.equal((await actions.state({remote:false})).config.musicSite.credentialReady,true);
  assert.equal((await actions.state({remote:true})).config.musicSite.url,"");
  await assert.rejects(call("search-music-site",{query:"测试原曲"},true),/主机/);
  const {results}=await call("search-music-site",{query:"测试原曲"}) as {results:{id:string;durationSec:number}[]};
  assert.equal(results[0].durationSec,192);
  const args={resultId:results[0].id,confirmed:true};
  await assert.rejects(call("import-music-site",{...args,confirmed:false}));
  const saved=await call("import-music-site",args) as {lyricStatus:string};
  assert.equal(saved.lyricStatus,"saved");
  const song=(await repo.read()).songs[0];
  assert.equal(song.attachedLyrics?.rows[1].ms,3000);
  assert.deepEqual(await readFile(song.localPath!),audio);
  await assert.rejects(call("import-music-site",args),/重新搜索/);
});

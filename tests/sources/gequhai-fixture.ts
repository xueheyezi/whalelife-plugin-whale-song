/*! Copyright (c) 2026 Whale Song contributors. SPDX-License-Identifier: AGPL-3.0-only */
import { strict as assert } from "node:assert";
import { GEQUHAI } from "../../src/sources/gequhai.ts";
import { WebsiteClient } from "../../src/sources/public-website.ts";
import type { SafeTransport } from "../../src/sources/pinned-https.ts";
export const target="https://car-er.kuwo.cn/test.mp3";
export const audio=Buffer.alloc(210000);
audio.write("ID3");
export const page=`<script>window.play_id = 'abc12def34'; window.mp3_id = '123'; window.mp3_type = '0';</script>
  <div id="content-lrc2">[00:00.00]开始<br>[00:02.00]继续</div>`;

export function gequhaiFixture(html=page,cdn=target,media=audio,challenge=false){
  const calls:string[]=[];
  const transport:SafeTransport=async req=>{
    const u=req.target.url;
    calls.push(u.pathname);
    const ok=(data:string|Buffer,headers:Record<string,string>={})=>({status:200,body:Buffer.from(data),headers});
    if(u.origin===GEQUHAI){
      if(u.pathname==="/search")return ok('<table><tr><td>1</td><td><a href="/play/123">测试曲</a></td><td>歌手甲</td></tr></table>');
      if(u.pathname==="/") {
        if(challenge && req.headers.Cookie!=="test=one") {
          return {status:403,body:Buffer.alloc(0),headers:{"set-cookie":"test=one; Secure; HttpOnly"}};
        }
        return ok("home",{"set-cookie":"test=one; Secure; HttpOnly"});
      }
      assert.equal(req.headers.Cookie,"test=one");
      if(u.pathname==="/play/123")return ok(html);
      assert.equal(u.pathname,"/api/music");
      assert.equal(req.method,"POST");
      assert.equal(req.body,"id=abc12def34&type=0&uid=123");
      assert.equal(req.headers.Referer,GEQUHAI+"/play/123");
      return ok(JSON.stringify(cdn?{code:200,data:{url:cdn}}:{code:403}));
    }
    assert.equal(u.href,cdn || target);
    assert.deepEqual(Object.keys(req.headers),["User-Agent"]);
    return ok(media,{"content-type":"audio/mpeg"});
  };
  const api=new WebsiteClient(async()=>[{address:"8.8.8.8",family:4}],transport);
  return {api,calls};
}

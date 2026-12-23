/*! Copyright (c) 2026 Whale Song contributors. SPDX-License-Identifier: AGPL-3.0-only */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import test from "node:test";
import { createPinnedAssetFetch, fetchPinnedAsset } from "../../src/runtime/asset-fetch.ts";
import { ExternalHttpTransport } from "../../src/external/transport.ts";
import type { ExternalEngineConfig } from "../../src/external/types.ts";

async function listening(server: HttpServer) {
  await new Promise<void>((resolve) => server.listen(0,"127.0.0.1",resolve));
  return (server.address() as AddressInfo).port;
}
function localProxyEnv(proxy: string, noProxy: string, run: () => Promise<void>) {
  return (async () => {
    const keys = ["http_proxy","HTTP_PROXY","https_proxy","HTTPS_PROXY","all_proxy","ALL_PROXY","no_proxy","NO_PROXY"];
    const previous = Object.fromEntries(keys.map(key => [key,process.env[key]]));
    try {
      for (const key of keys) delete process.env[key];
      // A test process only: no proxy or network setting is changed on the host.
      process.env.http_proxy = proxy;
      process.env.https_proxy = proxy;
      process.env.no_proxy = noProxy;
      await run();
    } finally {
      for (const key of keys) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    }
  })();
}

test("private HTTP engine refuses configured proxy, respects explicit LAN exception; installer denies private DNS", async (t) => {
  let originHits=0,proxyHits=0;
  const origin = createHttpServer((_req,res)=>{ originHits++; res.setHeader("content-type","application/json"); res.end('{"ok":true}'); });
  const proxy = createHttpServer((_req,res)=>{ proxyHits++; res.statusCode=403; res.end(); });
  proxy.on("connect",(_req,socket)=>{proxyHits++;socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");});
  const port=await listening(origin), proxyPort=await listening(proxy);
  t.after(()=>{origin.closeAllConnections();origin.close();proxy.closeAllConnections();proxy.close();});
  const config:ExternalEngineConfig={version:1,id:"neutral-fixture",url:`http://127.0.0.1:${port}`,token:"fixture-private"};
  await localProxyEnv(`http://127.0.0.1:${proxyPort}`,"",async()=>{
    await assert.rejects(new ExternalHttpTransport().getJson(config,"/v1/health"),{code:"proxy_incompatible"});
    assert.equal(originHits,0); assert.equal(proxyHits,0);
  });
  await localProxyEnv(`http://127.0.0.1:${proxyPort}`,"127.0.0.1",async()=>{
    assert.deepEqual((await new ExternalHttpTransport().getJson(config,"/v1/health")).value,{ok:true});
    assert.equal(originHits,1); assert.equal(proxyHits,0);
    await assert.rejects(fetchPinnedAsset(new URL("https://127.0.0.1/fixture"),{redirect:"manual"}),{code:"unsafe_url"});
    assert.equal(originHits,1); assert.equal(proxyHits,0);
  });
});

test("pinned installer streams Range through selected real CONNECT proxy, no redirect or direct fallback", async (t) => {
  // This fixture is isolated under a test temp directory and uses no real songs,
  // external network, or private CA. On systems without OpenSSL, explicitly skip.
  try { execFileSync("openssl",["version"],{stdio:"ignore"}); }
  catch { t.skip("OpenSSL unavailable for isolated HTTPS fixture"); return; }
  const temp=await mkdtemp(join(tmpdir(),"whale-asset-proxy-fixture-"));
  const keyPath=join(temp,"key.pem"),certPath=join(temp,"ca.pem");
  t.after(()=>rm(temp,{recursive:true,force:true}));
  execFileSync("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-days","2","-keyout",keyPath,"-out",certPath,"-subj","/CN=assets-fixture.invalid","-addext","subjectAltName=DNS:assets-fixture.invalid","-addext","basicConstraints=critical,CA:TRUE"],{stdio:"ignore"});
  const cert=await readFile(certPath,"utf8");
  const oldCerts=getCACertificates("default");
  setDefaultCACertificates([...oldCerts,cert]);
  t.after(()=>setDefaultCACertificates(oldCerts));
  const originHits: Array<{path:string;host:string|undefined;range:string|undefined}> = [];
  let pendingBody:(()=>void)|undefined;
  const origin=createHttpsServer({key:await readFile(keyPath),cert},(req,res)=>{
    originHits.push({path:req.url??"",host:req.headers.host,range:req.headers.range});
    if(req.url==="/redirect") {res.writeHead(302,{Location:"/never"});res.end();return;}
    res.writeHead(206,{"Content-Length":"3","Content-Range":"bytes 2-4/5","Content-Type":"application/octet-stream"});
    res.flushHeaders(); pendingBody=()=>res.end("cde");
  });
  const port=await listening(origin);
  let deny=false;
  const connectAuthorities:string[]=[];
  const tunnelSockets=new Set<Socket>();
  const proxy=createHttpServer((_req,res)=>{res.statusCode=405;res.end();});
  proxy.on("connect",(req,socket,head)=>{
    connectAuthorities.push(req.url??"");
    assert.equal(req.headers.authorization,undefined);
    if(deny || req.url!==`127.0.0.1:${port}`) {socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");return;}
    const client=socket as Socket;
    tunnelSockets.add(client); client.once("close",()=>tunnelSockets.delete(client));
    const upstream=connect(port,"127.0.0.1",()=>{
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if(head.length) upstream.write(head);
      upstream.pipe(client); client.pipe(upstream);
    });
    tunnelSockets.add(upstream); upstream.once("close",()=>tunnelSockets.delete(upstream));
    upstream.on("error",()=>client.destroy()); client.on("error",()=>upstream.destroy());
  });
  const proxyPort=await listening(proxy);
  t.after(()=>{for(const socket of tunnelSockets)socket.destroy();origin.closeAllConnections();origin.close();proxy.closeAllConnections();proxy.close();});
  // Test seam for the already validated IP, not used by the real default adapter.
  const requestAsset=createPinnedAssetFetch(async url=>({url,address:"127.0.0.1",family:4}));
  const base=`https://assets-fixture.invalid:${port}`;
  await localProxyEnv(`http://127.0.0.1:${proxyPort}`,"",async()=>{
    const response=await requestAsset(`${base}/file`,{redirect:"manual",headers:{Range:"bytes=2-"}});
    assert.equal(response.status,206);
    assert.equal(response.headers.get("content-range"),"bytes 2-4/5");
    assert.ok(pendingBody,"response headers reached before body was released");
    pendingBody(); assert.equal(await response.text(),"cde");
    assert.deepEqual(originHits,[{path:"/file",host:`assets-fixture.invalid:${port}`,range:"bytes=2-"}]);
    const redirect=await requestAsset(`${base}/redirect`,{redirect:"manual"});
    assert.equal(redirect.status,302); assert.equal(redirect.headers.get("location"),"/never");
    await redirect.body?.cancel().catch(()=>{});
    deny=true;
    await assert.rejects(requestAsset(`${base}/must-not-connect`,{redirect:"manual"}));
    assert.deepEqual(originHits.map(x=>x.path),["/file","/redirect"]);
    assert.deepEqual(connectAuthorities,Array(3).fill(`127.0.0.1:${port}`));
  });
});

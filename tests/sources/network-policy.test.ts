import assert from "node:assert/strict";
import test from "node:test";
import {proxyBypass,resolveNetworkProxy} from "../../src/sources/network-policy.ts";

const target=new URL("https://library.example.net/rest/search3");
test("operator proxy bypass is evaluated against original origin and HTTP port, not a resolved IP",()=>{
  assert.equal(proxyBypass(target,"library.example.net:443"),true);
  assert.equal(proxyBypass(target,"library.example.net:80"),false);
  assert.equal(proxyBypass(target,"*.example.net"),true);
  assert.equal(proxyBypass(new URL("https://example.net/"),"*.example.net"),false);
  assert.equal(proxyBypass(new URL("https://differentexample.net/"),".example.net"),false);
  assert.equal(proxyBypass(target,"8.8.8.8,192.168.0.0/16,192.168.1.1-192.168.9.1"),false);
  assert.equal(proxyBypass(new URL("https://192.168.4.10/"),"192.168.0.0/16"),true);
  assert.equal(proxyBypass(new URL("http://[::1]:9270/"),"[::1]:9270"),true);
  assert.equal(proxyBypass(new URL("http://[::1]:9271/"),"[::1]:9270"),false);
});

test("explicit process proxy and no-proxy rules precede OS resolution; unsupported proxy never silently selects direct",async()=>{
  let calls=0;
  const fromSystem=async(url:URL)=>{calls++;assert.equal(url.href,target.href);return new URL("http://os.example.net:8080/");};
  const network=(env:NodeJS.ProcessEnv)=>({env,platform:"linux" as const,fromSystem});
  assert.equal((await resolveNetworkProxy(target,undefined,network({})))?.hostname,"os.example.net");
  assert.equal(calls,1);
  assert.equal((await resolveNetworkProxy(target,undefined,network({HTTPS_PROXY:"http://env.example.net:3128/"})))?.hostname,"env.example.net");
  assert.equal(await resolveNetworkProxy(target,undefined,network({HTTPS_PROXY:"http://env.example.net:3128",NO_PROXY:"library.example.net"})),undefined);
  await assert.rejects(resolveNetworkProxy(target,undefined,network({HTTPS_PROXY:"socks5://proxy.example.net:1080"})),/没有改用直连/);
  await assert.rejects(resolveNetworkProxy(target,undefined,network({HTTPS_PROXY:"https://invalid.example.net/path"})),/没有改用直连/);
  assert.equal(calls,1);
});

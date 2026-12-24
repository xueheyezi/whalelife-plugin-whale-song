import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { connect, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import test from "node:test";
import { createPinnedHttpsTransport } from "../../src/sources/pinned-https.ts";
import {proxyBypass,resolveNetworkProxy} from "../../src/sources/network-policy.ts";
import { JbsouClient } from "../../src/sources/jbsou.ts";
import { WebsiteClient } from "../../src/sources/public-website.ts";
import { createSelfSignedTestCert } from "./test-cert.ts";

async function listen(server: ReturnType<typeof createHttpServer>): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not listen on TCP");
  return address.port;
}

async function withEnv<T>(patch: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
  const keys = [...new Set([...Object.keys(patch), "http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY", "no_proxy", "NO_PROXY"])];
  const before = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    for (const key of keys) delete process.env[key];
    for (const [key, value] of Object.entries(patch)) if (value !== undefined) process.env[key] = value;
    return await run();
  } finally {
    for (const key of keys) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key]!;
    }
  }
}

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

test("real JbsouClient and WebsiteClient route every TCP connection through CONNECT proxy and never fall back direct", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "ws-proxy-review-"));
  const keyPath = join(temp, "key.pem"), certPath = join(temp, "ca.pem");
  t.after(() => rm(temp, { recursive: true, force: true }));
  const pair = createSelfSignedTestCert("www.jbsou.cn");
  await writeFile(keyPath, pair.key);
  await writeFile(certPath, pair.cert);
  const cert = pair.cert;
  const oldCerts = getCACertificates("default");
  setDefaultCACertificates([...oldCerts, cert]);
  t.after(() => setDefaultCACertificates(oldCerts));

  let originHits = 0;
  const origin = createHttpsServer({ key: await readFile(keyPath), cert }, (req, res) => {
    originHits += 1;
    if (req.method === "GET" && req.url === "/") {
      res.writeHead(200, { "Content-Type": "text/html", "Set-Cookie": "mk_visit=guest123; Path=/" });
      res.end('<form action="/find"><input type="search" name="keyword"></form>');
      return;
    }
    if (req.method === "POST" && req.url === "/") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: 200, data: [{ songid: "s1", name: "测试曲", artist: "歌手", durationSec: 180,
        url: "https://www.jbsou.cn/api.php?get=url&id=s1&type=wy" }] }));
      return;
    }
    if (req.url?.startsWith("/find")) {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end('<ul><li><a href="/song/1">测试曲</a></li></ul>');
      return;
    }
    res.writeHead(404); res.end();
  });
  const originPort = await listen(origin);
  let deny = false;
  let resetAttempts = 0;
  const connectTargets: string[] = [];
  const proxy = createHttpServer((_req, res) => { res.writeHead(405); res.end(); });
  proxy.on("connect", (req, socket, head) => {
    connectTargets.push(req.url ?? "");
    if (resetAttempts > 0) {
      resetAttempts -= 1;
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      socket.destroy();
      return;
    }
    if (deny || !["www.jbsou.cn:443", "wrong.example.net:443"].includes(req.url ?? "")) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    const upstream = connect(originPort, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(socket); socket.pipe(upstream);
    });
    socket.on("error", () => upstream.destroy());
    upstream.on("error", () => socket.destroy());
  });
  const proxyPort = await listen(proxy);
  t.after(() => { origin.closeAllConnections(); origin.close(); proxy.closeAllConnections(); proxy.close(); });

  // Record every non-loopback TCP connect initiated by plugin code in this process.
  const nonLoopbackConnects: string[] = [];
  const originalConnect = Socket.prototype.connect;
  Socket.prototype.connect = function (...args: unknown[]) {
    for (const arg of args) {
      if (arg && typeof arg === "object" && "host" in arg && typeof (arg as { host?: unknown }).host === "string") {
        const h = (arg as { host: string }).host;
        if (!h.startsWith("127.") && h !== "localhost" && h !== "::1") nonLoopbackConnects.push(h);
      } else if (typeof arg === "string" && !arg.startsWith("127.") && arg !== "localhost" && arg !== "::1" && !/^\d+$/.test(arg)) {
        nonLoopbackConnects.push(arg);
      }
    }
    // @ts-expect-error Forwarding overloaded connect arguments unchanged.
    return originalConnect.apply(this, args);
  };
  t.after(() => { Socket.prototype.connect = originalConnect; });

  const publicIpResolve = async () => [{ address: "93.184.216.34", family: 4 as const }];
  const client = new JbsouClient({ resolve: publicIpResolve });
  const web = new WebsiteClient(publicIpResolve);
  await withEnv({ HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`, HTTP_PROXY: `http://127.0.0.1:${proxyPort}`, NO_PROXY: "", no_proxy: "" }, async () => {
    const hits = await client.search("测试曲");
    assert.equal(hits[0]?.title, "测试曲");
    const generic = await web.search("https://www.jbsou.cn/", "测试曲", AbortSignal.timeout(10000));
    assert.ok(Array.isArray(generic));
    assert.ok(originHits >= 3, `expected tunneled origin hits, got ${originHits}`);
    assert.ok(connectTargets.length >= 3);
    assert.ok(connectTargets.every((value) => value === "www.jbsou.cn:443"), `unexpected CONNECT authority: ${connectTargets.join(",")}`);

    // Proxy refuses connections: requests must fail without opening any direct TCP connection.
    deny = true;
    const beforeOrigin = originHits;
    const beforeTunnels = connectTargets.length;
    await assert.rejects(client.search("代理拒绝测试"), (error: unknown) => (error as { code?: string }).code === "network");
    await assert.rejects(web.search("https://www.jbsou.cn/", "代理拒绝测试", AbortSignal.timeout(10000)));
    assert.equal(originHits, beforeOrigin, "origin must receive zero requests while proxy denies");
    assert.ok(connectTargets.length > beforeTunnels, "requests must still attempt the configured proxy");
    assert.equal(nonLoopbackConnects.length, 0, `direct connection attempted to ${nonLoopbackConnects.join(",")}`);

    // One reset on an idempotent page lookup retries once through the same
    // resolved proxy, then completes the search without opening a direct socket.
    deny = false;
    resetAttempts = 1;
    const beforeRetry = connectTargets.length;
    const retried = await new JbsouClient({ resolve: publicIpResolve }).search("仅予你的晴天", {
      provider: "kuwo",
    });
    assert.equal(retried[0]?.title, "测试曲");
    assert.equal(connectTargets.length - beforeRetry, 3);

    // A persistent reset is bounded to one retry and never changes route.
    resetAttempts = 5;
    const beforePersistent = connectTargets.length;
    await assert.rejects(
      new JbsouClient({ resolve: publicIpResolve }).search("持续重置测试"),
      { code: "network" },
    );
    assert.equal(connectTargets.length - beforePersistent, 2);
    assert.equal(nonLoopbackConnects.length, 0);

    // POST, downloads, and TLS failures never enter the retry path.
    for (const scenario of [
      { method: "POST", purpose: "search", url: "https://www.jbsou.cn/" },
      { method: "GET", purpose: "download", url: "https://www.jbsou.cn/" },
      { method: "GET", purpose: "search", url: "https://wrong.example.net/" },
    ] as const) {
      resetAttempts = scenario.url.startsWith("https://wrong.") ? 0 : 1;
      const beforeScenario: number = connectTargets.length;
      await assert.rejects(
        createPinnedHttpsTransport()({
          target: {
            url: new URL(scenario.url),
            address: "93.184.216.34",
            family: 4,
          },
          method: scenario.method,
          headers: {},
          timeoutMs: 5000,
          maxBytes: 1024,
          purpose: scenario.purpose,
        }),
        { code: "network" },
      );
      assert.equal(
        connectTargets.length - beforeScenario,
        1,
        `${scenario.method} ${scenario.purpose} ${scenario.url} must not retry`,
      );
    }
    assert.equal(nonLoopbackConnects.length, 0, `direct connection attempted to ${nonLoopbackConnects.join(",")}`);
  });
});

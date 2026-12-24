/*! Copyright (c) 2026 Whale Song contributors. SPDX-License-Identifier: AGPL-3.0-only */
import assert from "node:assert/strict";
import test from "node:test";
import { JbsouClient, type SafeHttpResponse } from "../../src/sources/jbsou.ts";

const dns = async () => [{ address: "8.8.8.8", family: 4 as const }];
const searchResponse = (provider: "netease" | "qq") =>
  Buffer.from(
    JSON.stringify({
      code: 200,
      data: [
        {
          songid: "101",
          name: "绿光",
          artist: "孙燕姿",
          durationSec: 180,
          url: `https://www.jbsou.cn/api.php?get=url&id=101&type=${provider}`,
        },
      ],
    }),
  );
const challengePage = (cookie: string, replacement = "/") =>
  Buffer.from(
    `<script>(function(){try{document.cookie="mk_visit=${cookie};path=/;max-age=43200;SameSite=Lax";}` +
      `catch(e){}location.replace("${replacement}");})();</script>`,
  );

test("JbsouClient completes the strict anonymous script-cookie handshake", async () => {
  const issuedAt = Math.floor(Date.now() / 1000);
  const suffix = "0123456789abcdefabcd";
  const cookie = `${issuedAt}-${suffix}`;
  const seen: Array<{ method: string; cookie?: string; userAgent?: string }> = [];
  const client = new JbsouClient({
    resolve: dns,
    transportForTests: async (request): Promise<SafeHttpResponse> => {
      seen.push({
        method: request.method,
        cookie: request.headers.Cookie,
        userAgent: request.headers["User-Agent"],
      });
      if (request.method === "GET") {
        assert.match(request.headers["User-Agent"], /^Mozilla\/5\.0 .*WhaleSong\/\d+\.\d+\.\d+$/);
        return {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
          body: challengePage(cookie),
        };
      }
      assert.equal(request.method, "POST");
      assert.equal(request.headers.Cookie, `mk_visit=${cookie}`);
      assert.match(request.headers["User-Agent"], /^Mozilla\/5\.0 .*WhaleSong\/\d+\.\d+\.\d+$/);
      const form = new URLSearchParams(request.body ?? "");
      assert.equal(form.get("input"), "绿光");
      assert.equal(form.get("type"), "netease");
      return { status: 200, headers: { "content-type": "application/json" }, body: searchResponse("netease") };
    },
  });

  const hits = await client.search("绿光", { provider: "netease" });
  assert.equal(hits[0]?.title, "绿光");
  assert.equal(hits[0]?.artist, "孙燕姿");
  assert.equal(client.hasAnonymousCookie(), true);
  assert.deepEqual(seen.map((entry) => entry.method), ["GET", "POST"]);
});

test("JbsouClient still accepts an anonymous cookie supplied by Set-Cookie", async () => {
  const client = new JbsouClient({
    resolve: dns,
    transportForTests: async (request): Promise<SafeHttpResponse> => {
      if (request.method === "GET") {
        return {
          status: 200,
          headers: { "content-type": "text/html", "set-cookie": "mk_visit=fixture-guest; Path=/; Secure" },
          body: Buffer.from("<html>煎饼搜</html>"),
        };
      }
      assert.equal(request.headers.Cookie, "mk_visit=fixture-guest");
      return { status: 200, headers: { "content-type": "application/json" }, body: searchResponse("qq") };
    },
  });
  const hits = await client.search("绿光", { provider: "qq" });
  assert.equal(hits[0]?.provider, "qq");
});

test("JbsouClient rejects malformed, redirected, or stale script cookies before searching", async () => {
  const now = Math.floor(Date.now() / 1000);
  const cases = [
    { name: "malformed", body: challengePage("not-a-valid-token"), message: /握手格式无效/ },
    {
      name: "redirect target",
      body: challengePage(`${now}-0123456789abcdefabcd`, "https://other.example.net/"),
      message: /握手格式无效/,
    },
    {
      name: "stale",
      body: challengePage(`${now - 3600}-0123456789abcdefabcd`),
      message: /凭据已过期/,
    },
  ];
  for (const scenario of cases) {
    let postCalls = 0;
    const client = new JbsouClient({
      resolve: dns,
      transportForTests: async (request): Promise<SafeHttpResponse> => {
        if (request.method === "POST") postCalls += 1;
        return { status: 200, headers: { "content-type": "text/html" }, body: scenario.body };
      },
    });
    await assert.rejects(client.search("绿光"), scenario.message, scenario.name);
    assert.equal(postCalls, 0, scenario.name);
    assert.equal(client.hasAnonymousCookie(), false, scenario.name);
  }
});

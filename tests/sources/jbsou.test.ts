import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  JbsouClient,
  detectAudio,
  isPublicIpAddress,
  rankRemoteSongs,
  resolveSupportedSiteUrl,
  scoreRemoteSong,
  type DnsAnswer,
  type ResolvedTarget,
  type SafeHttpRequest,
  type SafeHttpResponse,
} from "../../src/sources/jbsou.ts";
import { SourceError, type RemoteSong } from "../../src/sources/types.ts";

const PUBLIC_A = "93.184.216.34";
const PUBLIC_B = "151.101.1.69";

function response(
  status: number,
  body: string | Uint8Array,
  headers: Record<string, string | string[]> = {},
): SafeHttpResponse {
  return {
    status,
    headers,
    body: typeof body === "string" ? Buffer.from(body) : Buffer.from(body),
  };
}

function resolver(map: Record<string, DnsAnswer[]>, seen: string[] = []): (hostname: string) => Promise<DnsAnswer[]> {
  return async (hostname) => {
    seen.push(hostname);
    return map[hostname] ?? [];
  };
}

function song(overrides: Partial<RemoteSong> = {}): RemoteSong {
  return {
    provider: "netease",
    id: "song-1",
    title: "稻香",
    artist: "周杰伦",
    downloadUrl: "https://www.jbsou.cn/api.php?get=url&type=netease&id=song-1",
    page: 1,
    sourceIndex: 0,
    ...overrides,
  };
}

test("安全地址校验拒绝私有 IPv4、IPv6、映射地址与保留地址", () => {
  for (const address of [
    "127.0.0.1",
    "10.0.0.1",
    "172.16.4.2",
    "192.168.1.8",
    "169.254.10.7",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "fe80::1",
    "fc00::1",
    "::ffff:127.0.0.1",
    "ff02::1",
  ]) {
    assert.equal(isPublicIpAddress(address), false, address);
  }
  assert.equal(isPublicIpAddress(PUBLIC_A), true);
  assert.equal(isPublicIpAddress("2606:4700:4700::1111"), true);
});

test("只接受已适配的煎饼搜站点，任意网站明确拒绝", () => {
  assert.equal(resolveSupportedSiteUrl("https://www.jbsou.cn/?name=x").adapter, "jbsou");
  assert.equal(resolveSupportedSiteUrl("https://jbsou.cn/?type=qq").url.search, "?type=qq");
  for (const value of [
    "http://www.jbsou.cn/",
    "https://www.jbsou.cn:444/",
    "https://user:pass@www.jbsou.cn/",
    "https://music.example.com/",
  ]) {
    assert.throws(
      () => resolveSupportedSiteUrl(value),
      (error: unknown) => error instanceof SourceError,
      value,
    );
  }
});

test("匿名会话只留内存，搜索请求携带正确表单并返回可解析结果", async () => {
  const seenHosts: string[] = [];
  const requests: SafeHttpRequest[] = [];
  const client = new JbsouClient({
    resolve: resolver(
      {
        "www.jbsou.cn": [{ address: PUBLIC_A, family: 4 }],
      },
      seenHosts,
    ),
    transportForTests: async (input) => {
      requests.push(input);
      if (requests.length === 1) {
        return response(200, '<script>document.cookie="mk_visit=anon-123; path=/; HttpOnly"</script>');
      }
      assert.equal(new URLSearchParams(input.body).get("input"), "稻香");
      assert.equal(new URLSearchParams(input.body).get("type"), "qq");
      assert.equal(input.headers.Cookie, "mk_visit=anon-123");
      return response(
        200,
        JSON.stringify({
          code: 200,
          data: [
            {
              name: "稻香",
              artist: "周杰伦",
              songid: 123,
              url: "api.php?get=url&type=qq&id=123&sign=signed",
              cover: "cover.jpg",
              lrc: "lyric",
              duration: "252",
              quality: "320k",
            },
          ],
        }),
      );
    },
  });

  assert.equal(client.hasAnonymousCookie(), false);
  const results = await client.search("稻香", { provider: "qq" });
  assert.equal(results.length, 1);
  assert.equal(results[0].artist, "周杰伦");
  assert.equal(results[0].id, "123");
  assert.equal(results[0].durationSec, 252);
  assert.equal(results[0].quality, "320k");
  assert.equal(results[0].downloadUrl, "https://www.jbsou.cn/api.php?get=url&type=qq&id=123&sign=signed");
  assert.equal(requests[0].method, "GET");
  assert.equal(requests[1].method, "POST");
  assert.equal(requests[1].purpose, "search");
  assert.equal(seenHosts.every((host) => host === "www.jbsou.cn"), true);
  assert.equal(client.hasAnonymousCookie(), true);
});

test("下载逐跳校验公网 DNS，重定向到回环地址时在第二次传输前拒绝", async () => {
  const requests: SafeHttpRequest[] = [];
  const client = new JbsouClient({
    resolve: resolver({
      "www.jbsou.cn": [{ address: PUBLIC_A, family: 4 }],
      "127.0.0.1": [{ address: "127.0.0.1", family: 4 }],
    }),
    transportForTests: async (input) => {
      requests.push(input);
      if (input.purpose === "bootstrap") {
        return response(200, '<script>document.cookie="mk_visit=anon-123"</script>');
      }
      return response(302, "", { location: "https://127.0.0.1/private.mp3" });
    },
  });

  await assert.rejects(
    client.download(song()),
    (error: unknown) => error instanceof SourceError && error.code === "unsafe_url",
  );
  assert.equal(requests.length, 2);
  assert.equal(requests[0].purpose, "bootstrap");
  assert.equal(requests[1].purpose, "download");
  assert.equal(requests.some((request) => request.target.address === "127.0.0.1"), false);
});

test("下载支持安全跨域 CDN，校验文件魔数并返回内容哈希", async () => {
  const mp3 = Buffer.concat([
    Buffer.from("ID3"),
    Buffer.from([4, 0, 0, 0, 0, 0]),
    Buffer.alloc(32, 7),
  ]);
  const client = new JbsouClient({
    resolve: resolver({
      "www.jbsou.cn": [{ address: PUBLIC_A, family: 4 }],
      "cdn.music.example": [{ address: PUBLIC_B, family: 4 }],
    }),
    transportForTests: async (input) => {
      if (input.purpose === "bootstrap") {
        return response(200, '<script>document.cookie="mk_visit=anon-123"</script>');
      }
      if (input.target.url.hostname === "www.jbsou.cn") {
        assert.equal(input.headers.Cookie, "mk_visit=anon-123");
        return response(302, "", { location: "https://cdn.music.example/audio/track" });
      }
      assert.equal(input.target.address, PUBLIC_B);
      assert.equal(input.headers.Cookie, undefined, "匿名站点 Cookie 不能泄漏给跨站 CDN");
      return response(200, mp3, { "content-type": "audio/mpeg", "content-length": String(mp3.length) });
    },
  });

  const result = await client.download(song());
  assert.equal(result.extension, ".mp3");
  assert.equal(result.mime, "audio/mpeg");
  assert.equal(result.sha256, createHash("sha256").update(mp3).digest("hex"));
  assert.equal(result.sourceUrl, "https://cdn.music.example/audio/track");
});

test("伪造扩展名或 HTML 响应不能冒充音频，且下载大小有限制", async () => {
  assert.equal(detectAudio(Buffer.from("<html>not audio</html>"), ".mp3", "audio/mpeg"), null);
  assert.equal(detectAudio(Buffer.from("RIFF\0\0\0\0WAVE"), ".bin", "application/octet-stream")?.extension, ".wav");

  const client = new JbsouClient({
    maxDownloadBytes: 16,
    resolve: resolver({ "www.jbsou.cn": [{ address: PUBLIC_A, family: 4 }] }),
    transportForTests: async (input) => {
      if (input.purpose === "bootstrap") {
        return response(200, '<script>document.cookie="mk_visit=anon-123"</script>');
      }
      return response(200, Buffer.alloc(32), { "content-type": "audio/mpeg" });
    },
  });
  await assert.rejects(
    client.download(song()),
    (error: unknown) => error instanceof SourceError && error.code === "file_size",
  );

  const htmlClient = new JbsouClient({
    resolve: resolver({ "www.jbsou.cn": [{ address: PUBLIC_A, family: 4 }] }),
    transportForTests: async (input) => {
      if (input.purpose === "bootstrap") {
        return response(200, '<script>document.cookie="mk_visit=anon-123"</script>');
      }
      return response(200, "<html>not audio</html>", { "content-type": "audio/mpeg" });
    },
  });
  await assert.rejects(
    htmlClient.download(song()),
    (error: unknown) => error instanceof SourceError && error.code === "file_type",
  );
});

test("站点改变或匿名会话缺失时明确失败，不伪装成成功", async () => {
  const client = new JbsouClient({
    resolve: resolver({ "www.jbsou.cn": [{ address: PUBLIC_A, family: 4 }] }),
    transportForTests: async () => response(200, "<html>changed</html>"),
  });
  await assert.rejects(
    client.search("稻香"),
    (error: unknown) => error instanceof SourceError && error.code === "invalid_response",
  );
});

test("歌曲匹配对原唱、伴奏和现场版本给出可解释的确定排序", () => {
  const exact = song();
  const live = song({ title: "稻香 Live", id: "live" });
  const instrumental = song({ title: "稻香伴奏", id: "instrumental" });
  assert.ok(scoreRemoteSong("稻香", exact) > scoreRemoteSong("稻香", live));
  assert.ok(scoreRemoteSong("稻香", exact) > scoreRemoteSong("稻香", instrumental));
  assert.deepEqual(
    rankRemoteSongs("周杰伦 稻香", [instrumental, live, exact]).map((item) => item.id),
    ["song-1", "live", "instrumental"],
  );
});


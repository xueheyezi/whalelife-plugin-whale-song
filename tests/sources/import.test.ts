import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { JbsouClient } from "../../src/sources/jbsou.ts";
import { SongSource } from "../../src/sources/import.ts";
import { SourceError, type RemoteSong } from "../../src/sources/types.ts";

const WAV = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.from([36, 0, 0, 0]),
  Buffer.from("WAVEfmt "),
  Buffer.from([16, 0, 0, 0, 1, 0, 1, 0, 0x40, 0x1f, 0, 0, 0x80, 0x3e, 0, 0, 2, 0, 16, 0]),
  Buffer.from("data"),
  Buffer.from([0, 0, 0, 0]),
]);

function remote(overrides: Partial<RemoteSong> = {}): RemoteSong {
  return {
    provider: "netease",
    id: "track-1",
    title: "夜曲",
    artist: "周杰伦",
    downloadUrl: "https://www.jbsou.cn/api.php?get=url&type=netease&id=track-1",
    page: 1,
    sourceIndex: 0,
    ...overrides,
  };
}

async function tempDir(t: test.TestContext, label = "songs"): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `whale-song-source-${label}-`));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("本地文件由主机复制到选定目录，内容寻址命名、SHA-256 和时长可验证", async (t) => {
  const sourceDir = await tempDir(t, "source");
  const outputDir = await tempDir(t, "output");
  const source = join(sourceDir, "夜曲.wav");
  await writeFile(source, WAV);
  const service = new SongSource({ probeDuration: async () => 12.5 });

  const asset = await service.importLocalFile(source, outputDir);
  assert.equal(asset.source, "local");
  assert.equal(asset.title, "夜曲");
  assert.equal(asset.sha256, createHash("sha256").update(WAV).digest("hex"));
  assert.equal(asset.filename, `夜曲-${asset.sha256}.wav`);
  assert.equal(asset.durationSec, 12.5);
  assert.deepEqual(await readFile(asset.hostPath), WAV);
  assert.equal((await readdir(outputDir)).length, 1);

  const again = await service.importLocalFile(source, outputDir);
  assert.equal(again.id, asset.id);
  assert.equal((await readdir(outputDir)).length, 1);
});

test("有歌名时先匹配本地曲库，不联网；无匹配才按音源顺序搜索下载", async (t) => {
  const outputDir = await tempDir(t, "output");
  const calls: string[] = [];
  const fakeJbsou = {
    search: async (query: string, options: { provider?: string }) => {
      calls.push(`${options.provider}:${query}`);
      if (options.provider === "netease") return [remote({ title: "不相关", id: "no" })];
      return [remote()];
    },
    download: async () => ({
      bytes: WAV,
      extension: ".wav" as const,
      mime: "audio/wav",
      sha256: createHash("sha256").update(WAV).digest("hex"),
      sourceUrl: "https://cdn.example/audio.wav",
    }),
  } as unknown as JbsouClient;

  const service = new SongSource({ jbsou: fakeJbsou });
  const found = await service.findOrAcquire({
    query: "夜曲",
    destinationDir: outputDir,
    providers: ["netease", "qq"],
  });
  assert.equal(found.matched, "jbsou");
  assert.equal(found.asset.title, "夜曲");
  assert.deepEqual(calls, ["netease:夜曲", "qq:夜曲"]);
});

test("本地命中时 findOrAcquire 跳过网站搜索", async (t) => {
  const localDir = await tempDir(t, "library");
  const outputDir = await tempDir(t, "output");
  await writeFile(join(localDir, "稻香.mp3"), Buffer.from("ID3test"));
  const fakeJbsou = {
    search: async () => {
      throw new Error("must not search");
    },
  } as unknown as JbsouClient;
  const service = new SongSource({ jbsou: fakeJbsou });
  const found = await service.findOrAcquire({
    query: "稻香",
    localDirectory: localDir,
    destinationDir: outputDir,
  });
  assert.equal(found.matched, "local");
  assert.equal(found.asset.title, "稻香");
});

test("损坏的本地候选会跳过并继续尝试另一首有效本地文件", async (t) => {
  const localDir = await tempDir(t, "corrupt-library");
  const outputDir = await tempDir(t, "corrupt-output");
  await writeFile(join(localDir, "夜曲.mp3"), Buffer.from("broken"));
  await writeFile(join(localDir, "夜曲-修复版.mp3"), Buffer.from("ID3valid"));
  const service = new SongSource({
    probeDuration: async (path) => (basename(path) === "夜曲.mp3" ? null : 11.2),
    jbsou: {
      search: async () => {
        throw new Error("must not search when a valid local match exists");
      },
    } as unknown as JbsouClient,
  });
  const found = await service.findOrAcquire({
    query: "夜曲",
    localDirectory: localDir,
    destinationDir: outputDir,
  });
  assert.equal(found.matched, "local");
  assert.equal(found.asset.title, "夜曲-修复版");
  assert.equal(found.asset.durationSec, 11.2);
});

test("损坏的本地曲库/随机候选会回退到网站搜索下载", async (t) => {
  const localDir = await tempDir(t, "corrupt-fallback");
  const outputDir = await tempDir(t, "corrupt-fallback-output");
  await writeFile(join(localDir, "夜曲.mp3"), Buffer.from("broken"));
  let searches = 0;
  const fakeJbsou = {
    search: async (query: string, options: { provider?: string }) => {
      searches += 1;
      return query === "夜曲" || options.provider === "qq" ? [remote()] : [];
    },
    download: async () => ({
      bytes: WAV,
      extension: ".wav" as const,
      mime: "audio/wav",
      sha256: createHash("sha256").update(WAV).digest("hex"),
      sourceUrl: "https://cdn.example/audio.wav",
    }),
  } as unknown as JbsouClient;
  const service = new SongSource({
    jbsou: fakeJbsou,
    random: () => 0,
    probeDuration: async (path) => (basename(path) === "夜曲.mp3" ? null : 9),
  });

  const named = await service.findOrAcquire({
    query: "夜曲",
    localDirectory: localDir,
    destinationDir: outputDir,
    providers: ["netease"],
  });
  assert.equal(named.matched, "jbsou");
  assert.equal(named.asset.title, "夜曲");

  const random = await service.acquireRandom({
    localDirectory: localDir,
    destinationDir: outputDir,
    searchTerms: ["随便唱"],
    providers: ["qq"],
  });
  assert.equal(random.matched, "jbsou");
  assert.equal(searches, 2);
});

test("随机唱歌先选本地曲目，本地为空才使用配置关键词，永不绑定私人路径", async (t) => {
  const localDir = await tempDir(t, "random");
  const outputDir = await tempDir(t, "output");
  await writeFile(join(localDir, "A.mp3"), Buffer.from("A"));
  await writeFile(join(localDir, "B.mp3"), Buffer.from("B"));
  const service = new SongSource({ random: () => 0.5 });
  const picked = await service.acquireRandom({
    localDirectory: localDir,
    destinationDir: outputDir,
    searchTerms: ["会失败"],
  });
  assert.equal(picked.matched, "local");
  assert.equal(["A", "B"].includes(picked.asset.title), true);
});

test("只有已适配的站点能被调用；页面提交的任意链接会明确拒绝", async () => {
  const service = new SongSource();
  assert.equal(service.supportedSite("https://www.jbsou.cn/?type=netease"), "jbsou");
  await assert.rejects(
    service.searchSite("夜曲", { siteUrl: "https://music.example.com" }),
    (error: unknown) => error instanceof SourceError && error.code === "unsupported_site",
  );
});

test("下载或保存失败不会留下半成品，错误保留稳定分类", async (t) => {
  const outputDir = await tempDir(t, "output");
  const fakeJbsou = {
    download: async () => {
      throw new SourceError("network", "站点暂时不可用。", { retryable: true });
    },
    search: async () => [remote()],
  } as unknown as JbsouClient;
  const service = new SongSource({ jbsou: fakeJbsou });
  await assert.rejects(
    service.importRemote(remote(), outputDir),
    (error: unknown) => error instanceof SourceError && error.code === "network",
  );
  assert.deepEqual(await readdir(outputDir), []);
});


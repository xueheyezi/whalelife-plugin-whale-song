import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { SongSource } from "../../src/sources/import.ts";
import { SourceError } from "../../src/sources/types.ts";

const WAV = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.from([36, 0, 0, 0]),
  Buffer.from("WAVEfmt "),
  Buffer.from([16, 0, 0, 0, 1, 0, 1, 0, 0x40, 0x1f, 0, 0, 0x80, 0x3e, 0, 0, 2, 0, 16, 0]),
  Buffer.from("data"),
  Buffer.from([0, 0, 0, 0]),
]);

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

test("本地命中时 findOrAcquire 跳过网站搜索", async (t) => {
  const localDir = await tempDir(t, "library");
  const outputDir = await tempDir(t, "output");
  await writeFile(join(localDir, "稻香.mp3"), Buffer.from("ID3test"));
  const service = new SongSource();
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

test("本地未命中或候选不可用时停止，不产生下载或输出文件", async (t) => {
  const localDirectory = await tempDir(t, "empty");
  const destinationDir = await tempDir(t, "output");
  const service = new SongSource({ probeDuration: async () => null });
  const options = { localDirectory, destinationDir };
  const notFound = (e: unknown) => e instanceof SourceError && e.code === "not_found" && /本地曲库/.test(e.message);
  for (const phase of ["empty", "unusable"]) {
    if (phase === "unusable") await writeFile(join(localDirectory, "测试曲.wav"), "not audio");
    await assert.rejects(service.findOrAcquire({ ...options, query: "测试曲" }), notFound);
    await assert.rejects(service.acquireRandom(options), notFound);
    assert.deepEqual(await readdir(destinationDir), []);
  }
});

test("随机唱歌先选本地曲目，仅使用本地目录，不绑定私人路径", async (t) => {
  const localDir = await tempDir(t, "random");
  const outputDir = await tempDir(t, "output");
  await writeFile(join(localDir, "A.mp3"), Buffer.from("A"));
  await writeFile(join(localDir, "B.mp3"), Buffer.from("B"));
  const service = new SongSource({ random: () => 0.5 });
  const picked = await service.acquireRandom({
    localDirectory: localDir,
    destinationDir: outputDir,
  });
  assert.equal(picked.matched, "local");
  assert.equal(["A", "B"].includes(picked.asset.title), true);
});

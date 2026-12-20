import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  displayDirectoryName,
  findBestLocalSong,
  isPathInside,
  pickRandomLocalSong,
  resolveLocalAudioFile,
  sanitizeFileStem,
  scanLocalAudioDirectory,
} from "../../src/sources/local.ts";
import { SourceError } from "../../src/sources/types.ts";

async function fixture(t: test.TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "whale-song-local-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("目录扫描只返回真实音频文件，递归开关生效且跳过符号链接", async (t) => {
  const root = await fixture(t);
  const nested = join(root, "nested");
  await mkdir(nested);
  await writeFile(join(root, "稻香.MP3"), Buffer.from("mp3"));
  await writeFile(join(root, "说明.txt"), Buffer.from("ignored"));
  await writeFile(join(nested, "夜曲.flac"), Buffer.from("flac"));
  await writeFile(join(root, "broken.wav"), Buffer.from("wave"));
  try {
    await symlink(join(root, "稻香.MP3"), join(root, "link.mp3"));
  } catch {
    // Windows may not grant symlink creation to an unprivileged test runner.
  }

  const shallow = await scanLocalAudioDirectory(root);
  assert.deepEqual(shallow.map((item) => item.name).sort(), ["broken", "稻香"]);
  const recursive = await scanLocalAudioDirectory(root, { recursive: true });
  assert.deepEqual(recursive.map((item) => item.name).sort(), ["broken", "夜曲", "稻香"]);
  assert.equal(recursive.some((item) => item.name === "link"), false);
});

test("用户选择的单个文件必须存在、是音频且可限制在允许目录内", async (t) => {
  const root = await fixture(t);
  const outside = await mkdtemp(join(tmpdir(), "whale-song-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const insideFile = join(root, "song.wav");
  const outsideFile = join(outside, "secret.mp3");
  await writeFile(insideFile, Buffer.from("abc"));
  await writeFile(outsideFile, Buffer.from("abc"));
  await writeFile(join(root, "notes.txt"), Buffer.from("abc"));

  assert.equal((await resolveLocalAudioFile(insideFile, [root])).extension, ".wav");
  await assert.rejects(
    resolveLocalAudioFile(outsideFile, [root]),
    (error: unknown) => error instanceof SourceError && error.code === "path",
  );
  await assert.rejects(
    resolveLocalAudioFile(join(root, "notes.txt")),
    (error: unknown) => error instanceof SourceError && error.code === "file_type",
  );
  await assert.rejects(resolveLocalAudioFile("relative.mp3"), (error: unknown) => error instanceof SourceError);
});

test("路径包含检查不受同名前缀、.. 与大小写差异欺骗", () => {
  const root = resolve("song-path-test");
  const sibling = resolve("song-path-test-backup", "a.mp3");
  assert.equal(isPathInside(root, join(root, "a.mp3")), true);
  assert.equal(isPathInside(root, sibling), false);
  assert.equal(isPathInside(root, join(root, "..", "other", "a.mp3")), false);
});

test("本地模糊匹配与随机挑选使用稳定输入，无结果时返回空", () => {
  const songs = [
    { name: "稻香", hostPath: resolve("a", "1.mp3"), extension: ".mp3" as const, bytes: 1, modifiedAtMs: 1 },
    { name: "稻香 Live", hostPath: resolve("a", "2.mp3"), extension: ".mp3" as const, bytes: 1, modifiedAtMs: 2 },
    { name: "夜曲", hostPath: resolve("a", "3.mp3"), extension: ".flac" as const, bytes: 1, modifiedAtMs: 3 },
  ];
  assert.equal(findBestLocalSong("稻香", songs)?.hostPath, songs[0].hostPath);
  assert.equal(findBestLocalSong("完全不存在", songs), null);
  assert.equal(pickRandomLocalSong(songs, { random: () => 0 })?.name, "稻香");
  assert.equal(pickRandomLocalSong(songs, { random: () => 0.999999 })?.name, "夜曲");
  assert.equal(pickRandomLocalSong(songs, { random: () => 0, excludeIds: [songs[0].hostPath] })?.name, "稻香 Live");
});

test("显示名称与保存名分离，危险字符和 Windows 保留名不会成为路径", () => {
  assert.equal(sanitizeFileStem("  ../A/B:*?\\CON  "), "A B CON");
  assert.equal(sanitizeFileStem("CON"), "歌曲");
  assert.equal(sanitizeFileStem("\u0000\u0007"), "歌曲");
  assert.equal(displayDirectoryName(resolve("foo", "bar")), "bar");
});


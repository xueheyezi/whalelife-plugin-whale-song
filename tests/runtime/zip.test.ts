import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createZip } from "./fixtures.ts";
import { extractZipSafely, ZipExtractionError } from "../../src/runtime/zip.ts";

async function withTemp(task: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "whale-runtime-zip-"));
  try {
    await task(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const limits = { maxEntries: 50, maxExtractedBytes: 1024 * 1024 };

test("safe ZIP extraction supports stored and deflated regular files", async () => {
  await withTemp(async (root) => {
    const archive = join(root, "ok.zip");
    const output = join(root, "out");
    await (await import("node:fs/promises")).writeFile(
      archive,
      createZip([
        { name: "docs/", directory: true },
        { name: "python.exe", data: Buffer.from("stored"), method: 0 },
        { name: "nested/data.txt", data: Buffer.from("deflated-data".repeat(20)), method: 8 },
        { name: "empty.txt", data: Buffer.alloc(0), method: 0 },
      ]),
    );
    const result = await extractZipSafely(archive, output, limits, new AbortController().signal);
    assert.equal(result.entries, 4);
    assert.equal(result.regularFiles, 3);
    assert.equal(result.directories, 1);
    assert.equal(await readFile(join(output, "python.exe"), "utf8"), "stored");
    assert.equal(await readFile(join(output, "nested", "data.txt"), "utf8"), "deflated-data".repeat(20));
    assert.equal((await readFile(join(output, "empty.txt"))).length, 0);
  });
});

test("safe ZIP extraction rejects traversal, duplicate, symlink and CRC errors", async () => {
  const cases: Array<{ name: string; zip: Buffer; code: string }> = [
    { name: "traversal", zip: createZip([{ name: "../outside", data: Buffer.from("x") }]), code: "UNSAFE_PATH" },
    {
      name: "duplicate",
      zip: createZip([
        { name: "same.txt", data: Buffer.from("a") },
        { name: "SAME.TXT", data: Buffer.from("b") },
      ]),
      code: "UNSAFE_PATH",
    },
    {
      name: "symlink",
      zip: createZip([{ name: "link", data: Buffer.from("/etc/passwd"), mode: 0o120777 }]),
      code: "UNSUPPORTED_ENTRY",
    },
    {
      name: "crc",
      zip: createZip([{ name: "bad.txt", data: Buffer.from("bad"), crcOverride: 123 }]),
      code: "INTEGRITY_ERROR",
    },
  ];
  for (const entry of cases) {
    await withTemp(async (root) => {
      const archive = join(root, `${entry.name}.zip`);
      await (await import("node:fs/promises")).writeFile(archive, entry.zip);
      await assert.rejects(
        extractZipSafely(archive, join(root, "out"), limits, new AbortController().signal),
        (error: unknown) => error instanceof ZipExtractionError && error.code === entry.code,
      );
    });
  }
});

test("safe ZIP extraction enforces limits and cancellation before writes", async () => {
  await withTemp(async (root) => {
    const archive = join(root, "limit.zip");
    await (await import("node:fs/promises")).writeFile(
      archive,
      createZip([{ name: "a.txt", data: Buffer.from("0123456789") }]),
    );
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      extractZipSafely(archive, join(root, "cancel"), limits, controller.signal),
      (error: unknown) => error instanceof ZipExtractionError && error.code === "CANCELLED",
    );
    await assert.rejects(
      extractZipSafely(
        archive,
        join(root, "small"),
        { maxEntries: 1, maxExtractedBytes: 5 },
        new AbortController().signal,
      ),
      (error: unknown) => error instanceof ZipExtractionError && error.code === "LIMIT_EXCEEDED",
    );
  });
});

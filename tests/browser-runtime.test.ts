import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { collectRuntimeDependencyFiles } from "../scripts/runtime-dependencies.ts";

test("public website integration ships only its pinned runtime files and notices", async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const entries = await readdir(new URL("../src/sources/", import.meta.url));
  assert.ok(entries.includes("opensubsonic.ts"));
  assert.ok(entries.includes("public-website.ts"));
  assert.ok(entries.includes("site-browser.ts"));
  assert.ok(entries.includes("gequhai.ts"));
  assert.ok(entries.includes("jbsou.ts"));

  const metadata = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(metadata.dependencies.parse5, "7.3.0");
  assert.equal(metadata.dependencies["playwright-core"], "1.66.1");
  assert.equal(metadata.whaleSongLocalOnly, undefined);

  const runtimeFiles = await collectRuntimeDependencyFiles(root);
  const paths = new Set(runtimeFiles.map((file) => file.path));
  for (const required of [
    "node_modules/parse5/dist/index.js",
    "node_modules/entities/dist/esm/index.js",
    "node_modules/playwright-core/index.mjs",
    "node_modules/playwright-core/lib/coreBundle.js",
    "node_modules/playwright-core/LICENSE",
    "node_modules/playwright-core/ThirdPartyNotices.txt",
    "node_modules/parse5/LICENSE",
    "node_modules/entities/LICENSE",
  ]) {
    assert.ok(paths.has(required), required);
  }
  assert.equal(runtimeFiles.some((file) => file.path.endsWith(".map")), false);
  assert.equal(runtimeFiles.some((file) => file.path.endsWith(".wasm")), false);
  assert.equal(runtimeFiles.some((file) => file.path.startsWith("node_modules/playwright-core/types/")), false);
  assert.equal(runtimeFiles.some((file) => file.path.startsWith("node_modules/playwright-core/lib/vite/")), false);
  assert.ok(runtimeFiles.reduce((total, file) => total + file.size, 0) < 12 * 1024 * 1024);
});

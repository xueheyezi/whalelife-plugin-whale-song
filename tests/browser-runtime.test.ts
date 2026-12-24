import assert from "node:assert/strict";
import { access, readFile, readdir } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { collectRuntimeDependencyFiles } from "../scripts/runtime-dependencies.ts";

test("public website integration ships only its pinned runtime files and notices", async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const entries = await readdir(new URL("../src/sources/", import.meta.url));
  assert.ok(entries.includes("opensubsonic.ts"));
  assert.ok(entries.includes("public-website.ts"));
  assert.ok(entries.includes("jbsou.ts"));
  assert.equal(entries.includes("site-browser.ts"), false);
  assert.equal(entries.includes("gequhai.ts"), false);
  await assert.rejects(access(new URL("../src/sources/interactive-download.ts", import.meta.url)));

  const metadata = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(metadata.dependencies.parse5, "7.3.0");
  assert.equal(metadata.dependencies["playwright-core"], undefined);
  assert.equal(metadata.dependencies.entities, undefined);
  assert.equal(metadata.whaleSongLocalOnly, undefined);

  const runtimeFiles = await collectRuntimeDependencyFiles(root);
  const paths = new Set(runtimeFiles.map((file) => file.path));
  for (const required of [
    "node_modules/parse5/dist/index.js",
    "node_modules/entities/dist/esm/index.js",
    "node_modules/parse5/LICENSE",
    "node_modules/entities/LICENSE",
  ]) {
    assert.ok(paths.has(required), required);
  }
  assert.equal([...paths].some((path) => path.startsWith("node_modules/playwright")), false);
  assert.equal(runtimeFiles.some((file) => file.path.endsWith(".map")), false);
  assert.equal(runtimeFiles.some((file) => file.path.endsWith(".wasm")), false);
  assert.ok(runtimeFiles.reduce((total, file) => total + file.size, 0) < 3 * 1024 * 1024);

  // Plugin runtime source never launches a browser or passes proxy-bypass switches.
  // Only network-policy.ts invokes PowerShell to read OS proxy settings.
  const stack = ["../src", "../index.ts"];
  while (stack.length) {
    const current = stack.pop()!;
    const url = new URL(current.endsWith(".ts") ? current : current + "/", import.meta.url);
    const stat = await (await import("node:fs/promises")).stat(url);
    if (stat.isDirectory()) {
      for (const child of await readdir(url)) stack.push(`${current}/${child}`);
      continue;
    }
    const text = await readFile(url, "utf8");
    assert.equal(text.includes("--no-proxy-server"), false, current);
    assert.equal(text.toLowerCase().includes("playwright"), false, current);
  }
});

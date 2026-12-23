import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { collectRuntimeDependencyFiles } from "../scripts/runtime-dependencies.ts";

test("ordinary sites no longer ship automated adapters, browser launch or generic online lyrics", async () => {
  const root=fileURLToPath(new URL("../",import.meta.url));
  const entries=await readdir(new URL("../src/sources/",import.meta.url));
  assert.ok(entries.includes("opensubsonic.ts"));
  for(const old of ["public-website.ts","gequhai.ts","jbsou.ts","site-browser.ts","interactive-download.ts","online-lyrics.ts"]){
    assert.ok(!entries.includes(old),old+" must not be shipped");
  }
  const metadata=JSON.parse(await readFile(new URL("../package.json",import.meta.url),"utf8"));
  assert.deepEqual(metadata.dependencies??{},{});
  assert.deepEqual(await collectRuntimeDependencyFiles(root),[]);
});

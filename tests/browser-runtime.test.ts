import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";

test("only the official API transport is in ship scope; old website browser integration cannot enter a release", async()=>{
 const entries=await readdir(new URL("../src/sources/",import.meta.url));
 assert.ok(entries.includes("opensubsonic.ts"));
 assert.ok(!entries.some(entry=>entry==="jbsou.ts"||entry==="site-browser.ts"));
 for(const path of ["build.mjs","verify-dist.mjs","verify-package.mjs"]) {
   assert.doesNotMatch(await readFile(new URL("../scripts/"+path,import.meta.url),"utf8"),/browser-runtime|isUpstreamBrowserPathExample/);
 }
 const metadata=JSON.parse(await readFile(new URL("../package.json",import.meta.url),"utf8"));
 assert.equal(metadata.dependencies?.["playwright-core"],undefined);
});

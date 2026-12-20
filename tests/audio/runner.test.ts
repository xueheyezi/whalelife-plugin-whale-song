/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import test from "node:test";
import {
  ProcessRunner,
  redactProcessOutput,
  resolveProcessExecutable,
} from "../../src/audio/runner.ts";

const node = process.execPath;
const killOnlyChild = async (child: { kill(signal?: NodeJS.Signals): boolean }) => {
  child.kill();
};
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitForPidFile(path: string, timeoutMs = 3_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const value = Number((await readFile(path, "utf8")).trim());
      if (Number.isSafeInteger(value) && value > 0) return value;
    } catch {
      // The child may not have written the file yet.
    }
    await delay(20);
  }
  throw new Error("process tree test did not report a grandchild PID");
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function waitForProcessGone(pid: number, timeoutMs = 2_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!processAlive(pid)) return true;
    await delay(20);
  }
  return !processAlive(pid);
}

test("executable resolution follows the selected platform's path semantics", () => {
  assert.equal(resolveProcessExecutable("ffmpeg", "linux"), "ffmpeg");
  assert.equal(resolveProcessExecutable("tools\\ffmpeg", "linux"), "tools\\ffmpeg");
  assert.equal(resolveProcessExecutable("/opt/tools/ffmpeg", "linux"), "/opt/tools/ffmpeg");
  assert.equal(resolveProcessExecutable("./bin/ffmpeg", "linux"), posix.resolve("./bin/ffmpeg"));

  assert.equal(resolveProcessExecutable("ffmpeg", "win32"), "ffmpeg");
  assert.equal(resolveProcessExecutable("tools\\ffmpeg", "win32"), win32.resolve("tools\\ffmpeg"));
  assert.equal(resolveProcessExecutable("tools/ffmpeg", "win32"), win32.resolve("tools/ffmpeg"));
  assert.equal(resolveProcessExecutable("./bin/ffmpeg", "win32"), win32.resolve("./bin/ffmpeg"));
});

test("ProcessRunner passes argv verbatim without shell expansion", async () => {
  const runner = new ProcessRunner();
  const value = "a & echo injected | $(x)";
  const result = await runner.run({
    executable: node,
    args: ["-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", value],
    timeoutMs: 5_000,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.spawnError, null);
  assert.deepEqual(JSON.parse(result.stdout), [value]);
});

test("ProcessRunner bounds output and redacts known and common secrets", async () => {
  const runner = new ProcessRunner();
  const secret = "known-secret-value";
  const result = await runner.run({
    executable: node,
    args: [
      "-e",
      `process.stdout.write(${JSON.stringify("x".repeat(200) + secret + " Bearer abc.def password=hunter2")})`,
    ],
    maxOutputBytes: 128,
    secrets: [secret],
    timeoutMs: 5_000,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.outputTruncated, true);
  assert.ok(result.stdout.length <= 128);
  assert.doesNotMatch(result.stdout, /known-secret-value|hunter2|abc\.def/);
  assert.match(redactProcessOutput("https://user:pw@example.test/a token=abcd"), /\[redacted\]/);
});

test("ProcessRunner cancels a running child and returns after the tree is killed", async () => {
  const runner = new ProcessRunner({ killTree: killOnlyChild });
  const controller = new AbortController();
  const running = runner.run({
    executable: node,
    args: ["-e", "setInterval(() => {}, 1000)"],
    signal: controller.signal,
    timeoutMs: 10_000,
  });
  setTimeout(() => controller.abort(), 50);
  const result = await running;
  assert.equal(result.cancelled, true);
  assert.equal(result.timedOut, false);
});

test("ProcessRunner enforces timeout and reports launch errors without throwing", async () => {
  const timeoutRunner = new ProcessRunner({ killTree: killOnlyChild });
  const timed = await timeoutRunner.run({
    executable: node,
    args: ["-e", "setInterval(() => {}, 1000)"],
    timeoutMs: 40,
  });
  assert.equal(timed.timedOut, true);
  assert.equal(timed.cancelled, false);

  const missing = await new ProcessRunner().run({
    executable: "definitely-not-an-executable-for-whale-song-tests",
    args: [],
    timeoutMs: 1_000,
  });
  assert.notEqual(missing.spawnError, null);
  assert.equal(missing.exitCode, null);
});

test("ProcessRunner terminates a cancelled process including descendants", async () => {
  const root = await mkdtemp(join(tmpdir(), "whale-runner-tree-"));
  const pidFile = join(root, "grandchild.pid");
  const grandchildCode = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);";
  const script = [
    'const { spawn } = require("node:child_process");',
    'const { writeFileSync } = require("node:fs");',
    `const child = spawn(process.execPath, ["-e", ${JSON.stringify(grandchildCode)}], { stdio: "ignore" });`,
    `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
    "setInterval(() => {}, 1000);",
  ].join("\n");
  const controller = new AbortController();
  const running = new ProcessRunner().run({
    executable: node,
    args: ["-e", script],
    signal: controller.signal,
    timeoutMs: 10_000,
  });
  let grandchild = 0;
  try {
    grandchild = await waitForPidFile(pidFile);
    controller.abort();
    const result = await running;
    assert.equal(result.cancelled, true);
    assert.equal(result.timedOut, false);
    assert.equal(result.spawnError, null);
    assert.equal(await waitForProcessGone(grandchild), true);
  } finally {
    controller.abort();
    if (grandchild) {
      try {
        process.kill(grandchild, "SIGKILL");
      } catch {
        // Already terminated by the process-tree runner.
      }
    }
    await running;
    await rm(root, { recursive: true, force: true });
  }
});

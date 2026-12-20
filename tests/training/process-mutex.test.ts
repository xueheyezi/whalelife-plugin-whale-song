/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert from "node:assert/strict";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { startTrainingLogTail } from "../../src/training/log-tail.ts";
import { AsyncGpuMutex } from "../../src/training/mutex.ts";
import { SystemTrainingProcessRunner } from "../../src/training/process.ts";

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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

test("SystemTrainingProcessRunner streams redacted lines and preserves literal argv", async () => {
  const runner = new SystemTrainingProcessRunner();
  const lines: Array<{ stream: string; line: string }> = [];
  const literal = "$(echo never) `also-never`";
  const result = await runner.run({
    executable: process.execPath,
    args: [
      "-e",
      "console.log(JSON.stringify(process.argv[1])); console.error('api_key=secret-value'); process.exit(0)",
      literal,
    ],
    cwd: process.cwd(),
    timeoutMs: 5_000,
    secrets: ["secret-value"],
    onLine: (line, stream) => lines.push({ stream, line }),
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.timedOut, false);
  assert.equal(result.cancelled, false);
  assert.ok(result.stdout.includes(JSON.stringify(literal)));
  assert.equal(JSON.stringify(lines).includes("secret-value"), false);
  assert.ok(lines.some((entry) => entry.line.includes("[redacted]")));
});

test("SystemTrainingProcessRunner terminates a timed-out process tree", async () => {
  const runner = new SystemTrainingProcessRunner();
  const result = await runner.run({
    executable: process.execPath,
    args: ["-e", "setInterval(() => {}, 1000)"],
    cwd: process.cwd(),
    timeoutMs: 200,
  });
  assert.equal(result.timedOut, true);
  assert.equal(result.cancelled, false);
  assert.ok(result.durationMs >= 150);
});

test("SystemTrainingProcessRunner aborts an active child and reports cancellation", async () => {
  const runner = new SystemTrainingProcessRunner();
  const controller = new AbortController();
  let sawReady = false;
  const result = await runner.run({
    executable: process.execPath,
    args: [
      "-e",
      "console.log('ready'); setInterval(() => {}, 1000)",
    ],
    cwd: process.cwd(),
    timeoutMs: 5_000,
    signal: controller.signal,
    onLine: (line) => {
      if (line === "ready") {
        sawReady = true;
        controller.abort();
      }
    },
  });
  assert.equal(sawReady, true);
  assert.equal(result.cancelled, true);
  assert.equal(result.timedOut, false);
});

test("SystemTrainingProcessRunner terminates descendant processes on cancellation", async () => {
  const grandchildCode = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);";
  const script = [
    'const { spawn } = require("node:child_process");',
    `const child = spawn(process.execPath, ["-e", ${JSON.stringify(grandchildCode)}], { stdio: "ignore" });`,
    'console.log("ready:" + child.pid);',
    "setInterval(() => {}, 1000);",
  ].join("\n");
  const controller = new AbortController();
  let grandchild = 0;
  try {
    const result = await new SystemTrainingProcessRunner().run({
      executable: process.execPath,
      args: ["-e", script],
      cwd: process.cwd(),
      timeoutMs: 10_000,
      signal: controller.signal,
      onLine: (line) => {
        if (!line.startsWith("ready:")) return;
        grandchild = Number(line.slice("ready:".length));
        controller.abort();
      },
    });
    assert.equal(grandchild > 0, true);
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
  }
});

test("AsyncGpuMutex is FIFO, cancellable while waiting, and ignores duplicate release", async () => {
  const mutex = new AsyncGpuMutex();
  const events: string[] = [];
  const first = await mutex.acquire();
  const secondController = new AbortController();
  const second = mutex.acquire(secondController.signal).then((lease) => {
    events.push("second");
    return lease;
  });
  const third = mutex.acquire().then((lease) => {
    events.push("third");
    return lease;
  });
  await Promise.resolve();
  secondController.abort();
  await assert.rejects(second, /取消/);
  await first.release();
  await first.release();
  const thirdLease = await third;
  assert.deepEqual(events, ["third"]);
  await thirdLease.release();
  const fourth = await mutex.acquire();
  await fourth.release();
  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  await assert.rejects(mutex.acquire(alreadyAborted.signal), /取消/);
});

test("training log tail follows appended UTF-8 lines from RVC FileHandler", async (t) => {
  const root = await mkdtemp(join(process.cwd(), ".training-log-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "train.log");
  await writeFile(path, "first line\npart-", "utf8");
  const lines: string[] = [];
  let resolveSecond: () => void = () => undefined;
  const secondSeen = new Promise<void>((resolve) => {
    resolveSecond = resolve;
  });
  const handle = await startTrainingLogTail(
    path,
    (line) => {
      lines.push(line);
      if (lines.length >= 2) resolveSecond();
    },
    { intervalMs: 20 },
  );
  await appendFile(path, "二行\n训练轮次：3 [50%]\n", "utf8");
  await Promise.race([
    secondSeen,
    new Promise<never>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("log tail did not flush")), 2_000);
      timer.unref();
    }),
  ]);
  await handle.stop();
  assert.equal(lines.includes("first line"), true);
  assert.equal(lines.includes("part-二行"), true);
  assert.equal(lines.includes("训练轮次：3 [50%]"), true);
});

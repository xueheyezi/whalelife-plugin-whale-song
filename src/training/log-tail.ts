/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { open } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";

export interface LogTailHandle {
  stop(): Promise<void>;
}

/**
 * Follows an append-only training log produced by RVC's FileHandler. Polling
 * avoids platform-specific fs.watch truncation/rename surprises and preserves
 * UTF-8 characters split across reads.
 */
export async function startTrainingLogTail(
  path: string,
  onLine: (line: string) => void,
  options: { intervalMs?: number; signal?: AbortSignal } = {},
): Promise<LogTailHandle> {
  const intervalMs = options.intervalMs ?? 300;
  if (!Number.isFinite(intervalMs) || intervalMs < 20 || intervalMs > 10_000) {
    throw new Error("日志轮询间隔无效。");
  }
  const stopController = new AbortController();
  const onOuterAbort = () => stopController.abort();
  options.signal?.addEventListener("abort", onOuterAbort, { once: true });
  if (options.signal?.aborted) stopController.abort();
  const loop = followLoop(path, onLine, intervalMs, stopController.signal);
  return {
    async stop() {
      stopController.abort();
      options.signal?.removeEventListener("abort", onOuterAbort);
      await loop;
    },
  };
}

async function followLoop(
  path: string,
  onLine: (line: string) => void,
  intervalMs: number,
  signal: AbortSignal,
): Promise<void> {
  let offset = 0;
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let unreadable = 0;
  while (!signal.aborted) {
    let progressed = false;
    try {
      const handle = await open(path, "r");
      try {
        const info = await handle.stat();
        if (info.isFile() && info.size > offset) {
          const length = Math.min(1024 * 1024, info.size - offset);
          const buffer = Buffer.allocUnsafe(length);
          const { bytesRead } = await handle.read(buffer, 0, length, offset);
          if (bytesRead > 0) {
            offset += bytesRead;
            progressed = true;
            pending += decoder.write(buffer.subarray(0, bytesRead));
            const lines = pending.split(/\r?\n/);
            pending = lines.pop() ?? "";
            for (const line of lines) {
              if (line.trim()) onLine(line);
            }
          }
        } else if (info.isFile() && info.size < offset) {
          // A newly truncated log is followed from its new start rather than
          // inventing progress from stale offsets.
          offset = 0;
          pending = "";
          decoder.end();
        }
      } finally {
        await handle.close();
      }
      unreadable = 0;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        unreadable += 1;
        // Transient sharing violations are common on Windows while RVC opens
        // its log. Persistent I/O errors simply stop progress updates.
        if (unreadable > 20) return;
      }
    }
    if (!progressed) {
      await sleep(intervalMs, signal);
    }
  }
  const tail = pending + decoder.end();
  if (tail.trim()) onLine(tail);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve();
    }
    function onAbort() {
      done();
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

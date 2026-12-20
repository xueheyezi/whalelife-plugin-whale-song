/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { platform } from "node:os";
import { posix, win32 } from "node:path";

export interface ProcessRunRequest {
  executable: string;
  args?: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxOutputBytes?: number;
  secrets?: readonly string[];
}

export interface ProcessRunResult {
  exitCode: number | null;
  terminatingSignal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  cancelled: boolean;
  outputTruncated: boolean;
  spawnError: string | null;
}

export type SpawnProcess = (
  executable: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export type KillProcessTree = (child: ChildProcess) => Promise<void>;

const DEFAULT_MAX_OUTPUT = 2 * 1024 * 1024;
const PROCESS_TREE_GRACE_MS = 1_000;
const PROCESS_TREE_POLL_MS = 25;

export function resolveProcessExecutable(
  value: string,
  targetPlatform: NodeJS.Platform = platform(),
): string {
  const windows = targetPlatform === "win32";
  const looksLikePath = windows
    ? value.includes("/") || value.includes("\\") || value.startsWith(".")
    : value.includes("/") || value.startsWith(".");
  if (!looksLikePath) return value;
  return (windows ? win32 : posix).resolve(value);
}

/**
 * Avoid common credential shapes even when the caller forgot to list a secret.
 * This is a diagnostic aid; callers must still pass known secrets through `secrets`.
 */
export function redactProcessOutput(text: string, secrets: readonly string[] = []): string {
  let output = text;
  for (const secret of secrets) {
    if (secret) output = output.split(secret).join("[redacted]");
  }
  output = output.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1[redacted]@");
  output = output.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]");
  output = output.replace(
    /\b(api[_-]?key|token|password|secret|cookie)\s*[:=]\s*["']?[^"'\s,;]+/gi,
    "$1=[redacted]",
  );
  return output;
}

class RollingText {
  readonly #limit: number;
  #chunks: Buffer[] = [];
  #bytes = 0;
  #truncated = false;

  constructor(limit: number) {
    this.#limit = Math.max(0, limit);
  }

  append(chunk: Buffer): void {
    if (!chunk.length) return;
    if (this.#limit === 0) {
      this.#truncated = true;
      return;
    }
    this.#chunks.push(chunk);
    this.#bytes += chunk.length;
    while (this.#bytes > this.#limit && this.#chunks.length) {
      const excess = this.#bytes - this.#limit;
      const first = this.#chunks[0]!;
      if (first.length <= excess) {
        this.#chunks.shift();
        this.#bytes -= first.length;
        this.#truncated = true;
      } else {
        this.#chunks[0] = first.subarray(excess);
        this.#bytes -= excess;
        this.#truncated = true;
      }
    }
  }

  text(): string {
    return Buffer.concat(this.#chunks).toString("utf8");
  }

  get truncated(): boolean {
    return this.#truncated;
  }
}

function defaultSpawn(executable: string, args: readonly string[], options: SpawnOptions): ChildProcess {
  return spawn(executable, [...args], {
    ...options,
    detached: platform() !== "win32",
  });
}

function killChild(child: ChildProcess, signal?: NodeJS.Signals): void {
  try {
    child.kill(signal);
  } catch {
    // The child may already have exited.
  }
}

function processGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function childExited(child: ChildProcess): boolean {
  return child.exitCode != null || child.signalCode != null;
}

async function waitForProcessTree(child: ChildProcess, pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (childExited(child) && !processGroupAlive(pid)) return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await new Promise<void>((resolvePromise) => {
      setTimeout(resolvePromise, Math.min(PROCESS_TREE_POLL_MS, remaining));
    });
  }
}

function signalProcessTree(
  child: ChildProcess,
  pid: number,
  signal: NodeJS.Signals,
): void {
  try {
    process.kill(-pid, signal);
  } catch {
    killChild(child, signal);
  }
}

export async function terminateProcessTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (!pid) {
    killChild(child);
    return;
  }
  if (platform() === "win32") {
    await new Promise<void>((done) => {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        shell: false,
        windowsHide: true,
        stdio: "ignore",
      });
      const timer = setTimeout(() => {
        killer.kill();
        try {
          child.kill();
        } catch {
          // The child may already have exited.
        }
        done();
      }, 3_000);
      killer.once("exit", (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          try {
            child.kill();
          } catch {
            // The child may already have exited.
          }
        }
        done();
      });
      killer.once("error", () => {
        clearTimeout(timer);
        try {
          child.kill();
        } catch {
          // The child may already have exited.
        }
        done();
      });
    });
    return;
  }

  signalProcessTree(child, pid, "SIGTERM");
  if (await waitForProcessTree(child, pid, PROCESS_TREE_GRACE_MS)) return;
  signalProcessTree(child, pid, "SIGKILL");
  await waitForProcessTree(child, pid, PROCESS_TREE_GRACE_MS);
}

/**
 * Runs an executable directly with an argv array. Shell expansion is never enabled.
 * Returned output is bounded and redacted before it reaches callers or logs.
 */
export class ProcessRunner {
  readonly #spawn: SpawnProcess;
  readonly #killTree: KillProcessTree;

  constructor(options: { spawn?: SpawnProcess; killTree?: KillProcessTree } = {}) {
    this.#spawn = options.spawn ?? defaultSpawn;
    this.#killTree = options.killTree ?? terminateProcessTree;
  }

  async run(request: ProcessRunRequest): Promise<ProcessRunResult> {
    const startedAt = Date.now();
    const blank = (overrides: Partial<ProcessRunResult>): ProcessRunResult => ({
      exitCode: null,
      terminatingSignal: null,
      stdout: "",
      stderr: "",
      durationMs: Math.max(0, Date.now() - startedAt),
      timedOut: false,
      cancelled: false,
      outputTruncated: false,
      spawnError: null,
      ...overrides,
    });

    if (!request.executable.trim()) return blank({ spawnError: "empty executable" });
    if (request.signal?.aborted) return blank({ cancelled: true });

    const executable = resolveProcessExecutable(request.executable);
    const args = [...(request.args ?? [])];
    const limit = request.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
    const stdout = new RollingText(limit);
    const stderr = new RollingText(limit);
    let truncated = false;

    let child: ChildProcess;
    try {
      child = this.#spawn(executable, args, {
        cwd: request.cwd,
        env: request.env,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      return blank({ spawnError: redactProcessOutput(error instanceof Error ? error.message : String(error), request.secrets) });
    }

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout.append(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      if (stdout.truncated) truncated = true;
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr.append(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      if (stderr.truncated) truncated = true;
    });

    let settled = false;
    let terminating = false;
    let timedOut = false;
    let cancelled = false;

    const result = await new Promise<ProcessRunResult>((finish) => {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let termination: Promise<void> | undefined;
      let terminationFinished = false;
      let outcome:
        | {
            exitCode: number | null;
            terminatingSignal: NodeJS.Signals | null;
            spawnError: string | null;
          }
        | undefined;

      const settle = (completed: NonNullable<typeof outcome>) => {
        if (settled) return;
        settled = true;
        if (timeout) clearTimeout(timeout);
        request.signal?.removeEventListener("abort", onAbort);
        finish(
          blank({
            exitCode: completed.exitCode,
            terminatingSignal: completed.terminatingSignal,
            stdout: redactProcessOutput(stdout.text(), request.secrets),
            stderr: redactProcessOutput(stderr.text(), request.secrets),
            timedOut,
            cancelled,
            outputTruncated: truncated,
            spawnError:
              completed.spawnError === null
                ? null
                : redactProcessOutput(completed.spawnError, request.secrets),
          }),
        );
      };

      const publishOutcome = () => {
        if (!outcome || settled) return;
        if (termination && !terminationFinished) return;
        settle(outcome);
      };

      const observe = (completed: NonNullable<typeof outcome>) => {
        if (outcome) return;
        outcome = completed;
        publishOutcome();
      };

      const stop = (reason: "timeout" | "cancel") => {
        if (settled || terminating) return;
        terminating = true;
        if (reason === "timeout") timedOut = true;
        else cancelled = true;
        let killRequest: Promise<void>;
        try {
          killRequest = this.#killTree(child);
        } catch {
          killChild(child);
          killRequest = Promise.resolve();
        }
        termination = killRequest
          .catch(() => {
            killChild(child);
          })
          .then(() => {
            terminationFinished = true;
            publishOutcome();
          });
      };
      const onAbort = () => {
        stop("cancel");
      };
      request.signal?.addEventListener("abort", onAbort, { once: true });

      if (request.timeoutMs !== undefined) {
        if (!Number.isFinite(request.timeoutMs) || request.timeoutMs < 0) {
          request.signal?.removeEventListener("abort", onAbort);
          settled = true;
          finish(blank({ spawnError: "invalid timeout" }));
          return;
        }
        timeout = setTimeout(() => {
          stop("timeout");
        }, request.timeoutMs);
      }

      child.once("error", (error) => {
        observe({
          exitCode: null,
          terminatingSignal: null,
          spawnError: error.message,
        });
      });
      // `close` fires after stdout/stderr have drained, unlike `exit`.
      child.once("close", (code, terminatingSignal) => {
        observe({
          exitCode: code,
          terminatingSignal,
          spawnError: null,
        });
      });
    });

    return result;
  }
}

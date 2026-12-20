/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { platform } from "node:os";
import {
  redactProcessOutput,
  resolveProcessExecutable,
  terminateProcessTree,
  type KillProcessTree,
  type ProcessRunResult,
  type SpawnProcess,
} from "../audio/runner.ts";

export interface TrainingCommand {
  executable: string;
  args: readonly string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
  maxOutputBytes?: number;
  secrets?: readonly string[];
  onLine?: (line: string, stream: "stdout" | "stderr") => void;
}

export interface TrainingCommandRunner {
  run(command: TrainingCommand): Promise<ProcessRunResult>;
}

const OUTPUT_LIMIT = 2 * 1024 * 1024;
const MAX_STREAMED_LINE = 16 * 1024;

class RollingOutput {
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
      } else {
        this.#chunks[0] = first.subarray(excess);
        this.#bytes -= excess;
      }
      this.#truncated = true;
    }
  }

  text(): string {
    return Buffer.concat(this.#chunks).toString("utf8");
  }

  get truncated(): boolean {
    return this.#truncated;
  }
}

class LineStream {
  readonly #stream: "stdout" | "stderr";
  readonly #secrets: readonly string[];
  readonly #emit: ((line: string, stream: "stdout" | "stderr") => void) | undefined;
  #pending = "";

  constructor(
    stream: "stdout" | "stderr",
    secrets: readonly string[],
    emit?: (line: string, stream: "stdout" | "stderr") => void,
  ) {
    this.#stream = stream;
    this.#secrets = secrets;
    this.#emit = emit;
  }

  append(chunk: Buffer): void {
    if (!this.#emit) return;
    this.#pending += chunk.toString("utf8");
    while (this.#pending.length) {
      const newline = this.#pending.search(/\r?\n/);
      if (newline < 0) {
        this.#flushOversized();
        return;
      }
      const line = this.#pending.slice(0, newline).replace(/\r$/, "");
      const match = /^\r?\n/.exec(this.#pending.slice(newline));
      this.#pending = this.#pending.slice(newline + (match?.[0].length ?? 1));
      this.#emit(redactProcessOutput(line, this.#secrets).slice(0, MAX_STREAMED_LINE), this.#stream);
    }
  }

  end(): void {
    if (!this.#emit || !this.#pending) return;
    this.#emit(redactProcessOutput(this.#pending, this.#secrets).slice(0, MAX_STREAMED_LINE), this.#stream);
    this.#pending = "";
  }

  #flushOversized(): void {
    if (this.#pending.length < MAX_STREAMED_LINE) return;
    const line = this.#pending.slice(0, MAX_STREAMED_LINE);
    this.#pending = this.#pending.slice(MAX_STREAMED_LINE);
    this.#emit?.(redactProcessOutput(line, this.#secrets), this.#stream);
  }
}

function defaultSpawn(
  executable: string,
  args: readonly string[],
  options: SpawnOptions,
): ChildProcess {
  return spawn(executable, [...args], {
    ...options,
    detached: platform() !== "win32",
  });
}

function killChild(child: ChildProcess): void {
  try {
    child.kill();
  } catch {
    // The child may already have exited.
  }
}

/**
 * Runs a child directly with an argv array, streams redacted lines for real
 * progress parsing, bounds retained output, and terminates the entire process
 * tree on timeout or cancellation.
 */
export class SystemTrainingProcessRunner implements TrainingCommandRunner {
  readonly #spawn: SpawnProcess;
  readonly #kill: KillProcessTree;

  constructor(options: { spawn?: SpawnProcess; killProcessTree?: KillProcessTree } = {}) {
    this.#spawn = options.spawn ?? defaultSpawn;
    this.#kill = options.killProcessTree ?? terminateProcessTree;
  }

  async run(command: TrainingCommand): Promise<ProcessRunResult> {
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

    if (!command.executable.trim()) return blank({ spawnError: "empty executable" });
    if (!Number.isFinite(command.timeoutMs) || command.timeoutMs <= 0) {
      return blank({ spawnError: "invalid timeout" });
    }
    if (command.signal?.aborted) return blank({ cancelled: true });

    let child: ChildProcess;
    try {
      child = this.#spawn(resolveProcessExecutable(command.executable), [...command.args], {
        cwd: command.cwd,
        env: command.env,
        shell: false,
        windowsHide: true,
        detached: platform() !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      return blank({
        spawnError: redactProcessOutput(
          error instanceof Error ? error.message : String(error),
          command.secrets,
        ),
      });
    }

    const limit = command.maxOutputBytes ?? OUTPUT_LIMIT;
    const stdout = new RollingOutput(limit);
    const stderr = new RollingOutput(limit);
    const stdoutLines = new LineStream("stdout", command.secrets ?? [], command.onLine);
    const stderrLines = new LineStream("stderr", command.secrets ?? [], command.onLine);
    let truncated = false;

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdout.append(buffer);
      stdoutLines.append(buffer);
      if (stdout.truncated) truncated = true;
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stderr.append(buffer);
      stderrLines.append(buffer);
      if (stderr.truncated) truncated = true;
    });

    let settled = false;
    let terminating = false;
    let timedOut = false;
    let cancelled = false;

    return new Promise<ProcessRunResult>((finish) => {
      const timer = setTimeout(() => stop("timeout"), command.timeoutMs);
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
        clearTimeout(timer);
        command.signal?.removeEventListener("abort", onAbort);
        stdoutLines.end();
        stderrLines.end();
        finish(
          blank({
            exitCode: completed.exitCode,
            terminatingSignal: completed.terminatingSignal,
            stdout: redactProcessOutput(stdout.text(), command.secrets),
            stderr: redactProcessOutput(stderr.text(), command.secrets),
            timedOut,
            cancelled,
            outputTruncated: truncated,
            spawnError:
              completed.spawnError === null
                ? null
                : redactProcessOutput(completed.spawnError, command.secrets),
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
          killRequest = this.#kill(child);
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

      const onAbort = () => stop("cancel");
      command.signal?.addEventListener("abort", onAbort, { once: true });

      child.once("error", (error) => {
        observe({
          exitCode: null,
          terminatingSignal: null,
          spawnError: error.message,
        });
      });
      child.once("close", (code, signal) => {
        observe({
          exitCode: code,
          terminatingSignal: signal,
          spawnError: null,
        });
      });
    });
  }
}

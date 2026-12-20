/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {
  spawn,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import { win32 } from "node:path";

type WorkRootSpawn = (
  executable: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export type PrepareWorkRootOptions = {
  platform?: NodeJS.Platform;
  environment?: NodeJS.ProcessEnv;
  spawnProcess?: WorkRootSpawn;
  timeoutMs?: number;
};

export class WorkRootPreparationError extends Error {
  readonly reason: "spawn" | "timeout" | "exit";
  readonly exitCode?: number | null;

  constructor(
    reason: "spawn" | "timeout" | "exit",
    options: { exitCode?: number | null; cause?: unknown } = {},
  ) {
    super(
      reason === "timeout"
        ? "timed out while preparing the Windows audio work directory"
        : reason === "exit"
          ? "icacls could not prepare the Windows audio work directory"
          : "icacls could not be started",
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "WorkRootPreparationError";
    this.reason = reason;
    if (options.exitCode !== undefined) this.exitCode = options.exitCode;
  }
}

/**
 * Music tools shipped in older directories can carry a Windows Low Integrity
 * label. Such processes cannot write to a Medium Integrity work directory,
 * even when their own files are executable. Give only the disposable work root
 * an inheritable Low label so those tools can create their job subdirectories.
 */
export async function prepareWorkRootForAudioTools(
  workRoot: string,
  options: PrepareWorkRootOptions = {},
): Promise<void> {
  if ((options.platform ?? process.platform) !== "win32") return;

  const environment = options.environment ?? process.env;
  const systemRoot =
    environment.SystemRoot?.trim() ||
    environment.WINDIR?.trim() ||
    "C:\\Windows";
  const executable = win32.join(systemRoot, "System32", "icacls.exe");
  const spawnProcess = options.spawnProcess ?? spawn;
  const timeoutMs = options.timeoutMs ?? 15_000;

  await new Promise<void>((resolvePromise, rejectPromise) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const settle = (error?: WorkRootPreparationError) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (error) rejectPromise(error);
      else resolvePromise();
    };

    let child: ChildProcess;
    try {
      child = spawnProcess(
        executable,
        [workRoot, "/setintegritylevel", "(OI)(CI)L"],
        {
          shell: false,
          windowsHide: true,
          stdio: "ignore",
        },
      );
    } catch (error) {
      settle(new WorkRootPreparationError("spawn", { cause: error }));
      return;
    }

    timer = setTimeout(() => {
      settle(new WorkRootPreparationError("timeout"));
      try {
        child.kill();
      } catch {
        // The short-lived helper may have exited between the timeout and kill.
      }
    }, timeoutMs);
    timer.unref();

    child.once("error", (error) => {
      settle(new WorkRootPreparationError("spawn", { cause: error }));
    });
    child.once("close", (exitCode) => {
      if (exitCode === 0) settle();
      else settle(new WorkRootPreparationError("exit", { exitCode }));
    });
  });
}

/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import type { DurationBenchmark } from "../audio/training.ts";
import type { TrainingPersistedState, TrainingRepository } from "./types.ts";

export const DEFAULT_TRAINING_BENCHMARK: DurationBenchmark = {
  msPerStep: 1_100,
  msPerClip: 25_000,
  fixedOverheadMs: 120_000,
  calibrationRatio: 1,
};

export class TrainingStateFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TrainingStateFormatError";
  }
}

export function initialTrainingState(): TrainingPersistedState {
  return {
    version: 1,
    benchmark: { ...DEFAULT_TRAINING_BENCHMARK },
    jobs: [],
  };
}

export function validateTrainingState(raw: unknown): TrainingPersistedState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TrainingStateFormatError("训练状态文件结构无效，已拒绝覆盖。");
  }
  const state = raw as Partial<TrainingPersistedState>;
  if (state.version !== 1 || !state.benchmark || !Array.isArray(state.jobs)) {
    throw new TrainingStateFormatError("训练状态文件版本或结构不受支持，已拒绝覆盖。");
  }
  for (const key of [
    "msPerStep",
    "msPerClip",
    "fixedOverheadMs",
    "calibrationRatio",
  ] as const) {
    const value = state.benchmark[key];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new TrainingStateFormatError(`训练耗时基准字段 ${key} 无效。`);
    }
  }
  if (state.benchmark.calibrationRatio <= 0) {
    throw new TrainingStateFormatError("训练耗时校准系数无效。");
  }
  for (const job of state.jobs) {
    if (
      !job ||
      typeof job !== "object" ||
      typeof job.id !== "string" ||
      typeof job.voiceId !== "string" ||
      typeof job.voiceName !== "string" ||
      !Array.isArray(job.sources) ||
      !["queued", "training", "completed", "failed", "cancelled"].includes(job.status) ||
      job.version !== 1 ||
      typeof job.outputDirectory !== "string" ||
      typeof job.requestedSteps !== "number" ||
      !Number.isInteger(job.requestedSteps) ||
      typeof job.steps !== "number" ||
      !Number.isInteger(job.steps) ||
      typeof job.batchSize !== "number" ||
      !Number.isInteger(job.batchSize) ||
      typeof job.progress !== "number" ||
      !Number.isFinite(job.progress) ||
      typeof job.stageCode !== "string" ||
      typeof job.message !== "string" ||
      typeof job.createdAt !== "string" ||
      typeof job.updatedAt !== "string" ||
      typeof job.elapsedMs !== "number" ||
      !Number.isFinite(job.elapsedMs) ||
      (job.workspaceRunId !== undefined &&
        (typeof job.workspaceRunId !== "string" ||
          !/^[a-f0-9]{24}$/.test(job.workspaceRunId))) ||
      !job.sources.every(
        (source) =>
          source &&
          typeof source === "object" &&
          typeof (source as { path?: unknown }).path === "string",
      )
    ) {
      throw new TrainingStateFormatError("训练任务记录结构无效。");
    }
  }
  return structuredClone(state as TrainingPersistedState);
}

/**
 * Stores internal training task state in one plugin-owned JSON document.
 * Paths and diagnostics stay in this file and are never included in public
 * TrainingJobSummary values.
 */
export class FileTrainingRepository implements TrainingRepository {
  readonly #path: string;

  constructor(path: string) {
    if (!isAbsolute(path)) throw new Error("训练状态文件必须位于绝对路径。");
    this.#path = resolve(path);
  }

  async load(): Promise<TrainingPersistedState> {
    let raw: string;
    try {
      raw = await readFile(this.#path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return initialTrainingState();
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new TrainingStateFormatError("训练状态文件不是有效 JSON，已保留原文件且未覆盖。");
    }
    return validateTrainingState(parsed);
  }

  async save(state: TrainingPersistedState): Promise<void> {
    const validated = validateTrainingState(state);
    const directory = dirname(this.#path);
    await mkdir(directory, { recursive: true });
    const temporary = `${this.#path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    await writeFile(temporary, `${JSON.stringify(validated, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      await rename(temporary, this.#path);
    } catch (error) {
      await rm(temporary, { force: true });
      throw new Error(`无法原子保存训练状态 ${basename(this.#path)}。`, { cause: error });
    }
  }
}

export class MemoryTrainingRepository implements TrainingRepository {
  #state: TrainingPersistedState;

  constructor(initial: TrainingPersistedState = initialTrainingState()) {
    this.#state = validateTrainingState(initial);
  }

  async load(): Promise<TrainingPersistedState> {
    return structuredClone(this.#state);
  }

  async save(state: TrainingPersistedState): Promise<void> {
    this.#state = validateTrainingState(state);
  }
}

export interface TrainingConfigAccess {
  read<T = Record<string, unknown>>(file?: string): Promise<T>;
  save<T>(file: string, value: T): Promise<void>;
}

/**
 * Adapter for WhaleLife's ctx.config surface. It keeps the same single-file
 * atomic validation contract as FileTrainingRepository and never overwrites a
 * corrupt or newer state document.
 */
export class ConfigTrainingRepository implements TrainingRepository {
  readonly #config: TrainingConfigAccess;
  readonly #file: string;

  constructor(config: TrainingConfigAccess, file = "training-state.json") {
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(file) || file === "." || file === "..") {
      throw new Error("训练状态文件名无效。");
    }
    this.#config = config;
    this.#file = file;
  }

  async load(): Promise<TrainingPersistedState> {
    const raw = await this.#config.read<unknown>(this.#file);
    if (
      raw &&
      typeof raw === "object" &&
      !Array.isArray(raw) &&
      Object.keys(raw as Record<string, unknown>).length === 0
    ) {
      return initialTrainingState();
    }
    return validateTrainingState(raw);
  }

  async save(state: TrainingPersistedState): Promise<void> {
    await this.#config.save(this.#file, validateTrainingState(state));
  }
}

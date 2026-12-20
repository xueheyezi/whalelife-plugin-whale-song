/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import type { TrainingBackendService } from "../training/types.ts";
import type {
  ExternalTrainingJobInternal,
  ExternalTrainingPersistedState,
} from "./training-types.ts";

export class ExternalTrainingStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExternalTrainingStateError";
  }
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._+-]{7,127}$/;
const SHA256 = /^[a-f0-9]{64}$/;

function initial(): ExternalTrainingPersistedState {
  return { version: 1, jobs: [] };
}

function positiveInteger(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function nonNegativeFinite(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function validJob(raw: unknown): raw is ExternalTrainingJobInternal {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const job = raw as Partial<ExternalTrainingJobInternal>;
  if (
    job.version !== 1 ||
    typeof job.id !== "string" ||
    !/^tr_[a-f0-9]{18}$/.test(job.id) ||
    typeof job.voiceId !== "string" ||
    !/^voice-[a-f0-9]{24}$/.test(job.voiceId) ||
    typeof job.voiceName !== "string" ||
    !Array.isArray(job.sources) ||
    !Array.isArray(job.uploadIds) ||
    !positiveInteger(job.steps) ||
    typeof job.outputDirectory !== "string" ||
    !isAbsolute(job.outputDirectory) ||
    !positiveInteger(job.batchSize) ||
    job.sampleRate !== "40k" ||
    job.modelVersion !== "v2" ||
    !positiveInteger(job.maxClipCount) ||
    !positiveInteger(job.maxSourceDurationSec) ||
    !positiveInteger(job.maxSourceFiles) ||
    typeof job.silenceNoiseDb !== "number" ||
    typeof job.silenceMinDurationSec !== "number" ||
    typeof job.configId !== "string" ||
    !SAFE_ID.test(job.configId) ||
    !job.limits ||
    !positiveInteger(job.limits.maxUploadBytes) ||
    !positiveInteger(job.limits.maxSourceFiles) ||
    !positiveInteger(job.limits.maxModelBytes) ||
    !positiveInteger(job.limits.maxIndexBytes) ||
    !positiveInteger(job.limits.maxPreviewBytes) ||
    !["queued", "training", "completed", "failed", "cancelled"].includes(
      String(job.status),
    ) ||
    typeof job.progress !== "number" ||
    !Number.isFinite(job.progress) ||
    typeof job.stageCode !== "string" ||
    typeof job.message !== "string" ||
    !positiveInteger(job.requestedSteps) ||
    typeof job.cancelRequested !== "boolean" ||
    typeof job.cancelPending !== "boolean" ||
    !["pending", "submitting", "submitted", "uncertain", "not_submitted"].includes(
      String(job.submitState),
    ) ||
    !["poll", "download", "publish", undefined].includes(job.resumeState) ||
    typeof job.createdAt !== "string" ||
    typeof job.updatedAt !== "string" ||
    (job.startedAt !== null && typeof job.startedAt !== "string") ||
    (job.finishedAt !== null && typeof job.finishedAt !== "string") ||
    !positiveInteger(job.sourceCount) ||
    !positiveInteger(job.sourceBytes)
  ) {
    return false;
  }
  return job.sources.every((source) => {
    if (!source || typeof source !== "object") return false;
    const item = source as Partial<ExternalTrainingJobInternal["sources"][number]>;
    return (
      typeof item.path === "string" &&
      isAbsolute(item.path) &&
      typeof item.name === "string" &&
      typeof item.mimeType === "string" &&
      positiveInteger(item.sizeBytes) &&
      typeof item.sha256 === "string" &&
      SHA256.test(item.sha256)
    );
  });
}

export function validateExternalTrainingState(
  raw: unknown,
): ExternalTrainingPersistedState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ExternalTrainingStateError("外部训练状态文件结构无效。");
  }
  const state = raw as Partial<ExternalTrainingPersistedState>;
  if (state.version !== 1 || !Array.isArray(state.jobs) || !state.jobs.every(validJob)) {
    throw new ExternalTrainingStateError("外部训练状态文件版本或记录不受支持。");
  }
  if (new Set(state.jobs.map((job) => job.id)).size !== state.jobs.length) {
    throw new ExternalTrainingStateError("外部训练状态文件包含重复任务。");
  }
  return structuredClone(state as ExternalTrainingPersistedState);
}

export class AtomicExternalTrainingRepository {
  readonly #path: string;

  constructor(path: string) {
    if (!isAbsolute(path)) throw new Error("外部训练状态路径必须是绝对路径。");
    this.#path = resolve(path);
  }

  async load(): Promise<ExternalTrainingPersistedState> {
    let text: string;
    try {
      text = await readFile(this.#path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return initial();
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ExternalTrainingStateError("外部训练状态文件不是有效 JSON。");
    }
    return validateExternalTrainingState(parsed);
  }

  async save(state: ExternalTrainingPersistedState): Promise<void> {
    const validated = validateExternalTrainingState(state);
    const directory = dirname(this.#path);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = `${this.#path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    await writeFile(temporary, `${JSON.stringify(validated, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      await rename(temporary, this.#path);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw new Error(`无法原子保存外部训练状态 ${basename(this.#path)}。`, {
        cause: error,
      });
    }
  }
}

export interface ExternalTrainingRepository {
  load(): Promise<ExternalTrainingPersistedState>;
  save(state: ExternalTrainingPersistedState): Promise<void>;
}

/** The router owns both backends and implements the browser adapter surface. */
export type ExternalTrainingService = TrainingBackendService;

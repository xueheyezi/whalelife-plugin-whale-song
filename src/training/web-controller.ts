/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { lstat, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { sanitizeVoiceName } from "../core/settings.ts";
import type { StateRepository } from "../core/store.ts";
import type { WebTrainingAdapter } from "../web/actions.ts";
import { UPLOAD_RETENTION_MS } from "../web/uploads.ts";
import { DEFAULT_TRAINING_BENCHMARK } from "./repository.ts";
import type {
  TrainingBackendService,
  TrainingInputSource,
  TrainingStartRequest,
} from "./types.ts";

const MAX_TRAINING_UPLOADS = 500;
const MAX_FUTURE_CLOCK_SKEW_MS = 5 * 60_000;

function isWithin(root: string, candidate: string): boolean {
  let left = resolve(root);
  let right = resolve(candidate);
  if (process.platform === "win32") {
    left = left.toLowerCase();
    right = right.toLowerCase();
  }
  const rel = relative(left, right);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function samePath(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === "win32"
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

/**
 * Converts browser upload selections into the stricter training coordinator
 * request. Uploaded files remain confined to the plugin's private upload root.
 */
export class WebTrainingController implements WebTrainingAdapter {
  readonly #repo: StateRepository;
  readonly #training: TrainingBackendService;
  readonly #uploadsRoot: string;
  readonly #now: () => Date;
  #tail: Promise<unknown> = Promise.resolve();

  constructor(options: {
    repo: StateRepository;
    training: TrainingBackendService;
    uploadsRoot: string;
    now?: () => Date;
  }) {
    this.#repo = options.repo;
    this.#training = options.training;
    this.#uploadsRoot = options.uploadsRoot;
    this.#now = options.now ?? (() => new Date());
  }

  start(
    input: {
      name: string;
      steps: number;
      uploadIds: string[];
      collectionId: string;
      outputDirectory: string;
      externalUploadConfirmed?: boolean;
    },
    signal: AbortSignal,
  ): Promise<unknown> {
    const run = this.#tail
      .catch(() => undefined)
      .then(() => this.#start(input, signal));
    this.#tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async cancel(jobId: string): Promise<unknown> {
    if (!/^tr_[a-f0-9]{18}$/.test(jobId)) {
      throw new Error("训练任务 ID 无效。");
    }
    const result = await this.#training.cancel(jobId);
    if (!result) throw new Error("找不到这个训练任务。");
    return result;
  }

  async resume(jobId: string): Promise<unknown> {
    if (!/^tr_[a-f0-9]{18}$/.test(jobId)) {
      throw new Error("训练任务 ID 无效。");
    }
    if (!this.#training.resume) {
      throw new Error("这个训练任务不支持恢复。");
    }
    const result = await this.#training.resume(jobId);
    if (!result) throw new Error("找不到这个训练任务。");
    return result;
  }

  async listJobs(): Promise<unknown[]> {
    await this.#training.initialize();
    return this.#training.list();
  }

  async estimate(steps: number): Promise<{
    minutesFor100Steps: number;
    measured: boolean;
  }> {
    await this.#training.initialize();
    const benchmark = (
      this.#training as TrainingBackendService & {
        benchmark?: {
          calibrationRatio: number;
          msPerStep: number;
          msPerClip: number;
          fixedOverheadMs: number;
        };
      }
    ).benchmark;
    return {
      minutesFor100Steps: this.#training.estimateTraining(steps).expectedMinutes,
      measured: benchmark
        ? Math.abs(benchmark.calibrationRatio - 1) > 1e-9 ||
          benchmark.msPerStep !== DEFAULT_TRAINING_BENCHMARK.msPerStep ||
          benchmark.msPerClip !== DEFAULT_TRAINING_BENCHMARK.msPerClip ||
          benchmark.fixedOverheadMs !== DEFAULT_TRAINING_BENCHMARK.fixedOverheadMs
        : false,
    };
  }

  async #start(
    input: {
      name: string;
      steps: number;
      uploadIds: string[];
      collectionId: string;
      outputDirectory: string;
      externalUploadConfirmed?: boolean;
    },
    signal: AbortSignal,
  ): Promise<unknown> {
    signal.throwIfAborted();
    const state = await this.#repo.read();
    const configuredRoot = state.settings.directories.voices;
    if (!configuredRoot || !isAbsolute(configuredRoot)) {
      throw new Error("请先选择音色模型目录。");
    }
    if (
      typeof input.outputDirectory !== "string" ||
      !isAbsolute(input.outputDirectory) ||
      !samePath(input.outputDirectory, configuredRoot)
    ) {
      throw new Error("训练输出目录与当前音色模型目录不一致，请刷新页面后重试。");
    }
    const name = sanitizeVoiceName(
      input.name,
      state.voices.map((voice) => voice.name),
    );

    if (
      !Array.isArray(input.uploadIds) ||
      input.uploadIds.some((id) => typeof id !== "string" || !id.trim())
    ) {
      throw new Error("训练上传列表格式无效，请刷新页面后重试。");
    }
    if (typeof input.collectionId !== "string") {
      throw new Error("训练样本批次标识无效。");
    }
    const ids = [...new Set(input.uploadIds)];
    if (ids.length > MAX_TRAINING_UPLOADS) {
      throw new Error(`一次训练最多使用 ${MAX_TRAINING_UPLOADS} 个上传文件。`);
    }
    const nowMs = this.#now().getTime();
    if (!Number.isFinite(nowMs)) throw new Error("训练上传时间检查失败，请重试。");
    let canonicalUploadsRoot: string | undefined;
    const canonicalRoot = async (): Promise<string> => {
      if (canonicalUploadsRoot) return canonicalUploadsRoot;
      try {
        canonicalUploadsRoot = await realpath(this.#uploadsRoot);
        return canonicalUploadsRoot;
      } catch {
        throw new Error("插件私有上传目录不可用，请重新上传样本。");
      }
    };
    const validateUpload = async (
      record: (typeof state.uploads)[number],
    ): Promise<void> => {
      if (
        !/^[A-Za-z0-9_-]{8,80}$/.test(record.batchId) ||
        typeof record.tempPath !== "string" ||
        !isAbsolute(record.tempPath) ||
        record.tempPath.includes("\0")
      ) {
        throw new Error("训练上传记录无效，请重新上传样本。");
      }
      if (!isWithin(this.#uploadsRoot, record.tempPath)) {
        throw new Error("训练上传路径越出插件私有上传目录，已拒绝。");
      }
      const createdAt = Date.parse(record.createdAt);
      if (
        !Number.isFinite(createdAt) ||
        createdAt > nowMs + MAX_FUTURE_CLOCK_SKEW_MS ||
        nowMs - createdAt > UPLOAD_RETENTION_MS
      ) {
        throw new Error("训练上传已经过期，请重新上传样本。");
      }
      const root = await canonicalRoot();
      try {
        const link = await lstat(record.tempPath);
        if (!link.isFile() || link.isSymbolicLink() || link.size <= 0) throw new Error("not file");
        const canonicalFile = await realpath(record.tempPath);
        if (!isWithin(root, canonicalFile)) throw new Error("outside");
        const info = await stat(canonicalFile);
        if (!info.isFile() || info.size <= 0 || info.size !== record.sizeBytes) {
          throw new Error("changed");
        }
      } catch {
        throw new Error("训练上传文件不存在、发生变化或不是普通文件，请重新上传。");
      }
    };
    const byId = ids.map((id) => {
      const record = state.uploads.find(
        (upload) => upload.id === id && upload.purpose === "training",
      );
      if (!record) throw new Error("训练上传列表包含已过期或不存在的文件。");
      return record;
    });

    let records = byId;
    if (input.collectionId) {
      if (!/^[A-Za-z0-9_-]{8,80}$/.test(input.collectionId)) {
        throw new Error("训练样本批次标识无效。");
      }
      const collection = state.uploads.filter(
        (upload) =>
          upload.purpose === "training" && upload.batchId === input.collectionId,
      );
      if (!collection.length) throw new Error("训练样本批次已经失效，请重新选择。");
      if (collection.length > MAX_TRAINING_UPLOADS) {
        throw new Error(`一次训练最多使用 ${MAX_TRAINING_UPLOADS} 个上传文件。`);
      }
      records =
        byId.length > 0
          ? byId.filter((upload) => upload.batchId === input.collectionId)
          : collection;
      if (byId.length > 0 && records.length !== byId.length) {
        throw new Error("训练上传列表与样本批次不一致。");
      }
    }
    if (!records.length) throw new Error("请选择长音频或一组训练样本。");
    if (new Set(records.map((record) => record.batchId)).size !== 1) {
      throw new Error("训练上传列表必须来自同一个上传批次，请一次性选择样本后重试。");
    }
    if (records.length > MAX_TRAINING_UPLOADS) {
      throw new Error(`一次训练最多使用 ${MAX_TRAINING_UPLOADS} 个上传文件。`);
    }
    await Promise.all(records.map(validateUpload));

    const sources: TrainingInputSource[] = records.map((upload) => ({
      path: upload.tempPath,
      allowedRoot: this.#uploadsRoot,
      uploadId: upload.id,
      name: upload.name,
      mimeType: upload.mimeType,
      sizeBytes: upload.sizeBytes,
      sha256: upload.sha256,
    }));
    const request: TrainingStartRequest = {
      name,
      steps: input.steps,
      sources,
      outputDirectory: resolve(input.outputDirectory),
      ...(input.externalUploadConfirmed === true
        ? { externalUploadConfirmed: true }
        : {}),
    };
    return this.#training.enqueueStart(request);
  }
}

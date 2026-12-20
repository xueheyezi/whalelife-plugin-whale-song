/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { randomBytes } from "node:crypto";
import {
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rm,
  stat,
  unlink,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  calibrateTrainingBenchmark,
  estimateTrainingDuration,
  TRAINING_STEP_MAX,
  TRAINING_STEP_MIN,
  type DurationBenchmark,
} from "../audio/training.ts";
import { evaluateSampleHealth } from "../audio/slice.ts";
import { assertManagedVoiceModel, type TrainingEstimate } from "../audio/training.ts";
import { parseWavHeader } from "../audio/wav.ts";
import type { VoiceRecord } from "../core/model.ts";
import {
  prepareTrainingAudio,
  TrainingAudioPreparationError,
} from "./audio-input.ts";
import { startTrainingLogTail } from "./log-tail.ts";
import {
  AsyncGpuMutex,
  type TrainingGpuLease,
  type TrainingGpuMutex,
} from "./mutex.ts";
import {
  SystemTrainingProcessRunner,
  type TrainingCommandRunner,
} from "./process.ts";
import {
  DEFAULT_TRAINING_BENCHMARK,
} from "./repository.ts";
import {
  buildRvcCommandSet,
  cleanupRvcWorkspace,
  createRvcWorkspacePaths,
  locateCreatedIndex,
  normalizeEnvironment,
  prepareRvcTrainingConfiguration,
  sha256File,
  stageProgressFromLine,
  stepsToWholeEpochs,
  trainingStepFromLine,
  validateTrainingEnvironment,
  writeJsonAtomic,
  type RvcWorkspacePaths,
} from "./rvc.ts";
import type {
  TrainingCoordinatorEvent,
  TrainingEnvironment,
  TrainingEstimateSummary,
  TrainingJobInternal,
  TrainingJobSummary,
  TrainingPersistedState,
  TrainingResult,
  TrainingStartRequest,
  TrainingVoiceWriter,
  TrainingRepository,
} from "./types.ts";

export interface TrainingCoordinatorOptions {
  repository: TrainingRepository;
  environment: TrainingEnvironment;
  defaultOutputDirectory?: string;
  gpuMutex?: TrainingGpuMutex;
  runner?: TrainingCommandRunner;
  voiceWriter?: TrainingVoiceWriter;
  now?: () => Date;
  /** Keeps UI state bounded while preserving recent task history. */
  maxHistory?: number;
}

export class TrainingFailure extends Error {
  readonly code: string;
  readonly stage: TrainingJobInternal["stageCode"];
  readonly retryable: boolean;

  constructor(
    code: string,
    message: string,
    options: {
      stage?: TrainingJobInternal["stageCode"];
      retryable?: boolean;
      cause?: unknown;
    } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "TrainingFailure";
    this.code = code;
    this.stage = options.stage ?? "resolving";
    this.retryable = options.retryable ?? false;
  }
}

interface ActiveTraining {
  controller: AbortController;
}

const STAGE_LABELS: Partial<Record<TrainingJobInternal["stageCode"], string>> = {
  resolving: "检查训练环境与输入",
  analyzing: "分析人声与静音",
  slicing: "拆分训练片段",
  preprocess: "RVC 数据切分",
  extractF0: "提取音高特征",
  extractHubert: "提取声音特征",
  train: "训练专属音色模型",
  buildIndex: "构建声音索引",
  preview: "生成试听并校验成品",
  packaging: "保存托管音色",
};

const ALLOWED_STAGE_CODES: ReadonlySet<string> = new Set([
  "queued",
  "resolving",
  "analyzing",
  "slicing",
  "preprocess",
  "extractF0",
  "extractHubert",
  "train",
  "buildIndex",
  "preview",
  "packaging",
  "completed",
  "failed",
  "cancelled",
]);

export function summarizeTrainingEstimate(estimate: TrainingEstimate): TrainingEstimateSummary {
  return {
    expectedMs: estimate.expectedMs,
    lowerMs: estimate.lowerMs,
    upperMs: estimate.upperMs,
    expectedMinutes: Math.max(1, Math.round(estimate.expectedMs / 60_000)),
    lowerMinutes: Math.max(1, Math.round(estimate.lowerMs / 60_000)),
    upperMinutes: Math.max(1, Math.round(estimate.upperMs / 60_000)),
    calibrationRatio: estimate.calibrationRatio,
  };
}

function samePath(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === "win32"
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

export class TrainingCoordinator {
  readonly #repository: TrainingRepository;
  readonly #environment: TrainingEnvironment;
  readonly #defaultOutputDirectory: string | undefined;
  readonly #gpuMutex: TrainingGpuMutex;
  readonly #runner: TrainingCommandRunner;
  readonly #voiceWriter: TrainingVoiceWriter | undefined;
  readonly #now: () => Date;
  readonly #maxHistory: number;
  readonly #jobs = new Map<string, TrainingJobInternal>();
  readonly #active = new Map<string, ActiveTraining>();
  readonly #listeners = new Set<(event: TrainingCoordinatorEvent) => void>();
  #benchmark: DurationBenchmark = { ...DEFAULT_TRAINING_BENCHMARK };
  #initializePromise: Promise<void> | undefined;
  #drainPromise: Promise<void> | undefined;
  #saveTail: Promise<unknown> = Promise.resolve();
  #closed = false;

  constructor(options: TrainingCoordinatorOptions) {
    this.#repository = options.repository;
    this.#environment = options.environment;
    this.#defaultOutputDirectory = options.defaultOutputDirectory
      ? normalizeAbsolutePath(options.defaultOutputDirectory, "默认训练输出目录")
      : undefined;
    this.#gpuMutex = options.gpuMutex ?? new AsyncGpuMutex();
    this.#runner = options.runner ?? new SystemTrainingProcessRunner();
    this.#voiceWriter = options.voiceWriter;
    this.#now = options.now ?? (() => new Date());
    this.#maxHistory = options.maxHistory ?? 100;
    if (!Number.isInteger(this.#maxHistory) || this.#maxHistory < 1 || this.#maxHistory > 1000) {
      throw new Error("训练任务历史上限必须是 1–1000 的整数。");
    }
  }

  subscribe(listener: (event: TrainingCoordinatorEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  estimateTraining(
    steps: number,
    clipCount = 1,
  ): TrainingEstimateSummary {
    validateRequestedSteps(steps);
    if (!Number.isInteger(clipCount) || clipCount < 1 || clipCount > 10_000) {
      throw new Error("片段数量必须是 1–10000 的整数。");
    }
    return summarizeTrainingEstimate(
      estimateTrainingDuration(this.#benchmark, { steps, clipCount }),
    );
  }

  get benchmark(): DurationBenchmark {
    return { ...this.#benchmark };
  }

  async initialize(): Promise<void> {
    if (!this.#initializePromise) {
      this.#initializePromise = this.#initializeInternal();
    }
    return this.#initializePromise;
  }

  async enqueueStart(raw: TrainingStartRequest): Promise<TrainingJobSummary> {
    await this.initialize();
    if (this.#closed) throw new Error("训练协调器已关闭。");
    const request = this.#validateStartRequest(raw);
    const now = this.#timestamp();
    const jobId = `tr_${randomBytes(9).toString("hex")}`;
    const voiceId =
      request.voiceId ?? `voice-${randomBytes(12).toString("hex")}`;
    if (voiceId.length > 64 || !/^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/.test(voiceId)) {
      throw new Error("训练音色 ID 必须使用 8–64 位插件生成的字母、数字、下划线或连字符。");
    }
    if ([...this.#jobs.values()].some((item) => item.voiceId === voiceId)) {
      throw new Error("该音色目录已存在训练记录，请为新音色生成新的目录 ID。");
    }
    const outputDirectory = request.outputDirectory ??
      this.#defaultOutputDirectory;
    if (!outputDirectory) throw new Error("请先选择训练音色保存目录。");
    const job: TrainingJobInternal = {
      version: 1,
      id: jobId,
      voiceId,
      voiceName: request.name,
      sources: request.sources.map((source) => ({ ...source })),
      steps: request.steps,
      outputDirectory,
      batchSize: request.batchSize ?? 4,
      sampleRate: "40k",
      modelVersion: "v2",
      gpuDevice: request.gpuDevice ?? "0",
      maxClipCount: request.maxClipCount ?? 512,
      maxSourceDurationSec: request.maxSourceDurationSec ?? 7_200,
      maxSourceFiles: request.maxSourceFiles ?? 500,
      silenceNoiseDb: request.silenceNoiseDb ?? -40,
      silenceMinDurationSec: request.silenceMinDurationSec ?? 0.35,
      stageTimeoutsMs: { ...(request.stageTimeoutsMs ?? {}) },
      status: "queued",
      progress: 0,
      stageCode: "queued",
      message: "等待训练任务",
      requestedSteps: request.steps,
      totalEpochs: null,
      optimizerStepsEstimate: null,
      clipCount: null,
      sourceDurationSec: null,
      excludedSourceCount: 0,
      sampleHealth: null,
      estimate: null,
      elapsedMs: 0,
      remainingMs: null,
      cancelRequested: false,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      finishedAt: null,
    };
    this.#jobs.set(job.id, job);
    this.#pruneHistory();
    await this.#persist();

    const voice = this.#voiceRecord(job, "training");
    try {
      await this.#writeVoice(voice);
      this.#emit("queued", job, voice);
    } catch (error) {
      await this.#finishFailure(
        job,
        new TrainingFailure(
          "STATE_UNAVAILABLE",
          "无法保存新音色的训练状态，请检查插件存储空间。",
          { stage: "queued", cause: error },
        ),
        voice,
      );
      return this.#summary(job);
    }
    this.#scheduleDrain();
    return this.#summary(job);
  }

  async cancel(jobId: string): Promise<TrainingJobSummary | null> {
    await this.initialize();
    const job = this.#jobs.get(jobId);
    if (!job) return null;
    if (!["queued", "training"].includes(job.status)) return this.#summary(job);
    job.cancelRequested = true;
    job.updatedAt = this.#timestamp();
    job.message = "正在安全停止训练进程…";
    this.#emit("updated", job);
    if (job.status === "queued") {
      this.#completeCancelled(job);
      await this.#persist();
      const voice = this.#voiceRecord(job, "failed", "训练已取消。");
      try {
        await this.#writeVoice(voice);
      } catch {
        // The task is already marked cancelled; voice state failure is surfaced on the next action.
      }
      this.#emit("cancelled", job, voice);
      return this.#summary(job);
    }
    this.#active.get(job.id)?.controller.abort();
    return this.#summary(job);
  }

  list(): TrainingJobSummary[] {
    return [...this.#jobs.values()]
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id))
      .map((job) => this.#summary(job));
  }

  get(jobId: string): TrainingJobSummary | null {
    const job = this.#jobs.get(jobId);
    return job ? this.#summary(job) : null;
  }

  protectsUpload(upload: { id?: string; tempPath: string }): boolean {
    return [...this.#jobs.values()].some(
      (job) =>
        ["queued", "training"].includes(job.status) &&
        job.sources.some(
          (source) =>
            (upload.id !== undefined && source.uploadId === upload.id) ||
            samePath(source.path, upload.tempPath),
        ),
    );
  }

  async waitForIdle(): Promise<void> {
    await this.initialize();
    while (true) {
      if (this.#drainPromise) {
        await this.#drainPromise;
      }
      if (![...this.#jobs.values()].some((job) => job.status === "queued")) return;
      this.#scheduleDrain();
    }
  }

  async shutdown(): Promise<void> {
    await this.initialize();
    if (this.#closed) {
      await this.#waitForDrainCompletion();
      return;
    }
    for (const job of this.#jobs.values()) {
      if (job.status === "training") {
        job.cancelRequested = true;
        this.#active.get(job.id)?.controller.abort();
      } else if (job.status === "queued") {
        job.cancelRequested = true;
      }
    }
    // Let queued jobs pass through the existing drain loop so they are
    // persisted as cancelled, then disallow any further scheduling.
    await this.#waitForDrainCompletion();
    this.#closed = true;
  }

  async #initializeInternal(): Promise<void> {
    let loaded: TrainingPersistedState;
    try {
      loaded = await this.#repository.load();
    } catch (error) {
      throw new Error("无法读取训练任务状态，已停止加载以避免覆盖原文件。", { cause: error });
    }
    if (loaded.version !== 1) throw new Error("训练任务状态版本不受支持。");
    this.#benchmark = { ...loaded.benchmark };
    let recovered = false;
    const now = this.#timestamp();
    for (const job of loaded.jobs) {
      this.#jobs.set(job.id, structuredClone(job));
      const current = this.#jobs.get(job.id)!;
      if (current.status === "training" || current.status === "queued") {
        recovered = true;
        const wasCancel = current.cancelRequested;
        current.status = wasCancel ? "cancelled" : "failed";
        current.stageCode = wasCancel ? "cancelled" : "failed";
        current.progress = 100;
        current.message = wasCancel ? "训练已取消" : "上次关闭时训练被中断";
        current.errorCode = wasCancel ? "CANCELLED" : "TRAINING_INTERRUPTED";
        current.error = wasCancel
          ? "训练已取消。"
          : "插件上次停止时训练尚未完成；为安全起见不会自动重启，请重新发起训练。";
        current.retryable = false;
        current.finishedAt = now;
        current.updatedAt = now;
        current.remainingMs = 0;
        current.sources = [];
        current.elapsedMs = elapsedBetween(current.startedAt, now, current.elapsedMs);
        await this.#cleanupInterruptedWorkspace(current).catch(() => undefined);
        current.workspaceRunId = undefined;
        await this.#writeVoice(this.#voiceRecord(current, "failed", current.error)).catch(() => undefined);
        this.#emit(wasCancel ? "cancelled" : "failed", current);
      }
    }
    if (recovered) await this.#persist();
  }

  #validateStartRequest(raw: TrainingStartRequest): {
    voiceId?: string;
    name: string;
    sources: TrainingStartRequest["sources"];
    steps: number;
    outputDirectory?: string;
    batchSize?: number;
    sampleRate: "40k";
    modelVersion: "v2";
    gpuDevice?: string;
    maxClipCount?: number;
    maxSourceDurationSec?: number;
    maxSourceFiles?: number;
    silenceNoiseDb?: number;
    silenceMinDurationSec?: number;
    stageTimeoutsMs?: Partial<Record<TrainingJobInternal["stageCode"], number>>;
  } {
    if (!raw || typeof raw !== "object") throw new Error("训练请求格式无效。");
    const name = validateVoiceName(raw.name);
    validateRequestedSteps(raw.steps);
    if (!Array.isArray(raw.sources) || raw.sources.length < 1 || raw.sources.length > 500) {
      throw new Error("请选择长音频或样本文件夹，数量需要在 1–500 项之间。");
    }
    const sources = raw.sources.map((source) => {
      if (!source || typeof source.path !== "string") throw new Error("训练音频路径无效。");
      const path = normalizeAbsolutePath(source.path, "训练音频路径");
      if (source.allowedRoot !== undefined) {
        if (typeof source.allowedRoot !== "string") throw new Error("训练音频允许目录无效。");
        return {
          path,
          allowedRoot: normalizeAbsolutePath(source.allowedRoot, "训练音频允许目录"),
        };
      }
      return { path };
    });
    if (raw.outputDirectory !== undefined && typeof raw.outputDirectory !== "string") {
      throw new Error("训练音色保存目录必须是文字。");
    }
    const outputDirectory =
      typeof raw.outputDirectory === "string" && raw.outputDirectory.trim()
        ? normalizeAbsolutePath(raw.outputDirectory, "训练音色保存目录")
        : undefined;
    if (raw.batchSize !== undefined && (!Number.isInteger(raw.batchSize) || raw.batchSize < 1 || raw.batchSize > 64)) {
      throw new Error("训练批大小必须是 1–64 的整数。");
    }
    if (raw.sampleRate !== undefined && raw.sampleRate !== "40k") {
      throw new Error("当前正式训练流程只支持经过验证的 40k 模型配置。");
    }
    if (raw.modelVersion !== undefined && raw.modelVersion !== "v2") {
      throw new Error("当前正式训练流程只支持 v2 模型版本。");
    }
    if (raw.gpuDevice !== undefined && !/^\d{1,2}$/.test(raw.gpuDevice)) {
      throw new Error("GPU 设备编号无效。");
    }
    for (const [label, value, min, max] of [
      ["训练片段上限", raw.maxClipCount, 1, 1_000],
      ["训练音频文件上限", raw.maxSourceFiles, 1, 1_000],
    ] as const) {
      if (value !== undefined && (!Number.isInteger(value) || value < min || value > max)) {
        throw new Error(`${label}必须是 ${min}–${max} 的整数。`);
      }
    }
    if (
      raw.maxSourceDurationSec !== undefined &&
      (!Number.isFinite(raw.maxSourceDurationSec) ||
        raw.maxSourceDurationSec < 10 ||
        raw.maxSourceDurationSec > 24 * 60 * 60)
    ) {
      throw new Error("训练音频总时长上限设置无效。");
    }
    if (
      raw.silenceNoiseDb !== undefined &&
      (!Number.isFinite(raw.silenceNoiseDb) || raw.silenceNoiseDb < -90 || raw.silenceNoiseDb > -10)
    ) {
      throw new Error("静音检测阈值设置无效。");
    }
    if (
      raw.silenceMinDurationSec !== undefined &&
      (!Number.isFinite(raw.silenceMinDurationSec) ||
        raw.silenceMinDurationSec < 0.1 ||
        raw.silenceMinDurationSec > 5)
    ) {
      throw new Error("静音最短时长设置无效。");
    }
    const stageTimeoutsMs: Partial<Record<TrainingJobInternal["stageCode"], number>> = {};
    if (raw.stageTimeoutsMs !== undefined) {
      if (!raw.stageTimeoutsMs || typeof raw.stageTimeoutsMs !== "object" || Array.isArray(raw.stageTimeoutsMs)) {
        throw new Error("训练阶段超时设置无效。");
      }
      for (const [key, value] of Object.entries(raw.stageTimeoutsMs)) {
        if (!ALLOWED_STAGE_CODES.has(key) || typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 24 * 60 * 60_000) {
          throw new Error(`训练阶段超时设置无效：${key}`);
        }
        stageTimeoutsMs[key as TrainingJobInternal["stageCode"]] = value;
      }
    }
    return {
      ...(raw.voiceId === undefined ? {} : { voiceId: raw.voiceId }),
      name,
      sources,
      steps: raw.steps,
      ...(outputDirectory === undefined ? {} : { outputDirectory }),
      ...(raw.batchSize === undefined ? {} : { batchSize: raw.batchSize }),
      sampleRate: "40k",
      modelVersion: "v2",
      ...(raw.gpuDevice === undefined ? {} : { gpuDevice: raw.gpuDevice }),
      ...(raw.maxClipCount === undefined ? {} : { maxClipCount: raw.maxClipCount }),
      ...(raw.maxSourceDurationSec === undefined
        ? {}
        : { maxSourceDurationSec: raw.maxSourceDurationSec }),
      ...(raw.maxSourceFiles === undefined ? {} : { maxSourceFiles: raw.maxSourceFiles }),
      ...(raw.silenceNoiseDb === undefined ? {} : { silenceNoiseDb: raw.silenceNoiseDb }),
      ...(raw.silenceMinDurationSec === undefined
        ? {}
        : { silenceMinDurationSec: raw.silenceMinDurationSec }),
      ...(raw.stageTimeoutsMs === undefined ? {} : { stageTimeoutsMs }),
    };
  }

  #scheduleDrain(): void {
    if (this.#closed || this.#drainPromise) return;
    this.#drainPromise = Promise.resolve()
      .then(() => this.#drain())
      .finally(() => {
        this.#drainPromise = undefined;
        if (!this.#closed && this.#nextQueued()) this.#scheduleDrain();
      });
  }

  #nextQueued(): TrainingJobInternal | undefined {
    return [...this.#jobs.values()]
      .filter((job) => job.status === "queued")
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id))[0];
  }

  async #drain(): Promise<void> {
    while (!this.#closed) {
      const job = this.#nextQueued();
      if (!job) return;
      if (job.cancelRequested) {
        this.#completeCancelled(job);
        await this.#persist();
        const voice = this.#voiceRecord(job, "failed", "训练已取消。");
        await this.#writeVoice(voice).catch(() => undefined);
        this.#emit("cancelled", job, voice);
        continue;
      }
      const active: ActiveTraining = { controller: new AbortController() };
      this.#active.set(job.id, active);
      try {
        await this.#processJob(job, active.controller.signal);
      } finally {
        this.#active.delete(job.id);
      }
    }
  }

  async #waitForDrainCompletion(): Promise<void> {
    while (true) {
      if (this.#drainPromise) {
        await this.#drainPromise;
      }
      const queued = [...this.#jobs.values()].some((job) => job.status === "queued");
      if (!queued) return;
      if (this.#closed) return;
      this.#scheduleDrain();
    }
  }

  async #processJob(
    job: TrainingJobInternal,
    signal: AbortSignal,
  ): Promise<void> {
    const startedAtMs = this.#now().getTime();
    const startedIso = this.#timestamp();
    const runId = job.workspaceRunId ?? randomBytes(12).toString("hex");
    job.workspaceRunId = runId;
    job.status = "training";
    job.startedAt = startedIso;
    job.updatedAt = startedIso;
    job.stageCode = "resolving";
    job.progress = 1;
    job.message = "检查训练环境与输入";
    job.elapsedMs = 0;
    job.estimate = null;
    job.remainingMs = null;
    await this.#persist();
    this.#emit("updated", job);

    let environment: TrainingEnvironment | undefined;
    let workspace: RvcWorkspacePaths | undefined;
    let outputRoot: string | undefined;
    let stagingDir: string | undefined;
    let finalDir: string | undefined;
    let published = false;
    let voiceSaved = false;
    let lease: TrainingGpuLease | undefined;
    let result: Omit<TrainingResult, "voice" | "benchmark"> | undefined;
    let finalVoice: VoiceRecord | undefined;
    let benchmark: DurationBenchmark | undefined;

    const updateElapsed = () => {
      job.elapsedMs = Math.max(job.elapsedMs, Math.max(0, this.#now().getTime() - startedAtMs));
    };

    try {
      environment = normalizeEnvironment(this.#environment);
      await validateTrainingEnvironment(environment);
      updateElapsed();

      outputRoot = normalizeAbsolutePath(job.outputDirectory, "训练音色保存目录");
      finalDir = join(outputRoot, job.voiceId);
      assertNestedPath(finalDir, outputRoot);
      stagingDir = join(outputRoot, `.training-${job.voiceId}-${runId}`);
      assertNestedPath(stagingDir, outputRoot);
      workspace = createRvcWorkspacePaths(
        environment,
        job.voiceId,
        runId,
        stagingDir,
      );
      await ensureDirectory(outputRoot);
      await assertAbsent(finalDir, "该音色的成品目录已经存在，请使用新的音色重新训练。");
      await assertAbsent(workspace.experimentDir, "RVC 实验目录碰撞，请重新发起训练。");
      await assertAbsent(workspace.modelWeightPath, "RVC 模型输出路径碰撞，请重新发起训练。");
      await ensureDirectory(stagingDir);

      this.#setStage(job, "analyzing", 3, "分析人声与静音", updateElapsed);
      const prepared = await prepareTrainingAudio({
        environment,
        sources: job.sources,
        datasetDir: workspace.datasetDir,
        maxClipCount: job.maxClipCount,
        maxSourceDurationSec: job.maxSourceDurationSec,
        maxSourceFiles: job.maxSourceFiles,
        silenceNoiseDb: job.silenceNoiseDb,
        silenceMinDurationSec: job.silenceMinDurationSec,
        signal,
        runner: this.#runner,
        onProgress: (event) => {
          const fraction = event.total > 0 ? event.completed / event.total : 0;
          const percent =
            event.phase === "slice"
              ? 8 + fraction * 7
              : event.phase === "resolve"
                ? 3 + fraction * 1
                : 4 + fraction * 4;
          const code = event.phase === "slice" ? "slicing" : "analyzing";
          this.#setProgress(job, code, percent, event.message, updateElapsed);
        },
      });
      updateElapsed();

      const activeSpeechRatio =
        prepared.plan.sourceDurationSec > 0
          ? prepared.plan.speechDurationSec / prepared.plan.sourceDurationSec
          : 0;
      const health = evaluateSampleHealth(prepared.plan, {
        activeSpeechRatio,
        clippingRatio: prepared.clippingRatio,
      });
      const unverifiedChecks = ["伴奏残留", "多人声"];
      job.clipCount = prepared.plan.slices.length;
      job.sourceDurationSec = prepared.plan.sourceDurationSec;
      job.excludedSourceCount = prepared.excludedSources.length;
      job.sampleHealth = {
        ready: health.ready,
        issues: health.issues,
        unverifiedChecks,
      };
      if (!health.ready) {
        const reasons = health.issues
          .filter((issue) => issue.severity === "blocking")
          .map((issue) => issue.message)
          .slice(0, 3)
          .join(" ");
        throw new TrainingFailure(
          "INSUFFICIENT_SAMPLES",
          reasons || "训练样本体检未通过，请补充干净人声后重试。",
          { stage: "slicing", retryable: true },
        );
      }
      const estimate = estimateTrainingDuration(this.#benchmark, {
        steps: job.requestedSteps,
        clipCount: job.clipCount,
      });
      job.estimate = summarizeTrainingEstimate(estimate);
      job.progress = Math.max(job.progress, 15);
      updateElapsed();
      job.remainingMs = Math.max(0, estimate.expectedMs - job.elapsedMs);
      job.updatedAt = this.#timestamp();
      const analysisVoice = this.#voiceRecord(job, "training");
      await this.#writeVoice(analysisVoice);
      await this.#persist();
      this.#emit("updated", job, analysisVoice);
      if (signal.aborted) throw new TrainingFailure("CANCELLED", "训练已取消。", { stage: "slicing" });

      this.#setStage(job, "preprocess", 15, "等待 GPU 与训练进程", updateElapsed);
      lease = await this.#gpuMutex.acquire(signal);
      if (signal.aborted) throw new TrainingFailure("CANCELLED", "训练已取消。", { stage: "preprocess" });

      const preliminaryCommands = buildRvcCommandSet(environment, workspace, {
        batchSize: job.batchSize,
        totalEpochs: 1,
        saveEveryEpochs: 1,
        stageTimeoutsMs: job.stageTimeoutsMs,
        signal,
        gpuDevice: job.gpuDevice,
        modelVersion: job.modelVersion,
      });
      await this.#runStageCommand(
        job,
        "preprocess",
        15,
        10,
        preliminaryCommands.preprocess,
        updateElapsed,
        (line) => {
          const progress = stageProgressFromLine(line);
          if (!progress) return;
          const percent = Math.min(100, (progress.completed / progress.total) * 100);
          this.#setProgress(
            job,
            "preprocess",
            15 + (percent / 100) * 10,
            `RVC 数据切分 ${progress.completed}/${progress.total}`,
            updateElapsed,
          );
        },
      );
      const preprocessedCount = await validatePreprocessedOutputs(workspace);
      this.#setProgress(job, "preprocess", 25, `数据切分完成，得到 ${preprocessedCount} 个训练小片段`, updateElapsed);

      await this.#runStageCommand(
        job,
        "extractF0",
        25,
        10,
        preliminaryCommands.extractF0,
        updateElapsed,
        (line) => {
          const progress = stageProgressFromLine(line);
          if (!progress) return;
          const percent = Math.min(100, (progress.completed / progress.total) * 100);
          this.#setProgress(
            job,
            "extractF0",
            25 + (percent / 100) * 10,
            `提取音高 ${progress.completed}/${progress.total}`,
            updateElapsed,
          );
        },
      );
      await validateF0Outputs(workspace, preprocessedCount);

      await this.#runStageCommand(
        job,
        "extractHubert",
        35,
        15,
        preliminaryCommands.extractHubert,
        updateElapsed,
        (line) => {
          const progress = stageProgressFromLine(line);
          if (!progress) return;
          const percent = Math.min(100, (progress.completed / progress.total) * 100);
          this.#setProgress(
            job,
            "extractHubert",
            35 + (percent / 100) * 15,
            `提取声音特征 ${progress.completed}/${progress.total}`,
            updateElapsed,
          );
        },
      );
      await validateHubertOutputs(workspace, preprocessedCount);

      this.#setProgress(job, "train", 50, "准备 RVC 训练清单", updateElapsed);
      const rvcConfig = await prepareRvcTrainingConfiguration(workspace, {
        batchSize: job.batchSize,
        requestedSteps: job.requestedSteps,
        version: job.modelVersion,
        sampleRate: job.sampleRate,
      });
      const schedule = stepsToWholeEpochs(job.requestedSteps, rvcConfig.batchesPerEpoch);
      job.totalEpochs = schedule.totalEpochs;
      job.optimizerStepsEstimate = schedule.optimizerStepsEstimate;
      job.updatedAt = this.#timestamp();
      this.#emit("updated", job);

      const commands = buildRvcCommandSet(environment, workspace, {
        batchSize: job.batchSize,
        totalEpochs: schedule.totalEpochs,
        saveEveryEpochs: schedule.saveEveryEpochs,
        stageTimeoutsMs: job.stageTimeoutsMs,
        signal,
        gpuDevice: job.gpuDevice,
        modelVersion: job.modelVersion,
      });
      const onTrainingLine = (line: string) => {
        const progress = trainingStepFromLine(line);
        if (!progress) return;
        const epochFraction = Math.min(
          1,
          Math.max(0, progress.epoch - 1 + progress.epochPercent / 100),
        );
        const percent = Math.min(100, (epochFraction / schedule.totalEpochs) * 100);
        const currentEpoch = Math.min(schedule.totalEpochs, Math.max(1, progress.epoch));
        this.#setProgress(
          job,
          "train",
          50 + (percent / 100) * 45,
          `训练专属音色模型：第 ${currentEpoch}/${schedule.totalEpochs} 轮`,
          updateElapsed,
        );
      };
      const trainingLogTail = await startTrainingLogTail(
        join(workspace.experimentDir, "train.log"),
        onTrainingLine,
        { signal, intervalMs: 300 },
      );
      try {
        await this.#runStageCommand(
          job,
          "train",
          50,
          45,
          commands.train,
          updateElapsed,
          (line) => onTrainingLine(line),
        );
      } finally {
        await trainingLogTail.stop();
      }
      await requireNonEmptyFile(workspace.modelWeightPath, "RVC 训练结束后没有生成模型文件。");
      this.#setProgress(
        job,
        "train",
        95,
        `模型训练完成（目标 ${job.requestedSteps} 步，折合 ${schedule.optimizerStepsEstimate} 个优化步）`,
        updateElapsed,
      );

      await this.#runStageCommand(
        job,
        "buildIndex",
        95,
        3,
        commands.buildIndex,
        updateElapsed,
      );
      const createdIndex = await locateCreatedIndex(workspace);
      await requireNonEmptyFile(createdIndex, "RVC 索引流程没有生成有效索引。");
      this.#setProgress(job, "buildIndex", 98, "声音索引完成", updateElapsed);

      this.#setStage(job, "preview", 98, "生成标准试听并校验成品", updateElapsed);
      await this.#runStageCommand(
        job,
        "preview",
        98,
        1,
        commands.preview,
        updateElapsed,
      );
      const previewInfo = await validatePreviewWav(workspace.previewStagingPath);

      this.#setStage(job, "packaging", 99, "保存并校验托管音色", updateElapsed);
      await copyAndVerify(workspace.modelWeightPath, workspace.modelStagingPath);
      await copyAndVerify(createdIndex, workspace.indexStagingPath);
      const [modelSha256, indexSha256, previewSha256] = await Promise.all([
        sha256File(workspace.modelStagingPath),
        sha256File(workspace.indexStagingPath),
        sha256File(workspace.previewStagingPath),
      ]);
      const createdAt = this.#timestamp();
      const manifest: TrainingResult["manifest"] = {
        format: "whale-song-rvc-v1",
        voiceId: job.voiceId,
        createdBy: "whale-song-training",
        modelSha256,
        indexSha256,
        steps: job.requestedSteps,
        clipCount: job.clipCount,
        createdAt,
        requestedSteps: job.requestedSteps,
        totalEpochs: schedule.totalEpochs,
        optimizerStepsEstimate: schedule.optimizerStepsEstimate,
      };
      assertManagedVoiceModel(manifest, {
        voiceId: job.voiceId,
        modelSha256,
        indexSha256,
      });
      await writeJsonAtomic(workspace.manifestStagingPath, manifest);
      const [modelBytes, indexBytes, previewBytes] = await Promise.all([
        fileBytes(workspace.modelStagingPath),
        fileBytes(workspace.indexStagingPath),
        fileBytes(workspace.previewStagingPath),
      ]);
      const actualMsAtPackage = Math.max(1, this.#now().getTime() - startedAtMs);
      await writeJsonAtomic(workspace.reportStagingPath, {
        format: "whale-song-training-report-v1",
        voiceId: job.voiceId,
        createdAt,
        requestedSteps: job.requestedSteps,
        totalEpochs: schedule.totalEpochs,
        optimizerStepsEstimate: schedule.optimizerStepsEstimate,
        sourceFiles: prepared.audioFiles,
        clipCount: job.clipCount,
        sourceDurationSec: job.sourceDurationSec,
        excludedSourceCount: prepared.excludedSources.length,
        rejectedClipCount: prepared.plan.rejectedClipCount,
        sampleHealth: job.sampleHealth,
        preprocessingChunks: rvcConfig.usableFiles,
        filteredChunks: rvcConfig.filteredFileCount,
        usedMuteSamples: rvcConfig.usedMuteSamples,
        model: { bytes: modelBytes, sha256: modelSha256 },
        index: { bytes: indexBytes, sha256: indexSha256 },
        preview: {
          bytes: previewBytes,
          sha256: previewSha256,
          durationSec: previewInfo.durationSec,
        },
        elapsedMs: actualMsAtPackage,
        qualityGate: "机械流程与文件完整性通过；音色听感仍需用户试听确认",
      });
      await cleanupRvcWorkspace(workspace);
      await lease.release();
      lease = undefined;

      await renameStagingToFinal(stagingDir, finalDir);
      published = true;
      const finishedAtMs = this.#now().getTime();
      const elapsedMs = Math.max(1, finishedAtMs - startedAtMs);
      const finalPaths = {
        modelPath: join(finalDir, "model.pth"),
        indexPath: join(finalDir, "voice.index"),
        previewPath: join(finalDir, "preview.wav"),
        manifestPath: join(finalDir, "manifest.json"),
      };
      benchmark = calibrateTrainingBenchmark(
        this.#benchmark,
        elapsedMs,
        { steps: job.requestedSteps, clipCount: job.clipCount! },
      );
      const voice: VoiceRecord = {
        ...this.#voiceRecord(job, "ready"),
        updatedAt: createdAt,
        modelPath: finalPaths.modelPath,
        modelSha256,
        indexPath: finalPaths.indexPath,
        indexSha256,
        previewPath: finalPaths.previewPath,
      };
      finalVoice = voice;
      await this.#writeVoice(voice, outputRoot);
      voiceSaved = true;
      result = {
        jobId: job.id,
        voiceId: job.voiceId,
        modelPath: finalPaths.modelPath,
        indexPath: finalPaths.indexPath,
        previewPath: finalPaths.previewPath,
        manifestPath: finalPaths.manifestPath,
        manifest,
        sourceDurationSec: job.sourceDurationSec!,
        clipCount: job.clipCount!,
        rejectedClipCount: prepared.plan.rejectedClipCount,
        excludedSourceCount: prepared.excludedSources.length,
        elapsedMs,
      };
      this.#benchmark = benchmark;
      job.result = result;
      job.status = "completed";
      job.stageCode = "completed";
      job.progress = 100;
      job.message = `训练完成：${job.requestedSteps} 步，${job.clipCount} 个训练片段`;
      job.finishedAt = this.#timestamp();
      job.updatedAt = job.finishedAt;
      job.elapsedMs = elapsedMs;
      job.remainingMs = 0;
      job.sources = [];
      job.error = undefined;
      job.errorCode = undefined;
      job.retryable = undefined;
      await this.#persist().catch(() => undefined);
      this.#emit("completed", job, voice, benchmark);
    } catch (error) {
      updateElapsed();
      const failure = classifyFailure(error, signal, job);
      if (failure.code === "CANCELLED") {
        this.#completeCancelled(job, failure.message);
        const voice = finalVoice ?? this.#voiceRecord(job, "failed", failure.message);
        await this.#writeVoice(
          voice,
          voice.status === "ready" ? outputRoot : undefined,
        ).catch(() => undefined);
        await this.#persist().catch(() => undefined);
        this.#emit("cancelled", job, voice);
      } else {
        await this.#finishFailure(job, failure, finalVoice);
      }
    } finally {
      if (lease) await lease.release().catch(() => undefined);
      if (workspace) await cleanupRvcWorkspace(workspace).catch(() => undefined);
      if (stagingDir) {
        const root = outputRoot ?? dirname(stagingDir);
        assertNestedPath(stagingDir, root);
        await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      }
      if (finalDir && published && !voiceSaved) {
        const root = outputRoot ?? dirname(finalDir);
        assertNestedPath(finalDir, root);
        await rm(finalDir, { recursive: true, force: true }).catch(() => undefined);
      }
      job.workspaceRunId = undefined;
      await this.#persist().catch(() => undefined);
    }
  }

  async #cleanupInterruptedWorkspace(job: TrainingJobInternal): Promise<void> {
    if (!job.workspaceRunId) return;
    const environment = normalizeEnvironment(this.#environment);
    const outputRoot = normalizeAbsolutePath(job.outputDirectory, "训练音色保存目录");
    const stagingDir = join(outputRoot, `.training-${job.voiceId}-${job.workspaceRunId}`);
    assertNestedPath(stagingDir, outputRoot);
    const workspace = createRvcWorkspacePaths(
      environment,
      job.voiceId,
      job.workspaceRunId,
      stagingDir,
    );
    await cleanupRvcWorkspace(workspace);
    await rm(stagingDir, { recursive: true, force: true });
  }

  async #runStageCommand(
    job: TrainingJobInternal,
    stage: TrainingJobInternal["stageCode"],
    basePercent: number,
    spanPercent: number,
    command: Parameters<TrainingCommandRunner["run"]>[0],
    updateElapsed: () => void,
    onLine?: (line: string, stream: "stdout" | "stderr") => void,
  ): Promise<void> {
    const label = STAGE_LABELS[stage] ?? "训练阶段";
    this.#setStage(job, stage, basePercent, label, updateElapsed);
    let result;
    try {
      result = await this.#runner.run({
        ...command,
        onLine: (line, stream) => onLine?.(line, stream),
      });
    } catch (error) {
      throw new TrainingFailure(
        "TOOL_FAILED",
        `${label}无法启动。`,
        { stage, retryable: true, cause: error },
      );
    }
    updateElapsed();
    if (result.cancelled || command.signal?.aborted) {
      throw new TrainingFailure("CANCELLED", "训练已取消。", { stage });
    }
    if (result.timedOut) {
      throw new TrainingFailure("TOOL_TIMEOUT", `${label}超时，请检查显卡状态或减少训练步数。`, {
        stage,
        retryable: true,
      });
    }
    if (result.spawnError || result.exitCode !== 0) {
      const diagnostic = sanitizeDiagnostic(result.stderr || result.stdout, command.secrets);
      throw new TrainingFailure(
        "TOOL_FAILED",
        diagnostic
          ? `${label}失败：${diagnostic}`
          : `${label}失败，工具退出码为 ${result.exitCode}。`,
        { stage, retryable: true },
      );
    }
    this.#setProgress(job, stage, basePercent + spanPercent, `${label}完成`, updateElapsed);
  }

  async #finishFailure(
    job: TrainingJobInternal,
    failure: TrainingFailure,
    priorVoice?: VoiceRecord,
  ): Promise<void> {
    job.status = "failed";
    job.stageCode = failure.stage ?? job.stageCode;
    job.progress = 100;
    job.message = "训练失败";
    job.error = failure.message;
    job.errorCode = failure.code;
    job.retryable = failure.retryable;
    job.finishedAt = this.#timestamp();
    job.updatedAt = job.finishedAt;
    job.remainingMs = 0;
    job.sources = [];
    const voice = priorVoice && priorVoice.status === "ready"
      ? priorVoice
      : this.#voiceRecord(job, "failed", failure.message);
    await this.#writeVoice(
      voice,
      voice.status === "ready" ? job.outputDirectory : undefined,
    ).catch(() => undefined);
    await this.#persist().catch(() => undefined);
    this.#emit("failed", job, voice);
  }

  #completeCancelled(job: TrainingJobInternal, message = "训练已取消。"): void {
    job.status = "cancelled";
    job.stageCode = "cancelled";
    job.progress = 100;
    job.message = "训练已取消";
    job.error = message;
    job.errorCode = "CANCELLED";
    job.retryable = false;
    job.remainingMs = 0;
    job.sources = [];
    job.finishedAt = this.#timestamp();
    job.updatedAt = job.finishedAt;
  }

  #voiceRecord(
    job: TrainingJobInternal,
    status: VoiceRecord["status"],
    error?: string,
  ): VoiceRecord {
    const record: VoiceRecord = {
      id: job.voiceId,
      name: job.voiceName,
      kind: "custom-rvc",
      origin: "trained",
      status,
      stepCount: job.requestedSteps,
      sourceDurationSec: job.sourceDurationSec,
      clipCount: job.clipCount,
      estimatedMinutes: job.estimate?.expectedMinutes ?? null,
      createdAt: job.createdAt,
      updatedAt: this.#timestamp(),
    };
    if (error) record.error = error;
    return record;
  }

  async #writeVoice(
    record: VoiceRecord,
    selectedOutputDirectory?: string,
  ): Promise<void> {
    if (this.#voiceWriter) {
      await this.#voiceWriter(record, selectedOutputDirectory);
    }
  }

  #setStage(
    job: TrainingJobInternal,
    stage: TrainingJobInternal["stageCode"],
    basePercent: number,
    message: string,
    updateElapsed: () => void,
  ): void {
    updateElapsed();
    job.stageCode = stage;
    job.progress = Math.max(job.progress, Math.min(100, Math.round(basePercent)));
    job.message = message;
    job.updatedAt = this.#timestamp();
    this.#refreshRemaining(job);
    this.#emit("updated", job);
  }

  #setProgress(
    job: TrainingJobInternal,
    stage: TrainingJobInternal["stageCode"],
    percent: number,
    message: string,
    updateElapsed: () => void,
  ): void {
    updateElapsed();
    const rounded = Math.min(100, Math.max(0, Math.round(percent)));
    const changed = job.stageCode !== stage || job.progress !== rounded || job.message !== message;
    job.stageCode = stage;
    job.progress = Math.max(job.progress, rounded);
    job.message = message;
    job.updatedAt = this.#timestamp();
    this.#refreshRemaining(job);
    if (changed) this.#emit("updated", job);
  }

  #refreshRemaining(job: TrainingJobInternal): void {
    if (!job.estimate) return;
    const elapsed = Math.max(job.elapsedMs, this.#now().getTime() - new Date(job.startedAt ?? job.createdAt).getTime());
    job.elapsedMs = Math.max(0, elapsed);
    job.remainingMs = Math.max(
      0,
      Math.round(
        Math.max(
          job.estimate.expectedMs - job.elapsedMs,
          job.estimate.expectedMs * (1 - job.progress / 100),
        ),
      ),
    );
  }

  #emit(
    type: TrainingCoordinatorEvent["type"],
    job: TrainingJobInternal,
    voice?: VoiceRecord,
    benchmark?: DurationBenchmark,
  ): void {
    if (!this.#listeners.size) return;
    const event: TrainingCoordinatorEvent = {
      type,
      job: this.#summary(job),
      ...(voice ? { voice: structuredClone(voice) } : {}),
      ...(benchmark ? { benchmark: { ...benchmark } } : {}),
    };
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        // UI subscribers cannot be allowed to break task execution.
      }
    }
  }

  #summary(job: TrainingJobInternal): TrainingJobSummary {
    const now = this.#now().getTime();
    const activeElapsed =
      job.status === "training" && job.startedAt
        ? Math.max(job.elapsedMs, Math.max(0, now - new Date(job.startedAt).getTime()))
        : job.elapsedMs;
    const base = {
      id: job.id,
      type: "training" as const,
      backend: "local" as const,
      status: job.status,
      progress: Math.max(0, Math.min(100, Math.round(job.progress))),
      stage: job.message || STAGE_LABELS[job.stageCode] || job.stageCode,
      stageCode: job.stageCode,
      message: job.message,
      voiceId: job.voiceId,
      voiceName: job.voiceName,
      requestedSteps: job.requestedSteps,
      totalEpochs: job.totalEpochs,
      optimizerStepsEstimate: job.optimizerStepsEstimate,
      batchSize: job.batchSize,
      clipCount: job.clipCount,
      sourceDurationSec: job.sourceDurationSec,
      excludedSourceCount: job.excludedSourceCount,
      sampleHealth: job.sampleHealth ? structuredClone(job.sampleHealth) : null,
      estimate: job.estimate ? { ...job.estimate } : null,
      elapsedMs: Math.round(activeElapsed),
      remainingMs:
        job.status === "training" && job.estimate && job.remainingMs !== null
          ? Math.max(
              0,
              Math.round(
                Math.max(
                  job.estimate.expectedMs - activeElapsed,
                  job.estimate.expectedMs * (1 - job.progress / 100),
                ),
              ),
            )
          : job.remainingMs,
      cancelRequested: job.cancelRequested,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      ...(job.error ? { error: job.error } : {}),
      ...(job.errorCode ? { errorCode: job.errorCode } : {}),
      ...(job.retryable === undefined ? {} : { retryable: job.retryable }),
    };
    return base;
  }

  #timestamp(): string {
    const now = this.#now();
    if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
      throw new Error("训练时钟无效。");
    }
    return now.toISOString();
  }

  #snapshot(): TrainingPersistedState {
    return {
      version: 1,
      benchmark: { ...this.#benchmark },
      jobs: [...this.#jobs.values()]
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
        .map((job) => structuredClone(job)),
    };
  }

  #persist(): Promise<void> {
    const snapshot = this.#snapshot();
    const run = this.#saveTail.then(() => this.#repository.save(snapshot));
    this.#saveTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  #pruneHistory(): void {
    if (this.#jobs.size <= this.#maxHistory) return;
    const removable = [...this.#jobs.values()]
      .filter((job) => ["completed", "failed", "cancelled"].includes(job.status))
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    while (this.#jobs.size > this.#maxHistory && removable.length) {
      this.#jobs.delete(removable.shift()!.id);
    }
  }
}

async function validatePreprocessedOutputs(workspace: RvcWorkspacePaths): Promise<number> {
  const gt = new Set(
    (await listWavNames(workspace.gtWavDir))
      .filter((entry) => !entry.toLowerCase().includes("spec")),
  );
  const wav16 = new Set(await listWavNames(workspace.wav16Dir));
  const matched = [...gt].filter((name) => wav16.has(name));
  if (!matched.length) {
    throw new TrainingFailure(
      "MISSING_OUTPUT",
      "RVC 数据切分没有生成有效的训练音频，请检查训练样本。",
      { stage: "preprocess", retryable: true },
    );
  }
  return matched.length;
}

async function validateF0Outputs(
  workspace: RvcWorkspacePaths,
  expected: number,
): Promise<void> {
  const [wav16, f0, nsf] = await Promise.all([
    listWavNames(workspace.wav16Dir),
    listNpyNames(workspace.f0Dir, ".wav.npy"),
    listNpyNames(workspace.f0NsfDir, ".wav.npy"),
  ]);
  const f0Set = new Set(f0);
  const nsfSet = new Set(nsf);
  const matched = wav16.filter((name) => f0Set.has(name) && nsfSet.has(name));
  if (!matched.length || matched.length < Math.min(expected, 1)) {
    throw new TrainingFailure(
      "MISSING_OUTPUT",
      "音高提取没有生成完整结果，请检查显卡和 RMVPE 模型。",
      { stage: "extractF0", retryable: true },
    );
  }
}

async function validateHubertOutputs(
  workspace: RvcWorkspacePaths,
  expected: number,
): Promise<void> {
  const [wav16, features] = await Promise.all([
    listWavNames(workspace.wav16Dir),
    listNpyNames(workspace.featureDir, ".npy"),
  ]);
  const featureSet = new Set(features);
  const matched = wav16.filter((name) => featureSet.has(name));
  if (!matched.length || matched.length < Math.min(expected, 1)) {
    throw new TrainingFailure(
      "MISSING_OUTPUT",
      "HuBERT 特征没有生成完整结果，请检查本地模型文件。",
      { stage: "extractHubert", retryable: true },
    );
  }
}

async function listWavNames(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".wav"))
      .map((entry) => entry.name.slice(0, -4));
  } catch (error) {
    throw new TrainingFailure("MISSING_OUTPUT", "训练阶段没有生成预期目录。", {
      stage: "extractF0",
      retryable: true,
      cause: error,
    });
  }
}

async function listNpyNames(directory: string, suffix: string): Promise<string[]> {
  try {
    return (await readdir(directory, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(suffix.toLowerCase()))
      .map((entry) => entry.name.slice(0, -suffix.length));
  } catch (error) {
    throw new TrainingFailure("MISSING_OUTPUT", "训练特征目录不存在或不完整。", {
      stage: "extractHubert",
      retryable: true,
      cause: error,
    });
  }
}

async function validatePreviewWav(path: string): Promise<{ durationSec: number }> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size < 44) throw new Error("missing");
    const handle = await open(path, "r");
    try {
      const bytes = new Uint8Array(Math.min(65_536, info.size));
      await handle.read(bytes, 0, bytes.length, 0);
      const wav = parseWavHeader(bytes, info.size);
      if (wav.durationSec < 0.25 || wav.durationSec > 60) throw new Error("duration");
      return { durationSec: wav.durationSec };
    } finally {
      await handle.close();
    }
  } catch (error) {
    throw new TrainingFailure(
      "MISSING_OUTPUT",
      "模型训练完成，但标准试听未能生成或校验，请重新训练。",
      { stage: "preview", retryable: true, cause: error },
    );
  }
}

async function requireNonEmptyFile(path: string, message: string): Promise<void> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size <= 0) throw new Error("empty");
  } catch (error) {
    throw new TrainingFailure("MISSING_OUTPUT", message, {
      stage: "train",
      retryable: true,
      cause: error,
    });
  }
}

async function copyAndVerify(source: string, target: string): Promise<void> {
  await assertAbsent(target, "训练暂存输出路径已经存在。");
  await copyFile(source, target);
  const [sourceInfo, targetInfo, sourceHash, targetHash] = await Promise.all([
    stat(source),
    stat(target),
    sha256File(source),
    sha256File(target),
  ]);
  if (
    !sourceInfo.isFile() ||
    !targetInfo.isFile() ||
    sourceInfo.size <= 0 ||
    sourceInfo.size !== targetInfo.size ||
    sourceHash !== targetHash
  ) {
    await unlink(target).catch(() => undefined);
    throw new TrainingFailure(
      "MISSING_OUTPUT",
      "训练产物复制后的 SHA-256 校验不一致，已拒绝发布。",
      { stage: "packaging", retryable: true },
    );
  }
}

async function renameStagingToFinal(stagingDir: string, finalDir: string): Promise<void> {
  await assertAbsent(finalDir, "目标音色目录已存在，拒绝覆盖。");
  await rename(stagingDir, finalDir);
}

async function fileBytes(path: string): Promise<number> {
  const info = await stat(path);
  if (!info.isFile() || info.size <= 0) throw new Error("训练产物为空。");
  return info.size;
}

async function ensureDirectory(path: string): Promise<void> {
  try {
    await mkdir(path, { recursive: true });
    const info = await stat(path);
    if (!info.isDirectory()) throw new Error("not directory");
  } catch (error) {
    throw new TrainingFailure("INVALID_INPUT", "训练输出目录无法创建或不是文件夹。", {
      stage: "resolving",
      cause: error,
    });
  }
}

async function assertAbsent(path: string, message: string): Promise<void> {
  try {
    await lstat(path);
    throw new TrainingFailure("OUTPUT_EXISTS", message, { stage: "resolving" });
  } catch (error) {
    if (error instanceof TrainingFailure) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new TrainingFailure("INVALID_INPUT", "无法安全检查训练输出路径。", {
        stage: "resolving",
        cause: error,
      });
    }
  }
}

function classifyFailure(
  error: unknown,
  signal: AbortSignal,
  job: TrainingJobInternal,
): TrainingFailure {
  if (signal.aborted || job.cancelRequested) {
    return new TrainingFailure("CANCELLED", "训练已取消。", { stage: job.stageCode });
  }
  if (error instanceof TrainingFailure) return error;
  if (error instanceof TrainingAudioPreparationError) {
    if (error.code === "CANCELLED") {
      return new TrainingFailure("CANCELLED", error.message, { stage: "slicing" });
    }
    if (error.code === "TOOL_TIMEOUT") {
      return new TrainingFailure("TOOL_TIMEOUT", error.message, {
        stage: "analyzing",
        retryable: true,
      });
    }
    if (error.code === "TOOL_FAILED") {
      return new TrainingFailure("TOOL_FAILED", error.message, {
        stage: "slicing",
        retryable: true,
      });
    }
    if (error.code === "NO_USABLE_AUDIO") {
      return new TrainingFailure("INSUFFICIENT_SAMPLES", error.message, {
        stage: "slicing",
        retryable: true,
      });
    }
    return new TrainingFailure("INVALID_INPUT", error.message, {
      stage: "resolving",
      retryable: false,
    });
  }
  const message = error instanceof Error ? error.message : "未知错误";
  if (/RVC 运行环境|FFmpeg|FFprobe|RVC Python|RVC 根目录/.test(message)) {
    return new TrainingFailure("RUNTIME_MISSING", message, {
      stage: "resolving",
      retryable: true,
      cause: error,
    });
  }
  return new TrainingFailure("TRAINING_FAILED", sanitizeDiagnostic(message), {
    stage: job.stageCode,
    retryable: false,
    cause: error,
  });
}

function sanitizeDiagnostic(value: string, secrets: readonly string[] = []): string {
  let output = value;
  for (const secret of secrets) {
    if (!secret) continue;
    output = output.split(secret).join("[本机路径]");
    output = output.split(secret.replaceAll("\\", "/")).join("[本机路径]");
  }
  output = output.replace(/[A-Za-z]:[\\/][^\s"'`]+/g, "[本机路径]");
  output = output.replace(/\\\\[^\s"'`\\]+\\.*?(?=\s|$)/g, "[本机路径]");
  output = output.replace(/(^|[\s("'`])\/(?:[^/\s"'`]+\/)+[^\s"'`]+/g, "$1[本机路径]");
  output = output.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  const lines = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const last = lines.at(-1) ?? output;
  return Array.from(last).slice(0, 320).join("");
}

function validateRequestedSteps(value: number): void {
  if (
    !Number.isInteger(value) ||
    value < TRAINING_STEP_MIN ||
    value > TRAINING_STEP_MAX
  ) {
    throw new Error(`训练步数必须是 ${TRAINING_STEP_MIN}–${TRAINING_STEP_MAX} 的整数。`);
  }
}

function validateVoiceName(value: unknown): string {
  if (typeof value !== "string") throw new Error("音色名称必须是文字。");
  const cleaned = value.trim().replace(/\s+/g, " ");
  if (!cleaned || /[\u0000-\u001f\u007f\\/:*?"<>|]/.test(cleaned)) {
    throw new Error("音色名称不能为空，也不能包含路径符号或控制字符。");
  }
  if (Array.from(cleaned).length > 32) throw new Error("音色名称最多 32 个字符。");
  return cleaned;
}

function normalizeAbsolutePath(value: string, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label}不能为空。`);
  const cleaned = value.trim();
  if (/[\u0000-\u001f\u007f]/.test(cleaned) || !isAbsolute(cleaned)) {
    throw new Error(`${label}必须是主机上的绝对路径。`);
  }
  return resolve(cleaned);
}

function assertNestedPath(candidate: string, root: string): void {
  const rel = relative(resolve(root), resolve(candidate));
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new TrainingFailure("INVALID_INPUT", "训练输出路径无效。", { stage: "resolving" });
  }
}

function elapsedBetween(start: string | null, end: string, prior: number): number {
  if (!start) return prior;
  const startMs = new Date(start).getTime();
  const endMs = new Date(end).getTime();
  return Number.isFinite(startMs) && Number.isFinite(endMs)
    ? Math.max(prior, Math.max(0, endMs - startMs))
    : prior;
}

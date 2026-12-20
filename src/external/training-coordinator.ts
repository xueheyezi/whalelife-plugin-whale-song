/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  TRAINING_SELECTION_MAX,
  TRAINING_SELECTION_MIN,
  type ManagedModelManifest,
} from "../audio/training.ts";
import { parseWavHeader } from "../audio/wav.ts";
import type { VoiceRecord } from "../core/model.ts";
import {
  DEFAULT_TRAINING_BENCHMARK,
} from "../training/repository.ts";
import type {
  TrainingEstimateSummary,
  TrainingInputSource,
  TrainingJobInternal,
  TrainingJobSummary,
  TrainingStageCode,
  TrainingStartRequest,
  TrainingVoiceWriter,
} from "../training/types.ts";
import {
  verifyBinaryArtifact,
  verifyWavArtifact,
} from "./artifacts.ts";
import {
  ExternalEngineError,
  externalErrorDetail,
} from "./errors.ts";
import {
  artifactFromResponseHeaders,
  parseExternalJobId,
  parseExternalTrainingJobStatus,
} from "./protocol.ts";
import type { ExternalEngineConfigRepository } from "./repository.ts";
import type {
  ExternalEngineController,
  ExternalTrainingRoute,
} from "./controller.ts";
import type { AtomicExternalTrainingRepository } from "./training-repository.ts";
import type {
  ExternalTrainingJobInternal,
  ExternalTrainingLimits,
  ExternalTrainingMetrics,
  ExternalTrainingPersistedState,
  ExternalTrainingResumeState,
  ExternalTrainingSource,
  ExternalTrainingSubmitState,
  ExternalTrainingVerifiedArtifacts,
} from "./training-types.ts";
import {
  ExternalHttpTransport,
  type ExternalEngineTransport,
  type MultipartPart,
} from "./transport.ts";
import type {
  ExternalArtifactDescriptor,
  ExternalEngineConfig,
  ExternalTrainingJobStatus,
} from "./types.ts";

const SAFE_JOB_ID = /^tr_[a-f0-9]{18}$/;
const SAFE_VOICE_ID = /^voice-[a-f0-9]{24}$/;
const SHA256 = /^[a-f0-9]{64}$/;

const ACTIVE_STATUSES = new Set<TrainingJobSummary["status"]>([
  "queued",
  "training",
]);

const STAGE_MESSAGES: Record<TrainingStageCode, string> = {
  queued: "外部引擎排队",
  resolving: "检查训练样本",
  analyzing: "分析训练样本",
  slicing: "切分人声片段",
  preprocess: "预处理训练数据",
  extractF0: "提取音高特征",
  extractHubert: "提取语音特征",
  train: "训练专属音色",
  buildIndex: "生成检索索引",
  preview: "生成音色试听",
  packaging: "下载并校验训练产物",
  completed: "训练完成",
  failed: "训练失败",
  cancelled: "训练已取消",
};

const REMOTE_STAGES: Record<string, TrainingStageCode> = {
  queued: "queued",
  analyzing: "analyzing",
  slicing: "slicing",
  preprocess: "preprocess",
  extractF0: "extractF0",
  extractHubert: "extractHubert",
  train: "train",
  buildIndex: "buildIndex",
  preview: "preview",
  packaging: "packaging",
  completed: "packaging",
};

function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new ExternalEngineError("request_cancelled"));
  return new Promise<void>((resolveDelay, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolveDelay();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(new ExternalEngineError("request_cancelled"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function samePath(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === "win32"
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

function within(root: string, candidate: string): boolean {
  let base = resolve(root);
  let target = resolve(candidate);
  if (process.platform === "win32") {
    base = base.toLowerCase();
    target = target.toLowerCase();
  }
  const rel = relative(base, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function assertChild(root: string, target: string): void {
  if (!within(root, target)) {
    throw new ExternalEngineError("training_publish_failed");
  }
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function validateName(value: unknown): string {
  if (typeof value !== "string") throw new Error("音色名称必须是文字。");
  const cleaned = value.trim().replace(/\s+/g, " ");
  if (!cleaned || /[\u0000-\u001f\u007f\\/:*?"<>|]/.test(cleaned)) {
    throw new Error("音色名称不能为空，也不能包含路径符号或控制字符。");
  }
  if (Array.from(cleaned).length > 32) throw new Error("音色名称最多 32 个字符。");
  return cleaned;
}

function validateAbsolute(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label}不能为空。`);
  }
  if (/[\u0000-\u001f\u007f]/.test(value) || !isAbsolute(value)) {
    throw new Error(`${label}必须是主机上的绝对路径。`);
  }
  return resolve(value);
}

function validateSteps(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < TRAINING_SELECTION_MIN ||
    value > TRAINING_SELECTION_MAX
  ) {
    throw new Error(
      `训练步数必须是 ${TRAINING_SELECTION_MIN}–${TRAINING_SELECTION_MAX} 的整数。`,
    );
  }
  return value;
}

function mimeForName(name: string): string {
  return (
    {
      wav: "audio/wav",
      mp3: "audio/mpeg",
      flac: "audio/flac",
      ogg: "audio/ogg",
      m4a: "audio/mp4",
      aac: "audio/aac",
      opus: "audio/opus",
    } as Record<string, string>
  )[name.split(".").at(-1)?.toLowerCase() ?? ""] ?? "application/octet-stream";
}

function cleanFilename(value: string, fallback: string): string {
  const cleaned = basename(value)
    .replace(/[\u0000-\u001f\u007f"\\/]/g, "_")
    .trim()
    .slice(0, 120);
  return cleaned || fallback;
}

async function sha256File(path: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    signal?.throwIfAborted();
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

function durationMatches(actual: number, declared: number): boolean {
  const tolerance = Math.max(0.1, Math.min(0.5, Math.max(actual, declared) * 0.005));
  return Math.abs(actual - declared) <= tolerance;
}

function terminalRemoteCode(code: string): boolean {
  return code === "job_failed" || code === "job_cancelled";
}

export interface ExternalTrainingCoordinatorOptions {
  repository: AtomicExternalTrainingRepository;
  configs: ExternalEngineConfigRepository;
  transport?: ExternalEngineTransport;
  external: Pick<ExternalEngineController, "trainingRoute">;
  voiceWriter: TrainingVoiceWriter;
  now?: () => Date;
  pollIntervalMs?: number;
  retryAttempts?: number;
  pollTimeoutMs?: number;
  maxHistory?: number;
  lifetime?: AbortSignal;
}

/**
 * Runs one external training job at a time. A received remote ID is durable
 * before any upload source is released; recovery therefore never performs a
 * second POST for a task the remote engine may already own.
 */
export class ExternalTrainingCoordinator {
  readonly #repository: AtomicExternalTrainingRepository;
  readonly #configs: ExternalEngineConfigRepository;
  readonly #transport: ExternalEngineTransport;
  readonly #external: Pick<ExternalEngineController, "trainingRoute">;
  readonly #voiceWriter: TrainingVoiceWriter;
  readonly #now: () => Date;
  readonly #pollIntervalMs: number;
  readonly #retryAttempts: number;
  readonly #pollTimeoutMs: number;
  readonly #maxHistory: number;
  readonly #lifetime: AbortSignal | undefined;
  readonly #jobs = new Map<string, ExternalTrainingJobInternal>();
  readonly #activeControllers = new Map<string, AbortController>();
  readonly #cancelWork = new Map<string, Promise<boolean>>();
  readonly #jobLocks = new Map<string, Promise<void>>();
  #saveTail: Promise<unknown> = Promise.resolve();
  #drainPromise: Promise<void> | undefined;
  #initializePromise: Promise<void> | undefined;
  #loaded = false;
  #closed = false;
  #shutdownRequested = false;

  constructor(options: ExternalTrainingCoordinatorOptions) {
    this.#repository = options.repository;
    this.#configs = options.configs;
    this.#transport = options.transport ?? new ExternalHttpTransport();
    this.#external = options.external;
    this.#voiceWriter = options.voiceWriter;
    this.#now = options.now ?? (() => new Date());
    this.#pollIntervalMs = Math.max(10, Math.floor(options.pollIntervalMs ?? 1_000));
    this.#retryAttempts = Math.max(1, Math.floor(options.retryAttempts ?? 5));
    this.#pollTimeoutMs = Math.max(1_000, options.pollTimeoutMs ?? 2 * 60 * 60_000);
    this.#maxHistory = Math.max(1, Math.min(1_000, Math.floor(options.maxHistory ?? 100)));
    this.#lifetime = options.lifetime;
    if (this.#lifetime?.aborted) this.#shutdownRequested = true;
    this.#lifetime?.addEventListener(
      "abort",
      () => {
        this.#shutdownRequested = true;
        for (const controller of this.#activeControllers.values()) controller.abort();
      },
      { once: true },
    );
  }

  async initialize(): Promise<void> {
    if (!this.#initializePromise) {
      this.#initializePromise = this.#initializeInternal();
    }
    return this.#initializePromise;
  }

  async enqueueStart(
    raw: TrainingStartRequest,
    route?: ExternalTrainingRoute,
  ): Promise<TrainingJobSummary> {
    await this.initialize();
    if (this.#closed || this.#shutdownRequested) {
      throw new Error("外部训练协调器已关闭。");
    }
    if (raw.externalUploadConfirmed !== true) {
      throw new Error("向外部引擎上传训练样本前需要明确确认。");
    }
    const selected = route ?? (await this.#external.trainingRoute());
    if (selected.backend !== "external") {
      throw new Error("当前训练任务应使用本机执行。");
    }
    if (!selected.ready || !selected.configId || !selected.health) {
      throw new Error(externalErrorDetail(selected.reasonCode ?? "training_unsupported"));
    }
    const remoteLimits = selected.health.limits.training;
    if (!remoteLimits) throw new Error(externalErrorDetail("training_unsupported"));

    const name = validateName(raw.name);
    const steps = validateSteps(raw.steps);
    if (remoteLimits.maxSteps !== undefined && steps > remoteLimits.maxSteps) {
      throw new Error(
        `外部引擎最多允许 ${remoteLimits.maxSteps} 个训练步；请降低步数后重试。`,
      );
    }
    if (
      raw.sampleRate !== undefined &&
      raw.sampleRate !== "40k"
    ) {
      throw new Error("当前只支持 40k 训练模型。");
    }
    if (
      raw.modelVersion !== undefined &&
      raw.modelVersion !== "v2"
    ) {
      throw new Error("当前只支持 v2 训练模型。");
    }
    const outputDirectory = validateAbsolute(raw.outputDirectory, "训练音色保存目录");
    if (
      !Array.isArray(raw.sources) ||
      raw.sources.length < 1 ||
      raw.sources.length > remoteLimits.maxSourceFiles
    ) {
      throw new Error(`外部引擎一次最多接收 ${remoteLimits.maxSourceFiles} 个训练音频。`);
    }
    const batchSize = raw.batchSize ?? 4;
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 256) {
      throw new Error("训练批大小必须是 1–256 的整数。");
    }
    const maxClipCount = raw.maxClipCount ?? 512;
    if (!Number.isInteger(maxClipCount) || maxClipCount < 1 || maxClipCount > 10_000) {
      throw new Error("最大片段数必须是 1–10000 的整数。");
    }
    const requestedMaxSourceDurationSec =
      raw.maxSourceDurationSec ??
      remoteLimits.maxSourceDurationSec ??
      7_200;
    if (
      !Number.isInteger(requestedMaxSourceDurationSec) ||
      requestedMaxSourceDurationSec < 1
    ) {
      throw new Error("单份样本最长时长无效。");
    }
    const maxSourceDurationSec =
      remoteLimits.maxSourceDurationSec === undefined
        ? requestedMaxSourceDurationSec
        : Math.min(
            requestedMaxSourceDurationSec,
            remoteLimits.maxSourceDurationSec,
          );
    const maxSourceFiles = Math.min(
      raw.maxSourceFiles ?? remoteLimits.maxSourceFiles,
      remoteLimits.maxSourceFiles,
    );
    const silenceNoiseDb = raw.silenceNoiseDb ?? -40;
    const silenceMinDurationSec = raw.silenceMinDurationSec ?? 0.35;
    if (
      typeof silenceNoiseDb !== "number" ||
      !Number.isFinite(silenceNoiseDb) ||
      typeof silenceMinDurationSec !== "number" ||
      !Number.isFinite(silenceMinDurationSec) ||
      silenceMinDurationSec < 0
    ) {
      throw new Error("静音检测参数无效。");
    }

    const sources = await Promise.all(
      raw.sources.map((source) => this.#prepareSource(source)),
    );
    const sourceBytes = sources.reduce((sum, source) => sum + source.sizeBytes, 0);
    if (!Number.isSafeInteger(sourceBytes) || sourceBytes > remoteLimits.maxUploadBytes) {
      throw new Error("训练样本总大小超过外部引擎允许的上传上限。");
    }

    const jobId = `tr_${randomBytes(9).toString("hex")}`;
    const voiceId = `voice-${randomBytes(12).toString("hex")}`;
    const timestamp = this.#timestamp();
    const job: ExternalTrainingJobInternal = {
      version: 1,
      id: jobId,
      voiceId,
      voiceName: name,
      sources,
      uploadIds: sources
        .map((source) => source.uploadId)
        .filter((id): id is string => typeof id === "string"),
      steps,
      outputDirectory,
      batchSize,
      sampleRate: "40k",
      modelVersion: "v2",
      maxClipCount,
      maxSourceDurationSec,
      maxSourceFiles,
      silenceNoiseDb,
      silenceMinDurationSec,
      configId: selected.configId,
      limits: structuredClone(remoteLimits),
      status: "queued",
      progress: 0,
      stageCode: "queued",
      message: "等待上传训练样本",
      requestedSteps: steps,
      totalEpochs: null,
      optimizerStepsEstimate: null,
      clipCount: null,
      sourceDurationSec: null,
      excludedSourceCount: 0,
      elapsedMs: 0,
      remainingMs: null,
      cancelRequested: false,
      cancelPending: false,
      submitState: "pending",
      uploadConfirmedAt: timestamp,
      sourceCount: sources.length,
      sourceBytes,
      createdAt: timestamp,
      updatedAt: timestamp,
      startedAt: null,
      finishedAt: null,
    };
    this.#jobs.set(job.id, job);
    this.#pruneHistory();
    await this.#persist();

    const voice = this.#voiceRecord(job, "training");
    try {
      await this.#voiceWriter(voice, job.outputDirectory);
    } catch (error) {
      await this.#finishFailure(
        job,
        new ExternalEngineError("training_publish_failed"),
        false,
      );
      await this.#persist().catch(() => undefined);
      return this.#summary(job);
    }
    this.#scheduleDrain();
    return this.#summary(job);
  }

  async cancel(jobId: string): Promise<TrainingJobSummary | null> {
    await this.initialize();
    if (!SAFE_JOB_ID.test(jobId)) return null;
    const job = this.#jobs.get(jobId);
    if (!job) return null;
    return this.#withJobLock(job.id, async () => {
      if (this.#isTerminal(job)) {
        return this.#summary(job);
      }
      if (!this.#jobBusy(job)) {
        return this.#summary(job);
      }
      if (this.#isUnknownSubmission(job)) {
        await this.#completeCancelledUnlocked(job, true);
        return this.#summary(job);
      }
      if (job.externalJobId) {
        job.cancelRequested = true;
        job.cancelPending = true;
        job.updatedAt = this.#timestamp();
        job.message = "正在确认外部引擎取消结果";
        await this.#persist();
        const confirmed = await this.#confirmCancelUnlocked(job);
        if (confirmed) {
          this.#activeControllers.get(job.id)?.abort();
          return this.#summary(job);
        }
        if (this.#isTerminal(job)) {
          return this.#summary(job);
        }
        job.message = "取消尚未确认，可再次点击取消";
        job.updatedAt = this.#timestamp();
        await this.#persist();
        return this.#summary(job);
      }
      if (job.submitState === "submitting") {
        job.cancelRequested = true;
        job.cancelPending = true;
        job.updatedAt = this.#timestamp();
        job.message = "上传可能已经发出，正在等待远端任务编号";
        await this.#persist();
        return this.#summary(job);
      }
      job.cancelRequested = true;
      this.#activeControllers.get(job.id)?.abort();
      await this.#completeCancelledUnlocked(job, false);
      return this.#summary(job);
    });
  }

  async resume(jobId: string): Promise<TrainingJobSummary | null> {
    await this.initialize();
    if (!SAFE_JOB_ID.test(jobId)) return null;
    const job = this.#jobs.get(jobId);
    if (!job) return null;
    if (ACTIVE_STATUSES.has(job.status)) return this.#summary(job);
    if (job.cancelRequested) {
      throw new Error("任务正在等待取消确认；请先重试取消，不能改回继续执行。");
    }
    if (this.#isUnknownSubmission(job)) {
      throw new Error("无法确认的外部提交不能重发；只能明确取消并放弃追踪。");
    }
    const recoverableRemote =
      job.externalJobId !== undefined && job.resumeState !== undefined;
    const safelyUnsent =
      job.submitState === "not_submitted" && job.sources.length > 0;
    if (!recoverableRemote && !safelyUnsent) {
      throw new Error("这个外部训练任务不能恢复。");
    }
    job.status = "queued";
    job.stageCode = job.externalJobId ? job.resumeState === "publish" ? "packaging" : "queued" : "queued";
    job.message = job.externalJobId ? "等待恢复外部训练任务" : "等待重新检查训练样本";
    job.error = undefined;
    job.errorCode = undefined;
    job.retryable = undefined;
    job.finishedAt = null;
    job.cancelRequested = false;
    job.cancelPending = false;
    if (safelyUnsent) job.submitState = "pending";
    job.updatedAt = this.#timestamp();
    await this.#persist();
    this.#scheduleDrain();
    return this.#summary(job);
  }

  list(): TrainingJobSummary[] {
    return [...this.#jobs.values()]
      .sort(
        (left, right) =>
          right.createdAt.localeCompare(left.createdAt) ||
          right.id.localeCompare(left.id),
      )
      .map((job) => this.#summary(job));
  }

  get(jobId: string): TrainingJobSummary | null {
    const job = this.#jobs.get(jobId);
    return job ? this.#summary(job) : null;
  }

  estimateTraining(steps: number): TrainingEstimateSummary {
    validateSteps(steps);
    const benchmark = DEFAULT_TRAINING_BENCHMARK;
    const expectedMs =
      benchmark.fixedOverheadMs +
      steps * benchmark.msPerStep +
      benchmark.msPerClip;
    return {
      expectedMs,
      lowerMs: Math.round(expectedMs * 0.75),
      upperMs: Math.round(expectedMs * 1.35),
      expectedMinutes: Math.max(1, Math.round(expectedMs / 60_000)),
      lowerMinutes: Math.max(1, Math.round((expectedMs * 0.75) / 60_000)),
      upperMinutes: Math.max(1, Math.round((expectedMs * 1.35) / 60_000)),
      calibrationRatio: benchmark.calibrationRatio,
    };
  }

  migrationJobs(): Array<{ configId: string; externalJobId?: string }> {
    if (!this.#loaded) throw new ExternalEngineError("config_busy");
    return [...this.#jobs.values()]
      .filter((job) => this.#jobBusy(job))
      .map(({ configId, externalJobId }) => ({ configId, externalJobId }));
  }

  async activity(): Promise<{
    busy: boolean;
    unknownSubmission: boolean;
  }> {
    const jobs = [...this.#jobs.values()];
    return {
      busy: jobs.some((job) => this.#jobBusy(job)),
      unknownSubmission: jobs.some((job) => this.#isUnknownSubmission(job)),
    };
  }

  protectsUpload(upload: { id?: string; tempPath: string }): boolean {
    return [...this.#jobs.values()].some((job) => {
      if (!this.#jobBusy(job) || job.externalJobId) return false;
      return job.sources.some(
        (source) =>
          (upload.id !== undefined && source.uploadId === upload.id) ||
          samePath(source.path, upload.tempPath),
      );
    });
  }

  async shutdown(): Promise<void> {
    this.#shutdownRequested = true;
    for (const controller of this.#activeControllers.values()) controller.abort();
    const initialized = await this.initialize().then(
      () => true,
      () => false,
    );
    if (initialized && this.#loaded) {
      await this.#drainPromise?.catch(() => undefined);
      await this.#persist().catch(() => undefined);
    }
    this.#closed = true;
  }

  async waitForIdle(): Promise<void> {
    await this.initialize();
    while (true) {
      await this.#drainPromise;
      if (
        this.#closed ||
        this.#shutdownRequested ||
        ![...this.#jobs.values()].some((job) => job.status === "queued")
      ) {
        return;
      }
      this.#scheduleDrain();
    }
  }

  async #initializeInternal(): Promise<void> {
    const loaded = await this.#repository.load();
    let changed = false;
    let shouldSchedule = false;
    for (const saved of loaded.jobs) {
      const job = structuredClone(saved);
      this.#jobs.set(job.id, job);
      if (this.#isTerminal(job)) continue;
      if (job.submitState === "submitting" && !job.externalJobId) {
        this.#markUncertain(job);
        changed = true;
        continue;
      }
      if (job.externalJobId) {
        if (job.cancelRequested || job.resumeState || job.status === "training") {
          job.status = "queued";
          job.stageCode = job.resumeState === "publish" ? "packaging" : "queued";
          job.message = job.cancelRequested
            ? "等待确认外部训练取消"
            : "等待恢复外部训练任务";
          job.error = undefined;
          job.errorCode = undefined;
          job.retryable = undefined;
          job.finishedAt = null;
          job.updatedAt = this.#timestamp();
          job.resumeState ??= "poll";
          shouldSchedule = true;
          changed = true;
        }
      } else if (job.submitState === "pending" && job.sources.length > 0) {
        job.status = "queued";
        job.stageCode = "queued";
        job.message = "等待重新检查训练样本";
        job.error = undefined;
        job.errorCode = undefined;
        job.finishedAt = null;
        job.updatedAt = this.#timestamp();
        shouldSchedule = true;
        changed = true;
      }
    }
    if (changed) await this.#persist();
    this.#loaded = true;
    if (shouldSchedule) this.#scheduleDrain();
  }

  #scheduleDrain(): void {
    if (this.#closed || this.#shutdownRequested || this.#drainPromise) return;
    this.#drainPromise = this.#drain()
      .catch(() => undefined)
      .finally(() => {
        this.#drainPromise = undefined;
        if (!this.#closed && !this.#shutdownRequested) {
          const more = [...this.#jobs.values()].some((job) => job.status === "queued");
          if (more) this.#scheduleDrain();
        }
      });
  }

  async #drain(): Promise<void> {
    while (!this.#closed && !this.#shutdownRequested) {
      const next = [...this.#jobs.values()]
        .filter((job) => job.status === "queued")
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt))[0];
      if (!next) return;
      await this.#run(next);
    }
  }

  async #run(job: ExternalTrainingJobInternal): Promise<void> {
    const controller = new AbortController();
    this.#activeControllers.set(job.id, controller);
    const signal = controller.signal;
    try {
      job.status = "training";
      job.startedAt ??= this.#timestamp();
      job.finishedAt = null;
      job.error = undefined;
      job.errorCode = undefined;
      job.retryable = undefined;
      if (!job.externalJobId) {
        job.progress = Math.max(job.progress, 2);
        job.stageCode = "resolving";
        job.message = "正在检查训练样本";
      } else if (job.cancelRequested) {
        job.message = "正在确认外部训练取消";
      } else if (job.resumeState === "publish") {
        job.progress = Math.max(job.progress, 98);
        job.stageCode = "packaging";
        job.message = "正在保存训练音色";
      } else {
        job.message = "正在恢复外部训练任务";
      }
      job.updatedAt = this.#timestamp();
      await this.#persist();

      if (this.#isTerminal(job)) return;
      if (job.cancelRequested && job.externalJobId) {
        if (await this.#confirmCancel(job)) return;
      }

      if (!job.externalJobId) {
        if (job.submitState === "uncertain") return;
        await this.#verifySources(job, signal);
        if (job.cancelRequested || job.status !== "training") {
          await this.#withJobLock(job.id, async () => {
            if (!this.#isTerminal(job)) {
              await this.#completeCancelledUnlocked(job, false);
            }
          });
          return;
        }
        await this.#submit(job, controller);
        if (!job.externalJobId) return;
      }

      if (job.cancelRequested) {
        if (await this.#confirmCancel(job)) return;
        throw new ExternalEngineError("cancel_unconfirmed");
      }

      let completed: ExternalTrainingJobStatus;
      if (job.resumeState === "publish" && job.verified && job.metrics) {
        completed = {
          status: "completed",
          progress: 100,
          stage: "completed",
          metrics: job.metrics,
          artifacts: job.verified,
        };
      } else {
        completed = await this.#pollRemote(job, signal);
        if (job.cancelRequested) {
          if (await this.#confirmCancel(job)) return;
          throw new ExternalEngineError("cancel_unconfirmed");
        }
        await this.#downloadAndVerify(job, completed, signal);
        if (job.cancelRequested) {
          if (await this.#confirmCancel(job)) return;
          throw new ExternalEngineError("cancel_unconfirmed");
        }
      }
      await this.#withJobLock(job.id, async () => {
        if (this.#isTerminal(job)) return;
        if (job.cancelRequested) throw new ExternalEngineError("cancel_unconfirmed");
        await this.#publishUnlocked(job);
      });
    } catch (error) {
      if (this.#isTerminal(job)) return;
      if (job.cancelRequested && job.externalJobId) {
        const confirmed = await this.#confirmCancel(job).catch(() => false);
        if (confirmed || this.#isTerminal(job)) {
          return;
        }
      }
      if (
        job.cancelRequested &&
        !job.externalJobId &&
        job.submitState !== "submitting" &&
        job.submitState !== "uncertain"
      ) {
        await this.#withJobLock(job.id, async () => {
          if (!this.#isTerminal(job)) {
            await this.#completeCancelledUnlocked(job, false);
          }
        });
        return;
      }
      await this.#recoverFailure(job, error, signal);
    } finally {
      this.#activeControllers.delete(job.id);
    }
  }

  async #submit(
    job: ExternalTrainingJobInternal,
    controller: AbortController,
  ): Promise<void> {
    this.#assertJobActive(job, controller.signal);
    const config = await this.#configForJob(job);
    this.#assertJobActive(job, controller.signal);
    const parts: MultipartPart[] = [];
    for (const [index, source] of job.sources.entries()) {
      parts.push({
        kind: "file",
        name: `sample-${index}`,
        filename: `sample-${index}${source.name.includes(".")
          ? `.${source.name.split(".").at(-1)!.toLowerCase()}`
          : ""}`,
        contentType: source.mimeType || mimeForName(source.name),
        path: source.path,
      });
    }
    const request = {
      protocol: "whale-song-engine/v1",
      extension: "training-v1",
      jobId: job.id,
      voice: { id: job.voiceId, name: job.voiceName },
      training: {
        requestedSteps: job.requestedSteps,
        sampleRate: job.sampleRate,
        modelVersion: job.modelVersion,
        batchSize: job.batchSize,
        maxClipCount: job.maxClipCount,
        maxSourceDurationSec: job.maxSourceDurationSec,
        maxSourceFiles: job.maxSourceFiles,
        silenceNoiseDb: job.silenceNoiseDb,
        silenceMinDurationSec: job.silenceMinDurationSec,
      },
      samples: job.sources.map((source, index) => ({
        part: `sample-${index}`,
        filename: `sample-${index}${source.name.includes(".")
          ? `.${source.name.split(".").at(-1)!.toLowerCase()}`
          : ""}`,
        mimeType: source.mimeType || mimeForName(source.name),
        sizeBytes: source.sizeBytes,
        sha256: source.sha256,
      })),
    };
    parts.unshift({
      kind: "field",
      name: "request",
      contentType: "application/json; charset=utf-8",
      bytes: Buffer.from(JSON.stringify(request), "utf8"),
    });

    job.submitState = "submitting";
    job.stageCode = "resolving";
    job.progress = 5;
    job.message = "正在上传训练样本";
    job.updatedAt = this.#timestamp();
    await this.#persist();
    if (
      controller.signal.aborted ||
      job.cancelRequested ||
      job.status !== "training"
    ) {
      job.submitState = "not_submitted";
      job.message = "已停止训练样本上传";
      job.updatedAt = this.#timestamp();
      throw new ExternalEngineError("request_cancelled");
    }
    let response;
    try {
      response = await this.#transport.postMultipartJson(
        config,
        "/v1/training-jobs",
        parts,
        {
          signal: controller.signal,
          timeoutMs: 60 * 60_000,
          maxUploadBytes: job.limits.maxUploadBytes,
          headers: { "Idempotency-Key": job.id },
        },
      );
    } catch (error) {
      const safe =
        error instanceof ExternalEngineError
          ? error
          : new ExternalEngineError("network", { submissionUncertain: true });
      const uncertain = safe.submissionUncertain || controller.signal.aborted;
      job.submitState = uncertain ? "uncertain" : "not_submitted";
      job.status = "failed";
      job.stageCode = "failed";
      job.progress = 100;
      job.finishedAt = this.#timestamp();
      job.updatedAt = job.finishedAt;
      job.errorCode = uncertain
        ? "EXTERNAL_SUBMISSION_UNCERTAIN"
        : `EXTERNAL_${safe.code.toUpperCase()}`;
      job.error = uncertain
        ? "外部引擎可能已接收训练任务，但没有返回可靠任务编号；不会自动重发。"
        : externalErrorDetail(safe.code);
      job.retryable = !uncertain;
      await this.#persist();
      if (uncertain) {
        await this.#writeVoiceFailure(job, job.error).catch(() => undefined);
      }
      return;
    }
    let remoteId: string;
    try {
      remoteId = parseExternalJobId(response.value);
    } catch {
      this.#markUncertain(job);
      await this.#persist();
      await this.#writeVoiceFailure(job, job.error ?? "外部提交结果尚未确认。").catch(
        () => undefined,
      );
      return;
    }
    job.externalJobId = remoteId;
    job.submitState = "submitted";
    job.resumeState = "poll";
    job.sources = [];
    job.uploadIds = [];
    job.progress = 10;
    job.stageCode = "queued";
    job.message = "训练样本已上传，等待外部引擎处理";
    job.updatedAt = this.#timestamp();
    await this.#persist();
  }

  async #pollRemote(
    job: ExternalTrainingJobInternal,
    signal: AbortSignal,
  ): Promise<ExternalTrainingJobStatus> {
    const config = await this.#configForJob(job);
    const remoteId = job.externalJobId!;
    const startedAt = Date.now();
    let lastPersistedStage = job.stageCode;
    while (true) {
      if (signal.aborted || this.#isTerminal(job)) {
        throw new ExternalEngineError("request_cancelled");
      }
      if (job.cancelRequested) {
        if (await this.#confirmCancel(job)) {
          throw new ExternalEngineError("request_cancelled");
        }
        throw new ExternalEngineError("cancel_unconfirmed");
      }
      if (Date.now() - startedAt > this.#pollTimeoutMs) {
        throw new ExternalEngineError("poll_timeout");
      }
      const response = await this.#retryTransient(
        () =>
          this.#transport.getJson(
            config,
            `/v1/training-jobs/${encodeURIComponent(remoteId)}`,
            { signal, timeoutMs: 10_000 },
          ),
        signal,
      );
      const status = parseExternalTrainingJobStatus(response.value, remoteId);
      if (status.status === "failed") throw new ExternalEngineError("job_failed");
      if (status.status === "cancelled") throw new ExternalEngineError("job_cancelled");
      const stageCode =
        status.status === "completed"
          ? "packaging"
          : (status.stage ? REMOTE_STAGES[status.stage] : undefined) ?? "train";
      job.stageCode = stageCode;
      job.message = STAGE_MESSAGES[stageCode];
      job.progress = Math.max(
        job.progress,
        Math.min(96, Math.round(10 + status.progress * 0.85)),
      );
      if (status.metrics) this.#applyMetrics(job, status.metrics);
      job.updatedAt = this.#timestamp();
      if (status.status === "completed" || stageCode !== lastPersistedStage) {
        await this.#persist();
        lastPersistedStage = stageCode;
      }
      if (status.status === "completed") return status;
      if (job.cancelRequested) {
        if (await this.#confirmCancel(job)) {
          throw new ExternalEngineError("request_cancelled");
        }
        throw new ExternalEngineError("cancel_unconfirmed");
      }
      await delay(this.#pollIntervalMs, signal);
    }
  }

  async #downloadAndVerify(
    job: ExternalTrainingJobInternal,
    status: ExternalTrainingJobStatus,
    signal: AbortSignal,
  ): Promise<void> {
    if (
      !status.metrics ||
      !status.artifacts?.model ||
      !status.artifacts.index ||
      !status.artifacts.preview
    ) {
      throw new ExternalEngineError("protocol_invalid");
    }
    this.#applyMetrics(job, status.metrics);
    if (!job.metrics) {
      throw new ExternalEngineError("protocol_invalid");
    }
    if (job.metrics.requestedSteps !== job.steps) {
      throw new ExternalEngineError("training_manifest_invalid");
    }
    if (job.metrics.clipCount > job.maxClipCount) {
      throw new ExternalEngineError("training_limit_exceeded");
    }
    this.#assertJobActive(job, signal);
    const config = await this.#configForJob(job);
    this.#assertJobActive(job, signal);
    job.resumeState = "download";
    job.stageCode = "packaging";
    job.message = "正在下载并校验训练产物";
    job.progress = Math.max(job.progress, 97);
    job.updatedAt = this.#timestamp();
    await this.#persist();
    this.#assertJobActive(job, signal);

    const root = resolve(job.outputDirectory);
    const staging = resolve(root, `.training-external-${job.id}`);
    assertChild(root, staging);
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    await mkdir(staging, { recursive: true, mode: 0o700 });
    this.#assertJobActive(job, signal);
    const modelPath = join(staging, "model.pth");
    const indexPath = join(staging, "voice.index");
    const previewPath = join(staging, "preview.wav");
    const manifestPath = join(staging, "manifest.json");
    const remoteId = job.externalJobId!;

    const modelResponse = await this.#downloadFile(
      job,
      config,
      `/v1/training-jobs/${encodeURIComponent(remoteId)}/model`,
      modelPath,
      status.artifacts.model,
      job.limits.maxModelBytes,
      signal,
    );
    const model = await verifyBinaryArtifact(modelPath, status.artifacts.model, {
      signal,
      maxBytes: job.limits.maxModelBytes,
      responseSizeBytes: modelResponse.sizeBytes,
    });
    const indexResponse = await this.#downloadFile(
      job,
      config,
      `/v1/training-jobs/${encodeURIComponent(remoteId)}/index`,
      indexPath,
      status.artifacts.index,
      job.limits.maxIndexBytes,
      signal,
    );
    const index = await verifyBinaryArtifact(indexPath, status.artifacts.index, {
      signal,
      maxBytes: job.limits.maxIndexBytes,
      responseSizeBytes: indexResponse.sizeBytes,
    });
    const previewResponse = await this.#downloadFile(
      job,
      config,
      `/v1/training-jobs/${encodeURIComponent(remoteId)}/preview`,
      previewPath,
      status.artifacts.preview,
      job.limits.maxPreviewBytes,
      signal,
    );
    await verifyBinaryArtifact(previewPath, status.artifacts.preview, {
      signal,
      maxBytes: job.limits.maxPreviewBytes,
      responseSizeBytes: previewResponse.sizeBytes,
    });
    const previewInfo = await stat(previewPath);
    const headerBytes = Math.min(previewInfo.size, 2 * 1024 * 1024);
    const handle = await open(previewPath, "r");
    let header: Buffer;
    try {
      header = Buffer.allocUnsafe(headerBytes);
      const read = await handle.read(header, 0, headerBytes, 0);
      header = header.subarray(0, read.bytesRead);
    } finally {
      await handle.close();
    }
    let previewDuration: number;
    try {
      previewDuration = parseWavHeader(header, previewInfo.size).durationSec;
    } catch {
      throw new ExternalEngineError("artifact_wav_invalid");
    }
    const maxPreviewDuration = job.limits.maxPreviewDurationSec ?? 60;
    if (previewDuration < 0.25 || previewDuration > maxPreviewDuration) {
      throw new ExternalEngineError("artifact_duration_mismatch");
    }
    const declaredPreviewDuration = status.artifacts.preview.durationSec;
    if (
      declaredPreviewDuration !== undefined &&
      (!Number.isFinite(declaredPreviewDuration) ||
        !durationMatches(previewDuration, declaredPreviewDuration))
    ) {
      throw new ExternalEngineError("artifact_duration_mismatch");
    }
    const verifiedPreview = await verifyWavArtifact(
      previewPath,
      {
        ...status.artifacts.preview,
        durationSec: previewDuration,
      },
      {
        signal,
        maxBytes: job.limits.maxPreviewBytes,
      },
    );
    this.#assertJobActive(job, signal);
    const createdAt = this.#timestamp();
    const manifest: ManagedModelManifest & {
      requestedSteps: number;
      totalEpochs: number;
      optimizerStepsEstimate: number;
    } = {
      format: "whale-song-rvc-v1",
      voiceId: job.voiceId,
      createdBy: "whale-song-training",
      modelSha256: model.sha256,
      indexSha256: index.sha256,
      steps: job.requestedSteps,
      clipCount: job.metrics.clipCount,
      createdAt,
      requestedSteps: job.requestedSteps,
      totalEpochs: job.metrics.totalEpochs,
      optimizerStepsEstimate: job.metrics.optimizerStepsEstimate,
    };
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    this.#assertJobActive(job, signal);
    job.totalEpochs = job.metrics.totalEpochs;
    job.optimizerStepsEstimate = job.metrics.optimizerStepsEstimate;
    job.clipCount = job.metrics.clipCount;
    job.sourceDurationSec = job.metrics.sourceDurationSec;
    job.excludedSourceCount = job.metrics.excludedSourceCount;
    job.elapsedMs = job.metrics.elapsedMs;
    job.verified = {
      model: {
        sizeBytes: model.sizeBytes,
        sha256: model.sha256,
      },
      index: {
        sizeBytes: index.sizeBytes,
        sha256: index.sha256,
      },
      preview: {
        sizeBytes: verifiedPreview.sizeBytes,
        sha256: verifiedPreview.sha256,
        durationSec: previewDuration,
      },
    };
    job.resumeState = "publish";
    job.updatedAt = createdAt;
    await this.#persist();
  }

  async #downloadFile(
    job: ExternalTrainingJobInternal,
    config: ExternalEngineConfig,
    path: string,
    destination: string,
    declared: ExternalArtifactDescriptor,
    maxBytes: number,
    signal: AbortSignal,
  ) {
    if (declared.sizeBytes > maxBytes) {
      throw new ExternalEngineError("artifact_too_large");
    }
    const response = await this.#retryTransient(
      () =>
        this.#transport.download(config, path, destination, {
          signal,
          timeoutMs: 30 * 60_000,
          maxBytes,
          expectedSize: declared.sizeBytes,
        }),
      signal,
      () => rm(destination, { force: true }).catch(() => undefined),
    );
    const header = artifactFromResponseHeaders(response.headers, {
      includeDuration: path.endsWith("/preview"),
    });
    if (
      header &&
      (header.sizeBytes !== declared.sizeBytes ||
        header.sha256 !== declared.sha256 ||
        (header.durationSec !== undefined &&
          declared.durationSec !== undefined &&
          !durationMatches(header.durationSec, declared.durationSec)))
    ) {
      throw new ExternalEngineError("artifact_hash_mismatch");
    }
    if (response.sizeBytes !== declared.sizeBytes) {
      throw new ExternalEngineError("artifact_size_mismatch");
    }
    job.progress = Math.max(job.progress, 98);
    return response;
  }

  async #publishUnlocked(job: ExternalTrainingJobInternal): Promise<void> {
    if (!job.verified || !job.metrics || !job.externalJobId) {
      throw new ExternalEngineError("training_publish_failed");
    }
    const root = resolve(job.outputDirectory);
    const staging = resolve(root, `.training-external-${job.id}`);
    const finalDir = resolve(root, job.voiceId);
    assertChild(root, staging);
    assertChild(root, finalDir);
    job.resumeState = "publish";
    job.stageCode = "packaging";
    job.message = "正在保存训练音色";
    job.progress = 99;
    job.updatedAt = this.#timestamp();
    await this.#persist();

    const paths = {
      modelPath: join(finalDir, "model.pth"),
      indexPath: join(finalDir, "voice.index"),
      previewPath: join(finalDir, "preview.wav"),
      manifestPath: join(finalDir, "manifest.json"),
    };
    const exists = await lstat(finalDir).catch(() => undefined);
    if (exists) {
      if (!exists.isDirectory() || exists.isSymbolicLink()) {
        throw new ExternalEngineError("training_staging_exists");
      }
      await this.#verifyPublishedDirectory(job, finalDir);
    } else {
      const staged = await lstat(staging).catch(() => undefined);
      if (!staged?.isDirectory() || staged.isSymbolicLink()) {
        throw new ExternalEngineError("training_staging_exists");
      }
      await this.#verifyPublishedDirectory(job, staging);
      await rename(staging, finalDir);
    }

    const voice: VoiceRecord = {
      ...this.#voiceRecord(job, "ready"),
      modelPath: paths.modelPath,
      modelSha256: job.verified.model.sha256,
      indexPath: paths.indexPath,
      indexSha256: job.verified.index.sha256,
      previewPath: paths.previewPath,
    };
    await this.#voiceWriter(voice, root);
    delete job.resumeState;
    delete job.error;
    delete job.errorCode;
    delete job.retryable;
    job.status = "completed";
    job.stageCode = "completed";
    job.progress = 100;
    job.message = `训练完成：${job.requestedSteps} 步，${job.clipCount} 个训练片段`;
    job.finishedAt = this.#timestamp();
    job.updatedAt = job.finishedAt;
    job.cancelPending = false;
    job.remainingMs = 0;
    await this.#persist();
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }

  async #verifyPublishedDirectory(
    job: ExternalTrainingJobInternal,
    directory: string,
  ): Promise<void> {
    if (!job.verified || !job.metrics) {
      throw new ExternalEngineError("training_publish_failed");
    }
    const expected = [
      "model.pth",
      "voice.index",
      "preview.wav",
      "manifest.json",
    ];
    for (const name of expected) {
      const info = await lstat(join(directory, name)).catch(() => undefined);
      if (!info?.isFile() || info.isSymbolicLink()) {
        throw new ExternalEngineError("training_publish_failed");
      }
    }
    const [modelSha, indexSha, previewSha] = await Promise.all([
      sha256File(join(directory, "model.pth")),
      sha256File(join(directory, "voice.index")),
      sha256File(join(directory, "preview.wav")),
    ]);
    if (
      modelSha !== job.verified.model.sha256 ||
      indexSha !== job.verified.index.sha256 ||
      previewSha !== job.verified.preview.sha256
    ) {
      throw new ExternalEngineError("artifact_hash_mismatch");
    }
    let manifest: unknown;
    try {
      manifest = JSON.parse(
        await readFile(join(directory, "manifest.json"), "utf8"),
      );
    } catch {
      throw new ExternalEngineError("training_manifest_invalid");
    }
    const value = manifest as Record<string, unknown>;
    if (
      value.format !== "whale-song-rvc-v1" ||
      value.voiceId !== job.voiceId ||
      value.createdBy !== "whale-song-training" ||
      value.modelSha256 !== job.verified.model.sha256 ||
      value.indexSha256 !== job.verified.index.sha256 ||
      value.steps !== job.requestedSteps ||
      value.clipCount !== job.metrics.clipCount
    ) {
      throw new ExternalEngineError("training_manifest_invalid");
    }
  }

  async #confirmCancel(job: ExternalTrainingJobInternal): Promise<boolean> {
    return this.#withJobLock(job.id, async () => {
      if (this.#isTerminal(job)) return true;
      return this.#confirmCancelUnlocked(job);
    });
  }

  async #confirmCancelUnlocked(job: ExternalTrainingJobInternal): Promise<boolean> {
    if (job.status === "completed") return false;
    if (job.status === "cancelled") return true;
    if (!job.externalJobId) {
      await this.#completeCancelledUnlocked(job, false);
      return true;
    }
    const existing = this.#cancelWork.get(job.id);
    if (existing) return existing;
    const work = (async () => {
      const path = `/v1/training-jobs/${encodeURIComponent(job.externalJobId!)}`;
      const timeout = AbortSignal.timeout(10_000);
      let statusCode = 0;
      try {
        const config = await this.#configForJob(job);
        if (this.#transport.deleteJobDetailed) {
          statusCode = (
            await this.#transport.deleteJobDetailed(config, path, {
              signal: timeout,
              timeoutMs: 10_000,
            })
          ).statusCode;
        } else {
          await this.#transport.deleteJob(config, path, {
            signal: timeout,
            timeoutMs: 10_000,
          });
          statusCode = 204;
        }
      } catch {
        statusCode = 0;
      }
      if ([200, 202, 204, 404].includes(statusCode)) {
        if (job.status === "completed") return false;
        this.#activeControllers.get(job.id)?.abort();
        await this.#completeCancelledUnlocked(job, false);
        return true;
      }
      return false;
    })();
    this.#cancelWork.set(job.id, work);
    try {
      return await work;
    } finally {
      this.#cancelWork.delete(job.id);
    }
  }

  async #completeCancelledUnlocked(
    job: ExternalTrainingJobInternal,
    abandonedUnknown: boolean,
  ): Promise<void> {
    if (this.#isTerminal(job)) return;
    const voiceMessage = abandonedUnknown
      ? "已明确放弃无法确认的外部提交；远端可能仍在处理。"
      : "训练已取消。";
    job.status = "cancelled";
    job.stageCode = "cancelled";
    job.progress = 100;
    job.finishedAt = this.#timestamp();
    job.updatedAt = job.finishedAt;
    job.cancelPending = false;
    job.remainingMs = 0;
    job.resumeState = undefined;
    job.sources = [];
    job.uploadIds = [];
    job.message = abandonedUnknown
      ? "已放弃无法确认的外部提交"
      : "训练已取消";
    job.error = abandonedUnknown
      ? "已明确放弃追踪；远端引擎可能仍在处理，后续不会自动重发。"
      : "训练已取消。";
    job.errorCode = abandonedUnknown
      ? "EXTERNAL_SUBMISSION_ABANDONED"
      : "CANCELLED";
    job.retryable = false;
    await this.#writeVoiceFailure(job, voiceMessage).catch(() => undefined);
    await this.#persist();
    await this.#cleanupStaging(job);
  }

  async #recoverFailure(
    job: ExternalTrainingJobInternal,
    error: unknown,
    signal: AbortSignal,
  ): Promise<void> {
    const safe =
      error instanceof ExternalEngineError
        ? error
        : new ExternalEngineError("internal");
    if (terminalRemoteCode(safe.code)) {
      await this.#withJobLock(job.id, async () => {
        if (!this.#isTerminal(job)) {
          await this.#finishFailure(job, safe, true);
          await this.#persist().catch(() => undefined);
        }
      });
      return;
    }
    if (!job.externalJobId) {
      if (job.submitState === "submitting") {
        this.#markUncertain(job);
      } else if (
        job.submitState === "not_submitted" &&
        job.sources.length > 0
      ) {
        job.status = "failed";
        job.stageCode = "failed";
        job.progress = 100;
        job.finishedAt = this.#timestamp();
        job.updatedAt = job.finishedAt;
        job.errorCode = `EXTERNAL_${safe.code.toUpperCase()}`;
        job.error = externalErrorDetail(safe.code);
        job.retryable = true;
      } else {
        job.status = "failed";
        job.stageCode = "failed";
        job.progress = 100;
        job.finishedAt = this.#timestamp();
        job.updatedAt = job.finishedAt;
        job.errorCode = `EXTERNAL_${safe.code.toUpperCase()}`;
        job.error = externalErrorDetail(safe.code);
        job.retryable = false;
        job.sources = [];
        job.uploadIds = [];
      }
      await this.#persist().catch(() => undefined);
      if (job.status === "failed") {
        await this.#writeVoiceFailure(job, job.error ?? "外部训练提交失败。").catch(
          () => undefined,
        );
      }
      return;
    }
    if (this.#shutdownRequested || signal.aborted) {
      job.status = "failed";
      job.stageCode = "failed";
      job.message = "插件停止或网络中断，等待恢复外部训练任务";
      job.error = "插件停止或网络中断；已保留远端任务编号，下次恢复不会重复提交。";
      job.errorCode = `EXTERNAL_${safe.code.toUpperCase()}`;
      job.retryable = true;
      job.finishedAt = this.#timestamp();
      job.updatedAt = job.finishedAt;
    } else {
      job.status = "failed";
      job.stageCode = "failed";
      job.message = "外部训练暂时中断，可恢复继续";
      job.error = externalErrorDetail(safe.code);
      job.errorCode = `EXTERNAL_${safe.code.toUpperCase()}`;
      job.retryable = true;
      job.finishedAt = this.#timestamp();
      job.updatedAt = job.finishedAt;
    }
    job.resumeState ??= "poll";
    await this.#persist().catch(() => undefined);
  }

  async #finishFailure(
    job: ExternalTrainingJobInternal,
    error: ExternalEngineError,
    remoteTerminal: boolean,
  ): Promise<void> {
    if (this.#isTerminal(job)) return;
    job.status = "failed";
    job.stageCode = "failed";
    job.progress = 100;
    job.message = "训练失败";
    job.error = externalErrorDetail(error.code);
    job.errorCode = `EXTERNAL_${error.code.toUpperCase()}`;
    job.retryable = false;
    job.finishedAt = this.#timestamp();
    job.updatedAt = job.finishedAt;
    job.remainingMs = 0;
    job.cancelPending = false;
    if (remoteTerminal) job.submitState = "submitted";
    job.resumeState = undefined;
    job.sources = [];
    job.uploadIds = [];
    if (error.code === "job_cancelled") {
      job.status = "cancelled";
      job.stageCode = "cancelled";
      job.message = "外部引擎已取消训练任务";
      job.errorCode = "CANCELLED";
    }
    await this.#writeVoiceFailure(job, job.error).catch(() => undefined);
    await this.#cleanupStaging(job);
  }

  async #cleanupStaging(job: ExternalTrainingJobInternal): Promise<void> {
    const root = resolve(job.outputDirectory);
    const staging = resolve(root, `.training-external-${job.id}`);
    assertChild(root, staging);
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }

  #markUncertain(job: ExternalTrainingJobInternal): void {
    job.submitState = "uncertain";
    job.status = "failed";
    job.stageCode = "failed";
    job.progress = 100;
    job.message = "无法确认外部训练提交结果";
    job.error =
      "外部引擎可能已接收训练任务，但没有返回可靠任务编号；不会自动重发。请明确取消并放弃追踪后再提交。";
    job.errorCode = "EXTERNAL_SUBMISSION_UNCERTAIN";
    job.retryable = false;
    job.finishedAt = this.#timestamp();
    job.updatedAt = job.finishedAt;
    job.resumeState = undefined;
  }

  async #prepareSource(source: TrainingInputSource): Promise<ExternalTrainingSource> {
    if (!source || typeof source.path !== "string") {
      throw new Error("训练音频路径无效。");
    }
    const filePath = validateAbsolute(source.path, "训练音频路径");
    const allowedRoot = source.allowedRoot
      ? validateAbsolute(source.allowedRoot, "训练音频允许目录")
      : undefined;
    const link = await lstat(filePath).catch(() => undefined);
    if (!link?.isFile() || link.isSymbolicLink() || link.size <= 0) {
      throw new Error("训练音频不存在、不是普通文件或已经变化，请重新选择。");
    }
    if (allowedRoot) {
      const [rootReal, fileReal] = await Promise.all([
        realpath(allowedRoot).catch(() => undefined),
        realpath(filePath).catch(() => undefined),
      ]);
      if (!rootReal || !fileReal || !within(rootReal, fileReal)) {
        throw new Error("训练音频越出插件私有上传目录，已拒绝。");
      }
    }
    const metadataSize =
      source.sizeBytes !== undefined && positiveInteger(source.sizeBytes)
        ? source.sizeBytes
        : link.size;
    if (metadataSize !== link.size) {
      throw new Error("训练音频在入队前发生变化，请重新上传。");
    }
    let sha256 = source.sha256?.toLowerCase();
    if (sha256 !== undefined && !SHA256.test(sha256)) {
      throw new Error("训练音频哈希格式无效。");
    }
    sha256 ??= await sha256File(filePath);
    return {
      path: filePath,
      ...(allowedRoot ? { allowedRoot } : {}),
      ...(source.uploadId ? { uploadId: source.uploadId } : {}),
      name: cleanFilename(source.name ?? basename(filePath), "sample.audio"),
      mimeType: source.mimeType ?? mimeForName(source.name ?? filePath),
      sizeBytes: link.size,
      sha256,
    };
  }

  async #verifySources(
    job: ExternalTrainingJobInternal,
    signal: AbortSignal,
  ): Promise<void> {
    if (!job.sources.length || job.sources.length > job.limits.maxSourceFiles) {
      throw new ExternalEngineError("training_source_missing");
    }
    let total = 0;
    for (const source of job.sources) {
      this.#assertJobActive(job, signal);
      let prepared: ExternalTrainingSource;
      try {
        prepared = await this.#prepareSource(source);
      } catch (error) {
        if (error instanceof ExternalEngineError) throw error;
        if (signal.aborted) throw new ExternalEngineError("request_cancelled");
        throw new ExternalEngineError("training_source_missing");
      }
      this.#assertJobActive(job, signal);
      const actualSha = await sha256File(prepared.path, signal);
      if (
        prepared.sizeBytes !== source.sizeBytes ||
        actualSha !== source.sha256 ||
        (!samePath(prepared.path, source.path))
      ) {
        throw new ExternalEngineError("upload_changed");
      }
      total += prepared.sizeBytes;
    }
    if (total > job.limits.maxUploadBytes) {
      throw new ExternalEngineError("upload_too_large");
    }
  }

  async #configForJob(
    job: ExternalTrainingJobInternal,
  ): Promise<ExternalEngineConfig> {
    const config = await this.#configs.read();
    if (!config || config.id !== job.configId) {
      throw new ExternalEngineError("config_changed");
    }
    return config;
  }

  #assertJobActive(
    job: ExternalTrainingJobInternal,
    signal: AbortSignal,
  ): void {
    if (signal.aborted || job.status !== "training") {
      throw new ExternalEngineError("request_cancelled");
    }
    if (job.cancelRequested) {
      throw new ExternalEngineError("cancel_unconfirmed");
    }
  }

  #isTerminal(job: ExternalTrainingJobInternal): boolean {
    return job.status === "completed" || job.status === "cancelled";
  }

  #withJobLock<T>(jobId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#jobLocks.get(jobId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(work);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.#jobLocks.set(jobId, tail);
    tail.then(() => {
      if (this.#jobLocks.get(jobId) === tail) this.#jobLocks.delete(jobId);
    });
    return run;
  }

  async #retryTransient<T>(
    operation: () => Promise<T>,
    signal: AbortSignal,
    cleanup?: () => Promise<void>,
  ): Promise<T> {
    let attempt = 0;
    while (true) {
      signal.throwIfAborted();
      try {
        return await operation();
      } catch (error) {
        if (signal.aborted) throw new ExternalEngineError("request_cancelled");
        const safe =
          error instanceof ExternalEngineError
            ? error
            : new ExternalEngineError("network");
        if (!safe.retryable || attempt + 1 >= this.#retryAttempts) throw safe;
        attempt += 1;
        await cleanup?.();
        await delay(
          Math.min(10_000, this.#pollIntervalMs * 2 ** (attempt - 1)),
          signal,
        );
      }
    }
  }

  #applyMetrics(
    job: ExternalTrainingJobInternal,
    metrics: Partial<ExternalTrainingMetrics>,
  ): void {
    if (metrics.totalEpochs !== undefined) job.totalEpochs = metrics.totalEpochs;
    if (metrics.optimizerStepsEstimate !== undefined) {
      job.optimizerStepsEstimate = metrics.optimizerStepsEstimate;
    }
    if (metrics.clipCount !== undefined) job.clipCount = metrics.clipCount;
    if (metrics.sourceDurationSec !== undefined) {
      job.sourceDurationSec = metrics.sourceDurationSec;
    }
    if (metrics.excludedSourceCount !== undefined) {
      job.excludedSourceCount = metrics.excludedSourceCount;
    }
    if (metrics.elapsedMs !== undefined) job.elapsedMs = metrics.elapsedMs;
    if (
      metrics.requestedSteps !== undefined &&
      metrics.totalEpochs !== undefined &&
      metrics.optimizerStepsEstimate !== undefined &&
      metrics.sourceDurationSec !== undefined &&
      metrics.clipCount !== undefined &&
      metrics.rejectedClipCount !== undefined &&
      metrics.excludedSourceCount !== undefined &&
      metrics.elapsedMs !== undefined
    ) {
      job.metrics = {
        requestedSteps: metrics.requestedSteps,
        totalEpochs: metrics.totalEpochs,
        optimizerStepsEstimate: metrics.optimizerStepsEstimate,
        sourceDurationSec: metrics.sourceDurationSec,
        clipCount: metrics.clipCount,
        rejectedClipCount: metrics.rejectedClipCount,
        excludedSourceCount: metrics.excludedSourceCount,
        elapsedMs: metrics.elapsedMs,
      };
    }
  }

  #jobBusy(job: ExternalTrainingJobInternal): boolean {
    return (
      ACTIVE_STATUSES.has(job.status) ||
      this.#isUnknownSubmission(job) ||
      job.submitState === "submitting" ||
      job.externalJobId !== undefined && job.resumeState !== undefined ||
      job.submitState === "not_submitted" && job.sources.length > 0
    );
  }

  #isUnknownSubmission(job: ExternalTrainingJobInternal): boolean {
    return (
      job.submitState === "uncertain" &&
      job.externalJobId === undefined &&
      job.status === "failed"
    );
  }

  #voiceRecord(
    job: ExternalTrainingJobInternal,
    status: VoiceRecord["status"],
  ): VoiceRecord {
    const timestamp = this.#timestamp();
    return {
      id: job.voiceId,
      name: job.voiceName,
      kind: "custom-rvc",
      origin: "trained",
      status,
      stepCount: job.requestedSteps,
      sourceDurationSec: job.sourceDurationSec,
      clipCount: job.clipCount,
      estimatedMinutes:
        job.status === "completed"
          ? Math.max(1, Math.round(job.elapsedMs / 60_000))
          : this.estimateTraining(job.requestedSteps).expectedMinutes,
      ...(status === "failed" ? { error: job.error ?? "外部训练失败。" } : {}),
      createdAt: job.createdAt,
      updatedAt: status === "training" ? timestamp : job.finishedAt ?? timestamp,
    };
  }

  async #writeVoiceFailure(
    job: ExternalTrainingJobInternal,
    message: string,
  ): Promise<void> {
    const previous = structuredClone(job.error);
    job.error = message;
    try {
      await this.#voiceWriter(this.#voiceRecord(job, "failed"), job.outputDirectory);
    } finally {
      if (previous === undefined) delete job.error;
      else job.error = previous;
    }
  }

  #summary(job: ExternalTrainingJobInternal): TrainingJobSummary {
    const activeElapsed =
      job.status === "training" && job.startedAt
        ? Math.max(
            job.elapsedMs,
            Math.max(0, this.#now().getTime() - Date.parse(job.startedAt)),
          )
        : job.elapsedMs;
    const recoverable =
      job.externalJobId !== undefined && job.resumeState !== undefined ||
      (job.submitState === "not_submitted" && job.sources.length > 0);
    return {
      id: job.id,
      type: "training",
      backend: "external",
      status: job.status,
      progress: Math.max(0, Math.min(100, Math.round(job.progress))),
      stage: job.message || STAGE_MESSAGES[job.stageCode],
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
      sampleHealth: null,
      estimate: null,
      elapsedMs: Math.round(activeElapsed),
      remainingMs: job.remainingMs,
      cancelRequested: job.cancelRequested,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      ...(job.error ? { error: job.error } : {}),
      ...(job.errorCode ? { errorCode: job.errorCode } : {}),
      ...(job.retryable === undefined ? {} : { retryable: job.retryable }),
      ...(recoverable && job.status === "failed"
        ? { retryAvailable: true }
        : {}),
      ...(this.#isUnknownSubmission(job) ? { submissionUncertain: true } : {}),
    };
  }

  #snapshot(): ExternalTrainingPersistedState {
    return {
      version: 1,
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
      .filter(
        (job) =>
          ["completed", "failed", "cancelled"].includes(job.status) &&
          !this.#jobBusy(job),
      )
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    while (this.#jobs.size > this.#maxHistory && removable.length) {
      this.#jobs.delete(removable.shift()!.id);
    }
  }

  #timestamp(): string {
    const value = this.#now();
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
      throw new Error("外部训练时钟无效。");
    }
    return value.toISOString();
  }
}

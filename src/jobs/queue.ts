/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { randomUUID } from "node:crypto";
import type { PluginLogger } from "whalelife";
import type { StateRepository } from "../core/store.ts";
import type {
  CoverExecution,
  CoverRequest,
  DeliveryState,
  ExternalResumeState,
  JobRecord,
  JobStage,
  QQDeliveryFormat,
  StateRoot,
  TrackRecord,
} from "../core/model.ts";
import {
  QQ_FILE_SAFE_MAX_BYTES,
  anyDeliveryUncertain,
  deliveryActionId as makeDeliveryActionId,
  deliveryFormatOf,
  isQQDeliveryFormat,
  mp3DeliveryMetadataProblem,
  resolveTrustedMP3Delivery,
  sanitiseDeliveryError,
} from "../core/delivery.ts";

export class JobError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = "JobError";
    this.code = code;
    this.retryable = retryable;
  }
}

export interface WorkerProgress {
  readonly signal: AbortSignal;
  stage(name: string, label: string, progress: number, status?: JobRecord["status"]): Promise<void>;
  /** Distinguishes a user cancellation from the WhaleLife host stopping. */
  isUserCancellation?(): boolean;
}

export interface CoverWorkerResult {
  track: TrackRecord;
}

export interface CoverWorker {
  run(
    job: JobRecord,
    progress: WorkerProgress,
  ): Promise<CoverWorkerResult>;
  cancel?(
    job: JobRecord,
    progress: WorkerProgress,
  ): Promise<void>;
}

export interface QQPublisherResult {
  state: "sent" | "not_sent" | "uncertain" | "cancelled";
  messageId?: string;
  error?: string;
}

export interface QQDeliveryNoticeOutcome {
  sent: boolean;
  error?: string;
}

export interface QQDeliveryNoticeResult {
  state: "sent" | "not_sent" | "uncertain";
  messageId?: string;
}

export interface QQPublisher {
  sendJobResult(
    job: JobRecord,
    track: TrackRecord,
    delivery: DeliveryState,
    signal: AbortSignal,
    options?: { retry?: boolean; trustedExportRoot?: string },
  ): Promise<QQPublisherResult>;
  notifyDelivery?(
    job: JobRecord,
    track: TrackRecord,
    format: QQDeliveryFormat,
    outcome: QQDeliveryNoticeOutcome,
    signal: AbortSignal,
  ): Promise<QQDeliveryNoticeResult>;
  notifyFailure?(
    job: JobRecord,
    message: string,
    signal: AbortSignal,
  ): Promise<"sent" | "not_sent" | "uncertain">;
}

export interface ExperienceRecorder {
  record(
    sessionId: string,
    eventId: string,
    outcome: "succeeded" | "failed" | "denied",
    text: string,
    occurredAt: string,
  ): Promise<void>;
}

export type CoverExecutionRouter = (
  request: CoverRequest,
) =>
  | Pick<CoverExecution, "backend" | "configId">
  | Promise<Pick<CoverExecution, "backend" | "configId">>;

export type CoverExecutionRouteGuard = <T>(
  work: () => Promise<T>,
) => Promise<T>;

type QueueEvent = "changed";

const DEFAULT_DELIVERY_TIMEOUT_MS = 120_000;
const DEFAULT_NOTICE_TIMEOUT_MS = 15_000;

function timeoutOrDefault(value: unknown, fallback: number): number {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 1
    ? Math.floor(value)
    : fallback;
}

function now(): string {
  return new Date().toISOString();
}

function actionId(
  jobId: string,
  format: QQDeliveryFormat = "voice",
  attempt = 0,
): string {
  return makeDeliveryActionId(jobId, format, attempt);
}

function abortError(signal: AbortSignal): Error {
  return (
    signal.reason instanceof Error
      ? signal.reason
      : new DOMException("操作已取消或超时", "AbortError")
  );
}

async function waitForAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) throw abortError(signal);
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function newDelivery(
  jobId: string,
  track: TrackRecord,
  format: QQDeliveryFormat = "voice",
  attempt = 0,
  trustedExportRoot?: string,
): DeliveryState {
  if (format === "file") {
    if (typeof trustedExportRoot !== "string") {
      throw new JobError("file", "MP3 成品路径缺少受信任的成品导出目录校验。");
    }
    const problem = mp3DeliveryMetadataProblem(
      track,
      QQ_FILE_SAFE_MAX_BYTES,
      trustedExportRoot,
    );
    if (problem) throw new JobError("file", problem);
  }
  const delivery: DeliveryState = {
    state: "pending",
    actionId: actionId(jobId, format, attempt),
    fileSha256: format === "file" ? track.mp3Sha256! : track.sha256,
    format,
    ...(format === "file"
      ? { attempt, fileSizeBytes: track.mp3SizeBytes! }
      : {}),
    updatedAt: now(),
  };
  return delivery;
}

function deliveriesOf(
  owner: Pick<JobRecord | TrackRecord, "delivery" | "deliveries">,
): Partial<Record<QQDeliveryFormat, DeliveryState>> {
  const deliveries = Object.fromEntries(
    Object.entries(owner.deliveries ?? {}).map(([format, delivery]) => [
      format,
      structuredClone(delivery!),
    ]),
  ) as Partial<Record<QQDeliveryFormat, DeliveryState>>;
  if (owner.delivery && !Object.keys(deliveries).length) {
    deliveries[deliveryFormatOf(owner.delivery)] =
      structuredClone(owner.delivery);
  }
  return deliveries;
}

function putDelivery(
  owner: Pick<JobRecord | TrackRecord, "delivery" | "deliveries">,
  format: QQDeliveryFormat,
  delivery: DeliveryState,
): void {
  const next = deliveriesOf(owner);
  next[format] = structuredClone(delivery);
  owner.deliveries = next;
  owner.delivery = structuredClone(delivery);
}

function deliveryFormatOfRequest(request: CoverRequest): QQDeliveryFormat {
  return request.deliveryFormat ?? "voice";
}

function assertRequest(request: CoverRequest): void {
  if (!request.voiceId) throw new JobError("request", "缺少音色。");
  if (!["full", "clip", "voice"].includes(request.outputKind)) {
    throw new JobError("request", "成品类型无效。");
  }
  if (request.deliverToQQ && !request.qqTarget) {
    throw new JobError("request", "QQ 投递缺少原始私聊会话。");
  }
  if (
    request.deliveryFormat !== undefined &&
    !isQQDeliveryFormat(request.deliveryFormat)
  ) {
    throw new JobError("request", "QQ 投递格式无效。");
  }
}

function normalizeExecution(
  raw:
    | Pick<
        CoverExecution,
        | "backend"
        | "configId"
        | "externalJobId"
        | "submitState"
        | "resumeState"
        | "sourceSongId"
        | "sourceSha256"
      >
    | undefined,
): CoverExecution {
  if (!raw || (raw.backend !== "local" && raw.backend !== "external")) {
    return { backend: "local" };
  }
  if (raw.backend === "local") {
    return { backend: "local" };
  }
  const execution: CoverExecution = { backend: "external" };
  if (raw.configId !== undefined) {
    if (
      typeof raw.configId !== "string" ||
      !/^[A-Za-z0-9_-]{8,80}$/.test(raw.configId)
    ) {
      throw new JobError("routing", "外部引擎配置标识无效。");
    }
    execution.configId = raw.configId;
  }
  if (raw.externalJobId !== undefined) {
    if (
      typeof raw.externalJobId !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/.test(raw.externalJobId)
    ) {
      throw new JobError("routing", "外部任务标识无效。");
    }
    execution.externalJobId = raw.externalJobId;
  }
  if (raw.sourceSongId !== undefined) {
    if (
      typeof raw.sourceSongId !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9_-]{1,127}$/.test(raw.sourceSongId)
    ) {
      throw new JobError("routing", "外部任务原曲标识无效。");
    }
    execution.sourceSongId = raw.sourceSongId;
  }
  if (raw.sourceSha256 !== undefined) {
    if (
      typeof raw.sourceSha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(raw.sourceSha256)
    ) {
      throw new JobError("routing", "外部任务原曲摘要无效。");
    }
    execution.sourceSha256 = raw.sourceSha256;
  }
  if (raw.submitState !== undefined) {
    if (
      !["pending", "submitting", "submitted", "uncertain", "not_submitted"].includes(
        raw.submitState,
      )
    ) {
      throw new JobError("routing", "外部任务提交状态无效。");
    }
    execution.submitState = raw.submitState;
  } else {
    execution.submitState = "pending";
  }
  if (raw.resumeState !== undefined) {
    if (
      typeof raw.resumeState !== "string" ||
      !["poll", "download", "publish"].includes(raw.resumeState)
    ) {
      throw new JobError("routing", "外部任务恢复状态无效。");
    }
    execution.resumeState = raw.resumeState as ExternalResumeState;
  }
  return execution;
}

function executionOf(job: JobRecord): CoverExecution {
  return job.execution ?? job.request.execution ?? { backend: "local" };
}

// Only use destinations from authenticated QQ requests. A studio job has
// no recipient of its own, so its user must explicitly choose a conversation.
function playerRecipients(state: StateRoot, job: JobRecord) {
  const seen = new Set<string>();
  const choices: Array<{ jobId: string; label: string }> = [];
  for (const source of job.request.qqTarget ? [job] : state.jobs) {
    const target = source.request.qqTarget;
    if (!target || target.channel !== "qq" || !target.account || !target.sessionId ||
        !/^[1-9]\d{4,19}$/.test(target.sender) || target.peer !== `direct:${target.sender}`) continue;
    const key = JSON.stringify([target.account, target.sender]);
    if (seen.has(key)) continue;
    seen.add(key);
    choices.push({
      jobId: source.id,
      label: `${job.request.qqTarget ? "原点歌私聊" : "点歌好友"} · QQ 尾号 ${target.sender.slice(-3)}`,
    });
  }
  // Conflicting masks give the owner no way to tell these chats apart; require a
  // known original private request instead of offering indistinguishable choices.
  const counts = new Map<string, number>();
  for (const item of choices) counts.set(item.label, (counts.get(item.label) ?? 0) + 1);
  return choices.filter(item => counts.get(item.label) === 1);
}

function requestKey(request: CoverRequest): string {
  const copy = structuredClone(request);
  delete copy.execution;
  copy.deliveryFormat = copy.deliveryFormat ?? "voice";
  return JSON.stringify(copy);
}

function sameExecution(
  left: CoverExecution,
  right: CoverExecution,
): boolean {
  return left.backend === right.backend && left.configId === right.configId;
}

function externalSubmissionUncertain(job: JobRecord): boolean {
  const execution = executionOf(job);
  return (
    execution.backend === "external" &&
    execution.submitState === "uncertain" &&
    execution.externalJobId === undefined &&
    job.status === "failed" &&
    job.error?.code === "external_submission_uncertain"
  );
}

function externalKnownJob(job: JobRecord): boolean {
  const execution = executionOf(job);
  return (
    execution.backend === "external" &&
    execution.externalJobId !== undefined
  );
}

function externalResumePending(job: JobRecord): boolean {
  const execution = executionOf(job);
  return (
    externalKnownJob(job) &&
    execution.resumeState !== undefined &&
    job.status === "failed"
  );
}

function terminalRemoteFailure(code: string): boolean {
  return code === "external_job_failed" || code === "external_job_cancelled";
}

function setExecution(
  job: JobRecord,
  execution: CoverExecution,
): void {
  job.execution = structuredClone(execution);
  job.request.execution = structuredClone(execution);
}

function jobMustRetain(job: JobRecord): boolean {
  return (
    !["ready", "delivered", "failed", "cancelled"].includes(job.status) ||
    externalSubmissionUncertain(job) ||
    externalResumePending(job)
  );
}

/**
 * Persistent, single-GPU task queue. Jobs are committed before execution.
 * An interrupted delivery is never replayed automatically.
 */
export class JobQueue {
  readonly #repo: StateRepository;
  readonly #worker: CoverWorker;
  readonly #publisher: QQPublisher | undefined;
  readonly #experiences: ExperienceRecorder | undefined;
  readonly #logger: PluginLogger;
  readonly #lifetime: AbortSignal;
  readonly #router: CoverExecutionRouter | undefined;
  readonly #routeGuard: CoverExecutionRouteGuard | undefined;
  readonly #deliveryTimeoutMs: number;
  readonly #noticeTimeoutMs: number;
  readonly #controllers = new Map<string, { controller: AbortController; userCancelled: boolean }>();
  readonly #changed = new Set<() => void>();
  #running = false;
  #stopped = false;
  #wake: (() => void) | undefined;

  constructor(options: {
    repo: StateRepository;
    worker: CoverWorker;
    publisher?: QQPublisher;
    experiences?: ExperienceRecorder;
    logger: PluginLogger;
    lifetime: AbortSignal;
    router?: CoverExecutionRouter;
    routeGuard?: CoverExecutionRouteGuard;
    deliveryTimeoutMs?: number;
    noticeTimeoutMs?: number;
  }) {
    this.#repo = options.repo;
    this.#worker = options.worker;
    this.#publisher = options.publisher;
    this.#experiences = options.experiences;
    this.#logger = options.logger;
    this.#lifetime = options.lifetime;
    this.#router = options.router;
    this.#routeGuard = options.routeGuard;
    this.#deliveryTimeoutMs = timeoutOrDefault(
      options.deliveryTimeoutMs,
      DEFAULT_DELIVERY_TIMEOUT_MS,
    );
    this.#noticeTimeoutMs = timeoutOrDefault(
      options.noticeTimeoutMs,
      DEFAULT_NOTICE_TIMEOUT_MS,
    );
  }

  async recover(): Promise<void> {
    await this.#repo.update((state) => {
      for (const job of state.jobs) {
        const execution = executionOf(job);
        const external = execution.backend === "external";
        const timestamp = now();
        const deliveries = deliveriesOf(job);
        let interruptedSubmitting: DeliveryState | undefined;
        let recoveredPending = false;
        for (const [format, delivery] of Object.entries(deliveries) as Array<
          [QQDeliveryFormat, DeliveryState]
        >) {
          if (
            job.status === "delivering" &&
            delivery.state === "submitting"
          ) {
            const uncertain: DeliveryState = {
              ...delivery,
              state: "uncertain",
              error: "发送过程中宿主中断，结果未知；不会自动重发。",
              updatedAt: timestamp,
            };
            deliveries[format] = uncertain;
            interruptedSubmitting = uncertain;
          } else if (
            job.status === "ready" &&
            delivery.state === "pending"
          ) {
            deliveries[format] = {
              ...delivery,
              state: "not_sent",
              error: "宿主在提交 QQ 发送前退出；未自动重发。",
              updatedAt: timestamp,
            };
            recoveredPending = true;
          }
        }
        if (Object.keys(deliveries).length) job.deliveries = deliveries;
        if (external && execution.submitState === "submitting") {
          execution.submitState =
            execution.externalJobId === undefined ? "uncertain" : "submitted";
          job.execution = structuredClone(execution);
          job.request.execution = structuredClone(execution);
        }
        if (interruptedSubmitting) {
          job.delivery = structuredClone(interruptedSubmitting);
          job.status = "ready";
          job.stage = {
            name: "qq-unknown",
            label: "QQ 发送结果未知",
            progress: job.progress,
            completedAt: timestamp,
          };
          this.#syncTrackDelivery(state, job);
        } else if (recoveredPending) {
          job.delivery = Object.values(deliveries).find(
            (delivery) => delivery?.state === "not_sent",
          )!;
          this.#syncTrackDelivery(state, job);
        } else if (
          external &&
          (["queued", "resolving", "running", "exporting"].includes(
            job.status,
          ) ||
            externalResumePending(job))
        ) {
          if (job.cancelRequested && execution.externalJobId !== undefined) {
            // DELETE is idempotent, so a cancellation interrupted by a host
            // restart can be retried without touching the cover job itself.
            execution.submitState = "submitted";
            execution.resumeState ??= "poll";
            setExecution(job, execution);
            job.status = "queued";
            job.error = undefined;
            job.stage = {
              name: "external-cancel",
              label: "正在重试确认远端取消",
              progress: job.progress,
            };
          } else if (externalResumePending(job) && !job.cancelRequested) {
            execution.submitState = "submitted";
            setExecution(job, execution);
            job.status = "queued";
            job.error = undefined;
            job.stage = {
              name: "external-resume",
              label: "正在恢复并查询外部引擎任务",
              progress: Math.min(job.progress, 95),
            };
          } else if (execution.externalJobId !== undefined) {
            // The remote accepted the job and returned an ID. Re-enter the
            // queue only to resume polling/download, never to POST again.
            execution.submitState = "submitted";
            execution.resumeState ??= "poll";
            setExecution(job, execution);
            job.status = "queued";
            job.error = undefined;
            job.stage = {
              name: "external-resume",
              label: "正在恢复并查询外部引擎任务",
              progress: Math.min(job.progress, 95),
            };
          } else if (
            ["submitting", "uncertain", "submitted"].includes(
              execution.submitState ?? "",
            )
          ) {
            execution.submitState = "uncertain";
            setExecution(job, execution);
            job.status = "failed";
            job.error = {
              code: "external_submission_uncertain",
              message:
                "外部引擎可能已接收任务，但插件没有可靠任务 ID；不会自动重发。请查询服务账单或明确放弃后再提交。",
              retryable: false,
            };
            job.stage = {
              name: "external-unknown",
              label: "外部提交结果未知",
              progress: job.progress,
              completedAt: now(),
            };
          } else if (job.cancelRequested) {
            // The submission-state branches above run first: a cancellation
            // during POST can still produce a remote task, so it must remain
            // uncertain instead of becoming an unlocked ordinary cancel.
            job.status = "cancelled";
            job.error = {
              code: "cancelled",
              message: "用户已取消；宿主退出前尚未提交外部任务。",
              retryable: false,
            };
            job.stage = {
              name: "cancelled",
              label: "已取消",
              progress: job.progress,
              completedAt: now(),
            };
          } else {
            // No request was sent before the host stopped. Returning this
            // queued work to the pump is safe and does not duplicate a remote
            // submission.
            job.status = "queued";
            job.error = undefined;
            job.stage = {
              name: "queued",
              label: "等待重新进入外部引擎队列",
              progress: 0,
            };
            job.progress = 0;
          }
        } else if (
          ["resolving", "running", "exporting"].includes(job.status) ||
          (job.status === "delivering" && job.delivery?.state !== "submitting")
        ) {
          if (job.delivery?.state === "submitting") {
            job.delivery = {
              ...job.delivery,
              state: "uncertain",
              error: "发送状态不明确；不会自动重发。",
              updatedAt: now(),
            };
          }
          job.status = "failed";
          job.error = {
            code: "interrupted",
            message: "宿主上次退出时任务尚未完成，未自动重跑。",
            retryable: true,
          };
          job.stage = {
            name: "interrupted",
            label: "上次运行被中断",
            progress: job.progress,
            completedAt: now(),
          };
        }
        job.updatedAt = now();
      }
    });
  }

  start(): void {
    if (this.#running || this.#stopped) return;
    this.#running = true;
    this.#pump().catch((error) => {
      this.#logger.error("鲸鱼歌声任务队列意外停止", {
        code: error instanceof JobError ? error.code : "queue",
      });
    });
  }

  stop(): void {
    this.#stopped = true;
    this.#wake?.();
    for (const entry of this.#controllers.values()) {
      entry.controller.abort(new DOMException("插件正在停止", "AbortError"));
    }
  }

  async enqueue(request: CoverRequest): Promise<JobRecord> {
    assertRequest(request);
    const queued = this.#routeGuard
      ? await this.#routeGuard(() => this.#enqueueRouted(request))
      : await this.#enqueueRouted(request);
    this.#notify();
    return queued;
  }

  async #enqueueRouted(request: CoverRequest): Promise<JobRecord> {
    const timestamp = now();
    let routed: Pick<CoverExecution, "backend" | "configId"> | undefined;
    if (this.#router) {
      try {
        routed = await this.#router(structuredClone(request));
      } catch (error) {
        if (error instanceof JobError) throw error;
        const code =
          error &&
          typeof error === "object" &&
          "code" in error &&
          typeof error.code === "string" &&
          /^[a-z][a-z0-9_]{1,40}$/.test(error.code)
            ? error.code
            : "routing";
        throw new JobError(
          code,
          "无法读取外部引擎路由配置；不会静默回退本机执行。",
          false,
        );
      }
    }
    // Public/request data must not select its own execution backend. Only the
    // queue's host-owned router may choose external execution; legacy callers
    // without a router remain local.
    const execution = normalizeExecution(routed ?? { backend: "local" });
    const storedRequest: CoverRequest = {
      ...structuredClone(request),
      deliveryFormat: request.deliveryFormat ?? "voice",
      execution: structuredClone(execution),
    };
    const incomingKey = requestKey(storedRequest);
    const job: JobRecord = {
      id: randomUUID(),
      createdAt: timestamp,
      updatedAt: timestamp,
      status: "queued",
      progress: 0,
      stage: {
        name: "queued",
        label:
          execution.backend === "external"
            ? "等待外部引擎排队"
            : "等待显卡队列",
        progress: 0,
      },
      request: storedRequest,
      execution: structuredClone(execution),
      voiceId: request.voiceId,
      cancelRequested: false,
    };
    const queued = await this.#repo.update((state) => {
      const voice = state.voices.find(
        (entry) => entry.id === request.voiceId && entry.status === "ready",
      );
      if (!voice) throw new JobError("voice", "选择的声音尚未就绪。");
      const duplicate = state.jobs.find(
        (entry) =>
          (!["ready", "delivered", "failed", "cancelled"].includes(entry.status) ||
            externalSubmissionUncertain(entry) ||
            externalResumePending(entry)) &&
          (externalSubmissionUncertain(entry) ||
            !entry.cancelRequested ||
            (externalKnownJob(entry) &&
              !["ready", "delivered", "cancelled"].includes(entry.status))) &&
          requestKey(entry.request) === incomingKey &&
          sameExecution(executionOf(entry), execution),
      );
      if (duplicate) return structuredClone(duplicate);
      state.jobs.unshift(job);
      if (state.jobs.length > 250) {
        const protectedIndices = new Set<number>();
        for (const [index, entry] of state.jobs.entries()) {
          if (jobMustRetain(entry)) protectedIndices.add(index);
        }
        const terminalQuota = Math.max(0, 250 - protectedIndices.size);
        let keptTerminal = 0;
        state.jobs = state.jobs.filter((entry, index) => {
          if (protectedIndices.has(index)) return true;
          if (keptTerminal < terminalQuota) {
            keptTerminal += 1;
            return true;
          }
          return false;
        });
      }
      return structuredClone(job);
    });
    return queued;
  }

  async keepInPlayer(jobId: string): Promise<JobRecord> {
    // Publication sets trackId in this same serialized store. Never promise
    // suppression once the delivery path can have observed the finished track.
    const saved = await this.#repo.update((state) => {
      const job = state.jobs.find((entry) => entry.id === jobId);
      if (!job?.request.qqTarget) throw new JobError("not_found", "找不到这个点歌任务。");
      if (job.cancelRequested || job.status === "cancelled" || job.status === "failed") {
        throw new JobError("state", "任务已停止或失败，无法更改发送方式。");
      }
      if (!job.request.deliverToQQ) return structuredClone(job);
      if (job.trackId || !["queued", "resolving", "running", "exporting"].includes(job.status)) {
        throw new JobError("state", "歌曲已制作完成，无法再关闭本次自动发送或撤回已提交的消息。请查询点歌状态。");
      }
      job.request.deliverToQQ = false;
      job.updatedAt = now();
      return structuredClone(job);
    });
    this.#notify();
    return saved;
  }

  async cancel(jobId: string): Promise<JobRecord> {
    const job = await this.#repo.update((state) => {
      const target = state.jobs.find((entry) => entry.id === jobId);
      if (!target) throw new JobError("not_found", "找不到这个任务。");
      if (externalSubmissionUncertain(target)) {
        target.cancelRequested = true;
        target.status = "cancelled";
        target.error = {
          code: "external_submission_abandoned",
          message:
            "用户已明确放弃追踪；插件无法取得远端任务 ID，远端服务可能仍在处理，后续不会自动重发。",
          retryable: false,
        };
        target.stage = {
          name: "cancelled",
          label: "已放弃无法确认的外部提交",
          progress: target.progress,
          completedAt: now(),
        };
        target.updatedAt = now();
        return structuredClone(target);
      }
      const execution = executionOf(target);
      const knownRemote =
        externalKnownJob(target) && execution.externalJobId !== undefined;
      if (
        knownRemote &&
        (externalResumePending(target) || target.status === "queued")
      ) {
        target.cancelRequested = true;
        target.status = "queued";
        target.error = undefined;
        target.stage = {
          name: "external-cancel",
          label: "正在请求外部引擎取消任务",
          progress: target.progress,
        };
        target.updatedAt = now();
        return structuredClone(target);
      }
      if (["ready", "delivered", "failed", "cancelled"].includes(target.status)) {
        throw new JobError("state", "这个任务已经结束，不能取消。");
      }
      target.cancelRequested = true;
      target.updatedAt = now();
      if (target.status === "queued") {
        target.status = "cancelled";
        target.stage = {
          name: "cancelled",
          label: "已取消",
          progress: target.progress,
          completedAt: now(),
        };
      } else {
        target.stage = {
          ...target.stage,
          label: "正在取消当前步骤",
        };
      }
      return structuredClone(target);
    });
    const active = this.#controllers.get(jobId);
    if (active) {
      active.userCancelled = true;
      active.controller.abort(new DOMException("用户取消了任务", "AbortError"));
    }
    this.#wake?.();
    this.#notify();
    return job;
  }

  async resume(jobId: string): Promise<JobRecord> {
    const resumed = await this.#repo.update((state) => {
      const target = state.jobs.find((entry) => entry.id === jobId);
      if (!target) throw new JobError("not_found", "找不到这个任务。");
      if (!externalResumePending(target)) {
        throw new JobError(
          "state",
          "这个任务没有可恢复的外部任务编号，或已经结束。",
        );
      }
      if (target.cancelRequested) {
        throw new JobError(
          "state",
          "这个任务正在等待远端取消确认，不能重新开始查询。",
        );
      }
      target.status = "queued";
      target.error = undefined;
      target.progress = Math.min(target.progress, 95);
      target.stage = {
        name: "external-resume",
        label: "继续查询已有外部引擎任务",
        progress: target.progress,
      };
      target.updatedAt = now();
      return structuredClone(target);
    });
    this.#notify();
    return resumed;
  }

  async playerRecipients(trackId: string) {
    const state = await this.#repo.read();
    const job = state.jobs.find(entry => entry.trackId === trackId);
    if (!job || !state.tracks.some(track => track.id === trackId)) {
      throw new JobError("not_found", "找不到这首歌的原始任务。");
    }
    const choices = playerRecipients(state, job);
    if (!choices.length) throw new JobError("request", "请先在 QQ 私聊中点一次歌，建立可用的收件人。");
    return choices;
  }

  async retryDelivery(
    jobId: string,
    requestedFormat?: QQDeliveryFormat,
    playerRecipientJobId?: string,
  ): Promise<JobRecord> {
    const snapshot = await this.#repo.read();
    const job = snapshot.jobs.find((entry) => entry.id === jobId);
    if (!job) throw new JobError("not_found", "找不到这个任务。");
    if (requestedFormat !== undefined && !isQQDeliveryFormat(requestedFormat)) {
      throw new JobError("request", "QQ 投递格式无效。");
    }
    if (!this.#publisher) {
      throw new JobError("qq_unavailable", "没有可用的官方 QQ 服务。");
    }
    const manual = playerRecipientJobId !== undefined;
    if (manual) {
      if (requestedFormat !== "file" || !["ready","delivered"].includes(job.status) ||
          !playerRecipients(snapshot, job).some(choice => choice.jobId === playerRecipientJobId)) {
        throw new JobError("request", "收件人或成品状态已变化，请重新选择。");
      }
      // Use a transient copy. Never bind a local track to someone else's chat
      // or turn automatic delivery back on for a player-only request.
      const source = snapshot.jobs.find(entry => entry.id === playerRecipientJobId)!;
      job.request.qqTarget = structuredClone(source.request.qqTarget);
    } else if (!job.request.deliverToQQ || !job.request.qqTarget) {
      throw new JobError("request", "这个任务没有配置 QQ 投递。");
    }
    if (!job.trackId) throw new JobError("state", "成品尚未生成。");
    if (this.#controllers.has(jobId)) throw new JobError("busy", "这个任务正在发送。");
    const track = snapshot.tracks.find((entry) => entry.id === job.trackId);
    if (!track) throw new JobError("state", "找不到对应成品。");
    if (anyDeliveryUncertain(job) || anyDeliveryUncertain(track)) {
      throw new JobError(
        "delivery_unknown",
        "已有 QQ 投递结果未知；人工核对前禁止重发或改用其他格式。",
      );
    }
    const deliveries = deliveriesOf(job);
    const format =
      requestedFormat ??
      deliveryFormatOf(
        job.delivery,
        deliveryFormatOfRequest(job.request),
      );
    const existing = deliveries[format] ?? deliveriesOf(track)[format];
    if (
      existing &&
      !(manual ? ["not_sent", "not_requested"] : ["not_sent", "pending"]).includes(existing.state)
    ) {
      throw new JobError(
        existing.state === "sent" ? "delivery_sent" : "delivery_unknown",
        existing.state === "sent"
          ? "这项 QQ 投递已经确认发送；如需另一种形式，请选择另一项发送。"
          : "只有明确未发送的结果才可重试；结果未知时禁止重发。",
      );
    }
    if (format === "file") {
      const verified = await resolveTrustedMP3Delivery(
        track,
        QQ_FILE_SAFE_MAX_BYTES,
        snapshot.settings.directories.exports,
      );
      if (!verified.ok) throw new JobError("file", verified.error);
    }
    if (this.#controllers.has(jobId)) throw new JobError("busy", "这个任务正在发送。");
    const controller = new AbortController();
    this.#controllers.set(jobId, { controller, userCancelled: false });
    try {
      return await this.#deliver(
        jobId,
        track,
        manual ? job : undefined,
        format,
        true,
        playerRecipientJobId,
      );
    } finally {
      const current = this.#controllers.get(jobId);
      if (current?.controller === controller) this.#controllers.delete(jobId);
      this.#notify();
    }
  }

  onChanged(listener: () => void): () => void {
    this.#changed.add(listener);
    return () => this.#changed.delete(listener);
  }

  isBusy(jobId: string): boolean {
    return this.#controllers.has(jobId);
  }

  async #pump(): Promise<void> {
    while (!this.#stopped && !this.#lifetime.aborted) {
      const next = await this.#claimNext();
      if (!next) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1000);
          timer.unref?.();
          this.#wake = () => {
            clearTimeout(timer);
            this.#wake = undefined;
            resolve();
          };
        });
        this.#wake = undefined;
        continue;
      }
      await this.#execute(next);
    }
  }

  async #claimNext(): Promise<string | undefined> {
    return this.#repo.update((state) => {
      const inputUnknown = state.jobs.some(externalSubmissionUncertain);
      const externalCancellation = state.jobs
        .filter(
          (job) =>
            job.status === "queued" &&
            job.cancelRequested &&
            externalKnownJob(job),
        )
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt))[0];
      const queued =
        externalCancellation ??
        state.jobs
        .filter(
          (job) =>
            job.status === "queued" &&
            !job.cancelRequested &&
            (!inputUnknown || executionOf(job).backend === "local"),
        )
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt))[0];
      if (!queued) return undefined;
      queued.status = "resolving";
      const execution = executionOf(queued);
      queued.stage = {
        name: queued.cancelRequested ? "external-cancel" : "resolving",
        label:
          queued.cancelRequested
            ? "正在请求外部引擎取消任务"
            : execution.backend === "external"
            ? "正在准备外部引擎任务"
            : "正在寻找并检查歌曲",
        progress: queued.cancelRequested ? queued.progress : 1,
        startedAt: now(),
      };
      queued.updatedAt = now();
      return queued.id;
    });
  }

  async #execute(jobId: string): Promise<void> {
    const controller = new AbortController();
    const linked = AbortSignal.any(
      [controller.signal, this.#lifetime].filter(Boolean) as AbortSignal[],
    );
    const token = { controller, userCancelled: false };
    this.#controllers.set(jobId, token);
    let job: JobRecord | undefined;
    let cancellingExternal = false;
    try {
      job = (await this.#repo.read()).jobs.find((entry) => entry.id === jobId);
      if (!job) throw new JobError("not_found", "任务在执行前消失。");
      let lastProgress = job.progress;
      const progress: WorkerProgress = {
        signal: linked,
        isUserCancellation: () => token.userCancelled,
        stage: async (name, label, value, status = "running") => {
          if (linked.aborted) throw new DOMException("任务已取消", "AbortError");
          const bounded = Math.max(0, Math.min(99, Math.round(value)));
          if (bounded === lastProgress && name === job?.stage.name) return;
          lastProgress = bounded;
          await this.#repo.update((state) => {
            const target = state.jobs.find((entry) => entry.id === jobId);
            if (!target) return;
            target.status = status;
            target.progress = bounded;
            target.stage = {
              name,
              label,
              progress: bounded,
              startedAt: target.stage.name === name ? target.stage.startedAt : now(),
            };
            target.updatedAt = now();
          });
          this.#notify();
        },
      };
      cancellingExternal = job.cancelRequested && externalKnownJob(job);
      if (cancellingExternal) {
        if (!this.#worker.cancel) {
          throw new JobError(
            "external_cancel_unavailable",
            "当前执行器不支持取消外部任务。",
          );
        }
        await this.#worker.cancel(structuredClone(job), {
          ...progress,
          signal: this.#lifetime,
        });
        if (this.#lifetime.aborted) {
          throw new DOMException("宿主停止", "AbortError");
        }
        await this.#markExternalCancelled(jobId);
        return;
      }
      const result = await this.#worker.run(structuredClone(job), progress);
      if (linked.aborted) throw new DOMException("任务被取消", "AbortError");
      await this.#publishTrack(jobId, result.track);
      const refreshed = (await this.#repo.read()).jobs.find((entry) => entry.id === jobId);
      if (!refreshed) throw new JobError("not_found", "任务结果无法保存。");
      if (refreshed.request.deliverToQQ) {
        const format = deliveryFormatOfRequest(refreshed.request);
        const deliveryJob = await this.#markReadyDelivery(
          refreshed,
          result.track,
          format,
        );
        await this.#deliver(
          jobId,
          result.track,
          deliveryJob,
          format,
          false,
        );
      } else {
        await this.#recordExperience(
          refreshed,
          "succeeded",
          "完成了一次鲸鱼歌声翻唱并保存在本机成品库。",
        );
      }
    } catch (error) {
      const aborted = linked.aborted;
      if (this.#lifetime.aborted) {
        this.#logger.warn("宿主停止，任务保持中断状态", { jobId });
        return;
      }
      if (cancellingExternal) {
        await this.#fail(
          jobId,
          "external_cancel_unconfirmed",
          safeMessage(error),
          false,
        );
        return;
      }
      let latestJob: JobRecord | undefined;
      try {
        latestJob = (await this.#repo.read()).jobs.find(
          (entry) => entry.id === jobId,
        );
      } catch {
        latestJob = undefined;
      }
      const errorCode =
        error instanceof JobError ? error.code : "worker";
      if (
        latestJob &&
        externalKnownJob(latestJob) &&
        (token.userCancelled ||
          errorCode === "cancelled" ||
          errorCode === "external_cancel_unconfirmed")
      ) {
        // A cancellation raised anywhere before the controller's own DELETE
        // handler must still be confirmed remotely. DELETE is idempotent, so
        // retrying here cannot create another cover submission.
        const cancelProgress: WorkerProgress = {
          signal: this.#lifetime,
          isUserCancellation: () => true,
          stage: async () => undefined,
        };
        try {
          if (!this.#worker.cancel) {
            throw new JobError(
              "external_cancel_unavailable",
              "当前执行器不支持取消外部任务。",
            );
          }
          await this.#worker.cancel(structuredClone(latestJob), cancelProgress);
          if (this.#lifetime.aborted) return;
          await this.#markExternalCancelled(jobId);
        } catch (cancelError) {
          if (this.#lifetime.aborted) {
            this.#logger.warn("宿主在确认外部取消时停止", { jobId });
            return;
          }
          await this.#fail(
            jobId,
            "external_cancel_unconfirmed",
            safeMessage(cancelError),
            false,
          );
        }
        return;
      }
      const submissionUncertain =
        errorCode === "external_submission_uncertain";
      const cancelled =
        !submissionUncertain &&
        (token.userCancelled ||
          (error instanceof JobError
            ? error.code === "cancelled"
            : aborted && error instanceof DOMException));
      await this.#fail(
        jobId,
        cancelled
          ? "cancelled"
          : error instanceof JobError
            ? error.code
            : "worker",
        cancelled ? "任务已取消，临时文件已清理。" : safeMessage(error),
        error instanceof JobError ? error.retryable : true,
      );
    } finally {
      this.#controllers.delete(jobId);
      this.#notify();
    }
  }

  async #publishTrack(jobId: string, track: TrackRecord): Promise<void> {
    await this.#repo.update((state) => {
      const job = state.jobs.find((entry) => entry.id === jobId);
      if (!job) throw new JobError("not_found", "任务在保存成品前消失。");
      // The worker may have started before the user switched to player only.
      const result = structuredClone(track);
      if (!job.request.deliverToQQ && result.delivery.state === "pending") {
        putDelivery(result, deliveryFormatOf(result.delivery), {
          ...result.delivery, state: "not_requested", actionId: "not-requested", updatedAt: now(),
        });
      }
      const index = state.tracks.findIndex((entry) => entry.id === track.id);
      if (index >= 0) state.tracks[index] = result;
      else state.tracks.unshift(result);
      if (state.tracks.length > 1000) state.tracks.length = 1000;
      state.songs = state.songs.slice(0, 1000);
      const execution = executionOf(job);
      if (execution.backend === "external" && execution.resumeState !== undefined) {
        delete execution.resumeState;
        setExecution(job, execution);
      }
      job.trackId = track.id;
      job.status = "ready";
      job.progress = 100;
      job.stage = {
        name: "exported",
        label: "成品已生成",
        progress: 100,
        completedAt: now(),
      };
      job.updatedAt = now();
    });
    this.#notify();
  }

  async #markExternalCancelled(jobId: string): Promise<void> {
    await this.#repo.update((state) => {
      const job = state.jobs.find((entry) => entry.id === jobId);
      if (!job) throw new JobError("not_found", "找不到取消后的外部任务。");
      const execution = executionOf(job);
      if (execution.backend !== "external" || !execution.externalJobId) {
        throw new JobError(
          "state",
          "取消后的任务缺少远端编号，无法确认。",
        );
      }
      delete execution.resumeState;
      execution.submitState = "submitted";
      setExecution(job, execution);
      job.cancelRequested = true;
      job.status = "cancelled";
      job.error = {
        code: "external_cancelled",
        message: "外部引擎已确认取消该任务。",
        retryable: false,
      };
      job.stage = {
        name: "cancelled",
        label: "外部引擎任务已取消",
        progress: job.progress,
        completedAt: now(),
      };
      job.updatedAt = now();
    });
    this.#notify();
  }

  async #markReadyDelivery(
    job: JobRecord,
    track: TrackRecord,
    format: QQDeliveryFormat,
  ): Promise<JobRecord> {
    const currentState = await this.#repo.read();
    if (format === "file") {
      const verified = await resolveTrustedMP3Delivery(
        track,
        QQ_FILE_SAFE_MAX_BYTES,
        currentState.settings.directories.exports,
      );
      if (!verified.ok) throw new JobError("file", verified.error);
    }
    return this.#repo.update((state) => {
      const target = state.jobs.find((entry) => entry.id === job.id);
      if (!target) throw new JobError("not_found", "找不到待发送任务。");
      const delivery = newDelivery(
        job.id,
        track,
        format,
        0,
        state.settings.directories.exports,
      );
      putDelivery(target, format, delivery);
      target.updatedAt = now();
      const savedTrack = state.tracks.find((entry) => entry.id === track.id);
      if (!savedTrack) {
        throw new JobError("state", "对应成品已经删除，不能继续发送。");
      }
      putDelivery(savedTrack, format, delivery);
      target.deliveries = deliveriesOf(savedTrack);
      target.delivery = structuredClone(delivery);
      return structuredClone(target);
    });
  }

  async #deliver(
    jobId: string,
    track: TrackRecord,
    provided?: JobRecord,
    format: QQDeliveryFormat = "voice",
    retry = false,
    playerRecipientJobId?: string,
  ): Promise<JobRecord> {
    if (!this.#publisher) {
      throw new JobError("qq_unavailable", "官方 QQ 投递服务不可用。");
    }
    const currentState = await this.#repo.read();
    const job =
      provided ?? currentState.jobs.find((entry) => entry.id === jobId);
    if (!job) throw new JobError("not_found", "找不到待发送任务。");
    if (!currentState.tracks.some((entry) => entry.id === track.id)) {
      throw new JobError("state", "对应成品已经删除，不能继续发送。");
    }
    if (!job.request.qqTarget) throw new JobError("request", "缺少原始 QQ 私聊会话。");
    const trustedExportRoot =
      format === "file" ? currentState.settings.directories.exports : undefined;
    if (format === "file") {
      const verified = await resolveTrustedMP3Delivery(
        track,
        QQ_FILE_SAFE_MAX_BYTES,
        trustedExportRoot,
      );
      if (!verified.ok) throw new JobError("file", verified.error);
    }
    let controller: AbortController | undefined;
    if (!this.#controllers.has(jobId)) {
      controller = new AbortController();
      this.#controllers.set(jobId, { controller, userCancelled: false });
    }
    const signal = AbortSignal.any(
      [
        controller?.signal,
        this.#controllers.get(jobId)?.controller.signal,
        this.#lifetime,
      ].filter(Boolean) as AbortSignal[],
    );
    const sendSignal = AbortSignal.any([
      signal,
      AbortSignal.timeout(this.#deliveryTimeoutMs),
    ]);
    const existing = deliveriesOf(job)[format];
    const previousAttempt = existing?.attempt ?? 0;
    const attempt =
      format === "file" && retry && existing?.state === "not_sent"
        ? previousAttempt + 1
        : previousAttempt;
    const base =
      existing && existing.state !== "not_sent" && existing.state !== "not_requested"
        ? existing
        : existing
          ? { ...existing, actionId: actionId(jobId, format, attempt), format }
          : newDelivery(
              jobId,
              track,
              format,
              attempt,
              trustedExportRoot,
            );
    const delivery: DeliveryState = {
      ...base,
      state: "submitting",
      actionId:
        format === "file"
          ? actionId(jobId, "file", attempt)
          : base.actionId,
      format,
      ...(format === "file"
        ? {
            attempt,
            fileSha256: track.mp3Sha256!,
            fileSizeBytes: track.mp3SizeBytes!,
          }
        : {}),
      error: undefined,
      updatedAt: now(),
    } as DeliveryState;
    delete delivery.messageId;
    delete delivery.notice;
    await this.#repo.update((state) => {
      const target = state.jobs.find((entry) => entry.id === jobId);
      if (!target) throw new JobError("not_found", "找不到待发送任务。");
      if (playerRecipientJobId !== undefined) {
        const saved = state.tracks.find(entry => entry.id === target.trackId);
        if (!saved || saved.id !== track.id || !["ready","delivered"].includes(target.status) ||
            !playerRecipients(state, target).some(choice => choice.jobId === playerRecipientJobId) ||
            anyDeliveryUncertain(target) || anyDeliveryUncertain(saved) ||
            [target, saved].some(owner => {
              const current = deliveriesOf(owner)[format];
              return current && !["not_requested", "not_sent"].includes(current.state);
            })) throw new JobError("state", "成品状态已变化，请刷新后确认，未重复发送。");
      } else if (!target.request.deliverToQQ) {
        throw new JobError("request", "这首歌仅保存到播放器。");
      }
      target.status = "delivering";
      putDelivery(target, format, delivery);
      target.stage = {
        name: format === "file" ? "qq-file-delivery" : "qq-voice-delivery",
        label: format === "file" ? "正在发送 QQ 音频文件" : "正在发送 QQ 语音条",
        progress: 100,
        startedAt: now(),
      };
      target.updatedAt = now();
      this.#syncTrackDelivery(state, target);
    });
    this.#notify();

    let result: QQPublisherResult;
    try {
      result = await waitForAbort(
        this.#publisher.sendJobResult(
          structuredClone(job),
          structuredClone(track),
          structuredClone(delivery),
          sendSignal,
          {
            retry: format === "voice" ? retry : false,
            ...(format === "file" ? { trustedExportRoot } : {}),
          },
        ),
        sendSignal,
      );
    } catch (error) {
      const aborted = signal.aborted;
      result = {
        state: "uncertain",
        error: aborted
          ? "QQ 发送调用被取消或宿主停止，结果未知，禁止自动重发。"
          : "QQ 发送超时或异常结束，结果未知，禁止自动重发。",
      };
    }
    const finalDelivery: DeliveryState = {
      ...delivery,
      state: result.state === "cancelled" ? "not_sent" : result.state,
      updatedAt: now(),
    };
    delete finalDelivery.notice;
    if (result.messageId) finalDelivery.messageId = result.messageId;
    if (result.error) finalDelivery.error = sanitiseDeliveryError(result.error);
    const finalJob = await this.#repo.update((state) => {
      const target = state.jobs.find((entry) => entry.id === jobId);
      if (!target) throw new JobError("not_found", "发送回执找不到任务。");
      putDelivery(target, format, finalDelivery);
      target.status = result.state === "sent" ? "delivered" : "ready";
      const kind = format === "file" ? "音频文件" : "语音条";
      target.stage = {
        name:
          result.state === "sent"
            ? format === "file"
              ? "qq-file-sent"
              : "qq-voice-sent"
            : `qq-${format}-${result.state}`,
        label:
          result.state === "sent"
            ? `QQ ${kind}已确认发送`
            : result.state === "uncertain"
              ? `QQ ${kind}发送结果未知`
              : `QQ ${kind}尚未发送`,
        progress: 100,
        completedAt: now(),
      };
      target.updatedAt = now();
      this.#syncTrackDelivery(state, target);
      return structuredClone(target);
    });
    // Persist the authoritative media receipt before any best-effort text
    // notification starts. A slow or stuck sendText call cannot leave an
    // already-confirmed voice/file delivery in "submitting".
    this.#notify();
    if (playerRecipientJobId !== undefined) return finalJob;
    let completedJob = finalJob;
    if (
      this.#publisher.notifyDelivery &&
      (result.state === "sent" ||
        (result.state === "not_sent" && Boolean(finalDelivery.error)))
    ) {
      const withNotice = await this.#deliverNotice(
        finalJob,
        track,
        format,
        finalDelivery,
        {
          sent: result.state === "sent",
          ...(finalDelivery.error ? { error: finalDelivery.error } : {}),
        },
        signal,
      );
      if (withNotice) completedJob = withNotice;
    }
    await this.#recordExperience(
      completedJob,
      result.state === "sent" ? "succeeded" : "failed",
      result.state === "sent"
        ? `完成鲸鱼歌声成品，并通过官方 QQ 接口确认发送${format === "file" ? "音频文件" : "语音条"}到原私聊。`
        : `鲸鱼歌声成品已保存在本机，但 QQ 投递状态为 ${result.state}。`,
    );
    this.#notify();
    return completedJob;
  }

  async #deliverNotice(
    job: JobRecord,
    track: TrackRecord,
    format: QQDeliveryFormat,
    delivery: DeliveryState,
    outcome: QQDeliveryNoticeOutcome,
    signal: AbortSignal,
  ): Promise<JobRecord | undefined> {
    const notify = this.#publisher?.notifyDelivery;
    if (!notify) return undefined;
    const noticeSignal = AbortSignal.any([
      signal,
      AbortSignal.timeout(this.#noticeTimeoutMs),
    ]);
    const action = delivery.actionId;
    try {
      if (noticeSignal.aborted) {
        return await this.#setDeliveryNotice(job.id, format, action, {
          state: "not_sent",
        });
      }
      await this.#setDeliveryNotice(job.id, format, action, {
        state: "uncertain",
      });
    } catch (error) {
      this.#logger.warn("鲸鱼歌声 QQ 通知状态无法保存，已跳过补发说明", {
        jobId: job.id,
        error: error instanceof Error ? error.name : "unknown",
      });
      return undefined;
    }
    this.#notify();

    let notice: QQDeliveryNoticeResult;
    let started = false;
    try {
      const pending = Promise.resolve().then(() => {
        started = true;
        return notify.call(
          this.#publisher,
          structuredClone(job),
          structuredClone(track),
          format,
          outcome,
          noticeSignal,
        );
      });
      const result = await waitForAbort(pending, noticeSignal);
      notice =
        result?.state === "sent" || result?.state === "not_sent"
          ? result
          : { state: "uncertain" };
    } catch {
      notice = { state: started ? "uncertain" : "not_sent" };
    }
    const messageId =
      typeof notice.messageId === "string" && notice.messageId.trim()
        ? notice.messageId.trim()
        : undefined;
    try {
      return await this.#setDeliveryNotice(job.id, format, action, {
        state: notice.state,
        ...(messageId ? { messageId } : {}),
      });
    } catch (error) {
      this.#logger.warn("鲸鱼歌声 QQ 通知回执保存失败", {
        jobId: job.id,
        error: error instanceof Error ? error.name : "unknown",
      });
      return undefined;
    }
  }

  async #setDeliveryNotice(
    jobId: string,
    format: QQDeliveryFormat,
    action: string,
    notice: NonNullable<DeliveryState["notice"]>,
  ): Promise<JobRecord | undefined> {
    return this.#repo.update((state) => {
      const target = state.jobs.find((entry) => entry.id === jobId);
      const current = target?.deliveries?.[format];
      if (!target || !current || current.actionId !== action) return undefined;
      current.notice = structuredClone(notice);
      if (target.delivery?.actionId === action) {
        target.delivery.notice = structuredClone(notice);
      }
      target.updatedAt = now();
      this.#syncTrackDelivery(state, target);
      return structuredClone(target);
    });
  }

  async #fail(
    jobId: string,
    code: string,
    message: string,
    retryable: boolean,
  ): Promise<void> {
    const storedMessage = Array.from(message.replace(/[\u0000-\u001f\u007f]/g, " ").trim())
      .slice(0, 300)
      .join("");
    const final = await this.#repo.update((state) => {
      const job = state.jobs.find((entry) => entry.id === jobId);
      if (!job) return undefined;
      const execution = executionOf(job);
      const knownRemote = externalKnownJob(job);
      let failureCode = code;
      if (
        knownRemote &&
        (failureCode === "cancelled" ||
          failureCode === "external_cancel_unconfirmed")
      ) {
        failureCode = "external_cancel_unconfirmed";
        job.cancelRequested = true;
      }
      const terminal =
        failureCode === "cancelled" || terminalRemoteFailure(failureCode);
      if (knownRemote && terminal) {
        delete execution.resumeState;
        setExecution(job, execution);
      } else if (knownRemote) {
        if (!execution.resumeState) {
          execution.resumeState =
            job.stage.name === "external-export" ? "download" : "poll";
        }
        setExecution(job, execution);
      }
      const pendingExternal =
        knownRemote &&
        !terminal &&
        execution.resumeState !== undefined;
      job.status = failureCode === "cancelled" ? "cancelled" : "failed";
      job.error = {
        code: failureCode,
        message: storedMessage,
        retryable: pendingExternal ? false : retryable,
      };
      const pendingLabel =
        execution.resumeState === "download"
          ? "等待重新下载并校验外部成品"
          : execution.resumeState === "publish"
            ? "等待重新保存外部成品"
            : "外部任务待继续查询";
      job.stage = {
        name: pendingExternal ? "external-resume" : job.status,
        label:
          job.status === "cancelled"
            ? "已取消"
            : pendingExternal
              ? job.cancelRequested
                ? "远端取消尚未确认"
                : pendingLabel
              : "任务失败",
        progress: job.progress,
        completedAt: now(),
      };
      job.updatedAt = now();
      return structuredClone(job);
    });
    if (final) {
      const finalCode = final.error?.code ?? code;
      if (
        final.status === "failed" &&
        final.execution?.resumeState !== undefined
      ) {
        this.#notify();
        return;
      }
      if (
        final.request.deliverToQQ &&
        final.request.qqTarget &&
        this.#publisher?.notifyFailure &&
        finalCode !== "cancelled"
      ) {
        try {
          await this.#publisher.notifyFailure(
            final,
            storedMessage,
            AbortSignal.any([this.#lifetime, AbortSignal.timeout(15_000)]),
          );
        } catch {
          this.#logger.warn("鲸鱼歌声失败消息未发送到 QQ", { jobId });
        }
      }
      await this.#recordExperience(
        final,
        finalCode === "cancelled" ? "denied" : "failed",
        `鲸鱼歌声任务${final.status === "cancelled" ? "已取消" : `失败（${finalCode}）`}。`,
      );
    }
  }

  async #recordExperience(
    job: JobRecord,
    outcome: "succeeded" | "failed" | "denied",
    text: string,
  ): Promise<void> {
    const sessionId = job.request.qqTarget?.sessionId;
    if (!sessionId || job.experienceRecorded || !this.#experiences) return;
    await this.#repo.update((state) => {
      const target = state.jobs.find((entry) => entry.id === job.id);
      if (target) {
        target.experienceRecorded = true;
        target.updatedAt = now();
      }
    });
    try {
      await this.#experiences.record(sessionId, job.id, outcome, text, now());
    } catch {
      this.#logger.warn("鲸鱼歌声经历记录失败", { jobId: job.id });
    }
  }

  #syncTrackDelivery(state: StateRoot, job: JobRecord): void {
    const track = state.tracks.find((entry) => entry.id === job.trackId);
    if (!track) return;
    if (job.deliveries) {
      track.deliveries = structuredClone(job.deliveries);
    }
    if (job.delivery) track.delivery = structuredClone(job.delivery);
  }

  #notify(): void {
    for (const listener of this.#changed) {
      try {
        listener();
      } catch {
        // UI refresh is best effort; persisted state is authoritative.
      }
    }
    this.#wake?.();
  }
}

function safeMessage(error: unknown): string {
  if (error instanceof JobError) return error.message;
  if (error instanceof Error && error.name === "AbortError") return "任务已取消。";
  return "任务执行失败，请查看脱敏诊断。";
}

export { newDelivery as createPendingDelivery, actionId as deliveryActionId };

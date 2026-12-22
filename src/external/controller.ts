/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { singingEffects, type SingingEffects } from "../audio/effects.ts";
import { createHash } from "node:crypto";
import { basename, join, resolve } from "node:path";
import { mkdir, rm, stat } from "node:fs/promises";
import type { PluginLogger } from "whalelife";
import type { VoiceChoice, AudioSelection } from "../audio/types.ts";
import { planVoiceDelivery } from "../audio/wav.ts";
import { removeStaleBuiltinMount } from "../core/model.ts";
import type {
  CoverExecution,
  CoverRequest,
  ExternalResumeState,
  PluginSettings,
  StateRoot,
} from "../core/model.ts";
import type { StateRepository } from "../core/store.ts";
import {
  publishExternalAudioAtomically,
  verifyMp3Artifact,
  verifyWavArtifact,
  type PublishedExternalAudio,
  type VerifiedExternalArtifact,
} from "./artifacts.ts";
import { ExternalEngineError, externalErrorDetail } from "./errors.ts";
import {
  artifactFromResponseHeaders,
  parseExternalHealth,
  parseExternalJobId,
  parseExternalJobStatus,
  parseExternalTrainingJobStatus,
  parseExternalMountedVoices,
} from "./protocol.ts";
import { ExternalEngineConfigRepository } from "./repository.ts";
import {
  ExternalHttpTransport,
  type ExternalEngineTransport,
  type MultipartPart,
} from "./transport.ts";
import {
  EXTERNAL_ENGINE_PROTOCOL,
  type ExternalArtifactDescriptor,
  type ExternalEngineActionAdapter,
  type ExternalEngineConfig,
  type ExternalEngineHealth,
  type ExternalEnginePublicState,
  type ExternalMountedVoice,
  type HttpsUpgradeInput,
} from "./types.ts";
import { validateExternalEngineUrl } from "./url.ts";

export type ExternalCoverSelection =
  | AudioSelection
  | { kind: "clip"; startSec: null; durationSec: number };

export interface ExternalCoverExecutionInput {
  jobId: string;
  configId?: string;
  /** A persisted remote ID resumes polling/download without another POST. */
  externalJobId?: string;
  sourceSongId?: string;
  request: CoverRequest;
  sourcePath: string;
  sourceName: string;
  sourceMime: string;
  sourceSha256: string;
  sourceDurationSec?: number;
  selection: ExternalCoverSelection;
  voice: VoiceChoice | {
    resumeOnly: true;
    kind: VoiceChoice["kind"];
    id: string;
    name: string;
    fingerprint?: string;
  };
  settings: PluginSettings;
  exportsDir: string;
  workDir: string;
  maxResultBytes: number;
}

export interface ExternalCoverExecutionOutput {
  audio: PublishedExternalAudio;
  recipe: Record<string, unknown>;
  recipeHash: string;
}

export interface ExternalCoverProgress {
  validateDuration?(seconds: number): void;
  readonly signal: AbortSignal;
  stage(
    name: string,
    label: string,
    progress: number,
    status?: "queued" | "resolving" | "running" | "exporting",
  ): Promise<void>;
  isUserCancellation?(): boolean;
}

export interface ExternalTrainingRoute {
  backend: "local" | "external";
  ready: boolean;
  configId?: string;
  health?: ExternalEngineHealth;
  reasonCode?: string;
}

export interface ExternalEngineActivity {
  busy(): Promise<boolean>;
  hasUnknownSubmission(): Promise<boolean>;
  migrationJobs?(): Array<{ configId: string; externalJobId?: string }>;
}

interface InternalInspection {
  state: ExternalEnginePublicState;
  health?: ExternalEngineHealth;
  error?: ExternalEngineError;
}

interface CacheEntry extends InternalInspection {
  configId: string;
  url: string;
  checkedAtMs: number;
}

const ACTIVE_STATUSES = new Set<StateRoot["jobs"][number]["status"]>([
  "queued",
  "resolving",
  "running",
  "exporting",
  "delivering",
]);

const SAFE_STAGE_LABELS: Record<string, string> = {
  upload: "上传原曲与音色",
  queued: "外部引擎排队",
  loading: "加载原曲与音色",
  separate: "分离人声与伴奏",
  harmony: "处理主唱与和声",
  convert: "转换所选音色",
  synthesize: "转换所选音色",
  mix: "混合主唱与伴奏",
  postprocess: "处理音频",
  encode: "导出音频",
  export: "导出音频",
};

function publicClone(state: ExternalEnginePublicState): ExternalEnginePublicState {
  return structuredClone(state);
}

export function unconfiguredExternalState(busy = false): ExternalEnginePublicState {
  return {
    configured: false,
    effectiveBackend: "local",
    readyForCover: false,
    readyForTraining: false,
    trainingBackend: "local",
    status: "unconfigured",
    mode: null,
    detail: "尚未配置外部翻唱引擎。",
    busy,
    capabilities: { cover: false, training: false },
  };
}

function quotaState(
  configured: boolean,
  mode: ExternalEnginePublicState["mode"],
  detail: string,
  reasonCode: string,
  checkedAt: string,
  busy: boolean,
): ExternalEnginePublicState {
  return {
    configured,
    effectiveBackend: configured ? "external" : "local",
    readyForCover: false,
    readyForTraining: false,
    trainingBackend: configured ? "external" : "local",
    status: "error",
    mode,
    detail,
    reasonCode,
    checkedAt,
    busy,
    capabilities: { cover: false, training: false },
  };
}

function unknownSubmissionState(
  state: ExternalEnginePublicState,
): ExternalEnginePublicState {
  return {
    ...state,
    configured: true,
    effectiveBackend: "external",
    readyForCover: false,
    readyForTraining: false,
    trainingBackend: "external",
    status: "error",
    detail:
      "上一次外部提交的结果尚未确认；请在任务中心明确取消/放弃，或等待已知任务 ID 的恢复查询完成。",
    reasonCode: "submission_uncertain",
    busy: true,
    capabilities: {
      cover: false,
      training: false,
    },
  };
}

function executionOf(job: StateRoot["jobs"][number]): CoverExecution {
  return job.execution ?? job.request.execution ?? { backend: "local" };
}

function externalJobBusy(job: StateRoot["jobs"][number]): boolean {
  const execution = executionOf(job);
  return (
    execution.backend === "external" &&
    (ACTIVE_STATUSES.has(job.status) ||
      (execution.resumeState !== undefined && job.status === "failed") ||
      (execution.submitState === "uncertain" &&
        execution.externalJobId === undefined &&
        job.status === "failed" &&
        job.error?.code === "external_submission_uncertain"))
  );
}

function terminalRemoteResult(error: unknown): boolean {
  return (
    error instanceof ExternalEngineError &&
    (error.code === "job_failed" || error.code === "job_cancelled")
  );
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new ExternalEngineError("request_cancelled"));
  }
  return new Promise<void>((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolvePromise();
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

function safeStageLabel(stage: string | undefined, status: string): string {
  if (stage && SAFE_STAGE_LABELS[stage.toLowerCase()]) {
    return SAFE_STAGE_LABELS[stage.toLowerCase()]!;
  }
  return status === "queued" ? "外部引擎排队" : "外部引擎处理中";
}

function mapProgress(status: string, progress: number): number {
  if (status === "queued") return Math.max(5, Math.round(8 + progress * 0.12));
  return Math.max(10, Math.round(12 + progress * 0.74));
}

function sameDescriptor(
  declared: ExternalArtifactDescriptor,
  observed: ExternalArtifactDescriptor,
): boolean {
  return (
    declared.sizeBytes === observed.sizeBytes &&
    declared.sha256 === observed.sha256 &&
    (declared.durationSec === undefined ||
      observed.durationSec === undefined ||
      Math.abs(declared.durationSec - observed.durationSec) < 0.001)
  );
}

function cleanFilename(value: string, fallback: string): string {
  const name = basename(value)
    .replace(/[\u0000-\u001f\u007f"\\]/g, "_")
    .trim()
    .slice(0, 120);
  return name || fallback;
}

function mimeForSource(name: string): string {
  const extension = name.split(".").at(-1)?.toLowerCase();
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
  )[extension ?? ""] ?? "application/octet-stream";
}

/**
 * Owns external-engine configuration, health, routing snapshots and one cover
 * execution. Public objects never contain tokens, raw server errors or remote
 * host paths.
 */
export class ExternalEngineController implements ExternalEngineActionAdapter {
  readonly #repo: StateRepository;
  readonly #configs: ExternalEngineConfigRepository;
  readonly #transport: ExternalEngineTransport;
  readonly #logger: PluginLogger | undefined;
  readonly #now: () => string;
  readonly #pollIntervalMs: number;
  readonly #retryAttempts: number;
  readonly #pollTimeoutMs: number;
  readonly #cacheTtlMs: number;
  readonly #healthTimeoutMs: number;
  #cache: CacheEntry | undefined;
  #configRevision = 0;
  #mutationTail: Promise<unknown> = Promise.resolve();
  #operations = 0;
  #activity: ExternalEngineActivity | undefined;

  constructor(options: {
    repo: StateRepository;
    configs?: ExternalEngineConfigRepository;
    configAccess?: ConstructorParameters<typeof ExternalEngineConfigRepository>[0];
    transport?: ExternalEngineTransport;
    logger?: PluginLogger;
    now?: () => string;
    pollIntervalMs?: number;
    retryAttempts?: number;
    pollTimeoutMs?: number;
    cacheTtlMs?: number;
    healthTimeoutMs?: number;
  }) {
    this.#repo = options.repo;
    if (!options.configs && !options.configAccess) {
      throw new Error("ExternalEngineController requires configs or configAccess.");
    }
    this.#configs =
      options.configs ??
      new ExternalEngineConfigRepository(options.configAccess!);
    this.#transport = options.transport ?? new ExternalHttpTransport();
    this.#logger = options.logger;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#pollIntervalMs = options.pollIntervalMs ?? 500;
    this.#retryAttempts = Math.max(1, Math.floor(options.retryAttempts ?? 5));
    this.#pollTimeoutMs = options.pollTimeoutMs ?? 2 * 60 * 60_000;
    this.#cacheTtlMs = options.cacheTtlMs ?? 15_000;
    this.#healthTimeoutMs = options.healthTimeoutMs ?? 8_000;
  }

  async state(signal?: AbortSignal): Promise<ExternalEnginePublicState> {
    return (await this.#readStatus(signal)).engine;
  }

  async stateWithSnapshot(signal?: AbortSignal): Promise<{ engine: ExternalEnginePublicState; state: StateRoot }> {
    // Probe without blocking configuration changes. Only pair the result
    // with a voice snapshot if no change committed during the probe.
    for (let attempt = 0; attempt < 2; attempt++) {
      const revision = this.#configRevision;
      const { engine, configId } = await this.#readStatus(signal);
      const snapshot = await this.#serialize(async () => {
        this.#assertSignal(signal);
        if (revision !== this.#configRevision) return;
        const state = engine.reasonCode === "config_invalid"
          ? await this.#repo.read()
          : await this.#discardStaleMount(configId);
        return { engine, state };
      });
      if (snapshot) return snapshot;
    }
    throw new ExternalEngineError("config_changed");
  }

  async #readStatus(signal?: AbortSignal): Promise<{ engine: ExternalEnginePublicState; configId?: string }> {
    const busy = await this.#busy();
    const unknownSubmission = await this.#hasUnknownSubmission();
    let config: ExternalEngineConfig | null;
    try {
      config = await this.#configs.readForInspection();
    } catch (error) {
      const checkedAt = this.#now();
      const detail =
        error instanceof ExternalEngineError
          ? externalErrorDetail(error.code)
          : externalErrorDetail("config_invalid");
      return { engine: quotaState(true, null, detail, "config_invalid", checkedAt, busy) };
    }
    if (!config) {
      this.#cache = undefined;
      const unconfigured = unconfiguredExternalState(busy);
      return { engine: unknownSubmission ? unknownSubmissionState(unconfigured) : unconfigured };
    }
    const inspected = await this.#inspectConfig(config, false, signal);
    const current = {
      ...publicClone(inspected.state),
      busy: await this.#busy(),
    };
    return { engine: unknownSubmission ? unknownSubmissionState(current) : current, configId: config.id };
  }

  async mountedVoices(signal?: AbortSignal): Promise<ExternalMountedVoice[]> {
    return this.withMountedVoices(async (voices) => voices, signal);
  }

  async withMountedVoices<T>(
    apply: (voices: ExternalMountedVoice[], configId: string) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const config = await this.#configForExecution();
    const timeout = AbortSignal.timeout(15_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await this.#transport.getJson(config, "/v1/voices", {
      signal: requestSignal,
      timeoutMs: 15_000,
    });
    const voices = parseExternalMountedVoices(response.value);
    // A slow network request must not block switching engines. Only commit its
    // result under the same guard as save, clear and cover routing.
    return this.#mutate(async () => {
      this.#assertSignal(signal);
      const current = await this.#configForExecution(config.id);
      if (current.url !== config.url) throw new ExternalEngineError("config_changed");
      return apply(voices, config.id);
    });
  }

  async reconcileMountedVoice(): Promise<void> {
    return this.#mutate(async () => {
      const config = await this.#configs.readForInspection().catch(() => undefined);
      if (config !== undefined) await this.#discardStaleMount(config?.id);
    });
  }

  async #discardStaleMount(configId?: string): Promise<StateRoot> {
    const snapshot = await this.#repo.read();
    if (!removeStaleBuiltinMount(snapshot, configId)) return snapshot;
    await this.#repo.update((state) => {
      removeStaleBuiltinMount(state, configId, this.#now());
    });
    return this.#repo.read();
  }

  #configChanged(): void {
    this.#configRevision++;
    this.#cache = undefined;
  }

  async upgradeToHttps(input: HttpsUpgradeInput, signal?: AbortSignal): Promise<void> {
    await this.#mutate(async () => {
      this.#assertSignal(signal);
      if (await this.#hasUnknownSubmission()) throw new ExternalEngineError("config_busy");
      const covers = (await this.#repo.read()).jobs.filter(externalJobBusy).map(executionOf);
      if (this.#activity && !this.#activity.migrationJobs && await this.#activity.busy()) {
        throw new ExternalEngineError("config_busy");
      }
      const training = this.#activity?.migrationJobs?.() ?? [];
      const jobs = [
        ...covers.map((job) => ({ ...job, kind: "cover" as const })),
        ...training.map((job) => ({ ...job, kind: "training" as const })),
      ];
      if (!jobs.length) throw new ExternalEngineError("upgrade_invalid");
      await this.#configs.upgradeToHttps(input, async (candidate) => {
        if (
          this.#cache?.url !== input.sourceUrl || this.#cache.configId !== candidate.id ||
          this.#cache.error?.code !== "address_blocked"
        ) throw new ExternalEngineError("upgrade_invalid");
        if (jobs.some((job) => job.configId !== candidate.id || !job.externalJobId)) {
          throw new ExternalEngineError("config_busy");
        }
        const options = { signal, timeoutMs: this.#healthTimeoutMs };
        const health = parseExternalHealth(
          (await this.#transport.getJson(candidate, "/v1/health", options)).value,
        );
        for (const job of jobs) {
          this.#assertSignal(signal);
          if (!health.capabilities[job.kind]) throw new ExternalEngineError("unsupported");
          const id = job.externalJobId!;
          const path = `/v1/${job.kind}-jobs/${encodeURIComponent(id)}`;
          const { value } = await this.#transport.getJson(candidate, path, options);
          const status = job.kind === "cover" ? parseExternalJobStatus(value) : parseExternalTrainingJobStatus(value);
          if (status.id !== id) throw new ExternalEngineError("upgrade_unverified");
        }
        this.#assertSignal(signal);
      });
      this.#configChanged();
      await this.#discardStaleMount();
    });
  }

  async save(
    input: { url: string; token?: string; clearToken?: boolean },
    signal?: AbortSignal,
  ): Promise<ExternalEnginePublicState> {
    return this.#mutate(async () => {
      this.#assertSignal(signal);
      await this.#assertNoActiveExternalJobs();
      const config = await this.#configs.save(input);
      this.#configChanged();
      await this.#discardStaleMount(config.id);
      const inspected = await this.#inspectConfig(config, true, signal);
      return publicClone(inspected.state);
    });
  }

  async test(signal?: AbortSignal): Promise<ExternalEnginePublicState> {
    return this.#mutate(async () => {
      this.#assertSignal(signal);
      let config: ExternalEngineConfig | null;
      try {
        config = await this.#configs.read();
      } catch {
        const checkedAt = this.#now();
        return quotaState(
          true,
          null,
          externalErrorDetail("config_invalid"),
          "config_invalid",
          checkedAt,
          await this.#jobsBusy(),
        );
      }
      if (!config) return unconfiguredExternalState(await this.#jobsBusy());
      const inspected = await this.#inspectConfig(config, true, signal);
      return { ...publicClone(inspected.state), busy: await this.#jobsBusy() };
    });
  }

  async clear(signal?: AbortSignal): Promise<ExternalEnginePublicState> {
    return this.#mutate(async () => {
      this.#assertSignal(signal);
      await this.#assertNoActiveExternalJobs();
      await this.#configs.clear();
      this.#configChanged();
      await this.#discardStaleMount();
      return unconfiguredExternalState(await this.#jobsBusy());
    });
  }

  async route(): Promise<Pick<CoverExecution, "backend" | "configId">> {
    const config = await this.#configs.read();
    return config
      ? { backend: "external", configId: config.id }
      : { backend: "local" };
  }

  /**
   * Serializes cover routing and durable queue insertion with configuration
   * changes. Holding the mutation guard until persistence completes guarantees
   * that an external job never commits with a config that was concurrently
   * replaced or cleared.
   */
  async withCoverRouteGuard<T>(work: () => Promise<T>): Promise<T> {
    return this.#mutate(work);
  }

  bindActivity(activity: ExternalEngineActivity): void {
    if (this.#activity) throw new Error("外部引擎占用回调已经绑定。");
    this.#activity = activity;
  }

  async trainingRoute(signal?: AbortSignal): Promise<ExternalTrainingRoute> {
    return this.#trainingRoute(signal);
  }

  /**
   * Holds the same exclusive guard as configuration mutations until `work`
   * finishes. Training enqueue uses this to prevent a saved or cleared URL
   * from changing between health selection and durable job creation.
   */
  async withTrainingRoute<T>(
    work: (route: ExternalTrainingRoute) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.#mutate(async () => {
      this.#assertSignal(signal);
      const route = await this.#trainingRoute(signal);
      this.#assertSignal(signal);
      return work(structuredClone(route));
    });
  }

  async #trainingRoute(signal?: AbortSignal): Promise<ExternalTrainingRoute> {
    let config: ExternalEngineConfig | null;
    try {
      config = await this.#configs.read();
    } catch {
      return {
        backend: "external",
        ready: false,
        reasonCode: "config_invalid",
      };
    }
    if (!config) return { backend: "local", ready: false };
    const inspected = await this.#inspectConfig(config, true, signal);
    if (
      inspected.state.status === "ready" &&
      inspected.health?.capabilities.training === true
    ) {
      return {
        backend: "external",
        ready: true,
        configId: config.id,
        health: structuredClone(inspected.health),
      };
    }
    if (
      inspected.state.status === "ready" &&
      inspected.health?.capabilities.training === false
    ) {
      return { backend: "local", ready: false };
    }
    return {
      backend: "external",
      ready: false,
      configId: config.id,
      reasonCode: inspected.state.reasonCode ?? inspected.error?.code ?? "unsupported",
    };
  }

  async cancelCover(
    input: { configId?: string; externalJobId: string },
    signal?: AbortSignal,
  ): Promise<void> {
    this.#assertSignal(signal);
    if (
      !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/.test(input.externalJobId) ||
      input.externalJobId === "." ||
      input.externalJobId === ".."
    ) {
      throw new ExternalEngineError("protocol_invalid");
    }
    const config = await this.#configForExecution(input.configId);
    await this.#cancelRemote(config, input.externalJobId, signal);
  }

  async runCover(
    input: ExternalCoverExecutionInput,
    progress: ExternalCoverProgress,
  ): Promise<ExternalCoverExecutionOutput> {
    this.#assertSignal(progress.signal);
    let externalJobId: string | undefined;
    if (input.externalJobId !== undefined) {
      if (
        !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/.test(input.externalJobId) ||
        input.externalJobId === "." ||
        input.externalJobId === ".."
      ) {
        throw new ExternalEngineError("protocol_invalid");
      }
      externalJobId = input.externalJobId;
    }
    let config: ExternalEngineConfig;
    try {
      config = await this.#configForExecution(input.configId);
    } catch (error) {
      if (externalJobId !== undefined && !progress.signal.aborted) {
        await this.#setResumeState(input.jobId, "poll").catch(() => undefined);
      }
      throw error;
    }
    let submittedEffects: SingingEffects | undefined;
    let wantsHarmony =
      input.request.keepHarmony ?? input.settings.keepHarmony;
    if (externalJobId === undefined) {
      const inspected = await this.#inspectConfig(
        config,
        true,
        progress.signal,
      );
      if (inspected.state.status !== "ready" || !inspected.health) {
        throw inspected.error ?? new ExternalEngineError("unsupported");
      }
      if (!inspected.health.capabilities.cover) {
        throw new ExternalEngineError("unsupported");
      }
      const leadOnlySupported = inspected.health.capabilities.harmony === true &&
        inspected.health.capabilities.harmonyRouting === "lead-only-v1";
      if (wantsHarmony && !leadOnlySupported) {
        // An advertised mix or generic harmony flag is not a promise that
        // only a separated lead stem reaches the selected voice.
        if (input.voice.kind === "rvc" || (input.request.keepHarmony === true && !input.request.autoHarmony)) {
          throw new ExternalEngineError("harmony_unverified");
        }
        wantsHarmony = false; // Original voice passthrough makes no voice conversion.
      }
      if (inspected.health.capabilities.singingEffects === true) {
        submittedEffects = singingEffects(input.request.effects ?? input.settings.effects);
      }
      const sourceInfo = await stat(input.sourcePath).catch(() => undefined);
      if (!sourceInfo?.isFile() || sourceInfo.size <= 0) {
        throw new ExternalEngineError("upload_changed");
      }
      if (
        input.sourceDurationSec !== undefined &&
        inspected.health.limits.maxDurationSec !== undefined &&
        input.sourceDurationSec > inspected.health.limits.maxDurationSec
      ) {
        throw new ExternalEngineError("unsupported");
      }
      if (sourceInfo.size > inspected.health.limits.maxUploadBytes) {
        throw new ExternalEngineError("upload_too_large");
      }
      externalJobId = await this.#submitAndWait(
        { ...input, request: { ...input.request, keepHarmony: wantsHarmony, effects: submittedEffects } },
        config,
        inspected.health,
        progress,
      );
    }
    await this.#setResumeState(input.jobId, "poll");
    let completed: ReturnType<typeof parseExternalJobStatus>;
    let published: PublishedExternalAudio;
    try {
      completed = await this.#pollRemoteJob(
        externalJobId,
        config,
        progress,
      );
      const expectedDurationSec =
        input.selection.kind === "clip"
          ? input.selection.durationSec
          : input.sourceDurationSec;
      published = await this.#downloadAndPublish(
        input,
        config,
        externalJobId,
        completed,
        expectedDurationSec,
        progress,
      );
      await this.#setResumeState(input.jobId, undefined);
    } catch (error) {
      if (progress.signal.aborted) {
        if (progress.isUserCancellation?.()) {
          try {
            await this.#cancelRemote(config, externalJobId);
          } catch {
            throw new ExternalEngineError("cancel_unconfirmed");
          }
          await this.#setResumeState(input.jobId, undefined).catch(() => undefined);
        }
        throw new ExternalEngineError("request_cancelled");
      }
      if (terminalRemoteResult(error)) {
        await this.#setResumeState(input.jobId, undefined).catch(() => undefined);
      }
      throw error;
    }
    const recipe = {
      pipelineVersion: "external-v1",
      backend: "external",
      configId: input.configId ?? config.id,
      externalJobId,
      protocol: EXTERNAL_ENGINE_PROTOCOL,
      sourceSha256: input.sourceSha256,
      selection: structuredClone(input.selection),
      voice: {
        kind: input.voice.kind,
        id: input.voice.id,
        ...(input.voice.fingerprint ? { fingerprint: input.voice.fingerprint } : {}),
      },
      voiceOptions: {
        pitchSemitones:
          input.request.keySemitones ?? input.settings.defaultKeySemitones,
        speakerId: 0,
        ...(submittedEffects ? {
          indexRate: submittedEffects.indexRate, protect: submittedEffects.protect,
          rmsMixRate: submittedEffects.rmsMixRate, f0Method: submittedEffects.f0Method,
        } : {}),
        preset: input.request.eqAndDeartifact === false ? "none" : submittedEffects ? "natural" : "engine",
      },
      processing: {
        keepHarmony: wantsHarmony,
        ...(submittedEffects ? { effects: submittedEffects } : {}),
        eqAndDeartifact:
          input.request.eqAndDeartifact ?? input.settings.eqAndDeartifact,
        loudnessTarget:
          input.request.loudnessTarget ?? input.settings.loudnessTarget,
        instrumental: input.request.instrumental !== false,
      },
      exportMp3: Boolean(published.mp3Path),
      mp3Sha256: published.mp3Sha256 ?? null,
    };
    const recipeHash = createHash("sha256")
      .update(JSON.stringify(recipe))
      .digest("hex");
    return { audio: published, recipe, recipeHash };
  }

  async #submitAndWait(
    input: ExternalCoverExecutionInput,
    config: ExternalEngineConfig,
    health: ExternalEngineHealth,
    progress: ExternalCoverProgress,
  ): Promise<string> {
    if ("resumeOnly" in input.voice) throw new ExternalEngineError("protocol_invalid");
    const selection = input.selection;
    if (selection.kind === "clip" && selection.startSec === null) {
      throw new ExternalEngineError("protocol_invalid");
    }
    const sourceInfo = await stat(input.sourcePath).catch(() => undefined);
    if (!sourceInfo?.isFile() || sourceInfo.size <= 0) {
      throw new ExternalEngineError("upload_changed");
    }
    const body = {
      protocol: EXTERNAL_ENGINE_PROTOCOL,
      jobId: input.jobId,
      outputKind: input.request.outputKind,
      selection: structuredClone(selection),
      source: {
        filename: cleanFilename(input.sourceName, "source.mp3"),
        mimeType: input.sourceMime || mimeForSource(input.sourceName),
        sizeBytes: sourceInfo.size,
        sha256: input.sourceSha256,
        ...(input.sourceDurationSec !== undefined
          ? { durationSec: input.sourceDurationSec }
          : {}),
      },
      voice: {
        kind: input.voice.kind,
        id: input.voice.id,
        name: input.voice.name,
        fingerprint: input.voice.fingerprint,
        ...(input.voice.kind === "rvc" && input.voice.mountedVoiceId
          ? {
              mountedId: input.voice.mountedVoiceId,
              modelSha256: input.voice.modelSha256,
              ...(input.voice.indexSha256 ? { indexSha256: input.voice.indexSha256 } : {}),
            }
          : {}),
      },
      processing: {
        ...(health.capabilities.singingEffects === true && input.request.effects
          ? { effects: Object.fromEntries(Object.entries(input.request.effects)
              .filter(([name]) => name !== "smartHarmony" && name !== "softenDb")) } : {}),
        keySemitones:
          input.request.keySemitones ?? input.settings.defaultKeySemitones,
        keepHarmony:
          input.request.keepHarmony ?? input.settings.keepHarmony,
        eqAndDeartifact:
          input.request.eqAndDeartifact ?? input.settings.eqAndDeartifact,
        loudnessTarget:
          input.request.loudnessTarget ?? input.settings.loudnessTarget,
        instrumental: input.request.instrumental !== false,
      },
    };
    const parts: MultipartPart[] = [
      {
        kind: "field",
        name: "request",
        contentType: "application/json; charset=utf-8",
        bytes: Buffer.from(JSON.stringify(body), "utf8"),
      },
      {
        kind: "file",
        name: "source",
        filename: cleanFilename(input.sourceName, "source.mp3"),
        contentType: input.sourceMime || mimeForSource(input.sourceName),
        path: input.sourcePath,
      },
    ];
    if (input.voice.kind === "rvc" && !input.voice.mountedVoiceId) {
      parts.push({
        kind: "file",
        name: "model",
        filename: cleanFilename(input.voice.modelPath, "model.pth"),
        contentType: "application/octet-stream",
        path: input.voice.modelPath,
      });
      if (input.voice.indexPath) {
        parts.push({
          kind: "file",
          name: "index",
          filename: cleanFilename(input.voice.indexPath, "index.index"),
          contentType: "application/octet-stream",
          path: input.voice.indexPath,
        });
      }
    }

    this.#assertSignal(progress.signal);
    await progress.stage("external-upload", "上传原曲与音色", 10);
    await this.#updateExecution(input.jobId, {
      submitState: "submitting",
      submittedVoice: { name: input.voice.name, fingerprint: input.voice.fingerprint },
      ...(selection.kind === "clip" ? { submittedClipStartSec: selection.startSec } : {}),
      sourceSha256: input.sourceSha256,
      ...(input.sourceSongId ? { sourceSongId: input.sourceSongId } : {}),
    });
    let response;
    try {
      response = await this.#transport.postMultipartJson(
        config,
        "/v1/cover-jobs",
        parts,
        {
          signal: progress.signal,
          timeoutMs: 30 * 60_000,
          maxUploadBytes: health.limits.maxUploadBytes,
          headers: { "Idempotency-Key": input.jobId },
        },
      );
    } catch (error) {
      const safe =
        error instanceof ExternalEngineError
          ? error
          : new ExternalEngineError("network", { submissionUncertain: true });
      const uncertain =
        safe.submissionUncertain || progress.signal.aborted;
      await this.#updateExecution(input.jobId, {
        submitState: uncertain ? "uncertain" : "not_submitted",
      }).catch(() => undefined);
      if (progress.signal.aborted) {
        // Once the POST may have left the machine, cancellation cannot prove
        // that the remote engine did not accept it. Keep the submission
        // uncertain until the user explicitly abandons it.
        throw new ExternalEngineError("submission_uncertain", {
          retryable: false,
          submissionUncertain: true,
        });
      }
      throw safe;
    }
    let remoteId: string;
    try {
      remoteId = parseExternalJobId(response.value);
    } catch {
      await this.#updateExecution(input.jobId, {
        submitState: "uncertain",
      }).catch(() => undefined);
      throw new ExternalEngineError("protocol_invalid", {
        submissionUncertain: true,
      });
    }
    await this.#updateExecution(input.jobId, {
      externalJobId: remoteId,
      submitState: "submitted",
    });
    return remoteId;
  }

  async #pollRemoteJob(
    remoteId: string,
    config: ExternalEngineConfig,
    progress: ExternalCoverProgress,
  ): Promise<ReturnType<typeof parseExternalJobStatus>> {
    const startedAt = Date.now();
    try {
      while (true) {
        this.#assertSignal(progress.signal);
        if (Date.now() - startedAt > this.#pollTimeoutMs) {
          throw new ExternalEngineError("poll_timeout");
        }
        const response = await this.#retryTransient(
          () =>
            this.#transport.getJson(
              config,
              `/v1/cover-jobs/${encodeURIComponent(remoteId)}`,
              { signal: progress.signal, timeoutMs: 10_000 },
            ),
          progress.signal,
        );
        const status = parseExternalJobStatus(response.value, remoteId);
        if (status.status === "failed") {
          throw new ExternalEngineError("job_failed");
        }
        if (status.status === "cancelled") {
          throw new ExternalEngineError("job_cancelled");
        }
        if (status.status === "completed") {
          await progress.stage("external-export", "正在下载并校验成品", 88, "exporting");
          return status;
        }
        await progress.stage(
          status.status === "queued" ? "external-queued" : "external-running",
          safeStageLabel(status.stage, status.status),
          mapProgress(status.status, status.progress),
          "running",
        );
        await delay(this.#pollIntervalMs, progress.signal);
      }
    } catch (error) {
      if (progress.signal.aborted) {
        throw new ExternalEngineError("request_cancelled");
      }
      throw error;
    }
  }

  async #downloadAndPublish(
    input: ExternalCoverExecutionInput,
    config: ExternalEngineConfig,
    remoteId: string,
    completed: ReturnType<typeof parseExternalJobStatus>,
    expectedDurationSec: number | undefined,
    progress: ExternalCoverProgress,
  ): Promise<PublishedExternalAudio> {
    const externalRoot = resolve(input.workDir, "external");
    await mkdir(externalRoot, { recursive: true });
    const wavPath = join(externalRoot, "response.wav");
    const mp3Path = join(externalRoot, "response.mp3");
    const maxBytes = Math.max(
      1,
      Math.min(input.maxResultBytes, Number.MAX_SAFE_INTEGER),
    );
    try {
      await this.#setResumeState(input.jobId, "download");
      const wavResponse = await this.#retryTransient(
        () =>
          this.#transport.download(
            config,
            `/v1/cover-jobs/${encodeURIComponent(remoteId)}/wav`,
            wavPath,
            {
              signal: progress.signal,
              timeoutMs: 15 * 60_000,
              maxBytes,
              expectedSize: completed.wav?.sizeBytes,
            },
          ),
        progress.signal,
        () => rm(wavPath, { force: true }),
      );
      const headerWav = artifactFromResponseHeaders(wavResponse.headers, {
        includeDuration: true,
      });
      if (
        completed.wav &&
        headerWav &&
        !sameDescriptor(completed.wav, headerWav)
      ) {
        throw new ExternalEngineError("artifact_hash_mismatch");
      }
      const declaredWav = completed.wav ?? headerWav;
      if (!declaredWav) {
        throw new ExternalEngineError("artifact_missing");
      }
      if (declaredWav.sizeBytes !== wavResponse.sizeBytes) {
        throw new ExternalEngineError("artifact_size_mismatch");
      }
      if (
        (input.request.outputKind === "voice" ||
          (input.request.deliverToQQ &&
            (input.request.deliveryFormat ?? "voice") === "voice")) &&
        declaredWav.durationSec !== undefined
      ) {
        const delivery = planVoiceDelivery(declaredWav.durationSec, {
          maxBytes: input.settings.maxQQVoiceBytes,
        });
        if (!delivery.deliverable) {
          throw new ExternalEngineError("voice_too_long");
        }
      }
      const verifiedWav = await verifyWavArtifact(wavPath, declaredWav, {
        signal: progress.signal,
        maxBytes,
        expectedDurationSec,
      });
      try {
        progress.validateDuration?.(verifiedWav.wavInfo.durationSec);
      } catch (error) {
        await this.#setResumeState(input.jobId, undefined).catch(() => undefined);
        throw error;
      }

      let verifiedMp3: VerifiedExternalArtifact | undefined;
      const mp3Response = await this.#retryTransient(
        () =>
          this.#transport.download(
            config,
            `/v1/cover-jobs/${encodeURIComponent(remoteId)}/mp3`,
            mp3Path,
            {
              signal: progress.signal,
              timeoutMs: 15 * 60_000,
              maxBytes,
              expectedSize: completed.mp3?.sizeBytes,
              allowNotFound: true,
            },
          ),
        progress.signal,
        () => rm(mp3Path, { force: true }),
      );
      if (!mp3Response.notFound) {
        const headerMp3 = artifactFromResponseHeaders(mp3Response.headers, {
          includeDuration: false,
        });
        if (
          completed.mp3 &&
          headerMp3 &&
          !sameDescriptor(completed.mp3, headerMp3)
        ) {
          throw new ExternalEngineError("artifact_hash_mismatch");
        }
        const declaredMp3 = completed.mp3 ?? headerMp3;
        if (!declaredMp3) {
          throw new ExternalEngineError("artifact_missing");
        }
        verifiedMp3 = await verifyMp3Artifact(
          mp3Path,
          declaredMp3,
          {
            signal: progress.signal,
            maxBytes,
            responseSizeBytes: mp3Response.sizeBytes,
          },
        );
      }

      await this.#setResumeState(input.jobId, "publish");
      return await publishExternalAudioAtomically({
        jobId: input.jobId,
        exportsDir: input.exportsDir,
        workDir: input.workDir,
        wavPath,
        ...(verifiedMp3 ? { mp3Path } : {}),
        wav: verifiedWav,
        ...(verifiedMp3 ? { mp3: verifiedMp3 } : {}),
        signal: progress.signal,
      });
    } finally {
      await Promise.allSettled([
        rm(wavPath, { force: true }),
        rm(mp3Path, { force: true }),
      ]);
      await rm(externalRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async #cancelRemote(
    config: ExternalEngineConfig,
    remoteId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const timeout = AbortSignal.timeout(10_000);
    const cancelSignal = signal
      ? AbortSignal.any([signal, timeout])
      : timeout;
    await this.#transport.deleteJob(
      config,
      `/v1/cover-jobs/${encodeURIComponent(remoteId)}`,
      {
        signal: cancelSignal,
        timeoutMs: 10_000,
      },
    );
  }

  async #retryTransient<T>(
    operation: () => Promise<T>,
    signal: AbortSignal,
    cleanup?: () => Promise<void>,
  ): Promise<T> {
    let attempt = 0;
    while (true) {
      this.#assertSignal(signal);
      try {
        return await operation();
      } catch (error) {
        if (signal.aborted) {
          throw new ExternalEngineError("request_cancelled");
        }
        const safe =
          error instanceof ExternalEngineError
            ? error
            : new ExternalEngineError("network");
        if (!safe.retryable || attempt + 1 >= this.#retryAttempts) {
          throw safe;
        }
        attempt += 1;
        await cleanup?.();
        await delay(
          Math.min(10_000, Math.max(1, this.#pollIntervalMs) * 2 ** (attempt - 1)),
          signal,
        );
      }
    }
  }

  async #inspectConfig(
    config: ExternalEngineConfig,
    force: boolean,
    signal?: AbortSignal,
  ): Promise<InternalInspection> {
    const revision = this.#configRevision;
    const nowMs = Date.now();
    if (
      !force &&
      this.#cache &&
      this.#cache.configId === config.id &&
      this.#cache.url === config.url &&
      nowMs - this.#cache.checkedAtMs <= this.#cacheTtlMs
    ) {
      return {
        state: publicClone(this.#cache.state),
        ...(this.#cache.health
          ? { health: structuredClone(this.#cache.health) }
          : {}),
        ...(this.#cache.error ? { error: this.#cache.error } : {}),
      };
    }
    const checkedAt = this.#now();
    const checkedAtMs = Date.now();
    let endpoint: ReturnType<typeof validateExternalEngineUrl> | undefined;
    try {
      endpoint = validateExternalEngineUrl(config.url);
      const response = await this.#transport.getJson(config, "/v1/health", {
        signal,
        timeoutMs: this.#healthTimeoutMs,
      });
      const health = parseExternalHealth(response.value);
      if (!health.capabilities.cover && !health.capabilities.training) {
        throw new ExternalEngineError("unsupported");
      }
      const state: ExternalEnginePublicState = {
        configured: true,
        effectiveBackend: "external",
        readyForCover: health.capabilities.cover,
        readyForTraining: health.capabilities.training,
        trainingBackend: health.capabilities.training ? "external" : "local",
        status: "ready",
        mode: endpoint.mode,
        displayUrl: endpoint.url,
        version: health.version,
        detail: health.capabilities.training
          ? "外部引擎已就绪，可处理翻唱与声音训练。"
          : "外部翻唱引擎已就绪；声音训练仍在本机执行。",
        checkedAt,
        busy: false,
        capabilities: {
          cover: health.capabilities.cover,
          training: health.capabilities.training,
          ...(health.capabilities.singingEffects === true ? { singingEffects: true } : {}),
          ...(health.capabilities.harmony !== undefined
            ? { harmony: health.capabilities.harmony }
            : {}),
          ...(health.capabilities.harmonyRouting === "lead-only-v1" ? {harmonyRouting:"lead-only-v1" as const} : {}),
        },
      };
      if (revision === this.#configRevision) {
        this.#cache = {
          configId: config.id,
          url: config.url,
          checkedAtMs,
          state: publicClone(state),
          health: structuredClone(health),
        };
      }
      return { state, health };
    } catch (error) {
      if (signal?.aborted) {
        throw new ExternalEngineError("request_cancelled");
      }
      const safe =
        error instanceof ExternalEngineError
          ? error
          : new ExternalEngineError("network");
      const state: ExternalEnginePublicState = {
        ...quotaState(
          true,
          endpoint?.mode ?? null,
          externalErrorDetail(safe.code),
          safe.code,
          checkedAt,
          false,
        ),
        ...(endpoint || safe.code === "address_blocked" ? { displayUrl: config.url } : {}),
      };
      if (revision === this.#configRevision) {
        this.#cache = {
          configId: config.id,
          url: config.url,
          checkedAtMs,
          state: publicClone(state),
          error: safe,
        };
      }
      this.#safeLog("外部引擎健康检查失败", safe.code);
      return { state, error: safe };
    }
  }

  async #configForExecution(configId?: string): Promise<ExternalEngineConfig> {
    const config = await this.#configs.read();
    if (!config) throw new ExternalEngineError("config_missing");
    if (configId && config.id !== configId) {
      throw new ExternalEngineError("config_changed");
    }
    return config;
  }

  async #updateExecution(
    jobId: string,
    patch: Partial<
      Pick<
        CoverExecution,
        | "externalJobId"
        | "submitState"
        | "resumeState"
        | "sourceSongId"
        | "sourceSha256"
        | "submittedVoice"
        | "submittedClipStartSec"
      >
    >,
  ): Promise<void> {
    await this.#repo.update((state) => {
      const job = state.jobs.find((entry) => entry.id === jobId);
      if (!job) throw new ExternalEngineError("config_changed");
      const current = executionOf(job);
      if (current.backend !== "external") {
        throw new ExternalEngineError("config_changed");
      }
      const next: CoverExecution = { ...current };
      if (patch.externalJobId !== undefined) {
        next.externalJobId = patch.externalJobId;
      }
      if (patch.submitState !== undefined) {
        next.submitState = patch.submitState;
      }
      if (patch.sourceSongId !== undefined) {
        next.sourceSongId = patch.sourceSongId;
      }
      if (patch.sourceSha256 !== undefined) {
        next.sourceSha256 = patch.sourceSha256;
      }
      if (patch.submittedVoice) next.submittedVoice = patch.submittedVoice;
      if (patch.submittedClipStartSec !== undefined) next.submittedClipStartSec = patch.submittedClipStartSec;
      if (Object.hasOwn(patch, "resumeState")) {
        if (patch.resumeState === undefined) delete next.resumeState;
        else next.resumeState = patch.resumeState;
      }
      if (current.configId !== undefined) next.configId = current.configId;
      job.execution = structuredClone(next);
      job.request.execution = structuredClone(next);
      job.updatedAt = this.#now();
    });
  }

  async #setResumeState(
    jobId: string,
    resumeState: ExternalResumeState | undefined,
  ): Promise<void> {
    await this.#updateExecution(jobId, { resumeState });
  }

  async #assertNoActiveExternalJobs(): Promise<void> {
    if (await this.#jobsBusy()) {
      throw new ExternalEngineError("config_busy");
    }
  }

  async #busy(): Promise<boolean> {
    if (this.#operations > 0) return true;
    return this.#jobsBusy();
  }

  async #jobsBusy(): Promise<boolean> {
    try {
      const state = await this.#repo.read();
      if (state.jobs.some(externalJobBusy)) return true;
    } catch {
      return true;
    }
    if (!this.#activity) return false;
    try {
      return await this.#activity.busy();
    } catch {
      return true;
    }
  }

  async #hasUnknownSubmission(): Promise<boolean> {
    try {
      const state = await this.#repo.read();
      if (state.jobs.some(
        (job) =>
          executionOf(job).backend === "external" &&
          executionOf(job).submitState === "uncertain" &&
          executionOf(job).externalJobId === undefined &&
          job.status === "failed" &&
          job.error?.code === "external_submission_uncertain",
      )) {
        return true;
      }
    } catch {
      return true;
    }
    if (!this.#activity) return false;
    try {
      return await this.#activity.hasUnknownSubmission();
    } catch {
      return true;
    }
  }

  #assertSignal(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw new ExternalEngineError("request_cancelled");
    }
  }

  #mutate<T>(work: () => Promise<T>): Promise<T> {
    return this.#serialize(async () => {
      this.#operations += 1;
      try {
        return await work();
      } finally {
        this.#operations -= 1;
      }
    });
  }

  #serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#mutationTail.then(work);
    this.#mutationTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  #safeLog(message: string, code: string): void {
    this.#logger?.warn(message, { code });
  }
}

/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { validateEmbeddedLyrics } from "../sources/embedded-lyrics.ts";
import { randomBytes } from "node:crypto";
import { singingEffects } from "../audio/effects.ts";
import { sanitiseSavedMusicSite } from "../sources/configured-site.ts";
import { isAbsolute, join, resolve } from "node:path";
import {
  BUILTIN_DFY_METADATA,
  BUILTIN_DFY_VOICE_ID,
  DEFAULT_SETTINGS,
  DEFAULT_VOICE_ID,
  STATE_VERSION,
  builtinDfyVoice,
  builtinVoice,
  type CoverExecution,
  type DeliveryState,
  type ExternalResumeState,
  type ExternalSubmitState,
  type JobRecord,
  type QQDeliveryFormat,
  type QQDeliveryState,
  type StateRoot,
  type TrackRecord,
  type VoiceOrigin,
  type VoiceRecord,
} from "./model.ts";
import {
  deliveryAttemptFromActionId,
  deliveryFormatFromActionId,
  isQQDeliveryFormat,
} from "./delivery.ts";

export interface ConfigAccess {
  read<T = Record<string, unknown>>(file?: string): Promise<T>;
  save<T>(file: string, value: T): Promise<void>;
}

export class StateFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StateFormatError";
  }
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

const SUBMIT_STATES = new Set<ExternalSubmitState>([
  "pending",
  "submitting",
  "submitted",
  "uncertain",
  "not_submitted",
]);

const RESUME_STATES = new Set<ExternalResumeState>([
  "poll",
  "download",
  "publish",
]);

const DELIVERY_STATES = new Set<QQDeliveryState>([
  "not_requested",
  "pending",
  "submitting",
  "sent",
  "not_sent",
  "uncertain",
]);

function validateDeliveryFormat(
  value: unknown,
  label = "QQ 投递格式",
): QQDeliveryFormat {
  if (!isQQDeliveryFormat(value)) {
    throw new StateFormatError(`${label}无效，已阻止覆盖。`);
  }
  return value;
}

function validateDelivery(value: unknown): DeliveryState {
  if (!isObject(value) || !DELIVERY_STATES.has(value.state as QQDeliveryState)) {
    throw new StateFormatError("插件 QQ 投递状态无效，已阻止覆盖。");
  }
  if (
    typeof value.actionId !== "string" ||
    !value.actionId.trim() ||
    value.actionId.length > 128 ||
    /[\u0000-\u001f\u007f]/.test(value.actionId)
  ) {
    throw new StateFormatError("插件 QQ 投递动作标识无效，已阻止覆盖。");
  }
  if (
    typeof value.fileSha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.fileSha256)
  ) {
    throw new StateFormatError("插件 QQ 投递文件摘要无效，已阻止覆盖。");
  }
  if (typeof value.updatedAt !== "string" || !value.updatedAt) {
    throw new StateFormatError("插件 QQ 投递更新时间无效，已阻止覆盖。");
  }
  const inferredFormat =
    value.format === undefined
      ? deliveryFormatFromActionId(value.actionId) ?? "voice"
      : validateDeliveryFormat(value.format);
  const rawAttempt = value.attempt;
  const inferredAttempt: number | undefined =
    rawAttempt === undefined
      ? deliveryAttemptFromActionId(value.actionId)
      : typeof rawAttempt === "number"
        ? rawAttempt
        : Number.NaN;
  if (
    inferredAttempt !== undefined &&
    (!Number.isSafeInteger(inferredAttempt) || inferredAttempt < 0)
  ) {
    throw new StateFormatError("插件 QQ 文件投递重试次数无效，已阻止覆盖。");
  }
  const rawFileSize = value.fileSizeBytes;
  const fileSizeBytes =
    rawFileSize === undefined
      ? undefined
      : typeof rawFileSize === "number"
        ? rawFileSize
        : Number.NaN;
  if (
    fileSizeBytes !== undefined &&
    (!Number.isSafeInteger(fileSizeBytes) || fileSizeBytes <= 0)
  ) {
    throw new StateFormatError("插件 QQ 投递文件大小无效，已阻止覆盖。");
  }
  if (
    value.messageId !== undefined &&
    (typeof value.messageId !== "string" || !value.messageId.trim())
  ) {
    throw new StateFormatError("插件 QQ 投递消息标识无效，已阻止覆盖。");
  }
  if (
    value.error !== undefined &&
    (typeof value.error !== "string" || value.error.length > 1000)
  ) {
    throw new StateFormatError("插件 QQ 投递错误信息无效，已阻止覆盖。");
  }
  let notice: DeliveryState["notice"];
  if (value.notice !== undefined) {
    if (
      !isObject(value.notice) ||
      !["sent", "not_sent", "uncertain"].includes(
        value.notice.state as string,
      ) ||
      (value.notice.messageId !== undefined &&
        (typeof value.notice.messageId !== "string" ||
          !value.notice.messageId.trim()))
    ) {
      throw new StateFormatError("插件 QQ 投递通知回执无效，已阻止覆盖。");
    }
    notice = {
      state: value.notice.state as NonNullable<DeliveryState["notice"]>["state"],
      ...(typeof value.notice.messageId === "string"
        ? { messageId: value.notice.messageId }
        : {}),
    };
  }
  return {
    state: value.state as QQDeliveryState,
    actionId: value.actionId,
    fileSha256: value.fileSha256,
    format: inferredFormat,
    ...(inferredAttempt !== undefined ? { attempt: inferredAttempt } : {}),
    ...(typeof fileSizeBytes === "number"
      ? { fileSizeBytes }
      : {}),
    ...(typeof value.messageId === "string"
      ? { messageId: value.messageId }
      : {}),
    ...(typeof value.error === "string" ? { error: value.error } : {}),
    ...(notice ? { notice } : {}),
    updatedAt: value.updatedAt,
  };
}

function latestDelivery(
  deliveries: Partial<Record<QQDeliveryFormat, DeliveryState>>,
): DeliveryState | undefined {
  const entries = Object.values(deliveries).filter(
    (delivery): delivery is DeliveryState => Boolean(delivery),
  );
  entries.sort((left, right) => {
    const byTime = right.updatedAt.localeCompare(left.updatedAt);
    return byTime || right.actionId.localeCompare(left.actionId);
  });
  return entries[0];
}

function validateAndMigrateDeliveries(
  owner: {
    delivery?: unknown;
    deliveries?: unknown;
  },
): {
  delivery?: DeliveryState;
  deliveries?: Partial<Record<QQDeliveryFormat, DeliveryState>>;
} {
  let legacy: DeliveryState | undefined;
  if (owner.delivery !== undefined) {
    legacy = validateDelivery(owner.delivery);
  }
  const deliveries: Partial<Record<QQDeliveryFormat, DeliveryState>> = {};
  if (owner.deliveries !== undefined) {
    if (!isObject(owner.deliveries)) {
      throw new StateFormatError("插件 QQ 投递记录结构无效，已阻止覆盖。");
    }
    for (const [key, value] of Object.entries(owner.deliveries)) {
      if (!isQQDeliveryFormat(key) || value === undefined) {
        throw new StateFormatError("插件 QQ 投递记录包含无效格式。");
      }
      deliveries[key] = validateDelivery(value);
    }
  }
  if (legacy) {
    const format = legacy.format!;
    const existing = deliveries[format];
    if (!existing || legacy.updatedAt > existing.updatedAt) {
      deliveries[format] = legacy;
    }
  }
  if (!legacy && !Object.keys(deliveries).length) {
    return {};
  }
  return {
    delivery: latestDelivery(deliveries),
    deliveries,
  };
}

function validateExecution(value: unknown): CoverExecution {
  if (value === undefined) return { backend: "local" };
  if (!isObject(value)) throw new StateFormatError("插件任务执行信息无效，已阻止覆盖。");
  if (value.backend !== "local" && value.backend !== "external") {
    throw new StateFormatError("插件任务执行后端无效，已阻止覆盖。");
  }
  const execution: CoverExecution = { backend: value.backend };
  if (value.configId !== undefined) {
    if (
      typeof value.configId !== "string" ||
      !/^[A-Za-z0-9_-]{8,80}$/.test(value.configId)
    ) {
      throw new StateFormatError("插件外部引擎配置标识无效，已阻止覆盖。");
    }
    execution.configId = value.configId;
  }
  if (value.externalJobId !== undefined) {
    if (
      typeof value.externalJobId !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/.test(value.externalJobId)
    ) {
      throw new StateFormatError("插件外部任务标识无效，已阻止覆盖。");
    }
    execution.externalJobId = value.externalJobId;
  }
  if (value.sourceSongId !== undefined) {
    if (
      typeof value.sourceSongId !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9_-]{1,127}$/.test(value.sourceSongId)
    ) {
      throw new StateFormatError("插件外部任务原曲标识无效，已阻止覆盖。");
    }
    execution.sourceSongId = value.sourceSongId;
  }
  if (value.sourceSha256 !== undefined) {
    if (
      typeof value.sourceSha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(value.sourceSha256)
    ) {
      throw new StateFormatError("插件外部任务原曲摘要无效，已阻止覆盖。");
    }
    execution.sourceSha256 = value.sourceSha256;
  }
  if (value.submittedVoice !== undefined) {
    const voice = value.submittedVoice;
    if (!isObject(voice) || typeof voice.name !== "string" ||
        typeof voice.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(voice.fingerprint)) {
      throw new StateFormatError("插件外部任务声线记录无效，已阻止覆盖。");
    }
    execution.submittedVoice = { name: voice.name, fingerprint: voice.fingerprint };
  }
  if (value.submittedClipStartSec !== undefined) {
    const start = value.submittedClipStartSec;
    if (typeof start !== "number" || !Number.isFinite(start) || start < 0) {
      throw new StateFormatError("插件外部任务片段起点无效，已阻止覆盖。");
    }
    execution.submittedClipStartSec = start;
  }
  if (value.submitState !== undefined) {
    if (
      typeof value.submitState !== "string" ||
      !SUBMIT_STATES.has(value.submitState as ExternalSubmitState)
    ) {
      throw new StateFormatError("插件外部任务提交状态无效，已阻止覆盖。");
    }
    execution.submitState = value.submitState as ExternalSubmitState;
  }
  if (value.resumeState !== undefined) {
    if (
      typeof value.resumeState !== "string" ||
      !RESUME_STATES.has(value.resumeState as ExternalResumeState)
    ) {
      throw new StateFormatError("插件外部任务恢复状态无效，已阻止覆盖。");
    }
    execution.resumeState = value.resumeState as ExternalResumeState;
  }
  return execution;
}

export function initialiseState(now = new Date().toISOString()): StateRoot {
  return {
    version: STATE_VERSION,
    settings: clone(DEFAULT_SETTINGS),
    csrfToken: randomBytes(32).toString("hex"),
    songs: [],
    voices: [builtinVoice(now), builtinDfyVoice(now)],
    tracks: [],
    playlists: [],
    jobs: [],
    uploads: [],
    devices: [],
    updatedAt: now,
  };
}

export function validateState(raw: unknown): StateRoot {
  if (
    !isObject(raw) ||
    (raw.version !== 1 && raw.version !== STATE_VERSION)
  ) {
    throw new StateFormatError("插件状态版本不受支持，已保留原文件且未覆盖。");
  }
  if (
    !isObject(raw.settings) ||
    typeof raw.csrfToken !== "string" ||
    !/^[a-f0-9]{64}$/.test(raw.csrfToken) ||
    !Array.isArray(raw.songs) ||
    !Array.isArray(raw.voices) ||
    !Array.isArray(raw.tracks) ||
    !Array.isArray(raw.playlists) ||
    !Array.isArray(raw.jobs) ||
    !Array.isArray(raw.uploads) ||
    !Array.isArray(raw.devices) ||
    typeof raw.updatedAt !== "string"
  ) {
    throw new StateFormatError("插件状态结构无效，已阻止覆盖。");
  }

  const state = raw as unknown as StateRoot;
  // Initialize new effect fields without overwriting saved harmony and other preferences.
  state.settings.effects = singingEffects(state.settings.effects);
  state.settings.instrumental ??= true;
  state.version = STATE_VERSION;
  // Discard retired remote lookup settings while preserving existing files and library identities.
  Reflect.deleteProperty(state.settings, "siteUrl");
  Reflect.deleteProperty(state.settings, "siteUrlConfigured");
  const savedMusicSite = sanitiseSavedMusicSite(state.settings.musicSite);
  if (savedMusicSite) state.settings.musicSite = savedMusicSite;
  else delete state.settings.musicSite;
  const backup = sanitiseSavedMusicSite(state.settings.musicSiteBackup);
  if (backup && savedMusicSite && backup.revision !== savedMusicSite.revision && backup.url !== savedMusicSite.url) {
    state.settings.musicSiteBackup = backup;
  } else delete state.settings.musicSiteBackup;
  Reflect.deleteProperty(state.settings, "randomSearchTerms");
  state.voices = validateAndMigrateVoices(state.voices, state.updatedAt);
  const configuredDefaultReady = state.voices.some(
    (voice) =>
      voice.id === state.settings.defaultVoiceId && voice.status === "ready",
  );
  if (
    state.settings.defaultVoiceId === DEFAULT_VOICE_ID ||
    !configuredDefaultReady
  ) {
    state.settings.defaultVoiceId =
      state.voices.find(
        (voice) =>
          voice.id === BUILTIN_DFY_VOICE_ID && voice.status === "ready",
      )?.id ??
      state.voices.find(
        (voice) =>
          voice.id !== DEFAULT_VOICE_ID && voice.status === "ready",
      )?.id ??
      BUILTIN_DFY_VOICE_ID;
  }
  for (const song of state.songs) {
    if (!isObject(song) || song.attachedLyrics === undefined) continue;
    const lyrics = validateEmbeddedLyrics(song.attachedLyrics);
    if (lyrics?.timed) song.attachedLyrics = lyrics;
    else delete song.attachedLyrics;
  }
  state.tracks = state.tracks.map((candidate) => {
    if (!isObject(candidate) || typeof candidate.id !== "string") {
      throw new StateFormatError("插件成品结构无效，已阻止覆盖。");
    }
    const track = structuredClone(candidate) as TrackRecord;
    if (
      track.mp3SizeBytes !== undefined &&
      (!Number.isSafeInteger(track.mp3SizeBytes) || track.mp3SizeBytes <= 0)
    ) {
      throw new StateFormatError("插件成品 MP3 大小记录无效，已阻止覆盖。");
    }
    if (
      track.mp3Sha256 !== undefined &&
      !/^[a-f0-9]{64}$/.test(track.mp3Sha256)
    ) {
      throw new StateFormatError("插件成品 MP3 摘要记录无效，已阻止覆盖。");
    }
    const migrated = validateAndMigrateDeliveries(track);
    if (
      !migrated.delivery ||
      !migrated.deliveries ||
      !Object.keys(migrated.deliveries).length
    ) {
      throw new StateFormatError("插件成品缺少 QQ 投递状态，已阻止覆盖。");
    }
    const lyrics = validateEmbeddedLyrics(track.embeddedLyrics);
    if (lyrics) track.embeddedLyrics = lyrics;
    else delete track.embeddedLyrics;
    track.delivery = migrated.delivery;
    track.deliveries = migrated.deliveries;
    return track;
  });
  for (const job of state.jobs as JobRecord[]) {
    if (
      !isObject(job) ||
      !isObject(job.request) ||
      typeof job.id !== "string"
    ) {
      throw new StateFormatError("插件任务结构无效，已阻止覆盖。");
    }
    Reflect.deleteProperty(job.request, "siteUrl");
    job.execution = validateExecution(
      job.execution ?? job.request.execution,
    );
    if (job.request.deliveryFormat === undefined) {
      job.request.deliveryFormat = "voice";
    } else {
      job.request.deliveryFormat = validateDeliveryFormat(
        job.request.deliveryFormat,
        "插件任务 QQ 投递格式",
      );
    }
    const migrated = validateAndMigrateDeliveries(job);
    if (migrated.delivery) job.delivery = migrated.delivery;
    else delete job.delivery;
    if (migrated.deliveries && Object.keys(migrated.deliveries).length) {
      job.deliveries = migrated.deliveries;
    } else {
      delete job.deliveries;
    }
  }
  return clone(state);
}

function validateAndMigrateVoices(
  rawVoices: VoiceRecord[],
  timestamp: string,
): VoiceRecord[] {
  const origins = new Set<VoiceOrigin>([
    "source",
    "builtin",
    "trained",
    "imported",
  ]);
  const voices: VoiceRecord[] = [];
  for (const candidate of rawVoices) {
    if (!isObject(candidate) || typeof candidate.id !== "string") {
      throw new StateFormatError("插件音色结构无效，已阻止覆盖。");
    }
    const voice = structuredClone(candidate) as VoiceRecord;
    if (voice.id === DEFAULT_VOICE_ID) {
      voice.kind = "source-passthrough";
      voice.origin = "source";
      voice.status = "ready";
    } else if (voice.id === BUILTIN_DFY_VOICE_ID) {
      continue;
    } else if (voice.kind === "builtin-rvc") {
      voice.kind = "custom-rvc";
      voice.origin = origins.has(voice.origin) && voice.origin !== "source"
        ? voice.origin
        : "imported";
    } else if (!origins.has(voice.origin)) {
      voice.origin = "trained";
    }
    voices.push(voice);
  }

  const source = voices.find((voice) => voice.id === DEFAULT_VOICE_ID);
  if (!source) voices.unshift(builtinVoice(timestamp));

  const previousBuiltin = rawVoices.find(
    (voice) =>
      isObject(voice) &&
      voice.id === BUILTIN_DFY_VOICE_ID &&
      typeof voice.createdAt === "string",
  );
  const installedRoot = previousBuiltin
    ? installedBuiltinRoot(previousBuiltin)
    : undefined;
  // A legacy mount without a configuration ID must be detected again.
  const builtin = builtinDfyVoice(previousBuiltin?.createdAt ?? timestamp, {
    storageRoot: installedRoot,
    externalMountId: previousBuiltin?.externalMountId,
    externalMountConfigId: previousBuiltin?.externalMountConfigId,
  });
  const sourceIndex = voices.findIndex((voice) => voice.id === DEFAULT_VOICE_ID);
  voices.splice(sourceIndex + 1, 0, builtin);
  return voices;
}

function installedBuiltinRoot(candidate: VoiceRecord): string | undefined {
  if (
    candidate.status !== "ready" ||
    candidate.sizeBytes !== BUILTIN_DFY_METADATA.sizeBytes ||
    candidate.modelSha256 !== BUILTIN_DFY_METADATA.modelSha256 ||
    candidate.indexSha256 !== BUILTIN_DFY_METADATA.indexSha256 ||
    typeof candidate.storageRoot !== "string" ||
    typeof candidate.modelPath !== "string" ||
    typeof candidate.indexPath !== "string" ||
    !candidate.storageRoot.trim() ||
    !isAbsolute(candidate.storageRoot) ||
    !isAbsolute(candidate.modelPath) ||
    !isAbsolute(candidate.indexPath)
  ) {
    return undefined;
  }
  const root = resolve(candidate.storageRoot);
  const assetRoot = join(root, BUILTIN_DFY_VOICE_ID);
  if (
    resolve(candidate.modelPath) !== join(assetRoot, "model.pth") ||
    resolve(candidate.indexPath) !== join(assetRoot, "voice.index")
  ) {
    return undefined;
  }
  return root;
}

/**
 * Owns the single plugin state document. Every write is serialised and only
 * publishes after ctx.config.save succeeds.
 */
export class StateRepository {
  readonly #access: ConfigAccess;
  readonly #file: string;
  readonly #listeners = new Set<(state: StateRoot) => void>();
  #cached: StateRoot | undefined;
  #tail: Promise<unknown> = Promise.resolve();

  constructor(access: ConfigAccess, file = "state.json") {
    this.#access = access;
    this.#file = file;
  }

  async read(): Promise<StateRoot> {
    if (this.#cached) return clone(this.#cached);
    return this.#serial(async () => {
      if (this.#cached) return clone(this.#cached);
      const raw = await this.#access.read<unknown>(this.#file);
      const rawRecord =
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : undefined;
      const rawVersion = rawRecord?.version;
      const migrateSettings = isObject(rawRecord?.settings) &&
        (rawRecord.settings.effects === undefined || rawRecord.settings.instrumental === undefined ||
          (Object.hasOwn(rawRecord.settings, "musicSite") && ((!sanitiseSavedMusicSite(rawRecord.settings.musicSite)) ||
            (isObject(rawRecord.settings.musicSite) && rawRecord.settings.musicSite.schema === "public-website-v1"))) ||
          (Object.hasOwn(rawRecord.settings, "musicSiteBackup") && (() => {
            const backup = sanitiseSavedMusicSite(rawRecord.settings.musicSiteBackup);
            const primary = sanitiseSavedMusicSite(rawRecord.settings.musicSite);
            return !backup || !primary || backup.url === primary.url || backup.revision === primary.revision ||
              (isObject(rawRecord.settings.musicSiteBackup) && rawRecord.settings.musicSiteBackup.schema === "public-website-v1");
          })()) ||
          ["siteUrl", "siteUrlConfigured", "randomSearchTerms"].some((key) => Object.hasOwn(rawRecord.settings as object, key)));
      const empty =
        !raw || (rawRecord !== undefined && Object.keys(rawRecord).length === 0);
      const state = empty ? initialiseState() : validateState(raw);
      this.#cached = state;
      if (empty || rawVersion !== STATE_VERSION || migrateSettings) {
        await this.#access.save(this.#file, state);
      }
      this.#notify(state);
      return clone(state);
    });
  }

  async update<T>(mutator: (state: StateRoot) => T | Promise<T>): Promise<T> {
    return this.#serial(async () => {
      if (!this.#cached) {
        const raw = await this.#access.read<unknown>(this.#file);
        this.#cached = Object.keys((raw as Record<string, unknown>) ?? {}).length
          ? validateState(raw)
          : initialiseState();
      }
      const next = clone(this.#cached);
      const result = await mutator(next);
      next.updatedAt = new Date().toISOString();
      await this.#access.save(this.#file, next);
      this.#cached = next;
      this.#notify(next);
      return result;
    });
  }

  async reload(): Promise<void> {
    await this.#serial(async () => {
      this.#cached = undefined;
    });
  }

  onChanged(listener: (state: StateRoot) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #notify(state: StateRoot): void {
    for (const listener of this.#listeners) {
      try {
        listener(structuredClone(state));
      } catch {
        // Listener failures must not roll back an already committed state file.
      }
    }
  }

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#tail.then(work, work);
    this.#tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

export class MemoryConfigAccess implements ConfigAccess {
  readonly values = new Map<string, unknown>();

  async read<T = Record<string, unknown>>(file = "config.json"): Promise<T> {
    const value = this.values.get(file);
    return clone((value ?? {}) as T);
  }

  async save<T>(file: string, value: T): Promise<void> {
    this.values.set(file, clone(value));
  }
}

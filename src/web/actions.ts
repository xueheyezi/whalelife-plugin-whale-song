/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { randomUUID } from "node:crypto";
import { readOriginalLrc, sameLrcName } from "../sources/attached-lyrics.ts";
import type { EmbeddedLyrics } from "../sources/embedded-lyrics.ts";
import { readMusicApiKey } from "../sources/opensubsonic.ts";
import { readJsonApiKey } from "../sources/json-api.ts";
import { matchesNamedSong } from "../sources/named-song.ts";
import { explicitMusicSite, isAutomaticMusicSite, isManualOnlyMusicHost, musicSiteForRevision, providerForMusicSite } from "../sources/configured-site.ts";
import { assertSafeHttpsUrl } from "../sources/pinned-https.ts";
import type { RemoteSong } from "../sources/types.ts";
import { singingEffects } from "../audio/effects.ts";
import {
  TRAINING_SELECTION_MAX,
  TRAINING_SELECTION_MIN,
} from "../audio/training.ts";
import {
  applySettingsPatch,
  ensureWritableDirectory,
  sanitizeVoiceName,
} from "../core/settings.ts";
import {
  BUILTIN_DFY_METADATA,
  BUILTIN_DFY_VOICE_ID,
  DEFAULT_VOICE_ID,
  builtinDfyVoice,
  removeStaleBuiltinMount,
  type CoverRequest,
  type OutputKind,
  type MusicSiteSlot,
  type QQDeliveryFormat,
  type RedactedState,
  type StateRoot,
  type VoiceRecord,
} from "../core/model.ts";
import {
  QQ_FILE_SAFE_MAX_BYTES,
  deliveryFormatOf,
  isQQDeliveryFormat,
  resolveTrustedMP3Delivery,
} from "../core/delivery.ts";
import {
  publicVoice,
  redactedState,
  type ComponentHealth,
} from "../core/redact.ts";
import type { StateRepository } from "../core/store.ts";
import { ExternalEngineError } from "../external/errors.ts";
import {
  unconfiguredExternalState,
  type ExternalEngineController,
} from "../external/controller.ts";
import type {
  ExternalEngineActionAdapter,
  ExternalEnginePublicState,
} from "../external/types.ts";
import type { JobQueue } from "../jobs/queue.ts";
import { PlaylistService } from "../library/playlists.ts";
import { TrackService } from "../library/tracks.ts";
import type { VoiceImportService } from "../library/voice-import.ts";
import { VoiceService } from "../library/voices.ts";
import type { CoverCoordinator } from "../pipeline/coordinator.ts";
import type { UploadStore } from "./uploads.ts";
import { HttpError, type WebActions, type WebRequestContext } from "./server.ts";

const OUTPUTS = new Set<OutputKind>(["full", "clip", "voice"]);

export interface WebTrainingAdapter {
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
  ): Promise<unknown>;
  cancel(jobId: string): Promise<unknown>;
  resume(jobId: string): Promise<unknown>;
  listJobs(): Promise<unknown[]>;
  estimate(steps: number): Promise<{
    minutesFor100Steps: number;
    measured: boolean;
  }>;
}

export interface RuntimeActionAdapter {
  prepare(
    input: {
      components: string[];
      directory: string;
      downloadDirectory: string;
      mode: "install" | "repair";
    },
    signal: AbortSignal,
  ): Promise<unknown>;
}

export type VoiceImportAdapter = Pick<VoiceImportService, "importVoice">;

export interface BuiltinVoiceInstallAdapter {
  install(signal?: AbortSignal): Promise<VoiceRecord>;
}

export interface WhaleSongActionOptions {
  repo: StateRepository;
  uploads: UploadStore;
  queue: JobQueue;
  coordinator: CoverCoordinator;
  playlists?: PlaylistService;
  tracks?: TrackService;
  voices?: VoiceService;
  voiceImports?: VoiceImportAdapter;
  builtinVoiceInstaller?: BuiltinVoiceInstallAdapter;
  training?: WebTrainingAdapter;
  runtime?: RuntimeActionAdapter;
  externalEngine?: ExternalEngineActionAdapter | ExternalEngineController;
  health: (refresh?: boolean) => Promise<{
    components: ComponentHealth[];
    onboardingComplete: boolean;
    qq: Omit<RedactedState["qq"], "fileApi"> & { fileApi?: boolean };
  }>;
}

function object(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${name}必须是对象。`);
  }
  return value as Record<string, unknown>;
}

function array(value: unknown, name: string, maximum: number): unknown[] {
  if (!Array.isArray(value) || value.length > maximum) {
    throw new Error(`${name}无效。`);
  }
  return value;
}

function bool(value: unknown, name: string, fallback?: boolean): boolean {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "boolean") throw new Error(`${name}必须是布尔值。`);
  return value;
}

function finite(
  value: unknown,
  name: string,
  minimum: number,
  maximum: number,
  fallback?: number,
): number {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < minimum || value > maximum) {
    throw new Error(`${name}必须在 ${minimum}–${maximum} 之间。`);
  }
  return value;
}

function identifier(value: unknown, name: string): string {
  if (typeof value !== "string" || !/^[a-f0-9-]{16,64}$/i.test(value)) {
    throw new Error(`${name}无效。`);
  }
  return value;
}

function voiceIdentifier(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{2,80}$/.test(value)) {
    throw new Error("音色 ID 无效。");
  }
  return value;
}

function queryText(value: unknown, name: string, maximum: number): string {
  if (typeof value !== "string") throw new Error(`${name}必须是文字。`);
  const cleaned = value.trim().replace(/[\u0000-\u001f\u007f]/g, "");
  if (!cleaned || Array.from(cleaned).length > maximum) throw new Error(`${name}无效或过长。`);
  return cleaned;
}

function publicSong(song: StateRoot["songs"][number]): Record<string, unknown> {
  return {
    id: song.id,
    title: song.title,
    artist: song.artist,
    source: song.source,
    sourceSite: song.sourceSite,
    durationSec: song.durationSec,
    sizeBytes: song.sizeBytes,
    sha256: song.sha256,
    createdAt: song.createdAt,
  };
}

function publicJob(job: StateRoot["jobs"][number]): Record<string, unknown> {
  return {
    id: job.id,
    status: job.status,
    progress: job.progress,
    outputKind: job.request.outputKind,
    createdAt: job.createdAt,
  };
}

export class WhaleSongActions implements WebActions {
  readonly #repo: StateRepository;
  readonly #uploads: UploadStore;
  readonly #queue: JobQueue;
  readonly #coordinator: CoverCoordinator;
  readonly #playlists: PlaylistService;
  readonly #tracks: TrackService;
  readonly #voices: VoiceService;
  readonly #voiceImports?: VoiceImportAdapter;
  readonly #builtinVoiceInstaller?: BuiltinVoiceInstallAdapter;
  readonly #training?: WebTrainingAdapter;
  readonly #runtime?: RuntimeActionAdapter;
  readonly #external?: ExternalEngineActionAdapter;
  readonly #health: WhaleSongActionOptions["health"];
  readonly #musicResults = new Map<string, { revision: string; expires: number; song: RemoteSong }>();
  #musicBusy = false;
  #measuring = false;

  constructor(options: WhaleSongActionOptions) {
    this.#repo = options.repo;
    this.#uploads = options.uploads;
    this.#queue = options.queue;
    this.#coordinator = options.coordinator;
    this.#playlists = options.playlists ?? new PlaylistService(options.repo);
    const queue = options.queue as JobQueue & {
      isBusy?: (jobId: string) => boolean;
    };
    this.#tracks =
      options.tracks ??
      new TrackService(options.repo, {
        isJobBusy: (jobId) =>
          typeof queue.isBusy === "function" ? queue.isBusy(jobId) : false,
      });
    this.#voices = options.voices ?? new VoiceService(options.repo);
    this.#voiceImports = options.voiceImports;
    this.#builtinVoiceInstaller = options.builtinVoiceInstaller;
    this.#training = options.training;
    this.#runtime = options.runtime;
    this.#external = options.externalEngine;
    this.#health = options.health;
  }

  async state(context: WebRequestContext): Promise<RedactedState> {
    const health = await this.#health();
    let state: StateRoot | undefined;
    let externalEngine: ExternalEnginePublicState;
    try {
      if (this.#external?.stateWithSnapshot) {
        ({ state, engine: externalEngine } = await this.#external.stateWithSnapshot(context.signal));
      } else {
        externalEngine = this.#external
          ? await this.#external.state(context.signal)
          : unconfiguredExternalState(false);
      }
    } catch (error) {
      if (context.signal?.aborted) throw error;
      externalEngine = {
        configured: true,
        effectiveBackend: "external",
        readyForCover: false,
        readyForTraining: false,
        trainingBackend: "external",
        status: "error",
        mode: null,
        detail: "外部引擎状态检查失败。",
        reasonCode: "unavailable",
        busy: true,
        capabilities: { cover: false, training: false },
      };
    }
    state ??= await this.#repo.read();
    if (externalEngine.reasonCode === "config_invalid" || externalEngine.reasonCode === "unavailable") {
      // Only hide unverified bindings on the response copy. The persisted
      // mount and default can be recovered when the config is readable again.
      removeStaleBuiltinMount(state);
    }
    const externalReady =
      externalEngine.effectiveBackend === "external" &&
      externalEngine.readyForCover;
    const directoriesReady = Boolean(
      state.settings.directories.tools &&
      state.settings.directories.songs &&
      state.settings.directories.exports &&
      state.settings.directories.voices,
    );
    const localReady = health.onboardingComplete && directoriesReady;
    const readyForCover =
      externalEngine.effectiveBackend === "external"
        ? externalReady
        : localReady;
    const rendered = redactedState(
      state,
      {
        ...health,
        onboardingComplete: readyForCover,
        externalEngine: {
          ...externalEngine,
          readyForCover,
        },
      },
      context,
    );
    if (!context.remote) for (const slot of ["primary","backup"] as const) {
      const field = slot === "primary" ? "musicSite" : "musicSiteBackup";
      const site = state.settings[field];
      if (!site) continue;
      const web = site.schema === "manual-website-v1" || site.schema === "public-website-v1";
      const auto = isAutomaticMusicSite(site);
      rendered.config[field].mode = web ? "website" : site.schema === "authorized-json-api-v1" ? "json-api" : "library";
      rendered.config[field].automatic = auto;
      rendered.config[field].schema = site.schema;
      rendered.config[field].credentialReady = web || (auto && (this.#coordinator.configuredMusicReady?.(site.revision,slot,site) ?? false));
      if (auto && site.schema === "authorized-json-api-v1") {
        rendered.config[field].apiProfile = structuredClone(site.apiProfile);
        rendered.config[field].apiAuthorityConfirmed = true;
      }
    }
    if (this.#training) {
      rendered.jobs = [...rendered.jobs, ...(await this.#training.listJobs())] as typeof rendered.jobs;
      (rendered as RedactedState & {
        trainingEstimate?: { minutesFor100Steps: number; measured: boolean };
      }).trainingEstimate = await this.#training.estimate(100);
    }
    return rendered;
  }

  async action(
    action: string,
    payload: Record<string, unknown>,
    context: WebRequestContext,
  ): Promise<unknown> {
    switch (action) {
      case "save-music-site":
        return this.#saveMusicSite(payload, context);
      case "search-music-site":
        return this.#searchMusicSite(payload, context);
      case "measure-music-site":
        return this.#measureMusicSite(payload, context);
      case "import-music-site":
        return this.#importMusicSite(payload, context);
      case "refresh-state":
        await this.#health(true);
        return { refreshed: true };
      case "save-config":
      case "choose-dir":
        return this.#saveConfig(payload, context);
      case "import-local-song":
        return this.#importLocalSongs(payload);
      case "save-original-lyrics":
        return this.#saveOriginalLyrics(payload);
      case "start-cover":
        return this.#startCover(payload);
      case "cancel-job":
        return publicJob(await this.#queue.cancel(identifier(payload.jobId, "任务 ID")));
      case "resume-job":
        return publicJob(await this.#queue.resume(identifier(payload.jobId, "任务 ID")));
      case "retry-delivery":
        return publicJob(
          await this.#queue.retryDelivery(
            identifier(payload.jobId, "任务 ID"),
            payload.format === undefined
              ? undefined
              : this.#deliveryFormat(payload.format),
          ),
        );
      case "player-qq-targets":
        if (context.remote) throw new HttpError(403, "请在主机播放器选择收件人。");
        return this.#queue.playerRecipients(identifier(payload.trackId, "成品 ID"));
      case "send-player-track":
        if (context.remote || payload.confirmed !== true) throw new HttpError(403, "请在主机播放器确认发送。");
        return this.#sendTrack({ ...payload, format: "file" }, identifier(payload.recipientJobId, "收件人记录"));
      case "send-track":
        return this.#sendTrack(payload);
      case "set-default-voice":
        return publicVoice(await this.#voices.setDefault(payload));
      case "rename-voice":
        return publicVoice(await this.#voices.rename(payload));
      case "delete-voice":
        return this.#voices.remove(payload);
      case "import-voice":
        if (!this.#voiceImports) throw new Error("已有音色导入服务尚未就绪。");
        return publicVoice(
          await this.#voiceImports.importVoice(payload, context.signal),
        );
      case "install-builtin-voice":
        return this.#installBuiltinVoice(payload, context);
      case "detect-external-voice":
        return this.#detectExternalVoice(payload, context);
      case "create-playlist":
        return this.#playlists.create(payload);
      case "edit-playlist":
        return this.#editPlaylist(payload);
      case "delete-playlist":
        return this.#playlists.remove(payload);
      case "delete-track":
        return this.#tracks.remove(payload);
      case "start-training":
        return this.#startTraining(payload);
      case "cancel-training":
        return this.#cancelTraining(payload);
      case "resume-training":
        return this.#resumeTraining(payload);
      case "pair-lan":
        return this.#lanStatus(context);
      case "prepare-runtime":
        return this.#prepareRuntime(payload, context);
      case "upgrade-external-engine-https": {
        if (context.remote) throw new HttpError(403, "外部引擎只能在主机页面迁移。");
        const { sourceUrl, url, token } = payload;
        if (typeof sourceUrl !== "string" || typeof url !== "string" ||
            (token !== undefined && typeof token !== "string")) {
          throw new HttpError(400, "HTTPS 迁移参数无效。");
        }
        const upgrade = this.#external?.upgradeToHttps?.bind(this.#external);
        if (!upgrade) throw new Error("外部引擎服务尚未就绪。");
        await this.#runExternalAction(() => upgrade({ sourceUrl, url, token }, context.signal));
        return { upgraded: true };
      }
      case "save-external-engine":
        if (context.remote) throw new HttpError(403, "外部引擎只能在主机页面配置。");
        return this.#saveExternalEngine(payload, context);
      case "test-external-engine":
        if (context.remote) throw new HttpError(403, "外部引擎只能在主机页面测试。");
        return this.#testExternalEngine(context);
      case "clear-external-engine":
        if (context.remote) throw new HttpError(403, "外部引擎只能在主机页面清除。");
        return this.#clearExternalEngine(context);
      default:
        throw new Error("不支持的操作。");
    }
  }

  async #saveMusicSite(payload: Record<string, unknown>, context: WebRequestContext) {
    if (context.remote) throw new HttpError(403, "请在 WhaleLife 主机页面管理音乐网站。");
    if (this.#musicBusy || this.#measuring) throw new HttpError(409,"请等待音乐库操作完成。");
    const slot: MusicSiteSlot = payload.slot === undefined || payload.slot === "primary" ? "primary" :
      payload.slot === "backup" ? "backup" : (()=>{throw new HttpError(400,"音乐来源槽位无效。");})();
    const field = slot === "primary" ? "musicSite" : "musicSiteBackup";
    const otherField = slot === "primary" ? "musicSiteBackup" : "musicSite";
    const clear = payload.url === null || (typeof payload.url === "string" && !payload.url.trim());
    this.#musicBusy = true;
    try {
      const settings=(await this.#repo.read()).settings;
      const previous=settings[field];
      const setting = clear ? undefined : explicitMusicSite(
        payload.url,
        payload.confirmed,
        payload.qqFallback,
        payload.studioLyricsConsent,
        payload.mode,
        payload.apiProfile,
        payload.apiAuthorityConfirmed,
        payload.provider,
        payload.qqLyricsConsent,
      );
      if (setting && slot === "backup" && !settings.musicSite) throw new Error("先保存主来源，再配置备选网址。");
      if (setting && settings[otherField]?.url === setting.url) throw new Error("主来源与备选来源需使用不同的服务地址。");
      const automatic=isAutomaticMusicSite(setting);
      const publicWebsite=setting?.schema === "public-website-v1";
      const credentialed=automatic && !publicWebsite;
      const generic=automatic && setting.schema === "authorized-json-api-v1";
      const noAuth=generic && setting.apiProfile.auth === "none";
      const rawKey=payload.apiKey;
      if (rawKey!==undefined && typeof rawKey!=="string") throw new Error("密钥必须是文字。");
      const hasKey=!!setting && typeof rawKey==="string" && Boolean(rawKey.trim());
      if (hasKey && (!credentialed || noAuth)) throw new Error("此来源不接受密钥。请检查来源模式和接口认证方式。");
      const apiKey=hasKey ? (generic ? readJsonApiKey(rawKey) : readMusicApiKey(rawKey)) : undefined;
      if (setting && credentialed && !noAuth && !apiKey &&
        (previous?.schema !== setting.schema ||
          !this.#coordinator.canReuseMusicCredential?.(previous.revision,setting.url,slot,setting))) {
        throw new Error("请输入此来源单独生成的 API Key/Bearer Token；切换地址、接口配置或宿主重启后必须重新输入。");
      }
      await this.#repo.update(state => {
        if (setting) state.settings[field] = setting;
        else {
          delete state.settings[field];
          if (slot === "primary") delete state.settings.musicSiteBackup;
        }
      });
      if (!setting || !credentialed) this.#coordinator.clearMusicCredential?.(slot);
      else if (noAuth) this.#coordinator.setMusicCredential?.(setting.revision,setting.url,"",slot,setting);
      else if (apiKey) this.#coordinator.setMusicCredential?.(setting.revision,setting.url,apiKey,slot,setting);
      else if (previous) this.#coordinator.reuseMusicCredential?.(previous.revision,setting.revision,setting.url,slot,setting);
      if (slot === "primary" && !setting) this.#coordinator.clearMusicCredential?.("backup");
      this.#musicResults.clear();
      return { enabled: Boolean(setting), ...(generic ? {validated:true} : {}) };
    } finally { this.#musicBusy = false; }
  }

  async #searchMusicSite(payload: Record<string, unknown>, context: WebRequestContext) {
    if (context.remote) throw new HttpError(403,"请在 WhaleLife 主机页面搜索授权音乐库。");
    const {musicSite:primary,musicSiteBackup:backup} = (await this.#repo.read()).settings;
    if (!primary) throw new Error("尚未启用网站搜索；请在主机页面手动填写并保存。");
    const selectBackup = payload.slot === "backup";
    if (payload.slot !== undefined && !selectBackup && payload.slot !== "primary") throw new HttpError(400,"音乐来源槽位无效。");
    if ((selectBackup && !isAutomaticMusicSite(backup)) ||
        (!selectBackup && !isAutomaticMusicSite(primary))) {
      const target = selectBackup ? backup : primary;
      const siteUrl = target ? new URL(target.url) : undefined;
      const manualOnlyHost = siteUrl ? isManualOnlyMusicHost(siteUrl) : false;
      throw new HttpError(400, manualOnlyHost
        ? "该网站为手动原站模式：请点击「打开原站」在浏览器中自行下载，再选择「导入音频和歌词」，插件不会在后台访问该网站。"
        : "旧版普通网站入口只支持打开原站；请重新保存该地址以启用自动搜索，或选择已配置的备选来源。");
    }
    const query = typeof payload.query === "string" ? payload.query.trim() : "";
    if (!query || Array.from(query).length > 120 || /[\x00-\x1f\x7f]/.test(query)) throw new Error("歌曲搜索参数无效。");
    if (payload.artist !== undefined && (typeof payload.artist !== "string" || Array.from(payload.artist).length > 120 || /[\x00-\x1f\x7f]/.test(payload.artist))) throw new Error("歌手搜索参数无效。");
    const artist=typeof payload.artist === "string" ? payload.artist.trim() || undefined : undefined;
    if (this.#musicBusy || this.#measuring) throw new HttpError(409, "正在处理前一个网站请求。");
    this.#musicBusy = true;
    this.#musicResults.clear();
    try {
      const signal = AbortSignal.any([AbortSignal.timeout(50_000), ...(context.signal ? [context.signal] : [])]);
      const {songs,site,slot} = selectBackup && isAutomaticMusicSite(backup)
        ? {songs:await this.#coordinator.searchConfiguredMusic(query,providerForMusicSite(backup),backup.revision,signal,artist),site:backup,slot:"backup" as const}
        : await this.#coordinator.searchConfiguredMusicSources(query,primary.revision,signal,{artist});
      const source = new URL(site.url);
      const selected = artist ? songs.filter(song => matchesNamedSong({title:query,artist},song.title,song.artist)) : songs;
      const safePageUrl = (song: RemoteSong): string | undefined => {
        if (!song.pageUrl || song.provider !== "website") return undefined;
        try {
          const page = assertSafeHttpsUrl(song.pageUrl);
          if (page.origin !== source.origin || page.pathname === "/") return undefined;
          return page.href;
        } catch { return undefined; }
      };
      return { sourceSlot:slot, results: selected.slice(0, 30).map(song => {
        const id = randomUUID();
        this.#musicResults.set(id, { revision: site.revision, expires: Date.now() + 5 * 60_000, song });
        const pageUrl = safePageUrl(song);
        return { id, title: song.title.slice(0, 160), artist: song.artist.slice(0, 100),
          sourceSlot:slot, sourceLabel:source.hostname,
          sourceMode:site.schema==="authorized-json-api-v1"?"json-api":site.schema==="public-website-v1"?"website":"library",
          autoLyrics:site.studioAutoLyrics === true,
          durationSec: song.durationSec, quality: song.quality, mayHaveCompanion: Boolean(song.mayHaveCompanion),
          ...(pageUrl ? {pageUrl} : {}) };
      }) };
    } finally { this.#musicBusy = false; }
  }

  async #measureMusicSite(payload: Record<string, unknown>, context: WebRequestContext) {
    if (context.remote || payload.confirmed !== true) throw new HttpError(403,"请在主机确认查询音乐库的曲目信息。");
    if (this.#measuring || this.#musicBusy) throw new HttpError(409,"请等待上一次网站请求完成。");
    const ids = [...new Set(array(payload.ids,"待检测歌曲",30).map(id=>identifier(id,"搜索结果")))];
    this.#measuring = true;
    try {
      const settings = (await this.#repo.read()).settings;
      const signal = AbortSignal.any([AbortSignal.timeout(20_000), ...(context.signal ? [context.signal] : [])]);
      const measured: Record<string,number> = {};
      const worker = async () => {
        while (ids.length && !signal.aborted) {
          const id = ids.shift()!;
          const entry = this.#musicResults.get(id);
          if (!entry || !musicSiteForRevision(settings,entry.revision) || entry.expires <= Date.now()) continue;
          try {
            const seconds = entry.song.durationSec ?? await this.#coordinator.measureConfiguredSong(entry.song,entry.revision,signal);
            if (seconds) measured[id] = seconds;
          } catch { /* Unknown duration must not prevent a later user-approved import. */ }
        }
      };
      await Promise.all([worker(),worker(),worker()]);
      return { measured };
    } finally { this.#measuring = false; }
  }

  async #importMusicSite(payload: Record<string, unknown>, context: WebRequestContext) {
    if (context.remote) throw new HttpError(403,"请在 WhaleLife 主机页面从授权音乐库导入。");
    const id = identifier(payload.resultId, "搜索结果");
    const entry = this.#musicResults.get(id);
    const setting = musicSiteForRevision((await this.#repo.read()).settings,entry?.revision)?.site;
    if (payload.confirmed !== true || !entry || !isAutomaticMusicSite(setting) || entry.expires <= Date.now()) {
      throw new Error("请重新搜索，选择结果并确认你有权下载和使用。");
    }
    if (this.#musicBusy || this.#measuring) throw new HttpError(409, "正在处理前一个网站请求。");
    this.#musicBusy = true;
    // An approved result can start exactly one download path. A refusal cannot
    // turn into a second automated request through another browser or source.
    this.#musicResults.delete(id);
    try {
      const signal = AbortSignal.any([AbortSignal.timeout(90_000), ...(context.signal ? [context.signal] : [])]);
      const wantsLyrics = setting?.studioAutoLyrics === true || payload.lyricsConfirmed === true;
      const song = await this.#coordinator.importConfiguredMusic(
        entry.song,
        entry.revision,
        signal,
        {lyrics:wantsLyrics},
      );
      let lyricStatus: "saved" | "unavailable" | "kept" | undefined;
      if (wantsLyrics) {
        lyricStatus = "unavailable";
        try {
          const known = (await this.#repo.read()).songs.find(row=>row.id===song.id);
          if (known?.attachedLyrics) lyricStatus = "kept";
          else if (entry.song.mayHaveCompanion) {
            const lyrics = await this.#coordinator.downloadConfiguredCompanion(entry.song,entry.revision,signal);
            if (lyrics && await this.#storeOriginalLyrics(song.id,lyrics,false,entry.revision)) lyricStatus = "saved";
          }
        } catch { /* Audio is already saved. Failure of the optional LRC never rolls it back. */ }
      }
      return { id: song.id, title: song.title, artist: song.artist, durationSec: song.durationSec, lyricStatus };
    } finally { this.#musicBusy = false; }
  }

  async #saveConfig(payload: Record<string, unknown>, context: WebRequestContext): Promise<unknown> {
    const rawPatch = payload.patch === undefined ? {} : object(payload.patch, "设置补丁");
    const patch: Record<string, unknown> = {};
    const allowed = new Set([
      "directories",
      "runtime",
      "defaultVoiceId",
      "defaultKeySemitones",
      "defaultOutputKind",
      "defaultClipSeconds",
      "voiceClipSeconds",
      "effects",
      "instrumental",
      "keepHarmony",
      "eqAndDeartifact",
      "loudnessTarget",
    ]);
    for (const key of Object.keys(rawPatch)) {
      if (!allowed.has(key)) throw new Error("设置包含未知字段。");
      patch[key] = rawPatch[key];
    }
    const pathKey = payload.pathKey;
    const rawPath = payload.path;
    if (pathKey !== undefined || rawPath !== undefined) {
      if (typeof pathKey !== "string" || typeof rawPath !== "string") {
        throw new Error("目录设置需要 pathKey 与 path。");
      }
      const mapped =
        pathKey === "downloads" || pathKey === "songs"
          ? "songs"
          : pathKey === "tools" || pathKey === "exports" || pathKey === "voices"
            ? pathKey
            : "";
      if (!mapped) throw new Error("目录用途无效。");
      patch.directories = {
        ...(patch.directories && typeof patch.directories === "object"
          ? (patch.directories as Record<string, unknown>)
          : {}),
        [mapped]: rawPath,
      };
    }
    const rawPaths = rawPatch.paths ?? rawPatch.dirs;
    if (rawPaths !== undefined) {
      const paths = object(rawPaths, "目录设置");
      const directories: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(paths)) {
        const mapped =
          key === "downloads" || key === "songs"
            ? "songs"
            : key === "tools" || key === "exports" || key === "voices"
              ? key
              : "";
        if (!mapped) throw new Error("目录用途无效。");
        directories[mapped] = value;
      }
      patch.directories = {
        ...(patch.directories && typeof patch.directories === "object"
          ? (patch.directories as Record<string, unknown>)
          : {}),
        ...directories,
      };
    }
    const hostOnly =
      patch.directories !== undefined ||
      patch.runtime !== undefined ||
      payload.path !== undefined;
    if (hostOnly && context.remote) {
      throw new HttpError(403, "手机或局域网会话不能查看或修改主机目录。");
    }
    if (Object.keys(patch).length === 0) throw new Error("没有可保存的设置。");

    const current = await this.#repo.read();
    const proposed = applySettingsPatch(current, patch);
    for (const key of ["tools", "songs", "exports", "voices"] as const) {
      if (proposed.directories[key] && proposed.directories[key] !== current.settings.directories[key]) {
        await ensureWritableDirectory(proposed.directories[key]);
      }
    }
    await this.#repo.update((state) => {
      state.settings = applySettingsPatch(state, patch);
    });
    await this.#health(true);
    return { saved: true };
  }

  async #storeOriginalLyrics(songId: string, lyrics: EmbeddedLyrics | undefined, replace: boolean, revision?: string) {
    return await this.#repo.update(state=>{
      const song = state.songs.find(row=>row.id===songId);
      if (!song || (revision && !musicSiteForRevision(state.settings,revision)) ||
        (!replace && song.attachedLyrics)) return false;
      const generic = revision && musicSiteForRevision(state.settings,revision)?.site.schema === "authorized-json-api-v1";
      if (generic && lyrics && (!lyrics.timed || (typeof song.durationSec==="number" &&
        lyrics.rows.some(row=>row.text && row.ms!==null && row.ms>(song.durationSec!+3)*1000)))) return false;
      if (lyrics) song.attachedLyrics = lyrics;
      else delete song.attachedLyrics;
      return true;
    });
  }

  async #saveOriginalLyrics(payload: Record<string, unknown>) {
    const id = identifier(payload.songId,"原曲 ID");
    const remove = payload.lyrics === null;
    const lyrics = remove ? undefined : readOriginalLrc(payload.lyrics);
    if (!remove && !lyrics) throw new Error("请选择不超过 32 KiB 的 UTF-8 LRC，且需要有效时间戳。");
    const saved = await this.#storeOriginalLyrics(id,lyrics,true);
    if (!saved) throw new Error("找不到对应的原曲。");
    return { hasAttachedLyrics: !remove };
  }

  async #importLocalSongs(payload: Record<string, unknown>): Promise<unknown> {
    const ids = [...new Set(array(payload.uploadIds, "上传列表", 100).map((id) => identifier(id, "上传 ID")))];
    if (!ids.length) throw new Error("请至少上传一首原曲。");
    const imported: Record<string, unknown>[] = [];
    const pairs = Array.isArray(payload.lyricPairs) ? payload.lyricPairs.slice(0,20) : [];
    const uploadNames = new Map((await this.#repo.read()).uploads
      .filter(row=>row.purpose==="song" && ids.includes(row.id)).map(row=>[row.id,row.name]));
    const signal = AbortSignal.timeout(5 * 60_000);
    for (const id of ids) {
      const asset = await this.#coordinator.importUploadedSong(id, signal);
      await this.#uploads.remove(id);
      const candidates = pairs.filter(pair=>pair && typeof pair === "object" && pair.uploadId===id);
      let lyricLinked = false;
      if (candidates.length === 1 && sameLrcName(candidates[0].name,uploadNames.get(id) ?? "")) {
        const lyrics = readOriginalLrc(candidates[0].lyrics);
        if (lyrics) lyricLinked = await this.#storeOriginalLyrics(asset.id,lyrics,false);
      }
      imported.push({
        id: asset.id,
        ...(lyricLinked ? { lyricLinked: true } : {}),
        title: asset.title,
        artist: asset.artist,
        durationSec: asset.durationSec ?? null,
        sizeBytes: asset.bytes,
        sha256: asset.sha256,
      });
    }
    return { imported };
  }

  async #startCover(payload: Record<string, unknown>): Promise<unknown> {
    const state = await this.#repo.read();
    const songId = identifier(payload.songId, "原曲 ID");
    const voiceId = voiceIdentifier(payload.voiceId);
    if (!state.songs.some((song) => song.id === songId)) throw new Error("找不到选择的本机原曲。");
    const selectedVoice = state.voices.find(
      (voice) => voice.id === voiceId && voice.status === "ready",
    );
    if (!selectedVoice) {
      throw new Error("所选音色尚未就绪。");
    }
    if (
      selectedVoice.id === DEFAULT_VOICE_ID ||
      selectedVoice.kind === "source-passthrough"
    ) {
      throw new Error("原声伴唱已停用，请选择大肥鱼或自定义音色。");
    }
    const outputFlags = object(payload.outputs, "成品选项");
    const full = bool(outputFlags.full, "整首选项", false);
    const clip = bool(outputFlags.clip, "片段选项", false);
    const voice = bool(outputFlags.voice, "语音条选项", false);
    if (!full && !clip && !voice) throw new Error("请至少选择一种成品。");

    const clipOptions = object(payload.clip ?? {}, "片段设置");
    const voiceOptions = object(payload.voice ?? {}, "语音条设置");
    const processing = object(payload.processing ?? {}, "音频处理设置");
    const clipStart = Math.round(finite(clipOptions.startSec, "片段起点", 0, 86_400, 0));
    const clipSeconds = Math.round(finite(clipOptions.seconds, "片段长度", 5, 600, 30));
    const voiceMode = voiceOptions.mode ?? "clip";
    if (voiceMode !== "clip" && voiceMode !== "full") throw new Error("语音条范围无效。");
    const voiceSeconds = Math.round(finite(voiceOptions.seconds, "语音条长度", 5, 600, 30));
    const pitch = Math.round(finite(processing.pitch, "升降调", -12, 12, state.settings.defaultKeySemitones));
    const effects = singingEffects(processing.effects, state.settings.effects);
    const keepHarmony = bool(processing.keepHarmony, "保留和声", state.settings.keepHarmony);
    const eqAndDeartifact = bool(
      processing.eqDeblur,
      "EQ 与去伪影",
      state.settings.eqAndDeartifact,
    );
    const loudnessTarget = bool(
      processing.loudnessMatch,
      "响度平衡",
      state.settings.loudnessTarget,
    );
    const instrumental = bool(processing.instrumental, "混入伴奏", state.settings.instrumental);

    const base = {
      songId,
      voiceId,
      voiceMode: "rvc" as const,
      keySemitones: pitch,
      effects,
      autoHarmony: processing.keepHarmony === undefined,
      keepHarmony,
      eqAndDeartifact,
      loudnessTarget,
      instrumental,
      deliverToQQ: false,
    } satisfies Omit<CoverRequest, "outputKind">;
    const requests: CoverRequest[] = [];
    if (full) requests.push({ ...base, outputKind: "full" });
    if (clip) {
      requests.push({
        ...base,
        outputKind: "clip",
        clipStartSec: clipStart,
        clipDurationSec: clipSeconds,
      });
    }
    if (voice) {
      requests.push({
        ...base,
        outputKind: "voice",
        ...(voiceMode === "clip"
          ? { clipStartSec: clipStart, clipDurationSec: voiceSeconds }
          : {}),
      });
    }
    const jobs = [];
    for (const request of requests) jobs.push(publicJob(await this.#queue.enqueue(request)));
    return { jobs };
  }

  async #sendTrack(payload: Record<string, unknown>, recipientJobId?: string): Promise<unknown> {
    const format: QQDeliveryFormat =
      payload.format === undefined
        ? "voice"
        : this.#deliveryFormat(payload.format);
    const health = await this.#health(true);
    if (!health.qq.available) {
      throw new Error(health.qq.detail || "官方 QQ 插件当前离线。");
    }
    if (format === "file" && health.qq.fileApi !== true) {
      throw new Error(
        "当前官方 QQ 插件不支持公开音频文件接口，需要 0.32.0 或更新版本。",
      );
    }
    if (format === "voice" && health.qq.voiceApi !== true) {
      throw new Error("当前官方 QQ 插件不支持 WAV 语音条公开接口。");
    }
    const trackId = identifier(payload.trackId, "成品 ID");
    const state = await this.#repo.read();
    const track = state.tracks.find((entry) => entry.id === trackId);
    if (!track) throw new Error("找不到这首歌的成品。");
    const job = state.jobs.find(
      (entry) => entry.trackId === trackId && (recipientJobId !== undefined || (entry.request.qqTarget && entry.request.deliverToQQ)),
    );
    if (!job) {
      throw new Error("这首歌没有可信的 QQ 私聊来源；请从主人 QQ 私聊里点歌发送。");
    }
    const deliveries = {
      ...(job.deliveries ?? {}),
      ...(job.delivery
        ? { [deliveryFormatOf(job.delivery)]: job.delivery }
        : {}),
    };
    const targetDelivery = deliveries[format];
    if (targetDelivery?.state === "sent") {
      throw new Error("这项 QQ 投递已经确认发送，不会重复提交。");
    }
    if (
      Object.values(deliveries).some(
        (delivery) => delivery?.state === "uncertain",
      ) ||
      targetDelivery?.state === "submitting"
    ) {
      throw new Error("这首歌没有待发送结果，或发送结果未知；禁止重复提交。");
    }
    if (
      targetDelivery &&
      !["pending", "not_sent"].includes(targetDelivery.state) &&
      !(recipientJobId !== undefined && targetDelivery.state === "not_requested")
    ) {
      throw new Error("这首歌当前投递状态不允许重新提交。");
    }
    if (format === "file") {
      const verified = await resolveTrustedMP3Delivery(
        track,
        QQ_FILE_SAFE_MAX_BYTES,
        state.settings.directories.exports,
      );
      if (!verified.ok) throw new Error(verified.error);
    } else if (
      track.mimeType !== "audio/wav" ||
      track.sizeBytes > state.settings.maxQQVoiceBytes
    ) {
      throw new Error("这件成品不符合 QQ WAV 语音条发送条件。");
    }
    // Client-provided action IDs are intentionally ignored: the queue derives
    // the stable server-side action ID from the trusted job and format.
    return publicJob(await (recipientJobId === undefined
      ? this.#queue.retryDelivery(job.id, format)
      : this.#queue.retryDelivery(job.id, format, recipientJobId)));
  }

  async #editPlaylist(payload: Record<string, unknown>): Promise<unknown> {
    const playlistId = queryText(payload.playlistId, "歌单 ID", 80);
    const state = await this.#repo.read();
    const current = state.playlists.find((entry) => entry.id === playlistId);
    if (!current) throw new Error("找不到这个歌单。");
    if (!Array.isArray(payload.trackIds)) {
      return this.#playlists.edit(payload);
    }
    const next = array(payload.trackIds, "成品列表", 1000).map((id) => identifier(id, "成品 ID"));
    const nextSet = new Set(next);
    const currentSet = new Set(current.trackIds);
    return this.#playlists.edit({
      playlistId,
      ...(payload.name !== undefined ? { name: payload.name } : {}),
      addTrackIds: next.filter((id) => !currentSet.has(id)),
      removeTrackIds: current.trackIds.filter((id) => !nextSet.has(id)),
      order: next,
    });
  }

  async #startTraining(payload: Record<string, unknown>): Promise<unknown> {
    if (!this.#training) throw new Error("自动训练服务尚未就绪。");
    const state = await this.#repo.read();
    const name = sanitizeVoiceName(
      payload.name,
      state.voices.map((voice) => voice.name),
    );
    const steps = Math.round(
      finite(
        payload.steps,
        "训练步数",
        TRAINING_SELECTION_MIN,
        TRAINING_SELECTION_MAX,
      ),
    );
    const uploadIds = array(payload.uploadIds ?? [], "训练上传列表", 1000).map((id) =>
      identifier(id, "上传 ID"),
    );
    const collectionId =
      typeof payload.collectionId === "string" && payload.collectionId
        ? payload.collectionId
        : "";
    if (!uploadIds.length && !collectionId) throw new Error("请选择长音频或一组训练样本。");
    const outputDirectory = state.settings.directories.voices
      ? (await ensureWritableDirectory(state.settings.directories.voices)).path
      : "";
    if (!outputDirectory) throw new Error("请先在设置中选择音色模型目录。");
    return this.#training.start(
      {
        name,
        steps,
        uploadIds,
        collectionId,
        outputDirectory,
        ...(payload.externalUploadConfirmed === true
          ? { externalUploadConfirmed: true }
          : {}),
      },
      AbortSignal.timeout(30_000),
    );
  }

  async #cancelTraining(payload: Record<string, unknown>): Promise<unknown> {
    if (!this.#training) throw new Error("自动训练服务尚未就绪。");
    return this.#training.cancel(queryText(payload.jobId, "训练任务 ID", 100));
  }

  async #installBuiltinVoice(
    payload: Record<string, unknown>,
    context: WebRequestContext,
  ): Promise<unknown> {
    if (context.remote) {
      throw new HttpError(403, "内置大肥鱼音色只能在主机页面下载并安装。");
    }
    if (Object.keys(payload).length) {
      throw new Error("安装内置大肥鱼音色不接受下载地址、安装目录或其他参数。");
    }
    if (!this.#builtinVoiceInstaller) {
      throw new Error("内置大肥鱼音色安装服务尚未就绪。");
    }
    return publicVoice(
      await this.#builtinVoiceInstaller.install(
        context.signal ?? new AbortController().signal,
      ),
    );
  }

  async #detectExternalVoice(
    payload: Record<string, unknown>,
    context: WebRequestContext,
  ): Promise<unknown> {
    if (Object.keys(payload).length) {
      throw new Error("检测外部声线不接受下载地址、安装目录或其他参数。");
    }
    if (!this.#external || typeof this.#external.withMountedVoices !== "function") {
      throw new Error("外部引擎服务尚未就绪。");
    }
    const record = await this.#runExternalAction(() =>
      this.#external!.withMountedVoices!(async (voices, configId) => {
        const matched = voices.find(
          (voice) =>
            voice.model.sha256 === BUILTIN_DFY_METADATA.modelSha256 &&
            voice.index?.sha256 === BUILTIN_DFY_METADATA.indexSha256,
        );
        if (!matched) {
          throw new HttpError(
            400,
            "外部引擎未检测到大肥鱼声线：请确认已在引擎宿主机挂载 yu01.pth 与对应 index 文件并重启或刷新引擎后重试。",
          );
        }
        return this.#repo.update((state) => {
          const index = state.voices.findIndex((voice) => voice.id === BUILTIN_DFY_VOICE_ID);
          const current = state.voices[index];
          const now = new Date().toISOString();
          const updated = builtinDfyVoice(current?.createdAt ?? now, {
            storageRoot: current?.storageRoot,
            externalMountId: matched.id,
            externalMountConfigId: configId,
          });
          updated.updatedAt = now;
          if (index >= 0) state.voices[index] = updated;
          else state.voices.push(updated);
          if (state.settings.defaultVoiceId === DEFAULT_VOICE_ID) {
            state.settings.defaultVoiceId = updated.id;
          }
          return updated;
        });
      }, context.signal),
    );
    return publicVoice(record);
  }

  async #resumeTraining(payload: Record<string, unknown>): Promise<unknown> {
    if (!this.#training) throw new Error("自动训练服务尚未就绪。");
    return this.#training.resume(
      queryText(payload.jobId, "训练任务 ID", 100),
    );
  }

  async #prepareRuntime(
    payload: Record<string, unknown>,
    context: WebRequestContext,
  ): Promise<unknown> {
    if (!this.#runtime) throw new Error("受控工具安装服务尚未就绪。");
    if (context.remote) throw new Error("只能在主机页面选择和安装工具。");
    const state = await this.#repo.read();
    if (!state.settings.directories.tools) throw new Error("请先选择工具安装目录。");
    if (!state.settings.directories.songs) {
      throw new Error("请先选择原曲下载目录，安装包会先下载到那里。");
    }
    const mode = payload.mode ?? "install";
    if (mode !== "install" && mode !== "repair") {
      throw new Error("工具安装模式无效。");
    }
    const components = Array.isArray(payload.components)
      ? payload.components
          .filter((item): item is string => typeof item === "string")
          .filter((item) => /^[a-z][a-z0-9_-]{1,30}$/.test(item))
          .slice(0, 16)
      : [];
    if (!components.length) throw new Error("请选择需要安装或修复的工具。");
    return this.#runtime.prepare(
      {
        components: [...new Set(components)],
        directory: (await ensureWritableDirectory(state.settings.directories.tools)).path,
        downloadDirectory: (await ensureWritableDirectory(state.settings.directories.songs)).path,
        mode,
      },
      context.signal ?? new AbortController().signal,
    );
  }

  async #saveExternalEngine(
    payload: Record<string, unknown>,
    context: WebRequestContext,
  ): Promise<unknown> {
    if (!this.#external) throw new Error("外部引擎服务尚未就绪。");
    if (typeof payload.url !== "string") throw new Error("外部引擎地址无效。");
    if (
      payload.token !== undefined &&
      typeof payload.token !== "string"
    ) {
      throw new Error("外部引擎访问令牌格式无效。");
    }
    if (
      payload.clearToken !== undefined &&
      typeof payload.clearToken !== "boolean"
    ) {
      throw new Error("清除令牌选项无效。");
    }
    const status = await this.#runExternalAction(() =>
      this.#external!.save(
        {
          url: payload.url as string,
          ...(payload.token !== undefined
            ? { token: payload.token as string }
            : {}),
          ...(payload.clearToken !== undefined
            ? { clearToken: payload.clearToken as boolean }
            : {}),
        },
        context.signal,
      ),
    );
    return { saved: true, externalEngine: status };
  }

  async #testExternalEngine(context: WebRequestContext): Promise<unknown> {
    if (!this.#external) throw new Error("外部引擎服务尚未就绪。");
    const status = await this.#runExternalAction(() =>
      this.#external!.test(context.signal),
    );
    return { externalEngine: status };
  }

  async #clearExternalEngine(context: WebRequestContext): Promise<unknown> {
    if (!this.#external) throw new Error("外部引擎服务尚未就绪。");
    const status = await this.#runExternalAction(() =>
      this.#external!.clear(context.signal),
    );
    return { cleared: true, externalEngine: status };
  }

  async #runExternalAction<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (error instanceof ExternalEngineError) throw new Error(error.message);
      throw new Error("外部引擎操作失败；未输出凭据或底层错误详情。");
    }
  }

  #lanStatus(context: WebRequestContext): Record<string, unknown> {
    return {
      managedByHost: true,
      remote: context.remote,
      ...(context.address ? { address: context.address } : {}),
      message:
        "局域网监听和访问密码由 WhaleLife 主机统一管理；本插件不会另开网络端口、UPnP 或公网隧道。",
    };
  }

  #deliveryFormat(value: unknown): QQDeliveryFormat {
    if (!isQQDeliveryFormat(value)) {
      throw new Error("QQ 投递格式必须是 voice 或 file。");
    }
    return value;
  }
}

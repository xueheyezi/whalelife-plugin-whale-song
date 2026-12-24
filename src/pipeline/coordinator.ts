/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { lyricsForOutput, readEmbeddedLyrics, type EmbeddedLyrics } from "../sources/embedded-lyrics.ts";
import { OpenSubsonicClient } from "../sources/opensubsonic.ts";
import { JsonApiClient } from "../sources/json-api.ts";
import { WebsiteClient } from "../sources/public-website.ts";
import { isAutomaticMusicSite, musicSiteForRevision, providerForMusicSite, type AutomaticMusicSite } from "../sources/configured-site.ts";
import { legacyPlatformHint, matchesNamedSong, namedSongTitle, unsupportedPlatformMessage } from "../sources/named-song.ts";
import type { MusicProvider, RemoteSong } from "../sources/types.ts";
import { singingEffects } from "../audio/effects.ts";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, copyFile, lstat, mkdir, rm, rmdir, stat, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  AudioPipelineError,
  COVER_PIPELINE_VERSION,
  CoverPipeline,
  ProcessRunner,
  computeRecipeHash,
  ffprobeDurationCommand,
  parseDuration,
  planVoiceDelivery,
  type CoverInput,
  type CoverOutput,
  type RuntimeToolchain,
  type VoiceChoice,
} from "../audio/index.ts";
import {
  BUILTIN_DFY_METADATA,
  BUILTIN_DFY_VOICE_ID,
  DEFAULT_SETTINGS,
  DEFAULT_VOICE_ID,
  type CoverExecution,
  resolveBuiltinDfyPaths,
  type CoverRequest,
  type MusicSiteSlot,
  type PluginSettings,
  type SongRecord,
  type StateRoot,
  type TrackRecord,
  type UploadRecord,
  type VoiceRecord,
} from "../core/model.ts";
import { ensureWritableDirectory } from "../core/settings.ts";
import type { StateRepository } from "../core/store.ts";
import {
  anyDeliveryUncertain,
  deliveryActionId,
} from "../core/delivery.ts";
import {
  JobError,
  type CoverWorker,
  type CoverWorkerResult,
  type WorkerProgress,
} from "../jobs/queue.ts";
import {
  SongSource,
  previewWarning,
  SourceError,
  type AcquireResult,
  type SongAsset,
} from "../sources/index.ts";
import {
  ExternalEngineError,
  externalErrorDetail,
} from "../external/errors.ts";
import type {
  ExternalCoverExecutionInput,
  ExternalCoverExecutionOutput,
  ExternalCoverProgress,
} from "../external/controller.ts";
import { prepareWorkRootForAudioTools } from "./work-root.ts";

export interface ExternalCoverRunner {
  runCover(
    input: ExternalCoverExecutionInput,
    progress: ExternalCoverProgress,
  ): Promise<ExternalCoverExecutionOutput>;
  cancelCover?(
    input: { configId?: string; externalJobId: string },
    signal?: AbortSignal,
  ): Promise<void>;
}

export type CoverCoordinatorOptions = {
  repo: StateRepository;
  dataRoot: string;
  pipeline?: CoverPipeline;
  source?: SongSource;
  musicSite?: Pick<OpenSubsonicClient, "search" | "download"> & Partial<Pick<OpenSubsonicClient,
    "downloadIssuedLyrics" | "probeDuration" | "setCredential" | "clearCredential" | "canReuseCredential" | "reuseCredential" | "ready">>;
  backupMusicSite?: CoverCoordinatorOptions["musicSite"];
  jsonMusicSite?: JsonApiClient;
  backupJsonMusicSite?: JsonApiClient;
  website?: WebsiteClient;
  runner?: ProcessRunner;
  random?: () => number;
  external?: ExternalCoverRunner;
  builtinExpectedHashes?: {
    modelSha256: string;
    indexSha256: string;
  };
  prepareWorkRoot?: (workRoot: string) => Promise<void>;
};

type ResolvedTools = {
  toolchain: RuntimeToolchain;
  fingerprint: string;
  msstModelSha256: string;
  karaokeModelSha256?: string;
  rvcCliSha256?: string;
};

type FileIdentity = {
  path: string;
  size: number;
  mtimeMs: number;
  sha256?: string;
};

/**
 * Turns one persisted cover request into a published track. It owns song
 * acquisition, exact-byte cache reuse, runtime wiring and artifact cleanup.
 */
export class CoverCoordinator implements CoverWorker {
  readonly #repo: StateRepository;
  readonly #dataRoot: string;
  readonly #pipeline: CoverPipeline;
  readonly #source: SongSource;
  readonly #musicSite: NonNullable<CoverCoordinatorOptions["musicSite"]>;
  readonly #backupMusicSite: NonNullable<CoverCoordinatorOptions["musicSite"]>;
  readonly #jsonMusicSite: JsonApiClient;
  readonly #backupJsonMusicSite: JsonApiClient;
  readonly #website: WebsiteClient;
  readonly #runner: ProcessRunner;
  readonly #random: () => number;
  readonly #external: ExternalCoverRunner | undefined;
  readonly #hashCache = new Map<string, { size: number; mtimeMs: number; hash: Promise<string> }>();
  readonly #uploadsRoot: string;
  readonly #workRoot: string;
  readonly #builtinExpectedHashes: {
    modelSha256: string;
    indexSha256: string;
  };
  readonly #prepareWorkRoot: (workRoot: string) => Promise<void>;
  #workRootReady: Promise<void> | undefined;

  constructor(options: CoverCoordinatorOptions) {
    this.#repo = options.repo;
    this.#musicSite = options.musicSite ?? new OpenSubsonicClient();
    this.#backupMusicSite = options.backupMusicSite ?? new OpenSubsonicClient();
    this.#jsonMusicSite = options.jsonMusicSite ?? new JsonApiClient();
    this.#backupJsonMusicSite = options.backupJsonMusicSite ?? new JsonApiClient();
    this.#website = options.website ?? new WebsiteClient();
    this.#dataRoot = resolve(options.dataRoot);
    this.#pipeline = options.pipeline ?? new CoverPipeline();
    this.#runner = options.runner ?? new ProcessRunner();
    this.#random = options.random ?? Math.random;
    this.#external = options.external;
    this.#uploadsRoot = resolve(this.#dataRoot, "uploads");
    this.#workRoot = resolve(this.#dataRoot, "work");
    this.#prepareWorkRoot = options.prepareWorkRoot ?? prepareWorkRootForAudioTools;
    this.#builtinExpectedHashes = options.builtinExpectedHashes ?? {
      modelSha256: BUILTIN_DFY_METADATA.modelSha256,
      indexSha256: BUILTIN_DFY_METADATA.indexSha256,
    };
    this.#source =
      options.source ??
      new SongSource({
        maxLocalBytes: DEFAULT_SETTINGS.maxUploadBytes,
        probeDuration: async (path, { signal }) => {
          const { settings } = await this.#repo.read();
          if (!settings.runtime.ffprobePath) return undefined;
          const tools = await this.#resolveProbeOnly(settings);
          return this.#probeDuration(tools, path, signal ?? AbortSignal.timeout(30_000));
        },
      });
  }

  async run(job: Parameters<CoverWorker["run"]>[0], progress: WorkerProgress): Promise<CoverWorkerResult> {
    const state = await this.#repo.read();
    const settings = state.settings;
    const execution = job.execution ?? job.request.execution ?? { backend: "local" as const };
    const workDir = resolve(this.#workRoot, job.id);
    assertChild(this.#workRoot, workDir);
    try {
      await this.#ensureWorkRoot();
      if (!settings.directories.songs || !settings.directories.exports) {
        throw new JobError("directories", "请先在鲸鱼歌声设置中选择原曲保存目录和成品导出目录。");
      }
      const songsDir = (await ensureWritableDirectory(settings.directories.songs)).path;
      const exportsDir = (await ensureWritableDirectory(settings.directories.exports)).path;

      await progress.stage("resolving", "正在寻找并检查歌曲", 3, "resolving");
      let acquired: AcquireResult;
      if (
        execution.backend === "external" &&
        execution.externalJobId &&
        execution.sourceSongId
      ) {
        const song = state.songs.find(
          (entry) => entry.id === execution.sourceSongId,
        );
        if (!song) {
          throw new JobError(
            "song",
            "恢复外部引擎任务时找不到已记录的原曲；不会重新选歌或重复提交。",
          );
        }
        acquired = {
          asset: this.#assetFromSong(song),
          matched: "local",
          reused: true,
        };
      } else {
        acquired = await this.#acquireSong(
          job.request,
          settings,
          state,
          songsDir,
          progress.signal,
        );
      }
      const asset = acquired.asset;
      const known = state.songs.find(song => song.id === asset.id);
      if (known && acquired.matched === "local" && !job.request.uploadIds?.length) {
        asset.title = known.title;
        asset.artist = known.artist;
        if (known.source === "jbsou" || known.source === "website") asset.legacyWebImport = true;
        if (known.durationSec) asset.durationSec ??= known.durationSec;
      }
      await this.#recordSong(
        asset,
        job.request.uploadIds?.length ? "upload" : undefined,
      );
      const sourceSha = await this.#sha256(asset.hostPath);
      if (
        sourceSha !== asset.sha256 ||
        (execution.sourceSha256 !== undefined &&
          sourceSha !== execution.sourceSha256)
      ) {
        throw new JobError("source_changed", "导入后的原曲内容发生变化，已停止制作。");
      }
      const sourceLyrics = await readEmbeddedLyrics(asset.hostPath);

      if (execution.backend === "external") {
        if (!execution.externalJobId) this.#checkFull(job.request, asset, asset.durationSec);
        // A job with a remote ID can only poll/download. Its former mount or
        // local model may no longer exist, especially after a plugin upgrade.
        const voice: ExternalCoverExecutionInput["voice"] = execution.externalJobId
          ? {
              resumeOnly: true,
              kind: job.request.voiceId === DEFAULT_VOICE_ID ? "source-passthrough" : "rvc",
              id: job.request.voiceId,
              name: execution.submittedVoice?.name ??
                state.voices.find((v) => v.id === job.request.voiceId)?.name ?? job.request.voiceId,
              fingerprint: execution.submittedVoice?.fingerprint,
            }
          : await this.#voiceChoice(state, job, progress.signal, execution.configId);
        return await this.#runExternal(
          job, progress, asset, sourceSha, voice, settings, exportsDir, workDir, execution, sourceLyrics,
        );
      }

      const voice = await this.#voiceChoice(state, job, progress.signal);
      const effects = singingEffects(job.request.effects ?? settings.effects);
      const wantsHarmony = job.request.keepHarmony ?? settings.keepHarmony;
      const configuredHarmony = Boolean(settings.runtime.karaokeModelPath && settings.runtime.karaokeScriptPath);
      if (wantsHarmony && voice.kind === "rvc" && !configuredHarmony) {
        throw new JobError("harmony_config",
          "未配置主唱与和声分离模型，已停止，不会把和声送进换声。请配置模型，或明确选择转换整条人声（QQ 可将 keep_harmony 设为 false）。");
      }
      const keepHarmony = wantsHarmony &&
        (configuredHarmony || (job.request.keepHarmony === true && !job.request.autoHarmony));
      const tools = await this.#resolveTools(
        settings,
        state,
        keepHarmony,
      );
      await progress.stage("probe", "正在读取原曲时长", 7);
      const duration = await this.#probeDuration(tools.toolchain, asset.hostPath, progress.signal);
      if (!duration || duration <= 0) {
        throw new JobError("probe", "无法读取这首歌曲的有效时长。");
      }
      if (asset.durationSec !== duration) {
        asset.durationSec = duration;
        await this.#recordSong(asset);
      }
      this.#checkFull(job.request, asset, duration);
      const selection = this.#selectRange(job.request, duration);
      const plannedDuration =
        selection.kind === "clip" ? selection.durationSec : duration;
      const voiceDelivery =
        job.request.outputKind === "voice" ||
        (job.request.deliverToQQ &&
          (job.request.deliveryFormat ?? "voice") === "voice");
      const deliveryPlan = planVoiceDelivery(plannedDuration, {
        maxBytes: settings.maxQQVoiceBytes,
      });
      if (
        voiceDelivery &&
        !deliveryPlan.deliverable
      ) {
        throw new JobError(
          "voice_too_long",
          deliveryPlan.reason ?? "成品太长，无法作为当前 QQ 语音条发送。",
        );
      }
      const rangeStartSec = selection.kind === "clip" ? selection.startSec : 0;
      const rangeDurationSec = plannedDuration;
      const mixEncoding =
        voiceDelivery &&
        deliveryPlan.encoding
          ? deliveryPlan.encoding
          : { sampleRate: 44100, channels: 2 as const, bitsPerSample: 16 as const };
      const selectedVoiceRecord = state.voices.find(
        (entry) => entry.id === job.request.voiceId,
      );
      const coverInput: CoverInput = {
        sourcePath: asset.hostPath,
        sourceSha256: sourceSha,
        toolFingerprint: tools.fingerprint,
        workDir,
        finalRoot: exportsDir,
        artifactId: job.id,
        selection,
        voice,
        voiceOptions: {
          pitchSemitones: job.request.keySemitones ?? settings.defaultKeySemitones,
          speakerId: selectedVoiceRecord?.speakerId ?? 0,
          indexRate: voice.kind === "rvc" && voice.indexPath ? effects.indexRate : 0,
          protect: effects.protect,
          rmsMixRate: effects.rmsMixRate,
          f0Method: effects.f0Method,
          preset: (job.request.eqAndDeartifact ?? settings.eqAndDeartifact) ? "natural" : "none",
        },
        mix: {
          effects,
          leadGain: keepHarmony ? effects.leadGain : effects.soloGain,
          instrumentalGain: (job.request.instrumental ?? settings.instrumental) ? effects.instrumentalGain : 0,
          harmonyGain: effects.harmonyGain,
          preserveHarmony: keepHarmony,
          alignLeadToOriginal: job.request.loudnessTarget ?? settings.loudnessTarget,
          limiterLimit: effects.limiterLimit,
          sampleRate: mixEncoding.sampleRate,
          channels: mixEncoding.channels === 1 || !effects.stereo ? 1 : 2,
        },
        toolchain: tools.toolchain,
        exportMp3: true,
      };
      const recipeHash = computeRecipeHash(coverInput);
      const cached = await this.#cachedTrack(state, recipeHash);
      let output: CoverOutput;
      if (cached) {
        await progress.stage("cached", "已复用相同原曲与音色的成品", 96);
        const directory = join(exportsDir, job.id);
        assertChild(exportsDir, directory);
        if (dirname(directory) !== resolve(exportsDir)) throw new JobError("storage", "成品目录无效。");
        const wavPath = join(directory, "final.wav");
        const mp3Path = cached.mp3Path ? join(directory, "final.mp3") : null;
        const created: string[] = [];
        await mkdir(directory);
        try {
          const copy = async (from: string, to: string, hash: string | undefined) => {
            await copyFile(from, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
            created.push(to);
            if (await this.#sha256(to) !== hash) throw new JobError("storage", "复用的成品内容发生变化，请重试。");
          };
          await copy(cached.filePath, wavPath, cached.sha256);
          if (cached.mp3Path && mp3Path) await copy(cached.mp3Path, mp3Path, cached.mp3Sha256);
        } catch (error) {
          for (const file of created) await unlink(file).catch(() => {});
          await rmdir(directory).catch(() => {});
          throw error;
        }
        output = {
          id: job.id,
          recipeHash,
          recipe: structuredClone(cached.recipe as unknown as CoverOutput["recipe"]),
          wavPath,
          mp3Path,
          wavBytes: cached.sizeBytes,
          mp3Bytes: cached.mp3SizeBytes ?? null,
          wavSha256: cached.sha256,
          mp3Sha256: cached.mp3Sha256 ?? null,
          durationSec: cached.durationSec,
          workDir,
        };
      } else {
        let progressTail = Promise.resolve();
        let lastPercent = 7;
        output = await this.#pipeline.run(coverInput, {
          signal: progress.signal,
          onProgress: (event) => {
            const percent = 8 + Math.round(Math.max(0, Math.min(100, event.percent)) * 0.87);
            const mapped = Math.max(lastPercent, percent);
            lastPercent = mapped;
            progressTail = progressTail.then(() =>
              progress.stage(stageName(event.stage), stageLabel(event.stage), mapped),
            );
          },
        });
        await progressTail;
      }

      return {
        track: this.#trackFor({
          sourceLyrics,
          job,
          asset,
          voice,
          rangeStartSec,
          rangeDurationSec,
          durationSec: output.durationSec ?? rangeDurationSec,
          lyricPlannedSec: plannedDuration,
          wavPath: output.wavPath,
          mp3Path: output.mp3Path ?? undefined,
          mp3Bytes: output.mp3Bytes ?? undefined,
          mp3Sha256: output.mp3Sha256 ?? undefined,
          wavBytes: output.wavBytes,
          wavSha256: output.wavSha256,
          recipe: {
            ...output.recipe,
            recipeHash: output.recipeHash,
            cacheReused: Boolean(cached),
          },
        }),
      };
    } catch (error) {
      throw mapError(error);
    } finally {
      await this.#cleanupWork(workDir);
    }
  }

  #checkFull(request: CoverRequest, asset: SongAsset, seconds?: number) {
    // A known legacy web import may be a brief sample; a new local clip of the same length is valid.
    if (request.outputKind !== "full" || !asset.legacyWebImport) return;
    const warning = previewWarning(seconds);
    if (warning) throw new JobError("preview_only", warning);
  }

  async #ensureWorkRoot(): Promise<void> {
    if (!this.#workRootReady) {
      this.#workRootReady = (async () => {
        await mkdir(this.#workRoot, { recursive: true });
        await this.#prepareWorkRoot(this.#workRoot);
      })().catch(() => {
        this.#workRootReady = undefined;
        throw new JobError(
          "work_permissions",
          "音频工具无法访问临时工作目录，请检查插件目录权限。",
          true,
        );
      });
    }
    await this.#workRootReady;
  }

  async cancel(
    job: Parameters<NonNullable<CoverWorker["cancel"]>>[0],
    progress: Parameters<NonNullable<CoverWorker["cancel"]>>[1],
  ): Promise<void> {
    const execution =
      job.execution ?? job.request.execution ?? { backend: "local" as const };
    if (
      execution.backend !== "external" ||
      !execution.externalJobId ||
      !this.#external?.cancelCover
    ) {
      throw new JobError(
        "external_cancel_unavailable",
        "没有可取消的外部任务编号或远端接口。",
        false,
      );
    }
    try {
      await this.#external.cancelCover(
        {
          ...(execution.configId ? { configId: execution.configId } : {}),
          externalJobId: execution.externalJobId,
        },
        progress.signal,
      );
    } catch (error) {
      throw mapError(error);
    }
  }

  async #runExternal(
    job: Parameters<CoverWorker["run"]>[0],
    progress: WorkerProgress,
    asset: SongAsset,
    sourceSha: string,
    voice: ExternalCoverExecutionInput["voice"],
    settings: PluginSettings,
    exportsDir: string,
    workDir: string,
    execution: CoverExecution,
    sourceLyrics?: EmbeddedLyrics,
  ): Promise<CoverWorkerResult> {
    const { configId, externalJobId } = execution;
    const sourceSongId = asset.id;
    const request = externalJobId && execution.submittedClipStartSec !== undefined
      ? { ...job.request, clipStartSec: execution.submittedClipStartSec }
      : job.request;
    const legacyUnknownClipStart =
      Boolean(externalJobId) &&
      job.request.outputKind !== "full" &&
      request.clipStartSec === undefined;
    if (!this.#external) {
      throw new JobError("external_unavailable", "外部翻唱服务尚未就绪。");
    }
    const duration =
      asset.durationSec !== undefined &&
      Number.isFinite(asset.durationSec) &&
      asset.durationSec > 0
        ? asset.durationSec
        : undefined;
    let selection: ExternalCoverExecutionInput["selection"];
    let plannedDuration: number | undefined;
    if (duration !== undefined) {
      selection = legacyUnknownClipStart
        ? {
            kind: "clip",
            startSec: null,
            durationSec: this.#clipDuration(request, duration),
          }
        : this.#selectRange(request, duration);
      plannedDuration =
        selection.kind === "clip" ? selection.durationSec : duration;
    } else if (job.request.outputKind === "full") {
      selection = { kind: "full" };
    } else {
      const requested = Math.max(
        5,
        Math.min(600, job.request.clipDurationSec ?? 30),
      );
      const start = legacyUnknownClipStart ? null : request.clipStartSec ?? 0;
      if (start !== null && (!Number.isFinite(start) || start < 0)) {
        throw new JobError("clip_range", "片段起点无效。");
      }
      selection = {
        kind: "clip",
        startSec: start,
        durationSec: requested,
      };
      plannedDuration = requested;
    }
    if (
      plannedDuration !== undefined &&
      (job.request.outputKind === "voice" ||
        (job.request.deliverToQQ &&
          (job.request.deliveryFormat ?? "voice") === "voice"))
    ) {
      const delivery = planVoiceDelivery(plannedDuration, {
        maxBytes: settings.maxQQVoiceBytes,
      });
      if (!delivery.deliverable) {
        throw new JobError(
          "voice_too_long",
          delivery.reason ?? "成品太长，无法作为当前 QQ 语音条发送。",
        );
      }
    }

    const externalProgress: ExternalCoverProgress = {
      validateDuration: seconds => this.#checkFull(request, asset, seconds),
      signal: progress.signal,
      stage: (name, label, value, status) =>
        progress.stage(name, label, value, status),
      ...(progress.isUserCancellation
        ? { isUserCancellation: progress.isUserCancellation }
        : {}),
    };
    const output = await this.#external.runCover(
      {
        jobId: job.id,
        ...(configId ? { configId } : {}),
        ...(externalJobId ? { externalJobId } : {}),
        ...(sourceSongId ? { sourceSongId } : {}),
        request: job.request,
        sourcePath: asset.hostPath,
        sourceName: asset.filename,
        sourceMime: asset.mime,
        sourceSha256: sourceSha,
        ...(duration !== undefined ? { sourceDurationSec: duration } : {}),
        selection,
        voice,
        settings,
        exportsDir,
        workDir,
        maxResultBytes: settings.maxDownloadBytes,
      },
      externalProgress,
    );
    this.#checkFull(request, asset, output.audio.durationSec);
    const fallbackDuration =
      plannedDuration ?? output.audio.durationSec;
    return {
      track: this.#trackFor({
        sourceLyrics,
        job,
        asset,
        voice,
        rangeStartSec: selection.kind === "clip" ? selection.startSec : 0,
        rangeDurationSec: fallbackDuration,
        durationSec: output.audio.durationSec,
        lyricPlannedSec: plannedDuration,
        wavPath: output.audio.wavPath,
        mp3Path: output.audio.mp3Path,
        mp3Bytes: output.audio.mp3Bytes,
        mp3Sha256: output.audio.mp3Sha256,
        wavBytes: output.audio.wavBytes,
        wavSha256: output.audio.wavSha256,
        recipe: {
          ...output.recipe,
          recipeHash: output.recipeHash,
          cacheReused: false,
        },
      }),
    };
  }

  #trackFor(options: {
    sourceLyrics?: EmbeddedLyrics;
    job: Parameters<CoverWorker["run"]>[0];
    asset: SongAsset;
    voice: Pick<VoiceChoice, "id" | "name">;
    rangeStartSec: number | null;
    rangeDurationSec: number;
    durationSec: number;
    lyricPlannedSec?: number;
    wavPath: string;
    mp3Path?: string;
    mp3Bytes?: number;
    mp3Sha256?: string;
    wavBytes: number;
    wavSha256: string;
    recipe: Record<string, unknown>;
  }): TrackRecord {
    const embeddedLyrics = lyricsForOutput(options.sourceLyrics, {
      full: options.job.request.outputKind === "full",
      startSec: options.rangeStartSec,
      plannedSec: options.lyricPlannedSec,
      actualSec: options.durationSec,
    });
    const now = new Date().toISOString();
    const deliveryFormat = options.job.request.deliveryFormat ?? "voice";
    const mp3Ready =
      Boolean(options.mp3Path) &&
      Number.isSafeInteger(options.mp3Bytes) &&
      (options.mp3Bytes ?? 0) > 0 &&
      typeof options.mp3Sha256 === "string" &&
      /^[a-f0-9]{64}$/.test(options.mp3Sha256);
    return {
      id: options.job.id,
      title: options.asset.title,
      artist: options.asset.artist,
      songId: options.asset.id,
      voiceId: options.voice.id,
      voiceName: options.voice.name,
      outputKind: options.job.request.outputKind,
      rangeStartSec: options.rangeStartSec,
      rangeDurationSec: options.rangeDurationSec,
      durationSec: options.durationSec,
      format: "wav",
      mimeType: "audio/wav",
      sizeBytes: options.wavBytes,
      sha256: options.wavSha256,
      createdAt: now,
      filePath: options.wavPath,
      ...(mp3Ready
        ? {
            mp3Path: options.mp3Path!,
            mp3SizeBytes: options.mp3Bytes!,
            mp3Sha256: options.mp3Sha256!,
          }
        : options.mp3Path
          ? { mp3Path: options.mp3Path }
          : {}),
      ...(embeddedLyrics ? { embeddedLyrics } : {}),
      recipe: options.recipe,
      delivery: {
        state: options.job.request.deliverToQQ ? "pending" : "not_requested",
        actionId: options.job.request.deliverToQQ
          ? deliveryActionId(options.job.id, deliveryFormat)
          : "not-requested",
        format: deliveryFormat,
        ...(deliveryFormat === "file"
          ? { attempt: 0, ...(mp3Ready ? { fileSizeBytes: options.mp3Bytes! } : {}) }
          : {}),
        fileSha256:
          deliveryFormat === "file" && mp3Ready
            ? options.mp3Sha256!
            : options.wavSha256,
        updatedAt: now,
      },
      deliveries: {
        [deliveryFormat]: {
          state: options.job.request.deliverToQQ ? "pending" : "not_requested",
          actionId: options.job.request.deliverToQQ
            ? deliveryActionId(options.job.id, deliveryFormat)
            : "not-requested",
          format: deliveryFormat,
          ...(deliveryFormat === "file"
            ? {
                attempt: 0,
                ...(mp3Ready
                  ? { fileSizeBytes: options.mp3Bytes! }
                  : {}),
              }
            : {}),
          fileSha256:
            deliveryFormat === "file" && mp3Ready
              ? options.mp3Sha256!
              : options.wavSha256,
          updatedAt: now,
        },
      },
    };
  }

  async importUploadedSong(uploadId: string, signal: AbortSignal): Promise<SongAsset> {
    const state = await this.#repo.read();
    if (!state.settings.directories.songs) {
      throw new JobError("directories", "请先选择原曲保存目录。");
    }
    const destination = (await ensureWritableDirectory(state.settings.directories.songs)).path;
    const upload = state.uploads.find(
      (entry) => entry.id === uploadId && entry.purpose === "song",
    );
    if (!upload) throw new JobError("upload", "找不到已上传的歌曲。");
    const asset = await this.#source.importLocalFile(upload.tempPath, destination, {
      signal,
      allowedRoots: [this.#uploadsRoot],
      title: upload.name.replace(/\.[^.]+$/, ""),
    });
    await this.#recordSong(
      asset,
      "upload",
    );
    return asset;
  }

  #musicClient(slot: MusicSiteSlot) { return slot === "backup" ? this.#backupMusicSite : this.#musicSite; }
  #jsonClient(slot: MusicSiteSlot) { return slot === "backup" ? this.#backupJsonMusicSite : this.#jsonMusicSite; }

  configuredMusicReady(revision: string, slot: MusicSiteSlot = "primary", site?: AutomaticMusicSite): boolean {
    return site?.schema === "public-website-v1"
      ? site.revision === revision
      : site?.schema === "authorized-json-api-v1"
      ? (site.revision===revision && (site.apiProfile.auth === "none" || this.#jsonClient(slot).ready(revision)))
      : this.#musicClient(slot).ready?.(revision) ?? true;
  }
  canReuseMusicCredential(revision: string, url: string, slot: MusicSiteSlot = "primary", site?: AutomaticMusicSite): boolean {
    if (site?.schema === "public-website-v1") return false;
    return site?.schema === "authorized-json-api-v1"
      ? this.#jsonClient(slot).canReuseCredential(revision,url,site.apiProfile)
      : this.#musicClient(slot).canReuseCredential?.(revision,url) ?? false;
  }
  setMusicCredential(revision: string, url: string, key: string, slot: MusicSiteSlot = "primary", site?: AutomaticMusicSite) {
    if (site?.schema === "public-website-v1") {
      this.#musicClient(slot).clearCredential?.();
      this.#jsonClient(slot).clearCredential();
    } else if (site?.schema === "authorized-json-api-v1") {
      this.#musicClient(slot).clearCredential?.();
      this.#jsonClient(slot).setCredential(revision,url,key,site.apiProfile);
    } else {
      this.#jsonClient(slot).clearCredential();
      this.#musicClient(slot).setCredential?.(revision,url,key);
    }
  }
  reuseMusicCredential(previous: string, revision: string, url: string, slot: MusicSiteSlot = "primary", site?: AutomaticMusicSite) {
    if (site?.schema === "public-website-v1") {
      this.#musicClient(slot).clearCredential?.();
      this.#jsonClient(slot).clearCredential();
    } else if (site?.schema === "authorized-json-api-v1") {
      this.#musicClient(slot).clearCredential?.();
      this.#jsonClient(slot).reuseCredential(previous,revision,url,site.apiProfile);
    } else {
      this.#jsonClient(slot).clearCredential();
      this.#musicClient(slot).reuseCredential?.(previous,revision,url);
    }
  }
  clearMusicCredential(slot: MusicSiteSlot = "primary") {
    this.#musicClient(slot).clearCredential?.();
    this.#jsonClient(slot).clearCredential();
  }

  async downloadConfiguredCompanion(song: RemoteSong, revision: string, signal: AbortSignal): Promise<EmbeddedLyrics | undefined> {
    const {client,site}=await this.#configuredSite(revision);
    if (!configuredSongProviderMatches(site,song.provider)) throw new SourceError("unsupported_site","原曲来源已更改，请重新选择。");
    const lyrics = site.schema === "public-website-v1"
      ? await this.#website.companion(site.url,song,signal)
      : await client!.downloadIssuedLyrics?.(song,signal,revision);
    await this.#configuredSite(revision);
    return lyrics;
  }

  async searchConfiguredMusic(query: string, _provider: MusicProvider, revision: string, signal: AbortSignal, artist?: string) {
    const {client,site}=await this.#configuredSite(revision);
    const options={provider:providerForMusicSite(site),signal,revision,artist};
    const result = site.schema === "public-website-v1"
      ? await this.#website.search(site.url,query,signal,site.provider ?? "netease",artist)
      : await client!.search(query, options);
    await this.#configuredSite(revision);
    return result;
  }

  async searchConfiguredMusicSources(query: string, primaryRevision: string, signal: AbortSignal,
      selection?: { qq?: true; backupRevision?: string; artist?: string; exact?: true; allowPreview?: boolean }) {
    const first = await this.#configuredSite(primaryRevision);
    if (first.slot !== "primary") throw new SourceError("unsupported_site","请先保存主来源。");
    const backup = first.state.settings.musicSiteBackup;
    const mayUseBackup = isAutomaticMusicSite(backup) &&
      (!selection?.qq || (backup.qqFallback && selection.backupRevision === backup.revision)) &&
      this.configuredMusicReady(backup.revision,"backup",backup);
    const checked: Array<"primary" | "backup"> = [];
    let songs: RemoteSong[];
    checked.push("primary");
    try {
      songs = await this.searchConfiguredMusic(query,providerForMusicSite(first.site),primaryRevision,signal,selection?.artist);
      const enoughResults = selection?.exact
        ? songs.some(song => configuredSongProviderMatches(first.site,song.provider) &&
            matchesExactConfiguredSong(query,selection.artist,song,selection.allowPreview === true))
        : songs.length > 0;
      if (enoughResults || !mayUseBackup) return {site:first.site, slot:first.slot, songs, checked};
    } catch (error) {
      if (!mayUseBackup || !(error instanceof SourceError && error.code === "search_unavailable")) throw error;
    }
    signal.throwIfAborted();
    const current = await this.#configuredSite(primaryRevision);
    if (!isAutomaticMusicSite(backup) || current.state.settings.musicSiteBackup?.revision !== backup.revision) {
      throw new SourceError("unsupported_site","备选来源已更改，请重新搜索。");
    }
    checked.push("backup");
    songs = await this.searchConfiguredMusic(query,providerForMusicSite(backup),backup.revision,signal,selection?.artist);
    await this.#configuredSite(primaryRevision);
    return {site:backup, slot:"backup" as const, songs, checked};
  }

  async measureConfiguredSong(song: RemoteSong, revision: string, signal: AbortSignal) {
    const {client,site}=await this.#configuredSite(revision);
    if (!configuredSongProviderMatches(site,song.provider)) throw new SourceError("unsupported_site","原曲来源已更改，请重新选择。");
    return site.schema === "public-website-v1"
      ? this.#website.duration(site.url,song,signal)
      : client!.probeDuration?.(song,{signal,revision});
  }

  async importConfiguredMusic(
    song: RemoteSong,
    revision: string,
    signal: AbortSignal,
    options: {lyrics?:boolean} = {},
  ): Promise<SongAsset> {
    const {state,client,site}=await this.#configuredSite(revision);
    if (!configuredSongProviderMatches(site,song.provider)) throw new SourceError("unsupported_site","原曲来源已更改，请重新选择。");
    if (!state.settings.directories.songs) throw new JobError("directories", "请先选择原曲保存目录。");
    const destination = (await ensureWritableDirectory(state.settings.directories.songs)).path;
    await this.#configuredSite(revision);
    const audio = site.schema === "public-website-v1"
      ? await this.#website.download(site.url,song,signal,state.settings.maxDownloadBytes,{lyrics:options.lyrics===true})
      : await client!.download(song, { signal, revision, maxBytes:state.settings.maxDownloadBytes });
    await this.#configuredSite(revision);
    const asset = await this.#source.importDownloadedAudio(song, audio, destination, {
      signal, maxBytes: state.settings.maxDownloadBytes,
    });
    await this.#recordSong(asset, providerForMusicSite(site));
    return asset;
  }

  async #configuredSite(revision: string) {
    const state = await this.#repo.read();
    const source = musicSiteForRevision(state.settings,revision);
    if (!source) throw new SourceError("unsupported_site", "请先保存网站地址，或在更改地址后重新搜索。");
    const site=source.site;
    if (!isAutomaticMusicSite(site)) throw new SourceError("unsupported_site", "旧版普通网站只支持手动打开原站；请重新保存网站地址以启用搜索下载。");
    if (site.schema === "public-website-v1") {
      return {state,slot:source.slot,site,client:undefined};
    }
    if (site.schema === "authorized-json-api-v1") {
      const client=this.#jsonClient(source.slot);
      // A public, explicitly approved no-auth endpoint needs no persisted secret.
      // Recreate only its validated session locally when the host restarts.
      if (site.apiProfile.auth === "none" && !client.ready(revision)) {
        client.setCredential(revision,site.url,"",site.apiProfile);
      }
      return {state,slot:source.slot,site,client};
    }
    return {state,slot:source.slot,site,client:this.#musicClient(source.slot)};
  }

  async acquireForAction(
    request: Pick<CoverRequest, "songQuery" | "random" | "folder">,
    signal: AbortSignal,
  ): Promise<AcquireResult> {
    const state = await this.#repo.read();
    if (!state.settings.directories.songs) {
      throw new JobError("directories", "请先选择原曲保存目录。");
    }
    const destination = (await ensureWritableDirectory(state.settings.directories.songs)).path;
    try {
      const result =
        request.folder && request.songQuery
          ? await this.#acquireFromFolder(request, destination, signal)
          : !request.songQuery || request.random
            ? await this.#source.acquireRandom({
                destinationDir: destination,
                localDirectory: request.folder ?? destination,
                signal,
              })
            : await this.#source.findOrAcquire({
                query: request.songQuery,
                destinationDir: destination,
                localDirectory: request.folder ?? destination,
                signal,
              });
      await this.#recordSong(result.asset);
      return result;
    } catch (error) {
      throw mapError(error);
    }
  }

  async #acquireSong(
    request: CoverRequest,
    settings: PluginSettings,
    state: StateRoot,
    destination: string,
    signal: AbortSignal,
  ): Promise<AcquireResult> {
    try {
      if (request.songId) {
        const song = state.songs.find((entry) => entry.id === request.songId);
        if (!song) throw new JobError("song", "找不到选择的本机歌曲。");
        const asset = this.#assetFromSong(song);
        return { asset, matched: "local", reused: true };
      }
      if (request.uploadIds?.length) {
        if (request.uploadIds.length !== 1) {
          throw new JobError("request", "一次翻唱只能选择一首原曲。");
        }
        const upload = this.#upload(state, request.uploadIds[0]!, "song");
        const asset = await this.#source.importLocalFile(upload.tempPath, destination, {
          signal,
          allowedRoots: [this.#uploadsRoot],
          title: stripExtension(upload.name),
        });
        return { asset, matched: "local", reused: false };
      }
      if (request.folder && !request.songQuery) {
        return await this.#source.acquireRandom({
          destinationDir: destination,
          localDirectory: request.folder,
          signal,
        });
      }
      if (request.folder && request.songQuery) {
        return await this.#source.findOrAcquire({
          query: request.songQuery,
          destinationDir: destination,
          localDirectory: request.folder,
          signal,
        });
      }
      if (request.random || !request.songQuery) {
        return await this.#source.acquireRandom({
          destinationDir: destination,
          localDirectory: destination,
          signal,
        });
      }
      const qqNamed = request.qqTarget?.channel === "qq";
      const platform = qqNamed ? legacyPlatformHint(request.songQuery) : undefined;
      if (platform) throw new SourceError("unsupported_site", unsupportedPlatformMessage(platform));
      const query = qqNamed ? namedSongTitle(request.songQuery) : request.songQuery;
      try {
        return await this.#source.findOrAcquire({
          query, destinationDir: destination, localDirectory: destination, signal,
          ...(qqNamed ? { qqMatch: { artist: request.songArtist, records: state.songs } } : {}),
        });
      } catch (error) {
        const site = settings.musicSite;
        if (!(error instanceof SourceError && error.code === "not_found") || !qqNamed) throw error;
        const networkReason = !site ? "尚未配置可自动搜索的网站或音乐库。" : !isAutomaticMusicSite(site)
          ? "当前保存的是旧版普通网站入口；请在主机重新保存该网站，再允许 QQ 点歌使用。"
          : !site.qqFallback ? "已配置来源，但尚未允许 QQ 点歌使用。"
          : request.musicSiteRevision !== site.revision ? "网站或音乐库授权已变更，请重新点歌。" : undefined;
        if (networkReason) throw new SourceError("not_found", error.message + " " + networkReason);
        if (!isAutomaticMusicSite(site)) throw error;
        const source = await this.searchConfiguredMusicSources(query,site.revision,signal,
          {qq:true,backupRevision:request.musicSiteBackupRevision,artist:request.songArtist,
            exact:true,allowPreview:request.outputKind !== "full"});
        const exactMatches = source.songs.filter(song => configuredSongProviderMatches(source.site,song.provider));
        const exact = exactConfiguredMatch(
          query,
          request.songArtist,
          exactMatches,
          request.outputKind !== "full",
          source.checked,
        );
        const withLyrics = source.site.qqAutoLyrics === true;
        const asset = await this.importConfiguredMusic(
          exact,
          source.site.revision,
          signal,
          {lyrics:withLyrics},
        );
        if (withLyrics) {
          await this.#storeConfiguredCompanion(asset,exact,source.site.revision,signal);
        }
        return { asset, matched: "local", reused: false };
      }
    } catch (error) {
      if (signal.aborted) throw new JobError("cancelled", "任务已取消。");
      throw error;
    }
  }

  async #acquireFromFolder(
    request: Pick<CoverRequest, "songQuery" | "folder">,
    destination: string,
    signal: AbortSignal,
  ): Promise<AcquireResult> {
    const query = request.songQuery!;
    const folder = request.folder!;
    if (!isAbsolute(folder)) throw new JobError("folder", "原曲文件夹路径无效。");
    const hit = await this.#source.importLocalMatch(query, folder, destination, { signal });
    if (hit) return { asset: hit, matched: "local", reused: false };
    throw new SourceError("not_found", `此本地文件夹未找到「${query}」。请先导入有权使用的音频。`);
  }

  async #storeConfiguredCompanion(
    asset: SongAsset,
    song: RemoteSong,
    revision: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (!song.mayHaveCompanion) return;
    let lyrics: EmbeddedLyrics | undefined;
    try {
      lyrics = await this.downloadConfiguredCompanion(song,revision,signal);
    } catch (error) {
      if (signal.aborted) throw error;
      return; // Audio is already saved; an unavailable LRC never rolls it back.
    }
    if (!lyrics || signal.aborted) return;
    await this.#repo.update((state) => {
      if (!musicSiteForRevision(state.settings,revision)) return;
      const stored = state.songs.find((entry) => entry.id === asset.id);
      if (stored && !stored.attachedLyrics) stored.attachedLyrics = lyrics;
    });
  }

  #upload(state: StateRoot, id: string, purpose: UploadRecord["purpose"]): UploadRecord {
    if (!/^[a-f0-9-]{16,64}$/i.test(id)) throw new JobError("upload", "上传标识无效。");
    const upload = state.uploads.find((entry) => entry.id === id && entry.purpose === purpose);
    if (!upload) throw new JobError("upload", "找不到对应的上传音频。");
    return upload;
  }

  #assetFromSong(song: StateRoot["songs"][number]): SongAsset {
    return {
      id: song.id,
      title: song.title,
      artist: song.artist,
      source: "local",
      ...(song.source === "jbsou" || song.source === "website" ? { legacyWebImport: true } : {}),
      filename: song.localPath.split(/[\\/]/).at(-1) ?? song.id,
      hostPath: song.localPath,
      extension: extensionFor(song.localPath),
      mime: mimeFor(song.localPath),
      bytes: song.sizeBytes,
      sha256: song.sha256,
      acquiredAt: song.createdAt,
      ...(song.durationSec ? { durationSec: song.durationSec } : {}),
    };
  }

  async #recordSong(
    asset: SongAsset,
    sourceOverride?: SongRecord["source"],
  ): Promise<void> {
    await this.#repo.update((state) => {
      const known = state.songs.find(song => song.id === asset.id);
      if (known) {
        if (asset.durationSec) known.durationSec = asset.durationSec;
        return;
      }
      const record: SongRecord = {
        id: asset.id,
        title: asset.title,
        artist: asset.artist,
        source: sourceOverride ?? (asset.downloadedFromSite ? "jbsou" : undefined) ??
          (asset.hostPath.startsWith(`${this.#uploadsRoot}${sep}`)
              ? "upload"
              : "local-folder"),
        sha256: asset.sha256,
        durationSec: asset.durationSec ?? null,
        sizeBytes: asset.bytes,
        createdAt: asset.acquiredAt,
        localPath: asset.hostPath,
      };
      state.songs.unshift(record);
      if (state.songs.length > 1000) state.songs.length = 1000;
    });
  }

  async #probeDuration(
    toolchain: RuntimeToolchain,
    sourcePath: string,
    signal: AbortSignal,
  ): Promise<number | null> {
    const command = ffprobeDurationCommand(toolchain, sourcePath);
    const result = await this.#runner.run({
      executable: command.executable,
      args: sourcePath.endsWith(".mp3.part")
        ? ["-protocol_whitelist","file","-f","mp3",...command.args] : command.args,
      ...(command.cwd ? { cwd: command.cwd } : {}),
      timeoutMs: 30_000,
      signal,
      maxOutputBytes: 256 * 1024,
    });
    if (result.cancelled || result.timedOut || result.exitCode !== 0) {
      throw new JobError("probe", "无法读取这首歌曲的有效时长。");
    }
    return parseDuration(result.stdout) ?? parseDuration(result.stderr);
  }

  #selectRange(
    request: CoverRequest,
    sourceDuration: number,
  ): CoverInput["selection"] {
    if (request.outputKind === "full") return { kind: "full" };
    const duration = this.#clipDuration(request, sourceDuration);
    let start = request.clipStartSec;
    if (start === undefined) {
      const maxStart = Math.max(0, sourceDuration - duration);
      const random = Math.max(0, Math.min(0.999999, this.#random()));
      start = maxStart > 0 ? Math.floor(random * maxStart * 10) / 10 : 0;
    }
    if (!Number.isFinite(start) || start < 0 || start + duration > sourceDuration + 0.05) {
      throw new JobError("clip_range", "片段范围超出了这首歌曲的时长。");
    }
    return { kind: "clip", startSec: Math.min(start, sourceDuration - duration), durationSec: duration };
  }

  #clipDuration(request: CoverRequest, sourceDuration: number): number {
    const requested = Math.max(5, Math.min(600, request.clipDurationSec ?? 30));
    return Math.min(requested, sourceDuration);
  }

  async #voiceChoice(
    state: Pick<StateRoot, "voices" | "settings">,
    job: Parameters<CoverWorker["run"]>[0],
    signal: AbortSignal,
    externalConfigId?: string,
  ): Promise<VoiceChoice> {
    const voice = state.voices.find((entry) => entry.id === job.request.voiceId);
    if (!voice || voice.status !== "ready") throw new JobError("voice", "所选音色尚未就绪。");
    if (voice.kind === "source-passthrough") {
      return {
        kind: "source-passthrough",
        id: voice.id,
        name: voice.name,
        fingerprint: sha256("whale-song:source-passthrough:v1"),
      };
    }
    if (voice.kind === "builtin-rvc") {
      if (voice.id !== BUILTIN_DFY_VOICE_ID) {
        throw new JobError("voice", "内置音色标识无效，已拒绝使用。");
      }
      if (
        typeof voice.externalMountId === "string" &&
        /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(voice.externalMountId) &&
        externalConfigId && voice.externalMountConfigId === externalConfigId
      ) {
        const modelSha256 = this.#builtinExpectedHashes.modelSha256;
        const indexSha256 = this.#builtinExpectedHashes.indexSha256;
        return {
          kind: "rvc",
          id: voice.id,
          name: voice.name,
          modelPath: "",
          modelSha256,
          indexPath: "",
          indexSha256,
          mountedVoiceId: voice.externalMountId,
          fingerprint: sha256(`external-mount:${voice.externalMountId}:${modelSha256}:${indexSha256}`),
        };
      }
      if (
        typeof voice.storageRoot !== "string" ||
        !isAbsolute(voice.storageRoot)
      ) {
        if (voice.externalMountId) {
          throw new JobError("voice", "当前引擎没有可用的挂载声线，请重新检测或在本机安装大肥鱼声线。");
        }
        throw new JobError(
          "builtin_voice",
          "内置大肥鱼音色尚未下载安装，请先到首次准备页完成一键安装。",
        );
      }
      const paths = resolveBuiltinDfyPaths(voice.storageRoot);
      if (
        typeof voice.modelPath !== "string" ||
        typeof voice.indexPath !== "string" ||
        resolve(voice.modelPath) !== paths.modelPath ||
        resolve(voice.indexPath) !== paths.indexPath
      ) {
        throw new JobError(
          "builtin_voice",
          "内置大肥鱼音色的安装路径与固定目录不一致，请重新下载安装。",
        );
      }
      const modelSha256 = await this.#verifyBuiltinVoiceAsset(
        paths.directory,
        paths.modelPath,
        "模型",
        this.#builtinExpectedHashes.modelSha256,
        signal,
      );
      const indexSha256 = await this.#verifyBuiltinVoiceAsset(
        paths.directory,
        paths.indexPath,
        "索引",
        this.#builtinExpectedHashes.indexSha256,
        signal,
      );
      return {
        kind: "rvc",
        id: voice.id,
        name: voice.name,
        modelPath: paths.modelPath,
        modelSha256,
        indexPath: paths.indexPath,
        indexSha256,
        fingerprint: sha256(`${modelSha256}:${indexSha256 ?? ""}`),
      };
    }
    if (!voice.modelPath) throw new JobError("voice", "这个音色缺少模型文件。");
    const voiceRoot = voice.storageRoot ?? state.settings.directories.voices;
    if (!voiceRoot || !isAbsolute(voiceRoot)) {
      throw new JobError("voice_directory", "请先选择保存自训音色的模型目录。");
    }
    this.#assertVoiceAsset(voiceRoot, voice.modelPath, "模型");
    if (signal.aborted) throw new JobError("cancelled", "任务已取消。");
    const modelSha256 = await this.#sha256(voice.modelPath);
    if (voice.modelSha256 && modelSha256 !== voice.modelSha256) {
      throw new JobError("voice_changed", "模型文件与保存记录不一致，已拒绝使用。");
    }
    let indexPath: string | undefined;
    let indexSha256: string | undefined;
    if (voice.indexPath) {
      this.#assertVoiceAsset(voiceRoot, voice.indexPath, "索引");
      indexPath = voice.indexPath;
      indexSha256 = await this.#sha256(indexPath);
      if (voice.indexSha256 && indexSha256 !== voice.indexSha256) {
        throw new JobError("voice_changed", "音色索引与保存记录不一致，已拒绝使用。");
      }
    }
    return {
      kind: "rvc",
      id: voice.id,
      name: voice.name,
      modelPath: voice.modelPath,
      modelSha256,
      ...(indexPath ? { indexPath } : {}),
      ...(indexSha256 ? { indexSha256 } : {}),
      fingerprint: sha256(`${modelSha256}:${indexSha256 ?? ""}`),
    };
  }

  async #resolveProbeOnly(settings: PluginSettings): Promise<RuntimeToolchain> {
    const ffprobe = await requireFile(settings.runtime.ffprobePath, "FFprobe");
    return {
      ffmpeg: settings.runtime.ffmpegPath || ffprobe,
      ffprobe,
      msst: {
        executable: "",
        root: "",
        script: "",
        modelType: "unused",
        configPath: "",
        checkpointPath: "",
      },
    };
  }

  async #resolveTools(
    settings: PluginSettings,
    state: StateRoot,
    wantsHarmony: boolean,
  ): Promise<ResolvedTools> {
    const runtime = settings.runtime;
    const ffmpeg = await requireFile(runtime.ffmpegPath, "FFmpeg");
    const ffprobe = await requireFile(runtime.ffprobePath, "FFprobe");
    const msstPython = await requireFile(runtime.msstPythonPath, "MSST Python");
    const msstScript = await requireFile(runtime.msstScriptPath, "MSST 脚本");
    const msstModel = await requireFile(runtime.msstModelPath, "MSST 模型");
    const msstRoot = runtime.msstRoot ? resolve(runtime.msstRoot) : dirname(msstScript);
    const msstConfig = await requireFile(
      runtime.msstConfigPath || inferMsstConfig(msstRoot, msstModel),
      "MSST 配置",
    );
    const msst: RuntimeToolchain["msst"] = {
      executable: msstPython,
      root: msstRoot,
      script: msstScript,
      modelType: runtime.msstModelType || "mel_band_roformer",
      configPath: msstConfig,
      checkpointPath: msstModel,
    };
    let karaoke: RuntimeToolchain["karaoke"];
    let karaokeModelSha256: string | undefined;
    if (wantsHarmony && (runtime.karaokeScriptPath || runtime.karaokeModelPath)) {
      const karaokePython = await requireFile(
        runtime.msstPythonPath,
        "和声分离 Python",
      );
      const karaokeScript = await requireFile(runtime.karaokeScriptPath, "和声分离脚本");
      const karaokeModel = await requireFile(runtime.karaokeModelPath, "和声分离模型");
      const karaokeRoot = runtime.karaokeRoot ? resolve(runtime.karaokeRoot) : dirname(karaokeScript);
      const karaokeConfig = await requireFile(
        runtime.karaokeConfigPath || inferKaraokeConfig(karaokeRoot, karaokeModel),
        "和声分离配置",
      );
      karaoke = {
        executable: karaokePython,
        root: karaokeRoot,
        script: karaokeScript,
        modelType: runtime.karaokeModelType || "mel_band_roformer",
        configPath: karaokeConfig,
        checkpointPath: karaokeModel,
      };
      karaokeModelSha256 = await this.#sha256(karaokeModel);
    } else if (wantsHarmony) {
      throw new JobError("harmony_config", "已开启保留和声，但尚未配置主唱与和声分离模型。");
    }
    let rvc: RuntimeToolchain["rvc"];
    let rvcCliSha256: string | undefined;
    const hasCustomVoice = state.voices.some(
      (voice) => voice.status === "ready" && voice.kind === "custom-rvc",
    );
    if (runtime.rvcCliPath || runtime.rvcPythonPath) {
      const rvcPython = await requireFile(runtime.rvcPythonPath, "RVC Python");
      const rvcCli = await requireFile(runtime.rvcCliPath, "RVC CLI");
      const rvcRoot = runtime.rvcRoot ? resolve(runtime.rvcRoot) : dirname(dirname(rvcCli));
      rvc = {
        executable: rvcPython,
        root: rvcRoot,
        cliPath: rvcCli,
      };
      rvcCliSha256 = await this.#fileHashCached(rvcCli);
    } else if (hasCustomVoice) {
      throw new JobError("rvc_config", "已存在自训音色，但尚未配置 RVC Python 与 CLI。");
    }
    const msstModelSha256 = await this.#fileHashCached(msstModel);
    const msstConfigSha = await this.#fileHashCached(msstConfig);
    const karaokeConfigSha = karaoke
      ? await this.#fileHashCached(karaoke.configPath)
      : undefined;
    const fingerprints: Record<string, unknown> = {
      pipelineVersion: COVER_PIPELINE_VERSION,
      ffmpeg: await this.#fileIdentity(ffmpeg),
      ffprobe: await this.#fileIdentity(ffprobe),
      msstPython: await this.#fileIdentity(msstPython),
      msstScript: await this.#fileIdentity(msstScript),
      msstModelSha256,
      msstConfigSha256: msstConfigSha,
      karaokeModelSha256,
      karaokeConfigSha256: karaokeConfigSha,
      rvcPython: runtime.rvcPythonPath
        ? await this.#fileIdentity(runtime.rvcPythonPath)
        : null,
      rvcCliSha256,
    };
    const toolchain: RuntimeToolchain = {
      ffmpeg,
      ffprobe,
      msst,
      ...(karaoke ? { karaoke } : {}),
      ...(rvc ? { rvc } : {}),
    };
    return {
      toolchain,
      fingerprint: sha256(JSON.stringify(fingerprints)),
      msstModelSha256,
      ...(karaokeModelSha256 ? { karaokeModelSha256 } : {}),
      ...(rvcCliSha256 ? { rvcCliSha256 } : {}),
    };
  }

  async #cachedTrack(state: StateRoot, recipeHash: string): Promise<TrackRecord | undefined> {
    const candidates = state.tracks.filter(
      (track) =>
        track.recipe.recipeHash === recipeHash &&
        track.mimeType === "audio/wav" &&
        !anyDeliveryUncertain(track),
    );
    for (const candidate of candidates) {
      try {
        const info = await stat(candidate.filePath);
        if (info.isFile() && info.size === candidate.sizeBytes) {
          const sha = await this.#sha256(candidate.filePath);
          if (sha === candidate.sha256) {
            if (candidate.mp3Path) {
              const mp3Info = await stat(candidate.mp3Path);
              if (!mp3Info.isFile()) continue;
              const mp3Sha = await this.#sha256(candidate.mp3Path);
              if (
                (candidate.mp3SizeBytes !== undefined &&
                  candidate.mp3SizeBytes !== mp3Info.size) ||
                (candidate.mp3Sha256 !== undefined &&
                  candidate.mp3Sha256 !== mp3Sha)
              ) {
                continue;
              }
              return {
                ...structuredClone(candidate),
                mp3SizeBytes: mp3Info.size,
                mp3Sha256: mp3Sha,
              };
            }
            if (
              candidate.mp3SizeBytes !== undefined ||
              candidate.mp3Sha256 !== undefined
            ) {
              continue;
            }
            return candidate;
          }
        }
      } catch {
        // A removed export is a cache miss and will be rebuilt.
      }
    }
    return undefined;
  }

  async #fileIdentity(path: string): Promise<FileIdentity> {
    const info = await stat(path);
    return { path: resolve(path), size: info.size, mtimeMs: info.mtimeMs };
  }

  async #fileHashCached(path: string): Promise<string> {
    return this.#sha256(path);
  }

  async #sha256(path: string): Promise<string> {
    const resolved = resolve(path);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    const info = await stat(resolved);
    const existing = this.#hashCache.get(key);
    if (existing?.size === info.size && existing.mtimeMs === info.mtimeMs) {
      return existing.hash;
    }
    const hash = (async () => {
        const hash = createHash("sha256");
        for await (const chunk of createReadStream(resolved)) hash.update(chunk as Buffer);
        return hash.digest("hex");
    })();
    this.#hashCache.set(key, { size: info.size, mtimeMs: info.mtimeMs, hash });
    hash.catch(() => {
      const current = this.#hashCache.get(key);
      if (current?.hash === hash) this.#hashCache.delete(key);
    });
    return hash;
  }

  #assertVoiceAsset(root: string, path: string, label: string): void {
    try {
      assertChild(root, path);
    } catch {
      throw new JobError(
        "voice_path",
        `音色${label}不在当前音色模型目录中，已拒绝使用。`,
      );
    }
  }

  async #verifyBuiltinVoiceAsset(
    root: string,
    path: string,
    label: string,
    expectedSha256: string,
    signal: AbortSignal,
  ): Promise<string> {
    this.#assertVoiceAsset(root, path, label);
    if (signal.aborted) throw new JobError("cancelled", "任务已取消。");
    try {
      const directoryInfo = await lstat(root);
      const info = await lstat(path);
      if (
        !directoryInfo.isDirectory() ||
        directoryInfo.isSymbolicLink() ||
        !info.isFile() ||
        info.isSymbolicLink()
      ) {
        throw new Error("not ordinary built-in voice files");
      }
    } catch {
      throw new JobError(
        "builtin_voice",
        `内置大肥鱼音色缺少${label}文件，请在首次准备页重新下载安装。`,
      );
    }
    const actualSha256 = await this.#sha256(path);
    if (actualSha256 !== expectedSha256) {
      throw new JobError(
        "builtin_voice",
        `内置大肥鱼音色的${label}文件已损坏或发生变化，请重新下载安装。`,
      );
    }
    return actualSha256;
  }

  async #cleanupWork(workDir: string): Promise<void> {
    const absolute = resolve(workDir);
    assertChild(this.#workRoot, absolute);
    await rm(absolute, { recursive: true, force: true }).catch(() => undefined);
  }
}

function requireFile(path: string, label: string): Promise<string>;
async function requireFile(path: string, label: string): Promise<string> {
  if (!path || !isAbsolute(path)) {
    throw new JobError("runtime", `尚未在设置中选择${label}。`);
  }
  const absolute = resolve(path);
  try {
    const info = await stat(absolute);
    if (!info.isFile()) throw new Error("not file");
    await access(absolute, constants.R_OK);
    return absolute;
  } catch {
    throw new JobError("runtime", `设置的${label}不存在或不可读取。`);
  }
}

function inferMsstConfig(root: string, model: string): string {
  const lower = model.toLowerCase();
  if (lower.includes("melbandroformer_kim")) {
    return join(root, "configs", "config_vocals_mel_band_roformer_kim.yaml");
  }
  throw new JobError("runtime", "MSST 配置路径尚未填写，当前模型文件名无法自动识别配置。");
}

function inferKaraokeConfig(root: string, model: string): string {
  const lower = model.toLowerCase();
  if (lower.includes("karaoke_becruily")) {
    return join(root, "configs", "config_karaoke_becruily.yaml");
  }
  throw new JobError("runtime", "和声分离配置路径尚未填写，当前模型文件名无法自动识别配置。");
}

function stageName(stage: string): string {
  return stage === "postprocess" ? "postprocess" : stage;
}

function stageLabel(stage: string): string {
  return (
    {
      probe: "检查原曲",
      clip: "截取翻唱片段",
      separate: "分离人声与伴奏",
      harmony: "拆分主唱与和声",
      convert: "转换所选音色",
      postprocess: "清理电音并匹配响度",
      mix: "混合主唱、伴奏与和声",
      export: "校验并导出成品",
    } as Record<string, string>
  )[stage] ?? "正在处理音频";
}

function mapError(error: unknown): JobError {
  if (error instanceof JobError) return error;
  if (error instanceof ExternalEngineError) {
    if (error.code === "voice_too_long") {
      return new JobError(
        "voice_too_long",
        externalErrorDetail(error.code),
        false,
      );
    }
    if (error.code === "request_cancelled") {
      return new JobError("cancelled", "任务已取消。", false);
    }
    if (error.submissionUncertain || error.code === "submission_uncertain") {
      return new JobError(
        "external_submission_uncertain",
        externalErrorDetail("submission_uncertain"),
        false,
      );
    }
    return new JobError(
      `external_${error.code}`,
      externalErrorDetail(error.code),
      error.retryable,
    );
  }
  if (error instanceof SourceError) {
    const messages: Partial<Record<SourceError["code"], string>> = {
      cancelled: "任务已取消。",
      unsupported_site: error.message,
      unsafe_url: "歌曲来源没有通过安全地址检查。",
      not_found: error.message,
      ambiguous: error.message,
      changed: error.message,
      file_type: "选择的文件不是受支持的音频。",
      file_size: "歌曲文件超过大小上限。",
      path: "选择的本地音频路径无效。",
      storage: "无法把歌曲保存到所选目录。",
    };
    return new JobError(
      `source_${error.code}`,
      messages[error.code] ?? "歌曲来源暂时不可用。",
      error.retryable || error.code === "network",
    );
  }
  if (error instanceof AudioPipelineError) {
    const details = errorChainText(error);
    if (
      /WinError\s*5\b|拒绝访问|PermissionError:\s*\[Errno\s+13\]|Permission denied.*(?:work|stages|separation|rvc|mix)/i.test(
        details,
      )
    ) {
      return new JobError(
        "audio_work_permissions",
        "音频工具无法访问临时工作目录或所需文件，请检查插件目录权限。",
        true,
      );
    }
    if (
      /CUDA out of memory|OutOfMemoryError|CUBLAS_STATUS_ALLOC_FAILED|not enough memory/i.test(
        details,
      )
    ) {
      return new JobError(
        "audio_gpu_memory",
        "显卡显存不足；请关闭占用显卡的程序后重试。",
        true,
      );
    }
    const labels: Record<string, string> = {
      INVALID_INPUT: "音频参数或片段范围无效。",
      SOURCE_MISSING: "原曲文件已经不可读取。",
      TOOL_FAILED: "音频工具执行失败，请检查运行环境设置。",
      TOOL_TIMEOUT: "音频处理超时。",
      CANCELLED: "任务已取消。",
      MISSING_OUTPUT: "音频工具没有生成预期文件。",
      HARMONY_MODEL_MISSING: "保留和声需要配置和声分离模型。",
      HARMONY_UNRELIABLE: "未得到可靠的主唱与和声分轨；没有执行换声。",
      RVC_MODEL_REQUIRED: "所选 RVC 音色需要先配置本机 RVC 推理环境。",
      EXPORT_FAILED: "成品导出失败。",
      PUBLISH_FAILED: "成品发布失败，未发布不完整文件。",
    };
    return new JobError(
      `audio_${error.code.toLowerCase()}`,
      labels[error.code] ?? "音频处理失败。",
      error.code !== "CANCELLED",
    );
  }
  return new JobError("worker", "制作过程中发生错误；未发布半成品。", true);
}

function errorChainText(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== undefined; depth += 1) {
    if (current instanceof Error) {
      parts.push(current.message);
      current = current.cause;
    } else {
      parts.push(String(current));
      break;
    }
  }
  return parts.join("\n");
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function assertChild(root: string, target: string): void {
  const base = resolve(root);
  const absolute = resolve(target);
  const rel = relative(
    process.platform === "win32" ? base.toLowerCase() : base,
    process.platform === "win32" ? absolute.toLowerCase() : absolute,
  );
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new JobError("path", "插件数据路径越界，已拒绝访问。");
  }
}

function stripExtension(name: string): string {
  return name.replace(/\.[^.]+$/, "");
}

function normaliseSongMatch(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, "");
}

function configuredSongProviderMatches(site: AutomaticMusicSite, provider: MusicProvider): boolean {
  if (site.schema === "public-website-v1") {
    return provider === "website" || provider === site.provider;
  }
  return provider === providerForMusicSite(site);
}

/**
 * QQ requests are allowed to use a fallback catalogue only when the title and
 * requested performer identify one concrete track. Duplicate catalogue rows
 * for that same track are harmless; a different artist, live take, cover or
 * accompaniment is not guessed for the user.
 */
function exactConfiguredMatch(
  query: string,
  artist: string | undefined,
  hits: readonly RemoteSong[],
  allowPreview: boolean,
  checked: readonly ("primary" | "backup")[],
): RemoteSong {
  const wantedTitle = normaliseSongMatch(query);
  if (!wantedTitle) {
    throw new SourceError("not_found", "请说清楚想唱的歌名。");
  }
  const matches = hits.filter(song => matchesExactConfiguredSong(query, artist, song, allowPreview));
  const identities = new Map<string, RemoteSong>();
  for (const song of matches) {
    const key = `${normaliseSongMatch(song.title)}\u0000${normaliseSongMatch(song.artist)}`;
    if (!identities.has(key)) identities.set(key, song);
  }
  if (identities.size === 1) return identities.values().next().value!;
  if (identities.size > 1) {
    const samples = [...identities.values()]
      .slice(0, 3)
      .map((song) => [song.title, song.artist].filter(Boolean).join(" · "))
      .join("；");
    throw new SourceError(
      "not_found",
      `找到多个符合「${query}」的版本（${samples}）。请补充歌手或版本名，或在「创作室」选择。`,
    );
  }
  const sources = ["本地", ...(checked.includes("primary") ? ["主来源"] : []),
    ...(checked.includes("backup") ? ["备选来源"] : [])];
  throw new SourceError(
    "not_found",
    `${sources.join("、")}均未找到「${query}${artist ? " / " + artist : ""}」的唯一精确版本；不会改用其他歌手或现场、伴奏、翻唱版本。请在「创作室」选择或导入有权使用的原曲。`,
  );
}

function matchesExactConfiguredSong(
  query: string,
  artist: string | undefined,
  song: RemoteSong,
  allowPreview: boolean,
): boolean {
  if (!matchesNamedSong({ title: query, ...(artist ? { artist } : {}) }, song.title, song.artist)) return false;
  return allowPreview || !previewWarning(song.durationSec);
}

function extensionFor(path: string): SongAsset["extension"] {
  const extension = path.split(".").at(-1)?.toLowerCase();
  if (
    extension === "wav" ||
    extension === "flac" ||
    extension === "ogg" ||
    extension === "m4a" ||
    extension === "mp3" ||
    extension === "opus" ||
    extension === "aac"
  ) {
    return `.${extension}` as SongAsset["extension"];
  }
  return ".mp3";
}

function mimeFor(path: string): string {
  const extension = extensionFor(path);
  return (
    {
      ".wav": "audio/wav",
      ".flac": "audio/flac",
      ".ogg": "audio/ogg",
      ".m4a": "audio/mp4",
      ".mp3": "audio/mpeg",
      ".opus": "audio/opus",
      ".aac": "audio/aac",
    } as Record<string, string>
  )[extension] ?? "application/octet-stream";
}

/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import type { ExternalEnginePublicState } from "../external/types.ts";
import type { JsonApiProfile } from "../sources/json-api.ts";
import { NATURAL_EFFECTS, type SingingEffects } from "../audio/effects.ts";
import { join, resolve } from "node:path";

export const STATE_VERSION = 2;
export const DEFAULT_VOICE_ID = "source-passthrough";
export const DEFAULT_VOICE_NAME = "原声伴唱";
export const BUILTIN_DFY_VOICE_ID = "builtin-dfy-yu01";
export const BUILTIN_DFY_ASSET_KEY = "dfy";

export const BUILTIN_DFY_METADATA = {
  id: BUILTIN_DFY_VOICE_ID,
  name: "大肥鱼",
  author: "铭言sir",
  sourceUrl: "https://modelscope.cn/models/seed200/MYSIR_DFY_YU1",
  license: "CC BY-NC-SA 4.0",
  licenseUrl: "https://creativecommons.org/licenses/by-nc-sa/4.0/",
  description:
    "开源大肥鱼声音模型（RVC v2、40 kHz、带音高、300 epoch）。非商业使用，训练素材授权范围以原作者说明为准。",
  modelUrl:
    "https://modelscope.cn/models/seed200/MYSIR_DFY_YU1/resolve/d2315a3b91719c0b6086b974ca440c25db258bc0/yu01.pth",
  indexUrl:
    "https://modelscope.cn/models/seed200/MYSIR_DFY_YU1/resolve/d2315a3b91719c0b6086b974ca440c25db258bc0/yu01_added_IVF902_Flat_nprobe_4_yu01_v2.index",
  allowedOrigins: [
    "https://modelscope.cn",
    "https://cdn-lfs-cn-1.modelscope.cn",
  ],
  modelSizeBytes: 55_193_472,
  indexSizeBytes: 111_206_619,
  modelSha256: "736cf9b393e3bd98e1829d443debc678a23c527e18c87104964917e7d790b391",
  indexSha256: "be36478d2e4e6f821f5e72aa4baa4d09faae2378b7dfcebf52b90f87407bf9e6",
  sizeBytes: 166_400_091,
  modelVersion: "v2" as const,
  sampleRateHz: 40_000,
  speakerId: 0,
  epochCount: 300,
};

export type SourceSite = "jbsou" | "opensubsonic" | "json-api" | "website";
export type SearchPlatform = "netease" | "qq" | "kugou" | "kuwo";
export type SongImportSource = "upload" | "local-folder" | SourceSite;
export type VoiceKind = "source-passthrough" | "builtin-rvc" | "custom-rvc";
export type VoiceOrigin = "source" | "builtin" | "trained" | "imported";
export type VoiceStatus = "ready" | "missing" | "training" | "failed";
export type OutputKind = "full" | "clip" | "voice";
export type UploadPurpose = "song" | "training" | "voice-model" | "voice-index";
export type QQDeliveryFormat = "voice" | "file";

export interface DirectoryConfig {
  tools: string;
  songs: string;
  exports: string;
  voices: string;
}

export interface RuntimeSettings {
  ffmpegPath: string;
  ffprobePath: string;
  msstPythonPath: string;
  msstRoot: string;
  msstScriptPath: string;
  msstModelType: string;
  msstConfigPath: string;
  msstModelPath: string;
  karaokeRoot: string;
  karaokeScriptPath: string;
  karaokeModelType: string;
  karaokeConfigPath: string;
  karaokeModelPath: string;
  rvcPythonPath: string;
  rvcRoot: string;
  rvcCliPath: string;
  rvcModelPath: string;
  rvcIndexPath: string;
}

export interface MusicSiteSettings {
  readonly schema: "authorized-opensubsonic-v1" | "authorized-json-api-v1" | "public-website-v1" | "manual-website-v1";
  readonly apiProfile?: JsonApiProfile;
  /** Explicit operator/API permission, independent of per-song material rights. */
  readonly apiAuthorityConfirmed?: true;
  readonly url: string;
  /** Selected search source for supported public website adapters. */
  readonly provider?: SearchPlatform;
  readonly qqFallback: boolean;
  readonly studioAutoLyrics?: true;
  /** Separate consent; a legacy studio-only permission cannot enable QQ lyric fetches. */
  readonly qqAutoLyrics?: true;
  readonly revision: string;
}

export type MusicSiteSlot = "primary" | "backup";
export type RedactedMusicSite = { url: string; enabled: boolean; qqFallback: boolean; credentialReady?: boolean; studioAutoLyrics?: true; qqAutoLyrics?: true;
  schema?: MusicSiteSettings["schema"]; provider?: SearchPlatform; mode?: "website" | "library" | "json-api"; automatic?: boolean; apiProfile?: JsonApiProfile; apiAuthorityConfirmed?: true };

export interface PluginSettings {
  musicSite?: MusicSiteSettings;
  musicSiteBackup?: MusicSiteSettings;
  directories: DirectoryConfig;
  runtime: RuntimeSettings;
  defaultVoiceId: string;
  defaultKeySemitones: number;
  defaultOutputKind: OutputKind;
  defaultClipSeconds: number;
  voiceClipSeconds: number;
  effects: SingingEffects;
  instrumental: boolean;
  keepHarmony: boolean;
  eqAndDeartifact: boolean;
  loudnessTarget: boolean;
  maxDownloadBytes: number;
  maxUploadBytes: number;
  maxTrainingCollectionBytes: number;
  maxQQVoiceBytes: number;
  lan: {
    enabled: boolean;
    deviceNameHint: string;
  };
}

export interface SongRecord {
  id: string;
  title: string;
  artist: string;
  source: SongImportSource;
  sourceSite?: SourceSite;
  sourceUrl?: string;
  sha256: string;
  durationSec: number | null;
  sizeBytes: number;
  createdAt: string;
  localPath: string;
  coverUrl?: string;
  attachedLyrics?: import("../sources/embedded-lyrics.ts").EmbeddedLyrics;
  playlistHint?: string;
}

export interface VoiceRecord {
  id: string;
  name: string;
  kind: VoiceKind;
  origin: VoiceOrigin;
  status: VoiceStatus;
  stepCount: number | null;
  sourceDurationSec: number | null;
  clipCount: number | null;
  estimatedMinutes: number | null;
  error?: string;
  createdAt: string;
  updatedAt: string;
  storageRoot?: string;
  sizeBytes?: number;
  modelPath?: string;
  modelSha256?: string;
  indexPath?: string;
  indexSha256?: string;
  /** 内置大肥鱼声线经外部引擎检测为已挂载在引擎宿主时记录挂载标识（/models/voices/<id>）。 */
  externalMountId?: string;
  externalMountConfigId?: string;
  previewPath?: string;
  previewTrackId?: string;
  author?: string;
  sourceUrl?: string;
  license?: string;
  licenseUrl?: string;
  description?: string;
  modelVersion?: "v1" | "v2";
  sampleRateHz?: number;
  speakerId?: number;
  epochCount?: number;
}

export interface TrackRecord {
  id: string;
  title: string;
  artist: string;
  songId: string | null;
  voiceId: string;
  voiceName: string;
  outputKind: OutputKind;
  /** `null` marks a legacy resumed clip whose submitted start was never persisted. */
  rangeStartSec: number | null;
  rangeDurationSec: number;
  durationSec: number;
  format: "wav" | "mp3";
  mimeType: "audio/wav" | "audio/mpeg";
  sizeBytes: number;
  sha256: string;
  createdAt: string;
  filePath: string;
  mp3Path?: string;
  mp3SizeBytes?: number;
  mp3Sha256?: string;
  embeddedLyrics?: import("../sources/embedded-lyrics.ts").EmbeddedLyrics;
  recipe: Record<string, unknown>;
  delivery: DeliveryState;
  /** Independent QQ delivery histories; `delivery` mirrors the latest update. */
  deliveries?: Partial<Record<QQDeliveryFormat, DeliveryState>>;
}

export interface PlaylistRecord {
  id: string;
  name: string;
  trackIds: string[];
  createdAt: string;
  updatedAt: string;
}

export type QQDeliveryState =
  | "not_requested"
  | "pending"
  | "submitting"
  | "sent"
  | "not_sent"
  | "uncertain";

export interface DeliveryState {
  state: QQDeliveryState;
  actionId: string;
  fileSha256: string;
  /** Missing on legacy v0.31 states, which were always WAV voice deliveries. */
  format?: QQDeliveryFormat;
  /** Zero is the initial file action; explicit manual retries increment this. */
  attempt?: number;
  fileSizeBytes?: number;
  messageId?: string;
  error?: string;
  notice?: {
    state: "sent" | "not_sent" | "uncertain";
    messageId?: string;
  };
  updatedAt: string;
}

export interface QQTarget {
  channel: "qq";
  account: string;
  peer: string;
  sender: string;
  sessionId: string;
  personaId?: string;
}

export type ExternalSubmitState =
  | "pending"
  | "submitting"
  | "submitted"
  | "uncertain"
  | "not_submitted";

export type ExternalResumeState = "poll" | "download" | "publish";

export interface CoverExecution {
  backend: "local" | "external";
  configId?: string;
  externalJobId?: string;
  submitState?: ExternalSubmitState;
  /** Non-terminal work for an already accepted remote job. */
  resumeState?: ExternalResumeState;
  /** Source identity persisted before posting, used to reconstruct resume metadata. */
  sourceSongId?: string;
  sourceSha256?: string;
  /** The remote job owns its inputs. Recovery needs labels, never model paths. */
  submittedVoice?: { name: string; fingerprint: string };
  submittedClipStartSec?: number;
}

export interface CoverRequest {
  songQuery?: string;
  /** Explicit artist for a named QQ request; never inferred from a platform hint. */
  songArtist?: string;
  /** Only a newly opted-in named QQ request can use the current source. */
  musicSiteRevision?: string;
  musicSiteBackupRevision?: string;
  random?: boolean;
  songId?: string;
  uploadIds?: string[];
  folder?: string;
  outputKind: OutputKind;
  clipStartSec?: number;
  clipDurationSec?: number;
  voiceId: string;
  voiceMode?: "rvc" | "source-passthrough";
  keySemitones?: number;
  effects?: SingingEffects;
  /** Explicit harmony requests must never silently fall back when a separator is missing. */
  autoHarmony?: boolean;
  keepHarmony?: boolean;
  eqAndDeartifact?: boolean;
  loudnessTarget?: boolean;
  instrumental?: boolean;
  deliverToQQ: boolean;
  /** Defaults to voice so pre-v0.32 requests keep their existing delivery. */
  deliveryFormat?: QQDeliveryFormat;
  qqTarget?: QQTarget;
  /** Frozen by JobQueue at enqueue time; never accepted as a public routing override. */
  execution?: CoverExecution;
}

export type JobStatus =
  | "queued"
  | "resolving"
  | "running"
  | "exporting"
  | "ready"
  | "delivering"
  | "delivered"
  | "failed"
  | "cancelled";

export interface JobStage {
  name: string;
  label: string;
  progress: number;
  startedAt?: string;
  completedAt?: string;
}

export interface JobRecord {
  id: string;
  createdAt: string;
  updatedAt: string;
  status: JobStatus;
  progress: number;
  stage: JobStage;
  request: CoverRequest;
  execution?: CoverExecution;
  songId?: string;
  voiceId: string;
  trackId?: string;
  error?: {
    code: string;
    message: string;
    retryable: boolean;
  };
  cancelRequested: boolean;
  delivery?: DeliveryState;
  deliveries?: Partial<Record<QQDeliveryFormat, DeliveryState>>;
  experienceRecorded?: boolean;
}

export interface UploadRecord {
  id: string;
  batchId: string;
  purpose: UploadPurpose;
  name: string;
  relativeName: string;
  sizeBytes: number;
  sha256: string;
  mimeType: string;
  tempPath: string;
  createdAt: string;
}

export interface PairedDevice {
  id: string;
  name: string;
  tokenHash: string;
  createdAt: string;
  lastSeenAt: string;
  revokedAt?: string;
}

export interface PairingCode {
  codeHash: string;
  expiresAt: string;
  attempts: number;
}

export interface StateRoot {
  version: 2;
  settings: PluginSettings;
  csrfToken: string;
  songs: SongRecord[];
  voices: VoiceRecord[];
  tracks: TrackRecord[];
  playlists: PlaylistRecord[];
  jobs: JobRecord[];
  uploads: UploadRecord[];
  devices: PairedDevice[];
  pairingCode?: PairingCode;
  updatedAt: string;
}

export interface RedactedDirectory {
  configured: boolean;
  displayName: string;
}

export interface RedactedState {
  remote: boolean;
  onboarding: {
    complete: boolean;
    installed: boolean;
    missing: string[];
  };
  components: Array<{
    id: string;
    label: string;
    status: "ready" | "missing" | "attention";
    detail: string;
    required: boolean;
  }>;
  voices: Array<Omit<VoiceRecord, "storageRoot" | "modelPath" | "indexPath" | "previewPath" | "externalMountConfigId">>;
  songs: Array<Omit<SongRecord, "localPath" | "sourceUrl" | "attachedLyrics"> & { hasAttachedLyrics?: true }>;
  tracks: Array<
    Omit<TrackRecord, "filePath" | "mp3Path" | "recipe" | "embeddedLyrics" | "delivery" | "deliveries"> & {
      hasEmbeddedLyrics?: true;
      hasAttachedLyrics?: true;
      audioUrl: string;
      deliverableVoice: boolean;
      voiceEligible: boolean;
      fileEligible: boolean;
      qqDeliveryAvailable: boolean;
      delivery: DeliveryState;
      deliveries: Partial<Record<QQDeliveryFormat, DeliveryState>>;
    }
  >;
  playlists: PlaylistRecord[];
  jobs: Array<Omit<JobRecord, "request" | "delivery" | "deliveries"> & {
    request: Omit<CoverRequest, "folder" | "uploadIds" | "qqTarget"> & {
      hasLocalSource: boolean;
    };
    delivery?: DeliveryState;
    deliveries?: Partial<Record<QQDeliveryFormat, DeliveryState>>;
  }>;
  config: {
    directories: Record<keyof DirectoryConfig, RedactedDirectory>;
    paths: {
      tools: string;
      downloads: string;
      exports: string;
      voices: string;
    };
    runtime: Record<keyof RuntimeSettings, boolean>;
    defaultVoiceId: string;
    defaultKeySemitones: number;
    defaultOutputKind: OutputKind;
    defaultClipSeconds: number;
    voiceClipSeconds: number;
    effects: SingingEffects;
    naturalEffects: SingingEffects;
    musicSite: RedactedMusicSite;
    musicSiteBackup: RedactedMusicSite;
    instrumental: boolean;
    keepHarmony: boolean;
    eqAndDeartifact: boolean;
    loudnessTarget: boolean;
    maxDownloadMiB: number;
    maxUploadMiB: number;
    maxQQVoiceMiB: number;
    lan: { enabled: boolean; deviceNameHint: string };
  };
  paths: {
    tools: string;
    downloads: string;
    exports: string;
    voices: string;
  };
  qq: {
    available: boolean;
    voiceApi: boolean;
    fileApi: boolean;
    detail: string;
  };
  externalEngine: ExternalEnginePublicState;
  lan: {
    enabled: boolean;
    managedByHost: boolean;
    address?: string;
    pairingCode?: string;
    devices: Array<Pick<PairedDevice, "id" | "name" | "createdAt" | "lastSeenAt">>;
  };
  csrfToken: string;
  updatedAt: string;
}

export const DEFAULT_SETTINGS: PluginSettings = {
  directories: {
    tools: "",
    songs: "",
    exports: "",
    voices: "",
  },
  runtime: {
    ffmpegPath: "",
    ffprobePath: "",
    msstPythonPath: "",
    msstRoot: "",
    msstScriptPath: "",
    msstModelType: "mel_band_roformer",
    msstConfigPath: "",
    msstModelPath: "",
    karaokeRoot: "",
    karaokeScriptPath: "",
    karaokeModelType: "mel_band_roformer",
    karaokeConfigPath: "",
    karaokeModelPath: "",
    rvcPythonPath: "",
    rvcRoot: "",
    rvcCliPath: "",
    rvcModelPath: "",
    rvcIndexPath: "",
  },
  defaultVoiceId: BUILTIN_DFY_VOICE_ID,
  defaultKeySemitones: 0,
  defaultOutputKind: "voice",
  defaultClipSeconds: 30,
  voiceClipSeconds: 30,
  effects: { ...NATURAL_EFFECTS },
  instrumental: true,
  keepHarmony: true,
  eqAndDeartifact: true,
  loudnessTarget: true,
  maxDownloadBytes: 120 * 1024 * 1024,
  maxUploadBytes: 512 * 1024 * 1024,
  maxTrainingCollectionBytes: 2 * 1024 * 1024 * 1024,
  maxQQVoiceBytes: 25 * 1024 * 1024,
  lan: {
    enabled: false,
    deviceNameHint: "手机浏览器",
  },
};

export function builtinVoice(now: string): VoiceRecord {
  return {
    id: DEFAULT_VOICE_ID,
    name: DEFAULT_VOICE_NAME,
    kind: "source-passthrough",
    origin: "source",
    status: "ready",
    stepCount: null,
    sourceDurationSec: null,
    clipCount: null,
    estimatedMinutes: null,
    createdAt: now,
    updatedAt: now,
  };
}

export function builtinDfyVoice(
  now: string,
  installed?: Pick<VoiceRecord, "storageRoot" | "externalMountId" | "externalMountConfigId">,
): VoiceRecord {
  const hasLocal = typeof installed?.storageRoot === "string" && installed.storageRoot.trim() !== "";
  const hasMounted =
    typeof installed?.externalMountId === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(installed.externalMountId) &&
    typeof installed.externalMountConfigId === "string" &&
    /^[A-Za-z0-9_-]{8,80}$/.test(installed.externalMountConfigId);
  const record: VoiceRecord = {
    id: BUILTIN_DFY_METADATA.id,
    name: BUILTIN_DFY_METADATA.name,
    kind: "builtin-rvc",
    origin: "builtin",
    status: hasLocal || hasMounted ? "ready" : "missing",
    stepCount: null,
    sourceDurationSec: null,
    clipCount: null,
    estimatedMinutes: null,
    createdAt: now,
    updatedAt: now,
    sizeBytes: BUILTIN_DFY_METADATA.sizeBytes,
    modelSha256: BUILTIN_DFY_METADATA.modelSha256,
    indexSha256: BUILTIN_DFY_METADATA.indexSha256,
    author: BUILTIN_DFY_METADATA.author,
    sourceUrl: BUILTIN_DFY_METADATA.sourceUrl,
    license: BUILTIN_DFY_METADATA.license,
    licenseUrl: BUILTIN_DFY_METADATA.licenseUrl,
    description: BUILTIN_DFY_METADATA.description,
    modelVersion: BUILTIN_DFY_METADATA.modelVersion,
    sampleRateHz: BUILTIN_DFY_METADATA.sampleRateHz,
    speakerId: BUILTIN_DFY_METADATA.speakerId,
    epochCount: BUILTIN_DFY_METADATA.epochCount,
  };
  if (hasLocal) {
    const root = resolve(installed!.storageRoot!);
    const paths = resolveBuiltinDfyPaths(root);
    record.storageRoot = root;
    record.modelPath = paths.modelPath;
    record.indexPath = paths.indexPath;
  }
  if (hasMounted) {
    record.externalMountId = installed.externalMountId;
    record.externalMountConfigId = installed.externalMountConfigId;
  }
  return record;
}

/** Preserve any installed local copy when the engine binding cannot be used. */
export function removeStaleBuiltinMount(state: StateRoot, configId?: string, now?: string): boolean {
  const index = state.voices.findIndex((voice) => voice.id === BUILTIN_DFY_VOICE_ID);
  const voice = state.voices[index];
  if (!voice?.externalMountId || (configId && voice.externalMountConfigId === configId)) return false;
  const updated = builtinDfyVoice(voice.createdAt, { storageRoot: voice.storageRoot });
  updated.updatedAt = now ?? voice.updatedAt;
  state.voices[index] = updated;
  if (updated.status !== "ready" && state.settings.defaultVoiceId === updated.id) {
    state.settings.defaultVoiceId = DEFAULT_VOICE_ID;
  }
  return true;
}

export function resolveBuiltinDfyPaths(storageRoot: string): {
  storageRoot: string;
  directory: string;
  modelPath: string;
  indexPath: string;
} {
  const root = resolve(storageRoot);
  const directory = join(root, BUILTIN_DFY_VOICE_ID);
  return {
    storageRoot: root,
    directory,
    modelPath: join(directory, "model.pth"),
    indexPath: join(directory, "voice.index"),
  };
}

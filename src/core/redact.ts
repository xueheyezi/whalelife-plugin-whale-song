/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { attachedLyricsForTrack } from "../sources/attached-lyrics.ts";
import { NATURAL_EFFECTS } from "../audio/effects.ts";
import { basename } from "node:path";
import type {
  DeliveryState,
  RedactedDirectory,
  RedactedState,
  RuntimeSettings,
  StateRoot,
  VoiceRecord,
} from "./model.ts";
import type { ExternalEnginePublicState } from "../external/types.ts";
import {
  QQ_FILE_SAFE_MAX_BYTES,
  anyDeliveryUncertain,
  deliveryFormatOf,
  resolveTrustedMP3DeliverySync,
  sanitiseDeliveryError,
} from "./delivery.ts";
import { DEFAULT_VOICE_ID } from "./model.ts";

export interface ComponentHealth {
  id: string;
  label: string;
  status: "ready" | "missing" | "attention";
  detail: string;
  required: boolean;
}

export function directoryLabel(path: string): RedactedDirectory {
  if (!path) return { configured: false, displayName: "尚未选择" };
  return { configured: true, displayName: basename(path) || "已选择目录" };
}

function deliveryForOutput(
  delivery: DeliveryState | undefined,
): DeliveryState | undefined {
  if (!delivery) return undefined;
  return {
    ...delivery,
    ...(delivery.error
      ? { error: sanitiseDeliveryError(delivery.error) }
      : {}),
  };
}

export function publicVoice(
  voice: VoiceRecord,
): RedactedState["voices"][number] {
  const {
    storageRoot: _root,
    externalMountConfigId: _configId,
    modelPath: _model,
    indexPath: _index,
    previewPath: _preview,
    ...publicRecord
  } = voice;
  return publicRecord;
}

function sanitizeExternalEngine(
  value: ExternalEnginePublicState | undefined,
  remote: boolean,
): ExternalEnginePublicState {
  if (!value) {
    return {
      configured: false,
      effectiveBackend: "local",
      readyForCover: false,
      readyForTraining: false,
      trainingBackend: "local",
      status: "unconfigured",
      mode: null,
      detail: "尚未配置外部翻唱引擎。",
      busy: false,
      capabilities: { cover: false, training: false },
    };
  }
  const status = ["unconfigured", "checking", "ready", "error"].includes(
    value.status,
  )
    ? value.status
    : "error";
  const mode =
    value.mode === "local-docker" || value.mode === "remote-https"
      ? value.mode
      : null;
  const cleanDetail = Array.from(
    String(value.detail ?? "")
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .trim(),
  )
    .slice(0, 400)
    .join("");
  const reasonCode =
    typeof value.reasonCode === "string" &&
    /^[a-z][a-z0-9_]{1,60}$/.test(value.reasonCode)
      ? value.reasonCode
      : undefined;
  const version =
    typeof value.version === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._+-]{0,79}$/.test(value.version)
      ? value.version
      : undefined;
  const checkedAt =
    typeof value.checkedAt === "string" &&
    !Number.isNaN(Date.parse(value.checkedAt))
      ? value.checkedAt
      : undefined;
  const displayUrl =
    !remote &&
    typeof value.displayUrl === "string" &&
    value.displayUrl.length <= 2048 &&
    !/[\u0000-\u001f\u007f]/.test(value.displayUrl)
      ? value.displayUrl
      : undefined;
  const effectiveBackend =
    value.effectiveBackend === "external" ||
    (value.configured && value.effectiveBackend !== "local")
      ? "external"
      : "local";
  const trainingBackend =
    value.trainingBackend === "external" ? "external" : "local";
  return {
    configured: Boolean(value.configured),
    effectiveBackend,
    readyForCover:
      effectiveBackend === "external"
        ? status === "ready" && Boolean(value.capabilities?.cover)
        : Boolean(value.readyForCover),
    readyForTraining:
      trainingBackend === "external"
        ? status === "ready" && Boolean(value.capabilities?.training)
        : Boolean(value.readyForTraining),
    trainingBackend,
    status,
    mode,
    ...(displayUrl ? { displayUrl } : {}),
    ...(version ? { version } : {}),
    detail: cleanDetail || "外部引擎状态不可用。",
    ...(reasonCode ? { reasonCode } : {}),
    ...(checkedAt ? { checkedAt } : {}),
    busy: Boolean(value.busy),
    capabilities: {
      cover: Boolean(value.capabilities?.cover),
      training: Boolean(value.capabilities?.training),
      ...(value.capabilities?.singingEffects === true ? { singingEffects: true } : {}),
      ...(typeof value.capabilities?.harmony === "boolean"
        ? { harmony: value.capabilities.harmony }
        : {}),
      ...(value.capabilities?.harmonyRouting === "lead-only-v1" ? {harmonyRouting:"lead-only-v1" as const} : {}),
    },
  };
}

export function redactedState(
  state: StateRoot,
  health: {
    components: ComponentHealth[];
    onboardingComplete: boolean;
    qq: Omit<RedactedState["qq"], "fileApi"> & { fileApi?: boolean };
    externalEngine?: ExternalEnginePublicState;
  },
  request: {
    remote?: boolean;
    address?: string;
  } = {},
): RedactedState {
  const missing = health.components.filter((entry) => entry.status !== "ready").map((entry) => entry.label);
  const exposePaths = request.remote !== true;
  const songsById = new Map(state.songs.map(song=>[song.id,song]));
  const paths = {
    tools: exposePaths ? state.settings.directories.tools : "",
    downloads: exposePaths ? state.settings.directories.songs : "",
    exports: exposePaths ? state.settings.directories.exports : "",
    voices: exposePaths ? state.settings.directories.voices : "",
  };
  return {
    remote: request.remote === true,
    onboarding: {
      complete: health.onboardingComplete,
      installed: health.onboardingComplete,
      missing,
    },
    components: health.components,
    voices: state.voices
      .filter(
        (voice) =>
          voice.id !== DEFAULT_VOICE_ID &&
          voice.kind !== "source-passthrough",
      )
      .map(publicVoice),
    songs: state.songs.map(({ localPath: _path, sourceUrl: _url, attachedLyrics, ...song }) =>
      ({ ...song, ...(attachedLyrics ? { hasAttachedLyrics: true as const } : {}) })),
    tracks: state.tracks.map((storedTrack) => {
      const {
        filePath: _file,
        mp3Path: _mp3,
        recipe: _recipe,
        embeddedLyrics,
        delivery,
        deliveries,
        ...track
      } = storedTrack;
      const sourceSong = storedTrack.songId ? songsById.get(storedTrack.songId) : undefined;
      const hasAttachedLyrics = !embeddedLyrics && Boolean(attachedLyricsForTrack(storedTrack,sourceSong));
      const publicDelivery = deliveryForOutput(delivery)!;
      const sourceJob = state.jobs.find((job) => job.trackId === track.id);
      const normalizedDeliveries = Object.fromEntries(
        Object.entries(deliveries ?? {}).map(([format, entry]) => [
          format,
          deliveryForOutput(entry),
        ]),
      ) as NonNullable<RedactedState["tracks"][number]["deliveries"]>;
      normalizedDeliveries[deliveryFormatOf(delivery)] = publicDelivery;
      const uncertain = anyDeliveryUncertain({ delivery, deliveries });
      const voiceEligible =
        track.mimeType === "audio/wav" &&
        track.sizeBytes <= state.settings.maxQQVoiceBytes &&
        !uncertain;
      const fileEligible =
        resolveTrustedMP3DeliverySync(
          { mp3Path: _mp3, mp3SizeBytes: track.mp3SizeBytes, mp3Sha256: track.mp3Sha256 },
          QQ_FILE_SAFE_MAX_BYTES,
          state.settings.directories.exports,
        ).ok && !uncertain;
      return {
        ...track,
        ...(embeddedLyrics ? { hasEmbeddedLyrics: true as const } : {}),
        ...(hasAttachedLyrics ? { hasAttachedLyrics: true as const } : {}),
        audioUrl: `/plugins/whale-song/api/audio?id=${encodeURIComponent(track.id)}`,
        deliverableVoice: voiceEligible,
        voiceEligible,
        fileEligible,
        qqDeliveryAvailable: Boolean(
          sourceJob?.request.qqTarget && sourceJob.request.deliverToQQ,
        ),
        delivery: publicDelivery,
        deliveries: normalizedDeliveries,
      };
    }),
    playlists: state.playlists,
    jobs: state.jobs.map(({ request, delivery, deliveries, error, ...job }) => ({
      ...job,
      ...(error
        ? {
            error: {
              ...error,
              message: sanitiseDeliveryError(error.message),
            },
          }
        : {}),
      request: {
        ...(request.songQuery !== undefined ? { songQuery: request.songQuery } : {}),
        ...(request.songArtist !== undefined ? { songArtist: request.songArtist } : {}),
        ...(request.random !== undefined ? { random: request.random } : {}),
        ...(request.songId !== undefined ? { songId: request.songId } : {}),
        outputKind: request.outputKind,
        ...(request.clipStartSec !== undefined ? { clipStartSec: request.clipStartSec } : {}),
        ...(request.clipDurationSec !== undefined ? { clipDurationSec: request.clipDurationSec } : {}),
        voiceId: request.voiceId,
        ...(request.voiceMode !== undefined ? { voiceMode: request.voiceMode } : {}),
        ...(request.keySemitones !== undefined ? { keySemitones: request.keySemitones } : {}),
        ...(request.instrumental !== undefined ? { instrumental: request.instrumental } : {}),
        deliverToQQ: request.deliverToQQ,
        deliveryFormat: request.deliveryFormat ?? "voice",
        hasLocalSource: Boolean(request.folder || request.uploadIds?.length || request.songId),
      },
      ...(delivery
        ? { delivery: deliveryForOutput(delivery) }
        : {}),
      ...(deliveries
        ? {
            deliveries: Object.fromEntries(
              Object.entries(deliveries).map(([format, entry]) => [
                format,
                deliveryForOutput(entry),
              ]),
            ),
          }
        : {}),
    })),
    config: {
      directories: {
        tools: directoryLabel(state.settings.directories.tools),
        songs: directoryLabel(state.settings.directories.songs),
        exports: directoryLabel(state.settings.directories.exports),
        voices: directoryLabel(state.settings.directories.voices),
      },
      paths,
      runtime: Object.fromEntries(
        (Object.keys(state.settings.runtime) as Array<keyof RuntimeSettings>).map((key) => [
          key,
          Boolean(state.settings.runtime[key]),
        ]),
      ) as Record<keyof RuntimeSettings, boolean>,
      defaultVoiceId: state.settings.defaultVoiceId,
      defaultKeySemitones: state.settings.defaultKeySemitones,
      defaultOutputKind: state.settings.defaultOutputKind,
      defaultClipSeconds: state.settings.defaultClipSeconds,
      voiceClipSeconds: state.settings.voiceClipSeconds,
      effects: { ...state.settings.effects },
      naturalEffects: { ...NATURAL_EFFECTS },
      musicSite: { url: exposePaths ? state.settings.musicSite?.url ?? "" : "",
        enabled: exposePaths && Boolean(state.settings.musicSite), qqFallback: exposePaths && Boolean(state.settings.musicSite?.qqFallback),
        ...(exposePaths && state.settings.musicSite?.studioAutoLyrics ? {studioAutoLyrics:true as const} : {}),
        ...(exposePaths && state.settings.musicSite?.qqAutoLyrics ? {qqAutoLyrics:true as const} : {}),
        ...(exposePaths && state.settings.musicSite?.schema === "public-website-v1"
          ? {provider:state.settings.musicSite.provider ?? "netease" as const} : {}) },
      musicSiteBackup: { url: exposePaths ? state.settings.musicSiteBackup?.url ?? "" : "",
        enabled: exposePaths && Boolean(state.settings.musicSiteBackup), qqFallback: exposePaths && Boolean(state.settings.musicSiteBackup?.qqFallback),
        ...(exposePaths && state.settings.musicSiteBackup?.studioAutoLyrics ? {studioAutoLyrics:true as const} : {}),
        ...(exposePaths && state.settings.musicSiteBackup?.qqAutoLyrics ? {qqAutoLyrics:true as const} : {}),
        ...(exposePaths && state.settings.musicSiteBackup?.schema === "public-website-v1"
          ? {provider:state.settings.musicSiteBackup.provider ?? "netease" as const} : {}) },
      instrumental: state.settings.instrumental,
      keepHarmony: state.settings.keepHarmony,
      eqAndDeartifact: state.settings.eqAndDeartifact,
      loudnessTarget: state.settings.loudnessTarget,
      maxDownloadMiB: Math.round(state.settings.maxDownloadBytes / 1024 / 1024),
      maxUploadMiB: Math.round(state.settings.maxUploadBytes / 1024 / 1024),
      maxQQVoiceMiB: Math.round(state.settings.maxQQVoiceBytes / 1024 / 1024),
      lan: state.settings.lan,
    },
    paths,
    qq: { ...health.qq, fileApi: health.qq.fileApi === true },
    externalEngine: sanitizeExternalEngine(
      health.externalEngine,
      request.remote === true,
    ),
    lan: {
      // LAN exposure and its access password belong to WhaleLife's own web
      // server. This plugin never opens a second listener or UPnP mapping.
      enabled: request.remote === true || Boolean(request.address),
      managedByHost: true,
      ...(request.address ? { address: request.address } : {}),
      devices: state.devices
        .filter((device) => !device.revokedAt)
        .map(({ id, name, createdAt, lastSeenAt }) => ({ id, name, createdAt, lastSeenAt })),
    },
    csrfToken: state.csrfToken,
    updatedAt: state.updatedAt,
  };
}

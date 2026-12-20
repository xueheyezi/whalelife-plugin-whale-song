/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { assertManagedVoiceModel } from "../audio/training.ts";
import {
  BUILTIN_DFY_VOICE_ID,
  DEFAULT_VOICE_ID,
  type TrackRecord,
  type VoiceRecord,
} from "../core/model.ts";
import { sanitizeVoiceName } from "../core/settings.ts";
import type { StateRepository } from "../core/store.ts";
import { parseWavHeader } from "../audio/wav.ts";

const SAFE_VOICE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_PREVIEW_BYTES = 64 * 1024 * 1024;

function samePath(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === "win32"
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

function validTimestamp(value: string | undefined, fallback: string): string {
  return value && Number.isFinite(Date.parse(value)) ? value : fallback;
}

async function regularFile(path: string, maximumBytes?: number): Promise<number> {
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(path);
  } catch {
    throw new Error("训练产物不存在或不是有效普通文件。");
  }
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.size <= 0 ||
    (maximumBytes !== undefined && info.size > maximumBytes)
  ) {
    throw new Error("训练产物不存在或不是有效普通文件。");
  }
  return info.size;
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/**
 * Upserts training-owned voices and publishes a verified preview as a normal
 * library track, so the existing player can audition it without exposing a
 * host path in the redacted state.
 */
export class HostTrainingVoiceWriter {
  readonly #repo: StateRepository;
  readonly #resolveVoicesRoot: () => string;

  constructor(
    repo: StateRepository,
    voicesRoot: string | (() => string),
  ) {
    this.#repo = repo;
    this.#resolveVoicesRoot =
      typeof voicesRoot === "function" ? voicesRoot : () => voicesRoot;
  }

  async write(
    voice: VoiceRecord,
    selectedOutputDirectory?: string,
  ): Promise<void> {
    if (typeof voice.id !== "string" || !SAFE_VOICE_ID.test(voice.id)) {
      throw new Error("训练音色 ID 无效，拒绝写入音色库。");
    }
    if (!["ready", "training", "failed"].includes(voice.status)) {
      throw new Error("训练音色状态无效，拒绝写入音色库。");
    }
    if (voice.kind !== "custom-rvc") {
      throw new Error("训练记录只能写入自训音色。");
    }

    // A completion may already have committed the ready voice while the
    // training-state document still says "training". Never downgrade that
    // verified voice during crash recovery.
    if (voice.status !== "ready") {
      const existing = (await this.#repo.read()).voices.find((entry) => entry.id === voice.id);
      if (existing?.status === "ready") return;
    }

    let preparedPreview: TrackRecord | undefined;
    let sizeBytes: number | undefined;
    let verifiedVoice: VoiceRecord | undefined;
    let verifiedRoot: string | undefined;
    if (voice.status === "ready") {
      if (
        !voice.modelPath ||
        !voice.indexPath ||
        !voice.previewPath ||
        !voice.modelSha256 ||
        !voice.indexSha256
      ) {
        throw new Error("训练完成记录缺少模型、索引或试听文件。");
      }
      if (!SHA256.test(voice.modelSha256) || !SHA256.test(voice.indexSha256)) {
        throw new Error("训练完成记录的模型或索引哈希无效。");
      }

      const configuredRoot = selectedOutputDirectory ?? this.#resolveVoicesRoot();
      if (
        typeof configuredRoot !== "string" ||
        !configuredRoot.trim() ||
        !isAbsolute(configuredRoot) ||
        configuredRoot.includes("\0")
      ) {
        throw new Error("请先选择有效的音色模型目录，再保存训练音色。");
      }
      const voicesRoot = resolve(configuredRoot.trim());
      const voiceDirectory = join(voicesRoot, voice.id);
      const expected = {
        modelPath: join(voiceDirectory, "model.pth"),
        indexPath: join(voiceDirectory, "voice.index"),
        previewPath: join(voiceDirectory, "preview.wav"),
        manifestPath: join(voiceDirectory, "manifest.json"),
      };
      if (
        !samePath(voice.modelPath, expected.modelPath) ||
        !samePath(voice.indexPath, expected.indexPath) ||
        !samePath(voice.previewPath, expected.previewPath)
      ) {
        throw new Error("训练产物路径不在该音色的托管目录中，拒绝写入音色库。");
      }

      const [modelSize, indexSize, previewSize, manifestSize] = await Promise.all([
        regularFile(expected.modelPath),
        regularFile(expected.indexPath),
        regularFile(expected.previewPath, MAX_PREVIEW_BYTES),
        regularFile(expected.manifestPath, MAX_MANIFEST_BYTES),
      ]);
      const [modelSha256, indexSha256, previewBytes, manifestBytes] = await Promise.all([
        sha256File(expected.modelPath),
        sha256File(expected.indexPath),
        readFile(expected.previewPath),
        readFile(expected.manifestPath),
      ]);
      if (
        modelSha256 !== voice.modelSha256 ||
        indexSha256 !== voice.indexSha256
      ) {
        throw new Error("训练模型或索引文件与完成记录不一致，拒绝写入音色库。");
      }

      let manifest: unknown;
      try {
        manifest = JSON.parse(manifestBytes.toString("utf8"));
      } catch {
        throw new Error("训练音色管理清单不是有效 JSON。");
      }
      assertManagedVoiceModel(manifest, {
        voiceId: voice.id,
        modelSha256,
        indexSha256,
      });
      if (
        (voice.stepCount !== null && manifest.steps !== voice.stepCount) ||
        (voice.clipCount !== null && manifest.clipCount !== voice.clipCount)
      ) {
        throw new Error("训练音色管理清单与训练记录不一致。");
      }

      const wav = parseWavHeader(previewBytes);
      if (wav.durationSec < 0.25 || wav.durationSec > 60) {
        throw new Error("训练音色试听 WAV 时长无效。");
      }
      const previewSha = createHash("sha256").update(previewBytes).digest("hex");
      sizeBytes = modelSize + indexSize + previewSize;
      const createdAt = validTimestamp(voice.updatedAt, new Date().toISOString());
      preparedPreview = {
        id: randomUUID(),
        title: `${voice.name} · 音色试听`,
        artist: "鲸鱼歌声",
        songId: null,
        voiceId: voice.id,
        voiceName: voice.name,
        outputKind: "clip",
        rangeStartSec: 0,
        rangeDurationSec: wav.durationSec,
        durationSec: wav.durationSec,
        format: "wav",
        mimeType: "audio/wav",
        sizeBytes: previewBytes.length,
        sha256: previewSha,
        createdAt,
        filePath: expected.previewPath,
        recipe: { kind: "voice-preview", voiceId: voice.id },
        delivery: {
          state: "not_requested",
          actionId: "not-requested",
          fileSha256: previewSha,
          updatedAt: createdAt,
        },
      };
      verifiedRoot = voicesRoot;
      verifiedVoice = {
        ...structuredClone(voice),
        modelPath: expected.modelPath,
        indexPath: expected.indexPath,
        previewPath: expected.previewPath,
        modelSha256,
        indexSha256,
      };
    }

    await this.#repo.update((state) => {
      const previous = state.voices.find((entry) => entry.id === voice.id);
      // Re-check under the serialized update in case a ready completion raced
      // with a stale failure write.
      if (previous?.status === "ready" && voice.status !== "ready") return;

      const now = new Date().toISOString();
      const next = structuredClone(verifiedVoice ?? voice);
      next.name = sanitizeVoiceName(
        previous?.name ?? next.name,
        state.voices.map((entry) => entry.name),
        previous?.name,
      );
      next.createdAt = validTimestamp(previous?.createdAt ?? next.createdAt, now);
      next.updatedAt = validTimestamp(next.updatedAt, now);

      if (next.status === "ready") {
        next.storageRoot = verifiedRoot;
        next.sizeBytes = sizeBytes;
        const preview = structuredClone(preparedPreview!);
        preview.title = `${next.name} · 音色试听`;
        preview.voiceName = next.name;
        const ownedPreviews = state.tracks.filter(
          (track) =>
            track.voiceId === voice.id &&
            track.recipe?.kind === "voice-preview",
        );
        const reusable =
          ownedPreviews.find(
            (track) =>
              track.id === previous?.previewTrackId &&
              samePath(track.filePath, preview.filePath),
          ) ??
          ownedPreviews.find((track) => samePath(track.filePath, preview.filePath));
        if (reusable) {
          preview.id = reusable.id;
          preview.createdAt = reusable.createdAt;
        }
        const removedIds = new Set(
          ownedPreviews
            .filter((track) => track.id !== preview.id)
            .map((track) => track.id),
        );
        if (removedIds.size) {
          state.tracks = state.tracks.filter((track) => !removedIds.has(track.id));
          for (const playlist of state.playlists) {
            const retained = playlist.trackIds.filter((trackId) => !removedIds.has(trackId));
            if (retained.length !== playlist.trackIds.length) {
              playlist.trackIds = retained;
              playlist.updatedAt = now;
            }
          }
        }
        next.previewTrackId = preview.id;
        state.tracks = state.tracks.filter((track) => track.id !== preview.id);
        state.tracks.unshift(preview);
        if (state.tracks.length > 1000) state.tracks.length = 1000;
      } else {
        // File-bearing fields must only enter the library after verification.
        delete next.storageRoot;
        delete next.sizeBytes;
        delete next.modelPath;
        delete next.modelSha256;
        delete next.indexPath;
        delete next.indexSha256;
        delete next.previewPath;
        delete next.previewTrackId;
      }

      if (previous) {
        const index = state.voices.indexOf(previous);
        if (index < 0) throw new Error("训练音色在保存前被移除。");
        state.voices[index] = next;
      } else {
        state.voices.push(next);
      }
      if (!state.voices.some((entry) => entry.id === state.settings.defaultVoiceId && entry.status === "ready")) {
        state.settings.defaultVoiceId =
          state.voices.find((entry) => entry.id === BUILTIN_DFY_VOICE_ID && entry.status === "ready")?.id ??
          state.voices.find((entry) => entry.id !== DEFAULT_VOICE_ID && entry.status === "ready")?.id ??
          state.settings.defaultVoiceId;
      }
    });
  }
}

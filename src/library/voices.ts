/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { randomUUID } from "node:crypto";
import {
  lstat,
  readdir,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import {
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import {
  BUILTIN_DFY_VOICE_ID,
  DEFAULT_VOICE_ID,
  type StateRoot,
  type VoiceRecord,
} from "../core/model.ts";
import { sanitizeVoiceName } from "../core/settings.ts";
import type { StateRepository } from "../core/store.ts";

const ACTIVE_JOB_STATUSES = new Set([
  "queued",
  "resolving",
  "running",
  "exporting",
  "delivering",
]);
const MANAGED_VOICE_FILES = new Set([
  "manifest.json",
  "model.pth",
  "voice.index",
  "preview.wav",
]);

function now(): string {
  return new Date().toISOString();
}

function voiceId(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{2,80}$/.test(value)) {
    throw new Error("音色 ID 无效。");
  }
  return value;
}

function samePath(left: string, right: string): boolean {
  const normalizedLeft = resolve(left);
  const normalizedRight = resolve(right);
  return process.platform === "win32"
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

function sameVoiceForDeletion(
  left: VoiceRecord,
  right: VoiceRecord,
): boolean {
  return (
    left.id === right.id &&
    left.kind === right.kind &&
    left.status === right.status &&
    left.updatedAt === right.updatedAt &&
    left.storageRoot === right.storageRoot &&
    left.modelPath === right.modelPath &&
    left.indexPath === right.indexPath &&
    left.previewPath === right.previewPath &&
    left.previewTrackId === right.previewTrackId
  );
}

function expectedVoiceDirectory(
  voice: VoiceRecord,
  configuredRoot: string,
): string | undefined {
  const root = voice.storageRoot ?? configuredRoot;
  if (
    typeof root !== "string" ||
    !root.trim() ||
    !isAbsolute(root) ||
    root.includes("\0") ||
    typeof voice.modelPath !== "string" ||
    !isAbsolute(voice.modelPath) ||
    voice.modelPath.includes("\0")
  ) {
    return undefined;
  }
  const directory = join(resolve(root.trim()), voice.id);
  if (!samePath(voice.modelPath, join(directory, "model.pth"))) {
    return undefined;
  }
  if (
    voice.indexPath &&
    (!isAbsolute(voice.indexPath) ||
      voice.indexPath.includes("\0") ||
      !samePath(voice.indexPath, join(directory, "voice.index")))
  ) {
    return undefined;
  }
  if (
    voice.previewPath &&
    (!isAbsolute(voice.previewPath) ||
      voice.previewPath.includes("\0") ||
      !samePath(voice.previewPath, join(directory, "preview.wav")))
  ) {
    return undefined;
  }
  return directory;
}

type VerifiedVoiceDirectory =
  | { kind: "missing" }
  | { kind: "unsafe" }
  | {
      kind: "managed";
      root: string;
      directory: string;
    };

async function verifyVoiceDirectory(
  voice: VoiceRecord,
  configuredRoot: string,
): Promise<VerifiedVoiceDirectory> {
  const directory = expectedVoiceDirectory(voice, configuredRoot);
  if (!directory) return { kind: "unsafe" };

  let directoryInfo;
  try {
    directoryInfo = await lstat(directory);
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return { kind: "missing" };
    }
    throw new Error("音色文件目录无法访问，未删除音色。");
  }
  if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) {
    return { kind: "unsafe" };
  }

  let root: string;
  let canonicalDirectory: string;
  try {
    root = await realpath(resolve(voice.storageRoot ?? configuredRoot));
    canonicalDirectory = await realpath(directory);
  } catch {
    throw new Error("音色文件目录无法验证，未删除音色。");
  }
  const canonicalRelative = relative(root, canonicalDirectory);
  if (
    !canonicalRelative ||
    canonicalRelative === ".." ||
    canonicalRelative.startsWith(`..${sep}`) ||
    !samePath(canonicalDirectory, join(root, voice.id))
  ) {
    return { kind: "unsafe" };
  }

  let entries;
  try {
    entries = await readdir(canonicalDirectory, { withFileTypes: true });
  } catch {
    throw new Error("音色文件目录无法读取，未删除音色。");
  }
  const names = new Set(entries.map((entry) => entry.name));
  if (
    entries.some(
      (entry) =>
        !MANAGED_VOICE_FILES.has(entry.name) ||
        entry.isSymbolicLink() ||
        !entry.isFile(),
    ) ||
    !names.has("manifest.json") ||
    !names.has("model.pth") ||
    (voice.indexPath && !names.has("voice.index")) ||
    (voice.previewPath && !names.has("preview.wav"))
  ) {
    return { kind: "unsafe" };
  }
  return {
    kind: "managed",
    root,
    directory: canonicalDirectory,
  };
}

export interface VoiceServiceOptions {
  removeDirectory?: (directory: string) => Promise<void>;
}

export class VoiceService {
  readonly #repo: StateRepository;
  readonly #removeDirectory: (directory: string) => Promise<void>;

  constructor(repo: StateRepository, options: VoiceServiceOptions = {}) {
    this.#repo = repo;
    this.#removeDirectory =
      options.removeDirectory ??
      ((directory) => rm(directory, { recursive: true, force: true }));
  }

  async rename(payload: Record<string, unknown>): Promise<VoiceRecord> {
    const id = voiceId(payload.voiceId);
    return this.#repo.update((state) => {
      const voice = state.voices.find((entry) => entry.id === id);
      if (!voice) throw new Error("找不到这个音色。");
      if (voice.kind !== "custom-rvc") throw new Error("内置公共音色不能重命名。");
      voice.name = sanitizeVoiceName(
        payload.name,
        state.voices.map((entry) => entry.name),
        voice.name,
      );
      voice.updatedAt = now();
      if (voice.previewTrackId) {
        const preview = state.tracks.find((track) => track.id === voice.previewTrackId);
        if (preview) {
          preview.title = `${voice.name} · 音色试听`;
          preview.voiceName = voice.name;
        }
      }
      return structuredClone(voice);
    });
  }

  async setDefault(payload: Record<string, unknown>): Promise<VoiceRecord> {
    const id = typeof payload.voiceId === "string" ? payload.voiceId : "";
    if (!id) throw new Error("缺少音色 ID。");
    return this.#repo.update((state) => {
      const voice = state.voices.find((entry) => entry.id === id);
      if (!voice || voice.status !== "ready") throw new Error("只能把已经就绪的音色设为默认。");
      if (voice.id === DEFAULT_VOICE_ID) {
        throw new Error("旧的原声伴唱已停止作为默认可选音色。");
      }
      state.settings.defaultVoiceId = voice.id;
      return structuredClone(voice);
    });
  }

  async remove(payload: Record<string, unknown>): Promise<{
    deleted: true;
    voiceId: string;
    filesRemoved: boolean;
  }> {
    const id = voiceId(payload.voiceId);
    const snapshot = await this.#repo.read();
    const voice = snapshot.voices.find((entry) => entry.id === id);
    if (!voice) throw new Error("找不到这个音色。");
    if (voice.id === DEFAULT_VOICE_ID || voice.kind !== "custom-rvc") {
      throw new Error("默认公共音色不能删除。");
    }
    if (voice.status === "training") {
      throw new Error("这个音色仍在训练，请先取消训练任务。");
    }
    if (
      snapshot.jobs.some(
        (job) =>
          job.voiceId === id && ACTIVE_JOB_STATUSES.has(job.status),
      )
    ) {
      throw new Error("仍有任务正在使用这个音色，请完成或取消任务后再删除。");
    }

    const verifiedDirectory = await verifyVoiceDirectory(
      voice,
      snapshot.settings.directories.voices,
    );
    const tombstone =
      verifiedDirectory.kind === "managed"
        ? join(
            dirname(verifiedDirectory.directory),
            `.delete-${id}-${randomUUID()}`,
          )
        : undefined;
    if (verifiedDirectory.kind === "managed" && tombstone) {
      try {
        await rename(verifiedDirectory.directory, tombstone);
      } catch {
        throw new Error("音色文件正在被使用或没有删除权限，状态未改动。");
      }
    }

    try {
      await this.#repo.update((state) => {
        const current = state.voices.find((entry) => entry.id === id);
        if (!current || !sameVoiceForDeletion(current, voice)) {
          throw new Error("音色在删除前发生了变化，已取消删除。");
        }
        if (current.status === "training") {
          throw new Error("这个音色仍在训练，请先取消训练任务。");
        }
        if (
          state.jobs.some(
            (job) =>
              job.voiceId === id && ACTIVE_JOB_STATUSES.has(job.status),
          )
        ) {
          throw new Error("仍有任务正在使用这个音色，请完成或取消任务后再删除。");
        }
        const removedPreviewIds = new Set(
          state.tracks
            .filter(
              (track) =>
                track.voiceId === id &&
                track.recipe?.kind === "voice-preview",
            )
            .map((track) => track.id),
        );
        state.voices = state.voices.filter((entry) => entry.id !== id);
        if (state.settings.defaultVoiceId === id) {
          state.settings.defaultVoiceId =
            state.voices.find(
              (entry) =>
                entry.id === BUILTIN_DFY_VOICE_ID &&
                entry.status === "ready",
            )?.id ??
            state.voices.find(
              (entry) =>
                entry.id !== DEFAULT_VOICE_ID &&
                entry.status === "ready",
            )?.id ??
            BUILTIN_DFY_VOICE_ID;
        }
        if (removedPreviewIds.size) {
          state.tracks = state.tracks.filter(
            (track) => !removedPreviewIds.has(track.id),
          );
          for (const playlist of state.playlists) {
            const retained = playlist.trackIds.filter(
              (trackId) => !removedPreviewIds.has(trackId),
            );
            if (retained.length !== playlist.trackIds.length) {
              playlist.trackIds = retained;
              playlist.updatedAt = now();
            }
          }
        }
      });
    } catch (error) {
      if (tombstone && verifiedDirectory.kind === "managed") {
        try {
          await rename(tombstone, verifiedDirectory.directory);
        } catch {
          throw new Error(
            "保存删除结果失败，且音色目录回滚失败；请停止任务后检查音色模型目录。",
          );
        }
      }
      throw new Error(
        `删除音色失败：${error instanceof Error ? error.message : "无法保存删除结果。"}`,
      );
    }

    let filesRemoved =
      verifiedDirectory.kind === "missing";
    if (tombstone) {
      try {
        await this.#removeDirectory(tombstone);
        filesRemoved = true;
      } catch {
        filesRemoved = false;
      }
    }
    return { deleted: true, voiceId: id, filesRemoved };
  }

  static builtin(state: StateRoot): VoiceRecord | undefined {
    return state.voices.find(
      (entry) =>
        entry.id === BUILTIN_DFY_VOICE_ID && entry.status === "ready",
    );
  }
}

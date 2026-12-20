/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { SourceError, type AudioExtension, type LocalSong } from "./types.ts";

const SUPPORTED_EXTENSIONS = new Set<AudioExtension>([
  ".aac",
  ".flac",
  ".m4a",
  ".mp3",
  ".ogg",
  ".opus",
  ".wav",
]);

export function audioExtension(name: string): AudioExtension | null {
  const ext = extname(name).toLowerCase();
  return SUPPORTED_EXTENSIONS.has(ext as AudioExtension) ? (ext as AudioExtension) : null;
}

export function isSupportedAudioName(name: string): boolean {
  return audioExtension(name) !== null;
}

function comparablePath(value: string): string {
  const normalised = resolve(value);
  return process.platform === "win32" ? normalised.toLocaleLowerCase() : normalised;
}

/** True only when `target` is `root` itself or below it, without string-prefix tricks. */
export function isPathInside(root: string, target: string): boolean {
  const rel = relative(comparablePath(root), comparablePath(target));
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

export async function resolveLocalAudioFile(
  inputPath: string,
  allowedRoots?: readonly string[],
): Promise<LocalSong> {
  if (!inputPath || inputPath.includes("\0")) {
    throw new SourceError("path", "音频文件路径无效。");
  }
  if (!isAbsolute(inputPath)) {
    throw new SourceError("path", "请选择完整的音频文件路径。");
  }
  let canonical: string;
  try {
    canonical = await realpath(inputPath);
  } catch (error) {
    throw new SourceError("not_found", "找不到选择的音频文件。", { cause: error });
  }
  if (allowedRoots?.length) {
    const roots = await Promise.all(
      allowedRoots.map((root) =>
        realpath(root).catch(() => {
          throw new SourceError("path", "允许导入的目录已经不存在。");
        }),
      ),
    );
    if (!roots.some((root) => isPathInside(root, canonical))) {
      throw new SourceError("path", "音频文件不在允许导入的目录中。");
    }
  }
  const info = await stat(canonical);
  if (!info.isFile()) throw new SourceError("path", "选择的项目不是音频文件。");
  const extension = audioExtension(canonical);
  if (!extension) {
    throw new SourceError("file_type", "只支持 WAV、FLAC、MP3、M4A、OGG、OPUS 和 AAC 音频。");
  }
  return {
    name: basename(canonical, extname(canonical)),
    hostPath: canonical,
    extension,
    bytes: info.size,
    modifiedAtMs: info.mtimeMs,
  };
}

export async function scanLocalAudioDirectory(
  inputPath: string,
  options: { recursive?: boolean; maxFiles?: number } = {},
): Promise<LocalSong[]> {
  if (!inputPath || inputPath.includes("\0") || !isAbsolute(inputPath)) {
    throw new SourceError("path", "样本目录路径无效。");
  }
  let root: string;
  try {
    root = await realpath(inputPath);
  } catch (error) {
    throw new SourceError("not_found", "选择的目录不存在。", { cause: error });
  }
  const rootInfo = await stat(root);
  if (!rootInfo.isDirectory()) throw new SourceError("path", "选择的项目不是目录。");
  const recursive = options.recursive === true;
  const maxFiles = Math.max(1, Math.min(options.maxFiles ?? 10_000, 50_000));
  const found: LocalSong[] = [];
  const queue: string[] = [root];
  const visited = new Set<string>();
  while (queue.length && found.length < maxFiles) {
    const dir = queue.shift()!;
    if (visited.has(dir)) continue;
    visited.add(dir);
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      if (dir === root) throw new SourceError("path", "无法读取选择的目录。");
      continue;
    }
    for (const entry of entries) {
      if (found.length >= maxFiles) break;
      const candidate = resolve(dir, entry.name);
      // Do not follow symlinks during scans; a link can escape the chosen root.
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (recursive) queue.push(candidate);
        continue;
      }
      if (!entry.isFile()) continue;
      const extension = audioExtension(entry.name);
      if (!extension) continue;
      let info;
      try {
        info = await lstat(candidate);
      } catch {
        continue;
      }
      if (!info.isFile() || !isPathInside(root, candidate)) continue;
      found.push({
        name: basename(entry.name, extname(entry.name)),
        hostPath: candidate,
        extension,
        bytes: info.size,
        modifiedAtMs: info.mtimeMs,
      });
    }
  }
  return found.sort((left, right) => left.name.localeCompare(right.name, "zh-CN"));
}

function normaliseTitle(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, "");
}

export function scoreLocalSong(query: string, song: LocalSong): number {
  const q = normaliseTitle(query);
  const name = normaliseTitle(song.name);
  if (!q || !name) return 0;
  let score = 0;
  if (name === q) score += 100;
  else if (name.includes(q)) score += 65;
  else if (q.includes(name) && Array.from(name).length >= 2) score += 45;
  return score;
}

export function findBestLocalSong(query: string, songs: readonly LocalSong[]): LocalSong | null {
  return (
    songs
      .map((song, index) => ({ song, index, score: scoreLocalSong(query, song) }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score || a.index - b.index)[0]?.song ?? null
  );
}

export function pickRandomLocalSong(
  songs: readonly LocalSong[],
  options: { random?: () => number; excludeIds?: readonly string[] } = {},
): LocalSong | null {
  const excluded = new Set(options.excludeIds ?? []);
  const pool = songs.filter((song) => !excluded.has(song.hostPath));
  if (!pool.length) return null;
  const random = options.random ?? Math.random;
  const value = random();
  const safe = Number.isFinite(value) ? Math.min(0.999999999, Math.max(0, value)) : 0;
  return pool[Math.floor(safe * pool.length)];
}

const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

/** Produces a display/file stem, never a path. */
export function sanitizeFileStem(value: string, fallback = "歌曲"): string {
  let stem = value
    .normalize("NFKC")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/[<>:"/\\|?*]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[. ]+/g, "")
    .replace(/[. ]+$/g, "")
    .trim();
  stem = Array.from(stem).slice(0, 100).join("");
  if (!stem || stem === "." || stem === ".." || WINDOWS_RESERVED.test(stem)) {
    stem = fallback;
  }
  return stem;
}

export function displayDirectoryName(hostPath: string): string {
  const name = basename(resolve(hostPath));
  return name || (dirname(resolve(hostPath)) === resolve(hostPath) ? hostPath : "所选目录");
}


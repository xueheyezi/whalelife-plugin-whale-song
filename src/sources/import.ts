/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { link, mkdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { matchesNamedFilename, matchesNamedSong } from "./named-song.ts";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  findBestLocalSong,
  pickRandomLocalSong,
  resolveLocalAudioFile,
  sanitizeFileStem,
  scanLocalAudioDirectory,
} from "./local.ts";
import {
  SourceError,
  abortError,
  type DownloadedAudio,
  type RemoteSong,
  type LocalSong,
  type SongAsset,
} from "./types.ts";

const DEFAULT_MAX_LOCAL_BYTES = 256 * 1024 * 1024;

export type DurationProbe = (
  hostPath: string,
  options: { signal?: AbortSignal },
) => Promise<number | null | undefined>;

export function previewWarning(duration: number | undefined): string | undefined {
  if (!duration || duration <= 0 || duration > 31) return;
  return `原曲只有 ${Math.round(duration)} 秒，可能是试听片段，已停止整首翻唱。请导入有权使用的完整原曲，或改选片段。`;
}

export type SongSourceOptions = {
  probeDuration?: DurationProbe;
  random?: () => number;
  maxLocalBytes?: number;
};

export type AcquireResult = {
  asset: SongAsset;
  matched: "local";
  reused: boolean;
};

export type AcquireQueryOptions = {
  query: string;
  destinationDir: string;
  localDirectory?: string;
  signal?: AbortSignal;
  /** Only for a named QQ request. Paths are matched against the scanned, allowed directory. */
  qqMatch?: {
    artist?: string;
    records: readonly { localPath: string; title: string; artist: string; sha256: string }[];
  };
};

/**
 * One deep interface for all song inputs. Browser callers submit selections;
 * the host performs local path access and content-addressed imports.
 */
export class SongSource {
  readonly #probeDuration?: DurationProbe;
  readonly #random: () => number;
  readonly #maxLocalBytes: number;

  constructor(options: SongSourceOptions = {}) {
    this.#probeDuration = options.probeDuration;
    this.#random = options.random ?? Math.random;
    this.#maxLocalBytes = options.maxLocalBytes ?? DEFAULT_MAX_LOCAL_BYTES;
  }

  async scanLocal(directory: string, recursive = false): Promise<LocalSong[]> {
    return scanLocalAudioDirectory(directory, { recursive });
  }

  async importLocalFile(
    hostPath: string,
    destinationDir: string,
    options: { signal?: AbortSignal; allowedRoots?: readonly string[]; title?: string; artist?: string } = {},
  ): Promise<SongAsset> {
    const local = await resolveLocalAudioFile(hostPath, options.allowedRoots);
    return (await this.#copyLocal(local, destinationDir, options)).asset;
  }

  async importLocalMatch(
    query: string,
    sourceDirectory: string,
    destinationDir: string,
    options: { signal?: AbortSignal; recursive?: boolean } = {},
  ): Promise<SongAsset | null> {
    const songs = await this.scanLocal(sourceDirectory, options.recursive === true);
    const excluded = new Set<string>();
    while (true) {
      const hit = findBestLocalSong(
        query,
        songs.filter((song) => !excluded.has(song.hostPath)),
      );
      if (!hit) return null;
      if (await this.#validLocalAudio(hit, options.signal)) {
        return (await this.#copyLocal(hit, destinationDir, options)).asset;
      }
      excluded.add(hit.hostPath);
    }
  }

  /** Match by name in the local library; never fall back to a network source. */
  async findOrAcquire(options: AcquireQueryOptions): Promise<AcquireResult> {
    const query = options.query.trim();
    if (!query) throw new SourceError("not_found", "请告诉鲸鱼想唱的歌名。");
    options.signal?.throwIfAborted();
    if (options.localDirectory) {
      const localSongs = await this.scanLocal(options.localDirectory);
      if (options.qqMatch) {
        const criteria = { title: query, artist: options.qqMatch.artist };
        const pathKey = (path: string) => process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
        const byPath = new Map(options.qqMatch.records.map(record => [pathKey(record.localPath), record]));
        const hits = localSongs.flatMap(local => {
          const record = byPath.get(pathKey(local.hostPath));
          // Only remove a managed suffix that agrees with saved content identity.
          const suffix = record && /^[a-f0-9]{64}$/u.test(record.sha256) ? "-" + record.sha256 : undefined;
          const stem = suffix && local.name.endsWith(suffix) ? local.name.slice(0, -suffix.length) : local.name;
          if (record ? matchesNamedSong(criteria, record.title, record.artist) ||
                       (!record.artist && !!criteria.artist && matchesNamedFilename(criteria, stem)) :
                       matchesNamedFilename(criteria, stem)) return [{ local, record }];
          return [];
        });
        if (hits.length > 1) {
          throw new SourceError("ambiguous", "本地曲库有多个符合的版本，没有替你选。请说明歌手，或在「创作室」选中具体原曲。");
        }
        const hit = hits[0];
        if (hit && await this.#validLocalAudio(hit.local, options.signal)) {
          const published = await this.#copyLocal(hit.local, options.destinationDir, {
            signal: options.signal, title: hit.record?.title ?? (criteria.artist ? criteria.title : undefined),
            artist: hit.record?.artist || criteria.artist, expectedSha256: hit.record?.sha256,
          });
          return { asset: published.asset, matched: "local", reused: published.reused };
        }
        const wanted = options.qqMatch.artist ? query + " / " + options.qqMatch.artist : query;
        throw new SourceError("not_found", "本地曲库未找到「" + wanted + "」的精确匹配；不会使用相似歌名或其他歌手的版本。请在「创作室」导入有权使用的原曲。");
      }
      const excluded = new Set<string>();
      while (true) {
        const hit = findBestLocalSong(
          query,
          localSongs.filter((song) => !excluded.has(song.hostPath)),
        );
        if (!hit) break;
        if (await this.#validLocalAudio(hit, options.signal)) {
          const published = await this.#copyLocal(hit, options.destinationDir, options);
          return { asset: published.asset, matched: "local", reused: published.reused };
        }
        excluded.add(hit.hostPath);
      }
    }
    throw new SourceError("not_found", `本地曲库未找到「${query}」。请先在创作室导入有权使用的音频。`);
  }

  async acquireRandom(options: {
    destinationDir: string;
    localDirectory?: string;
    signal?: AbortSignal;
  }): Promise<AcquireResult> {
    if (options.signal?.aborted) throw abortError(options.signal);
    if (options.localDirectory) {
      const localSongs = await this.scanLocal(options.localDirectory);
      const excluded: string[] = [];
      while (true) {
        const hit = pickRandomLocalSong(localSongs, {
          random: this.#random,
          excludeIds: excluded,
        });
        if (!hit) break;
        if (await this.#validLocalAudio(hit, options.signal)) {
          const published = await this.#copyLocal(hit, options.destinationDir, options);
          return { asset: published.asset, matched: "local", reused: published.reused };
        }
        excluded.push(hit.hostPath);
      }
    }
    throw new SourceError("not_found", "本地曲库没有可用音频。请先在创作室导入有权使用的原曲。");
  }

  async importDownloadedAudio(
    result: RemoteSong, audio: DownloadedAudio, destination: string,
    options: { signal?: AbortSignal; maxBytes: number },
  ): Promise<SongAsset> {
    ensureSignalOpen(options.signal);
    if (!audio.bytes.length || audio.bytes.length > Math.min(options.maxBytes, this.#maxLocalBytes)) {
      throw new SourceError("file_size", "网站原曲文件的大小超出允许范围。");
    }
    const hash = createHash("sha256").update(audio.bytes).digest("hex");
    if (hash !== audio.sha256) throw new SourceError("invalid_response", "网站原曲校验失败。");
    await ensureDirectory(destination);
    const temp = join(destination, `.import-${randomUUID()}${audio.minimumDurationSec && audio.extension===".mp3" ? ".mp3" : ""}.part`);
    try {
      await writeFile(temp, audio.bytes, { flag: "wx", signal: options.signal });
      let verifiedDuration: number | undefined;
      if (audio.minimumDurationSec !== undefined) {
        const seconds = await this.#probeDuration?.(temp,{signal:options.signal});
        ensureSignalOpen(options.signal);
        if (typeof seconds!=="number" || !Number.isFinite(seconds)) {
          throw new SourceError("file_type","无法验证音频时长，请检查 FFprobe 设置。");
        }
        if (seconds<audio.minimumDurationSec) {
          throw new SourceError("file_type",`音频不足 ${audio.minimumDurationSec} 秒，可能是试听片段，未保存。`);
        }
        verifiedDuration=seconds;
      }
      const { asset } = await this.#publishTemp(temp, {
        verifiedDuration,
        title: result.title, artist: result.artist, source: "local", sha256: hash,
        filenameStem: sanitizeFileStem(result.title, "song"),
        extension: audio.extension, mime: audio.mime,
      }, destination, options.signal);
      asset.downloadedFromSite = true;
      if (result.provider !== "opensubsonic" && result.provider !== "json-api") asset.legacyWebImport = true;
      asset.durationSec ??= result.durationSec;
      return asset;
    } finally {
      await unlink(temp).catch(() => {});
    }
  }

  async #copyLocal(
    local: LocalSong,
    destinationDir: string,
    options: { signal?: AbortSignal; title?: string; artist?: string; expectedSha256?: string },
  ): Promise<{ asset: SongAsset; reused: boolean }> {
    ensureSignalOpen(options.signal);
    if (local.bytes > this.#maxLocalBytes) {
      throw new SourceError("file_size", `本地音频超过 ${Math.round(this.#maxLocalBytes / 1024 / 1024)} MiB 上限。`);
    }
    await ensureDirectory(destinationDir);
    const temp = join(destinationDir, `.import-${randomUUID()}.part`);
    const hash = createHash("sha256");
    let bytes = 0;
    const maxBytes = this.#maxLocalBytes;
    const meter = new Transform({
      transform(chunk, _encoding, callback) {
        const part = Buffer.from(chunk);
        bytes += part.byteLength;
        if (bytes > maxBytes) {
          callback(new SourceError("file_size", "本地音频超过允许的大小。"));
          return;
        }
        hash.update(part);
        callback(null, part);
      },
    });
    try {
      await pipeline(
        createReadStream(local.hostPath),
        meter,
        createWriteStream(temp, { flags: "wx" }),
        options.signal ? { signal: options.signal } : {},
      );
    } catch (error) {
      await unlink(temp).catch(() => {});
      if (options.signal?.aborted) throw abortError(options.signal);
      if (error instanceof SourceError) throw error;
      throw new SourceError("storage", "无法复制选择的音频文件。", { cause: error });
    }
    const sha256 = hash.digest("hex");
    if (options.expectedSha256 && sha256 !== options.expectedSha256) {
      await unlink(temp).catch(() => {});
      throw new SourceError("changed", "已保存的原曲文件发生变化；请在「创作室」重新导入并选择正确版本。");
    }
    let title = (options.title ?? local.name).trim() || local.name;
    while (title.length > 65 && title.endsWith("-" + sha256)) title = title.slice(0, -65);
    const stem = sanitizeFileStem(title, local.name);
    return await this.#publishTemp(
      temp,
      {
        title,
        artist: (options.artist ?? "").trim(),
        source: "local",
        filenameStem: stem,
        extension: local.extension,
        mime: mimeForExtension(local.extension),
        sha256,
      },
      destinationDir,
      options.signal,
    );
  }

  async #validLocalAudio(song: LocalSong, signal?: AbortSignal): Promise<boolean> {
    if (!this.#probeDuration) return true;
    try {
      const duration = await this.#probeDuration(song.hostPath, { signal });
      if (duration === undefined) return true; // External-only installation without FFprobe.
      return typeof duration === "number" && Number.isFinite(duration) && duration > 0;
    } catch (error) {
      if (signal?.aborted) throw abortError(signal);
      return false;
    }
  }

  async #publishTemp(
    temp: string,
    metadata: PublishMetadata,
    destinationDir: string,
    signal?: AbortSignal,
  ): Promise<{ asset: SongAsset; reused: boolean }> {
    if (signal?.aborted) throw abortError(signal);
    const filename = `${metadata.filenameStem}-${metadata.sha256}${metadata.extension}`;
    const finalPath = join(destinationDir, filename);
    let reused = false;
    try {
      if (await sha256File(finalPath) === metadata.sha256) reused = true;
    } catch {
      reused = false;
    }
    try {
      if (reused) {
        await unlink(temp);
      } else {
        try {
          // Publish only a completed file and never replace a concurrent winner.
          await link(temp, finalPath);
          await unlink(temp);
        } catch (error) {
          if (await fileExists(finalPath)) {
            if (await sha256File(finalPath) === metadata.sha256) {
              reused = true;
              await unlink(temp);
            } else {
              throw error;
            }
          } else {
            // Some removable filesystems do not support hard links. The
            // destination did not exist before this fallback rename.
            await rename(temp, finalPath);
          }
        }
      }
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw new SourceError("storage", "无法把歌曲保存到所选目录。", { cause: error });
    }
    let durationSec = metadata.verifiedDuration;
    if (durationSec===undefined && this.#probeDuration) {
      try {
        const duration = await this.#probeDuration(finalPath, { signal });
        if (typeof duration === "number" && Number.isFinite(duration) && duration > 0) {
          durationSec = duration;
        }
      } catch {
        if (signal?.aborted) {
          await unlink(temp).catch(() => {});
          throw abortError(signal);
        }
      }
    }
    const info = await stat(finalPath);
    return {
      reused,
      asset: {
        id: metadata.sha256,
        title: metadata.title,
        artist: metadata.artist,
        source: metadata.source,
        filename,
        hostPath: finalPath,
        extension: metadata.extension,
        mime: metadata.mime,
        bytes: info.size,
        sha256: metadata.sha256,
        ...(durationSec !== undefined ? { durationSec } : {}),
        acquiredAt: new Date().toISOString(),
      },
    };
  }
}

type PublishMetadata = {
  verifiedDuration?: number;
  title: string;
  artist: string;
  source: "local";
  filenameStem: string;
  extension: SongAsset["extension"];
  mime: string;
  sha256: string;
};

function mimeForExtension(extension: SongAsset["extension"]): string {
  return (
    {
      ".aac": "audio/aac",
      ".flac": "audio/flac",
      ".m4a": "audio/mp4",
      ".mp3": "audio/mpeg",
      ".ogg": "audio/ogg",
      ".opus": "audio/opus",
      ".wav": "audio/wav",
    } as const
  )[extension];
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

async function ensureDirectory(destinationDir: string): Promise<void> {
  if (!destinationDir || !isAbsolute(destinationDir) || destinationDir.includes("\0")) {
    throw new SourceError("path", "请选择完整且可写的原曲保存目录。");
  }
  try {
    await mkdir(resolve(destinationDir), { recursive: true });
    const info = await stat(destinationDir);
    if (!info.isDirectory()) throw new Error("not a directory");
  } catch (error) {
    throw new SourceError("storage", "无法创建或使用原曲保存目录。", { cause: error });
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

function ensureSignalOpen(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}


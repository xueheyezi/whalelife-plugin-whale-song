/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { link, mkdir, rename, stat, unlink } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  JbsouClient,
  rankRemoteSongs,
  resolveSupportedSiteUrl,
  scoreRemoteSong,
} from "./jbsou.ts";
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
  type LocalSong,
  type MusicProvider,
  type RemoteSong,
  type SongAsset,
} from "./types.ts";

const DEFAULT_MAX_LOCAL_BYTES = 256 * 1024 * 1024;

export type DurationProbe = (
  hostPath: string,
  options: { signal?: AbortSignal },
) => Promise<number | null>;

export type SongSourceOptions = {
  jbsou?: JbsouClient;
  probeDuration?: DurationProbe;
  random?: () => number;
  maxLocalBytes?: number;
};

export type AcquireResult = {
  asset: SongAsset;
  matched: "local" | "jbsou";
  reused: boolean;
};

export type AcquireQueryOptions = {
  query: string;
  destinationDir: string;
  localDirectory?: string;
  providers?: readonly MusicProvider[];
  signal?: AbortSignal;
};

/**
 * One deep interface for all song inputs. Browser callers submit selections;
 * the host performs path access, site search and downloads.
 */
export class SongSource {
  readonly #jbsou: JbsouClient;
  readonly #probeDuration?: DurationProbe;
  readonly #random: () => number;
  readonly #maxLocalBytes: number;

  constructor(options: SongSourceOptions = {}) {
    this.#jbsou = options.jbsou ?? new JbsouClient();
    this.#probeDuration = options.probeDuration;
    this.#random = options.random ?? Math.random;
    this.#maxLocalBytes = options.maxLocalBytes ?? DEFAULT_MAX_LOCAL_BYTES;
  }

  supportedSite(value: string): "jbsou" {
    return resolveSupportedSiteUrl(value).adapter;
  }

  async scanLocal(directory: string, recursive = false): Promise<LocalSong[]> {
    return scanLocalAudioDirectory(directory, { recursive });
  }

  async searchSite(
    query: string,
    options: {
      siteUrl?: string;
      provider?: MusicProvider;
      page?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ adapter: "jbsou"; songs: RemoteSong[] }> {
    if (options.siteUrl !== undefined) this.supportedSite(options.siteUrl);
    const songs = await this.#jbsou.search(query, {
      provider: options.provider,
      page: options.page,
      signal: options.signal,
    });
    const ranked = rankRemoteSongs(query, songs);
    return { adapter: "jbsou", songs: ranked.length ? ranked : songs };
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

  async importRemote(
    song: RemoteSong,
    destinationDir: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<SongAsset> {
    if (options.signal?.aborted) throw abortError(options.signal);
    const audio = await this.#jbsou.download(song, { signal: options.signal });
    const stem = sanitizeFileStem(
      [song.title, song.artist].filter(Boolean).join(" - "),
      song.title || "歌曲",
    );
    const asset = await this.#publishBytes(
      audio.bytes,
      {
        title: song.title,
        artist: song.artist,
        source: "jbsou",
        filenameStem: stem,
        extension: audio.extension,
        mime: audio.mime,
        sha256: audio.sha256,
      },
      destinationDir,
      options.signal,
    );
    return asset.asset;
  }

  /**
   * Finds a local match first. When absent, searches enabled public providers
   * and downloads the deterministic best match.
   */
  async findOrAcquire(options: AcquireQueryOptions): Promise<AcquireResult> {
    const query = options.query.trim();
    if (!query) throw new SourceError("not_found", "请告诉鲸鱼想唱的歌名。");
    options.signal?.throwIfAborted();
    if (options.localDirectory) {
      const localSongs = await this.scanLocal(options.localDirectory);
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
    const providers = options.providers?.length
      ? [...new Set(options.providers)]
      : (["netease", "qq", "kugou", "kuwo"] as const);
    const failures: SourceError[] = [];
    for (const provider of providers) {
      if (options.signal?.aborted) throw abortError(options.signal);
      try {
        const found = await this.#jbsou.search(query, { provider, signal: options.signal });
        const ranked = rankRemoteSongs(query, found).filter((item) => scoreRemoteSong(query, item) > 0);
        if (!ranked.length) continue;
        const asset = await this.importRemote(ranked[0], options.destinationDir, options);
        return { asset, matched: "jbsou", reused: false };
      } catch (error) {
        if (options.signal?.aborted) throw abortError(options.signal);
        if (error instanceof SourceError) {
          if (isTerminalSourceFailure(error)) throw error;
          failures.push(error);
        }
        else failures.push(new SourceError("network", "搜索歌曲时发生错误。", { cause: error }));
      }
    }
    const detail = failures.find((error) => error.code === "network")?.message;
    throw new SourceError("not_found", detail ? `没有找到可下载的「${query}」：${detail}` : `没有找到可下载的「${query}」。`);
  }

  /**
   * Implements QQ's “随便唱个片段”: reuse a local song when present; otherwise
   * choose one configured search term and one real search result at random.
   */
  async acquireRandom(options: {
    destinationDir: string;
    localDirectory?: string;
    searchTerms?: readonly string[];
    providers?: readonly MusicProvider[];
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
    const terms = (options.searchTerms ?? []).map((term) => term.trim()).filter(Boolean);
    if (!terms.length) {
      throw new SourceError("not_found", "歌库是空的，也没有配置随机选歌关键词。请先在创作室导入一首歌。");
    }
    const order = [...terms];
    for (let i = order.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.min(0.999999999, Math.max(0, this.#random())) * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    const providers = options.providers?.length
      ? [...new Set(options.providers)]
      : (["netease", "qq", "kugou", "kuwo"] as const);
    let lastError: SourceError | undefined;
    for (const term of order) {
      for (const provider of providers) {
        try {
          const found = await this.#jbsou.search(term, { provider, signal: options.signal });
          const pool = rankRemoteSongs(term, found);
          if (!pool.length) continue;
          const index = Math.floor(Math.min(0.999999999, Math.max(0, this.#random())) * pool.length);
          const asset = await this.importRemote(pool[index], options.destinationDir, options);
          return { asset, matched: "jbsou", reused: false };
        } catch (error) {
          if (options.signal?.aborted) throw abortError(options.signal);
          if (error instanceof SourceError) {
            if (isTerminalSourceFailure(error)) throw error;
            lastError = error;
          }
        }
      }
    }
    throw new SourceError(
      "not_found",
      lastError?.message ? `暂时没能随机找到歌曲：${lastError.message}` : "暂时没能随机找到歌曲。",
    );
  }

  async #copyLocal(
    local: LocalSong,
    destinationDir: string,
    options: { signal?: AbortSignal; title?: string; artist?: string },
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
    const title = (options.title ?? local.name).trim() || local.name;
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
      return typeof duration === "number" && Number.isFinite(duration) && duration > 0;
    } catch (error) {
      if (signal?.aborted) throw abortError(signal);
      return false;
    }
  }

  async #publishBytes(
    bytes: Uint8Array,
    metadata: PublishMetadata,
    destinationDir: string,
    signal?: AbortSignal,
  ): Promise<{ asset: SongAsset; reused: boolean }> {
    if (signal?.aborted) throw abortError(signal);
    await ensureDirectory(destinationDir);
    const temp = join(destinationDir, `.import-${randomUUID()}.part`);
    try {
      await pipeline(
        readableFromBytes(bytes),
        createWriteStream(temp, { flags: "wx" }),
        signal ? { signal } : {},
      );
    } catch (error) {
      await unlink(temp).catch(() => {});
      if (signal?.aborted) throw abortError(signal);
      throw new SourceError("storage", "无法保存下载的歌曲。", { cause: error });
    }
    return await this.#publishTemp(temp, metadata, destinationDir, signal);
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
    let durationSec: number | undefined;
    if (this.#probeDuration) {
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
  title: string;
  artist: string;
  source: "local" | "jbsou";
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

function readableFromBytes(bytes: Uint8Array): NodeJS.ReadableStream {
  return Readable.from([Buffer.from(bytes)]);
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

function isTerminalSourceFailure(error: SourceError): boolean {
  return (
    ["cancelled", "storage", "path", "unsafe_url", "unsupported_site"].includes(error.code) ||
    (error.code === "invalid_response" && !error.retryable)
  );
}

function ensureSignalOpen(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}


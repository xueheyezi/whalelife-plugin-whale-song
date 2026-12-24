/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

export type AudioExtension = ".aac" | ".flac" | ".m4a" | ".mp3" | ".ogg" | ".opus" | ".wav";

export type MusicProvider = "netease" | "qq" | "kugou" | "kuwo" | "opensubsonic" | "json-api" | "website";

export type RemoteSong = {
  provider: MusicProvider; id: string; title: string; artist: string;
  downloadUrl: string; durationSec?: number; quality?: string; page: number; sourceIndex: number;
  mayHaveCompanion?: true;
  lyricUrl?: string;
  coverUrl?: string;
  pageUrl?: string;
};

export type DownloadedAudio = {
  bytes: Uint8Array; extension: AudioExtension; mime: string; sha256: string; sourceUrl: string;
  minimumDurationSec?: number;
};

export type LocalSong = {
  name: string;
  hostPath: string;
  extension: AudioExtension;
  bytes: number;
  modifiedAtMs: number;
};

export type SongAsset = {
  /** Stable, content-addressed ID. Never derived from a display name. */
  id: string;
  title: string;
  artist: string;
  source: "local";
  /** The local file predates retirement of website downloads. */
  legacyWebImport?: boolean;
  downloadedFromSite?: true;
  filename: string;
  hostPath: string;
  extension: AudioExtension;
  mime: string;
  bytes: number;
  sha256: string;
  durationSec?: number;
  acquiredAt: string;
};

export type SourceErrorCode =
  | "cancelled"
  | "unsupported_site"
  | "unsafe_url"
  | "network"
  | "search_unavailable"
  | "not_found"
  | "ambiguous"
  | "changed"
  | "file_type"
  | "file_size"
  | "path"
  | "storage"
  | "invalid_response";

export class SourceError extends Error {
  readonly code: SourceErrorCode;
  readonly retryable: boolean;

  constructor(code: SourceErrorCode, message: string, options: { retryable?: boolean; cause?: unknown } = {}) {
    super(message, { cause: options.cause });
    this.name = "SourceError";
    this.code = code;
    this.retryable = options.retryable ?? false;
  }
}

export function abortError(signal?: AbortSignal): SourceError {
  return new SourceError(
    "cancelled",
    signal?.reason instanceof Error ? signal.reason.message : "操作已取消。",
    { cause: signal?.reason },
  );
}


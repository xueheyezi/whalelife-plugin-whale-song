/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import type { SongRecord, TrackRecord } from "../core/model.ts";
import { lyricsForOutput, parseEmbeddedTextLyrics, type EmbeddedLyrics } from "./embedded-lyrics.ts";

export const MAX_ORIGINAL_LRC_BYTES = 32 * 1024;

export function readOriginalLrc(input: unknown): EmbeddedLyrics | undefined {
  if (typeof input !== "string" || Buffer.byteLength(input) > MAX_ORIGINAL_LRC_BYTES) return;
  const parsed = parseEmbeddedTextLyrics(input.replace(/^\uFEFF/,""));
  return parsed?.timed ? parsed : undefined;
}

/** Used only for a user-selected audio/LRC pair; no filesystem or network discovery. */
export function sameLrcName(lyric: unknown, audio: string): boolean {
  if (typeof lyric !== "string" || !/\.lrc$/i.test(lyric) || lyric.length > 255 || /[\\/\x00-\x1f]/.test(lyric)) return false;
  const stem = (filename: string) => filename.replace(/\.[^.]+$/,"").normalize("NFC").toLowerCase();
  return stem(lyric) === stem(audio);
}

/** The attachment stays with the exact source, before and after making covers. */
export function attachedLyricsForTrack(track: TrackRecord, song?: SongRecord): EmbeddedLyrics | undefined {
  if (!song?.attachedLyrics || song.id !== track.songId) return;
  const originalDuration = song.durationSec;
  const start = track.rangeStartSec;
  const planned = track.rangeDurationSec;
  if (originalDuration === null || !Number.isFinite(originalDuration) || originalDuration <= 0 ||
    start === null || !Number.isFinite(start) || start < 0 ||
    !Number.isFinite(planned) || planned <= 0 || start+planned > originalDuration+.5 ||
    (track.outputKind === "full" && (start !== 0 || Math.abs(planned-originalDuration) > .5)) ||
    song.attachedLyrics.rows.some(row=>row.text && Number(row.ms) > (originalDuration+3)*1000)) return;
  return lyricsForOutput(song.attachedLyrics, {
    full: track.outputKind === "full",
    startSec: start,
    plannedSec: planned,
    actualSec: track.durationSec,
  });
}

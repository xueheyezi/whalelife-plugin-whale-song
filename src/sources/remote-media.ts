/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import type { AudioExtension, RemoteSong } from "./types.ts";

function normaliseSearchText(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, "");
}

// Bounded stream estimate for search results only. FFprobe measures saved audio.
const liveVariants = /(?:\blive\b|演唱会|现场|翻唱|cover)/iu;
const accompanimentVariants = /(?:伴奏|instrumental|remix|dj版|纯音乐|铃声|试听|片段)/iu;

export function scoreRemoteSong(query: string, song: RemoteSong): number {
  const q = normaliseSearchText(query);
  const title = normaliseSearchText(song.title);
  const artist = normaliseSearchText(song.artist);
  if (!q || !title) return 0;
  let score = 0;
  if (title === q) score += 100;
  else if (title.includes(q)) score += 65;
  else if (q.includes(title) && Array.from(title).length >= 2) score += 45;
  if (q.includes(title) && artist && q.includes(artist)) score += 25;
  for (const token of query
    .normalize("NFKC")
    .toLocaleLowerCase()
    .split(/\s+/u)
    .filter((part) => part.length >= 2)) {
    if (title.includes(token)) score += 8;
    if (artist.includes(token)) score += 4;
  }
  if (liveVariants.test(song.title) && !liveVariants.test(query)) score -= 55;
  if (accompanimentVariants.test(song.title) && !accompanimentVariants.test(query)) score -= 70;
  return score;
}

export function rankRemoteSongs(query: string, songs: readonly RemoteSong[]): RemoteSong[] {
  return songs
    .map((song, order) => ({ song, order, score: scoreRemoteSong(query, song) }))
    .sort((left, right) => right.score - left.score || left.order - right.order)
    .map((item) => item.song);
}

export function detectAudio(
  bytes: Uint8Array,
  pathOrName = "",
  contentType = "",
): { extension: AudioExtension; mime: string } | null {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b.length >= 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WAVE") {
    return { extension: ".wav", mime: "audio/wav" };
  }
  if (b.length >= 4 && b.subarray(0, 4).toString("latin1") === "fLaC") {
    return { extension: ".flac", mime: "audio/flac" };
  }
  if (b.length >= 4 && b.subarray(0, 4).toString("latin1") === "OggS") {
    return { extension: ".ogg", mime: "audio/ogg" };
  }
  if (b.length >= 12 && b.subarray(4, 8).toString("latin1") === "ftyp") {
    return { extension: ".m4a", mime: "audio/mp4" };
  }
  if (
    (b.length >= 3 && b.subarray(0, 3).toString("latin1") === "ID3") ||
    (b.length >= 2 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && (b[1] & 0x06) !== 0)
  ) {
    return { extension: ".mp3", mime: "audio/mpeg" };
  }
  const extension = pathOrName.toLowerCase().match(/\.(aac|flac|m4a|mp3|ogg|opus|wav)$/)?.[0];
  const declared = contentType.split(";", 1)[0].trim().toLowerCase();
  // Extension or a generic audio MIME never overrides the required magic check.
  void extension;
  void declared;
  return null;
}

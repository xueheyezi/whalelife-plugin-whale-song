/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { lookup } from "node:dns/promises";
import { setTimeout as wait } from "node:timers/promises";
import type { SongRecord, TrackRecord } from "../core/model.ts";
import { createPinnedHttpsTransport, resolvePublicTarget, type SafeHttpResponse } from "./pinned-https.ts";
import { lyricsForOutput, parseEmbeddedTextLyrics, type EmbeddedLyrics } from "./embedded-lyrics.ts";

const ORIGIN = "https://lrclib.net";
const USER_AGENT = "WhaleSong/0.4.17 (+https://github.com/xueheyezi/whalelife-plugin-whale-song)";
const MAX_RESPONSE = 256 * 1024;
const SPACING_MS = 1000; // Keep below the published guidance; honor any lower Retry-After limit.
type Signature = { title: string; artist: string; duration: number };
type Status = "not-found" | "ambiguous" | "unavailable" | "rate-limited" | "busy";
type Result = { state: Status } | { state: "found"; lyrics: EmbeddedLyrics };
type Get = (url: URL, signal: AbortSignal) => Promise<SafeHttpResponse>;

function normalized(value: unknown): string {
  if (typeof value !== "string" || value.length > 240) return "";
  return value.normalize("NFKC").trim().replace(/\s+/gu," ").replace(/[\p{Cc}\p{Cf}]/gu,"");
}

export function onlineLyricsSignature(track: TrackRecord, song?: SongRecord): Signature | undefined {
  if (track.embeddedLyrics || !song || (song.source !== "jbsou" && song.source !== "opensubsonic") || song.id !== track.songId) return;
  const title = normalized(song.title), artist = normalized(song.artist), duration = song.durationSec;
  if (!title || !artist || duration === null || !Number.isFinite(duration) || duration < 1 || duration > 3600) return;
  // Only known provenance and timelines. Never derive names from a local path or an upload.
  const start = track.rangeStartSec, plan = track.rangeDurationSec, actual = track.durationSec;
  if (start === null || !Number.isFinite(start) || start < 0 ||
      !Number.isFinite(plan) || plan <= 0 || !Number.isFinite(actual) || actual <= 0 ||
      Math.abs(plan-actual) > .5 || start+plan > duration+.5 ||
      (track.outputKind === "full" && (start !== 0 || Math.abs(duration-actual) > .75))) return;
  return { title, artist, duration };
}

function matching(value: Record<string, unknown>, key: Signature): boolean {
  return normalized(value.trackName).toLowerCase() === key.title.toLowerCase() &&
    normalized(value.artistName).toLowerCase() === key.artist.toLowerCase() &&
    typeof value.duration === "number" && Number.isFinite(value.duration) &&
    Math.abs(value.duration-key.duration) <= 2 &&
    Number.isSafeInteger(value.id) && (value.id as number) > 0;
}

function head(response: SafeHttpResponse,name: string) {
  const value = response.headers[name];
  return Array.isArray(value) ? value[0] ?? "" : value ?? "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function body(response: SafeHttpResponse): unknown {
  if (response.body.byteLength > MAX_RESPONSE || !/^application\/json(?:\s*;|\s*$)/i.test(head(response,"content-type"))) {
    throw Error("LRCLIB response unsupported");
  }
  return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(response.body));
}

const transport = createPinnedHttpsTransport();
const readLrclib: Get = async (url,signal) => {
  if (url.origin !== ORIGIN || url.username || url.password ||
      (url.pathname !== "/api/v2/search" && !/^\/api\/get\/[1-9][0-9]{0,15}$/.test(url.pathname))) throw Error("Unsupported LRCLIB route");
  const target = await resolvePublicTarget(url, async hostname => await lookup(hostname,{all:true}),signal);
  return await transport({
    target, method:"GET", headers:{Accept:"application/json","User-Agent":USER_AGENT},
    signal, timeoutMs:4500, maxBytes:MAX_RESPONSE, purpose:"search",
  });
};

/** Fixed read-only provider, no redirects, no alternate service and no saved lyrics. */
export class OnlineLyricsClient {
  #busy = false;
  #last = 0;
  #cooldown = 0;
  readonly #get: Get;
  constructor(get: Get = readLrclib) { this.#get = get; }

  async #read(url: URL,signal: AbortSignal): Promise<SafeHttpResponse> {
    const delay = this.#last + SPACING_MS - Date.now();
    if (delay > 0) await wait(delay,undefined,{signal});
    signal.throwIfAborted();
    let response: SafeHttpResponse;
    try { response = await this.#get(url,signal); }
    finally { this.#last = Date.now(); }
    if (response.status === 429 || (response.status === 503 && head(response,"retry-after"))) {
      const raw = head(response,"retry-after").trim();
      let delay = /^\d+$/.test(raw) ? Math.min(Number(raw)*1000,Number.MAX_SAFE_INTEGER) : Date.parse(raw)-Date.now();
      if (!Number.isFinite(delay) || delay <= 0) delay = 60_000;
      this.#cooldown = Math.min(Number.MAX_SAFE_INTEGER,Date.now()+delay+Math.floor(Math.random()*Math.min(5000,delay*.3)));
    }
    return response;
  }

  async find(key: Signature,track: TrackRecord,signal: AbortSignal): Promise<Result> {
    if (Date.now() < this.#cooldown) return {state:"rate-limited"};
    if (this.#busy) return {state:"busy"};
    this.#busy = true;
    const runSignal = AbortSignal.any([signal,AbortSignal.timeout(11_000)]);
    try {
      const search = new URL("/api/v2/search",ORIGIN);
      search.searchParams.set("track_name",key.title);
      search.searchParams.set("artist_name",key.artist);
      const matches = await this.#read(search,runSignal);
      if (Date.now() < this.#cooldown) return {state:"rate-limited"};
      if (matches.status === 404) return {state:"not-found"};
      if (matches.status !== 200) return {state:"unavailable"};
      const records = body(matches);
      if (!Array.isArray(records) || records.length > 20) return {state:"unavailable"};
      const valid = records.filter(isRecord).filter(entry=>matching(entry,key));
      // 20 records is the documented page cap, no pagination. Don't treat an incomplete result as unique.
      if (valid.length > 1 || (valid.length && records.length === 20)) return {state:"ambiguous"};
      const candidate = valid[0];
      if (!candidate || candidate.instrumental !== false ||
        (candidate.hasSyncedLyrics !== true && (track.outputKind !== "full" || candidate.hasPlainLyrics !== true))) return {state:"not-found"};
      const data = await this.#read(new URL("/api/get/"+candidate.id,ORIGIN),runSignal);
      if (Date.now() < this.#cooldown) return {state:"rate-limited"};
      if (data.status === 404) return {state:"not-found"};
      if (data.status !== 200) return {state:"unavailable"};
      const record = body(data);
      if (!isRecord(record) || record.id !== candidate.id || record.instrumental !== false || !matching(record,key)) return {state:"not-found"};
      const synced = typeof record.syncedLyrics === "string" ? parseEmbeddedTextLyrics(record.syncedLyrics) : undefined;
      const plain = track.outputKind === "full" && typeof record.plainLyrics === "string"
        ? parseEmbeddedTextLyrics(record.plainLyrics) : undefined;
      const lyrics = lyricsForOutput(synced?.timed ? synced : plain, {
        full:track.outputKind === "full", startSec:track.rangeStartSec,
        plannedSec:track.rangeDurationSec, actualSec:track.durationSec,
      });
      return lyrics ? {state:"found",lyrics} : {state:"not-found"};
    } catch { return {state:"unavailable"}; }
    finally { this.#busy = false; }
  }
}

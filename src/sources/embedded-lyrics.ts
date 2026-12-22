/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";

export type EmbeddedLyrics = {
  timed: boolean;
  rows: Array<{ ms: number | null; text: string }>;
};

const MAX_TAG = 2 * 1024 * 1024;
const MAX_TEXT = 32 * 1024;
const MAX_ROWS = 800;
const MAX_LINE = 800;
const MAX_MS = 24 * 60 * 60 * 1000;

function safeText(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0B-\x1F\x7F]/g, "");
}

export function validateEmbeddedLyrics(value: unknown): EmbeddedLyrics | undefined {
  if (!value || typeof value !== "object") return;
  const { timed, rows } = value as EmbeddedLyrics;
  if (typeof timed !== "boolean" || !Array.isArray(rows) || rows.length > MAX_ROWS) return;
  const clean: EmbeddedLyrics["rows"] = [];
  let size = 0, previous = -1;
  for (const row of rows) {
    if (!row || typeof row.text !== "string" || row.text.length > MAX_LINE) return;
    if (timed) {
      if (row.ms === null || !Number.isInteger(row.ms) || row.ms < 0 || row.ms > MAX_MS || row.ms <= previous) return;
      previous = row.ms;
    } else if (row.ms !== null) return;
    const text = safeText(row.text).trim();
    size += Buffer.byteLength(text);
    if (size > MAX_TEXT) return;
    clean.push({ ms: row.ms, text });
  }
  return clean.some(row => row.text) ? { timed, rows: clean } : undefined;
}

function timedRows(rows: Array<{ ms: number; text: string }>): EmbeddedLyrics | undefined {
  const grouped = new Map<number, string>();
  for (const { ms, text } of rows) {
    const current = grouped.get(ms);
    grouped.set(ms, current && text && current !== text ? current + "\n" + text : current || text);
  }
  return validateEmbeddedLyrics({ timed: true, rows: [...grouped].sort(([a],[b]) => a-b).map(([ms,text]) => ({ ms,text })) });
}

export function parseEmbeddedTextLyrics(raw: string): EmbeddedLyrics | undefined {
  if (Buffer.byteLength(raw) > MAX_TEXT) return;
  const lines = safeText(raw).split("\n").map(line => line.trim());
  if (lines.length > MAX_ROWS) return;
  const marked: Array<{ ms: number; text: string }> = [];
  let offset = 0;
  for (let line of lines) {
    const offsetTag = /^\[offset:\s*([+-]?\d{1,7})\s*\]$/i.exec(line);
    if (offsetTag) { offset = Number(offsetTag[1]); continue; }
    const times: number[] = [];
    let stamp: RegExpExecArray | null;
    while ((stamp = /^\[(\d{1,3}):([0-5]\d)(?:[.:](\d{1,3}))?\]\s*/.exec(line))) {
      times.push((Number(stamp[1]) * 60 + Number(stamp[2])) * 1000 + Number((stamp[3] || "").padEnd(3, "0")));
      if (times.length + marked.length > MAX_ROWS) return;
      line = line.slice(stamp[0].length);
    }
    for (const ms of times) marked.push({ ms, text: line });
  }
  if (marked.length) return timedRows(marked.map(row => ({...row, ms: Math.max(0,row.ms-offset)})));
  return validateEmbeddedLyrics({ timed: false, rows: lines.filter(Boolean).map(text => ({ ms: null, text })) });
}

function syncSafe(bytes: Buffer, start: number): number {
  const b = bytes.subarray(start,start+4);
  return b.length === 4 && b.every(v => v < 128)
    ? ((b[0] << 21) | (b[1] << 14) | (b[2] << 7) | b[3]) : -1;
}

function textCodec(id: number) {
  let little: boolean | undefined;
  const width = id === 1 || id === 2 ? 2 : 1;
  function split(buf: Buffer, start: number) {
    for (let end = start; end + width <= buf.length; end += width) {
      if (buf[end] === 0 && (width === 1 || buf[end+1] === 0)) return [buf.subarray(start,end), end+width] as const;
    }
    return undefined;
  }
  function decode(bytes: Buffer) {
    if (!bytes.length) return "";
    if (id === 0) return bytes.toString("latin1");
    if (id === 3) return new TextDecoder("utf-8",{fatal:true}).decode(bytes);
    if (id === 1) {
      if (bytes[0] === 0xff && bytes[1] === 0xfe) little = true;
      else if (bytes[0] === 0xfe && bytes[1] === 0xff) little = false;
      if (little === undefined) throw Error("Missing UTF-16 byte order");
    }
    return new TextDecoder(little ? "utf-16le" : "utf-16be",{fatal:true}).decode(bytes);
  }
  return { split, decode };
}

function id3Frame(frame: Buffer, synced: boolean, version: number): EmbeddedLyrics | undefined {
  if (frame.length > MAX_TEXT * 3 || frame.length < (synced ? 7 : 5) || frame[0] > (version === 3 ? 1 : 3)) return;
  if (synced && (frame[4] !== 2 || frame[5] !== 1)) return; // Milliseconds and Lyrics only.
  try {
    const codec = textCodec(frame[0]);
    const descriptor = codec.split(frame,synced ? 6 : 4);
    if (!descriptor) return;
    const [label,start] = descriptor;
    codec.decode(label); // Establish byte order for following strings when present.
    if (!synced) return parseEmbeddedTextLyrics(codec.decode(frame.subarray(start)));
    const parts: Array<{ ms: number; text: string }> = [];
    let at = start, previous = -1;
    while (at < frame.length) {
      const pair = codec.split(frame,at);
      if (!pair || pair[1] + 4 > frame.length || parts.length >= MAX_ROWS) return;
      const ms = frame.readUInt32BE(pair[1]);
      const text = safeText(codec.decode(pair[0]));
      if (ms < previous || ms > MAX_MS) return;
      parts.push({ ms, text });
      previous = ms;
      at = pair[1] + 4;
    }
    // Some encoders timestamp syllables; explicitly marked newlines are line boundaries.
    if (!parts.some(part => part.text.includes("\n"))) return timedRows(parts);
    const lines: Array<{ ms: number; text: string }> = [];
    let line = "", startMs = 0;
    for (const part of parts) {
      const split = part.text.split("\n");
      for (const [i, text] of split.entries()) {
        if (i && line.trim()) { lines.push({ ms:startMs, text:line }); line = ""; }
        if (text && !line) startMs = part.ms;
        line += text;
      }
    }
    if (line.trim()) lines.push({ ms:startMs, text:line });
    return timedRows(lines);
  } catch { return undefined; }
}

function readId3(header: Buffer, tag: Buffer): EmbeddedLyrics | undefined {
  const version = header[3];
  let at = 0;
  if (header[5] & 0x40) {
    if (tag.length < 4) return;
    at = version === 3 ? 4+tag.readUInt32BE(0) : syncSafe(tag,0);
    if (at < 6 || at > tag.length) return;
  }
  let fallback: EmbeddedLyrics | undefined;
  for (let i = 0; at + 10 <= tag.length && i < 2048; i++) {
    const id = tag.toString("latin1",at,at+4);
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const size = version === 3 ? tag.readUInt32BE(at+4) : syncSafe(tag,at+4);
    const bodyStart = at+10, flags = tag[at+9];
    if (size < 0 || size > tag.length-bodyStart) break;
    at = bodyStart+size;
    if (flags !== 0 || !["SYLT","USLT","TXXX"].includes(id)) continue; // No transformed frames.
    const frame = tag.subarray(bodyStart,at);
    let value: EmbeddedLyrics | undefined;
    if (id !== "TXXX") value = id3Frame(frame,id === "SYLT",version);
    else if (frame.length > 2 && frame.length <= MAX_TEXT*3 && frame[0] <= (version === 3 ? 1 : 3)) {
      try {
        const codec = textCodec(frame[0]);
        const descriptor = codec.split(frame,1);
        if (descriptor && commonLyricTag(codec.decode(descriptor[0]))) {
          value = parseEmbeddedTextLyrics(codec.decode(frame.subarray(descriptor[1])));
        }
      } catch { /* Optional comment not readable. */ }
    }
    if (value?.timed) return value;
    fallback ??= value;
  }
  return fallback;
}

function flacComments(block: Buffer): EmbeddedLyrics | undefined {
  if (block.length < 8) return;
  const vendor = block.readUInt32LE(0);
  let at = 4 + vendor;
  if (at + 4 > block.length) return;
  const count = block.readUInt32LE(at);
  if (count > 2048) return;
  at += 4;
  let fallback: EmbeddedLyrics | undefined;
  for (let i=0; i<count && at+4<=block.length; i++) {
    const length = block.readUInt32LE(at);
    at += 4;
    if (length > block.length-at) return;
    const bytes = block.subarray(at,at+length);
    at += length;
    const eq = bytes.indexOf(61);
    if (length > MAX_TEXT || eq < 1 || eq > 16) continue;
    const name = bytes.toString("ascii",0,eq).toUpperCase();
    if (!commonLyricTag(name)) continue;
    try {
      const result = parseEmbeddedTextLyrics(new TextDecoder("utf-8",{fatal:true}).decode(bytes.subarray(eq+1)));
      if (result?.timed) return result;
      fallback ??= result;
    } catch { /* Not UTF-8. */ }
  }
  return fallback;
}

function commonLyricTag(name: string): boolean {
  return ["LYRICS","UNSYNCEDLYRICS","SYNCEDLYRICS","USLT"].includes(name.toUpperCase());
}

/** Read only bounded tags in the already acquired local audio; no sidecar paths or URLs. */
export async function readEmbeddedLyrics(path: string): Promise<EmbeddedLyrics | undefined> {
  try {
    const named = await lstat(path);
    if (!named.isFile()) return;
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.dev !== named.dev || stat.ino !== named.ino) return;
      const read = async (offset: number, length: number) => {
        if (length < 0 || length > MAX_TAG || offset+length > stat.size) return;
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await file.read(buffer,0,length,offset);
        return bytesRead === length ? buffer : undefined;
      };
      const head = await read(0,10);
      if (!head) return;
      if (head.toString("ascii",0,3) === "ID3" && [3,4].includes(head[3]) && !(head[5] & 0x80)) {
        const tag = await read(10,syncSafe(head,6));
        return tag ? readId3(head,tag) : undefined;
      }
      if (head.toString("ascii",0,4) !== "fLaC") return;
      let at = 4;
      for (let i=0; i<64; i++) {
        const block = await read(at,4);
        if (!block) return;
        at += 4;
        const size = block.readUIntBE(1,3);
        if ((block[0]&127) === 4) {
          const comments = await read(at,size);
          if (comments) return flacComments(comments);
        }
        if (block[0]&128) return;
        at += size;
      }
    } finally { await file.close(); }
  } catch { /* Lyrics are optional; never fail the cover on tag or read errors. */ }
}

/** Keep source timing only when the output still matches its planned window. */
export function lyricsForOutput(
  lyrics: EmbeddedLyrics | undefined, selection: { full: boolean; startSec: number | null; plannedSec?: number; actualSec: number },
): EmbeddedLyrics | undefined {
  if (!lyrics) return;
  const { full, startSec, plannedSec, actualSec } = selection;
  const knownTimeline =
    startSec !== null && Number.isFinite(startSec) && startSec >= 0 &&
    plannedSec !== undefined && Number.isFinite(plannedSec) && plannedSec > 0 &&
    Number.isFinite(actualSec) && actualSec > 0 && Math.abs(plannedSec-actualSec) <= 0.5;
  if (!lyrics.timed || !knownTimeline) {
    // Plain text cannot be mapped to a clip. An uncertain full track can still show unsynced text.
    return full ? validateEmbeddedLyrics({ timed:false, rows:lyrics.rows.filter(row=>row.text).map(row=>({ms:null,text:row.text})) }) : undefined;
  }
  const start = Math.round(startSec*1000), end = start + Math.round(Math.min(actualSec,plannedSec)*1000);
  const previous = lyrics.rows.findLast(row=>row.ms!<start);
  const rows = lyrics.rows.filter(row=>row.ms!>=start && row.ms!<end).map(row=>({ms:row.ms!-start,text:row.text}));
  if (!full && rows.length && rows[0].ms > 0 && previous?.text) rows.unshift({ms:0,text:previous.text});
  return validateEmbeddedLyrics({ timed:true, rows });
}

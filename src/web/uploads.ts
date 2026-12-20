/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, open, readdir, rm, stat } from "node:fs/promises";
import { basename, resolve, sep } from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { UploadPurpose, UploadRecord } from "../core/model.ts";
import type { StateRepository } from "../core/store.ts";

export class UploadError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "UploadError";
    this.status = status;
  }
}

export interface DetectedAudio {
  mimeType: "audio/wav" | "audio/mpeg" | "audio/flac" | "audio/ogg" | "audio/mp4";
  extension: ".wav" | ".mp3" | ".flac" | ".ogg" | ".m4a";
}

interface NonAudioUpload {
  extension: ".pth" | ".index";
  mimeType: "application/octet-stream";
}

export const UPLOAD_RETENTION_MS = 24 * 60 * 60 * 1000;

export function detectAudio(bytes: Uint8Array): DetectedAudio | undefined {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    buffer.length >= 12 &&
    buffer.toString("latin1", 0, 4) === "RIFF" &&
    buffer.toString("latin1", 8, 12) === "WAVE"
  ) {
    return { mimeType: "audio/wav", extension: ".wav" };
  }
  if (buffer.length >= 4 && buffer.toString("latin1", 0, 4) === "fLaC") {
    return { mimeType: "audio/flac", extension: ".flac" };
  }
  if (buffer.length >= 4 && buffer.toString("latin1", 0, 4) === "OggS") {
    return { mimeType: "audio/ogg", extension: ".ogg" };
  }
  if (buffer.length >= 12 && buffer.toString("latin1", 4, 8) === "ftyp") {
    return { mimeType: "audio/mp4", extension: ".m4a" };
  }
  if (
    (buffer.length >= 3 && buffer.toString("latin1", 0, 3) === "ID3") ||
    (buffer.length >= 2 && buffer[0] === 0xff && (buffer[1]! & 0xe0) === 0xe0)
  ) {
    return { mimeType: "audio/mpeg", extension: ".mp3" };
  }
  return undefined;
}

export function safeUploadName(value: string): string {
  const cleaned = basename(value).normalize("NFC").replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.length > 180) {
    throw new UploadError("文件名无效或过长。");
  }
  return cleaned;
}

export function safeRelativeName(value: string, fallback: string): string {
  const segments = value
    .normalize("NFC")
    .replace(/\\/g, "/")
    .split("/")
    .map((part) => part.replace(/[\u0000-\u001f\u007f]/g, "").trim())
    .filter((part) => part && part !== "." && part !== "..");
  const joined = segments.slice(0, 8).join("/");
  return (joined || fallback).slice(0, 400);
}

const UPLOAD_PURPOSES = new Set<UploadPurpose>([
  "song",
  "training",
  "voice-model",
  "voice-index",
]);

function nonAudioUpload(
  purpose: UploadPurpose,
  name: string,
): NonAudioUpload | undefined {
  const lower = name.toLowerCase();
  if (purpose === "voice-model" && lower.endsWith(".pth")) {
    return { extension: ".pth", mimeType: "application/octet-stream" };
  }
  if (purpose === "voice-index" && lower.endsWith(".index")) {
    return { extension: ".index", mimeType: "application/octet-stream" };
  }
  return undefined;
}

function validatedBatch(value: string): string {
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(value)) throw new UploadError("上传批次标识无效。");
  return value;
}

export class UploadStore {
  readonly #root: string;
  readonly #repo: StateRepository;
  readonly #maxUploadBytes: () => number;
  readonly #maxCollectionBytes: () => number;
  #retentionGuard:
    | ((upload: UploadRecord) => boolean | Promise<boolean>)
    | undefined;
  #tail: Promise<unknown> = Promise.resolve();

  constructor(options: {
    root: string;
    repo: StateRepository;
    maxUploadBytes: () => number;
    maxCollectionBytes: () => number;
  }) {
    this.#root = resolve(options.root);
    this.#repo = options.repo;
    this.#maxUploadBytes = options.maxUploadBytes;
    this.#maxCollectionBytes = options.maxCollectionBytes;
  }

  async init(options: { prune?: boolean } = {}): Promise<void> {
    await mkdir(this.#root, { recursive: true });
    if (options.prune !== false) await this.prune();
  }

  setRetentionGuard(
    guard: (upload: UploadRecord) => boolean | Promise<boolean>,
  ): void {
    this.#retentionGuard = guard;
  }

  async prune(maxAgeMs = UPLOAD_RETENTION_MS): Promise<number> {
    const cutoff = Date.now() - maxAgeMs;
    return this.#serial(async () => {
      const state = await this.#repo.read();
      const candidates = state.uploads.filter(
        (upload) => Date.parse(upload.createdAt) < cutoff,
      );
      const expired: UploadRecord[] = [];
      for (const upload of candidates) {
        let retained = false;
        if (this.#retentionGuard) {
          try {
            retained = await this.#retentionGuard(upload);
          } catch {
            retained = true;
          }
        }
        if (!retained) expired.push(upload);
      }
      for (const upload of expired) await this.#removeFile(upload.tempPath);
      const ids = new Set(expired.map((upload) => upload.id));
      if (ids.size) {
        await this.#repo.update((draft) => {
          draft.uploads = draft.uploads.filter((upload) => !ids.has(upload.id));
        });
      }
      return ids.size;
    });
  }

  async accept(
    stream: Readable,
    input: {
      purpose: UploadPurpose;
      batchId: string;
      name: string;
      relativeName?: string;
      declaredLength?: number;
    },
    signal?: AbortSignal,
  ): Promise<UploadRecord & { collectionId?: string }> {
    if (!UPLOAD_PURPOSES.has(input.purpose)) throw new UploadError("上传用途无效。");
    const batchId = validatedBatch(input.batchId);
    const name = safeUploadName(input.name);
    const relativeName = safeRelativeName(input.relativeName ?? name, name);
    const expectedNonAudio = nonAudioUpload(input.purpose, name);
    if (input.purpose === "voice-model" && !expectedNonAudio) {
      throw new UploadError("已有音色模型必须是 .pth 文件。");
    }
    if (input.purpose === "voice-index" && !expectedNonAudio) {
      throw new UploadError("音色索引必须是 .index 文件。");
    }
    const maxUpload = this.#maxUploadBytes();
    if (
      input.declaredLength !== undefined &&
      Number.isFinite(input.declaredLength) &&
      input.declaredLength > maxUpload
    ) {
      throw new UploadError(
        `单个上传文件超过 ${Math.round(maxUpload / 1024 / 1024)} MiB 上限。`,
        413,
      );
    }
    return this.#serial(async () => {
      const state = await this.#repo.read();
      const existing = state.uploads
        .filter((upload) => upload.batchId === batchId && upload.purpose === input.purpose)
        .reduce((sum, upload) => sum + upload.sizeBytes, 0);
      if (existing + (input.declaredLength ?? 0) > this.#maxCollectionBytes()) {
        throw new UploadError("这个训练批次的总文件大小超过上限。", 413);
      }
      const id = randomUUID();
      const tempPath = resolve(this.#root, `${id}.upload`);
      this.#assertInsideRoot(tempPath);
      await this.#writeAndInspect(
        stream,
        tempPath,
        maxUpload,
        existing,
        this.#maxCollectionBytes(),
        input.purpose,
        signal,
      );
      const info = await stat(tempPath);
      const detected = expectedNonAudio ?? detectAudio(await this.#head(tempPath));
      if (!detected) {
        await this.#removeFile(tempPath);
        throw new UploadError("文件不是受支持的音频（WAV、MP3、FLAC、OGG 或 M4A）。");
      }
      const sha256 = await this.#hashFile(tempPath);
      const finalPath = resolve(this.#root, `${id}${detected.extension}`);
      await import("node:fs/promises").then(({ rename }) => rename(tempPath, finalPath));
      const record: UploadRecord = {
        id,
        batchId,
        purpose: input.purpose,
        name,
        relativeName,
        sizeBytes: info.size,
        sha256,
        mimeType: detected.mimeType,
        tempPath: finalPath,
        createdAt: new Date().toISOString(),
      };
      await this.#repo.update((draft) => {
        draft.uploads.unshift(record);
        if (draft.uploads.length > 1000) draft.uploads.length = 1000;
      });
      return {
        ...record,
        ...(input.purpose === "training" ? { collectionId: batchId } : {}),
      };
    });
  }

  async acceptBuffer(
    bytes: Buffer,
    input: {
      purpose: UploadPurpose;
      batchId: string;
      name: string;
      relativeName?: string;
    },
  ): Promise<UploadRecord & { collectionId?: string }> {
    const { Readable } = await import("node:stream");
    return this.accept(
      Readable.from(bytes.length ? [bytes] : []),
      { ...input, declaredLength: bytes.length },
    );
  }

  async remove(id: string): Promise<UploadRecord | undefined> {
    return this.#serial(async () => {
      const state = await this.#repo.read();
      const found = state.uploads.find((upload) => upload.id === id);
      if (!found) return undefined;
      await this.#removeFile(found.tempPath);
      await this.#repo.update((draft) => {
        draft.uploads = draft.uploads.filter((upload) => upload.id !== id);
      });
      return found;
    });
  }

  async #writeAndInspect(
    source: Readable,
    tempPath: string,
    maxUpload: number,
    existing: number,
    maxCollection: number,
    purpose: UploadPurpose,
    signal?: AbortSignal,
  ): Promise<void> {
    let total = 0;
    let collection = existing;
    let magic = Buffer.alloc(0);
    const inspector = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        total += chunk.length;
        if (magic.length < 64) {
          magic = Buffer.concat([magic, chunk.subarray(0, 64 - magic.length)]);
        }
        if (total > maxUpload) {
          callback(new UploadError("单个上传文件超过大小上限。", 413));
          return;
        }
        collection += chunk.length;
        if (purpose === "training" && collection > maxCollection) {
          callback(new UploadError("训练批次大小无效。", 413));
          return;
        }
        callback(null, chunk);
      },
    });
    try {
      await pipeline(source, inspector, createWriteStream(tempPath, { flags: "wx" }), {
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      await this.#removeFile(tempPath);
      if (error instanceof UploadError) throw error;
      if (signal?.aborted) throw new UploadError("上传已取消。", 499);
      throw new UploadError("上传写入失败。", 400);
    }
  }

  async #head(path: string): Promise<Buffer> {
    const handle = await open(path, "r");
    try {
      const buffer = Buffer.alloc(64);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  }

  async #hashFile(path: string): Promise<string> {
    const { createReadStream } = await import("node:fs");
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
    return hash.digest("hex");
  }

  async #removeFile(path: string): Promise<void> {
    const absolute = resolve(path);
    this.#assertInsideRoot(absolute);
    await rm(absolute, { force: true }).catch(() => undefined);
  }

  #assertInsideRoot(path: string): void {
    const absolute = resolve(path);
    if (absolute !== this.#root && !absolute.startsWith(`${this.#root}${sep}`)) {
      throw new UploadError("上传路径越界。");
    }
  }

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#tail.then(work, work);
    this.#tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

export async function listUploadsInDirectory(root: string): Promise<string[]> {
  try {
    return await readdir(root);
  } catch {
    return [];
  }
}

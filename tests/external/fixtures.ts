/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";
import { ExternalEngineError } from "../../src/external/errors.ts";
import type {
  ExternalEngineConfig,
  ExternalEngineHealth,
} from "../../src/external/types.ts";
import type {
  DownloadResponse,
  ExternalEngineTransport,
  JsonResponse,
  MultipartPart,
} from "../../src/external/transport.ts";

export const REMOTE_JOB_ID = "remote-job-1";

export const READY_HEALTH: ExternalEngineHealth = {
  protocol: "whale-song-engine/v1",
  status: "ready",
  version: "1.0.0",
  capabilities: { cover: true, training: false, harmony: true, harmonyRouting: "lead-only-v1" },
  limits: { maxUploadBytes: 16 * 1024 * 1024, maxDurationSec: 600 },
};

export function wavBuffer(durationSec = 1, sampleRate = 44_100): Buffer {
  const frames = Math.round(durationSec * sampleRate);
  const dataBytes = frames * 2;
  const output = Buffer.alloc(44 + dataBytes);
  output.write("RIFF", 0, "ascii");
  output.writeUInt32LE(36 + dataBytes, 4);
  output.write("WAVE", 8, "ascii");
  output.write("fmt ", 12, "ascii");
  output.writeUInt32LE(16, 16);
  output.writeUInt16LE(1, 20);
  output.writeUInt16LE(1, 22);
  output.writeUInt32LE(sampleRate, 24);
  output.writeUInt32LE(sampleRate * 2, 28);
  output.writeUInt16LE(2, 32);
  output.writeUInt16LE(16, 34);
  output.write("data", 36, "ascii");
  output.writeUInt32LE(dataBytes, 40);
  return output;
}

export function artifactDescriptor(bytes: Buffer, durationSec?: number) {
  return {
    sizeBytes: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    ...(durationSec !== undefined ? { durationSec } : {}),
  };
}

export class FakeExternalTransport implements ExternalEngineTransport {
  healthValue: unknown = structuredClone(READY_HEALTH);
  healthError: unknown;
  voicesValue: unknown = { voices: [] };
  voicesError: unknown;
  voicesHook?: () => Promise<void>;
  statusResponses: Array<unknown | Error> = [];
  submitResponse: unknown = { id: REMOTE_JOB_ID };
  submitError: unknown;
  postHook:
    | ((signal: AbortSignal | undefined) => Promise<void>)
    | undefined;
  wavBytes: Buffer = wavBuffer(1);
  mp3Bytes: Buffer | null = Buffer.from("ID3-fake-mp3-result");
  wavDownloadErrors: unknown[] = [];
  mp3DownloadErrors: unknown[] = [];
  wavHeaders: IncomingHttpHeaders = {};
  mp3Headers: IncomingHttpHeaders = {};
  deleteError: unknown;
  getConfigs: ExternalEngineConfig[] = [];
  healthCalls = 0;
  healthHook?: () => Promise<void>;
  postCalls: Array<{
    path: string;
    parts: MultipartPart[];
    headers: Record<string, string> | undefined;
    maxUploadBytes: number;
  }> = [];
  pollCalls: string[] = [];
  deleteCalls: string[] = [];
  downloadCalls: string[] = [];

  async getJson(
    _config: ExternalEngineConfig,
    path: string,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<JsonResponse> {
    if (options.signal?.aborted) {
      throw new ExternalEngineError("request_cancelled");
    }
    this.getConfigs.push({ ..._config });
    if (path === "/v1/health") {
      this.healthCalls += 1;
      await this.healthHook?.();
      if (this.healthError !== undefined) throw this.healthError;
      return {
        statusCode: 200,
        headers: { "content-type": "application/json" },
        value: structuredClone(this.healthValue),
      };
    }
    if (path === "/v1/voices") {
      await this.voicesHook?.();
      if (this.voicesError !== undefined) throw this.voicesError;
      return {
        statusCode: 200,
        headers: { "content-type": "application/json" },
        value: structuredClone(this.voicesValue),
      };
    }
    this.pollCalls.push(path);
    const next = this.statusResponses.shift();
    if (next === undefined) {
      throw new ExternalEngineError("network");
    }
    if (next instanceof Error) throw next;
    return {
      statusCode: 200,
      headers: { "content-type": "application/json" },
      value: structuredClone(next),
    };
  }

  async postMultipartJson(
    _config: ExternalEngineConfig,
    path: string,
    parts: readonly MultipartPart[],
    options: {
      signal?: AbortSignal;
      timeoutMs?: number;
      maxUploadBytes: number;
      headers?: Record<string, string>;
    },
  ): Promise<JsonResponse> {
    if (options.signal?.aborted) {
      throw new ExternalEngineError("request_cancelled");
    }
    this.postCalls.push({
      path,
      parts: [...parts],
      headers: options.headers ? { ...options.headers } : undefined,
      maxUploadBytes: options.maxUploadBytes,
    });
    if (this.postHook) await this.postHook(options.signal);
    if (this.submitError !== undefined) throw this.submitError;
    return {
      statusCode: 202,
      headers: { "content-type": "application/json" },
      value: structuredClone(this.submitResponse),
    };
  }

  async deleteJob(
    _config: ExternalEngineConfig,
    path: string,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<void> {
    if (options?.signal?.aborted) {
      throw new ExternalEngineError("request_cancelled");
    }
    this.deleteCalls.push(path);
    if (this.deleteError !== undefined) throw this.deleteError;
  }

  async download(
    _config: ExternalEngineConfig,
    path: string,
    destination: string,
    options: {
      signal?: AbortSignal;
      timeoutMs?: number;
      maxBytes?: number;
      expectedSize?: number;
      allowNotFound?: boolean;
      submission?: boolean;
    } = {},
  ): Promise<DownloadResponse> {
    if (options.signal?.aborted) {
      throw new ExternalEngineError("request_cancelled");
    }
    this.downloadCalls.push(path);
    const isWav = path.endsWith("/wav");
    const errors = isWav ? this.wavDownloadErrors : this.mp3DownloadErrors;
    const nextError = errors.shift();
    if (nextError !== undefined) throw nextError;
    const bytes = isWav ? this.wavBytes : this.mp3Bytes;
    if (bytes === null) {
      if (options.allowNotFound) {
        return {
          statusCode: 404,
          headers: {},
          sizeBytes: 0,
          notFound: true,
        };
      }
      throw new ExternalEngineError("not_found");
    }
    if (options.maxBytes !== undefined && bytes.byteLength > options.maxBytes) {
      throw new ExternalEngineError("artifact_too_large");
    }
    await writeFile(destination, bytes);
    return {
      statusCode: 200,
      headers: { ...(isWav ? this.wavHeaders : this.mp3Headers) },
      sizeBytes: bytes.byteLength,
    };
  }
}

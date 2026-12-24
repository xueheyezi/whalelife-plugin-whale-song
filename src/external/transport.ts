/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { networkAgent, resolveNetworkProxy } from "../sources/network-policy.ts";
import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, rm, stat } from "node:fs/promises";
import http, {
  type IncomingHttpHeaders,
  type IncomingMessage,
  type RequestOptions,
} from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import { ExternalEngineError } from "./errors.ts";
import type { ExternalEngineConfig } from "./types.ts";
import {
  resolveExternalEngineAddress,
  validateExternalEngineUrl,
  type AddressLookup,
  type ResolvedAddress,
} from "./url.ts";
import type { ValidatedExternalEngineUrl } from "./types.ts";

export interface MultipartBufferPart {
  kind: "field";
  name: string;
  contentType: string;
  bytes: Buffer;
  filename?: string;
}

export interface MultipartFilePart {
  kind: "file";
  name: string;
  contentType: string;
  filename: string;
  path: string;
}

export type MultipartPart = MultipartBufferPart | MultipartFilePart;

export interface JsonResponse {
  statusCode: number;
  headers: IncomingHttpHeaders;
  value: unknown;
}

export interface DownloadResponse {
  statusCode: number;
  headers: IncomingHttpHeaders;
  sizeBytes: number;
  notFound?: boolean;
}

type NetworkProxyResolver = (
  url: URL,
  signal?: AbortSignal,
) => Promise<URL | undefined>;

export interface ExternalEngineTransport {
  getJson(
    config: ExternalEngineConfig,
    path: string,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<JsonResponse>;
  postMultipartJson(
    config: ExternalEngineConfig,
    path: string,
    parts: readonly MultipartPart[],
    options: {
      signal?: AbortSignal;
      timeoutMs?: number;
      maxUploadBytes: number;
      headers?: Record<string, string>;
    },
  ): Promise<JsonResponse>;
  deleteJob(
    config: ExternalEngineConfig,
    path: string,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<void>;
  deleteJobDetailed?(
    config: ExternalEngineConfig,
    path: string,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<{ statusCode: number }>;
  download(
    config: ExternalEngineConfig,
    path: string,
    destination: string,
    options?: {
      signal?: AbortSignal;
      timeoutMs?: number;
      maxBytes?: number;
      expectedSize?: number;
      allowNotFound?: boolean;
      submission?: boolean;
    },
  ): Promise<DownloadResponse>;
}

interface RequestOptionsBase {
  config: ExternalEngineConfig;
  method: "GET" | "POST" | "DELETE";
  path: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs: number;
  submission?: boolean;
}

interface OpenedRequest {
  request: http.ClientRequest;
  response: Promise<IncomingMessage>;
  finish: () => void;
  cancellation: () => ExternalEngineError;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_JSON_LIMIT = 1024 * 1024;
const DEFAULT_ERROR_BODY_LIMIT = 64 * 1024;
const DEFAULT_DOWNLOAD_LIMIT = 1024 * 1024 * 1024;

function validPath(path: string): string {
  if (
    !path.startsWith("/") ||
    path.includes("?") ||
    path.includes("#") ||
    /[\u0000-\u001f\u007f]/.test(path) ||
    path.length > 1024
  ) {
    throw new ExternalEngineError("protocol_invalid");
  }
  return path;
}

function cleanFilename(value: string): string {
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f"\\]/g, "_")
    .trim()
    .slice(0, 120);
  return cleaned || "upload.bin";
}

function multipartBoundary(): string {
  return `whale-song-${randomBytes(18).toString("hex")}`;
}

function partHeader(part: MultipartPart, boundary: string): Buffer {
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(part.name)) {
    throw new ExternalEngineError("protocol_invalid");
  }
  if (
    /[\u0000-\u001f\u007f]/.test(part.contentType) ||
    !part.contentType
  ) {
    throw new ExternalEngineError("protocol_invalid");
  }
  const filename =
    part.kind === "file"
      ? `; filename="${cleanFilename(part.filename)}"`
      : part.filename
        ? `; filename="${cleanFilename(part.filename)}"`
        : "";
  return Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${part.name}"${filename}\r\n` +
      `Content-Type: ${part.contentType}\r\n\r\n`,
    "utf8",
  );
}

function contentLength(headers: IncomingHttpHeaders): number | undefined {
  const raw = headers["content-length"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value || !/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function errorForStatus(status: number, submission: boolean): ExternalEngineError {
  if (status === 408 && submission) {
    return new ExternalEngineError("submission_uncertain", {
      retryable: true,
      submissionUncertain: true,
    });
  }
  if (status === 413) {
    return new ExternalEngineError("upload_too_large", {
      submissionUncertain: false,
    });
  }
  if (status === 401) return new ExternalEngineError("unauthorized");
  if (status === 403) return new ExternalEngineError("forbidden");
  if (status === 404) return new ExternalEngineError("not_found");
  if (status >= 400 && status < 500) {
    return new ExternalEngineError("request_rejected", {
      submissionUncertain: false,
    });
  }
  if (status >= 500) {
    return new ExternalEngineError(
      submission ? "submission_uncertain" : "network",
      {
        retryable: true,
        submissionUncertain: submission,
      },
    );
  }
  return new ExternalEngineError("protocol_invalid", {
    submissionUncertain: submission,
  });
}

function assertNotRedirect(response: IncomingMessage, submission: boolean): void {
  const status = response.statusCode ?? 0;
  if (status >= 300 && status < 400) {
    response.resume();
    throw new ExternalEngineError("redirect_blocked", {
      submissionUncertain: submission,
    });
  }
}

export class ExternalHttpTransport implements ExternalEngineTransport {
  readonly #resolver: AddressLookup | undefined;
  readonly #proxyResolver: NetworkProxyResolver;

  constructor(options: {
    addressResolver?: AddressLookup;
    proxyResolver?: NetworkProxyResolver;
  } = {}) {
    this.#resolver = options.addressResolver;
    this.#proxyResolver = options.proxyResolver ?? resolveNetworkProxy;
  }

  async getJson(
    config: ExternalEngineConfig,
    path: string,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<JsonResponse> {
    return this.#json(config, "GET", path, {
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    });
  }

  async postMultipartJson(
    config: ExternalEngineConfig,
    path: string,
    parts: readonly MultipartPart[],
    options: {
      signal?: AbortSignal;
      timeoutMs?: number;
      maxUploadBytes: number;
      headers?: Record<string, string>;
    },
  ): Promise<JsonResponse> {
    const boundary = multipartBoundary();
    const encoded = await Promise.all(
      parts.map(async (part) => {
        const header = partHeader(part, boundary);
        if (part.kind === "field") {
          return {
            header,
            bytes: part.bytes,
            size: part.bytes.byteLength,
            path: undefined as string | undefined,
          };
        }
        let info;
        try {
          info = await stat(part.path);
        } catch {
          throw new ExternalEngineError("upload_changed");
        }
        if (!info.isFile() || info.size <= 0) {
          throw new ExternalEngineError("upload_changed");
        }
        return { header, bytes: undefined, size: info.size, path: part.path };
      }),
    );
    const closing = Buffer.from(`--${boundary}--\r\n`, "utf8");
    let total = closing.byteLength;
    for (const entry of encoded) {
      if (!Number.isSafeInteger(entry.size) || entry.size < 0) {
        throw new ExternalEngineError("upload_changed");
      }
      total += entry.header.byteLength + entry.size + 2;
      if (!Number.isSafeInteger(total)) {
        throw new ExternalEngineError("upload_too_large");
      }
    }
    if (
      !Number.isSafeInteger(options.maxUploadBytes) ||
      options.maxUploadBytes <= 0 ||
      total > options.maxUploadBytes
    ) {
      throw new ExternalEngineError("upload_too_large");
    }

    const opened = await this.#open({
      config,
      method: "POST",
      path,
      headers: {
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
        "Content-Length": String(total),
        Accept: "application/json",
        ...(options.headers ?? {}),
      },
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? 10 * 60_000,
      submission: true,
    });
    const body = Readable.from(
      (async function* () {
        for (const entry of encoded) {
          yield entry.header;
          if (entry.path) {
            let actual = 0;
            for await (const chunk of createReadStream(entry.path)) {
              const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              actual += bytes.byteLength;
              if (actual > entry.size) {
                throw new ExternalEngineError("upload_changed", {
                  submissionUncertain: true,
                });
              }
              yield bytes;
            }
            if (actual !== entry.size) {
              throw new ExternalEngineError("upload_changed", {
                submissionUncertain: true,
              });
            }
          } else if (entry.bytes) {
            yield entry.bytes;
          }
          yield Buffer.from("\r\n", "ascii");
        }
        yield closing;
      })(),
      { objectMode: false },
    );
    body.once("error", (error) => {
      opened.request.destroy(error);
    });
    opened.request.once("error", () => {
      body.destroy();
    });
    body.pipe(opened.request);
    try {
      return await this.#readJsonResponse(opened, 200, 202, true);
    } catch (error) {
      if (error instanceof ExternalEngineError) throw error;
      const mapped = this.#mapRequestError(error, opened, options.signal);
      throw new ExternalEngineError(mapped.code, {
        retryable: mapped.retryable,
        submissionUncertain: true,
      });
    } finally {
      body.destroy();
      opened.finish();
    }
  }

  async deleteJob(
    config: ExternalEngineConfig,
    path: string,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<void> {
    const result = await this.deleteJobDetailed(config, path, options);
    if (![200, 202, 204, 404, 409].includes(result.statusCode)) {
      throw errorForStatus(result.statusCode, false);
    }
  }

  async deleteJobDetailed(
    config: ExternalEngineConfig,
    path: string,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<{ statusCode: number }> {
    const opened = await this.#open({
      config,
      method: "DELETE",
      path,
      headers: { Accept: "application/json" },
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    });
    opened.request.end();
    try {
      const response = await opened.response;
      assertNotRedirect(response, false);
      const status = response.statusCode ?? 0;
      await this.#discard(response, DEFAULT_ERROR_BODY_LIMIT);
      return { statusCode: status };
    } catch (error) {
      throw this.#mapRequestError(error, opened, options.signal);
    } finally {
      opened.finish();
    }
  }

  async download(
    config: ExternalEngineConfig,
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
    const opened = await this.#open({
      config,
      method: "GET",
      path,
      headers: { Accept: "audio/*, application/octet-stream" },
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? 10 * 60_000,
      submission: options.submission,
    });
    opened.request.end();
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      const response = await opened.response;
      assertNotRedirect(response, false);
      const status = response.statusCode ?? 0;
      if (status === 404 && options.allowNotFound) {
        await this.#discard(response, DEFAULT_ERROR_BODY_LIMIT);
        return {
          statusCode: status,
          headers: response.headers,
          sizeBytes: 0,
          notFound: true,
        };
      }
      if (status !== 200) {
        await this.#discard(response, DEFAULT_ERROR_BODY_LIMIT);
        throw errorForStatus(status, false);
      }
      const maxBytes = options.maxBytes ?? DEFAULT_DOWNLOAD_LIMIT;
      if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
        throw new ExternalEngineError("artifact_too_large");
      }
      const declared = contentLength(response.headers);
      if (declared !== undefined && declared > maxBytes) {
        throw new ExternalEngineError("artifact_too_large");
      }
      if (
        options.expectedSize !== undefined &&
        declared !== undefined &&
        declared !== options.expectedSize
      ) {
        throw new ExternalEngineError("artifact_size_mismatch");
      }
      await rm(destination, { force: true }).catch(() => undefined);
      handle = await open(destination, "wx");
      let sizeBytes = 0;
      for await (const chunk of response) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        sizeBytes += bytes.byteLength;
        if (sizeBytes > maxBytes) {
          throw new ExternalEngineError("artifact_too_large");
        }
        let offset = 0;
        while (offset < bytes.byteLength) {
          const written = await handle.write(
            bytes,
            offset,
            bytes.byteLength - offset,
          );
          if (written.bytesWritten <= 0) {
            throw new ExternalEngineError("export_failed");
          }
          offset += written.bytesWritten;
        }
      }
      return {
        statusCode: status,
        headers: response.headers,
        sizeBytes,
      };
    } catch (error) {
      await handle?.close().catch(() => undefined);
      handle = undefined;
      await rm(destination, { force: true }).catch(() => undefined);
      throw this.#mapRequestError(error, opened, options.signal);
    } finally {
      await handle?.close().catch(() => undefined);
      opened.finish();
    }
  }

  async #json(
    config: ExternalEngineConfig,
    method: "GET" | "POST" | "DELETE",
    path: string,
    options: Pick<RequestOptionsBase, "signal" | "timeoutMs" | "submission">,
  ): Promise<JsonResponse> {
    const opened = await this.#open({ ...options, config, method, path });
    opened.request.end();
    try {
      return await this.#readJsonResponse(
        opened,
        method === "GET" ? 200 : 200,
        method === "GET" ? 200 : 204,
        Boolean(options.submission),
      );
    } catch (error) {
      throw this.#mapRequestError(error, opened, options.signal);
    } finally {
      opened.finish();
    }
  }

  async #readJsonResponse(
    opened: OpenedRequest,
    minimumStatus: number,
    maximumStatus: number,
    submission: boolean,
  ): Promise<JsonResponse> {
    const response = await opened.response;
    assertNotRedirect(response, submission);
    const status = response.statusCode ?? 0;
    if (status < minimumStatus || status > maximumStatus) {
      await this.#discard(response, DEFAULT_ERROR_BODY_LIMIT);
      throw errorForStatus(status, submission);
    }
    const encoding = response.headers["content-encoding"];
    if (encoding && !/^(?:identity)?$/i.test(String(encoding).trim())) {
      response.destroy();
      throw new ExternalEngineError("protocol_invalid", {
        submissionUncertain: submission,
      });
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of response) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += bytes.byteLength;
      if (total > DEFAULT_JSON_LIMIT) {
        response.destroy();
        throw new ExternalEngineError("protocol_invalid", {
          submissionUncertain: submission,
        });
      }
      chunks.push(bytes);
    }
    if (!total) {
      throw new ExternalEngineError("protocol_invalid", {
        submissionUncertain: submission,
      });
    }
    const type = String(response.headers["content-type"] ?? "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    if (type && type !== "application/json" && !type.endsWith("+json")) {
      throw new ExternalEngineError("protocol_invalid", {
        submissionUncertain: submission,
      });
    }
    try {
      return {
        statusCode: status,
        headers: response.headers,
        value: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown,
      };
    } catch {
      throw new ExternalEngineError("protocol_invalid", {
        submissionUncertain: submission,
      });
    }
  }

  async #discard(response: IncomingMessage, maximum: number): Promise<void> {
    let total = 0;
    try {
      for await (const chunk of response) {
        total += Buffer.isBuffer(chunk) ? chunk.byteLength : Buffer.byteLength(chunk);
        if (total > maximum) {
          response.destroy();
          return;
        }
      }
    } catch {
      // Discarding an error response must not replace the safe status error.
    }
  }

  async #open(input: RequestOptionsBase): Promise<OpenedRequest> {
    const endpoint = validateExternalEngineUrl(input.config.url);
    if (endpoint.url !== input.config.url) {
      throw new ExternalEngineError("config_invalid");
    }
    const path = validPath(input.path);
    if (input.signal?.aborted) {
      throw new ExternalEngineError("request_cancelled");
    }
    if (
      !Number.isFinite(input.timeoutMs) ||
      input.timeoutMs < 1 ||
      input.timeoutMs > 2 * 60 * 60_000
    ) {
      throw new ExternalEngineError("request_timeout");
    }
    const startedAt = Date.now();
    const address = await this.#resolveAddress(
      endpoint,
      input.timeoutMs,
      input.signal,
    );
    const policyTimeoutMs = input.timeoutMs - Math.max(0, Date.now() - startedAt);
    if (policyTimeoutMs < 1) throw new ExternalEngineError("request_timeout");
    if (input.signal?.aborted) throw new ExternalEngineError("request_cancelled");
    const policyDeadline = AbortSignal.timeout(Math.ceil(policyTimeoutMs));
    const policySignal = input.signal ? AbortSignal.any([input.signal, policyDeadline]) : policyDeadline;
    let agent: http.Agent;
    try {
      const target = new URL(path, endpoint.url);
      if (endpoint.protocol === "http:") {
        // A local HTTP engine can use a direct route only if that route is
        // selected by the host's actual proxy policy. Refusing a proxy here
        // protects audio and Bearer tokens from leaving the local link in cleartext.
        if (await this.#proxyResolver(target, policySignal)) throw new ExternalEngineError("proxy_incompatible");
        agent = new http.Agent({ keepAlive: false });
      } else {
        agent = await networkAgent(target, policySignal);
      }
    } catch (error) {
      if (input.signal?.aborted) throw new ExternalEngineError("request_cancelled");
      if (policyDeadline.aborted) throw new ExternalEngineError("request_timeout");
      if (error instanceof ExternalEngineError) throw error;
      throw new ExternalEngineError("proxy_incompatible");
    }
    const remainingTimeoutMs = input.timeoutMs - Math.max(0, Date.now() - startedAt);
    if (remainingTimeoutMs < 1) { agent.destroy(); throw new ExternalEngineError("request_timeout"); }
    if (input.signal?.aborted) { agent.destroy(); throw new ExternalEngineError("request_cancelled"); }

    const controller = new AbortController();
    let timedOut = false;
    let started = false;
    const callerAborted = () => controller.abort();
    input.signal?.addEventListener("abort", callerAborted, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, remainingTimeoutMs);
    timer.unref?.();

    const headers: Record<string, string> = {
      Host: endpoint.authority,
      "User-Agent": "whale-song-external/1",
      ...(input.headers ?? {}),
    };
    if (input.config.token) {
      headers.Authorization = `Bearer ${input.config.token}`;
    }
    const options: RequestOptions = {
      protocol: endpoint.protocol,
      hostname: address.address,
      family: address.family,
      port: endpoint.port,
      method: input.method,
      path,
      headers,
      agent,
      ...(endpoint.protocol === "https:" && !endpoint.isIpLiteral
        ? { servername: endpoint.hostname }
        : {}),
    };
    let request: http.ClientRequest;
    try {
      request =
        endpoint.protocol === "https:"
          ? https.request(options)
          : http.request(options);
    } catch {
      agent.destroy();
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", callerAborted);
      throw new ExternalEngineError("network");
    }
    request.once("socket", () => {
      started = true;
    });

    const cancellation = (): ExternalEngineError => {
      if (input.signal?.aborted) {
        return new ExternalEngineError("request_cancelled");
      }
      if (timedOut) return new ExternalEngineError("request_timeout");
      return new ExternalEngineError("network");
    };
    let response: IncomingMessage | undefined;
    const responsePromise = new Promise<IncomingMessage>((resolve, reject) => {
      request.once("response", (incoming) => {
        response = incoming;
        resolve(incoming);
      });
      request.once("error", (error) => {
        if (error instanceof ExternalEngineError) {
          reject(error);
          return;
        }
        const safe = cancellation();
        reject(
          new ExternalEngineError(safe.code, {
            submissionUncertain: Boolean(input.submission && (started || request.writableEnded)),
          }),
        );
      });
      request.once("close", () => {
        if (!response) {
          const safe = controller.signal.aborted
            ? cancellation()
            : new ExternalEngineError("network");
          reject(
            new ExternalEngineError(safe.code, {
              submissionUncertain: Boolean(input.submission && started),
            }),
          );
        }
      });
    });
    const abort = () => {
      const error = cancellation();
      const uncertain =
        Boolean(input.submission && (started || request.writableLength > 0));
      if (response) {
        response.destroy(
          new ExternalEngineError(error.code, {
            submissionUncertain: uncertain,
          }),
        );
      }
      request.destroy(
        new ExternalEngineError(error.code, {
          submissionUncertain: uncertain,
        }),
      );
    };
    controller.signal.addEventListener("abort", abort, { once: true });
    if (controller.signal.aborted) abort();

    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      agent.destroy();
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", callerAborted);
      controller.signal.removeEventListener("abort", abort);
    };
    return { request, response: responsePromise, finish, cancellation };
  }

  async #resolveAddress(
    endpoint: ValidatedExternalEngineUrl,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<ResolvedAddress> {
    if (signal?.aborted) {
      throw new ExternalEngineError("request_cancelled");
    }
    return new Promise<ResolvedAddress>((resolve, reject) => {
      let settled = false;
      const finish = (
        outcome:
          | { value: ResolvedAddress }
          | { error: ExternalEngineError },
      ) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if ("error" in outcome) reject(outcome.error);
        else resolve(outcome.value);
      };
      const onAbort = () =>
        finish({ error: new ExternalEngineError("request_cancelled") });
      const timer = setTimeout(
        () => finish({ error: new ExternalEngineError("request_timeout") }),
        timeoutMs,
      );
      timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
      resolveExternalEngineAddress(endpoint, this.#resolver).then(
        (value) => finish({ value }),
        (error: unknown) =>
          finish({
            error:
              error instanceof ExternalEngineError
                ? error
                : new ExternalEngineError("network"),
          }),
      );
    });
  }

  #mapRequestError(
    error: unknown,
    opened: OpenedRequest,
    signal?: AbortSignal,
  ): ExternalEngineError {
    if (error instanceof ExternalEngineError) return error;
    if (signal?.aborted) return new ExternalEngineError("request_cancelled");
    return opened.cancellation();
  }
}

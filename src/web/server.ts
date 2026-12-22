/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { RedactedState, StateRoot } from "../core/model.ts";
import type { StateRepository } from "../core/store.ts";
import type { UploadPurpose } from "../core/model.ts";
import { attachedLyricsForTrack } from "../sources/attached-lyrics.ts";
import { onlineLyricsSignature, OnlineLyricsClient } from "../sources/online-lyrics.ts";
import { UploadError, UploadStore } from "./uploads.ts";

const BASE = "/plugins/whale-song";
const STATIC = new Map([
  [`${BASE}/styles.css`, "styles.css"],
  [`${BASE}/app.js`, "app.js"],
  [`${BASE}/player-lyrics.js`, "player-lyrics.js"],
  [`${BASE}/assets/dafeiyu-chibi-avatar.png`, "assets/dafeiyu-chibi-avatar.png"],
  [`${BASE}/assets/dafeiyu-chibi-transparent.png`, "assets/dafeiyu-chibi-transparent.png"],
  [`${BASE}/assets/UPSTREAM-LICENSE.txt`, "assets/UPSTREAM-LICENSE.txt"],
]);

export interface WebRequestContext {
  remote: boolean;
  address?: string;
  signal?: AbortSignal;
}

export interface WebActions {
  state(context: WebRequestContext): Promise<RedactedState>;
  action(
    action: string,
    payload: Record<string, unknown>,
    context: WebRequestContext,
  ): Promise<unknown>;
}

export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = "HttpError";
  }
}

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function tokenEqual(left: string, right: string): boolean {
  const a = createHash("sha256").update(left).digest();
  const b = createHash("sha256").update(right).digest();
  return timingSafeEqual(a, b);
}

function requestContext(req: IncomingMessage): WebRequestContext {
  const host = header(req, "host") ?? "";
  let hostname = host;
  try {
    hostname = new URL(`http://${host}`).hostname;
  } catch {
    // A malformed Host fails closed as a remote request.
    return { remote: true };
  }
  const local =
    hostname === "127.0.0.1" ||
    hostname === "localhost" ||
    hostname === "::1" ||
    hostname === "[::1]";
  return {
    remote: !local,
    ...(!local && host ? { address: `http://${host}${BASE}/` } : {}),
  };
}

function applySecurityHeaders(res: ServerResponse): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
}

export function json(
  res: ServerResponse,
  status: number,
  body: unknown,
  cache = false,
): void {
  if (res.headersSent) return;
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", cache ? "private, max-age=30" : "no-store");
  res.end(JSON.stringify(body));
}

export async function readJson(
  req: IncomingMessage,
  maximum = 1024 * 1024,
): Promise<Record<string, unknown>> {
  const type = header(req, "content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") throw new HttpError(415, "请求必须使用 application/json。");
  const length = Number(header(req, "content-length") ?? "0");
  if (Number.isFinite(length) && length > maximum) throw new HttpError(413, "请求体过大。");
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += bytes.length;
    if (total > maximum) throw new HttpError(413, "请求体过大。");
    chunks.push(bytes);
  }
  if (!total) throw new HttpError(400, "请求体为空。");
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not object");
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "请求体不是有效 JSON 对象。");
  }
}

function assertSameOrigin(req: IncomingMessage): void {
  const origin = header(req, "origin");
  if (!origin) return;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw new HttpError(403, "请求来源无效。");
  }
  const host = header(req, "host");
  if (!host || parsed.host !== host || !["http:", "https:"].includes(parsed.protocol)) {
    throw new HttpError(403, "拒绝跨站写入请求。");
  }
}

function parseRange(
  value: string | undefined,
  size: number,
): { start: number; end: number } | undefined {
  if (!value) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!match) throw new HttpError(416, "只支持单个字节范围请求。");
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) throw new HttpError(416, "字节范围无效。");
  let start: number;
  let end: number;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) throw new HttpError(416, "字节范围无效。");
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : size - 1;
  }
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start ||
    start >= size
  ) {
    throw new HttpError(416, "字节范围超出文件大小。");
  }
  return { start, end: Math.min(end, size - 1) };
}

function contentType(filename: string): string {
  switch (extname(filename).toLowerCase()) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".js":
      return "text/javascript; charset=utf-8";
    case ".png":
      return "image/png";
    case ".txt":
      return "text/plain; charset=utf-8";
    default:
      return "application/octet-stream";
  }
}

export class WhaleSongWeb {
  readonly #repo: StateRepository;
  readonly #uploads: UploadStore;
  readonly #actions: WebActions;
  readonly #webRoot: string;
  readonly #signal: AbortSignal;
  readonly #onlineLyrics: OnlineLyricsClient;
  readonly #maxUploadBytes: () => number;
  readonly #maxTrainingCollectionBytes: () => number;

  constructor(options: {
    repo: StateRepository;
    uploads: UploadStore;
    actions: WebActions;
    webRoot?: string;
    onlineLyrics?: OnlineLyricsClient;
    signal: AbortSignal;
    maxUploadBytes: () => number;
    maxTrainingCollectionBytes: () => number;
  }) {
    this.#repo = options.repo;
    this.#uploads = options.uploads;
    this.#actions = options.actions;
    this.#onlineLyrics = options.onlineLyrics ?? new OnlineLyricsClient();
    this.#webRoot = resolve(
      options.webRoot ?? fileURLToPath(new URL("../../web", import.meta.url)),
    );
    this.#signal = options.signal;
    this.#maxUploadBytes = options.maxUploadBytes;
    this.#maxTrainingCollectionBytes = options.maxTrainingCollectionBytes;
  }

  register(ctx: { web: {
    page: (path: string, handler: (req: IncomingMessage, res: ServerResponse, context: { signal: AbortSignal }) => unknown, entry?: { title: string; settings?: boolean; navigation?: boolean }) => () => void;
    api: (path: string, handler: (req: IncomingMessage, res: ServerResponse, context: { signal: AbortSignal }) => unknown) => () => void;
  } }): void {
    const page = (
      handler: (req: IncomingMessage, res: ServerResponse, context: { signal: AbortSignal }) => unknown,
    ) => (req: IncomingMessage, res: ServerResponse, context: { signal: AbortSignal }) =>
      Promise.resolve(handler(req, res, context)).catch((error: unknown) => {
        if (!res.headersSent) {
          json(res, error instanceof HttpError ? error.status : 500, {
            ok: false,
            error: safeErrorMessage(error instanceof Error ? error : new Error("请求失败。")),
          });
        } else {
          res.destroy();
        }
      });
    ctx.web.page(
      `${BASE}/settings`,
      page((req, res) => this.#page(req, res, "index.html")),
      { title: "鲸鱼歌声", settings: true, navigation: true },
    );
    ctx.web.page(`${BASE}/`, page((req, res) => this.#page(req, res, "index.html")));
    for (const [path] of STATIC) {
      ctx.web.page(path, page((req, res) => this.#static(req, res, path)));
    }
    ctx.web.page(`${BASE}/api/state`, page((req, res) => this.#state(req, res)));
    ctx.web.api(`${BASE}/api/action`, page((req, res, { signal }) => this.#action(req, res, signal)));
    ctx.web.api(`${BASE}/api/upload`, page((req, res, { signal }) => this.#upload(req, res, signal)));
    ctx.web.api(`${BASE}/api/online-lyrics`, page((req,res,{signal}) => this.#lookupLyrics(req,res,signal)));
    ctx.web.page(`${BASE}/api/lyrics`, page((req, res) => this.#lyrics(req, res)));
    ctx.web.page(`${BASE}/api/audio`, page((req, res, { signal }) => this.#audio(req, res, signal)));
  }

  async #authorised(req: IncomingMessage, write: boolean): Promise<void> {
    if (write) {
      const csrf = header(req, "x-whale-song-csrf");
      if (!csrf) throw new HttpError(403, "缺少写入令牌，请刷新页面后重试。");
      const state = await this.#repo.read();
      if (!tokenEqual(csrf, state.csrfToken)) throw new HttpError(403, "写入令牌无效。");
      assertSameOrigin(req);
    }
    // WhaleLife authenticates every public route before forwarding it to this
    // plugin. The host owns LAN exposure and its password; no second listener
    // or effectively unenforceable plugin-side loopback check is added here.
  }

  async #page(req: IncomingMessage, res: ServerResponse, name: string): Promise<void> {
    if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "只允许 GET。");
    applySecurityHeaders(res);
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'",
    );
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    const bytes = await readFile(join(this.#webRoot, name));
    res.statusCode = 200;
    res.end(req.method === "HEAD" ? undefined : bytes);
  }

  async #static(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "只允许 GET。");
    const name = STATIC.get(path);
    if (!name) throw new HttpError(404, "找不到资源。");
    applySecurityHeaders(res);
    res.setHeader("Content-Type", contentType(name));
    res.setHeader("Cache-Control", "no-cache");
    const bytes = await readFile(join(this.#webRoot, name));
    res.statusCode = 200;
    res.end(req.method === "HEAD" ? undefined : bytes);
  }

  async #state(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "只允许 GET。");
    await this.#authorised(req, false);
    applySecurityHeaders(res);
    json(res, 200, { ok: true, state: await this.#actions.state(requestContext(req)) });
  }

  async #action(
    req: IncomingMessage,
    res: ServerResponse,
    signal: AbortSignal,
  ): Promise<void> {
    if (req.method !== "POST") throw new HttpError(405, "只允许 POST。");
    await this.#authorised(req, true);
    if (signal.aborted || this.#signal.aborted) throw new HttpError(499, "请求已取消。");
    const body = await readJson(req);
    const action = body.action;
    if (typeof action !== "string" || !/^[a-z][a-z0-9-]{1,60}$/.test(action)) {
      throw new HttpError(400, "操作名称无效。");
    }
    const { action: _action, ...payload } = body;
    applySecurityHeaders(res);
    try {
      const result = await this.#actions.action(action, payload, {
        ...requestContext(req),
        signal: AbortSignal.any([signal, this.#signal]),
      });
      json(res, 200, { ok: true, result });
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 400;
      json(res, status, {
        ok: false,
        error: error instanceof Error ? safeErrorMessage(error) : "操作失败。",
      });
    }
  }

  async #upload(
    req: IncomingMessage,
    res: ServerResponse,
    signal: AbortSignal,
  ): Promise<void> {
    if (req.method !== "POST") throw new HttpError(405, "只允许 POST。");
    await this.#authorised(req, true);
    const url = new URL(req.url ?? "", "http://127.0.0.1");
    const purpose = url.searchParams.get("purpose");
    if (
      purpose !== "song" &&
      purpose !== "training" &&
      purpose !== "voice-model" &&
      purpose !== "voice-index"
    ) {
      throw new HttpError(400, "上传用途无效。");
    }
    const batch = url.searchParams.get("batch") ?? "";
    const name = url.searchParams.get("name") ?? "";
    const relativeName = url.searchParams.get("relative") ?? name;
    const declaredLength = Number(header(req, "content-length") ?? "");
    if (!Number.isFinite(declaredLength) || declaredLength <= 0) {
      throw new HttpError(411, "上传需要有效的 Content-Length。");
    }
    if (declaredLength > this.#maxUploadBytes()) {
      throw new HttpError(413, "单个上传超过大小上限。");
    }
    if (url.searchParams.has("collection")) {
      // Reserved for future resumable uploads; request shape is currently fixed.
      throw new HttpError(400, "不支持的上传参数。");
    }
    const stored = await this.#uploads.accept(
      req,
      {
        purpose: purpose as UploadPurpose,
        batchId: batch,
        name,
        relativeName,
        declaredLength,
      },
      AbortSignal.any([signal, this.#signal]),
    );
    applySecurityHeaders(res);
    json(res, 201, {
      ok: true,
      result: {
        uploadId: stored.id,
        ...(purpose === "training" ? { collectionId: stored.batchId } : {}),
        name: stored.name,
        size: stored.sizeBytes,
        mimeType: stored.mimeType,
        sha256: stored.sha256,
      },
    });
  }

  async #lookupLyrics(req: IncomingMessage, res: ServerResponse, signal: AbortSignal): Promise<void> {
    if (req.method !== "POST") throw new HttpError(405, "只允许 POST。");
    await this.#authorised(req,true);
    // This elective third-party connection is only enabled for the owner using a loopback browser.
    if (requestContext(req).remote || !["127.0.0.1","::1","::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "") ||
      !header(req,"origin") || header(req,"forwarded") || header(req,"x-forwarded-for")) {
      throw new HttpError(403,"仅限在 WhaleLife 主机的本机浏览器使用。");
    }
    const input = await readJson(req,4096);
    if (input.consent !== true) throw new HttpError(403,"请先在本机浏览器确认开启联网歌词。");
    if (typeof input.trackId !== "string" || !/^[a-f0-9-]{16,64}$/i.test(input.trackId)) {
      throw new HttpError(400,"成品标识无效。");
    }
    const state = await this.#repo.read();
    const track = state.tracks.find(entry=>entry.id===input.trackId);
    const song = track && state.songs.find(song=>song.id===track.songId);
    const key = track && !attachedLyricsForTrack(track,song) && onlineLyricsSignature(track,song);
    applySecurityHeaders(res);
    if (!track || !key) return json(res,200,{ok:true,result:{state:"not-eligible"}});
    const disconnected = new AbortController();
    const cancel = () => disconnected.abort();
    res.once("close",cancel);
    try {
      const result = await this.#onlineLyrics.find(key,track,AbortSignal.any([this.#signal,signal,disconnected.signal]));
      if (!res.destroyed) json(res,200,{ok:true,result});
    } finally { res.removeListener("close",cancel); }
  }

  async #lyrics(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "GET") throw new HttpError(405, "只允许 GET。");
    await this.#authorised(req, false);
    const id = new URL(req.url ?? "", "http://127.0.0.1").searchParams.get("id") ?? "";
    if (!/^[a-f0-9-]{16,64}$/i.test(id)) throw new HttpError(400, "成品标识无效。");
    const state = await this.#repo.read();
    const track = state.tracks.find((entry) => entry.id === id);
    if (!track) throw new HttpError(404, "找不到这个成品。");
    applySecurityHeaders(res);
    const linked = track.embeddedLyrics ? undefined : attachedLyricsForTrack(track,state.songs.find(song=>song.id===track.songId));
    json(res, 200, { ok: true, lyrics: track.embeddedLyrics ?? linked ?? null });
  }

  async #audio(
    req: IncomingMessage,
    res: ServerResponse,
    signal: AbortSignal,
  ): Promise<void> {
    if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "只允许 GET。");
    await this.#authorised(req, false);
    const url = new URL(req.url ?? "", "http://127.0.0.1");
    const id = url.searchParams.get("id") ?? "";
    if (!/^[a-f0-9-]{16,64}$/i.test(id)) throw new HttpError(400, "音频标识无效。");
    const state = await this.#repo.read();
    const track = state.tracks.find((entry) => entry.id === id);
    if (!track) throw new HttpError(404, "找不到这个成品。");
    let info;
    try {
      info = await stat(track.filePath);
    } catch {
      throw new HttpError(404, "成品文件已经从本机移除。");
    }
    if (!info.isFile() || info.size <= 0) throw new HttpError(404, "成品文件不可读取。");
    const range = parseRange(header(req, "range"), info.size);
    applySecurityHeaders(res);
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Content-Type", track.mimeType);
    res.setHeader("Content-Disposition", "inline");
    res.setHeader("Cache-Control", "private, max-age=0, must-revalidate");
    res.setHeader("ETag", `"${track.sha256}"`);
    if (range) {
      res.statusCode = 206;
      res.setHeader("Content-Range", `bytes ${range.start}-${range.end}/${info.size}`);
      res.setHeader("Content-Length", String(range.end - range.start + 1));
    } else {
      res.statusCode = 200;
      res.setHeader("Content-Length", String(info.size));
    }
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    const stream = createReadStream(
      track.filePath,
      range ? { start: range.start, end: range.end } : undefined,
    );
    const abort = () => stream.destroy(new DOMException("请求已取消", "AbortError"));
    signal.addEventListener("abort", abort, { once: true });
    this.#signal.addEventListener("abort", abort, { once: true });
    stream.once("close", () => {
      signal.removeEventListener("abort", abort);
      this.#signal.removeEventListener("abort", abort);
    });
    stream.on("error", () => {
      if (!res.headersSent) json(res, 500, { ok: false, error: "成品读取失败。" });
      else res.destroy();
    });
    stream.pipe(res);
  }

}

function safeErrorMessage(error: Error): string {
  return Array.from(error.message.replace(/[\u0000-\u001f\u007f]/g, " ").trim())
    .slice(0, 400)
    .join("");
}

export function uploadedJson(stored: {
  id: string;
  batchId: string;
  name: string;
  sizeBytes: number;
  mimeType: string;
  sha256: string;
}, purpose: UploadPurpose): Record<string, unknown> {
  return {
    uploadId: stored.id,
    ...(purpose === "training" ? { collectionId: stored.batchId } : {}),
    name: stored.name,
    size: stored.sizeBytes,
    mimeType: stored.mimeType,
    sha256: stored.sha256,
  };
}

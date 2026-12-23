/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, copyFile, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { BUILTIN_RUNTIME_MANIFEST, currentPackagePlatform, validateRuntimeManifest } from "./manifest.ts";
import type {
  RuntimeInstallableComponent,
  RuntimePackageDefinition,
  RuntimePackageManifest,
  RuntimePackagePlatform,
} from "./manifest.ts";
import { fetchPinnedAsset } from "./asset-fetch.ts";
import { systemRuntimeProbe } from "./health.ts";
import type { RuntimeProbe } from "./health.ts";
import { extractZipSafely, ZipExtractionError } from "./zip.ts";

const INSTALL_SAFETY_MARGIN_BYTES = 64 * 1024 * 1024;
const JOURNAL_FORMAT = "whale-song-runtime-install-journal-v1";
const MAX_REDIRECTS = 6;
const READ_CHUNK_IDLE_MS = 60_000;
const SAFE_WORK_NAME = /^\.whale-song-work-[a-f0-9-]{20,80}$/;
const SAFE_BACKUP_NAME = /^\.whale-song-backup-[a-z0-9._-]{3,100}-[a-f0-9-]{20,80}$/;

export type RuntimeInstallMode = "install" | "repair";

export type RuntimeInstallPhase =
  | "checking"
  | "downloading"
  | "verifying"
  | "extracting"
  | "activating"
  | "validating"
  | "recovering"
  | "completed"
  | "skipped"
  | "rolled_back"
  | "cancelled"
  | "failed";

export interface RuntimeInstallProgress {
  component: RuntimeInstallableComponent;
  packageId: string;
  phase: RuntimeInstallPhase;
  percent: number;
  message: string;
  transferredBytes?: number;
  totalBytes?: number;
}

export interface RuntimeInstallRequest {
  component: RuntimeInstallableComponent;
  /** User-selected host directory that contains managed component folders. */
  installDirectory: string;
  /** User-selected host directory for resumable download files. Remote installs only. */
  downloadDirectory?: string;
  /** Optional local copy of the pinned upstream archive; still SHA-256 verified. */
  archivePath?: string;
  mode?: RuntimeInstallMode;
  signal?: AbortSignal;
  onProgress?: (event: RuntimeInstallProgress) => void;
}

export interface RuntimeInstallResult {
  component: RuntimeInstallableComponent;
  packageId: string;
  version: string;
  status: "installed" | "repaired" | "skipped";
  installedRoot: string;
  executables: Record<string, string>;
}

export interface PinnedFileDownloadPolicy {
  sourceUrl: string;
  allowedOrigins: readonly string[];
  maxBytes: number;
  expectedBytes?: number;
  sha256: string;
}

export type RuntimeInstallErrorCode =
  | "INVALID_REQUEST"
  | "PACKAGE_UNAVAILABLE"
  | "ALREADY_READY"
  | "INSUFFICIENT_SPACE"
  | "DOWNLOAD_FAILED"
  | "DOWNLOAD_LIMIT"
  | "CHECKSUM_MISMATCH"
  | "ARCHIVE_UNSAFE"
  | "ARCHIVE_INVALID"
  | "VALIDATION_FAILED"
  | "INSTALL_FAILED"
  | "CANCELLED";

export class RuntimeInstallError extends Error {
  readonly code: RuntimeInstallErrorCode;
  readonly retryable: boolean;

  constructor(
    code: RuntimeInstallErrorCode,
    message: string,
    options: { retryable?: boolean; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "RuntimeInstallError";
    this.code = code;
    this.retryable = options.retryable ?? false;
  }
}

export interface ControlledInstallerOptions {
  manifest?: RuntimePackageManifest;
  platform?: RuntimePackagePlatform;
  probe?: RuntimeProbe;
  fetchImpl?: typeof fetch;
  freeBytes?: (directory: string) => Promise<bigint>;
  now?: () => Date;
  idFactory?: () => string;
  idleTimeoutMs?: number;
}

interface DownloadResult {
  archivePath: string;
  wasLocal: boolean;
}

interface InstallJournal {
  format: typeof JOURNAL_FORMAT;
  packageId: string;
  backupName?: string;
  workName: string;
  state: "prepared" | "backed-up" | "activated" | "verified";
  updatedAt: string;
}

class InstallLock {
  readonly #tails = new Map<string, Promise<void>>();

  async run<T>(path: string, task: () => Promise<T>): Promise<T> {
    const previous = this.#tails.get(path) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolvePromise) => {
      release = resolvePromise;
    });
    this.#tails.set(path, previous.then(() => current));
    await previous;
    try {
      return await task();
    } finally {
      release();
      if (this.#tails.get(path) === current) this.#tails.delete(path);
    }
  }
}

const installLocks = new InstallLock();

function abortError(): RuntimeInstallError {
  return new RuntimeInstallError("CANCELLED", "安装已取消。", { retryable: true });
}

function throwIfCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw abortError();
}

function safeHostDirectory(value: string, label: string): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.includes("\0") ||
    value.length > 1000 ||
    !isAbsolute(value.trim())
  ) {
    throw new RuntimeInstallError("INVALID_REQUEST", `${label}必须是主机上的绝对路径。`);
  }
  return resolve(value.trim());
}

function emit(
  callback: RuntimeInstallRequest["onProgress"],
  request: RuntimeInstallRequest,
  packageId: string,
  phase: RuntimeInstallPhase,
  percent: number,
  message: string,
  extra: Pick<RuntimeInstallProgress, "transferredBytes" | "totalBytes"> = {},
): void {
  if (!callback) return;
  try {
    callback({
      component: request.component,
      packageId,
      phase,
      percent: Math.max(0, Math.min(100, Math.round(percent))),
      message,
      ...extra,
    });
  } catch {
    // A presentation callback must not interrupt a hash-verified transaction.
  }
}

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

async function ensureRealDirectory(path: string): Promise<string> {
  await mkdir(path, { recursive: true });
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new RuntimeInstallError("INVALID_REQUEST", "所选安装目录不是普通目录。");
  }
  return realpath(path);
}

async function freeSpace(directory: string): Promise<bigint> {
  const info = await statfs(directory, { bigint: true });
  return info.bavail * info.bsize;
}

async function assertSpace(directory: string, requiredBytes: number, freeBytes: (path: string) => Promise<bigint>): Promise<void> {
  let available: bigint;
  try {
    available = await freeBytes(directory);
  } catch (error) {
    throw new RuntimeInstallError("INSUFFICIENT_SPACE", "无法确认目标磁盘剩余空间。", { cause: error });
  }
  if (available < BigInt(requiredBytes)) {
    throw new RuntimeInstallError(
      "INSUFFICIENT_SPACE",
      `磁盘空间不足，至少需要 ${Math.ceil(requiredBytes / 1024 / 1024)} MiB。`,
    );
  }
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((resolvePromise, reject) => {
    const input = createReadStream(path);
    input.on("data", (chunk) => hash.update(chunk));
    input.on("error", reject);
    input.on("end", resolvePromise);
  });
  return hash.digest("hex");
}

function allowedDownloadUrl(value: string, policy: PinnedFileDownloadPolicy): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new RuntimeInstallError("DOWNLOAD_FAILED", "下载服务器返回了无效地址。");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    (url.port && url.port !== "443") ||
    !policy.allowedOrigins.includes(url.origin)
  ) {
    throw new RuntimeInstallError("DOWNLOAD_FAILED", "下载地址不在该组件的可信来源列表中。");
  }
  return url;
}

function contentLength(response: Response): number | undefined {
  const raw = response.headers.get("content-length");
  if (!raw) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new RuntimeInstallError("DOWNLOAD_FAILED", "下载服务器返回了无效文件大小。");
  }
  const length = Number(raw);
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new RuntimeInstallError("DOWNLOAD_FAILED", "下载服务器返回了无效文件大小。");
  }
  return length;
}

function parseContentRange(value: string | null): { start: number; end: number; total?: number } {
  const match = value?.match(/^bytes (\d+)-(\d+)\/(\d+|\*)$/);
  if (!match) throw new RuntimeInstallError("DOWNLOAD_FAILED", "下载服务器返回了无效续传范围。");
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = match[3] === "*" ? undefined : Number(match[3]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    end < start ||
    (total !== undefined && (!Number.isSafeInteger(total) || total <= end))
  ) {
    throw new RuntimeInstallError("DOWNLOAD_FAILED", "下载服务器返回了无效续传范围。");
  }
  return { start, end, ...(total === undefined ? {} : { total }) };
}

async function readWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  throwIfCancelled(signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abortListener: (() => void) | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new RuntimeInstallError("DOWNLOAD_FAILED", "下载长时间没有收到数据。", { retryable: true })), timeoutMs);
  });
  const cancelled = new Promise<never>((_resolve, reject) => {
    abortListener = () => reject(abortError());
    if (signal.aborted) abortListener();
    else signal.addEventListener("abort", abortListener, { once: true });
  });
  try {
    return await Promise.race([reader.read(), timeout, cancelled]);
  } finally {
    if (timer) clearTimeout(timer);
    if (abortListener) signal.removeEventListener("abort", abortListener);
  }
}

/**
 * Downloads one exact remote file with manual redirect validation, byte limits,
 * resumable .part storage and an idle timeout. A final SHA-256 check decides
 * whether any bytes are accepted.
 */
export async function downloadPinnedFile(options: {
  definition: PinnedFileDownloadPolicy;
  destination: string;
  fetchImpl: typeof fetch;
  signal: AbortSignal;
  idleTimeoutMs?: number;
  onProgress?: (transferred: number, total?: number) => void;
}): Promise<void> {
  const { definition, destination, fetchImpl, signal } = options;
  const partPath = `${destination}.part`;
  throwIfCancelled(signal);
  await mkdir(dirname(destination), { recursive: true });

  try {
    const completed = await stat(destination);
    if (
      completed.isFile() &&
      completed.size <= definition.maxBytes &&
      (definition.expectedBytes === undefined ||
        completed.size === definition.expectedBytes) &&
      (await sha256File(destination)) === definition.sha256
    ) {
      const total = definition.expectedBytes ?? completed.size;
      options.onProgress?.(completed.size, total);
      return;
    }
    await rm(destination, { force: true });
  } catch (error) {
    if (error instanceof RuntimeInstallError) throw error;
    // Missing destination is the normal path.
  }

  let offset = 0;
  try {
    const partInfo = await stat(partPath);
    if (!partInfo.isFile() || partInfo.size > definition.maxBytes) {
      await rm(partPath, { force: true });
    } else if (
      partInfo.size > 0 &&
      (definition.expectedBytes === undefined ||
        partInfo.size === definition.expectedBytes) &&
      (await sha256File(partPath)) === definition.sha256
    ) {
      const total = definition.expectedBytes ?? partInfo.size;
      await rm(destination, { force: true });
      await copyFile(partPath, destination, constants.COPYFILE_EXCL);
      await rm(partPath, { force: true });
      options.onProgress?.(partInfo.size, total);
      return;
    } else {
      offset = partInfo.size;
    }
  } catch {
    offset = 0;
  }

  let restartedAfterRangeError = false;
  let redirects = 0;
  let url = allowedDownloadUrl(definition.sourceUrl, definition);
  while (true) {
    throwIfCancelled(signal);
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: "GET",
        redirect: "manual",
        signal,
        headers: offset > 0 ? { Range: `bytes=${offset}-` } : {},
      });
    } catch (error) {
      if (signal.aborted || (error instanceof DOMException && error.name === "AbortError")) throw abortError();
      throw new RuntimeInstallError("DOWNLOAD_FAILED", "无法连接组件下载服务器。", { retryable: true, cause: error });
    }
    if (response.status >= 300 && response.status <= 399) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => undefined);
      if (!location || redirects >= MAX_REDIRECTS) {
        throw new RuntimeInstallError("DOWNLOAD_FAILED", "下载重定向无效或次数过多。");
      }
      redirects += 1;
      url = allowedDownloadUrl(new URL(location, url).toString(), definition);
      continue;
    }
    if (response.status === 416 && offset > 0 && !restartedAfterRangeError) {
      await response.body?.cancel().catch(() => undefined);
      await rm(partPath, { force: true });
      offset = 0;
      restartedAfterRangeError = true;
      continue;
    }
    if (response.status !== 200 && response.status !== 206) {
      await response.body?.cancel().catch(() => undefined);
      throw new RuntimeInstallError(
        "DOWNLOAD_FAILED",
        `下载服务器返回 HTTP ${response.status}。`,
        { retryable: response.status >= 500 || response.status === 429 },
      );
    }
    const declared = contentLength(response);
    let expectedTotal: number | undefined;
    let append = false;
    if (response.status === 206) {
      if (offset === 0) {
        await response.body?.cancel().catch(() => undefined);
        throw new RuntimeInstallError("DOWNLOAD_FAILED", "服务器在无续传请求时返回了局部内容。");
      }
      const range = parseContentRange(response.headers.get("content-range"));
      if (range.start !== offset) {
        await response.body?.cancel().catch(() => undefined);
        throw new RuntimeInstallError("DOWNLOAD_FAILED", "续传范围与本地进度不一致。");
      }
      if (declared !== undefined && declared !== range.end - range.start + 1) {
        await response.body?.cancel().catch(() => undefined);
        throw new RuntimeInstallError("DOWNLOAD_FAILED", "续传内容长度与范围不一致。");
      }
      expectedTotal = range.total;
      append = true;
    } else {
      offset = 0;
    }
    if (expectedTotal !== undefined && expectedTotal > definition.maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      await rm(partPath, { force: true });
      throw new RuntimeInstallError("DOWNLOAD_LIMIT", "安装包大小超过允许上限。");
    }
    if (
      declared !== undefined &&
      offset + declared > definition.maxBytes
    ) {
      await response.body?.cancel().catch(() => undefined);
      await rm(partPath, { force: true });
      throw new RuntimeInstallError("DOWNLOAD_LIMIT", "安装包大小超过允许上限。");
    }
    if (
      definition.expectedBytes !== undefined &&
      expectedTotal !== undefined &&
      expectedTotal !== definition.expectedBytes
    ) {
      await response.body?.cancel().catch(() => undefined);
      throw new RuntimeInstallError("DOWNLOAD_FAILED", "安装包固定大小与清单不一致。");
    }
    if (
      response.status === 200 &&
      declared !== undefined &&
      definition.expectedBytes !== undefined &&
      declared !== definition.expectedBytes
    ) {
      await response.body?.cancel().catch(() => undefined);
      throw new RuntimeInstallError("DOWNLOAD_FAILED", "安装包固定大小与清单不一致。");
    }
    if (!response.body) throw new RuntimeInstallError("DOWNLOAD_FAILED", "下载响应没有文件内容。");
    const writer = await open(partPath, append ? "a" : "w");
    const reader = response.body.getReader();
    let received = offset;
    let failedDuringRead = false;
    try {
      while (true) {
        const result = await readWithIdleTimeout(reader, options.idleTimeoutMs ?? READ_CHUNK_IDLE_MS, signal);
        if (result.done) break;
        const chunk = result.value;
        if (received + chunk.byteLength > definition.maxBytes) {
          throw new RuntimeInstallError("DOWNLOAD_LIMIT", "下载内容超过安装包大小上限。");
        }
        await writer.write(chunk);
        received += chunk.byteLength;
        const total =
          expectedTotal ??
          (declared === undefined && offset === 0 && definition.expectedBytes === undefined
            ? undefined
            : offset + declared!);
        options.onProgress?.(received, total);
      }
    } catch (error) {
      failedDuringRead = true;
      void reader.cancel().catch(() => undefined);
      if (error instanceof RuntimeInstallError) {
        if (error.code === "CANCELLED") throw error;
        if (error.code === "DOWNLOAD_LIMIT") {
          await rm(partPath, { force: true }).catch(() => undefined);
          throw error;
        }
        throw error;
      }
      if (signal.aborted) throw abortError();
      throw new RuntimeInstallError("DOWNLOAD_FAILED", "下载中断；保留已完成部分供下次续传。", {
        retryable: true,
        cause: error,
      });
    } finally {
      await writer.close().catch(() => undefined);
      if (!failedDuringRead) reader.releaseLock();
    }
    const expectedAfterResponse = declared === undefined ? undefined : offset + declared;
    if (expectedAfterResponse !== undefined && received !== expectedAfterResponse) {
      throw new RuntimeInstallError("DOWNLOAD_FAILED", "下载连接提前结束；可重试继续。", { retryable: true });
    }
    throwIfCancelled(signal);
    if (
      definition.expectedBytes !== undefined &&
      received !== definition.expectedBytes
    ) {
      await rm(partPath, { force: true });
      throw new RuntimeInstallError("DOWNLOAD_FAILED", "安装包大小与清单不一致。");
    }
    await rm(destination, { force: true });
    // Some Windows filesystems (including redirected/virtualized temp
    // volumes) reject renaming a just-closed file with UNKNOWN. Copying still
    // keeps the verified bytes isolated in .part until hash verification, and
    // leaves no unverified destination after a failure.
    await copyFile(partPath, destination, constants.COPYFILE_EXCL);
    await rm(partPath, { force: true });
    break;
  }

  const archive = await stat(destination);
  if (
    archive.size > definition.maxBytes ||
    (definition.expectedBytes !== undefined &&
      archive.size !== definition.expectedBytes)
  ) {
    await rm(destination, { force: true });
    throw new RuntimeInstallError("DOWNLOAD_FAILED", "安装包大小与清单不一致。");
  }
  if ((await sha256File(destination)) !== definition.sha256) {
    await rm(destination, { force: true });
    throw new RuntimeInstallError("CHECKSUM_MISMATCH", "安装包 SHA-256 与发布清单不一致，已删除文件。");
  }
}

/**
 * Runtime package downloads share the same pinned-file transaction. The
 * wrapper keeps the package manifest vocabulary used by the runtime installer.
 */
export async function downloadPinnedPackage(options: {
  packageDefinition: RuntimePackageDefinition;
  destination: string;
  fetchImpl: typeof fetch;
  signal: AbortSignal;
  idleTimeoutMs?: number;
  onProgress?: (transferred: number, total?: number) => void;
}): Promise<void> {
  const definition: PinnedFileDownloadPolicy = {
    sourceUrl: options.packageDefinition.sourceUrl,
    allowedOrigins: options.packageDefinition.allowedOrigins,
    maxBytes: options.packageDefinition.maxArchiveBytes,
    ...(options.packageDefinition.expectedArchiveBytes === undefined
      ? {}
      : { expectedBytes: options.packageDefinition.expectedArchiveBytes }),
    sha256: options.packageDefinition.sha256,
  };
  return downloadPinnedFile({
    definition,
    destination: options.destination,
    fetchImpl: options.fetchImpl,
    signal: options.signal,
    ...(options.idleTimeoutMs === undefined
      ? {}
      : { idleTimeoutMs: options.idleTimeoutMs }),
    ...(options.onProgress ? { onProgress: options.onProgress } : {}),
  });
}

async function findArchiveRoot(
  extractedRoot: string,
  requiredFiles: readonly string[],
): Promise<string> {
  const candidates: string[] = [];
  const walk = async (directory: string, depth: number): Promise<void> => {
    let filesOk = true;
    for (const file of requiredFiles) {
      const target = resolve(directory, ...file.split("/"));
      if (!isWithin(directory, target)) {
        filesOk = false;
        break;
      }
      try {
        const info = await lstat(target);
        if (!info.isFile() || info.isSymbolicLink()) filesOk = false;
      } catch {
        filesOk = false;
      }
      if (!filesOk) break;
    }
    if (filesOk) candidates.push(directory);
    if (depth >= 4) return;
    const children = await readdir(directory, { withFileTypes: true });
    for (const child of children) {
      if (!child.isDirectory() || child.isSymbolicLink()) continue;
      await walk(join(directory, child.name), depth + 1);
    }
  };
  await walk(extractedRoot, 0);
  if (candidates.length !== 1) {
    if (!candidates.length) {
      throw new RuntimeInstallError("ARCHIVE_INVALID", "安装包中没有找到清单要求的程序文件。");
    }
    throw new RuntimeInstallError("ARCHIVE_INVALID", "安装包中包含多个候选程序目录，无法安全确定安装根目录。");
  }
  return candidates[0]!;
}

async function validateComponentRoot(
  root: string,
  packageDefinition: RuntimePackageDefinition,
  probe: RuntimeProbe,
): Promise<Record<string, string>> {
  for (const file of packageDefinition.requiredFiles) {
    const target = resolve(root, ...file.split("/"));
    if (!isWithin(root, target)) {
      throw new RuntimeInstallError("ARCHIVE_UNSAFE", "安装包文件路径越出组件目录。");
    }
    let info;
    try {
      info = await lstat(target);
    } catch {
      throw new RuntimeInstallError("VALIDATION_FAILED", "安装完成但缺少清单要求的程序文件。");
    }
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new RuntimeInstallError("VALIDATION_FAILED", "安装后的必要文件不是普通文件。");
    }
    try {
      await access(target, constants.R_OK);
    } catch {
      throw new RuntimeInstallError("VALIDATION_FAILED", "安装后的必要文件无法读取。");
    }
  }
  for (const check of packageDefinition.executableChecks) {
    const target = join(root, ...check.file.split("/"));
    let ok = false;
    try {
      ok = await probe.run(target, [...check.args]);
    } catch {
      ok = false;
    }
    if (!ok) {
      throw new RuntimeInstallError("VALIDATION_FAILED", "安装后的程序未通过启动校验。");
    }
  }
  return Object.fromEntries(
    packageDefinition.executableChecks.map((check) => [
      check.file,
      join(root, ...check.file.split("/")),
    ]),
  );
}

function journalPath(installRoot: string, packageDefinition: RuntimePackageDefinition): string {
  return join(installRoot, `.whale-song-install-${packageDefinition.id}.json`);
}

function safeJournalChild(installRoot: string, name: string, backup: boolean): string {
  const pattern = backup ? SAFE_BACKUP_NAME : SAFE_WORK_NAME;
  if (!pattern.test(name) || name.includes("/") || name.includes("\\") || name === "." || name === "..") {
    throw new RuntimeInstallError("INSTALL_FAILED", "恢复日志包含不安全路径。");
  }
  const target = resolve(installRoot, name);
  if (!isWithin(installRoot, target)) {
    throw new RuntimeInstallError("INSTALL_FAILED", "恢复日志路径越出安装目录。");
  }
  return target;
}

function journalRequestPath(installRoot: string, requestPath: string): string {
  const rel = relative(installRoot, requestPath);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) || rel.includes(sep)) {
    throw new RuntimeInstallError("INVALID_REQUEST", "安装暂存路径必须直接位于所选目录内。");
  }
  return rel;
}

async function recoverPackage(
  installRoot: string,
  packageDefinition: RuntimePackageDefinition,
  probe: RuntimeProbe,
  emitProgress?: (phase: RuntimeInstallPhase, message: string) => void,
): Promise<void> {
  const path = journalPath(installRoot, packageDefinition);
  const temporary = `${path}.tmp`;
  const previous = `${path}.previous`;
  if (!(await exists(path))) {
    if (await exists(temporary)) {
      await rename(temporary, path);
      await rm(previous, { force: true });
    } else if (await exists(previous)) {
      await rename(previous, path);
    }
  } else {
    await rm(temporary, { force: true });
    await rm(previous, { force: true });
  }
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new RuntimeInstallError("INSTALL_FAILED", "无法读取安装恢复日志。", { cause: error });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new RuntimeInstallError("INSTALL_FAILED", "安装恢复日志损坏，已停止自动处理。", { cause: error });
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new RuntimeInstallError("INSTALL_FAILED", "安装恢复日志损坏，已停止自动处理。");
  }
  const journal = raw as Partial<InstallJournal>;
  if (
    journal.format !== JOURNAL_FORMAT ||
    journal.packageId !== packageDefinition.id ||
    !["prepared", "backed-up", "activated", "verified"].includes(String(journal.state)) ||
    typeof journal.workName !== "string"
  ) {
    throw new RuntimeInstallError("INSTALL_FAILED", "安装恢复日志与当前安装包不匹配。");
  }
  emitProgress?.("recovering", "正在恢复上次未完成的安装。");
  const target = resolve(installRoot, packageDefinition.installDirectory);
  const work = safeJournalChild(installRoot, journal.workName, false);
  const backup =
    journal.backupName === undefined
      ? undefined
      : safeJournalChild(installRoot, journal.backupName, true);
  if (
    journal.backupName !== undefined &&
    !journal.backupName.startsWith(`.whale-song-backup-${packageDefinition.id}-`)
  ) {
    throw new RuntimeInstallError("INSTALL_FAILED", "恢复日志中的备份不属于当前组件。");
  }
  if (journal.state === "verified") {
    let targetValid = false;
    try {
      await validateComponentRoot(target, packageDefinition, probe);
      targetValid = true;
    } catch {
      targetValid = false;
    }
    if (targetValid) {
      if (backup) await rm(backup, { recursive: true, force: true });
      await rm(work, { recursive: true, force: true });
      await rm(path, { force: true });
      return;
    }
    // A verified journal whose active tree was later damaged still has a
    // recoverable backup; fall through to the rollback path below.
  }
  if (journal.state === "prepared") {
    if (backup && (await exists(backup))) {
      await rm(target, { recursive: true, force: true }).catch(() => undefined);
      await rename(backup, target);
    }
    await rm(work, { recursive: true, force: true });
    await rm(path, { force: true });
    return;
  }
  // An activation that reached the journal but did not pass final validation is
  // rolled back. This includes crashes halfway through the directory rename.
  await rm(target, { recursive: true, force: true }).catch(() => undefined);
  if (backup && (await exists(backup))) await rename(backup, target);
  await rm(work, { recursive: true, force: true });
  await rm(path, { force: true });
}

async function writeJournal(path: string, journal: InstallJournal): Promise<void> {
  const temporary = `${path}.tmp`;
  const previous = `${path}.previous`;
  await rm(temporary, { force: true });
  await rm(previous, { force: true });
  await writeFile(temporary, JSON.stringify(journal, null, 2), { encoding: "utf8", flag: "wx" });
  try {
    await rename(temporary, path);
  } catch (firstError) {
    if (!(await exists(path))) {
      throw new RuntimeInstallError("INSTALL_FAILED", "无法保存安装恢复日志。", { cause: firstError });
    }
    await rm(previous, { force: true });
    await rename(path, previous);
    try {
      await rename(temporary, path);
      await rm(previous, { force: true });
    } catch (secondError) {
      if (!(await exists(path)) && (await exists(previous))) {
        await rename(previous, path).catch(() => undefined);
      }
      throw new RuntimeInstallError("INSTALL_FAILED", "无法保存安装恢复日志。", { cause: secondError });
    }
  }
}

/**
 * Safe installer for the pinned runtime packages. It never invokes shell
 * scripts, verifies archives before extraction, activates a verified tree
 * with backup/rollback, and recovers interrupted swaps from a small journal.
 */
export class ControlledRuntimeInstaller {
  readonly #manifest: RuntimePackageManifest;
  readonly #platform: RuntimePackagePlatform | undefined;
  readonly #probe: RuntimeProbe;
  readonly #fetch: typeof fetch;
  readonly #freeBytes: (directory: string) => Promise<bigint>;
  readonly #now: () => Date;
  readonly #idFactory: () => string;
  readonly #idleTimeoutMs: number;

  constructor(options: ControlledInstallerOptions = {}) {
    this.#manifest = options.manifest
      ? validateRuntimeManifest(options.manifest)
      : BUILTIN_RUNTIME_MANIFEST;
    this.#platform = options.platform ?? currentPackagePlatform();
    this.#probe = options.probe ?? systemRuntimeProbe;
    this.#fetch = options.fetchImpl ?? fetchPinnedAsset;
    this.#freeBytes = options.freeBytes ?? freeSpace;
    this.#now = options.now ?? (() => new Date());
    this.#idFactory = options.idFactory ?? randomUUID;
    this.#idleTimeoutMs = options.idleTimeoutMs ?? READ_CHUNK_IDLE_MS;
  }

  packageFor(component: RuntimeInstallableComponent): RuntimePackageDefinition | undefined {
    if (!this.#platform) return undefined;
    return this.#manifest.packages.find(
      (entry) => entry.component === component && entry.platform === this.#platform,
    );
  }

  async recover(installDirectory: string): Promise<number> {
    if (!this.#platform) return 0;
    const rawRoot = safeHostDirectory(installDirectory, "工具安装目录");
    if (!(await exists(rawRoot))) return 0;
    const root = await ensureRealDirectory(rawRoot);
    return installLocks.run(root, async () => {
      let recovered = 0;
      for (const packageDefinition of this.#manifest.packages) {
        if (packageDefinition.platform !== this.#platform) continue;
        const journal = journalPath(root, packageDefinition);
        if (
          (await exists(journal)) ||
          (await exists(`${journal}.tmp`)) ||
          (await exists(`${journal}.previous`))
        ) {
          await recoverPackage(root, packageDefinition, this.#probe);
          recovered += 1;
        }
      }
      return recovered;
    });
  }

  async install(request: RuntimeInstallRequest): Promise<RuntimeInstallResult> {
    const packageDefinition = this.packageFor(request.component);
    if (!packageDefinition) {
      throw new RuntimeInstallError(
        "PACKAGE_UNAVAILABLE",
        "当前平台没有经过固定哈希验证的一键安装包，请按安装说明导入已有环境。",
      );
    }
    const rawInstallRoot = safeHostDirectory(request.installDirectory, "工具安装目录");
    const rawDownloadRoot =
      request.downloadDirectory === undefined
        ? undefined
        : safeHostDirectory(request.downloadDirectory, "安装包下载目录");
    if (request.archivePath !== undefined) {
      safeHostDirectory(request.archivePath, "本地安装包");
    }
    const mode = request.mode ?? "install";
    if (mode !== "install" && mode !== "repair") {
      throw new RuntimeInstallError("INVALID_REQUEST", "安装模式无效。");
    }
    const signal = request.signal ?? new AbortController().signal;
    throwIfCancelled(signal);
    const installRoot = await ensureRealDirectory(rawInstallRoot);
    let downloadRoot =
      rawDownloadRoot === undefined ? undefined : await ensureRealDirectory(rawDownloadRoot);

    return installLocks.run(installRoot, async () => {
      emit(request.onProgress, request, packageDefinition.id, "checking", 0, "正在检查运行环境与安装目标。");
      await recoverPackage(installRoot, packageDefinition, this.#probe, (phase, message) =>
        emit(request.onProgress, request, packageDefinition.id, phase, 3, message),
      );
      const targetRoot = join(installRoot, packageDefinition.installDirectory);
      if (!isWithin(installRoot, targetRoot)) {
        throw new RuntimeInstallError("INVALID_REQUEST", "组件安装目录越出所选工具目录。");
      }
      if (mode === "install" && (await exists(targetRoot))) {
        try {
          await validateComponentRoot(targetRoot, packageDefinition, this.#probe);
          emit(request.onProgress, request, packageDefinition.id, "skipped", 100, "组件已经就绪，无需重复安装。");
          return {
            component: request.component,
            packageId: packageDefinition.id,
            version: packageDefinition.version,
            status: "skipped",
            installedRoot: targetRoot,
            executables: Object.fromEntries(
              packageDefinition.executableChecks.map((check) => [
                check.file,
                join(targetRoot, ...check.file.split("/")),
              ]),
            ),
          };
        } catch {
          // A broken target is treated as missing and replaced transactionally.
        }
      }

      if (request.archivePath === undefined && downloadRoot === undefined) {
        downloadRoot = await ensureRealDirectory(
          safeHostDirectory(request.downloadDirectory ?? "", "安装包下载目录"),
        );
      }

      const workName = `.whale-song-work-${this.#idFactory().toLowerCase()}`;
      if (!SAFE_WORK_NAME.test(workName)) {
        throw new RuntimeInstallError("INSTALL_FAILED", "安装暂存标识无效。");
      }
      const workRoot = join(installRoot, workName);
      const journalFilePath = journalPath(installRoot, packageDefinition);
      const journal: InstallJournal = {
        format: JOURNAL_FORMAT,
        packageId: packageDefinition.id,
        workName,
        state: "prepared",
        updatedAt: this.#now().toISOString(),
      };
      await writeJournal(journalFilePath, journal);

      let backupRoot: string | undefined;
      let activated = false;
      let archiveResult: DownloadResult | undefined;
      try {
        const extractedNeed = packageDefinition.maxExtractedBytes + INSTALL_SAFETY_MARGIN_BYTES;
        if (request.archivePath === undefined) {
          const localArchive = join(downloadRoot!, `${packageDefinition.id}-${packageDefinition.sha256.slice(0, 12)}.zip`);
          await assertSpace(
            downloadRoot!,
            packageDefinition.maxArchiveBytes + INSTALL_SAFETY_MARGIN_BYTES,
            this.#freeBytes,
          );
          emit(request.onProgress, request, packageDefinition.id, "checking", 5, "正在检查可续传安装包。");
          await downloadPinnedPackage({
            packageDefinition,
            destination: localArchive,
            fetchImpl: this.#fetch,
            signal,
            idleTimeoutMs: this.#idleTimeoutMs,
            onProgress: (transferred, total) => {
              const percent = total && total > 0
                ? 8 + (transferred / total) * 52
                : Math.min(58, 8 + transferred / packageDefinition.maxArchiveBytes * 50);
              emit(
                request.onProgress,
                request,
                packageDefinition.id,
                "downloading",
                percent,
                "正在下载并校验安装包。",
                {
                  transferredBytes: transferred,
                  ...(total === undefined ? {} : { totalBytes: total }),
                },
              );
            },
          });
          archiveResult = { archivePath: localArchive, wasLocal: false };
        } else {
          const rawArchive = resolve(request.archivePath);
          const info = await stat(rawArchive).catch(() => {
            throw new RuntimeInstallError("INVALID_REQUEST", "选择的本地安装包不存在。");
          });
          if (!info.isFile()) throw new RuntimeInstallError("INVALID_REQUEST", "选择的本地安装包不是文件。");
          if (
            info.size > packageDefinition.maxArchiveBytes ||
            (packageDefinition.expectedArchiveBytes !== undefined &&
              info.size !== packageDefinition.expectedArchiveBytes)
          ) {
            throw new RuntimeInstallError("DOWNLOAD_LIMIT", "本地安装包大小与发布清单不一致。");
          }
          archiveResult = { archivePath: rawArchive, wasLocal: true };
        }
        await assertSpace(installRoot, extractedNeed, this.#freeBytes);
        throwIfCancelled(signal);
        emit(request.onProgress, request, packageDefinition.id, "verifying", 62, "正在核对安装包 SHA-256。");
        if ((await sha256File(archiveResult.archivePath)) !== packageDefinition.sha256) {
          if (!archiveResult.wasLocal) await rm(archiveResult.archivePath, { force: true });
          throw new RuntimeInstallError("CHECKSUM_MISMATCH", "安装包 SHA-256 与发布清单不一致，已拒绝安装。");
        }
        await mkdir(workRoot, { mode: 0o700 });
        const extractedRoot = join(workRoot, "extracted");
        await mkdir(extractedRoot, { mode: 0o700 });
        emit(request.onProgress, request, packageDefinition.id, "extracting", 67, "正在安全解压安装包。");
        try {
          await extractZipSafely(
            archiveResult.archivePath,
            extractedRoot,
            {
              maxEntries: packageDefinition.maxEntries,
              maxExtractedBytes: packageDefinition.maxExtractedBytes,
            },
            signal,
          );
        } catch (error) {
          if (error instanceof ZipExtractionError) {
            if (error.code === "CANCELLED") throw abortError();
            if (error.code === "UNSAFE_PATH" || error.code === "UNSUPPORTED_ENTRY") {
              throw new RuntimeInstallError("ARCHIVE_UNSAFE", "安装包包含不安全或不受支持的条目。", { cause: error });
            }
            if (error.code === "LIMIT_EXCEEDED") {
              throw new RuntimeInstallError("DOWNLOAD_LIMIT", "安装包解压后超出安全限制。", { cause: error });
            }
            throw new RuntimeInstallError("ARCHIVE_INVALID", "安装包内容损坏或校验失败。", { cause: error });
          }
          throw error;
        }
        const archiveRoot = await findArchiveRoot(extractedRoot, packageDefinition.requiredFiles);
        const activeRoot = join(workRoot, "active");
        await rename(archiveRoot, activeRoot);
        throwIfCancelled(signal);
        emit(request.onProgress, request, packageDefinition.id, "activating", 86, "正在原子切换并启用组件。");
        const stagingExecutables = await validateComponentRoot(activeRoot, packageDefinition, this.#probe);

        if (await exists(targetRoot)) {
          const backupName = `.whale-song-backup-${packageDefinition.id}-${this.#idFactory().toLowerCase()}`;
          if (!SAFE_BACKUP_NAME.test(backupName)) {
            throw new RuntimeInstallError("INSTALL_FAILED", "安装备份标识无效。");
          }
          backupRoot = join(installRoot, backupName);
          journal.backupName = backupName;
          journal.updatedAt = this.#now().toISOString();
          await writeJournal(journalFilePath, journal);
          await rename(targetRoot, backupRoot);
          journal.state = "backed-up";
          journal.updatedAt = this.#now().toISOString();
          await writeJournal(journalFilePath, journal);
        }
        await rename(activeRoot, targetRoot);
        activated = true;
        journal.state = "activated";
        journal.updatedAt = this.#now().toISOString();
        await writeJournal(journalFilePath, journal);
        emit(request.onProgress, request, packageDefinition.id, "validating", 93, "正在校验已安装程序。");
        const installedExecutables = await validateComponentRoot(targetRoot, packageDefinition, this.#probe);
        journal.state = "verified";
        journal.updatedAt = this.#now().toISOString();
        await writeJournal(journalFilePath, journal);
        if (backupRoot) await rm(backupRoot, { recursive: true, force: true });
        await rm(workRoot, { recursive: true, force: true });
        await rm(journalFilePath, { force: true });
        if (archiveResult && !archiveResult.wasLocal) {
          await rm(archiveResult.archivePath, { force: true });
        }
        emit(request.onProgress, request, packageDefinition.id, "completed", 100, "组件已验证并安装完成。");
        return {
          component: request.component,
          packageId: packageDefinition.id,
          version: packageDefinition.version,
          status: mode === "repair" ? "repaired" : "installed",
          installedRoot: targetRoot,
          executables: installedExecutables ?? stagingExecutables,
        };
      } catch (error) {
        const normalized =
          error instanceof RuntimeInstallError
            ? error
            : signal.aborted
              ? abortError()
              : new RuntimeInstallError("INSTALL_FAILED", "安装失败，已恢复原有组件。", { cause: error });
        try {
          if (activated) await rm(targetRoot, { recursive: true, force: true });
          if (backupRoot && (await exists(backupRoot))) await rename(backupRoot, targetRoot);
          await rm(workRoot, { recursive: true, force: true });
          await rm(journalFilePath, { force: true });
        } catch (rollbackError) {
          // Keep the journal when rollback fails so startup recovery can retry.
          throw new RuntimeInstallError(
            "INSTALL_FAILED",
            "安装失败且自动回滚未完成；请重新检查工具目录。",
            { cause: rollbackError },
          );
        }
        if (normalized.code === "CANCELLED") {
          emit(request.onProgress, request, packageDefinition.id, "cancelled", 0, normalized.message);
        } else {
          emit(request.onProgress, request, packageDefinition.id, "rolled_back", 0, normalized.message);
        }
        throw normalized;
      }
    });
  }
}

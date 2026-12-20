/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import type {
  DeliveryState,
  QQDeliveryFormat,
  TrackRecord,
} from "./model.ts";
import { lstatSync, realpathSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * WhaleLife QQ exposes no public `maxMediaBytes` value. Its shipped default is
 * 20 MiB (with a 25 MiB hard ceiling), so only files that fit the conservative
 * default are eligible for unattended sending.
 */
export const QQ_FILE_SAFE_MAX_BYTES = 20 * 1024 * 1024;
export const QQ_FILE_HARD_MAX_BYTES = 25 * 1024 * 1024;

export function isQQDeliveryFormat(value: unknown): value is QQDeliveryFormat {
  return value === "voice" || value === "file";
}

export function deliveryFormatFromActionId(
  actionId: unknown,
): QQDeliveryFormat | undefined {
  if (typeof actionId !== "string") return undefined;
  const match = /:(voice|file)(?::retry-\d+)?$/.exec(actionId);
  return isQQDeliveryFormat(match?.[1]) ? match[1] : undefined;
}

export function deliveryAttemptFromActionId(actionId: unknown): number | undefined {
  if (typeof actionId !== "string") return undefined;
  const match = /:file:retry-(\d+)$/.exec(actionId);
  if (!match) return actionId.endsWith(":file") ? 0 : undefined;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function deliveryFormatOf(
  delivery: DeliveryState | undefined,
  fallback: QQDeliveryFormat = "voice",
): QQDeliveryFormat {
  if (isQQDeliveryFormat(delivery?.format)) return delivery.format;
  return deliveryFormatFromActionId(delivery?.actionId) ?? fallback;
}

export function deliveryActionId(
  jobId: string,
  format: QQDeliveryFormat = "voice",
  attempt = 0,
): string {
  if (format === "voice") return `whale-song:${jobId}:voice`;
  if (!Number.isSafeInteger(attempt) || attempt < 0) {
    throw new Error("文件发送重试次数无效。");
  }
  return attempt === 0
    ? `whale-song:${jobId}:file`
    : `whale-song:${jobId}:file:retry-${attempt}`;
}

export function anyDeliveryUncertain(item: {
  delivery?: DeliveryState;
  deliveries?: Partial<Record<QQDeliveryFormat, DeliveryState>>;
}): boolean {
  if (item.delivery?.state === "uncertain") return true;
  return Object.values(item.deliveries ?? {}).some(
    (delivery) => delivery?.state === "uncertain",
  );
}

export interface MP3DeliveryMetadata {
  path: string;
  sizeBytes: number;
  sha256: string;
}

/** Resolves a persisted artifact path without allowing prefix or sibling tricks. */
export function pathWithinDirectory(root: string, target: string): boolean {
  if (!root || !target || !isAbsolute(root) || !isAbsolute(target)) {
    return false;
  }
  const base = resolve(root);
  const candidate = resolve(target);
  const comparisonBase =
    process.platform === "win32" ? base.toLowerCase() : base;
  const comparisonTarget =
    process.platform === "win32" ? candidate.toLowerCase() : candidate;
  const rel = relative(comparisonBase, comparisonTarget);
  return Boolean(
    rel &&
      rel !== ".." &&
      !rel.startsWith(`..${sep}`) &&
      !isAbsolute(rel),
  );
}

export function mp3DeliveryMetadataProblem(
  track: Pick<TrackRecord, "mp3Path" | "mp3SizeBytes" | "mp3Sha256">,
  maximum = QQ_FILE_SAFE_MAX_BYTES,
  trustedRoot?: string,
): string | undefined {
  if (
    typeof track.mp3Path !== "string" ||
    !track.mp3Path.trim() ||
    track.mp3Path.includes("\0")
  ) {
    return "这首歌没有可发送的 MP3 成品。";
  }
  if (extname(track.mp3Path).toLowerCase() !== ".mp3") {
    return "这首歌的文件投递路径不是 MP3 成品。";
  }
  if (
    trustedRoot !== undefined &&
    (!trustedRoot ||
      trustedRoot.includes("\0") ||
      !isAbsolute(trustedRoot) ||
      !pathWithinDirectory(trustedRoot, track.mp3Path))
  ) {
    return "MP3 成品路径不在受信任的成品导出目录中。";
  }
  if (
    !Number.isSafeInteger(track.mp3SizeBytes) ||
    (track.mp3SizeBytes ?? 0) <= 0
  ) {
    return "这首歌缺少有效的 MP3 大小校验记录。";
  }
  if ((track.mp3SizeBytes ?? 0) > maximum) {
    return `MP3 文件超过官方 QQ 文件接口的 ${Math.floor(maximum / 1024 / 1024)} MiB 安全上限。`;
  }
  if (
    typeof track.mp3Sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(track.mp3Sha256)
  ) {
    return "这首歌缺少有效的 MP3 SHA-256 校验记录。";
  }
  return undefined;
}

export function mp3DeliveryMetadata(
  track: Pick<TrackRecord, "mp3Path" | "mp3SizeBytes" | "mp3Sha256">,
  maximum = QQ_FILE_SAFE_MAX_BYTES,
  trustedRoot?: string,
): MP3DeliveryMetadata | undefined {
  if (mp3DeliveryMetadataProblem(track, maximum, trustedRoot)) return undefined;
  return {
    path: track.mp3Path!,
    sizeBytes: track.mp3SizeBytes!,
    sha256: track.mp3Sha256!,
  };
}

export interface TrustedMP3Delivery extends MP3DeliveryMetadata {
  /** The canonical path that should be opened; it never leaves the trusted root. */
  canonicalPath: string;
}

export type TrustedMP3DeliveryResult =
  | { ok: true; file: TrustedMP3Delivery }
  | { ok: false; error: string };

const PATH_OUTSIDE_EXPORT_ROOT = "MP3 成品路径不在受信任的成品导出目录中。";
const EXPORT_ROOT_UNAVAILABLE = "受信任的成品导出目录不存在或无法访问。";
const MP3_FILE_UNAVAILABLE = "MP3 成品文件不存在、已变化或无法访问。";
const MP3_PATH_CHANGED = "MP3 成品路径无效或包含符号链接、目录联接。";
const MP3_SIZE_MISMATCH = "MP3 成品文件大小与生成记录不一致。";

function pathErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

function mp3PathError(error: unknown): string {
  const code = pathErrorCode(error);
  if (code === "EACCES" || code === "EPERM") {
    return "没有权限访问 MP3 成品文件。";
  }
  if (code === "ELOOP") return MP3_PATH_CHANGED;
  return MP3_FILE_UNAVAILABLE;
}

interface TrustedMP3Input {
  metadata: MP3DeliveryMetadata;
  trustedRoot: string;
  lexicalRoot: string;
  lexicalTarget: string;
  lexicalRelative: string;
}

type TrustedMP3InputResult =
  | { ok: true; input: TrustedMP3Input }
  | { ok: false; error: string };

function trustedMP3Input(
  track: Pick<TrackRecord, "mp3Path" | "mp3SizeBytes" | "mp3Sha256">,
  maximum: number,
  trustedRoot: string | undefined,
): TrustedMP3InputResult {
  const metadataProblem = mp3DeliveryMetadataProblem(track, maximum);
  if (metadataProblem || typeof track.mp3Path !== "string") {
    return {
      ok: false,
      error: metadataProblem ?? "这首歌没有可发送的 MP3 成品。",
    };
  }
  if (
    !trustedRoot ||
    trustedRoot.includes("\0") ||
    !isAbsolute(trustedRoot)
  ) {
    return { ok: false, error: EXPORT_ROOT_UNAVAILABLE };
  }
  const lexicalRoot = resolve(trustedRoot);
  const lexicalTarget = resolve(track.mp3Path);
  if (!pathWithinDirectory(lexicalRoot, lexicalTarget)) {
    return { ok: false, error: PATH_OUTSIDE_EXPORT_ROOT };
  }
  const lexicalRelative = relative(lexicalRoot, lexicalTarget);
  if (!lexicalRelative) {
    return { ok: false, error: PATH_OUTSIDE_EXPORT_ROOT };
  }
  return {
    ok: true,
    input: {
      metadata: {
        path: track.mp3Path,
        sizeBytes: track.mp3SizeBytes!,
        sha256: track.mp3Sha256!,
      },
      trustedRoot,
      lexicalRoot,
      lexicalTarget,
      lexicalRelative,
    },
  };
}

function canonicalMP3Result(
  input: TrustedMP3Input,
  canonicalRoot: string,
  canonicalTarget: string,
): TrustedMP3DeliveryResult {
  if (!pathWithinDirectory(canonicalRoot, canonicalTarget)) {
    return { ok: false, error: PATH_OUTSIDE_EXPORT_ROOT };
  }
  return {
    ok: true,
    file: {
      ...input.metadata,
      canonicalPath: canonicalTarget,
    },
  };
}

/**
 * Resolves and verifies an MP3 without ever putting the host path into an
 * error returned to state or QQ callers.
 */
export async function resolveTrustedMP3Delivery(
  track: Pick<TrackRecord, "mp3Path" | "mp3SizeBytes" | "mp3Sha256">,
  maximum = QQ_FILE_SAFE_MAX_BYTES,
  trustedRoot?: string,
): Promise<TrustedMP3DeliveryResult> {
  const requested = trustedMP3Input(track, maximum, trustedRoot);
  if (!requested.ok) return requested;
  const { input } = requested;

  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(input.trustedRoot);
    const rootInfo = await lstat(canonicalRoot);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
      return { ok: false, error: EXPORT_ROOT_UNAVAILABLE };
    }
  } catch {
    return { ok: false, error: EXPORT_ROOT_UNAVAILABLE };
  }

  // Walk every component below the configured root before resolving it. A
  // symlink/junction below the root is rejected even if its destination is
  // later placed back inside the same directory tree.
  let lexicalCurrent = input.lexicalRoot;
  const lexicalSegments = input.lexicalRelative.split(sep).filter(Boolean);
  for (const [index, segment] of lexicalSegments.entries()) {
    lexicalCurrent = join(lexicalCurrent, segment);
    try {
      const info = await lstat(lexicalCurrent);
      if (info.isSymbolicLink()) {
        return { ok: false, error: MP3_PATH_CHANGED };
      }
      const last = index === lexicalSegments.length - 1;
      if (last ? !info.isFile() : !info.isDirectory()) {
        return { ok: false, error: MP3_PATH_CHANGED };
      }
    } catch (error) {
      return { ok: false, error: mp3PathError(error) };
    }
  }

  let canonicalTarget: string;
  try {
    canonicalTarget = await realpath(input.lexicalTarget);
  } catch {
    return { ok: false, error: MP3_FILE_UNAVAILABLE };
  }
  if (!pathWithinDirectory(canonicalRoot, canonicalTarget)) {
    return { ok: false, error: PATH_OUTSIDE_EXPORT_ROOT };
  }

  const canonicalRelative = relative(canonicalRoot, canonicalTarget);
  let canonicalCurrent = canonicalRoot;
  for (const segment of canonicalRelative.split(sep).filter(Boolean)) {
    canonicalCurrent = join(canonicalCurrent, segment);
    try {
      const info = await lstat(canonicalCurrent);
      if (info.isSymbolicLink()) {
        return { ok: false, error: MP3_PATH_CHANGED };
      }
    } catch (error) {
      return { ok: false, error: mp3PathError(error) };
    }
  }

  try {
    const info = await lstat(canonicalTarget);
    if (!info.isFile() || info.isSymbolicLink()) {
      return { ok: false, error: MP3_PATH_CHANGED };
    }
    if (info.size !== input.metadata.sizeBytes) {
      return { ok: false, error: MP3_SIZE_MISMATCH };
    }
  } catch (error) {
    return { ok: false, error: mp3PathError(error) };
  }

  return canonicalMP3Result(input, canonicalRoot, canonicalTarget);
}

/**
 * Synchronous twin used while redacting a state snapshot. It follows the
 * exact same trusted-root and symlink ancestry checks as the send path.
 */
export function resolveTrustedMP3DeliverySync(
  track: Pick<TrackRecord, "mp3Path" | "mp3SizeBytes" | "mp3Sha256">,
  maximum = QQ_FILE_SAFE_MAX_BYTES,
  trustedRoot?: string,
): TrustedMP3DeliveryResult {
  const requested = trustedMP3Input(track, maximum, trustedRoot);
  if (!requested.ok) return requested;
  const { input } = requested;

  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(input.trustedRoot);
    const rootInfo = lstatSync(canonicalRoot);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
      return { ok: false, error: EXPORT_ROOT_UNAVAILABLE };
    }
  } catch {
    return { ok: false, error: EXPORT_ROOT_UNAVAILABLE };
  }

  let lexicalCurrent = input.lexicalRoot;
  const lexicalSegments = input.lexicalRelative.split(sep).filter(Boolean);
  for (const [index, segment] of lexicalSegments.entries()) {
    lexicalCurrent = join(lexicalCurrent, segment);
    try {
      const info = lstatSync(lexicalCurrent);
      if (info.isSymbolicLink()) {
        return { ok: false, error: MP3_PATH_CHANGED };
      }
      const last = index === lexicalSegments.length - 1;
      if (last ? !info.isFile() : !info.isDirectory()) {
        return { ok: false, error: MP3_PATH_CHANGED };
      }
    } catch (error) {
      return { ok: false, error: mp3PathError(error) };
    }
  }

  let canonicalTarget: string;
  try {
    canonicalTarget = realpathSync(input.lexicalTarget);
  } catch {
    return { ok: false, error: MP3_FILE_UNAVAILABLE };
  }
  if (!pathWithinDirectory(canonicalRoot, canonicalTarget)) {
    return { ok: false, error: PATH_OUTSIDE_EXPORT_ROOT };
  }

  const canonicalRelative = relative(canonicalRoot, canonicalTarget);
  let canonicalCurrent = canonicalRoot;
  for (const segment of canonicalRelative.split(sep).filter(Boolean)) {
    canonicalCurrent = join(canonicalCurrent, segment);
    try {
      if (lstatSync(canonicalCurrent).isSymbolicLink()) {
        return { ok: false, error: MP3_PATH_CHANGED };
      }
    } catch (error) {
      return { ok: false, error: mp3PathError(error) };
    }
  }

  try {
    const info = lstatSync(canonicalTarget);
    if (!info.isFile() || info.isSymbolicLink()) {
      return { ok: false, error: MP3_PATH_CHANGED };
    }
    if (info.size !== input.metadata.sizeBytes) {
      return { ok: false, error: MP3_SIZE_MISMATCH };
    }
  } catch (error) {
    return { ok: false, error: mp3PathError(error) };
  }

  return canonicalMP3Result(input, canonicalRoot, canonicalTarget);
}

/**
 * Removes host paths from stored or legacy delivery errors before exposing
 * them through HTTP state, QQ status, or a new persisted receipt.
 */
export function sanitiseDeliveryError(error: string): string {
  const redacted = error
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(
      /(['"`])(?:[A-Za-z]:[\\/]|\\\\|\/)[^'"`\r\n]*\1/g,
      "[本机路径]",
    )
    .replace(/(?:[A-Za-z]:[\\/]|\\\\[^\\\s]+[\\/])[^'"`\r\n，。；;]+/g, "[本机路径]")
    .replace(
      /(?<![\w.:])\/(?:[^/'\"`\r\n，。；;,:()[\]{}<>]+(?:\/[^/'\"`\r\n，。；;,:()[\]{}<>]*)+)/g,
      "[本机路径]",
    )
    .trim();
  return Array.from(redacted || "QQ 投递未完成。").slice(0, 300).join("");
}

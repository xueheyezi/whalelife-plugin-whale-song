/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, rm, stat, type FileHandle } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { createInflateRaw } from "node:zlib";

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const MAX_CENTRAL_DIRECTORY_BYTES = 32 * 1024 * 1024;
const MAX_PATH_LENGTH = 1024;
const MAX_PATH_DEPTH = 64;
const MAX_COMPRESSION_RATIO = 200;

export type ZipExtractionErrorCode =
  | "INVALID_ARCHIVE"
  | "UNSAFE_PATH"
  | "UNSUPPORTED_ENTRY"
  | "LIMIT_EXCEEDED"
  | "INTEGRITY_ERROR"
  | "CANCELLED"
  | "IO_ERROR";

export class ZipExtractionError extends Error {
  readonly code: ZipExtractionErrorCode;

  constructor(code: ZipExtractionErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ZipExtractionError";
    this.code = code;
  }
}

export interface ZipExtractionLimits {
  maxEntries: number;
  maxExtractedBytes: number;
  maxEntryBytes?: number;
}

export interface ZipExtractionResult {
  entries: number;
  regularFiles: number;
  directories: number;
  extractedBytes: number;
}

interface ZipEntry {
  rawName: Buffer;
  name: string;
  directory: boolean;
  method: 0 | 8;
  crc32: number;
  compressedBytes: number;
  uncompressedBytes: number;
  localHeaderOffset: number;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let value = 0; value < 256; value += 1) {
    let crc = value;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) === 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
    table[value] = crc >>> 0;
  }
  return table;
})();

export function crc32Update(previous: number, data: Uint8Array): number {
  let crc = (previous ^ 0xffffffff) >>> 0;
  for (let index = 0; index < data.length; index += 1) {
    crc = CRC_TABLE[(crc ^ data[index]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function throwIfCancelled(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new ZipExtractionError("CANCELLED", "安装已取消。");
  }
}

async function readExact(handle: FileHandle, offset: number, length: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const result = await handle.read(buffer, total, length - total, offset + total);
    if (result.bytesRead === 0) {
      throw new ZipExtractionError("INVALID_ARCHIVE", "ZIP 文件不完整。");
    }
    total += result.bytesRead;
  }
  return buffer;
}

function parseEndOfCentralDirectory(tail: Buffer, archiveSize: number): {
  entries: number;
  centralBytes: number;
  centralOffset: number;
} {
  for (let offset = tail.length - 22; offset >= 0; offset -= 1) {
    if (tail.readUInt32LE(offset) !== EOCD_SIGNATURE) continue;
    const commentLength = tail.readUInt16LE(offset + 20);
    if (offset + 22 + commentLength !== tail.length) continue;
    const disk = tail.readUInt16LE(offset + 4);
    const centralDisk = tail.readUInt16LE(offset + 6);
    const diskEntries = tail.readUInt16LE(offset + 8);
    const entries = tail.readUInt16LE(offset + 10);
    const centralBytes = tail.readUInt32LE(offset + 12);
    const centralOffset = tail.readUInt32LE(offset + 16);
    if (
      disk !== 0 ||
      centralDisk !== 0 ||
      diskEntries !== entries ||
      entries === 0xffff ||
      centralBytes === 0xffffffff ||
      centralOffset === 0xffffffff
    ) {
      throw new ZipExtractionError("UNSUPPORTED_ENTRY", "不支持分卷或 ZIP64 安装包。");
    }
    if (
      centralBytes > MAX_CENTRAL_DIRECTORY_BYTES ||
      centralOffset + centralBytes > archiveSize ||
      centralOffset + centralBytes > offset + (archiveSize - tail.length)
    ) {
      throw new ZipExtractionError("INVALID_ARCHIVE", "ZIP 中央目录位置无效。");
    }
    return { entries, centralBytes, centralOffset };
  }
  throw new ZipExtractionError("INVALID_ARCHIVE", "没有找到有效的 ZIP 目录。");
}

function decodeAndValidateName(raw: Buffer, flags: number): string {
  if (!(flags & 0x0800)) {
    for (const byte of raw) {
      if (byte < 0x20 || byte > 0x7e) {
        throw new ZipExtractionError("UNSAFE_PATH", "ZIP 条目名称编码不受支持。");
      }
    }
  }
  let name: string;
  try {
    name = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch (error) {
    throw new ZipExtractionError("UNSAFE_PATH", "ZIP 条目名称不是有效 UTF-8。", { cause: error });
  }
  if (!name || name.length > MAX_PATH_LENGTH || name.includes("\0") || name.includes("\\")) {
    throw new ZipExtractionError("UNSAFE_PATH", "ZIP 包含无效路径。");
  }
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) {
    throw new ZipExtractionError("UNSAFE_PATH", "ZIP 包含绝对路径。");
  }
  const directory = name.endsWith("/");
  const normalized = directory ? name.slice(0, -1) : name;
  const parts = normalized.split("/");
  if (!parts.length || parts.length > MAX_PATH_DEPTH) {
    throw new ZipExtractionError("UNSAFE_PATH", "ZIP 路径层级超出限制。");
  }
  for (const part of parts) {
    if (
      !part ||
      part === "." ||
      part === ".." ||
      /[\u0000-\u001f<>:"|?*]/.test(part) ||
      part.endsWith(".") ||
      part.endsWith(" ")
    ) {
      throw new ZipExtractionError("UNSAFE_PATH", "ZIP 包含不允许的路径片段。");
    }
  }
  return directory ? `${parts.join("/")}/` : parts.join("/");
}

function parseCentralDirectory(
  data: Buffer,
  expectedEntries: number,
): ZipEntry[] {
  const entries: ZipEntry[] = [];
  let offset = 0;
  while (offset < data.length) {
    if (offset + 46 > data.length || data.readUInt32LE(offset) !== CENTRAL_SIGNATURE) {
      throw new ZipExtractionError("INVALID_ARCHIVE", "ZIP 中央目录条目损坏。");
    }
    const flags = data.readUInt16LE(offset + 8);
    const method = data.readUInt16LE(offset + 10);
    const crc = data.readUInt32LE(offset + 16);
    const compressedBytes = data.readUInt32LE(offset + 20);
    const uncompressedBytes = data.readUInt32LE(offset + 24);
    const nameLength = data.readUInt16LE(offset + 28);
    const extraLength = data.readUInt16LE(offset + 30);
    const commentLength = data.readUInt16LE(offset + 32);
    const diskStart = data.readUInt16LE(offset + 34);
    const externalAttributes = data.readUInt32LE(offset + 38);
    const localHeaderOffset = data.readUInt32LE(offset + 42);
    const next = offset + 46 + nameLength + extraLength + commentLength;
    if (next > data.length) throw new ZipExtractionError("INVALID_ARCHIVE", "ZIP 中央目录截断。");
    if (
      flags & 0x0001 ||
      flags & 0x0040 ||
      compressedBytes === 0xffffffff ||
      uncompressedBytes === 0xffffffff ||
      localHeaderOffset === 0xffffffff ||
      diskStart !== 0
    ) {
      throw new ZipExtractionError("UNSUPPORTED_ENTRY", "不支持加密、分卷或 ZIP64 条目。");
    }
    if (method !== 0 && method !== 8) {
      throw new ZipExtractionError("UNSUPPORTED_ENTRY", "ZIP 使用了不支持的压缩算法。");
    }
    const rawName = data.subarray(offset + 46, offset + 46 + nameLength);
    const name = decodeAndValidateName(rawName, flags);
    const directory = name.endsWith("/");
    const unixFileType = (externalAttributes >>> 16) & 0o170000;
    if (unixFileType && unixFileType !== 0o040000 && unixFileType !== 0o100000) {
      throw new ZipExtractionError("UNSUPPORTED_ENTRY", "ZIP 包含符号链接或特殊文件。");
    }
    if (directory && (uncompressedBytes !== 0 || compressedBytes !== 0 || unixFileType === 0o100000)) {
      throw new ZipExtractionError("INVALID_ARCHIVE", "ZIP 目录条目包含文件数据。");
    }
    if (!directory && unixFileType === 0o040000) {
      throw new ZipExtractionError("INVALID_ARCHIVE", "ZIP 文件条目被错误标记为目录。");
    }
    entries.push({
      rawName,
      name,
      directory,
      method,
      crc32: crc,
      compressedBytes,
      uncompressedBytes,
      localHeaderOffset,
    });
    offset = next;
    if (entries.length > expectedEntries) {
      throw new ZipExtractionError("INVALID_ARCHIVE", "ZIP 条目数量与目录声明不一致。");
    }
  }
  if (offset !== data.length || entries.length !== expectedEntries) {
    throw new ZipExtractionError("INVALID_ARCHIVE", "ZIP 中央目录不完整。");
  }
  return entries;
}

function validateEntryPaths(entries: readonly ZipEntry[]): void {
  const kinds = new Map<string, "file" | "directory">();
  for (const entry of entries) {
    const key = entry.name.replace(/\/$/, "").toLocaleLowerCase("en-US");
    if (kinds.has(key)) throw new ZipExtractionError("UNSAFE_PATH", "ZIP 包含重复路径。");
    kinds.set(key, entry.directory ? "directory" : "file");
    const parts = key.split("/");
    for (let index = 1; index < parts.length; index += 1) {
      if (kinds.get(parts.slice(0, index).join("/")) === "file") {
        throw new ZipExtractionError("UNSAFE_PATH", "ZIP 路径存在文件与目录冲突。");
      }
    }
  }
  for (const [path, kind] of kinds) {
    if (kind !== "file" || !path.includes("/")) continue;
    const prefix = `${path}/`;
    for (const other of kinds.keys()) {
      if (other.startsWith(prefix)) {
        throw new ZipExtractionError("UNSAFE_PATH", "ZIP 路径存在文件与目录冲突。");
      }
    }
  }
}

function safeDestination(root: string, entryName: string): string {
  const stripped = entryName.endsWith("/") ? entryName.slice(0, -1) : entryName;
  const target = resolve(root, ...stripped.split("/"));
  const rel = relative(root, target);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || resolve(rel) === rel) {
    throw new ZipExtractionError("UNSAFE_PATH", "ZIP 路径越出安装暂存目录。");
  }
  return target;
}

function withCrcCheck(
  expectedCrc: number,
  expectedBytes: number,
): { transform: Transform; result: () => { crc: number; bytes: number } } {
  let crc = 0;
  let bytes = 0;
  const transform = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      crc = crc32Update(crc, chunk);
      bytes += chunk.length;
      if (bytes > expectedBytes) {
        callback(new ZipExtractionError("INTEGRITY_ERROR", "ZIP 条目解压后大小超出声明。"));
        return;
      }
      callback(null, chunk);
    },
  });
  return {
    transform,
    result: () => ({ crc, bytes }),
  };
}

/**
 * Extracts a ZIP without invoking external tools. Absolute paths, traversal,
 * symlinks, encrypted/ZIP64 entries, duplicate names, data bombs and CRC
 * mismatches are rejected before the extracted tree can be activated.
 */
export async function extractZipSafely(
  archivePath: string,
  destinationRoot: string,
  limits: ZipExtractionLimits,
  signal: AbortSignal,
): Promise<ZipExtractionResult> {
  throwIfCancelled(signal);
  if (
    !Number.isSafeInteger(limits.maxEntries) ||
    limits.maxEntries < 1 ||
    !Number.isSafeInteger(limits.maxExtractedBytes) ||
    limits.maxExtractedBytes < 1
  ) {
    throw new ZipExtractionError("LIMIT_EXCEEDED", "ZIP 解压限制配置无效。");
  }
  const maxEntryBytes = limits.maxEntryBytes ?? limits.maxExtractedBytes;
  let handle: FileHandle | undefined;
  try {
    handle = await open(archivePath, "r");
    const info = await handle.stat();
    if (!info.isFile() || info.size < 22) {
      throw new ZipExtractionError("INVALID_ARCHIVE", "安装包不是有效的 ZIP 文件。");
    }
    const tailLength = Math.min(info.size, 65_557);
    const tail = await readExact(handle, info.size - tailLength, tailLength);
    const directory = parseEndOfCentralDirectory(tail, info.size);
    if (directory.entries > limits.maxEntries || directory.entries === 0) {
      throw new ZipExtractionError("LIMIT_EXCEEDED", "ZIP 条目数量超出安装限制。");
    }
    const centralBuffer = await readExact(handle, directory.centralOffset, directory.centralBytes);
    const entries = parseCentralDirectory(centralBuffer, directory.entries);
    validateEntryPaths(entries);

    let extractedBytes = 0;
    let regularFiles = 0;
    let directories = 0;
    for (const entry of entries) {
      throwIfCancelled(signal);
      if (
        entry.uncompressedBytes > maxEntryBytes ||
        extractedBytes + entry.uncompressedBytes > limits.maxExtractedBytes
      ) {
        throw new ZipExtractionError("LIMIT_EXCEEDED", "ZIP 解压后大小超出安装限制。");
      }
      if (!entry.directory && entry.uncompressedBytes === 0 && entry.compressedBytes !== 0) {
        throw new ZipExtractionError("INVALID_ARCHIVE", "ZIP 空文件条目大小无效。");
      }
      if (
        entry.compressedBytes > 0 &&
        entry.uncompressedBytes / entry.compressedBytes > MAX_COMPRESSION_RATIO
      ) {
        throw new ZipExtractionError("LIMIT_EXCEEDED", "ZIP 压缩比异常，疑似数据炸弹。");
      }

      if (entry.localHeaderOffset + 30 > info.size) {
        throw new ZipExtractionError("INVALID_ARCHIVE", "ZIP 本地文件头位置无效。");
      }
      const localHeader = await readExact(handle, entry.localHeaderOffset, 30);
      if (localHeader.readUInt32LE(0) !== LOCAL_SIGNATURE) {
        throw new ZipExtractionError("INVALID_ARCHIVE", "ZIP 本地文件头损坏。");
      }
      const localFlags = localHeader.readUInt16LE(6);
      const localMethod = localHeader.readUInt16LE(8);
      const localCrc = localHeader.readUInt32LE(14);
      const localCompressed = localHeader.readUInt32LE(18);
      const localUncompressed = localHeader.readUInt32LE(22);
      const nameLength = localHeader.readUInt16LE(26);
      const extraLength = localHeader.readUInt16LE(28);
      const dataOffset = entry.localHeaderOffset + 30 + nameLength + extraLength;
      if (dataOffset + entry.compressedBytes > info.size) {
        throw new ZipExtractionError("INVALID_ARCHIVE", "ZIP 条目数据不完整。");
      }
      const localName = await readExact(handle, entry.localHeaderOffset + 30, nameLength);
      const usesDataDescriptor = (localFlags & 0x0008) !== 0;
      const localMayBeZero =
        usesDataDescriptor &&
        localCrc === 0 &&
        localCompressed === 0 &&
        localUncompressed === 0;
      if (
        !localName.equals(entry.rawName) ||
        (localFlags & 0x0001) !== 0 ||
        localMethod !== entry.method ||
        (!localMayBeZero &&
          (localCompressed !== entry.compressedBytes ||
            localUncompressed !== entry.uncompressedBytes ||
            (localCrc !== 0 && localCrc !== entry.crc32)))
      ) {
        throw new ZipExtractionError("INVALID_ARCHIVE", "ZIP 中央目录与本地文件头不一致。");
      }

      const target = safeDestination(destinationRoot, entry.name);
      if (entry.directory) {
        await mkdir(target, { recursive: true });
        directories += 1;
        continue;
      }
      await mkdir(dirname(target), { recursive: true });
      if (entry.compressedBytes === 0) {
        const empty = await open(target, "wx");
        await empty.close();
        if (entry.uncompressedBytes !== 0 || entry.crc32 !== 0) {
          await rm(target, { force: true }).catch(() => undefined);
          throw new ZipExtractionError("INTEGRITY_ERROR", "ZIP 空文件校验失败。");
        }
        regularFiles += 1;
        continue;
      }
      const checker = withCrcCheck(entry.crc32, entry.uncompressedBytes);
      const source = createReadStream(archivePath, {
        start: dataOffset,
        end: dataOffset + entry.compressedBytes - 1,
      });
      const output = createWriteStream(target, { flags: "wx" });
      try {
        if (entry.method === 8) {
          await pipeline(source, createInflateRaw(), checker.transform, output, { signal });
        } else {
          await pipeline(source, checker.transform, output, { signal });
        }
      } catch (error) {
        await rm(target, { force: true }).catch(() => undefined);
        if (signal.aborted) throw new ZipExtractionError("CANCELLED", "安装已取消。");
        throw error;
      }
      const checked = checker.result();
      if (checked.bytes !== entry.uncompressedBytes || checked.crc !== entry.crc32) {
        await rm(target, { force: true }).catch(() => undefined);
        throw new ZipExtractionError("INTEGRITY_ERROR", "ZIP 条目校验失败。");
      }
      extractedBytes += entry.uncompressedBytes;
      regularFiles += 1;
    }
    return {
      entries: entries.length,
      regularFiles,
      directories,
      extractedBytes,
    };
  } catch (error) {
    if (error instanceof ZipExtractionError) throw error;
    if (signal.aborted) throw new ZipExtractionError("CANCELLED", "安装已取消。");
    throw new ZipExtractionError("IO_ERROR", "读取 ZIP 安装包失败。", { cause: error });
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export async function archiveFileSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch (error) {
    throw new ZipExtractionError("IO_ERROR", "无法读取 ZIP 安装包。", { cause: error });
  }
}

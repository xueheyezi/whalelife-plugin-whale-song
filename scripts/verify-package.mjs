/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  collectRuntimeDependencyFiles,
  isRuntimeDependencyDirectory,
  isRuntimeDependencyFile,
  isRuntimeDependencyPath,
} from "./runtime-dependencies.ts";


const PLUGIN_ID = "whale-song";
const STABLE_VERSION = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
// Built-in voice weights are downloaded after an explicit user click and must not
// enter release packages. Keep a bounded envelope for source, assets and documentation.
const MAX_COMPRESSED_BYTES = 16 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 16 * 1024 * 1024;
const MAX_HEADER_BYTES = 2 * 1024 * 1024;
const MAX_ENTRY_BYTES = 8 * 1024 * 1024;
const MAX_FILE_COUNT = 10_000;

const PUBLISHABLE_ROOT_FILES = new Set([
  "LICENSE",
  "LICENSE-ADDITIONAL",
  "NOTICE.md",
  "README.md",
  "SECURITY.md",
  "THIRD_PARTY_NOTICES.md",
  "index.ts",
  "package.json",
  "plugin.yaml",
]);
const REQUIRED_ROOT_FILES = ["index.ts", "package.json", "plugin.yaml"];
const PUBLISHABLE_DIRECTORIES = new Set(["assets", "docs", "src", "web"]);
const ON_DEMAND_BUILTIN_VOICE_ASSETS = new Set([
  "assets/voices/dfy/model.pth",
  "assets/voices/dfy/voice.index",
]);
const REQUIRED_BUILTIN_VOICE_DOCUMENTS = [
  "assets/voices/dfy/LICENSE",
  "assets/voices/dfy/NOTICE.md",
  "assets/voices/dfy/README.md",
];
const PUBLISHABLE_ASSET_DIRECTORIES = new Set(["assets", "assets/voices", "assets/voices/dfy"]);
const PUBLISHABLE_ASSET_FILES = new Set(REQUIRED_BUILTIN_VOICE_DOCUMENTS);
const REQUIRED_ASSET_FILES = [...REQUIRED_BUILTIN_VOICE_DOCUMENTS];
const FORBIDDEN_DIRECTORY_NAMES = new Set([
  ".git",
  ".github",
  "__pycache__",
  "backups",
  "config",
  "data",
  "logs",
  "node_modules",
  "prototype",
  "scripts",
  "temp",
  "tests",
  "tmp",
  "types",
]);
const FORBIDDEN_BUNDLE_SUFFIXES = [".app", ".bundle", ".dsym", ".framework", ".xctest"];
const FORBIDDEN_FILE_NAMES = [
  /^\.env(?:\.|$)/i,
  /^agents\.md$/i,
  /^package-lock\.json$/i,
  /^(?:pnpm-lock\.yaml|yarn\.lock)$/i,
  /^state\.json$/i,
  /^tsconfig(?:\.[^.]+)?\.json$/i,
  /^(?:credentials?|cookies?|secrets?|tokens?)(?:\.(?:json|txt|ya?ml|sqlite3?|db))?$/i,
  /^(?:id_rsa|id_ecdsa|id_ed25519)$/i,
];
const FORBIDDEN_FILE_EXTENSIONS = [
  /\.(?:lrc|srt|vtt|wav|wave|mp2|mp3|mp4|flac|m4a|aac|ogg|opus|aiff?|alac|ape|amr|wma|webm|midi?)$/i,
  /\.(?:key|pem|pfx|p12|ppk|jks|kdbx|wlpkg\.gz)$/i,
  /\.(?:sqlite3?|db|log|map|tsbuildinfo|pyc|pyo)$/i,
  /\.(?:exe|dll|node|so(?:\.\d+)*|dylib|a|o|obj|lib|class|jar|wasm)$/i,
];
const TEXT_EXTENSIONS = /\.(?:[cm]?[jt]sx?|css|html?|json|md|py|svg|txt|ya?ml)$/i;
const PRIVATE_KEY = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/;
const WINDOWS_DRIVE_PATH = /(?<![A-Za-z0-9_])([A-Za-z]):[\\/]+([^\r\n"'`<>|]+)/g;
const UNIX_PRIVATE_PATH =
  /(?<![A-Za-z0-9._:-])\/(?:home|Users|root)\/[A-Za-z0-9._-]+(?:\/[^\s"'`<>|]*)?/g;
const QUOTED_WINDOWS_PATH = /(["'`])([A-Za-z]:[\\/][^"'`<>|\r\n]+)\1/g;
const LEGACY_PRIVATE_PATH =
  /大肥鱼2|codex项目|dania-rvc|\bdania_e\d+\b|(?<![A-Za-z0-9])AI-Song|qq-voice(?:[\\/]|$)/gi;
const SECRET_PATTERNS = [
  ["GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{30,})\b/],
  ["AWS access key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["Slack token", /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["OpenAI-style key", /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{24,}\b/],
];

function usage() {
  return [
    "用法：node scripts/verify-package.mjs <包文件> [选项]",
    "",
    "选项：",
    "  --file <包文件>       等价于位置参数",
    "  --dist <发行目录>     要求包内文件集合、大小和 SHA-256 与 dist 完全一致",
    "  --root <插件仓>       要求包与源码白名单目录完全一致",
    "  --id <插件 ID>        默认 whale-song",
    "  --version <版本号>    核对包内声明版本",
  ].join("\n");
}

function parseArgs(argv) {
  let file = "";
  let dist = "";
  let root = "";
  let id = PLUGIN_ID;
  let idSeen = false;
  let version = "";
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (item === "--help" || item === "-h") return { help: true };
    if (item.startsWith("--")) {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error(`参数 ${item} 缺少值`);
      if (item === "--file") {
        if (file) throw new Error("包文件只能指定一次");
        file = resolve(value);
      } else if (item === "--dist") {
        if (dist) throw new Error("参数 --dist 只能指定一次");
        dist = resolve(value);
      } else if (item === "--root") {
        if (root) throw new Error("参数 --root 只能指定一次");
        root = resolve(value);
      } else if (item === "--id") {
        if (idSeen) throw new Error("参数 --id 只能指定一次");
        idSeen = true;
        id = value;
      } else if (item === "--version") {
        if (version) throw new Error("参数 --version 只能指定一次");
        version = value;
      } else {
        throw new Error(`未知参数：${item}`);
      }
      index += 1;
      continue;
    }
    if (file) throw new Error(`多余的包文件参数：${item}`);
    file = resolve(item);
  }
  if (!file) throw new Error("缺少待校验的发行包文件");
  if (!/^[a-z][a-z0-9-]*$/.test(id)) throw new Error(`插件 ID 无效：${id}`);
  if (version && !STABLE_VERSION.test(version)) throw new Error(`期望版本号无效：${version}`);
  if (dist && root) throw new Error("--dist 与 --root 只能选择一个");
  return { help: false, file, dist, root, id, version };
}

function yamlScalar(text, key) {
  const match = new RegExp(`^${key}:[ \\t]*(.*?)[ \\t]*$`, "m").exec(text);
  if (!match) return undefined;
  const raw = match[1].trim();
  if (!raw) return "";
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error(`plugin.yaml 的 ${key} 引号格式无效`);
    }
  }
  if (raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1).replaceAll("''", "'");
  return raw.replace(/\s+#.*$/, "").trim();
}

function parsePluginManifest(text) {
  const id = yamlScalar(text, "id") ?? "";
  const name = yamlScalar(text, "name") ?? "";
  const description = yamlScalar(text, "description") ?? "";
  const version = yamlScalar(text, "version") ?? "";
  if (!/^[a-z][a-z0-9-]*$/.test(id)) throw new Error(`plugin.yaml 的 ID 无效：${id || "(空)"}`);
  if (!name.trim()) throw new Error("plugin.yaml 缺少插件名称");
  if (!description.trim()) throw new Error("plugin.yaml 缺少插件说明");
  if (!STABLE_VERSION.test(version)) throw new Error(`plugin.yaml 的版本号无效：${version || "(空)"}`);
  return { id, name, description, version };
}

function assertPublishablePath(path, allowDirectory = false) {
  if (!path || path.length > 512) throw new Error(`发行包路径无效：${path || "(空)"}`);
  if (/[\u0000-\u001f\u007f]/.test(path) || path.includes("\\")) {
    throw new Error(`发行包路径包含无效字符：${path}`);
  }
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) {
    throw new Error(`发行包路径必须是相对路径：${path}`);
  }
  const parts = path.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || part.startsWith("."))) {
    throw new Error(`发行包路径不安全或包含隐藏段：${path}`);
  }
  if (isRuntimeDependencyPath(path)) {
    const allowed = allowDirectory
      ? isRuntimeDependencyDirectory(path)
      : isRuntimeDependencyFile(path);
    if (!allowed) throw new Error(`运行依赖不在发行白名单内：${path}`);
    return;
  }
  if (path === "docs/agents" || path.startsWith("docs/agents/")) {
    throw new Error(`发行包包含禁止文档目录：${path}`);
  }
  if (parts[0] === "assets") {
    if (ON_DEMAND_BUILTIN_VOICE_ASSETS.has(path)) {
      throw new Error(`发行包不得包含按需下载的内置音色权重：${path}`);
    }
    const allowedAssetDirectory = allowDirectory && PUBLISHABLE_ASSET_DIRECTORIES.has(path);
    const allowedAssetFile = !allowDirectory && PUBLISHABLE_ASSET_FILES.has(path);
    if (!allowedAssetDirectory && !allowedAssetFile) {
      throw new Error(`发行包资源不在资产白名单内：${path}`);
    }
  }
  const blockedDirectory = parts.find((part) => FORBIDDEN_DIRECTORY_NAMES.has(part.toLowerCase()));
  if (blockedDirectory) throw new Error(`发行包包含禁止目录 ${blockedDirectory}：${path}`);
  const bundleDirectory = parts.find((part) =>
    FORBIDDEN_BUNDLE_SUFFIXES.some((suffix) => part.toLowerCase().endsWith(suffix))
  );
  if (bundleDirectory) throw new Error(`发行包包含原生应用包：${path}`);
  const name = parts.at(-1) ?? "";
  if (FORBIDDEN_FILE_NAMES.some((pattern) => pattern.test(name))) {
    throw new Error(`发行包包含禁止文件：${path}`);
  }
  if (FORBIDDEN_FILE_EXTENSIONS.some((pattern) => pattern.test(name))) {
    throw new Error(`发行包包含禁止文件类型：${path}`);
  }
  const allowedRootFile = parts.length === 1 && PUBLISHABLE_ROOT_FILES.has(path);
  const allowedDirectoryFile = parts.length >= 2 && PUBLISHABLE_DIRECTORIES.has(parts[0]);
  const allowedTopDirectory = allowDirectory && parts.length === 1 && PUBLISHABLE_DIRECTORIES.has(path);
  if (!allowedRootFile && !allowedDirectoryFile && !allowedTopDirectory) {
    throw new Error(`发行包包含白名单之外的文件：${path}`);
  }
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function binaryKind(bytes) {
  if (bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) return "PE/MZ";
  if (bytes.length >= 4 && bytes.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) return "ELF";
  if (bytes.length >= 4) {
    const magic = bytes.readUInt32BE(0);
    if ([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe].includes(magic)) return "Mach-O";
  }
  if (bytes.length >= 4 && bytes.subarray(0, 4).equals(Buffer.from([0x00, 0x61, 0x73, 0x6d]))) {
    return "WebAssembly";
  }
  return "";
}

function isAllowedSystemWindowsPath(path) {
  const normalized = path.replaceAll("/", "\\");
  return /^C:\\+(?:Windows|Program Files|Program Files \(x86\))(?:\\|$)/i.test(normalized);
}

function looksLikeRegexFragment(path) {
  return /^(?:[a-z]|\\[bdsSwW])[*+?]/.test(path) ||
    /\\[bdsSwW]/.test(path) ||
    /[*?()[\]{}]/.test(path);
}

function lineNumber(text, offset) {
  let line = 1;
  for (let index = 0; index < offset; index += 1) {
    if (text.charCodeAt(index) === 10) line += 1;
  }
  return line;
}

function scanContent(path, bytes) {
  const issues = [];
  const runtimeDependency = isRuntimeDependencyPath(path);
  const native = binaryKind(bytes);
  if (native) {
    issues.push(`${path}：包含原生二进制（${native}）`);
    return issues;
  }

  const name = path.split("/").at(-1) ?? "";
  const textLike = !name.includes(".") || TEXT_EXTENSIONS.test(name);
  if (textLike && bytes.includes(0)) {
    issues.push(`${path}：文本文件包含 NUL 字节`);
    return issues;
  }
  if (!textLike && bytes.includes(0)) return issues;
  const text = bytes.toString("utf8");

  if (!runtimeDependency) {
    WINDOWS_DRIVE_PATH.lastIndex = 0;
    for (const match of text.matchAll(WINDOWS_DRIVE_PATH)) {
      const tail = match[2].trimEnd();
      if (looksLikeRegexFragment(tail)) continue;
      const absolute = `${match[1].toUpperCase()}:\\${tail}`;
      if (isAllowedSystemWindowsPath(absolute)) continue;
      issues.push(`${path}:${lineNumber(text, match.index)}：包含本机绝对 Windows 路径`);
    }

    QUOTED_WINDOWS_PATH.lastIndex = 0;
    for (const match of text.matchAll(QUOTED_WINDOWS_PATH)) {
      const absolute = match[2].trim();
      if (looksLikeRegexFragment(absolute.slice(3))) continue;
      if (isAllowedSystemWindowsPath(absolute)) continue;
      const message = `${path}:${lineNumber(text, match.index)}：包含本机绝对 Windows 路径`;
      if (!issues.includes(message)) issues.push(message);
    }

    UNIX_PRIVATE_PATH.lastIndex = 0;
    for (const match of text.matchAll(UNIX_PRIVATE_PATH)) {
      issues.push(`${path}:${lineNumber(text, match.index)}：包含本机用户目录路径`);
    }
  }

  const privateKey = PRIVATE_KEY.exec(text);
  if (privateKey) issues.push(`${path}:${lineNumber(text, privateKey.index)}：包含私钥标记`);
  if (!runtimeDependency) {
    LEGACY_PRIVATE_PATH.lastIndex = 0;
    for (const match of text.matchAll(LEGACY_PRIVATE_PATH)) {
      issues.push(`${path}:${lineNumber(text, match.index)}：包含旧版或私人路径标识`);
    }
  }
  for (const [label, pattern] of SECRET_PATTERNS) {
    const match = pattern.exec(text);
    if (match) issues.push(`${path}:${lineNumber(text, match.index)}：包含疑似 ${label}`);
  }
  return issues;
}

async function ordinaryFile(base, path) {
  const target = join(base, ...path.split("/"));
  const info = await lstat(target);
  if (info.isSymbolicLink()) throw new Error(`对照目录含符号链接：${path}`);
  if (!info.isFile()) throw new Error(`对照目录缺少普通文件：${path}`);
  return { path, target, size: info.size };
}

async function collectTree(base, sourceWhitelist) {
  const baseStat = await lstat(base);
  if (baseStat.isSymbolicLink()) throw new Error(`对照目录本身是符号链接：${base}`);
  if (!baseStat.isDirectory()) throw new Error(`对照路径不是目录：${base}`);

  const files = [];
  const seen = new Map();
  function reserve(path) {
    const lowercase = path.toLowerCase();
    if (seen.has(lowercase)) {
      throw new Error(`对照目录包含仅大小写不同的重复路径：${seen.get(lowercase)} / ${path}`);
    }
    seen.set(lowercase, path);
  }

  async function visit(root, relativeDirectory) {
    const absoluteDirectory = join(root, ...relativeDirectory.split("/"));
    const entries = await readdir(absoluteDirectory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name, "en"));
    for (const entry of entries) {
      const path = `${relativeDirectory}/${entry.name}`;
      if (sourceWhitelist && path === "docs/agents") continue;
      const target = join(root, ...path.split("/"));
      const info = await lstat(target);
      if (info.isSymbolicLink()) throw new Error(`对照目录含符号链接：${path}`);
      if (sourceWhitelist && !info.isDirectory() && ON_DEMAND_BUILTIN_VOICE_ASSETS.has(path)) continue;
      assertPublishablePath(path, info.isDirectory());
      reserve(path);
      if (info.isDirectory()) {
        await visit(root, path);
      } else if (info.isFile()) {
        files.push({ path, target, size: info.size });
      } else {
        throw new Error(`对照目录含特殊文件：${path}`);
      }
    }
  }

  if (sourceWhitelist) {
    for (const path of PUBLISHABLE_ROOT_FILES) {
      assertPublishablePath(path);
      const file = await ordinaryFile(base, path);
      reserve(path);
      files.push(file);
    }
    for (const directory of PUBLISHABLE_DIRECTORIES) {
      const topStat = await lstat(join(base, directory));
      if (topStat.isSymbolicLink()) throw new Error(`对照源码目录是符号链接：${directory}`);
      if (!topStat.isDirectory()) throw new Error(`对照源码缺少目录：${directory}`);
      assertPublishablePath(directory, true);
      reserve(directory);
      await visit(base, directory);
    }
    for (const file of await collectRuntimeDependencyFiles(base)) {
      assertPublishablePath(file.path);
      reserve(file.path);
      files.push(file);
    }
  } else {
    const entries = await readdir(base, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name, "en"));
    for (const entry of entries) {
      const path = entry.name;
      const target = join(base, path);
      const info = await lstat(target);
      if (info.isSymbolicLink()) throw new Error(`对照目录含符号链接：${path}`);
      assertPublishablePath(path, info.isDirectory());
      reserve(path);
      if (info.isDirectory()) await visit(base, path);
      else if (info.isFile()) files.push({ path, target, size: info.size });
      else throw new Error(`对照目录含特殊文件：${path}`);
    }
  }
  files.sort((left, right) => left.path.localeCompare(right.path, "en"));
  return files;
}

async function computeExpected(files) {
  const records = new Map();
  let totalBytes = 0;
  for (const file of files) {
    const bytes = await readFile(file.target);
    const size = bytes.byteLength;
    if (size !== file.size) throw new Error(`读取对照文件期间大小变化：${file.path}`);
    const digest = sha256(bytes);
    records.set(file.path, { path: file.path, size, sha256: digest });
    totalBytes += size;
  }
  return { records, totalBytes };
}

function validatePackageEntries(entries) {
  if (!Array.isArray(entries) || entries.length === 0) throw new Error("发行包清单没有文件条目");
  if (entries.length > MAX_FILE_COUNT) throw new Error(`发行包文件数量超过上限 ${MAX_FILE_COUNT}`);
  const normalized = [];
  const seen = new Map();
  let declaredBytes = 0;
  for (const value of entries) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("发行包清单包含无效文件条目");
    }
    const entry = value;
    if (
      typeof entry.path !== "string" ||
      typeof entry.size !== "number" ||
      !Number.isSafeInteger(entry.size) ||
      entry.size < 0 ||
      entry.size > MAX_ENTRY_BYTES ||
      typeof entry.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(entry.sha256)
    ) {
      throw new Error("发行包清单的文件路径、大小或 SHA-256 无效");
    }
    assertPublishablePath(entry.path);
    const lowercase = entry.path.toLowerCase();
    if (seen.has(lowercase)) {
      throw new Error(`发行包清单包含重复路径：${seen.get(lowercase)} / ${entry.path}`);
    }
    seen.set(lowercase, entry.path);
    declaredBytes += entry.size;
    if (!Number.isSafeInteger(declaredBytes) || declaredBytes > MAX_UNCOMPRESSED_BYTES) {
      throw new Error(`发行包声明内容超过上限 ${MAX_UNCOMPRESSED_BYTES} 字节`);
    }
    normalized.push({ path: entry.path, size: entry.size, sha256: entry.sha256 });
  }
  const missing = [...REQUIRED_ROOT_FILES, ...REQUIRED_ASSET_FILES].filter(
    (path) => !seen.has(path.toLowerCase()),
  );
  if (missing.length) throw new Error(`发行包缺少必要文件：${missing.join("、")}`);
  return normalized;
}

async function verifyPackage(args) {
  let fileStat;
  try {
    fileStat = await lstat(args.file);
  } catch (error) {
    if (error?.code === "ENOENT") throw new Error(`发行包不存在：${args.file}`);
    throw error;
  }
  if (fileStat.isSymbolicLink()) throw new Error(`发行包本身是符号链接：${args.file}`);
  if (!fileStat.isFile()) throw new Error(`发行包不是普通文件：${args.file}`);
  if (fileStat.size < 1) throw new Error("发行包为空");
  if (fileStat.size > MAX_COMPRESSED_BYTES) {
    throw new Error(`压缩包大小 ${fileStat.size} 超过上限 ${MAX_COMPRESSED_BYTES} 字节`);
  }

  const compressed = await readFile(args.file);
  if (compressed.byteLength !== fileStat.size) throw new Error("读取发行包期间文件大小发生变化");
  let raw;
  try {
    raw = gunzipSync(compressed, { maxOutputLength: MAX_UNCOMPRESSED_BYTES });
  } catch (error) {
    throw new Error(`发行包无法解压或解压后超过安全上限：${error instanceof Error ? error.message : String(error)}`);
  }
  if (raw.byteLength > MAX_UNCOMPRESSED_BYTES) {
    throw new Error(`解压内容 ${raw.byteLength} 字节超过上限 ${MAX_UNCOMPRESSED_BYTES} 字节`);
  }

  const breakAt = raw.indexOf(10);
  if (breakAt < 1) throw new Error("发行包没有 JSON 清单行");
  if (breakAt > MAX_HEADER_BYTES) throw new Error(`发行包清单 ${breakAt} 字节超过上限 ${MAX_HEADER_BYTES}`);
  let header;
  try {
    header = JSON.parse(raw.subarray(0, breakAt).toString("utf8"));
  } catch {
    throw new Error("发行包清单不是有效的 JSON");
  }
  if (!header || typeof header !== "object" || Array.isArray(header)) {
    throw new Error("发行包清单格式无效");
  }
  if (header.format !== 1) throw new Error(`发行包清单 format 不是 1：${String(header.format)}`);
  const declared = validatePackageEntries(header.files);

  const issues = [];
  let at = breakAt + 1;
  let payloadBytes = 0;
  const actual = new Map();
  for (const entry of declared) {
    if (at + entry.size > raw.byteLength) {
      issues.push(`文件被截断：${entry.path}`);
      at = raw.byteLength;
      break;
    }
    const bytes = raw.subarray(at, at + entry.size);
    at += entry.size;
    payloadBytes += bytes.byteLength;
    const actualHash = sha256(bytes);
    if (actualHash !== entry.sha256) issues.push(`SHA-256 不符：${entry.path}`);
    issues.push(...scanContent(entry.path, bytes));
    actual.set(entry.path, { path: entry.path, size: bytes.byteLength, sha256: actualHash, bytes });
  }
  if (at !== raw.byteLength) issues.push(`清单之后有多余字节：${raw.byteLength - at}`);
  for (const path of ON_DEMAND_BUILTIN_VOICE_ASSETS) {
    if (actual.has(path)) {
      issues.push(`发行包不得包含按需下载的内置音色权重：${path}`);
    }
  }

  const manifestEntry = actual.get("plugin.yaml");
  const packageEntry = actual.get("package.json");
  let manifest;
  let packageJson;
  if (!manifestEntry) {
    issues.push("发行包缺少可读取的 plugin.yaml");
  } else {
    try {
      manifest = parsePluginManifest(manifestEntry.bytes.toString("utf8"));
      if (manifest.id !== args.id) {
        issues.push(`plugin.yaml 的 ID 是 ${manifest.id}，期望 ${args.id}`);
      }
      if (args.version && manifest.version !== args.version) {
        issues.push(`plugin.yaml 的版本是 ${manifest.version}，期望 ${args.version}`);
      }
    } catch (error) {
      issues.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (!packageEntry) {
    issues.push("发行包缺少可读取的 package.json");
  } else {
    try {
      packageJson = JSON.parse(packageEntry.bytes.toString("utf8"));
      if (!packageJson || typeof packageJson !== "object" || Array.isArray(packageJson)) {
        throw new Error("package.json 格式无效");
      }
      if (packageJson.name !== `whalelife-plugin-${args.id}`) {
        issues.push(
          `package.json 的 name 是 ${String(packageJson.name)}，期望 whalelife-plugin-${args.id}`,
        );
      }
      if (!STABLE_VERSION.test(String(packageJson.version ?? ""))) {
        issues.push(`package.json 的版本号无效：${String(packageJson.version ?? "(空)")}`);
      } else if (manifest && packageJson.version !== manifest.version) {
        issues.push(
          `package.json 版本 ${String(packageJson.version)} 与 plugin.yaml 版本 ${manifest.version} 不一致`,
        );
      }
    } catch (error) {
      issues.push(error instanceof Error ? error.message : String(error));
    }
  }

  let verifiedAgainst = "release-whitelist";
  if (args.dist || args.root) {
    const base = args.dist || args.root;
    const sourceWhitelist = Boolean(args.root);
    verifiedAgainst = sourceWhitelist ? "source-tree" : "dist";
    const expectedFiles = await collectTree(base, sourceWhitelist);
    const expected = await computeExpected(expectedFiles);
    const expectedPaths = [...expected.records.keys()];
    const actualPaths = [...actual.keys()];
    const expectedSet = new Set(expectedPaths);
    const actualSet = new Set(actualPaths);
    const missing = expectedPaths.filter((path) => !actualSet.has(path));
    const unexpected = actualPaths.filter((path) => !expectedSet.has(path));
    if (missing.length) issues.push(`发行包缺少对照文件：${missing.join("、")}`);
    if (unexpected.length) issues.push(`发行包多出对照目录之外的文件：${unexpected.join("、")}`);
    for (const path of expectedPaths) {
      const wanted = expected.records.get(path);
      const got = actual.get(path);
      if (!wanted || !got) continue;
      if (wanted.size !== got.size) {
        const message = `${path}：包内大小 ${got.size} 与对照大小 ${wanted.size} 不一致`;
        if (!issues.includes(message)) issues.push(message);
      } else if (wanted.sha256 !== got.sha256) {
        const message = `${path}：包内 SHA-256 与对照不一致`;
        if (!issues.includes(message)) issues.push(message);
      }
    }
    for (const path of ON_DEMAND_BUILTIN_VOICE_ASSETS) {
      if (expected.records.has(path)) {
        issues.push(`对照目录不得包含按需下载的内置音色权重：${path}`);
      }
      if (actual.has(path)) {
        issues.push(`发行包不得包含按需下载的内置音色权重：${path}`);
      }
    }
  }
  if (issues.length) throw new Error(`发行包校验失败：\n- ${issues.join("\n- ")}`);

  return {
    ok: true,
    id: manifest.id,
    version: manifest.version,
    file: args.file,
    compressedBytes: compressed.byteLength,
    compressedSha256: sha256(compressed),
    fileCount: actual.size,
    payloadBytes,
    verifiedAgainst,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return;
  }
  console.log(JSON.stringify(await verifyPackage(args), null, 2));
}

try {
  await main();
} catch (error) {
  console.error(`发行包校验失败：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}

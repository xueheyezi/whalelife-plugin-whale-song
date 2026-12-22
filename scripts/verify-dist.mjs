/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  collectRuntimeDependencyFiles,
  isRuntimeDependencyDirectory,
  isRuntimeDependencyFile,
  isRuntimeDependencyPath,
} from "./runtime-dependencies.ts";


const PLUGIN_ID = "whale-song";
const PACKAGE_NAME = `whalelife-plugin-${PLUGIN_ID}`;
const STABLE_VERSION = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const DEFAULT_ROOT = resolve(fileURLToPath(new URL("../", import.meta.url)));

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
    "用法：node scripts/verify-dist.mjs [--root <插件仓>] [--dist <发行目录>] [--id <插件 ID>]",
    "",
    "独立核对源码白名单、dist 文件集合、内容哈希、插件元数据与发行安全规则。",
  ].join("\n");
}

function parseArgs(argv) {
  let root = DEFAULT_ROOT;
  let dist = "";
  let id = PLUGIN_ID;
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (item === "--help" || item === "-h") return { help: true };
    if (item === "--root" || item === "--dist" || item === "--id") {
      if (seen.has(item)) throw new Error(`参数 ${item} 只能指定一次`);
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error(`参数 ${item} 缺少值`);
      seen.add(item);
      if (item === "--root") root = resolve(value);
      else if (item === "--dist") dist = resolve(value);
      else id = value;
      index += 1;
      continue;
    }
    throw new Error(`未知参数：${item}`);
  }
  if (!/^[a-z][a-z0-9-]*$/.test(id)) throw new Error(`插件 ID 无效：${id}`);
  return { help: false, root, dist: dist || join(root, "dist"), id };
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
  if (!path || path.length > 512) throw new Error(`发行路径无效：${path || "(空)"}`);
  if (/[\u0000-\u001f\u007f]/.test(path) || path.includes("\\")) {
    throw new Error(`发行路径包含无效字符：${path}`);
  }
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) {
    throw new Error(`发行路径必须是相对路径：${path}`);
  }
  const parts = path.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || part.startsWith("."))) {
    throw new Error(`发行路径不安全或包含隐藏段：${path}`);
  }
  if (isRuntimeDependencyPath(path)) {
    const allowed = allowDirectory
      ? isRuntimeDependencyDirectory(path)
      : isRuntimeDependencyFile(path);
    if (!allowed) throw new Error(`运行依赖不在发行白名单内：${path}`);
    return;
  }
  if (path === "docs/agents" || path.startsWith("docs/agents/")) {
    throw new Error(`发行目录包含禁止文档目录：${path}`);
  }
  if (parts[0] === "assets") {
    if (ON_DEMAND_BUILTIN_VOICE_ASSETS.has(path)) {
      throw new Error(`发行目录不得包含按需下载的内置音色权重：${path}`);
    }
    const allowedAssetDirectory = allowDirectory && PUBLISHABLE_ASSET_DIRECTORIES.has(path);
    const allowedAssetFile = !allowDirectory && PUBLISHABLE_ASSET_FILES.has(path);
    if (!allowedAssetDirectory && !allowedAssetFile) {
      throw new Error(`发行目录资源不在资产白名单内：${path}`);
    }
  }
  const blockedDirectory = parts.find((part) => FORBIDDEN_DIRECTORY_NAMES.has(part.toLowerCase()));
  if (blockedDirectory) throw new Error(`发行目录包含禁止目录 ${blockedDirectory}：${path}`);
  const bundleDirectory = parts.find((part) =>
    FORBIDDEN_BUNDLE_SUFFIXES.some((suffix) => part.toLowerCase().endsWith(suffix))
  );
  if (bundleDirectory) throw new Error(`发行目录包含原生应用包：${path}`);
  const name = parts.at(-1) ?? "";
  if (FORBIDDEN_FILE_NAMES.some((pattern) => pattern.test(name))) {
    throw new Error(`发行目录包含禁止文件：${path}`);
  }
  if (FORBIDDEN_FILE_EXTENSIONS.some((pattern) => pattern.test(name))) {
    throw new Error(`发行目录包含禁止文件类型：${path}`);
  }
  const allowedRootFile = parts.length === 1 && PUBLISHABLE_ROOT_FILES.has(path);
  const allowedDirectoryFile = parts.length >= 2 && PUBLISHABLE_DIRECTORIES.has(parts[0]);
  const allowedTopDirectory = allowDirectory && parts.length === 1 && PUBLISHABLE_DIRECTORIES.has(path);
  if (!allowedRootFile && !allowedDirectoryFile && !allowedTopDirectory) {
    throw new Error(`发行目录包含白名单之外的文件：${path}`);
  }
}

async function ordinaryFile(root, path) {
  const target = join(root, ...path.split("/"));
  const info = await lstat(target);
  if (info.isSymbolicLink()) throw new Error(`发行目录含符号链接：${path}`);
  if (!info.isFile()) throw new Error(`发行目录缺少普通文件：${path}`);
  return { path, target, size: info.size };
}

async function walkExpectedSource(root) {
  const files = [];
  const seen = new Map();
  for (const path of PUBLISHABLE_ROOT_FILES) {
    assertPublishablePath(path);
    const file = await ordinaryFile(root, path);
    files.push(file);
    seen.set(path.toLowerCase(), path);
  }

  async function visitDirectory(topLevel) {
    const topPath = join(root, topLevel);
    const topStat = await lstat(topPath);
    if (topStat.isSymbolicLink()) throw new Error(`发行源码目录是符号链接：${topLevel}`);
    if (!topStat.isDirectory()) throw new Error(`缺少发行源码目录：${topLevel}`);

    async function visit(relativeDirectory) {
      const absoluteDirectory = join(root, ...relativeDirectory.split("/"));
      const entries = await readdir(absoluteDirectory, { withFileTypes: true });
      entries.sort((left, right) => left.name.localeCompare(right.name, "en"));
      for (const entry of entries) {
        const path = `${relativeDirectory}/${entry.name}`;
        if (path === "docs/agents") continue;
        const lowercase = path.toLowerCase();
        if (seen.has(lowercase)) throw new Error(`发行源码包含仅大小写不同的重复路径：${seen.get(lowercase)} / ${path}`);
        seen.set(lowercase, path);
        const target = join(root, ...path.split("/"));
        const info = await lstat(target);
        if (info.isSymbolicLink()) throw new Error(`发行源码含符号链接：${path}`);
        if (!info.isDirectory() && ON_DEMAND_BUILTIN_VOICE_ASSETS.has(path)) continue;
        assertPublishablePath(path, info.isDirectory());
        if (info.isDirectory()) {
          await visit(path);
        } else if (info.isFile()) {
          files.push({ path, target, size: info.size });
        } else {
          throw new Error(`发行源码含特殊文件：${path}`);
        }
      }
    }

    await visit(topLevel);
  }

  for (const directory of PUBLISHABLE_DIRECTORIES) await visitDirectory(directory);
  for (const file of await collectRuntimeDependencyFiles(root)) {
    const lowercase = file.path.toLowerCase();
    if (seen.has(lowercase)) throw new Error(`发行源码包含重复路径：${seen.get(lowercase)} / ${file.path}`);
    seen.set(lowercase, file.path);
    files.push(file);
  }
  const paths = new Set(files.map((file) => file.path));
  for (const path of REQUIRED_BUILTIN_VOICE_DOCUMENTS) {
    if (!paths.has(path)) throw new Error(`缺少内置音色许可或说明：${path}`);
  }
  for (const path of ON_DEMAND_BUILTIN_VOICE_ASSETS) {
    if (paths.has(path)) throw new Error(`发行源码权重不得进入发行目录：${path}`);
  }
  files.sort((left, right) => left.path.localeCompare(right.path, "en"));
  return files;
}

async function walkDistribution(dist) {
  let rootStat;
  try {
    rootStat = await lstat(dist);
  } catch (error) {
    if (error?.code === "ENOENT") throw new Error(`发行目录不存在：${dist}`);
    throw error;
  }
  if (rootStat.isSymbolicLink()) throw new Error(`发行目录本身是符号链接：${dist}`);
  if (!rootStat.isDirectory()) throw new Error(`发行路径不是目录：${dist}`);

  const files = [];
  const seen = new Map();
  async function visit(relativeDirectory) {
    const absoluteDirectory = relativeDirectory ? join(dist, ...relativeDirectory.split("/")) : dist;
    const entries = await readdir(absoluteDirectory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name, "en"));
    for (const entry of entries) {
      const path = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      const lowercase = path.toLowerCase();
      if (seen.has(lowercase)) {
        throw new Error(`发行目录包含仅大小写不同的重复路径：${seen.get(lowercase)} / ${path}`);
      }
      seen.set(lowercase, path);
      const target = join(dist, ...path.split("/"));
      const info = await lstat(target);
      if (info.isSymbolicLink()) throw new Error(`发行目录含符号链接：${path}`);
      assertPublishablePath(path, info.isDirectory());
      if (info.isDirectory()) {
        await visit(path);
      } else if (info.isFile()) {
        files.push({ path, target, size: info.size });
      } else {
        throw new Error(`发行目录含特殊文件：${path}`);
      }
    }
  }

  await visit("");
  files.sort((left, right) => left.path.localeCompare(right.path, "en"));
  return files;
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

    for (const match of text.matchAll(QUOTED_WINDOWS_PATH)) {
      const absolute = match[2].trim();
      if (looksLikeRegexFragment(absolute.slice(3))) continue;
      if (isAllowedSystemWindowsPath(absolute)) continue;
      const message = `${path}:${lineNumber(text, match.index)}：包含本机绝对 Windows 路径`;
      if (!issues.includes(message)) issues.push(message);
    }

    for (const match of text.matchAll(UNIX_PRIVATE_PATH)) {
      issues.push(`${path}:${lineNumber(text, match.index)}：包含本机用户目录路径`);
    }
  }

  if (PRIVATE_KEY.test(text)) {
    const match = PRIVATE_KEY.exec(text);
    issues.push(`${path}:${lineNumber(text, match?.index ?? 0)}：包含私钥标记`);
  }
  if (!runtimeDependency) {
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

async function readProjectMetadata(root) {
  const manifestText = await readFile(join(root, "plugin.yaml"), "utf8");
  const manifest = parsePluginManifest(manifestText);
  let packageJson;
  try {
    packageJson = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  } catch {
    throw new Error("package.json 不是有效的 JSON");
  }
  if (!packageJson || typeof packageJson !== "object" || Array.isArray(packageJson)) {
    throw new Error("package.json 格式无效");
  }
  return { manifest, packageJson };
}

function assertMetadata(manifest, packageJson, expectedId) {
  if (manifest.id !== expectedId) {
    throw new Error(`plugin.yaml 的 ID 是 ${manifest.id}，期望 ${expectedId}`);
  }
  if (packageJson.name !== `whalelife-plugin-${expectedId}`) {
    throw new Error(
      `package.json 的 name 是 ${String(packageJson.name)}，期望 whalelife-plugin-${expectedId}`,
    );
  }
  if (!STABLE_VERSION.test(String(packageJson.version ?? ""))) {
    throw new Error(`package.json 的版本号无效：${String(packageJson.version ?? "(空)")}`);
  }
  if (packageJson.version !== manifest.version) {
    throw new Error(
      `package.json 版本 ${String(packageJson.version)} 与 plugin.yaml 版本 ${manifest.version} 不一致`,
    );
  }
}

async function describeFiles(files) {
  const entries = [];
  let totalBytes = 0;
  for (const file of files) {
    const bytes = await readFile(file.target);
    const size = bytes.byteLength;
    if (size !== file.size) {
      throw new Error(`校验期间文件大小发生变化：${file.path}`);
    }
    const digest = sha256(bytes);
    entries.push({ path: file.path, size, sha256: digest, bytes });
    totalBytes += size;
  }
  return { entries, totalBytes };
}

async function verifyDistribution(root, dist, expectedId) {
  const sourceMetadata = await readProjectMetadata(root);
  assertMetadata(sourceMetadata.manifest, sourceMetadata.packageJson, expectedId);
  const expectedFiles = await walkExpectedSource(root);
  const actualFiles = await walkDistribution(dist);
  const expectedPaths = expectedFiles.map((file) => file.path);
  const actualPaths = actualFiles.map((file) => file.path);
  const expectedSet = new Set(expectedPaths);
  const actualSet = new Set(actualPaths);
  const missing = expectedPaths.filter((path) => !actualSet.has(path));
  const unexpected = actualPaths.filter((path) => !expectedSet.has(path));
  if (missing.length || unexpected.length) {
    const details = [];
    if (missing.length) details.push(`缺少文件：${missing.join("、")}`);
    if (unexpected.length) details.push(`多出文件：${unexpected.join("、")}`);
    throw new Error(`发行目录与白名单不一致：\n- ${details.join("\n- ")}`);
  }

  const expected = await describeFiles(expectedFiles);
  const actual = await describeFiles(actualFiles);
  const issues = [];
  for (const entry of actual.entries) {
    if (entry.bytes) issues.push(...scanContent(entry.path, entry.bytes));
  }
  for (const [label, collection] of [["源码", expected], ["dist", actual]]) {
    const byPath = new Map(collection.entries.map((entry) => [entry.path, entry]));
    for (const path of ON_DEMAND_BUILTIN_VOICE_ASSETS) {
      if (byPath.has(path)) issues.push(`${label}不得包含按需下载的内置音色权重：${path}`);
    }
  }
  const expectedByPath = new Map(expected.entries.map((entry) => [entry.path, entry]));
  for (const entry of actual.entries) {
    const source = expectedByPath.get(entry.path);
    if (!source) continue;
    if (source.size !== entry.size) {
      issues.push(`${entry.path}：dist 大小 ${entry.size} 与源码大小 ${source.size} 不一致`);
    } else if (source.sha256 !== entry.sha256) {
      issues.push(`${entry.path}：dist 内容哈希与源码不一致`);
    }
  }

  let distPackageJson;
  try {
    distPackageJson = JSON.parse(
      actual.entries.find((entry) => entry.path === "package.json")?.bytes?.toString("utf8") ?? "",
    );
    if (!distPackageJson || typeof distPackageJson !== "object" || Array.isArray(distPackageJson)) {
      issues.push("package.json：dist 内格式无效");
      distPackageJson = undefined;
    }
  } catch {
    issues.push("package.json：dist 内不是有效的 JSON");
  }
  let distManifest;
  try {
    distManifest = parsePluginManifest(
      actual.entries.find((entry) => entry.path === "plugin.yaml")?.bytes?.toString("utf8") ?? "",
    );
  } catch (error) {
    issues.push(error instanceof Error ? error.message : String(error));
  }
  if (distManifest && distPackageJson) {
    try {
      assertMetadata(distManifest, distPackageJson, expectedId);
      if (distManifest.version !== sourceMetadata.manifest.version) {
        throw new Error(
          `dist 版本 ${distManifest.version} 与源码版本 ${sourceMetadata.manifest.version} 不一致`,
        );
      }
    } catch (error) {
      issues.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (issues.length) throw new Error(`发行目录校验失败：\n- ${issues.join("\n- ")}`);

  return {
    ok: true,
    id: expectedId,
    version: distManifest.version,
    directory: dist,
    fileCount: actual.entries.length,
    totalBytes: actual.totalBytes,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return;
  }
  console.log(JSON.stringify(await verifyDistribution(args.root, args.dist, args.id), null, 2));
}

try {
  await main();
} catch (error) {
  console.error(`发行目录校验失败：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}

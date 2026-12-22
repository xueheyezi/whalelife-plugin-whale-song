/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { constants as fsConstants } from "node:fs";
import { copyFile, lstat, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, parse as parsePath, relative, resolve, sep } from "node:path";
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

const PUBLISHABLE_ROOT_FILES = [
  "LICENSE",
  "LICENSE-ADDITIONAL",
  "NOTICE.md",
  "README.md",
  "SECURITY.md",
  "THIRD_PARTY_NOTICES.md",
  "index.ts",
  "package.json",
  "plugin.yaml",
];
const PUBLISHABLE_DIRECTORIES = ["assets", "src", "web", "docs"];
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
const PROTECTED_ROOT_ENTRIES = new Set([
  ".git",
  ".github",
  "assets",
  "docs",
  "node_modules",
  "prototype",
  "scripts",
  "src",
  "tests",
  "types",
  "web",
]);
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

function usage() {
  return [
    "用法：node scripts/build.mjs [--root <插件仓>] [--out <输出目录>]",
    "",
    "仅复制发行白名单内的普通文件，并在复制前清空目标目录。",
  ].join("\n");
}

function parseArgs(argv) {
  let root = DEFAULT_ROOT;
  let out = "";
  let rootSeen = false;
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (item === "--help" || item === "-h") return { help: true };
    if (item === "--root" || item === "--out") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error(`参数 ${item} 缺少目录`);
      if (item === "--root") {
        if (rootSeen) throw new Error("参数 --root 只能指定一次");
        rootSeen = true;
        root = resolve(value);
      } else {
        if (out) throw new Error("参数 --out 只能指定一次");
        out = resolve(value);
      }
      index += 1;
      continue;
    }
    throw new Error(`未知参数：${item}`);
  }
  return { help: false, root, out: out || join(root, "dist") };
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

async function ordinaryFile(root, path) {
  const target = join(root, ...path.split("/"));
  const info = await lstat(target);
  if (info.isSymbolicLink()) throw new Error(`发行源码含符号链接：${path}`);
  if (!info.isFile()) throw new Error(`发行源码不是普通文件：${path}`);
  return { path, target, size: info.size };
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
  const blockedDirectory = parts.find((part) => FORBIDDEN_DIRECTORY_NAMES.has(part.toLowerCase()));
  if (blockedDirectory) throw new Error(`发行源码包含禁止目录 ${blockedDirectory}：${path}`);
  if (path === "docs/agents" || path.startsWith("docs/agents/")) {
    throw new Error(`发行源码包含禁止文档目录：${path}`);
  }
  if (parts[0] === "assets") {
    if (ON_DEMAND_BUILTIN_VOICE_ASSETS.has(path)) {
      throw new Error(`发行源码资源必须按需下载，不得打包：${path}`);
    }
    const allowedAssetDirectory = allowDirectory && PUBLISHABLE_ASSET_DIRECTORIES.has(path);
    const allowedAssetFile = !allowDirectory && PUBLISHABLE_ASSET_FILES.has(path);
    if (!allowedAssetDirectory && !allowedAssetFile) {
      throw new Error(`发行源码资源不在资产白名单内：${path}`);
    }
  }
  const name = parts.at(-1) ?? "";
  if (isRuntimeDependencyFile(path)) return;
  if (FORBIDDEN_FILE_NAMES.some((pattern) => pattern.test(name))) {
    throw new Error(`发行源码包含禁止文件：${path}`);
  }
  if (FORBIDDEN_FILE_EXTENSIONS.some((pattern) => pattern.test(name))) {
    throw new Error(`发行源码包含禁止文件类型：${path}`);
  }
}

async function collectDirectory(root, topLevel, output) {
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
      const target = join(root, ...path.split("/"));
      const info = await lstat(target);
      if (info.isSymbolicLink()) throw new Error(`发行源码含符号链接：${path}`);
      if (!info.isDirectory() && ON_DEMAND_BUILTIN_VOICE_ASSETS.has(path)) continue;
      assertPublishablePath(path, info.isDirectory());
      if (info.isDirectory()) {
        await visit(path);
      } else if (info.isFile()) {
        output.push({ path, target, size: info.size });
      } else {
        throw new Error(`发行源码含特殊文件：${path}`);
      }
    }
  }

  await visit(topLevel);
}

async function collectReleaseFiles(root) {
  const files = [];
  for (const path of PUBLISHABLE_ROOT_FILES) {
    assertPublishablePath(path);
    files.push(await ordinaryFile(root, path));
  }
  for (const directory of PUBLISHABLE_DIRECTORIES) {
    await collectDirectory(root, directory, files);
  }
  files.push(...await collectRuntimeDependencyFiles(root));
  const byPath = new Map(files.map((file) => [file.path, file]));
  for (const path of REQUIRED_BUILTIN_VOICE_DOCUMENTS) {
    if (!byPath.has(path)) throw new Error(`缺少内置音色许可或说明：${path}`);
  }
  for (const path of ON_DEMAND_BUILTIN_VOICE_ASSETS) {
    if (byPath.has(path)) throw new Error(`内置音色权重不得进入发行包：${path}`);
  }
  files.sort((left, right) => left.path.localeCompare(right.path, "en"));
  return files;
}

async function readMetadata(root) {
  const manifestPath = join(root, "plugin.yaml");
  const packagePath = join(root, "package.json");
  const manifestStat = await lstat(manifestPath);
  const packageStat = await lstat(packagePath);
  if (manifestStat.isSymbolicLink() || packageStat.isSymbolicLink()) {
    throw new Error("plugin.yaml 或 package.json 不能是符号链接");
  }
  if (!manifestStat.isFile() || !packageStat.isFile()) {
    throw new Error("缺少 plugin.yaml 或 package.json");
  }

  const manifest = parsePluginManifest(await readFile(manifestPath, "utf8"));
  let packageJson;
  try {
    packageJson = JSON.parse(await readFile(packagePath, "utf8"));
  } catch {
    throw new Error("package.json 不是有效的 JSON");
  }
  if (!packageJson || typeof packageJson !== "object" || Array.isArray(packageJson)) {
    throw new Error("package.json 格式无效");
  }
  if (manifest.id !== PLUGIN_ID) {
    throw new Error(`plugin.yaml 的 ID 是 ${manifest.id}，期望 ${PLUGIN_ID}`);
  }
  if (packageJson.name !== PACKAGE_NAME) {
    throw new Error(`package.json 的 name 是 ${String(packageJson.name)}，期望 ${PACKAGE_NAME}`);
  }
  if (packageJson.version !== manifest.version) {
    throw new Error(
      `package.json 版本 ${String(packageJson.version)} 与 plugin.yaml 版本 ${manifest.version} 不一致`,
    );
  }
  return { id: manifest.id, version: manifest.version };
}

function contains(parent, child) {
  const distance = relative(parent, child);
  return distance === "" ||
    (!isAbsolute(distance) && distance !== ".." && !distance.startsWith(`..${sep}`));
}

async function prepareOutput(root, output) {
  if (parsePath(output).root === output) throw new Error(`拒绝清空文件系统根目录：${output}`);
  for (const protectedTarget of [root, resolve(homedir()), resolve(tmpdir()), resolve(process.cwd())]) {
    if (contains(output, protectedTarget)) {
      throw new Error(`输出目录不能是受保护的父目录：${output}`);
    }
  }
  if (contains(root, output)) {
    const distance = relative(root, output);
    const first = distance.split(sep)[0].toLowerCase();
    if (PROTECTED_ROOT_ENTRIES.has(first)) {
      throw new Error(`输出目录不能位于受保护的源码目录内：${output}`);
    }
  }

  let existing;
  try {
    existing = await lstat(output);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  if (existing) {
    if (existing.isSymbolicLink()) throw new Error(`拒绝清空符号链接目标：${output}`);
    if (!existing.isDirectory()) throw new Error(`输出路径已存在且不是目录：${output}`);
    await rm(output, { recursive: true, force: false, maxRetries: 4, retryDelay: 150 });
  }
  await mkdir(output, { recursive: true });
}

async function buildDistribution(root, output) {
  const metadata = await readMetadata(root);
  const files = await collectReleaseFiles(root);
  await prepareOutput(root, output);

  let totalBytes = 0;
  for (const file of files) {
    const destination = join(output, ...file.path.split("/"));
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(file.target, destination, fsConstants.COPYFILE_EXCL);
    const copied = await lstat(destination);
    if (!copied.isFile() || copied.size !== file.size) {
      throw new Error(`构建后文件大小不一致：${file.path}`);
    }
    totalBytes += copied.size;
  }

  return {
    ok: true,
    id: metadata.id,
    version: metadata.version,
    directory: output,
    fileCount: files.length,
    totalBytes,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return;
  }
  console.log(JSON.stringify(await buildDistribution(args.root, args.out), null, 2));
}

try {
  await main();
} catch (error) {
  console.error(`构建失败：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}

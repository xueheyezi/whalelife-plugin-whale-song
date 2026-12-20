/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

export const RUNTIME_MANIFEST_FORMAT = "whale-song-runtime-manifest-v1";

export type RuntimeInstallableComponent = "ffmpeg" | "python";
export type RuntimeComponentId = RuntimeInstallableComponent | "gpu" | "msst" | "rvc" | "qq";
export type RuntimePackagePlatform = "win32-x64";

export interface RuntimeExecutableCheck {
  /** Safe relative path below the installed component root. */
  file: string;
  args: readonly string[];
}

export interface RuntimePackageDefinition {
  id: string;
  component: RuntimeInstallableComponent;
  platform: RuntimePackagePlatform;
  version: string;
  license: string;
  sourcePage: string;
  sourceUrl: string;
  allowedOrigins: readonly string[];
  archive: "zip";
  maxArchiveBytes: number;
  /** Present when the exact archive length was verified from upstream metadata. */
  expectedArchiveBytes?: number;
  sha256: string;
  installDirectory: string;
  /** Files that must exist below the selected archive root after normalization. */
  requiredFiles: readonly string[];
  executableChecks: readonly RuntimeExecutableCheck[];
  maxEntries: number;
  maxExtractedBytes: number;
}

export interface RuntimePackageManifest {
  format: typeof RUNTIME_MANIFEST_FORMAT;
  generatedAt: string;
  packages: readonly RuntimePackageDefinition[];
}

const SHA256 = /^[a-f0-9]{64}$/;
const SAFE_FILE = /^[A-Za-z0-9._/-]+$/;
const SAFE_DIRECTORY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const SAFE_ID = /^[a-z0-9][a-z0-9._-]{2,79}$/;

function httpsOrigin(value: string, field: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${field} 不是有效 URL。`);
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    (url.port && url.port !== "443") ||
    !url.hostname ||
    url.hash
  ) {
    throw new Error(`${field} 必须是无可信凭据的公网 HTTPS 地址。`);
  }
  return url.origin;
}

function safeRelativeFile(value: string, field: string): string {
  const normalized = value.replaceAll("\\", "/");
  if (
    !SAFE_FILE.test(normalized) ||
    normalized.startsWith("/") ||
    /^[A-Za-z]:/.test(normalized) ||
    normalized.split("/").some((part) => !part || part === "." || part === "..")
  ) {
    throw new Error(`${field} 必须是安全的相对文件路径。`);
  }
  return normalized;
}

/**
 * Validates a runtime manifest before any URL, destination or hash is trusted.
 * A manifest is still code shipped with the plugin; this validation prevents a
 * malformed entry from weakening path and transport rules at execution time.
 */
export function validateRuntimeManifest(raw: unknown): RuntimePackageManifest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("运行环境清单必须是对象。");
  }
  const value = raw as Record<string, unknown>;
  if (value.format !== RUNTIME_MANIFEST_FORMAT) throw new Error("运行环境清单版本不受支持。");
  if (typeof value.generatedAt !== "string" || !Number.isFinite(Date.parse(value.generatedAt))) {
    throw new Error("运行环境清单缺少有效的生成时间。");
  }
  if (!Array.isArray(value.packages) || value.packages.length > 32) {
    throw new Error("运行环境清单中的软件包数量无效。");
  }
  const ids = new Set<string>();
  const packages = value.packages.map((entry, index): RuntimePackageDefinition => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`运行环境包 ${index + 1} 格式无效。`);
    }
    const item = entry as Record<string, unknown>;
    const stringField = (key: string): string => {
      if (typeof item[key] !== "string" || !item[key].trim()) throw new Error(`软件包字段 ${key} 无效。`);
      return item[key].trim();
    };
    const numberField = (key: string, min: number, max: number): number => {
      const number = item[key];
      if (
        typeof number !== "number" ||
        !Number.isSafeInteger(number) ||
        number < min ||
        number > max
      ) {
        throw new Error(`软件包字段 ${key} 超出安全范围。`);
      }
      return number;
    };
    const id = stringField("id");
    if (!SAFE_ID.test(id) || ids.has(id)) throw new Error("软件包 ID 无效或重复。");
    ids.add(id);
    const component = stringField("component");
    if (!["ffmpeg", "python"].includes(component)) {
      throw new Error(`不支持的自动安装组件：${component}`);
    }
    const platform = stringField("platform");
    if (platform !== "win32-x64") throw new Error(`不支持的运行平台：${platform}`);
    const installDirectory = stringField("installDirectory");
    if (!SAFE_DIRECTORY.test(installDirectory) || installDirectory === "." || installDirectory === "..") {
      throw new Error("软件包安装目录必须是单一安全目录名。");
    }
    const sha256 = stringField("sha256").toLowerCase();
    if (!SHA256.test(sha256)) throw new Error("软件包 SHA-256 必须是 64 位十六进制。");
    const sourceUrl = stringField("sourceUrl");
    const sourcePage = stringField("sourcePage");
    const sourceOrigin = httpsOrigin(sourceUrl, "sourceUrl");
    httpsOrigin(sourcePage, "sourcePage");
    if (!Array.isArray(item.allowedOrigins) || !item.allowedOrigins.length || item.allowedOrigins.length > 12) {
      throw new Error("软件包重定向来源列表无效。");
    }
    const allowedOrigins = [...new Set(item.allowedOrigins.map((origin) => {
      if (typeof origin !== "string") throw new Error("软件包来源必须是文字。");
      return httpsOrigin(origin, "allowedOrigins");
    }))];
    if (!allowedOrigins.includes(sourceOrigin)) {
      throw new Error("软件包下载地址不在允许的来源列表中。");
    }
    if (!Array.isArray(item.requiredFiles) || !item.requiredFiles.length || item.requiredFiles.length > 16) {
      throw new Error("软件包缺少必要文件清单。");
    }
    const requiredFiles = item.requiredFiles.map((file, i) => {
      if (typeof file !== "string") throw new Error("必要文件路径无效。");
      return safeRelativeFile(file, `requiredFiles[${i}]`);
    });
    if (!Array.isArray(item.executableChecks) || !item.executableChecks.length || item.executableChecks.length > 8) {
      throw new Error("软件包缺少可执行文件校验。");
    }
    const executableChecks = item.executableChecks.map((check, i): RuntimeExecutableCheck => {
      if (!check || typeof check !== "object" || Array.isArray(check)) {
        throw new Error(`可执行文件校验 ${i + 1} 无效。`);
      }
      const entryCheck = check as Record<string, unknown>;
      if (typeof entryCheck.file !== "string") throw new Error("可执行文件校验路径无效。");
      const file = safeRelativeFile(entryCheck.file, `executableChecks[${i}].file`);
      if (!requiredFiles.includes(file)) throw new Error("可执行文件必须属于必要文件清单。");
      if (!Array.isArray(entryCheck.args) || entryCheck.args.length > 8) {
        throw new Error("可执行文件校验参数无效。");
      }
      const args = entryCheck.args.map((arg) => {
        if (typeof arg !== "string" || arg.length > 80 || arg.includes("\0")) {
          throw new Error("可执行文件校验参数含无效字符。");
        }
        return arg;
      });
      return { file, args };
    });
    const maxArchiveBytes = numberField("maxArchiveBytes", 1, 2 * 1024 * 1024 * 1024);
    const expectedArchiveBytes =
      item.expectedArchiveBytes === undefined
        ? undefined
        : numberField("expectedArchiveBytes", 1, 2 * 1024 * 1024 * 1024);
    if (expectedArchiveBytes !== undefined && expectedArchiveBytes > maxArchiveBytes) {
      throw new Error("软件包固定大小超过下载上限。");
    }
    return {
      id,
      component: component as RuntimeInstallableComponent,
      platform,
      version: stringField("version"),
      license: stringField("license"),
      sourcePage,
      sourceUrl,
      allowedOrigins,
      archive: "zip",
      maxArchiveBytes,
      ...(expectedArchiveBytes === undefined ? {} : { expectedArchiveBytes }),
      sha256,
      installDirectory,
      requiredFiles,
      executableChecks,
      maxEntries: numberField("maxEntries", 1, 100_000),
      maxExtractedBytes: numberField("maxExtractedBytes", 1_024, 8 * 1024 * 1024 * 1024),
    };
  });
  return {
    format: RUNTIME_MANIFEST_FORMAT,
    generatedAt: value.generatedAt,
    packages,
  };
}

export function currentPackagePlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): RuntimePackagePlatform | undefined {
  return platform === "win32" && arch === "x64" ? "win32-x64" : undefined;
}

/**
 * Built-in packages contain only artifacts whose upstream release URL and
 * SHA-256 were checked. Python is installed as a base embeddable runtime and
 * FFmpeg is the official Windows essentials build. RVC/MSST source trees and
 * model weights remain explicit user imports because their dependencies and
 * model licenses cannot be safely represented as one universal binary.
 *
 * Evidence used for these pins (2026-12-18):
 * - Gyan Doshi publishes the 9.0.2 archive and matching SHA-256 on
 *   https://www.gyan.dev/ffmpeg/builds/ and mirrors the same release through
 *   GitHub's GyanD/codexffmpeg release.
 * - python.org publishes python-3.11.9-embed-amd64.zip. Its Sigstore digest
 *   starts with N21a9XqCG40G7y8EL5jK, matching SHA-256 33b448f9...1ac0;
 *   independent repository metadata also reports size 11249023.
 */
export const BUILTIN_RUNTIME_MANIFEST: RuntimePackageManifest = validateRuntimeManifest({
  format: RUNTIME_MANIFEST_FORMAT,
  generatedAt: "2026-12-18T00:00:00.000Z",
  packages: [
    {
      id: "ffmpeg-9.0.2-win64-essentials",
      component: "ffmpeg",
      platform: "win32-x64",
      version: "9.0.2",
      license: "GPL-3.0-or-later",
      sourcePage: "https://www.gyan.dev/ffmpeg/builds/",
      sourceUrl:
        "https://github.com/GyanD/codexffmpeg/releases/download/9.0.2/ffmpeg-9.0.2-essentials_build.zip",
      allowedOrigins: [
        "https://github.com",
        "https://release-assets.githubusercontent.com",
        "https://objects.githubusercontent.com",
      ],
      archive: "zip",
      maxArchiveBytes: 130 * 1024 * 1024,
      sha256: "60f467265b1e312373dbcd92200c2618a74850f98d3d078e94296bb3fa2047ba",
      installDirectory: "ffmpeg-9.0.2",
      requiredFiles: ["bin/ffmpeg.exe", "bin/ffprobe.exe"],
      executableChecks: [
        { file: "bin/ffmpeg.exe", args: ["-version"] },
        { file: "bin/ffprobe.exe", args: ["-version"] },
      ],
      maxEntries: 20_000,
      maxExtractedBytes: 600 * 1024 * 1024,
    },
    {
      id: "python-3.11.9-embed-win64",
      component: "python",
      platform: "win32-x64",
      version: "3.11.9",
      license: "PSF-2.0",
      sourcePage: "https://www.python.org/downloads/release/python-3119/",
      sourceUrl: "https://www.python.org/ftp/python/3.11.9/python-3.11.9-embeddable-amd64.zip",
      allowedOrigins: ["https://www.python.org"],
      archive: "zip",
      maxArchiveBytes: 13 * 1024 * 1024,
      expectedArchiveBytes: 11_249_023,
      sha256: "33b448f95fecb7c6f802157dbd5e6b40a2ad9bfc8b95ca634a06ba4073ad1ac0",
      installDirectory: "python-3.11.9",
      requiredFiles: ["python.exe", "python311._pth"],
      executableChecks: [{ file: "python.exe", args: ["--version"] }],
      maxEntries: 1_000,
      maxExtractedBytes: 120 * 1024 * 1024,
    },
  ],
});

export function findBuiltinPackage(
  component: RuntimeInstallableComponent,
  platform: RuntimePackagePlatform | undefined = currentPackagePlatform(),
  manifest: RuntimePackageManifest = BUILTIN_RUNTIME_MANIFEST,
): RuntimePackageDefinition | undefined {
  if (!platform) return undefined;
  return manifest.packages.find((entry) => entry.component === component && entry.platform === platform);
}

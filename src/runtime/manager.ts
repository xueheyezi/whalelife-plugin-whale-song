/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { readdir } from "node:fs/promises";
import type { ComponentHealth } from "../core/redact.ts";
import type { PluginSettings, RuntimeSettings } from "../core/model.ts";
import { REQUIRED_RVC_FILES } from "../training/rvc.ts";
import { probeRuntime, systemRuntimeProbe } from "./health.ts";
import type { RuntimeHealthReport, RuntimeProbe } from "./health.ts";
import type {
  RuntimeComponentId,
  RuntimeInstallableComponent,
  RuntimePackageDefinition,
} from "./manifest.ts";
import {
  BUILTIN_RUNTIME_MANIFEST,
  currentPackagePlatform,
  validateRuntimeManifest,
} from "./manifest.ts";
import type {
  RuntimePackageManifest,
  RuntimePackagePlatform,
} from "./manifest.ts";
import {
  ControlledRuntimeInstaller,
  RuntimeInstallError,
} from "./installer.ts";
import type {
  RuntimeInstallProgress,
  RuntimeInstallRequest,
  RuntimeInstallResult,
} from "./installer.ts";

export interface RuntimeInstallOffer {
  mode: "managed" | "manual";
  /**
   * The next user-facing action. Managed packages can be installed in one
   * transaction; heavyweight or OS-owned tools use an explicit official
   * download/import path so the UI never promises an operation that the host
   * cannot safely perform.
   */
  action?: "install" | "download" | "scan" | "host";
  packageId?: string;
  version?: string;
  license?: string;
  maxDownloadBytes?: number;
  sourcePage?: string;
  downloadUrl?: string;
  note: string;
}

/**
 * UI-facing component health. The extra fields are preserved when the object
 * passes through redactedState(), and contain no host paths or secrets.
 */
export interface RuntimeComponentHealth extends ComponentHealth {
  id: RuntimeComponentId;
  name: string;
  description: string;
  message: string;
  version?: string;
  guideUrl?: string;
  install: RuntimeInstallOffer;
  /** Whether the fixed training scripts and pretrained resources were found. */
  trainingReady?: boolean;
}

export interface RuntimeInspection extends RuntimeHealthReport {
  components: RuntimeComponentHealth[];
  /**
   * Persistable paths auto-discovered from the user's chosen tools directory
   * or installed managed package. Callers decide whether to merge this patch.
   */
  runtimePatch: Partial<RuntimeSettings>;
  /**
   * Previously configured values that were proven unusable during inspection.
   * A controller may replace these only while the stored value still matches,
   * so an older inspection cannot overwrite a concurrent repair or install.
   */
  runtimeReplaceFrom?: Partial<RuntimeSettings>;
  packagePlatform: RuntimePackagePlatform | undefined;
}

export interface RuntimeManagerInstallOptions
  extends Omit<RuntimeInstallRequest, "component"> {
  component: RuntimeComponentId;
}

export interface RuntimeManagerInstallResult {
  install: RuntimeInstallResult;
  report: RuntimeInspection;
  runtimePatch: Partial<RuntimeSettings>;
}

export interface RuntimeManagerOptions {
  probe?: RuntimeProbe;
  manifest?: RuntimePackageManifest;
  platform?: RuntimePackagePlatform;
  fetchImpl?: typeof fetch;
  freeBytes?: (directory: string) => Promise<bigint>;
  /** Additional host folders to inspect for an existing tool installation. */
  discoveryRoots?: readonly string[];
  installerFactory?: (
    settings: PluginSettings,
  ) => Pick<ControlledRuntimeInstaller, "install" | "recover" | "packageFor">;
}

const FFMPEG_ROOT = "https://www.gyan.dev/ffmpeg/builds/";
const PYTHON_ROOT = "https://www.python.org/downloads/windows/";
const FFMPEG_LINUX_ROOT = "https://ffmpeg.org/download.html";
const PYTHON_LINUX_ROOT = "https://www.python.org/downloads/source/";
const NVIDIA_DRIVERS = "https://www.nvidia.cn/geforce/drivers/";
const RVC_REPOSITORY = "https://github.com/RVC-Project/Retrieval-based-Voice-Conversion-WebUI";
const MSST_REPOSITORY = "https://github.com/ZFTurbo/Music-Source-Separation-Training";
const LINUX_MANUAL_INSTALL_NOTE =
  "当前 Linux 平台不支持 Windows 固定安装包的一键安装；请通过系统包管理器或官方来源安装，并填写可执行文件的绝对路径后重新检查。";

function firstExisting<T>(candidates: readonly (T | undefined)[]): T | undefined {
  return candidates.find((candidate) => candidate !== undefined);
}

function sameHostPath(
  left: string,
  right: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const leftValue = resolve(left);
  const rightValue = resolve(right);
  return platform === "win32"
    ? leftValue.toLowerCase() === rightValue.toLowerCase()
    : leftValue === rightValue;
}

async function pluck<T>(
  candidates: readonly (T | undefined)[],
  predicate: (candidate: T) => Promise<boolean>,
): Promise<T | undefined> {
  for (const candidate of candidates) {
    if (candidate !== undefined && (await predicate(candidate))) return candidate;
  }
  return undefined;
}

async function executableExists(probe: RuntimeProbe, path: string | undefined): Promise<string | undefined> {
  if (!path) return undefined;
  return (await probe.existsExecutable(path)) ? path : undefined;
}

async function fileExists(probe: RuntimeProbe, path: string | undefined): Promise<string | undefined> {
  if (!path) return undefined;
  return (await probe.existsFile(path)) ? path : undefined;
}

async function directToolDirectories(toolsRoot: string): Promise<string[]> {
  if (!toolsRoot) return [];
  try {
    const entries = await readdir(toolsRoot, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

interface DirectoryScanResult {
  directories: string[];
  truncated: boolean;
}

const SCAN_MAX_DEPTH = 4;
const SCAN_MAX_DIRECTORIES = 800;
const SCAN_SKIPPED_DIRECTORIES = new Set([
  ".git",
  ".hg",
  ".svn",
  ".cache",
  "__pycache__",
  "node_modules",
  "site-packages",
  "assets",
  "cache",
  "caches",
  "checkpoints",
  "logs",
  "models",
  "output",
  "outputs",
  "pretrain",
  "weights",
]);

function directoryKey(path: string, platform: NodeJS.Platform): string {
  const normalized = resolve(path);
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

/**
 * Performs a small, deterministic, symlink-free scan. Tool folders are often
 * two to four levels below the user's project root, while walking the full
 * disk or descending into model/output trees would be both slow and surprising.
 */
async function scanCandidateDirectories(
  roots: readonly string[],
  platform: NodeJS.Platform,
): Promise<DirectoryScanResult> {
  const queue: Array<{ path: string; depth: number }> = [];
  const seen = new Set<string>();
  for (const root of roots) {
    if (!root || !isAbsolute(root)) continue;
    const normalized = resolve(root);
    const key = directoryKey(normalized, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    queue.push({ path: normalized, depth: 0 });
  }

  const directories: string[] = [];
  let truncated = false;
  while (queue.length) {
    if (directories.length >= SCAN_MAX_DIRECTORIES) {
      truncated = true;
      break;
    }
    const current = queue.shift()!;
    directories.push(current.path);
    if (current.depth >= SCAN_MAX_DEPTH) continue;
    let entries;
    try {
      entries = await readdir(current.path, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name, "en"));
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const lower = entry.name.toLowerCase();
      if (
        SCAN_SKIPPED_DIRECTORIES.has(lower) ||
        (entry.name.startsWith(".") && entry.name !== ".venv")
      ) {
        continue;
      }
      const path = join(current.path, entry.name);
      const key = directoryKey(path, platform);
      if (seen.has(key)) continue;
      seen.add(key);
      queue.push({ path, depth: current.depth + 1 });
    }
  }
  return { directories, truncated };
}

function uniqueHostPaths(
  paths: readonly (string | undefined)[],
  platform: NodeJS.Platform,
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const path of paths) {
    if (!path || !isAbsolute(path)) continue;
    const normalized = resolve(path);
    const key = directoryKey(normalized, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(normalized);
  }
  return result;
}

function windowsExecutableName(base: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? `${base}.exe` : base;
}

function interpreterCandidates(root: string, targetPlatform: NodeJS.Platform): string[] {
  if (targetPlatform === "win32") {
    return [
      join(root, "python.exe"),
      join(root, "Scripts", "python.exe"),
    ];
  }
  return [
    join(root, "bin", "python"),
    join(root, "bin", "python3"),
    join(root, "python"),
    join(root, "python3"),
  ];
}

interface AutoDiscovered {
  ffmpegPath?: string;
  ffprobePath?: string;
  pythonPath?: string;
  msstRoot?: string;
  msstPythonPath?: string;
  msstScriptPath?: string;
  msstConfigPath?: string;
  msstModelPath?: string;
  karaokeRoot?: string;
  karaokeScriptPath?: string;
  karaokeConfigPath?: string;
  karaokeModelPath?: string;
  rvcRoot?: string;
  rvcPythonPath?: string;
  rvcCliPath?: string;
}

async function discoverManagedRuntimePaths(
  settings: PluginSettings,
  probe: RuntimeProbe,
  platform: NodeJS.Platform,
  packageDirectories: readonly string[] = [],
  discoveryRoots: readonly string[] = [],
): Promise<AutoDiscovered> {
  const toolsRoot = settings.directories.tools;
  const roots = uniqueHostPaths([toolsRoot, ...discoveryRoots], platform);
  if (!roots.length) return {};
  const scan = await scanCandidateDirectories(roots, platform);
  const directInstallDirectories = toolsRoot
    ? await directToolDirectories(toolsRoot)
    : [];
  const candidateDirectories = uniqueHostPaths(
    [
      ...scan.directories,
      ...directInstallDirectories.map((name) => join(toolsRoot, name)),
      ...packageDirectories.map((name) => join(toolsRoot, name)),
    ],
    platform,
  );
  const executable = windowsExecutableName("ffmpeg", platform);
  const probeExecutable = windowsExecutableName("ffprobe", platform);
  const isPythonDirectory = (path: string): boolean =>
    /^(?:python(?:[-_.].*)?|py\d+(?:[-_.].*)?|(?:mini)?conda|anaconda|venv|env|\.venv)$/i.test(
      basename(path),
    );

  const ffmpegCandidates: Array<{ ffmpeg: string; ffprobe: string }> = [];
  for (const root of candidateDirectories) {
    if (
      root !== toolsRoot &&
      !/ffmpeg|ffprobe/i.test(basename(root))
    ) {
      continue;
    }
    ffmpegCandidates.push(
      {
        ffmpeg: join(root, "bin", executable),
        ffprobe: join(root, "bin", probeExecutable),
      },
      {
        ffmpeg: join(root, executable),
        ffprobe: join(root, probeExecutable),
      },
    );
  }
  if (toolsRoot) {
    ffmpegCandidates.push({
      ffmpeg: join(toolsRoot, "ffmpeg", "bin", executable),
      ffprobe: join(toolsRoot, "ffmpeg", "bin", probeExecutable),
    });
  }
  const seenFfmpegPairs = new Set<string>();
  let ffmpegPath: string | undefined;
  let ffprobePath: string | undefined;
  for (const pair of ffmpegCandidates) {
    const pairKey = `${directoryKey(pair.ffmpeg, platform)}\0${directoryKey(pair.ffprobe, platform)}`;
    if (seenFfmpegPairs.has(pairKey)) continue;
    seenFfmpegPairs.add(pairKey);
    if ((await probe.existsExecutable(pair.ffmpeg)) && (await probe.existsExecutable(pair.ffprobe))) {
      ffmpegPath = pair.ffmpeg;
      ffprobePath = pair.ffprobe;
      break;
    }
  }

  const pythonCandidates = uniqueHostPaths(
    [
      ...candidateDirectories
        .filter(isPythonDirectory)
        .flatMap((root) => interpreterCandidates(root, platform)),
      ...(toolsRoot
        ? interpreterCandidates(join(toolsRoot, "python"), platform)
        : []),
    ],
    platform,
  );
  const pythonPath = await pluck(pythonCandidates, (candidate) => probe.existsExecutable(candidate));

  let msstRoot: string | undefined;
  let msstPythonPath: string | undefined;
  let msstScriptPath: string | undefined;
  let msstConfigPath: string | undefined;
  let msstModelPath: string | undefined;
  let karaokeRoot: string | undefined;
  let karaokeScriptPath: string | undefined;
  let karaokeConfigPath: string | undefined;
  let karaokeModelPath: string | undefined;
  const msstDirectories = candidateDirectories.filter((root) =>
    /msst|music[-_ ]source|separat|人声分离/i.test(basename(root)),
  );
  for (const candidateRoot of msstDirectories) {
    const script = await fileExists(probe, join(candidateRoot, "inference.py"));
    if (!script) continue;
    const interpreters = uniqueHostPaths(
      [
        ...["env", ".venv", "venv", "python"].flatMap((directory) =>
          interpreterCandidates(join(candidateRoot, directory), platform)
        ),
        pythonPath,
      ],
      platform,
    );
    const interpreter = await pluck(interpreters, (candidate) => probe.existsExecutable(candidate));
    if (!interpreter) continue;
    const config = firstExisting([
      await fileExists(
        probe,
        join(candidateRoot, "configs", "config_vocals_mel_band_roformer_kim.yaml"),
      ),
      await fileExists(probe, join(candidateRoot, "config_vocals_mel_band_roformer_kim.yaml")),
    ]);
    const model = firstExisting([
      await fileExists(probe, join(candidateRoot, "pretrain", "MelBandRoformer_kim.ckpt")),
      await fileExists(probe, join(candidateRoot, "MelBandRoformer_kim.ckpt")),
    ]);
    const karaokeConfig = firstExisting([
      await fileExists(
        probe,
        join(candidateRoot, "configs", "config_karaoke_becruily.yaml"),
      ),
      await fileExists(
        probe,
        join(candidateRoot, "configs", "config_mel_band_roformer_karaoke.yaml"),
      ),
      await fileExists(
        probe,
        join(candidateRoot, "configs", "config_karaoke_frazer_becruily.yaml"),
      ),
    ]);
    const karaokeModel = firstExisting([
      await fileExists(
        probe,
        join(candidateRoot, "pretrain", "mel_band_roformer_karaoke_becruily.ckpt"),
      ),
      await fileExists(probe, join(candidateRoot, "pretrain", "becruily_deux.ckpt")),
      await fileExists(
        probe,
        join(candidateRoot, "pretrain", "karaoke_bs_roformer_anvuew.ckpt"),
      ),
      await fileExists(probe, join(candidateRoot, "pretrain", "kar_gabox.ckpt")),
    ]);
    msstRoot = candidateRoot;
    msstPythonPath = interpreter;
    msstScriptPath = script;
    msstConfigPath = config;
    msstModelPath = model;
    if (karaokeConfig && karaokeModel) {
      karaokeRoot = candidateRoot;
      karaokeScriptPath = script;
      karaokeConfigPath = karaokeConfig;
      karaokeModelPath = karaokeModel;
    }
    break;
  }

  let rvcRoot: string | undefined;
  let rvcPythonPath: string | undefined;
  let rvcCliPath: string | undefined;
  const rvcDirectories = candidateDirectories.filter((root) =>
    /rvc|retrieval[-_ ]based[-_ ]voice[-_ ]conversion/i.test(basename(root)),
  );
  for (const candidateRoot of rvcDirectories) {
    const directCli = await fileExists(probe, join(candidateRoot, "infer", "cli.py"));
    const nestedCli = directCli
      ? undefined
      : await fileExists(probe, join(candidateRoot, "rvc", "infer", "cli.py"));
    const cli = directCli ?? nestedCli;
    if (!cli) continue;
    const repositoryRoot = directCli ? candidateRoot : join(candidateRoot, "rvc");
    const repositoryParent = directoryKey(dirname(repositoryRoot), platform);
    const neighboringPythonDirectories = candidateDirectories.filter(
      (path) =>
        directoryKey(dirname(path), platform) === repositoryParent &&
        isPythonDirectory(path),
    );
    const interpreters = uniqueHostPaths(
      [
        ...neighboringPythonDirectories.flatMap((path) =>
          interpreterCandidates(path, platform)
        ),
        ...["env", ".venv", "venv"].flatMap((directory) =>
          interpreterCandidates(join(repositoryRoot, directory), platform)
        ),
        ...interpreterCandidates(join(repositoryRoot, "python"), platform),
        ...interpreterCandidates(join(candidateRoot, "python"), platform),
        pythonPath,
      ],
      platform,
    );
    const interpreter = await pluck(interpreters, (candidate) => probe.existsExecutable(candidate));
    if (!interpreter) continue;
    rvcRoot = repositoryRoot;
    rvcPythonPath = interpreter;
    rvcCliPath = cli;
    break;
  }

  return {
    ...(ffmpegPath ? { ffmpegPath } : {}),
    ...(ffprobePath ? { ffprobePath } : {}),
    ...(pythonPath ? { pythonPath } : {}),
    ...(msstRoot ? { msstRoot } : {}),
    ...(msstPythonPath ? { msstPythonPath } : {}),
    ...(msstScriptPath ? { msstScriptPath } : {}),
    ...(msstConfigPath ? { msstConfigPath } : {}),
    ...(msstModelPath ? { msstModelPath } : {}),
    ...(karaokeRoot ? { karaokeRoot } : {}),
    ...(karaokeScriptPath ? { karaokeScriptPath } : {}),
    ...(karaokeConfigPath ? { karaokeConfigPath } : {}),
    ...(karaokeModelPath ? { karaokeModelPath } : {}),
    ...(rvcRoot ? { rvcRoot } : {}),
    ...(rvcPythonPath ? { rvcPythonPath } : {}),
    ...(rvcCliPath ? { rvcCliPath } : {}),
  };
}

function mergeSettings(
  settings: PluginSettings,
  discovered: AutoDiscovered,
): { effective: PluginSettings; patch: Partial<RuntimeSettings> } {
  const effective = structuredClone(settings);
  const patch: Partial<RuntimeSettings> = {};
  const set = (key: keyof RuntimeSettings, value: string | undefined): void => {
    if (!value || effective.runtime[key]) return;
    effective.runtime[key] = value;
    patch[key] = value;
  };
  set("ffmpegPath", discovered.ffmpegPath);
  set("ffprobePath", discovered.ffprobePath);
  set("msstPythonPath", discovered.msstPythonPath);
  set("msstRoot", discovered.msstRoot);
  set("msstScriptPath", discovered.msstScriptPath);
  set("msstConfigPath", discovered.msstConfigPath);
  set("msstModelPath", discovered.msstModelPath);
  set("karaokeRoot", discovered.karaokeRoot);
  set("karaokeScriptPath", discovered.karaokeScriptPath);
  set("karaokeConfigPath", discovered.karaokeConfigPath);
  set("karaokeModelPath", discovered.karaokeModelPath);
  set("rvcPythonPath", discovered.rvcPythonPath);
  set("rvcRoot", discovered.rvcRoot);
  set("rvcCliPath", discovered.rvcCliPath);
  return { effective, patch };
}

function findPackage(
  manifest: RuntimePackageManifest,
  component: RuntimeInstallableComponent,
  platform: RuntimePackagePlatform | undefined,
): RuntimePackageDefinition | undefined {
  if (!platform) return undefined;
  return manifest.packages.find(
    (entry) => entry.component === component && entry.platform === platform,
  );
}

function componentMetadata(
  id: RuntimeComponentId,
  packageDefinition: RuntimePackageDefinition | undefined,
  platformNode: NodeJS.Platform,
): Pick<RuntimeComponentHealth, "name" | "description" | "guideUrl" | "version" | "install"> {
  const managed = packageDefinition
    ? {
        mode: "managed" as const,
        action: "install" as const,
        packageId: packageDefinition.id,
        version: packageDefinition.version,
        license: packageDefinition.license,
        maxDownloadBytes: packageDefinition.maxArchiveBytes,
        sourcePage: packageDefinition.sourcePage,
        note: `将下载固定版本 ${packageDefinition.version}，核对 SHA-256 后安装到所选工具目录。`,
      }
    : {
        mode: "manual" as const,
        note:
          platformNode === "linux"
            ? LINUX_MANUAL_INSTALL_NOTE
            : "当前平台没有受控一键安装包，请按说明导入已有安装目录。",
      };
  const manualInstall = (guideUrl: string): RuntimeInstallOffer =>
    platformNode === "linux"
      ? {
          mode: "manual",
          action: "download",
          sourcePage: guideUrl,
          downloadUrl: guideUrl,
          note: LINUX_MANUAL_INSTALL_NOTE,
        }
      : managed;
  switch (id) {
    case "gpu":
      return {
        name: "NVIDIA 显卡",
        description: "显卡驱动由系统管理；插件只进行只读检测。",
        guideUrl: NVIDIA_DRIVERS,
        install: {
          mode: "manual",
          action: "download",
          sourcePage: NVIDIA_DRIVERS,
          downloadUrl: NVIDIA_DRIVERS,
          note: "请从 NVIDIA 官方页面安装或更新驱动，然后重新检查。",
        },
      };
    case "ffmpeg": {
      const guideUrl = platformNode === "linux" ? FFMPEG_LINUX_ROOT : FFMPEG_ROOT;
      return {
        name: "FFmpeg 音频工具",
        description: "裁片、体检、混音与导出。",
        guideUrl,
        ...(managed.version ? { version: managed.version } : {}),
        install: manualInstall(guideUrl),
      };
    }
    case "python": {
      const guideUrl = platformNode === "linux" ? PYTHON_LINUX_ROOT : PYTHON_ROOT;
      return {
        name: "Python 运行环境",
        description: "运行 MSST 与 RVC 脚本的基础环境。",
        guideUrl,
        ...(managed.version ? { version: managed.version } : {}),
        install: manualInstall(guideUrl),
      };
    }
    case "msst":
      return {
        name: "MSST 人声分离",
        description: "把原曲拆分为主唱、伴奏与可按需保留的和声。",
        guideUrl: MSST_REPOSITORY,
        install: {
          mode: "manual",
          action: "download",
          sourcePage: MSST_REPOSITORY,
          downloadUrl: MSST_REPOSITORY,
          note: "先从官方项目获取 MSST、依赖与所需模型；安装后点击重新检查，插件会自动识别，也可选择已有目录。",
        },
      };
    case "rvc":
      return {
        name: "RVC 转换引擎",
        description: "推理与自动训练专属音色。",
        guideUrl: RVC_REPOSITORY,
        install: {
          mode: "manual",
          action: "download",
          sourcePage: RVC_REPOSITORY,
          downloadUrl: RVC_REPOSITORY,
          note: "先从官方项目获取 RVC、依赖与预训练资源；安装后点击重新检查，插件会自动识别，也可选择已有目录。",
        },
      };
    case "qq":
      return {
        name: "官方 QQ 插件",
        description: "通过公开接口发送语音条并核对回执。",
        install: {
          mode: "manual",
          action: "host",
          note: "QQ 是 WhaleLife 的可选宿主插件，由宿主管理安装与更新。",
        },
      };
  }
}

function updateDetail(
  component: ComponentHealth,
  metadata: Pick<RuntimeComponentHealth, "name" | "description" | "guideUrl" | "version" | "install">,
  installable: boolean,
): RuntimeComponentHealth {
  let status = component.status;
  let detail = component.detail;
  if (component.id === "rvc" && component.status === "attention") {
    // The base inference engine is sufficient for the safe public voice and
    // for training; a private inference model is optional until the user
    // explicitly selects a trained voice.
    status = "ready";
    detail = "RVC 推理入口已就绪。";
  } else if (status !== "ready") {
    detail = installable
      ? `${detail} 可通过受控安装下载固定版本，或指向已有目录。`
      : `${detail} ${metadata.install.note}`;
  }
  return {
    ...component,
    id: component.id as RuntimeComponentId,
    status,
    detail,
    ...metadata,
    description: metadata.description,
    message: detail,
  };
}

/**
 * Runs read-only discovery, merges safe managed layouts into a copy of the
 * settings, and returns UI-ready component state plus paths that may be
 * persisted after the user confirms.
 */
export async function inspectRuntime(
  settings: PluginSettings,
  options: {
    probe?: RuntimeProbe;
    manifest?: RuntimePackageManifest;
    platform?: RuntimePackagePlatform;
    platformNode?: NodeJS.Platform;
    discoveryRoots?: readonly string[];
  } = {},
): Promise<RuntimeInspection> {
  const probe = options.probe ?? systemRuntimeProbe;
  const manifest = options.manifest
    ? validateRuntimeManifest(options.manifest)
    : BUILTIN_RUNTIME_MANIFEST;
  const platform =
    options.platform ??
    currentPackagePlatform(options.platformNode ?? process.platform, process.arch);
  const nodePlatform =
    options.platformNode ??
    (platform === "win32-x64" ? "win32" : process.platform);
  const discovered = await discoverManagedRuntimePaths(
    settings,
    probe,
    nodePlatform,
    platform
      ? manifest.packages
          .filter((entry) => entry.platform === platform)
          .map((entry) => entry.installDirectory)
      : [],
    options.discoveryRoots ?? [],
  );
  const { effective, patch } = mergeSettings(settings, discovered);
  const raw = await probeRuntime(effective, probe, discovered, nodePlatform);
  const runtimeReplaceFrom: Partial<RuntimeSettings> = {};
  const resolvedExecutableKeys = [
    { setting: "ffmpegPath", resolved: "ffmpeg" },
    { setting: "ffprobePath", resolved: "ffprobe" },
    { setting: "msstPythonPath", resolved: "msstPython" },
    { setting: "rvcPythonPath", resolved: "rvcPython" },
  ] as const;
  for (const { setting, resolved } of resolvedExecutableKeys) {
    const verified = raw.resolved[resolved];
    const configured = settings.runtime[setting];
    if (verified) {
      if (!configured || !sameHostPath(configured, verified, nodePlatform)) {
        patch[setting] = verified;
        if (configured) runtimeReplaceFrom[setting] = configured;
      } else if (patch[setting]) {
        delete patch[setting];
      }
    } else if (patch[setting] && !configured) {
      // Discovery only checked existence. Do not persist an executable that
      // failed its runtime or dependency probe.
      delete patch[setting];
    }
  }
  const packagePlatform = platform;
  const rvcRoot = effective.runtime.rvcRoot;
  const rvcTrainingReady =
    Boolean(rvcRoot) &&
    (
      await Promise.all(
        REQUIRED_RVC_FILES.map((relativePath) =>
          probe.existsFile(join(rvcRoot, ...relativePath.split("/"))),
        ),
      )
    ).every(Boolean);

  const components = raw.components.map((component) => {
    const id = component.id as RuntimeComponentId;
    const packageDefinition =
      id === "ffmpeg" || id === "python"
        ? findPackage(manifest, id, packagePlatform)
        : undefined;
    const metadata = componentMetadata(id, packageDefinition, nodePlatform);
    const discoveredPythonReady =
      id === "python" &&
      Boolean(packageDefinition) &&
      component.status === "ready" &&
      Boolean(discovered.pythonPath) &&
      Boolean(raw.resolved.python) &&
      sameHostPath(discovered.pythonPath!, raw.resolved.python!, nodePlatform);
    const adjusted: ComponentHealth = discoveredPythonReady
      ? {
          ...component,
          detail: "受控 Python 基础环境可运行；MSST 与 RVC 仍需各自配置已安装依赖和脚本。",
        }
      : component;
    const rendered = updateDetail(adjusted, metadata, Boolean(packageDefinition));
    if (id !== "rvc") return rendered;
    return {
      ...rendered,
      trainingReady: rvcTrainingReady,
      ...(rendered.status === "ready"
        ? {
            detail: rvcTrainingReady
              ? "RVC 推理、训练脚本与预训练文件已就绪，可开始训练专属音色。"
              : "RVC 推理入口已就绪，内置大肥鱼可用；训练脚本或预训练资源尚不完整，补全后才能训练音色。",
            message: rvcTrainingReady
              ? "RVC 推理、训练脚本与预训练文件已就绪，可开始训练专属音色。"
              : "RVC 推理入口已就绪，内置大肥鱼可用；训练脚本或预训练资源尚不完整，补全后才能训练音色。",
          }
        : {}),
    };
  });
  const onboardingComplete = components
    .filter((entry) => entry.required)
    .every((entry) => entry.status === "ready");
  return {
    ...raw,
    components,
    onboardingComplete,
    resolved: {
      ...raw.resolved,
    },
    runtimePatch: patch,
    runtimeReplaceFrom,
    packagePlatform,
  };
}

/**
 * Coordinates inspection, managed installation and path patches without
 * knowing the host's persistence layer. The host can pass a settings getter
 * so the next inspect sees newly committed values.
 */
export class RuntimeManager {
  readonly #getSettings: () => PluginSettings;
  readonly #probe: RuntimeProbe;
  readonly #manifest: RuntimePackageManifest;
  readonly #platform: RuntimePackagePlatform | undefined;
  readonly #installerFactory: NonNullable<RuntimeManagerOptions["installerFactory"]>;
  readonly #discoveryRoots: readonly string[];

  constructor(
    getSettings: () => PluginSettings,
    options: RuntimeManagerOptions = {},
  ) {
    this.#getSettings = getSettings;
    this.#probe = options.probe ?? systemRuntimeProbe;
    this.#manifest = options.manifest
      ? validateRuntimeManifest(options.manifest)
      : BUILTIN_RUNTIME_MANIFEST;
    this.#platform = options.platform ?? currentPackagePlatform();
    this.#discoveryRoots = [...new Set(options.discoveryRoots ?? [])];
    this.#installerFactory =
      options.installerFactory ??
      ((settings) => new ControlledRuntimeInstaller({
        manifest: this.#manifest,
        platform: this.#platform,
        probe: this.#probe,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.freeBytes ? { freeBytes: options.freeBytes } : {}),
      }));
  }

  async inspect(): Promise<RuntimeInspection> {
    return inspectRuntime(this.#getSettings(), {
      probe: this.#probe,
      manifest: this.#manifest,
      discoveryRoots: this.#discoveryRoots,
      ...(this.#platform ? { platform: this.#platform } : { platformNode: process.platform }),
    });
  }

  packageFor(component: RuntimeInstallableComponent): RuntimePackageDefinition | undefined {
    return findPackage(this.#manifest, component, this.#platform);
  }

  async recover(installDirectory: string): Promise<number> {
    const installer = this.#installerFactory(this.#getSettings());
    return installer.recover(installDirectory);
  }

  async install(request: RuntimeManagerInstallOptions): Promise<RuntimeManagerInstallResult> {
    if (request.component !== "ffmpeg" && request.component !== "python") {
      throw new RuntimeInstallError("PACKAGE_UNAVAILABLE", "该组件需要按安装说明导入已有目录，不能自动安装。");
    }
    const packageDefinition = this.packageFor(request.component);
    if (!packageDefinition) {
      throw new RuntimeInstallError(
        "PACKAGE_UNAVAILABLE",
        "当前平台没有经过固定哈希验证的一键安装包，请按安装说明导入已有环境。",
      );
    }
    const before = await this.inspect();
    const component = before.components.find((entry) => entry.id === request.component);
    if (component?.status === "ready" && (request.mode ?? "install") === "install") {
      const settings = this.#getSettings();
      const executable =
        request.component === "ffmpeg"
          ? before.resolved.ffmpeg
          : before.resolved.python ?? settings.runtime.rvcPythonPath ?? settings.runtime.msstPythonPath;
      if (!executable) {
        throw new RuntimeInstallError("INSTALL_FAILED", "检测到组件可用，但无法确定其可执行文件位置。");
      }
      return {
        install: {
          component: request.component,
          packageId: packageDefinition.id,
          version: packageDefinition.version,
          status: "skipped",
          installedRoot: dirname(executable),
          executables:
            request.component === "ffmpeg"
              ? {
                  "bin/ffmpeg.exe": before.resolved.ffmpeg!,
                  "bin/ffprobe.exe": before.resolved.ffprobe!,
                }
              : { "python.exe": executable },
        },
        report: before,
        runtimePatch: {},
      };
    }
    const installer = this.#installerFactory(this.#getSettings());
    const installRequest: RuntimeInstallRequest = {
      ...request,
      component: request.component,
    };
    const result = await installer.install(installRequest);
    const settings = this.#getSettings();
    const runtimePatch: Partial<RuntimeSettings> = {};
    if (request.component === "ffmpeg") {
      const ffmpeg = result.executables["bin/ffmpeg.exe"];
      const ffprobe = result.executables["bin/ffprobe.exe"];
      if (!ffmpeg || !ffprobe) {
        throw new RuntimeInstallError("VALIDATION_FAILED", "安装结果缺少 FFmpeg 或 FFprobe。");
      }
      if (settings.runtime.ffmpegPath !== ffmpeg) runtimePatch.ffmpegPath = ffmpeg;
      if (settings.runtime.ffprobePath !== ffprobe) runtimePatch.ffprobePath = ffprobe;
    } else {
      const python = result.executables["python.exe"];
      if (!python) throw new RuntimeInstallError("VALIDATION_FAILED", "安装结果缺少 Python。");
    }
    // Report the verified installed paths even though the host persists the
    // patch only after this call succeeds.
    const saved = structuredClone(settings);
    Object.assign(saved.runtime, runtimePatch);
    // The UI already persists the selected tools directory separately. If a
    // direct caller passes it only in this request, inspect against that
    // directory for an accurate post-install report.
    if (!saved.directories.tools) saved.directories.tools = request.installDirectory;
    const report = await inspectRuntime(saved, {
      probe: this.#probe,
      manifest: this.#manifest,
      discoveryRoots: this.#discoveryRoots,
      ...(this.#platform ? { platform: this.#platform } : { platformNode: process.platform }),
    });
    return { install: result, report, runtimePatch };
  }
}

export type { RuntimeInstallProgress };

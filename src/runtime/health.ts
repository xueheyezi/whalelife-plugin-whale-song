/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { execFile } from "node:child_process";
import { access, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { PluginSettings } from "../core/model.ts";
import type { ComponentHealth } from "../core/redact.ts";

const exec = promisify(execFile);

function expandWindowsEnvironment(value: string): string {
  return value.replace(/%([^%]+)%/g, (match, name: string) => {
    const key = Object.keys(process.env).find(
      (entry) => entry.toLowerCase() === name.toLowerCase(),
    );
    return key ? (process.env[key] ?? match) : match;
  });
}

let windowsRegistryPathCache: Promise<string[]> | undefined;

/**
 * A plugin worker can inherit an older, reduced PATH than the interactive
 * desktop session. Reading the persisted User/Machine values repairs that
 * mismatch without asking the user to re-enter paths they already configured.
 */
async function readWindowsRegistryPaths(): Promise<string[]> {
  if (process.platform !== "win32") return [];
  if (!windowsRegistryPathCache) {
    windowsRegistryPathCache = (async () => {
      const windowsRoot =
        process.env.SystemRoot?.trim() ||
        process.env.WINDIR?.trim() ||
        "C:\\Windows";
      const powershell = join(
        windowsRoot,
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      );
      const script = [
        "$encoding = New-Object System.Text.UTF8Encoding -ArgumentList $false",
        "$OutputEncoding = [Console]::OutputEncoding = $encoding",
        "[Environment]::GetEnvironmentVariable('Path','User')",
        "[Environment]::GetEnvironmentVariable('Path','Machine')",
      ].join("; ");
      try {
        const { stdout } = await exec(powershell, [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          script,
        ], {
          timeout: 5000,
          windowsHide: true,
          maxBuffer: 256 * 1024,
          encoding: "utf8",
        });
        return stdout
          .split(/\r?\n/)
          .flatMap((line) => line.split(delimiter))
          .map((entry) => entry.trim().replace(/^"|"$/g, ""))
          .filter((entry) => entry && isAbsolute(expandWindowsEnvironment(entry)))
          .map((entry) => expandWindowsEnvironment(entry));
      } catch {
        return [];
      }
    })();
  }
  return windowsRegistryPathCache;
}

function supplementalWindowsPaths(name: string): string[] {
  if (process.platform !== "win32") return [];
  const windowsRoot =
    process.env.SystemRoot?.trim() ||
    process.env.WINDIR?.trim() ||
    "C:\\Windows";
  const programFiles = process.env.ProgramFiles?.trim() || "C:\\Program Files";
  const programFilesX86 =
    process.env["ProgramFiles(x86)"]?.trim() || "C:\\Program Files (x86)";
  const localAppData = process.env.LOCALAPPDATA?.trim() || "";
  const paths = [join(windowsRoot, "System32"), join(windowsRoot, "Sysnative")];
  if (name.toLowerCase() === "nvidia-smi") {
    paths.push(
      join(programFiles, "NVIDIA Corporation", "NVSMI"),
      join(programFilesX86, "NVIDIA Corporation", "NVSMI"),
    );
  }
  if (name.toLowerCase().startsWith("python") && localAppData) {
    paths.push(join(localAppData, "Microsoft", "WindowsApps"));
  }
  return paths;
}

export interface RuntimeProbe {
  existsExecutable(path: string): Promise<boolean>;
  existsFile(path: string): Promise<boolean>;
  findOnPath(name: string): Promise<string | undefined>;
  run(binary: string, args: string[]): Promise<boolean>;
}

export const systemRuntimeProbe: RuntimeProbe = {
  async existsExecutable(path) {
    try {
      await access(path, constants.R_OK | constants.X_OK);
      return (await stat(path)).isFile();
    } catch {
      return false;
    }
  },
  async existsFile(path) {
    try {
      return (await stat(path)).isFile();
    } catch {
      return false;
    }
  },
  async findOnPath(name) {
    const extensions = process.platform === "win32" ? ["", ".exe", ".com"] : [""];
    const registryPaths = await readWindowsRegistryPaths();
    const parts = [
      ...(process.env.PATH ?? "").split(delimiter),
      ...registryPaths,
      ...supplementalWindowsPaths(name),
    ];
    const seen = new Set<string>();
    for (const rawPart of parts) {
      const part = rawPart.trim().trim().replace(/^"|"$/g, "");
      if (!part) continue;
      const expanded = process.platform === "win32"
        ? expandWindowsEnvironment(part)
        : part;
      if (!isAbsolute(expanded)) continue;
      for (const extension of extensions) {
        const candidate = join(expanded, `${name}${extension}`);
        const key = process.platform === "win32"
          ? candidate.toLowerCase()
          : candidate;
        if (seen.has(key)) continue;
        seen.add(key);
        if (await systemRuntimeProbe.existsExecutable(candidate)) {
          return candidate;
        }
      }
    }
    return undefined;
  },
  async run(binary, args) {
    try {
      await exec(binary, args, {
        timeout: 8000,
        windowsHide: true,
        maxBuffer: 256 * 1024,
      });
      return true;
    } catch {
      return false;
    }
  },
};

export interface RuntimeHealthReport {
  components: ComponentHealth[];
  onboardingComplete: boolean;
  resolved: {
    ffmpeg?: string;
    ffprobe?: string;
    nvidiaSmi?: string;
    python?: string;
    msstPython?: string;
    rvcPython?: string;
  };
}

export interface RuntimeProbeCandidates {
  ffmpegPath?: string;
  ffprobePath?: string;
  pythonPath?: string;
  msstPythonPath?: string;
  rvcPythonPath?: string;
}

const MSST_PYTHON_MODULES = [
  "torch",
  "numpy",
  "librosa",
  "soundfile",
  "tqdm",
  "yaml",
  "wandb",
  "omegaconf",
  "ml_collections",
  "matplotlib",
  "loralib",
] as const;

const RVC_PYTHON_MODULES = [
  "torch",
  "faiss",
  "librosa",
  "numpy",
  "parselmouth",
  "scipy",
  "soundfile",
  "transformers",
  "av",
  "ffmpeg",
] as const;

function hostPathKey(
  path: string,
  platformNode: NodeJS.Platform = process.platform,
): string {
  const normalized = resolve(path);
  return platformNode === "win32" ? normalized.toLowerCase() : normalized;
}

function uniquePaths(
  paths: readonly (string | undefined)[],
  platformNode: NodeJS.Platform = process.platform,
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const path of paths) {
    if (!path) continue;
    const key = hostPathKey(path, platformNode);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(path);
  }
  return result;
}

async function firstRunnable(
  probe: RuntimeProbe,
  candidates: readonly (string | undefined)[],
  args: readonly string[],
  platformNode: NodeJS.Platform,
): Promise<string | undefined> {
  for (const candidate of uniquePaths(candidates, platformNode)) {
    if (
      (await probe.existsExecutable(candidate)) &&
      (await probe.run(candidate, [...args]))
    ) {
      return candidate;
    }
  }
  return undefined;
}

async function configuredThenPath(
  probe: RuntimeProbe,
  configured: string,
  discovered: string | undefined,
  fallbackName: string,
  args: readonly string[],
  platformNode: NodeJS.Platform,
): Promise<string | undefined> {
  return firstRunnable(
    probe,
    [configured, discovered, await probe.findOnPath(fallbackName)],
    args,
    platformNode,
  );
}

function dependencyProbeArgs(modules: readonly string[]): string[] {
  const encoded = JSON.stringify(modules);
  return [
    "-c",
    `import importlib.util,sys; modules=${encoded}; missing=[m for m in modules if importlib.util.find_spec(m) is None]; sys.exit(1 if missing else 0)`,
  ];
}

async function firstPythonWithModules(
  probe: RuntimeProbe,
  candidates: readonly (string | undefined)[],
  modules: readonly string[],
  platformNode: NodeJS.Platform,
): Promise<{ path?: string; dependencyFailure: boolean }> {
  let dependencyFailure = false;
  for (const candidate of uniquePaths(candidates, platformNode)) {
    if (!(await probe.existsExecutable(candidate))) continue;
    if (await probe.run(candidate, dependencyProbeArgs(modules))) {
      return { path: candidate, dependencyFailure: false };
    }
    dependencyFailure = true;
  }
  return { dependencyFailure };
}

function inferredMsstConfig(root: string, model: string): string {
  if (
    root &&
    model.toLowerCase().includes("melbandroformer_kim")
  ) {
    return join(root, "configs", "config_vocals_mel_band_roformer_kim.yaml");
  }
  return "";
}

function msstUnavailableDetail(options: {
  dependencyFailure: boolean;
  pythonReady: boolean;
  scriptReady: boolean;
  modelReady: boolean;
  configReady: boolean;
}): string {
  if (!options.pythonReady && options.dependencyFailure) {
    return "MSST Python 无法导入运行依赖；请在对应环境安装 torch、librosa、soundfile、omegaconf 等依赖后重新检查";
  }
  if (!options.pythonReady) return "需要为 MSST 配置可运行的 Python 解释器";
  if (!options.scriptReady) return "需要配置 MSST 推理脚本 inference.py";
  if (!options.modelReady) return "需要配置 MSST 人声分离模型权重";
  if (!options.configReady) return "需要配置与分离模型匹配的 YAML 配置文件";
  return "MSST 运行环境尚未就绪";
}

function rvcUnavailableDetail(options: {
  dependencyFailure: boolean;
  pythonReady: boolean;
  cliReady: boolean;
}): string {
  if (!options.pythonReady && options.dependencyFailure) {
    return "RVC Python 无法导入运行依赖；请在对应环境安装 torch、faiss、librosa、parselmouth 等依赖后重新检查";
  }
  if (!options.pythonReady) return "需要为 RVC 配置可运行的 Python 解释器";
  if (!options.cliReady) return "需要配置 RVC 推理入口 infer/cli.py";
  return "RVC 运行环境尚未就绪";
}

export async function probeRuntime(
  settings: PluginSettings,
  probe: RuntimeProbe = systemRuntimeProbe,
  discovered: RuntimeProbeCandidates = {},
  platformNode: NodeJS.Platform = process.platform,
): Promise<RuntimeHealthReport> {
  const [
    ffmpeg,
    ffprobe,
    nvidiaSmi,
    pathPython,
    pathPython3,
  ] = await Promise.all([
    configuredThenPath(
      probe,
      settings.runtime.ffmpegPath,
      discovered.ffmpegPath,
      "ffmpeg",
      ["-version"],
      platformNode,
    ),
    configuredThenPath(
      probe,
      settings.runtime.ffprobePath,
      discovered.ffprobePath,
      "ffprobe",
      ["-version"],
      platformNode,
    ),
    probe.findOnPath("nvidia-smi"),
    probe.findOnPath("python"),
    probe.findOnPath("python3"),
  ]);

  const pythonCandidates = uniquePaths(
    [
      settings.runtime.rvcPythonPath,
      settings.runtime.msstPythonPath,
      discovered.rvcPythonPath,
      discovered.msstPythonPath,
      discovered.pythonPath,
      pathPython,
      pathPython3,
    ],
    platformNode,
  );
  const msstPythonCandidates = uniquePaths(
    [
      settings.runtime.msstPythonPath,
      discovered.msstPythonPath,
      discovered.pythonPath,
      settings.runtime.rvcPythonPath,
      discovered.rvcPythonPath,
      pathPython,
      pathPython3,
    ],
    platformNode,
  );
  const rvcPythonCandidates = uniquePaths(
    [
      settings.runtime.rvcPythonPath,
      discovered.rvcPythonPath,
      discovered.pythonPath,
      settings.runtime.msstPythonPath,
      discovered.msstPythonPath,
      pathPython,
      pathPython3,
    ],
    platformNode,
  );

  const [
    hasNvidia,
    pythonCandidate,
    msstPythonSupport,
    rvcPythonSupport,
  ] = await Promise.all([
    nvidiaSmi
      ? probe.existsExecutable(nvidiaSmi).then(
          (exists) =>
            exists &&
            probe.run(nvidiaSmi, ["--query-gpu=name", "--format=csv,noheader"]),
        )
      : Promise.resolve(false),
    firstRunnable(probe, pythonCandidates, ["--version"], platformNode),
    firstPythonWithModules(
      probe,
      msstPythonCandidates,
      MSST_PYTHON_MODULES,
      platformNode,
    ),
    firstPythonWithModules(
      probe,
      rvcPythonCandidates,
      RVC_PYTHON_MODULES,
      platformNode,
    ),
  ]);

  const msstPythonCandidate = msstPythonSupport.path;
  const rvcPythonCandidate = rvcPythonSupport.path;
  const resolvedPython = pythonCandidate ?? msstPythonCandidate ?? rvcPythonCandidate;
  const msstRoot =
    settings.runtime.msstRoot ||
    (settings.runtime.msstScriptPath
      ? dirname(settings.runtime.msstScriptPath)
      : "");
  const msstConfig =
    settings.runtime.msstConfigPath ||
    inferredMsstConfig(msstRoot, settings.runtime.msstModelPath);
  const [msstScriptOk, msstModelOk, msstConfigOk, rvcCliOk] = await Promise.all([
    Boolean(settings.runtime.msstScriptPath) &&
      probe.existsFile(settings.runtime.msstScriptPath),
    Boolean(settings.runtime.msstModelPath) &&
      probe.existsFile(settings.runtime.msstModelPath),
    Boolean(msstConfig) && probe.existsFile(msstConfig),
    Boolean(settings.runtime.rvcCliPath) &&
      probe.existsFile(settings.runtime.rvcCliPath),
  ]);
  const msstOk =
    Boolean(msstPythonCandidate) &&
    msstScriptOk &&
    msstModelOk &&
    msstConfigOk;
  const rvcInferenceOk =
    Boolean(rvcPythonCandidate) &&
    rvcCliOk;

  const components: ComponentHealth[] = [
    {
      id: "gpu",
      label: "NVIDIA 显卡",
      status: hasNvidia ? "ready" : "missing",
      detail: hasNvidia ? "已检测到可用的 NVIDIA 驱动" : "未检测到 nvidia-smi 或 NVIDIA 驱动",
      required: true,
    },
    {
      id: "ffmpeg",
      label: "FFmpeg 音频工具",
      status: ffmpeg && ffprobe ? "ready" : "missing",
      detail: ffmpeg && ffprobe ? "FFmpeg 与 FFprobe 可运行" : "需要在设置中指向 FFmpeg 和 FFprobe",
      required: true,
    },
    {
      id: "python",
      label: "Python 运行环境",
      status: resolvedPython ? "ready" : "missing",
      detail: resolvedPython ? "Python 可运行" : "需要选择已安装的 Python 可执行文件",
      required: true,
    },
    {
      id: "msst",
      label: "MSST 人声分离",
      status: msstOk ? "ready" : "missing",
      detail: msstOk
        ? "分离脚本、配置、模型与 Python 依赖已就绪"
        : msstUnavailableDetail({
            dependencyFailure: msstPythonSupport.dependencyFailure,
            pythonReady: Boolean(msstPythonCandidate),
            scriptReady: msstScriptOk,
            modelReady: msstModelOk,
            configReady: msstConfigOk,
          }),
      required: true,
    },
    {
      id: "rvc",
      label: "RVC 转换引擎",
      status: rvcInferenceOk ? "ready" : "missing",
      detail: rvcInferenceOk
        ? "RVC 训练与推理入口已就绪；自训音色将在音色库中单独管理"
        : rvcUnavailableDetail({
            dependencyFailure: rvcPythonSupport.dependencyFailure,
            pythonReady: Boolean(rvcPythonCandidate),
            cliReady: rvcCliOk,
          }),
      required: false,
    },
    {
      id: "qq",
      label: "官方 QQ 插件",
      status: "attention",
      detail: "等待检查 QQ 插件",
      required: false,
    },
  ];

  const onboardingComplete = components
    .filter((entry) => ["gpu", "ffmpeg", "python", "msst"].includes(entry.id))
    .every((entry) => entry.status === "ready");
  return {
    components,
    onboardingComplete,
    resolved: {
      ...(ffmpeg ? { ffmpeg } : {}),
      ...(ffprobe ? { ffprobe } : {}),
      ...(nvidiaSmi ? { nvidiaSmi } : {}),
      ...(resolvedPython ? { python: resolvedPython } : {}),
      ...(msstPythonCandidate ? { msstPython: msstPythonCandidate } : {}),
      ...(rvcPythonCandidate ? { rvcPython: rvcPythonCandidate } : {}),
    },
  };
}

/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { createHash, randomBytes } from "node:crypto";
import {
  constants,
  createReadStream,
} from "node:fs";
import {
  access,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  TRAINING_STEP_MAX,
  TRAINING_STEP_MIN,
} from "../audio/training.ts";
import type { TrainingCommand } from "./process.ts";
import type { TrainingEnvironment, TrainingStageCode } from "./types.ts";

export interface RvcWorkspacePaths {
  rvcRoot: string;
  experimentName: string;
  datasetDir: string;
  experimentDir: string;
  gtWavDir: string;
  wav16Dir: string;
  f0Dir: string;
  f0NsfDir: string;
  featureDir: string;
  fileListPath: string;
  configPath: string;
  modelWeightPath: string;
  outsideIndexRoot: string;
  referenceClipPath: string;
  trainingDir: string;
  modelStagingPath: string;
  indexStagingPath: string;
  previewStagingPath: string;
  manifestStagingPath: string;
  reportStagingPath: string;
}

export interface RvcTrainingConfiguration {
  version: "v2";
  sampleRate: "40k";
  batchSize: number;
  config: Record<string, unknown>;
  fileCount: number;
  usableFiles: number;
  batchesPerEpoch: number;
  filteredFileCount: number;
  usedMuteSamples: boolean;
}

export interface RvcCommandSet {
  preprocess: TrainingCommand;
  extractF0: TrainingCommand;
  extractHubert: TrainingCommand;
  train: TrainingCommand;
  buildIndex: TrainingCommand;
  preview: TrainingCommand;
}

export const REQUIRED_RVC_FILES = [
  "train/preprocess.py",
  "train/dataset/extract_f0.py",
  "train/dataset/extract_hubert_feature.py",
  "train/train.py",
  "train/train_index.py",
  "infer/cli.py",
  "configs/v1/40k.json",
  "assets/rmvpe/rmvpe.pt",
  "assets/hubert_base/config.json",
  "assets/hubert_base/pytorch_model.bin",
  "assets/pretrained_v2/f0G40k.pth",
  "assets/pretrained_v2/f0D40k.pth",
] as const;

const TRAINING_BOUNDARIES = [100, 200, 300, 400, 500, 600, 700, 800, 900] as const;

export async function validateTrainingEnvironment(environment: TrainingEnvironment): Promise<void> {
  const normalized = normalizeEnvironment(environment);
  for (const [label, executable] of [
    ["FFmpeg", normalized.ffmpeg],
    ["FFprobe", normalized.ffprobe],
    ["RVC Python", normalized.rvcPython],
  ] as const) {
    if (!isAbsolute(executable)) throw new Error(`${label} 必须填写主机上的绝对路径。`);
    try {
      await access(executable, constants.R_OK | constants.X_OK);
      if (!(await stat(executable)).isFile()) throw new Error("not a file");
    } catch {
      throw new Error(`${label} 不存在或不可执行。`);
    }
  }
  for (const relativePath of REQUIRED_RVC_FILES) {
    const target = join(normalized.rvcRoot, ...relativePath.split("/"));
    try {
      const info = await stat(target);
      if (!info.isFile() || info.size <= 0) throw new Error("empty");
    } catch {
      throw new Error(`RVC 运行环境缺少必需文件：${relativePath}`);
    }
  }
}

export function normalizeEnvironment(environment: TrainingEnvironment): TrainingEnvironment {
  const normalized: TrainingEnvironment = {
    ffmpeg: validateAbsolute(environment.ffmpeg, "FFmpeg 路径"),
    ffprobe: validateAbsolute(environment.ffprobe, "FFprobe 路径"),
    rvcPython: validateAbsolute(environment.rvcPython, "RVC Python 路径"),
    rvcRoot: validateAbsolute(environment.rvcRoot, "RVC 根目录"),
  };
  if (/[\r\n|]/.test(normalized.rvcRoot)) {
    throw new Error("RVC 根目录不能包含竖线或换行符。");
  }
  return normalized;
}

export function createRvcWorkspacePaths(
  environment: TrainingEnvironment,
  voiceId: string,
  experimentRunId: string,
  trainingDir: string,
): RvcWorkspacePaths {
  assertOpaqueId(voiceId);
  assertOpaqueId(experimentRunId);
  const env = normalizeEnvironment(environment);
  const experimentName = `ws-${voiceId}-${experimentRunId}`;
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{9,110}$/.test(experimentName)) {
    throw new Error("训练实验名称无效。");
  }
  const experimentDir = resolve(env.rvcRoot, "logs", experimentName);
  assertInside(experimentDir, resolve(env.rvcRoot, "logs"));
  const training = validateAbsolute(trainingDir, "训练暂存目录");
  const outsideIndexRoot = resolve(env.rvcRoot, "assets", "indices");
  return {
    rvcRoot: env.rvcRoot,
    experimentName,
    datasetDir: join(experimentDir, "dataset"),
    experimentDir,
    gtWavDir: join(experimentDir, "0_gt_wavs"),
    wav16Dir: join(experimentDir, "1_16k_wavs"),
    f0Dir: join(experimentDir, "2a_f0"),
    f0NsfDir: join(experimentDir, "2b-f0nsf"),
    featureDir: join(experimentDir, "3_feature768"),
    fileListPath: join(experimentDir, "filelist.txt"),
    configPath: join(experimentDir, "config.json"),
    modelWeightPath: join(env.rvcRoot, "assets", "weights", `${experimentName}.pth`),
    outsideIndexRoot,
    referenceClipPath: join(experimentDir, "dataset", "clip-001.wav"),
    trainingDir: training,
    modelStagingPath: join(training, "model.pth"),
    indexStagingPath: join(training, "voice.index"),
    previewStagingPath: join(training, "preview.wav"),
    manifestStagingPath: join(training, "manifest.json"),
    reportStagingPath: join(training, "training-report.json"),
  };
}

export async function prepareRvcTrainingConfiguration(
  workspace: RvcWorkspacePaths,
  options: {
    batchSize: number;
    requestedSteps: number;
    version: "v2";
    sampleRate: "40k";
  },
): Promise<RvcTrainingConfiguration> {
  if (!Number.isInteger(options.batchSize) || options.batchSize < 1 || options.batchSize > 64) {
    throw new Error("RVC 批大小必须是 1–64 的整数。");
  }
  if (
    !Number.isInteger(options.requestedSteps) ||
    options.requestedSteps < TRAINING_STEP_MIN ||
    options.requestedSteps > TRAINING_STEP_MAX
  ) {
    throw new Error(`训练步数必须是 ${TRAINING_STEP_MIN}–${TRAINING_STEP_MAX} 的整数。`);
  }
  const configSource = join(workspace.rvcRoot, "configs", "v1", "40k.json");
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(configSource, "utf8"));
  } catch {
    throw new Error("RVC 40k 训练配置无法读取或格式无效。");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("RVC 训练配置结构无效。");
  }
  const config = structuredClone(raw) as Record<string, unknown>;
  const train = asRecord(config.train, "训练配置 train");
  const data = asRecord(config.data, "训练配置 data");
  const model = asRecord(config.model, "训练配置 model");
  if (
    data.sampling_rate !== 40000 ||
    !Number.isFinite(data.hop_length) ||
    Number(data.hop_length) <= 0 ||
    !Number.isFinite(model.gin_channels)
  ) {
    throw new Error("RVC 40k 训练配置缺少关键字段。");
  }
  train.batch_size = options.batchSize;
  train.log_interval = Math.min(
    Number.isFinite(train.log_interval) ? Math.max(1, Number(train.log_interval)) : 10,
    10,
  );
  delete config.speaker_info;
  config.train = train;
  config.data = data;
  config.model = model;

  await mkdir(workspace.experimentDir, { recursive: true });
  await writeJsonAtomic(workspace.configPath, config);

  const fileList = await buildTrainingFileList(workspace, options.version);
  if (!fileList.names.length) {
    throw new Error("RVC 预处理与特征提取没有生成可共同训练的片段。");
  }
  await writeFile(workspace.fileListPath, fileList.lines.join("\n"), "utf8");
  const batchStats = await countTrainingBatches(
    fileList.files,
    options.batchSize,
    Number(data.hop_length),
  );
  if (batchStats.batchesPerEpoch < 1 || batchStats.usableFiles < 1) {
    throw new Error("没有落在 RVC 训练桶范围内的有效片段。");
  }
  return {
    ...options,
    config,
    fileCount: fileList.names.length,
    usableFiles: batchStats.usableFiles,
    batchesPerEpoch: batchStats.batchesPerEpoch,
    filteredFileCount: batchStats.filteredFileCount,
    usedMuteSamples: fileList.usedMuteSamples,
  };
}

export function stepsToWholeEpochs(requestedSteps: number, batchesPerEpoch: number): {
  totalEpochs: number;
  optimizerStepsEstimate: number;
  saveEveryEpochs: number;
} {
  if (
    !Number.isInteger(requestedSteps) ||
    requestedSteps < TRAINING_STEP_MIN ||
    requestedSteps > TRAINING_STEP_MAX
  ) {
    throw new Error(`训练步数必须是 ${TRAINING_STEP_MIN}–${TRAINING_STEP_MAX} 的整数。`);
  }
  if (!Number.isInteger(batchesPerEpoch) || batchesPerEpoch < 1 || batchesPerEpoch > 10_000) {
    throw new Error("每轮批次数无效。");
  }
  const totalEpochs = Math.max(1, Math.min(10_000, Math.ceil(requestedSteps / batchesPerEpoch)));
  const saveEveryEpochs = Math.max(1, Math.min(totalEpochs, Math.floor(totalEpochs / 4) || 1));
  return {
    totalEpochs,
    optimizerStepsEstimate: batchesPerEpoch * totalEpochs,
    saveEveryEpochs,
  };
}

export function buildRvcCommandSet(
  environment: TrainingEnvironment,
  workspace: RvcWorkspacePaths,
  options: {
    batchSize: number;
    totalEpochs: number;
    saveEveryEpochs: number;
    stageTimeoutsMs: Partial<Record<TrainingStageCode, number>>;
    signal?: AbortSignal;
    gpuDevice: string;
    modelVersion: "v2";
    indexCpuThreads?: number;
  },
): RvcCommandSet {
  const env = normalizeEnvironment(environment);
  const cwd = env.rvcRoot;
  if (!/^\d{1,2}$/.test(options.gpuDevice)) throw new Error("GPU 设备编号无效。");
  if (!Number.isInteger(options.batchSize) || options.batchSize < 1 || options.batchSize > 64) {
    throw new Error("RVC 批大小无效。");
  }
  if (!Number.isInteger(options.totalEpochs) || options.totalEpochs < 1 || options.totalEpochs > 10_000) {
    throw new Error("RVC 训练轮数无效。");
  }
  if (
    !Number.isInteger(options.saveEveryEpochs) ||
    options.saveEveryEpochs < 1 ||
    options.saveEveryEpochs > options.totalEpochs
  ) {
    throw new Error("RVC 检查点保存间隔无效。");
  }
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    CUDA_VISIBLE_DEVICES: options.gpuDevice,
    PYTHONUTF8: "1",
    PYTHONIOENCODING: "utf-8",
    RVC_OFFLINE_CUDA_GRAPH: "0",
  };
  const timeout = (stage: TrainingStageCode, fallback: number): number => {
    const configured = options.stageTimeoutsMs[stage] ?? fallback;
    if (!Number.isFinite(configured) || configured <= 0) {
      throw new Error(`训练阶段 ${stage} 的超时必须为正数。`);
    }
    return configured;
  };
  return {
    preprocess: {
      executable: env.rvcPython,
      args: [
        "train/preprocess.py",
        workspace.datasetDir,
        "40000",
        "1",
        workspace.experimentDir,
        "True",
        "3.7",
      ],
      cwd,
      env: childEnv,
      timeoutMs: timeout("preprocess", 30 * 60_000),
      signal: options.signal,
      secrets: [env.rvcRoot, workspace.trainingDir],
    },
    extractF0: {
      executable: env.rvcPython,
      args: [
        "train/dataset/extract_f0.py",
        "cuda",
        "1",
        "0",
        options.gpuDevice,
        workspace.experimentDir,
        "true",
      ],
      cwd,
      env: childEnv,
      timeoutMs: timeout("extractF0", 60 * 60_000),
      signal: options.signal,
      secrets: [env.rvcRoot, workspace.trainingDir],
    },
    extractHubert: {
      executable: env.rvcPython,
      args: [
        "train/dataset/extract_hubert_feature.py",
        `cuda:${options.gpuDevice}`,
        "1",
        "0",
        options.gpuDevice,
        workspace.experimentDir,
        options.modelVersion,
        "true",
      ],
      cwd,
      env: childEnv,
      timeoutMs: timeout("extractHubert", 60 * 60_000),
      signal: options.signal,
      secrets: [env.rvcRoot, workspace.trainingDir],
    },
    train: {
      executable: env.rvcPython,
      args: [
        "train/train.py",
        "-e",
        workspace.experimentName,
        "-sr",
        "40k",
        "-f0",
        "1",
        "-bs",
        String(options.batchSize),
        "-g",
        options.gpuDevice,
        "-te",
        String(options.totalEpochs),
        "-se",
        String(options.saveEveryEpochs),
        "-pg",
        "assets/pretrained_v2/f0G40k.pth",
        "-pd",
        "assets/pretrained_v2/f0D40k.pth",
        "-l",
        "0",
        "-c",
        "0",
        "-sw",
        "1",
        "-v",
        options.modelVersion,
      ],
      cwd,
      env: childEnv,
      timeoutMs: timeout("train", 12 * 60 * 60_000),
      signal: options.signal,
      secrets: [env.rvcRoot, workspace.trainingDir],
    },
    buildIndex: {
      executable: env.rvcPython,
      args: [
        "train/train_index.py",
        workspace.experimentName,
        options.modelVersion,
        workspace.outsideIndexRoot,
        String(options.indexCpuThreads ?? 2),
        "single",
      ],
      cwd,
      env: childEnv,
      timeoutMs: timeout("buildIndex", 60 * 60_000),
      signal: options.signal,
      secrets: [env.rvcRoot, workspace.trainingDir],
    },
    preview: {
      executable: env.rvcPython,
      args: [
        "infer/cli.py",
        "--model",
        workspace.modelWeightPath,
        "--input",
        workspace.referenceClipPath,
        "--output",
        workspace.previewStagingPath,
        "--pitch",
        "0",
        "--f0-method",
        "rmvpe",
        "--index-rate",
        "0.5",
        "--rms-mix-rate",
        "0.75",
        "--protect",
        "0.33",
        "--overwrite",
      ],
      cwd,
      env: childEnv,
      timeoutMs: timeout("preview", 15 * 60_000),
      signal: options.signal,
      secrets: [env.rvcRoot, workspace.trainingDir],
    },
  };
}

export async function locateCreatedIndex(workspace: RvcWorkspacePaths): Promise<string> {
  const candidates: string[] = [];
  for (const directory of [workspace.experimentDir, workspace.outsideIndexRoot]) {
    let entries: string[];
    try {
      entries = await readdir(directory);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (
        (entry.startsWith("added_IVF") || entry.startsWith(`${workspace.experimentName}_added_IVF`)) &&
        entry.toLowerCase().endsWith(".index")
      ) {
        const candidate = join(directory, entry);
        try {
          const info = await lstat(candidate);
          if (info.isFile() && info.size > 0) candidates.push(candidate);
        } catch {
          // A concurrent cleanup may have removed a stale link.
        }
      }
    }
  }
  if (!candidates.length) throw new Error("RVC 索引流程结束但没有找到新生成的索引文件。");
  const withTimes = await Promise.all(
    candidates.map(async (path) => ({ path, mtimeMs: (await stat(path)).mtimeMs })),
  );
  withTimes.sort((a, b) => b.mtimeMs - a.mtimeMs || b.path.localeCompare(a.path));
  return withTimes[0]!.path;
}

export async function cleanupRvcWorkspace(workspace: RvcWorkspacePaths): Promise<void> {
  const logsRoot = resolve(workspace.rvcRoot, "logs");
  assertInside(workspace.experimentDir, logsRoot);
  await rm(workspace.experimentDir, { recursive: true, force: true });
  const weightsRoot = resolve(workspace.rvcRoot, "assets", "weights");
  const intermediateModelPrefix = `${workspace.experimentName}_e`;
  let weightEntries: string[] = [];
  try {
    weightEntries = await readdir(weightsRoot);
  } catch {
    // The directory may not have been created yet for early failures.
  }
  const modelCandidates = [
    workspace.modelWeightPath,
    ...weightEntries
      .filter(
        (entry) =>
          entry.startsWith(intermediateModelPrefix) &&
          entry.toLowerCase().endsWith(".pth"),
      )
      .map((entry) => join(weightsRoot, entry)),
  ];
  for (const candidate of modelCandidates) {
    assertInside(candidate, resolve(workspace.rvcRoot, "assets"));
    await unlink(candidate).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
  let entries: string[];
  try {
    entries = await readdir(workspace.outsideIndexRoot);
  } catch {
    return;
  }
  const prefix = `${workspace.experimentName}_added_IVF`;
  for (const entry of entries) {
    if (!entry.startsWith(prefix) || !entry.toLowerCase().endsWith(".index")) continue;
    const candidate = join(workspace.outsideIndexRoot, entry);
    assertInside(candidate, workspace.outsideIndexRoot);
    await unlink(candidate).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const serialized = `${JSON.stringify(value, null, 2)}\n`;
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  const temporary = join(
    directory,
    `.${basename(path)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  await writeFile(temporary, serialized, { encoding: "utf8", mode: 0o600 });
  try {
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

export function trainingStepFromLine(line: string): { epoch: number; epochPercent: number } | null {
  const chinese = /训练轮次[：:]\s*(\d+)\s*\[\s*(\d+(?:\.\d+)?)%\s*\]/i.exec(line);
  if (chinese) {
    const epoch = Number(chinese[1]);
    const percent = Number(chinese[2]);
    if (Number.isInteger(epoch) && epoch >= 0 && Number.isFinite(percent)) {
      return { epoch, epochPercent: Math.min(100, Math.max(0, percent)) };
    }
  }
  const generic = /epoch[：:\s]+(\d+)\s*\[\s*(\d+(?:\.\d+)?)%\s*\]/i.exec(line);
  if (generic) {
    const epoch = Number(generic[1]);
    const percent = Number(generic[2]);
    if (Number.isInteger(epoch) && epoch >= 0 && Number.isFinite(percent)) {
      return { epoch, epochPercent: Math.min(100, Math.max(0, percent)) };
    }
  }
  return null;
}

export function stageProgressFromLine(line: string): { completed: number; total: number } | null {
  const patterns = [
    /\[(?:数据切分|F0提取|HuBERT特征)\]\s*进度[：:]\s*(\d+)\s*\/\s*(\d+)/i,
    /\[(?:preprocess|F0 extraction|HuBERT feature)\]\s*progress[：:]\s*(\d+)\s*\/\s*(\d+)/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(line);
    if (!match) continue;
    const completed = Number(match[1]);
    const total = Number(match[2]);
    if (
      Number.isInteger(completed) &&
      Number.isInteger(total) &&
      completed >= 0 &&
      total > 0
    ) {
      return { completed: Math.min(completed, total), total };
    }
  }
  if (/\[(?:数据切分|F0提取|HuBERT特征)\]\s*完成|\b(?:complete|completed)\b/i.test(line)) {
    return { completed: 1, total: 1 };
  }
  return null;
}

async function buildTrainingFileList(
  workspace: RvcWorkspacePaths,
  version: "v2",
): Promise<{ names: string[]; lines: string[]; files: string[]; usedMuteSamples: boolean }> {
  const [gtEntries, wav16Entries, f0Entries, f0NsfEntries, featureEntries] = await Promise.all([
    readdir(workspace.gtWavDir, { withFileTypes: true }),
    readdir(workspace.wav16Dir, { withFileTypes: true }),
    readdir(workspace.f0Dir, { withFileTypes: true }),
    readdir(workspace.f0NsfDir, { withFileTypes: true }),
    readdir(workspace.featureDir, { withFileTypes: true }),
  ]);
  const gt = new Set(
    gtEntries
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".wav"))
      .map((entry) => entry.name.slice(0, -4)),
  );
  const wav16 = new Set(
    wav16Entries
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".wav"))
      .map((entry) => entry.name.slice(0, -4)),
  );
  const f0 = new Set(
    f0Entries
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".wav.npy"))
      .map((entry) => entry.name.slice(0, -8)),
  );
  const f0Nsf = new Set(
    f0NsfEntries
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".wav.npy"))
      .map((entry) => entry.name.slice(0, -8)),
  );
  const features = new Set(
    featureEntries
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".npy"))
      .map((entry) => entry.name.slice(0, -4)),
  );
  const names = [...gt]
    .filter((name) => wav16.has(name) && f0.has(name) && f0Nsf.has(name) && features.has(name))
    .sort((a, b) => a.localeCompare(b, "en"));
  const lines: string[] = [];
  const files: string[] = [];
  for (const name of names) {
    const gtPath = join(workspace.gtWavDir, `${name}.wav`);
    const featurePath = join(workspace.featureDir, `${name}.npy`);
    const f0Path = join(workspace.f0Dir, `${name}.wav.npy`);
    const f0NsfPath = join(workspace.f0NsfDir, `${name}.wav.npy`);
    const sizes = await Promise.all([gtPath, featurePath, f0Path, f0NsfPath].map(fileSize));
    if (sizes.some((size) => size <= 0)) continue;
    files.push(gtPath);
    lines.push(
      [gtPath, featurePath, f0Path, f0NsfPath, "0"]
        .map(toFileListPath)
        .join("|"),
    );
  }

  const mute = await optionalMuteSamples(workspace, version);
  let usedMuteSamples = false;
  if (mute) {
    usedMuteSamples = true;
    const line = [mute.wav, mute.feature, mute.f0, mute.f0Nsf, "0"]
      .map(toFileListPath)
      .join("|");
    lines.push(line, line);
    files.push(mute.wav, mute.wav);
  }
  return { names, lines, files, usedMuteSamples };
}

async function optionalMuteSamples(
  workspace: RvcWorkspacePaths,
  _version: "v2",
): Promise<{ wav: string; feature: string; f0: string; f0Nsf: string } | null> {
  const root = join(workspace.rvcRoot, "logs", "mute");
  const featureRoot = "3_feature768";
  const mute = {
    wav: join(root, "0_gt_wavs", "mute40k.wav"),
    feature: join(root, featureRoot, "mute.npy"),
    f0: join(root, "2a_f0", "mute.wav.npy"),
    f0Nsf: join(root, "2b-f0nsf", "mute.wav.npy"),
  };
  try {
    const sizes = await Promise.all(Object.values(mute).map(fileSize));
    return sizes.every((size) => size > 0) ? mute : null;
  } catch {
    return null;
  }
}

async function countTrainingBatches(
  files: readonly string[],
  batchSize: number,
  hopLength: number,
): Promise<{ usableFiles: number; filteredFileCount: number; batchesPerEpoch: number }> {
  if (!Number.isFinite(hopLength) || hopLength <= 0) throw new Error("RVC hop_length 无效。");
  const buckets = new Map<number, number>();
  let usableFiles = 0;
  let filteredFileCount = 0;
  for (const path of files) {
    const size = await fileSize(path);
    const length = Math.floor(size / (3 * hopLength));
    let bucket = -1;
    for (let index = 0; index < TRAINING_BOUNDARIES.length - 1; index += 1) {
      if (length > TRAINING_BOUNDARIES[index]! && length <= TRAINING_BOUNDARIES[index + 1]!) {
        bucket = index;
        break;
      }
    }
    // Match DistributedBucketSampler._bisect: only boundaries beyond the
    // first one form inclusive buckets, and out-of-range samples are dropped.
    if (length <= TRAINING_BOUNDARIES[0]! || length > TRAINING_BOUNDARIES.at(-1)!) {
      bucket = -1;
    }
    if (bucket < 0) {
      filteredFileCount += 1;
      continue;
    }
    usableFiles += 1;
    buckets.set(bucket, (buckets.get(bucket) ?? 0) + 1);
  }
  let batchesPerEpoch = 0;
  for (const count of buckets.values()) batchesPerEpoch += Math.ceil(count / batchSize);
  return { usableFiles, filteredFileCount, batchesPerEpoch };
}

async function fileSize(path: string): Promise<number> {
  try {
    const info = await stat(path);
    return info.isFile() ? info.size : 0;
  } catch {
    return 0;
  }
}

function toFileListPath(path: string): string {
  const normalized = resolve(path).replaceAll("\\", "/");
  if (/[|\r\n]/.test(normalized)) throw new Error("训练片段路径包含 RVC 不支持的字符。");
  return normalized;
}

function asRecord(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${name} 结构无效。`);
  }
  return value as Record<string, unknown>;
}

function validateAbsolute(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label}不能为空。`);
  const trimmed = value.trim();
  if (/[\u0000-\u001f\u007f]/.test(trimmed) || !isAbsolute(trimmed)) {
    throw new Error(`${label}必须是主机上的绝对路径。`);
  }
  return resolve(trimmed);
}

function assertOpaqueId(value: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{7,80}$/.test(value)) {
    throw new Error("训练任务使用了无效的目录 ID。");
  }
}

function assertInside(candidate: string, root: string): void {
  const rel = relative(resolve(root), resolve(candidate));
  if (
    rel === "" ||
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel)
  ) {
    throw new Error("训练任务路径越过了插件允许的目录。");
  }
}

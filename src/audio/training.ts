/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ProcessRunner } from "./runner.ts";
import type { TrainingSlicePlan } from "./slice.ts";
import { sliceClipCommand } from "./toolchain.ts";
import type { CommandSpec, RuntimeToolchain } from "./types.ts";

export const TRAINING_STEP_MIN = 20;
export const TRAINING_STEP_MAX = 5000;
export const TRAINING_STEP_DEFAULT = 1800;
/** User-facing presets cover the same range as the accepted first-run UI. */
export const TRAINING_SELECTION_MIN = 500;
export const TRAINING_SELECTION_MAX = 5000;

export interface TrainingArgTemplate {
  argsTemplate: readonly string[];
  cwd?: string;
}

export interface RvcTrainingProfile {
  executable: string;
  root: string;
  stages: {
    preprocess: TrainingArgTemplate;
    extractFeatures: TrainingArgTemplate;
    train: TrainingArgTemplate;
    buildIndex: TrainingArgTemplate;
    preview: TrainingArgTemplate;
  };
}

export interface TrainingWorkspace {
  /** Plugin-managed random directory ID; user custom names never enter paths. */
  voiceId: string;
  datasetDir: string;
  experimentDir: string;
  assetsDir: string;
  indexDir: string;
  previewDir: string;
  sampleManifest: string;
  referenceClip: string;
  experimentName: string;
  pretrainedModelPath?: string;
}

export type TrainingStage = "preprocess" | "extractFeatures" | "train" | "buildIndex" | "preview";

export interface PlannedTrainingStage {
  stage: TrainingStage;
  command: CommandSpec;
  execution: "planned";
}

export interface TrainingPlan {
  voiceId: string;
  steps: number;
  clipCount: number;
  stages: PlannedTrainingStage[];
  qualityChecks: readonly string[];
}

export interface DurationBenchmark {
  msPerStep: number;
  msPerClip: number;
  fixedOverheadMs: number;
  /** Empirical multiplier calibrated from completed runs (starts at 1). */
  calibrationRatio: number;
}

export interface TrainingEstimate {
  expectedMs: number;
  lowerMs: number;
  upperMs: number;
  calibrationRatio: number;
}

export interface TrainingClipCommand {
  clipId: string;
  outputPath: string;
  command: CommandSpec;
}

export interface TrainingClipManifest {
  format: "whale-song-training-clips-v1";
  sourceDurationSec: number;
  speechDurationSec: number;
  silenceDurationSec: number;
  clips: Array<{
    id: string;
    file: string;
    startSec: number;
    endSec: number;
    durationSec: number;
  }>;
  rejectedClipCount: number;
}

export interface PlannedClipExtraction {
  commands: TrainingClipCommand[];
  manifest: TrainingClipManifest;
}

export interface TrainingOutputs {
  modelPath: string;
  indexPath: string;
  previewPath: string;
}

export interface TrainingExecutionOptions {
  signal: AbortSignal;
  outputs: TrainingOutputs;
  timeoutMs?: Partial<Record<TrainingStage, number>>;
  onProgress?: (event: { stage: TrainingStage; percent: number }) => void;
  now?: () => Date;
}

export interface TrainingExecutionResult extends TrainingOutputs {
  voiceId: string;
  elapsedMs: number;
  manifest: ManagedModelManifest;
}

export type TrainingExecutionErrorCode =
  | "CANCELLED"
  | "TOOL_FAILED"
  | "TOOL_TIMEOUT"
  | "OUTPUT_MISSING"
  | "INVALID_PLAN";

export class TrainingExecutionError extends Error {
  readonly code: TrainingExecutionErrorCode;
  readonly stage: TrainingStage | null;

  constructor(code: TrainingExecutionErrorCode, message: string, stage: TrainingStage | null = null) {
    super(message);
    this.name = "TrainingExecutionError";
    this.code = code;
    this.stage = stage;
  }
}

export interface ManagedModelManifest {
  format: "whale-song-rvc-v1";
  voiceId: string;
  createdBy: "whale-song-training";
  modelSha256: string;
  indexSha256?: string;
  steps: number;
  clipCount: number;
  createdAt: string;
}

const TRAINING_STAGE_ORDER: readonly TrainingStage[] = [
  "preprocess",
  "extractFeatures",
  "train",
  "buildIndex",
  "preview",
];

const TRAINING_STAGE_TIMEOUTS: Record<TrainingStage, number> = {
  preprocess: 10 * 60_000,
  extractFeatures: 20 * 60_000,
  train: 4 * 60 * 60_000,
  buildIndex: 20 * 60_000,
  preview: 10 * 60_000,
};

export function planRvcTraining(
  profile: RvcTrainingProfile,
  workspace: TrainingWorkspace,
  options: { steps: number; clipCount: number; batchSize: number },
): TrainingPlan {
  const steps = integerInRange(options.steps, TRAINING_STEP_MIN, TRAINING_STEP_MAX, "steps");
  const clipCount = integerInRange(options.clipCount, 1, 10_000, "clipCount");
  const batchSize = integerInRange(options.batchSize, 1, 256, "batchSize");
  assertSafeId(workspace.voiceId);
  const variables: Record<string, string> = {
    datasetDir: workspace.datasetDir,
    experimentDir: workspace.experimentDir,
    assetsDir: workspace.assetsDir,
    indexDir: workspace.indexDir,
    previewDir: workspace.previewDir,
    sampleManifest: workspace.sampleManifest,
    referenceClip: workspace.referenceClip,
    experimentName: workspace.experimentName,
    steps: String(steps),
    batchSize: String(batchSize),
    pretrainedModelPath: workspace.pretrainedModelPath ?? "",
  };

  const task: [TrainingStage, TrainingArgTemplate][] = [
    ["preprocess", profile.stages.preprocess],
    ["extractFeatures", profile.stages.extractFeatures],
    ["train", profile.stages.train],
    ["buildIndex", profile.stages.buildIndex],
    ["preview", profile.stages.preview],
  ];
  const stages = task.map(([stage, template]) => ({
    stage,
    execution: "planned" as const,
    command: {
      executable: profile.executable,
      cwd: template.cwd ?? profile.root,
      args: interpolateArgTemplate(template.argsTemplate, variables, stage),
    },
  }));
  return {
    voiceId: workspace.voiceId,
    steps,
    clipCount,
    stages,
    qualityChecks: [
      "试听后检查长音、气声、齿音和背景伪影",
      "比较标准试听后实测输出，不把训练命令成功当作音色验收",
      "发布模型时写入 SHA-256 清单和本次样本数/步数",
    ],
  };
}

/**
 * Converts a profile template into an argv array without a shell.
 * Unknown placeholders or path-like values containing NUL are rejected.
 */
export function interpolateArgTemplate(
  template: readonly string[],
  values: Readonly<Record<string, string>>,
  stage = "stage",
): string[] {
  return template.map((part) => {
    if (part.includes("\0")) throw new Error(`${stage} argument contains a NUL byte`);
    const remainder = part.replace(/\{\{[a-zA-Z][a-zA-Z0-9]*\}\}/g, "");
    if (remainder.includes("{{") || remainder.includes("}}")) {
      throw new Error(`${stage} argument has a malformed placeholder`);
    }
    const replaced = part.replace(/\{\{([a-zA-Z][a-zA-Z0-9]*)\}\}/g, (_match, name: string) => {
      if (!Object.hasOwn(values, name)) throw new Error(`${stage} argument has unknown placeholder ${name}`);
      const value = values[name];
      if (value.includes("\0")) throw new Error(`${stage} placeholder ${name} contains a NUL byte`);
      return value;
    });
    return replaced;
  });
}

export function estimateTrainingDuration(
  benchmark: DurationBenchmark,
  options: { steps: number; clipCount: number },
): TrainingEstimate {
  for (const [name, value] of Object.entries(benchmark)) {
    if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a non-negative finite number`);
  }
  if (benchmark.calibrationRatio <= 0) throw new Error("calibrationRatio must be positive");
  const steps = integerInRange(options.steps, TRAINING_STEP_MIN, TRAINING_STEP_MAX, "steps");
  const clips = integerInRange(options.clipCount, 1, 10_000, "clipCount");
  const raw =
    benchmark.fixedOverheadMs +
    benchmark.msPerClip * clips +
    benchmark.msPerStep * steps * (1 + Math.min(1, clips / 60) * 0.25);
  const expectedMs = Math.round(raw * benchmark.calibrationRatio);
  return {
    expectedMs,
    lowerMs: Math.round(expectedMs * 0.72),
    upperMs: Math.round(expectedMs * 1.32),
    calibrationRatio: benchmark.calibrationRatio,
  };
}

/**
 * Plans lossless FFmpeg extraction commands for already-validated training slices.
 * Callers execute the commands through ProcessRunner and must stop on the first failure.
 */
export function planTrainingClipExtraction(
  toolchain: RuntimeToolchain,
  inputPath: string,
  plan: TrainingSlicePlan,
  outputDir: string,
): PlannedClipExtraction {
  if (!inputPath || !outputDir) throw new Error("输入音频和切片目录不能为空");
  if (!plan.slices.length) throw new Error("没有可用于训练的切片");
  const commands = plan.slices.map((slice) => {
    const file = `${slice.id}.wav`;
    const outputPath = join(outputDir, file);
    return {
      clipId: slice.id,
      outputPath,
      command: sliceClipCommand(toolchain, inputPath, outputPath, slice.startSec, slice.durationSec),
    };
  });
  return {
    commands,
    manifest: {
      format: "whale-song-training-clips-v1",
      sourceDurationSec: plan.sourceDurationSec,
      speechDurationSec: plan.speechDurationSec,
      silenceDurationSec: plan.silenceDurationSec,
      clips: plan.slices.map((slice) => ({
        id: slice.id,
        file: `${slice.id}.wav`,
        startSec: slice.startSec,
        endSec: slice.endSec,
        durationSec: slice.durationSec,
      })),
      rejectedClipCount: plan.rejectedClipCount,
    },
  };
}

/**
 * Executes a previously planned RVC training run. Outputs must be absent before
 * execution, proving they were created by this run instead of importing an
 * existing third-party checkpoint.
 */
export class TrainingExecutor {
  readonly #runner: ProcessRunner;

  constructor(options: { runner?: ProcessRunner } = {}) {
    this.#runner = options.runner ?? new ProcessRunner();
  }

  async run(plan: TrainingPlan, options: TrainingExecutionOptions): Promise<TrainingExecutionResult> {
    const startedAt = Date.now();
    validateTrainingPlan(plan);
    const outputs = normalizeOutputs(options.outputs);
    for (const path of [outputs.modelPath, outputs.indexPath, outputs.previewPath]) {
      if (await exists(path)) {
        throw new TrainingExecutionError(
          "INVALID_PLAN",
          "训练输出文件在执行前已经存在；拒绝把旧模型当成本次训练的产物。",
        );
      }
    }
    if (options.signal.aborted) {
      throw new TrainingExecutionError("CANCELLED", "训练任务已取消。");
    }

    for (const [index, planned] of plan.stages.entries()) {
      if (options.signal.aborted) {
        throw new TrainingExecutionError("CANCELLED", "训练任务已取消。", planned.stage);
      }
      const timeoutMs = options.timeoutMs?.[planned.stage] ?? TRAINING_STAGE_TIMEOUTS[planned.stage];
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new TrainingExecutionError("INVALID_PLAN", "训练阶段超时必须为正数。", planned.stage);
      }
      options.onProgress?.({
        stage: planned.stage,
        percent: Math.round((index / TRAINING_STAGE_ORDER.length) * 100),
      });
      const result = await this.#runner.run({
        executable: planned.command.executable,
        args: planned.command.args,
        cwd: planned.command.cwd,
        timeoutMs,
        signal: options.signal,
      });
      if (result.cancelled || options.signal.aborted) {
        throw new TrainingExecutionError("CANCELLED", "训练任务已取消。", planned.stage);
      }
      if (result.timedOut) {
        throw new TrainingExecutionError("TOOL_TIMEOUT", "训练阶段超时。", planned.stage);
      }
      if (result.spawnError || result.exitCode !== 0) {
        throw new TrainingExecutionError(
          "TOOL_FAILED",
          result.stderr.trim().slice(-500) || result.spawnError || `训练进程退出码 ${result.exitCode}`,
          planned.stage,
        );
      }
    }

    for (const [label, path] of [
      ["模型", outputs.modelPath],
      ["索引", outputs.indexPath],
      ["试听", outputs.previewPath],
    ] as const) {
      try {
        const info = await stat(path);
        if (!info.isFile() || info.size <= 0) throw new Error("missing");
      } catch {
        throw new TrainingExecutionError("OUTPUT_MISSING", `训练流程结束但没有生成${label}文件。`);
      }
    }
    const [modelSha256, indexSha256] = await Promise.all([
      sha256File(outputs.modelPath),
      sha256File(outputs.indexPath),
    ]);
    const now = options.now?.() ?? new Date();
    if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
      throw new TrainingExecutionError("OUTPUT_MISSING", "无法生成模型完成时间。");
    }
    const manifest: ManagedModelManifest = {
      format: "whale-song-rvc-v1",
      voiceId: plan.voiceId,
      createdBy: "whale-song-training",
      modelSha256,
      indexSha256,
      steps: plan.steps,
      clipCount: plan.clipCount,
      createdAt: now.toISOString(),
    };
    options.onProgress?.({ stage: "preview", percent: 100 });
    return {
      ...outputs,
      voiceId: plan.voiceId,
      elapsedMs: Date.now() - startedAt,
      manifest,
    };
  }
}

/**
 * Calibrates a local benchmark from an actually completed training task.
 * The ratio is bounded and smoothed so one outlier cannot make estimates collapse.
 */
export function calibrateTrainingBenchmark(
  benchmark: DurationBenchmark,
  actualMs: number,
  planned: { steps: number; clipCount: number },
  weight = 0.25,
): DurationBenchmark {
  if (!Number.isFinite(actualMs) || actualMs <= 0) throw new Error("actualMs must be positive");
  if (!Number.isFinite(weight) || weight <= 0 || weight > 1) throw new Error("weight must be in (0, 1]");
  const baseline = { ...benchmark, calibrationRatio: 1 };
  const predicted = estimateTrainingDuration(baseline, planned).expectedMs;
  const observedRatio = clamp(actualMs / predicted, 0.5, 2);
  return {
    ...benchmark,
    calibrationRatio: benchmark.calibrationRatio * (1 - weight) + observedRatio * weight,
  };
}

/**
 * The only models accepted by the music pipeline are created by this plugin and
 * match their manifest. Arbitrary third-party PyTorch checkpoints are rejected.
 */
export function assertManagedVoiceModel(
  manifest: unknown,
  expected: { voiceId: string; modelSha256: string; indexSha256?: string },
): asserts manifest is ManagedModelManifest {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) throw new Error("音色缺少管理清单。");
  const value = manifest as Record<string, unknown>;
  if (value.format !== "whale-song-rvc-v1") throw new Error("仅支持鲸鱼歌声自训流程生成的音色。");
  if (value.createdBy !== "whale-song-training") throw new Error("拒绝导入未经本插件训练或验证的第三方模型。");
  if (value.voiceId !== expected.voiceId) throw new Error("音色清单 ID 与模型目录不一致。");
  if (!/^[a-f0-9]{64}$/.test(String(value.modelSha256))) throw new Error("音色模型哈希格式无效。");
  if (value.modelSha256 !== expected.modelSha256) throw new Error("音色模型哈希与清单不一致。");
  if (expected.indexSha256 && value.indexSha256 !== expected.indexSha256) {
    throw new Error("音色索引哈希与清单不一致。");
  }
}

function integerInRange(value: number, min: number, max: number, name: string): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function validateTrainingPlan(plan: TrainingPlan): void {
  if (!plan || typeof plan !== "object") {
    throw new TrainingExecutionError("INVALID_PLAN", "训练计划无效。");
  }
  try {
    assertSafeId(plan.voiceId);
  } catch {
    throw new TrainingExecutionError("INVALID_PLAN", "音色 ID 必须是插件生成的目录 ID。");
  }
  integerInRange(plan.steps, TRAINING_STEP_MIN, TRAINING_STEP_MAX, "steps");
  integerInRange(plan.clipCount, 1, 10_000, "clipCount");
  if (!Array.isArray(plan.stages) || plan.stages.length !== TRAINING_STAGE_ORDER.length) {
    throw new TrainingExecutionError("INVALID_PLAN", "训练计划必须包含完整且有序的五个阶段。");
  }
  for (const [index, planned] of plan.stages.entries()) {
    if (!planned || typeof planned !== "object") {
      throw new TrainingExecutionError("INVALID_PLAN", "训练阶段为空或格式无效。");
    }
    if (
      planned.stage !== TRAINING_STAGE_ORDER[index] ||
      planned.execution !== "planned" ||
      !planned.command ||
      !planned.command.executable ||
      !Array.isArray(planned.command.args)
    ) {
      throw new TrainingExecutionError("INVALID_PLAN", "训练阶段顺序或命令格式无效。", planned.stage ?? null);
    }
  }
}

function normalizeOutputs(outputs: TrainingOutputs): TrainingOutputs {
  if (!outputs || typeof outputs !== "object") {
    throw new TrainingExecutionError("INVALID_PLAN", "训练输出位置无效。");
  }
  const normalized = {
    modelPath: resolve(String(outputs.modelPath ?? "")),
    indexPath: resolve(String(outputs.indexPath ?? "")),
    previewPath: resolve(String(outputs.previewPath ?? "")),
  };
  for (const [name, value] of Object.entries(normalized)) {
    if (!String(outputs[name as keyof TrainingOutputs] ?? "").trim() || value.includes("\0")) {
      throw new TrainingExecutionError("INVALID_PLAN", "训练输出路径不能为空。");
    }
  }
  const keys = Object.values(normalized).map((path) =>
    process.platform === "win32" ? path.toLowerCase() : path,
  );
  if (new Set(keys).size !== keys.length) {
    throw new TrainingExecutionError("INVALID_PLAN", "模型、索引和试听输出不能共用同一路径。");
  }
  return normalized;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new TrainingExecutionError("INVALID_PLAN", "无法检查训练输出路径。");
  }
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

function assertSafeId(value: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/.test(value)) throw new Error("voiceId must be a generated opaque ID");
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

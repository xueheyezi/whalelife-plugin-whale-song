/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { chmod, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProcessRunResult } from "../../src/audio/runner.ts";
import type {
  TrainingCommand,
  TrainingCommandRunner,
} from "../../src/training/process.ts";
import type { TrainingEnvironment } from "../../src/training/types.ts";

const REQUIRED_FILES = [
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
];

const CONFIG = JSON.stringify(
  {
    train: {
      log_interval: 200,
      batch_size: 4,
    },
    data: {
      sampling_rate: 40000,
      hop_length: 400,
    },
    model: {
      gin_channels: 256,
      spk_embed_dim: 109,
    },
  },
  null,
  2,
);

export function pcm16Wav(durationSec: number, sampleRate = 44_100): Buffer {
  if (!Number.isFinite(durationSec) || durationSec <= 0) throw new Error("invalid duration");
  const sampleCount = Math.round(durationSec * sampleRate);
  const dataBytes = sampleCount * 2;
  const output = Buffer.alloc(44 + dataBytes);
  output.write("RIFF", 0, "ascii");
  output.writeUInt32LE(36 + dataBytes, 4);
  output.write("WAVE", 8, "ascii");
  output.write("fmt ", 12, "ascii");
  output.writeUInt32LE(16, 16);
  output.writeUInt16LE(1, 20);
  output.writeUInt16LE(1, 22);
  output.writeUInt32LE(sampleRate, 24);
  output.writeUInt32LE(sampleRate * 2, 28);
  output.writeUInt16LE(2, 32);
  output.writeUInt16LE(16, 34);
  output.write("data", 36, "ascii");
  output.writeUInt32LE(dataBytes, 40);
  return output;
}

export async function createFakeRvcEnvironment(root: string): Promise<{
  environment: TrainingEnvironment;
  rvcRoot: string;
}> {
  const rvcRoot = join(root, "rvc");
  for (const relative of REQUIRED_FILES) {
    const target = join(rvcRoot, ...relative.split("/"));
    await mkdir(join(target, ".."), { recursive: true });
    await writeFile(
      target,
      relative === "configs/v1/40k.json" ? CONFIG : Buffer.alloc(32, 1),
    );
  }
  for (const directory of [
    "assets/weights",
    "assets/indices",
    "logs",
  ]) {
    await mkdir(join(rvcRoot, ...directory.split("/")), { recursive: true });
  }
  const toolDir = join(root, "tools");
  await mkdir(toolDir, { recursive: true });
  const ffmpeg = join(toolDir, "ffmpeg.exe");
  const ffprobe = join(toolDir, "ffprobe.exe");
  const rvcPython = join(toolDir, "python.exe");
  await Promise.all([
    writeFile(ffmpeg, "fake"),
    writeFile(ffprobe, "fake"),
    writeFile(rvcPython, "fake"),
  ]);
  await Promise.all([
    chmod(ffmpeg, 0o755),
    chmod(ffprobe, 0o755),
    chmod(rvcPython, 0o755),
  ]);
  return {
    rvcRoot,
    environment: { ffmpeg, ffprobe, rvcPython, rvcRoot },
  };
}

export interface FakeRunnerHooks {
  sourceDurationSec?: number;
  blockTraining?: boolean;
  onTrainingStarted?: (signal: AbortSignal | undefined) => void;
  onCommand?: (command: TrainingCommand) => void;
  failStage?: string;
}

export class FakeRvcRunner implements TrainingCommandRunner {
  readonly calls: TrainingCommand[] = [];
  readonly hooks: FakeRunnerHooks;
  attemptsToBlock = 0;

  constructor(hooks: FakeRunnerHooks = {}) {
    this.hooks = hooks;
    this.attemptsToBlock = hooks.blockTraining ? 1 : 0;
  }

  async run(command: TrainingCommand): Promise<ProcessRunResult> {
    this.calls.push(command);
    this.hooks.onCommand?.(command);
    if (command.signal?.aborted) return result({ cancelled: true });
    const executable = command.executable.toLowerCase();
    if (executable.endsWith("ffprobe.exe") || executable.endsWith("ffprobe")) {
      return result({ stdout: `${this.hooks.sourceDurationSec ?? 35}\n` });
    }
    if (executable.endsWith("ffmpeg.exe") || executable.endsWith("ffmpeg")) {
      if (command.args.some((arg) => arg.includes("silencedetect="))) {
        return result({ stderr: "" });
      }
      const durationIndex = command.args.indexOf("-t");
      const duration = durationIndex >= 0 ? Number(command.args[durationIndex + 1]) : 10;
      const output = command.args.at(-1)!;
      command.onLine?.("frame=1", "stderr");
      await writeFile(output, pcm16Wav(duration));
      return result();
    }

    const script = command.args[0];
    if (script === "train/preprocess.py") {
      if (this.shouldFail("preprocess")) return failed(command, "preprocess failed");
      const experimentDir = command.args[4]!;
      await mkdir(join(experimentDir, "0_gt_wavs"), { recursive: true });
      await mkdir(join(experimentDir, "1_16k_wavs"), { recursive: true });
      const chunks = 2;
      for (let index = 0; index < chunks; index += 1) {
        await writeFile(join(experimentDir, "0_gt_wavs", `0_${index}.wav`), Buffer.alloc(150_000, 1));
        await writeFile(join(experimentDir, "1_16k_wavs", `0_${index}.wav`), Buffer.alloc(150_000, 1));
        command.onLine?.(`[数据切分] 进度：${index + 1}/${chunks}`, "stderr");
      }
      return result();
    }
    if (script === "train/dataset/extract_f0.py") {
      if (this.shouldFail("extractF0")) return failed(command, "f0 failed");
      const experimentDir = command.args[5]!;
      await mkdir(join(experimentDir, "2a_f0"), { recursive: true });
      await mkdir(join(experimentDir, "2b-f0nsf"), { recursive: true });
      for (const [index, name] of ["0_0", "0_1"].entries()) {
        await writeFile(join(experimentDir, "2a_f0", `${name}.wav.npy`), Buffer.from("npy"));
        await writeFile(join(experimentDir, "2b-f0nsf", `${name}.wav.npy`), Buffer.from("npy"));
        command.onLine?.(`[F0提取] 进度：${index + 1}/2`, "stderr");
      }
      return result();
    }
    if (script === "train/dataset/extract_hubert_feature.py") {
      if (this.shouldFail("extractHubert")) return failed(command, "hubert failed");
      const experimentDir = command.args[5]!;
      await mkdir(join(experimentDir, "3_feature768"), { recursive: true });
      for (const [index, name] of ["0_0", "0_1"].entries()) {
        await writeFile(join(experimentDir, "3_feature768", `${name}.npy`), Buffer.from("npy"));
        command.onLine?.(`[HuBERT特征] 进度：${index + 1}/2`, "stderr");
      }
      return result();
    }
    if (script === "train/train.py") {
      if (this.shouldFail("train")) return failed(command, "train failed");
      if (this.attemptsToBlock > 0) {
        this.attemptsToBlock -= 1;
        this.hooks.onTrainingStarted?.(command.signal);
        return new Promise((resolve) => {
          const done = () => resolve(result({ cancelled: true }));
          if (command.signal?.aborted) done();
          else command.signal?.addEventListener("abort", done, { once: true });
        });
      }
      const experimentName = command.args[command.args.indexOf("-e") + 1]!;
      const totalEpochs = Number(command.args[command.args.indexOf("-te") + 1]);
      const weightsDir = join(command.cwd, "assets", "weights");
      await mkdir(weightsDir, { recursive: true });
      command.onLine?.(
        `训练轮次：${Math.max(1, Math.floor(totalEpochs / 2))} [50.0%]`,
        "stderr",
      );
      command.onLine?.(`训练轮次：${totalEpochs} [100.0%]`, "stderr");
      await writeFile(join(weightsDir, `${experimentName}.pth`), Buffer.alloc(64, 7));
      await writeFile(
        join(weightsDir, `${experimentName}_e${Math.max(1, Math.floor(totalEpochs / 2))}_s1.pth`),
        Buffer.alloc(32, 8),
      );
      return result();
    }
    if (script === "train/train_index.py") {
      if (this.shouldFail("buildIndex")) return failed(command, "index failed");
      const experimentName = command.args[1]!;
      const version = command.args[2]!;
      const experimentDir = join(command.cwd, "logs", experimentName);
      await writeFile(
        join(experimentDir, `added_IVF1_Flat_nprobe_1_${experimentName}_${version}.index`),
        Buffer.alloc(48, 3),
      );
      return result();
    }
    if (script === "infer/cli.py") {
      if (this.shouldFail("preview")) return failed(command, "preview failed");
      const output = command.args[command.args.indexOf("--output") + 1]!;
      await writeFile(output, pcm16Wav(12));
      return result();
    }
    return failed(command, `unrecognized command ${script}`);
  }

  shouldFail(stage: string): boolean {
    return this.hooks.failStage === stage;
  }
}

function failed(command: TrainingCommand, message: string): ProcessRunResult {
  command.onLine?.(message, "stderr");
  return result({ exitCode: 1, stderr: message });
}

export function result(overrides: Partial<ProcessRunResult> = {}): ProcessRunResult {
  return {
    exitCode: 0,
    terminatingSignal: null,
    stdout: "",
    stderr: "",
    durationMs: 1,
    timedOut: false,
    cancelled: false,
    outputTruncated: false,
    spawnError: null,
    ...overrides,
  };
}

export async function rvcWorkspaceNames(rvcRoot: string): Promise<string[]> {
  try {
    return await readdir(join(rvcRoot, "logs"));
  } catch {
    return [];
  }
}

export async function readManifest(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
}

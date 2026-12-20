/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { open, lstat, mkdir, readdir, realpath, stat, unlink } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  parseSilenceDetect,
  planTrainingSlices,
  type ExcludedRange,
  type SliceRange,
  type TrainingSlicePlan,
} from "../audio/slice.ts";
import { parseWavHeader } from "../audio/wav.ts";
import type { TrainingCommand, TrainingCommandRunner } from "./process.ts";
import type {
  PreparedAudioAnalysis,
  TrainingEnvironment,
  TrainingInputSource,
} from "./types.ts";

export const TRAINING_CLIP_MIN_SEC = 10;
export const TRAINING_CLIP_MAX_SEC = 20;
const SILENCE_OUTPUT_LIMIT = 16 * 1024 * 1024;
const SOURCE_AUDIO_EXTENSIONS = new Set([
  ".wav",
  ".mp3",
  ".flac",
  ".m4a",
  ".ogg",
  ".aac",
  ".opus",
  ".wma",
  ".mp4",
  ".mkv",
  ".webm",
]);

export class TrainingAudioPreparationError extends Error {
  readonly code:
    | "INVALID_INPUT"
    | "TOOL_FAILED"
    | "TOOL_TIMEOUT"
    | "CANCELLED"
    | "NO_USABLE_AUDIO";

  constructor(
    code: TrainingAudioPreparationError["code"],
    message: string,
  ) {
    super(message);
    this.name = "TrainingAudioPreparationError";
    this.code = code;
  }
}

type PlannedClip = {
  sourcePath: string;
  startSec: number;
  endSec: number;
  durationSec: number;
  localId: string;
};

export interface PrepareTrainingAudioOptions {
  environment: TrainingEnvironment;
  sources: readonly TrainingInputSource[];
  datasetDir: string;
  maxClipCount: number;
  maxSourceDurationSec: number;
  maxSourceFiles: number;
  silenceNoiseDb: number;
  silenceMinDurationSec: number;
  signal: AbortSignal;
  runner: TrainingCommandRunner;
  onProgress?: (event: {
    phase: "resolve" | "probe" | "silence" | "slice";
    completed: number;
    total: number;
    message: string;
  }) => void;
}

export async function prepareTrainingAudio(
  options: PrepareTrainingAudioOptions,
): Promise<PreparedAudioAnalysis> {
  validatePositiveInteger(options.maxClipCount, 1, 1_000, "训练片段上限");
  validatePositiveInteger(options.maxSourceFiles, 1, 1_000, "训练音频文件上限");
  if (
    !Number.isFinite(options.maxSourceDurationSec) ||
    options.maxSourceDurationSec < TRAINING_CLIP_MIN_SEC ||
    options.maxSourceDurationSec > 24 * 60 * 60
  ) {
    throw new TrainingAudioPreparationError("INVALID_INPUT", "训练音频总时长上限设置无效。");
  }
  if (!Number.isFinite(options.silenceNoiseDb) || options.silenceNoiseDb < -90 || options.silenceNoiseDb > -10) {
    throw new TrainingAudioPreparationError("INVALID_INPUT", "静音检测阈值设置无效。");
  }
  if (
    !Number.isFinite(options.silenceMinDurationSec) ||
    options.silenceMinDurationSec < 0.1 ||
    options.silenceMinDurationSec > 5
  ) {
    throw new TrainingAudioPreparationError("INVALID_INPUT", "静音最短时长设置无效。");
  }

  options.onProgress?.({ phase: "resolve", completed: 0, total: 1, message: "正在检查训练音频" });
  const sourceFiles = await resolveTrainingSources(options.sources, options.maxSourceFiles);
  if (!sourceFiles.length) {
    throw new TrainingAudioPreparationError("INVALID_INPUT", "没有找到可读取的训练音频。");
  }
  options.onProgress?.({ phase: "resolve", completed: 1, total: 1, message: "训练音频已通过路径检查" });
  await mkdir(options.datasetDir, { recursive: true });

  let totalDuration = 0;
  let totalSpeech = 0;
  let totalSilence = 0;
  let rejectedClipCount = 0;
  const excluded: ExcludedRange[] = [];
  const excludedSources: PreparedAudioAnalysis["excludedSources"] = [];
  const plannedClips: PlannedClip[] = [];

  for (const [index, sourcePath] of sourceFiles.entries()) {
    checkCancelled(options.signal);
    options.onProgress?.({
      phase: "probe",
      completed: index,
      total: sourceFiles.length,
      message: `正在读取训练音频 ${index + 1}/${sourceFiles.length}`,
    });
    const durationSec = await probeDuration(options, sourcePath);
    totalDuration += durationSec;
    if (totalDuration > options.maxSourceDurationSec) {
      throw new TrainingAudioPreparationError(
        "INVALID_INPUT",
        `训练音频总时长超过 ${Math.round(options.maxSourceDurationSec / 60)} 分钟上限。`,
      );
    }

    options.onProgress?.({
      phase: "silence",
      completed: index,
      total: sourceFiles.length,
      message: `正在分析静音与停顿 ${index + 1}/${sourceFiles.length}`,
    });
    const silenceResult = await runAudioCommand(options.runner, {
      executable: options.environment.ffmpeg,
      args: [
        "-hide_banner",
        "-nostats",
        "-i",
        sourcePath,
        "-vn",
        "-af",
        `silencedetect=noise=${formatNumber(options.silenceNoiseDb)}dB:d=${formatNumber(options.silenceMinDurationSec)}`,
        "-f",
        "null",
        "-",
      ],
      cwd: dirname(sourcePath),
      timeoutMs: 30 * 60_000,
      signal: options.signal,
      maxOutputBytes: SILENCE_OUTPUT_LIMIT,
      secrets: [sourcePath],
    });
    if (silenceResult.outputTruncated) {
      throw new TrainingAudioPreparationError(
        "TOOL_FAILED",
        "静音分析输出过大，无法可靠切片；请拆分音频后再训练。",
      );
    }
    const silences = parseSilenceDetect(silenceResult.stderr);
    const plan = planTrainingSlices({
      durationSec,
      silences,
      minSec: TRAINING_CLIP_MIN_SEC,
      maxSec: TRAINING_CLIP_MAX_SEC,
      preferredSec: 15,
      minSilenceSec: options.silenceMinDurationSec,
      contextSec: 0.12,
    });
    totalSpeech += plan.speechDurationSec;
    totalSilence += plan.silenceDurationSec;
    rejectedClipCount += plan.rejectedClipCount;
    excluded.push(
      ...plan.excluded.map((range, excludedIndex) => ({
        ...range,
        id: `excluded-${String(excluded.length + excludedIndex + 1).padStart(4, "0")}`,
      })),
    );
    if (!plan.slices.length) {
      excludedSources.push({
        source: basename(sourcePath),
        durationSec,
        reason: plan.excluded[0]?.reason ?? "silent",
      });
      continue;
    }
    plannedClips.push(
      ...plan.slices.map((slice) => ({
        sourcePath,
        startSec: slice.startSec,
        endSec: slice.endSec,
        durationSec: slice.durationSec,
        localId: slice.id,
      })),
    );
    if (plannedClips.length > options.maxClipCount) {
      throw new TrainingAudioPreparationError(
        "INVALID_INPUT",
        `自动切片将得到 ${plannedClips.length} 段，超过 ${options.maxClipCount} 段上限；请拆分或精简样本。`,
      );
    }
  }

  if (!plannedClips.length) {
    throw new TrainingAudioPreparationError(
      "NO_USABLE_AUDIO",
      `没有得到可用的 10–20 秒人声片段，已排除 ${excludedSources.length} 个过短、静音或无法切分的音频。`,
    );
  }

  const successfulSlices: SliceRange[] = [];
  let clippedSamples = 0;
  let countedSamples = 0;
  let rejectedDurationSec = 0;
  for (const [index, clip] of plannedClips.entries()) {
    checkCancelled(options.signal);
    const clipNumber = successfulSlices.length + 1;
    const outputPath = join(
      options.datasetDir,
      `clip-${String(clipNumber).padStart(4, "0")}.wav`,
    );
    options.onProgress?.({
      phase: "slice",
      completed: index,
      total: plannedClips.length,
      message: `正在生成训练片段 ${index + 1}/${plannedClips.length}`,
    });
    try {
      await runAudioCommand(options.runner, {
        executable: options.environment.ffmpeg,
        args: [
          "-hide_banner",
          "-y",
          "-ss",
          formatNumber(clip.startSec),
          "-t",
          formatNumber(clip.durationSec),
          "-i",
          clip.sourcePath,
          "-vn",
          "-ar",
          "44100",
          "-ac",
          "1",
          "-c:a",
          "pcm_s16le",
          outputPath,
        ],
        cwd: dirname(outputPath),
        timeoutMs: 10 * 60_000,
        signal: options.signal,
        secrets: [clip.sourcePath, outputPath],
      });
      const measured = await measurePcm16Wav(outputPath);
      if (
        measured.durationSec < TRAINING_CLIP_MIN_SEC - 0.25 ||
        measured.durationSec > TRAINING_CLIP_MAX_SEC + 0.25
      ) {
        throw new TrainingAudioPreparationError(
          "TOOL_FAILED",
          "抽取片段时长不在 10–20 秒安全范围内。",
        );
      }
      clippedSamples += measured.clippedSamples;
      countedSamples += measured.sampleCount;
      successfulSlices.push({
        id: `clip-${String(clipNumber).padStart(4, "0")}`,
        startSec: clip.startSec,
        endSec: clip.endSec,
        durationSec: clip.durationSec,
      });
    } catch (error) {
      if (
        error instanceof TrainingAudioPreparationError &&
        (error.code === "CANCELLED" || error.code === "TOOL_TIMEOUT")
      ) {
        throw error;
      }
      rejectedClipCount += 1;
      rejectedDurationSec += clip.durationSec;
      await unlink(outputPath).catch(() => undefined);
    }
  }

  if (!successfulSlices.length) {
    throw new TrainingAudioPreparationError(
      "NO_USABLE_AUDIO",
      "所有音频片段都未能通过解码与 WAV 完整性检查，请更换原始音频。",
    );
  }
  options.onProgress?.({
    phase: "slice",
    completed: plannedClips.length,
    total: plannedClips.length,
    message: `已准备 ${successfulSlices.length} 个 10–20 秒训练片段`,
  });
  const aggregatePlan: TrainingSlicePlan = {
    sourceDurationSec: totalDuration,
    speechDurationSec: Math.max(0, totalSpeech - rejectedDurationSec),
    silenceDurationSec: totalSilence,
    slices: successfulSlices,
    excluded,
    rejectedClipCount,
  };
  return {
    plan: aggregatePlan,
    excludedSources,
    clippingRatio: countedSamples > 0 ? clippedSamples / countedSamples : 0,
    audioFiles: sourceFiles.length,
  };
}

export async function resolveTrainingSources(
  sources: readonly TrainingInputSource[],
  maxSourceFiles: number,
): Promise<string[]> {
  if (!sources.length) {
    throw new TrainingAudioPreparationError("INVALID_INPUT", "请选择长音频或包含人声样本的文件夹。");
  }
  const files: string[] = [];
  const seen = new Set<string>();
  const pendingDirectories: Array<{ path: string; allowedRoot: string; remaining: number }> = [];

  for (const source of sources) {
    if (!source || typeof source.path !== "string" || !source.path.trim()) {
      throw new TrainingAudioPreparationError("INVALID_INPUT", "训练音频路径无效。");
    }
    const lexical = resolvePath(source.path, "训练音频路径");
    let allowedRoot: string | undefined;
    if (source.allowedRoot !== undefined) {
      const lexicalRoot = resolvePath(source.allowedRoot, "训练音频允许目录");
      assertWithin(lexical, lexicalRoot, true);
      allowedRoot = await canonicalRoot(lexicalRoot);
    }
    let resolved: string;
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      resolved = await realpath(lexical);
      if (allowedRoot) assertWithin(resolved, allowedRoot, true);
      info = await stat(resolved);
    } catch (error) {
      if (error instanceof TrainingAudioPreparationError) throw error;
      throw new TrainingAudioPreparationError("INVALID_INPUT", "选择的训练音频或文件夹不存在或无法读取。");
    }
    if (info.isDirectory()) {
      pendingDirectories.push({
        path: resolved,
        allowedRoot: allowedRoot ?? resolved,
        remaining: maxSourceFiles - files.length,
      });
      continue;
    }
    if (!info.isFile() || info.size <= 0) {
      throw new TrainingAudioPreparationError("INVALID_INPUT", "训练音频必须是非空普通文件。");
    }
    addFile(resolved, seen, files, maxSourceFiles);
  }

  while (pendingDirectories.length) {
    const directory = pendingDirectories.shift()!;
    const entries = await readdir(directory.path, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const candidate = join(directory.path, entry.name);
      let linkInfo: Awaited<ReturnType<typeof lstat>>;
      try {
        linkInfo = await lstat(candidate);
      } catch {
        continue;
      }
      if (linkInfo.isSymbolicLink()) continue;
      if (linkInfo.isDirectory()) {
        pendingDirectories.push({
          path: candidate,
          allowedRoot: directory.allowedRoot,
          remaining: maxSourceFiles - files.length,
        });
        continue;
      }
      if (!linkInfo.isFile() || linkInfo.size <= 0) continue;
      if (!SOURCE_AUDIO_EXTENSIONS.has(extname(entry.name).toLowerCase())) continue;
      addFile(candidate, seen, files, maxSourceFiles);
    }
  }
  return files;
}

async function probeDuration(
  options: PrepareTrainingAudioOptions,
  sourcePath: string,
): Promise<number> {
  const result = await runAudioCommand(options.runner, {
    executable: options.environment.ffprobe,
    args: [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      sourcePath,
    ],
    cwd: dirname(sourcePath),
    timeoutMs: 60_000,
    signal: options.signal,
    secrets: [sourcePath],
  });
  const match = /(?:^|\s)(\d+(?:\.\d+)?)(?:\s|$)/.exec(
    `${result.stdout}\n${result.stderr}`.trim(),
  );
  const duration = match ? Number(match[1]) : Number.NaN;
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new TrainingAudioPreparationError("INVALID_INPUT", "音频无法读取或时长无效，已停止分析。");
  }
  return duration;
}

async function runAudioCommand(
  runner: TrainingCommandRunner,
  command: TrainingCommand,
): Promise<{
  stdout: string;
  stderr: string;
  outputTruncated: boolean;
}> {
  if (command.signal?.aborted) {
    throw new TrainingAudioPreparationError("CANCELLED", "训练任务已取消。");
  }
  const result = await runner.run(command);
  if (result.cancelled || command.signal?.aborted) {
    throw new TrainingAudioPreparationError("CANCELLED", "训练任务已取消。");
  }
  if (result.timedOut) {
    throw new TrainingAudioPreparationError("TOOL_TIMEOUT", "训练音频预处理阶段超时。");
  }
  if (result.spawnError || result.exitCode !== 0) {
    throw new TrainingAudioPreparationError(
      "TOOL_FAILED",
      "FFmpeg/FFprobe 无法读取或处理当前训练音频。",
    );
  }
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    outputTruncated: result.outputTruncated,
  };
}

async function measurePcm16Wav(path: string): Promise<{
  durationSec: number;
  sampleCount: number;
  clippedSamples: number;
}> {
  const handle = await open(path, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size < 44) throw new Error("invalid WAV size");
    const headerBytes = new Uint8Array(Math.min(65_536, info.size));
    await handle.read(headerBytes, 0, headerBytes.length, 0);
    const header = parseWavHeader(headerBytes, info.size);
    if (header.bitsPerSample !== 16 || header.channels !== 1) {
      throw new Error("training clips must be mono 16-bit PCM");
    }
    const dataOffset = findDataOffset(Buffer.from(headerBytes.buffer));
    if (dataOffset < 0 || dataOffset + header.dataBytes > info.size) {
      throw new Error("invalid WAV data chunk");
    }
    let offset = dataOffset;
    const remaining = header.dataBytes;
    const chunk = Buffer.allocUnsafe(256 * 1024);
    let carry: number | null = null;
    let bytesLeft = remaining;
    let sampleCount = 0;
    let clippedSamples = 0;
    while (bytesLeft > 0) {
      const requested = Math.min(chunk.length, bytesLeft);
      const { bytesRead } = await handle.read(chunk, 0, requested, offset);
      if (bytesRead <= 0) throw new Error("truncated WAV payload");
      offset += bytesRead;
      bytesLeft -= bytesRead;
      let cursor = 0;
      if (carry !== null && bytesRead > 0) {
        const value = carry | (chunk[0]! << 8);
        countSample(value, (clipped) => {
          clippedSamples += clipped;
          sampleCount += 1;
        });
        cursor = 1;
        carry = null;
      }
      for (; cursor + 1 < bytesRead; cursor += 2) {
        const value = chunk.readInt16LE(cursor);
        if (value === -32768 || value === 32767) {
          clippedSamples += 1;
        }
        sampleCount += 1;
      }
      if (cursor < bytesRead) carry = chunk[cursor]!;
    }
    if (carry !== null) throw new Error("unaligned WAV payload");
    return {
      durationSec: header.durationSec,
      sampleCount,
      clippedSamples,
    };
  } finally {
    await handle.close();
  }
}

function countSample(value: number, accept: (clipped: number) => void): void {
  accept(value === -32768 || value === 32767 ? 1 : 0);
}

function findDataOffset(buffer: Buffer): number {
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    if (id === "data") return offset + 8;
    offset += 8 + size + (size % 2);
  }
  return -1;
}

function addFile(
  path: string,
  seen: Set<string>,
  files: string[],
  maxSourceFiles: number,
): void {
  const key = process.platform === "win32" ? path.toLowerCase() : path;
  if (seen.has(key)) return;
  if (files.length >= maxSourceFiles) {
    throw new TrainingAudioPreparationError(
      "INVALID_INPUT",
      `训练音频文件数量超过 ${maxSourceFiles} 个上限。`,
    );
  }
  seen.add(key);
  files.push(path);
}

async function canonicalRoot(root: string): Promise<string> {
  try {
    const info = await stat(root);
    if (!info.isDirectory()) throw new Error("not a directory");
    return await realpath(root);
  } catch {
    throw new TrainingAudioPreparationError("INVALID_INPUT", "训练音频允许目录不存在或不是文件夹。");
  }
}

function resolvePath(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed) || !isAbsolute(trimmed)) {
    throw new TrainingAudioPreparationError("INVALID_INPUT", `${label}必须是主机上的绝对路径。`);
  }
  return resolve(trimmed);
}

function assertWithin(candidate: string, root: string, allowEqual: boolean): void {
  let left = resolve(candidate);
  let right = resolve(root);
  if (process.platform === "win32") {
    left = left.toLowerCase();
    right = right.toLowerCase();
  }
  const rel = relative(right, left);
  const outside =
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel) ||
    (!allowEqual && rel === "");
  if (outside) {
    throw new TrainingAudioPreparationError("INVALID_INPUT", "训练音频路径越过了允许的文件夹范围。");
  }
}

function checkCancelled(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new TrainingAudioPreparationError("CANCELLED", "训练任务已取消。");
  }
}

function validatePositiveInteger(value: number, min: number, max: number, label: string): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new TrainingAudioPreparationError("INVALID_INPUT", `${label}必须在 ${min}–${max} 之间。`);
  }
}

function formatNumber(value: number): string {
  return Number(value.toFixed(3)).toString();
}

/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { ProcessRunner, type ProcessRunResult } from "./runner.ts";
import { renderStudioMix, rebalanceHarmony } from "./studio.ts";
import { singingEffects } from "./effects.ts";
import {
  canonicalAudioDigestCommand,
  cleanVocalCommand,
  clipCommand,
  exportMp3Command,
  ffprobeDurationCommand,
  karaokeSeparateCommand,
  measureLufsCommand,
  mixCommand,
  msstSeparateCommand,
  normalizeGainCommand,
  parseIntegratedLufs,
  rvcConvertCommand,
} from "./toolchain.ts";
import {
  AudioPipelineError,
  type CommandSpec,
  type CoverRecipe,
  type CoverInput,
  type CoverOutput,
  type CoverRunContext,
  type CoverStage,
} from "./types.ts";

export const COVER_PIPELINE_VERSION = "1.4.1";

const STAGE_TIMEOUTS: Record<CoverStage, number> = {
  probe: 30_000,
  clip: 180_000,
  separate: 1_800_000,
  harmony: 1_800_000,
  convert: 1_200_000,
  postprocess: 300_000,
  mix: 300_000,
  export: 300_000,
};

/**
 * One complete cover run. Every heavy process is serialized by the caller's GPU
 * worker; this module owns stage order, cancellation and atomic publication.
 */
export class CoverPipeline {
  readonly #runner: ProcessRunner;

  constructor(options: { runner?: ProcessRunner } = {}) {
    this.#runner = options.runner ?? new ProcessRunner();
  }

  async run(input: CoverInput, context: CoverRunContext): Promise<CoverOutput> {
    validateInput(input);
    throwIfCancelled(context.signal);
    const workDir = resolve(input.workDir);
    const finalRoot = resolve(input.finalRoot);
    const stageRoot = join(workDir, "stages");
    await mkdir(stageRoot, { recursive: true });
    await ensureSource(input.sourcePath);

    const emit = (stage: CoverStage, percent: number, message: string) =>
      context.onProgress?.({ stage, percent, message });
    const runCommand = async (
      stage: CoverStage,
      spec: CommandSpec,
      secrets: readonly string[] = [],
    ): Promise<ProcessRunResult> => {
      throwIfCancelled(context.signal);
      const result = await this.#runner.run({
        ...spec,
        timeoutMs: STAGE_TIMEOUTS[stage],
        signal: context.signal,
        secrets,
      });
      if (result.cancelled || context.signal.aborted) {
        throw new AudioPipelineError("CANCELLED", `任务在“${stage}”阶段被取消。`, { stage });
      }
      if (result.timedOut) {
        throw new AudioPipelineError(
          "TOOL_TIMEOUT",
          `“${stage}”阶段超过 ${Math.round(STAGE_TIMEOUTS[stage] / 1000)} 秒仍未完成。`,
          { stage },
        );
      }
      if (result.spawnError || result.exitCode !== 0) {
        const detail = result.stderr.trim().slice(-600) || result.spawnError || `exit ${result.exitCode}`;
        throw new AudioPipelineError("TOOL_FAILED", `“${stage}”阶段执行失败：${detail}`, { stage });
      }
      return result;
    };
    const requireCommandOutput = async (stage: CoverStage, path: string) => {
      try {
        const info = await stat(path);
        if (!info.isFile() || info.size <= 0) throw new Error("missing");
      } catch {
        throw new AudioPipelineError("MISSING_OUTPUT", `“${stage}”阶段没有生成预期音频。`, { stage });
      }
    };
    const locate = (stage: CoverStage, root: string, names: readonly string[]) =>
      findFileByName(root, names, stage);

    emit("probe", 2, "正在读取原曲时长");
    const probe = await runCommand("probe", ffprobeDurationCommand(input.toolchain, input.sourcePath));
    const sourceDurationSec = parseDuration(probe.stdout) ?? parseDuration(probe.stderr);
    if (sourceDurationSec === null || sourceDurationSec <= 0) {
      throw new AudioPipelineError("TOOL_FAILED", "无法读取原曲时长。", { stage: "probe" });
    }
    if (input.selection.kind === "clip" && input.selection.startSec >= sourceDurationSec) {
      throw new AudioPipelineError("INVALID_INPUT", "片段起点已经超过原曲时长。", { stage: "probe" });
    }
    if (input.selection.kind === "clip") {
      const available = sourceDurationSec - input.selection.startSec;
      if (input.selection.durationSec > available + 0.05) {
        throw new AudioPipelineError(
          "INVALID_INPUT",
          `原曲从 ${input.selection.startSec.toFixed(1)} 秒起只剩 ${available.toFixed(1)} 秒，无法截取 ${input.selection.durationSec.toFixed(1)} 秒。`,
          { stage: "probe" },
        );
      }
    }

    const recipe = buildRecipe(input, COVER_PIPELINE_VERSION);
    const recipeHash = sha256(canonicalJson(recipe));

    // Check the optional model before doing expensive separation work.
    if (input.mix.preserveHarmony && !input.toolchain.karaoke) {
      throw new AudioPipelineError(
        "HARMONY_MODEL_MISSING",
        "已选择保留原唱和声，但尚未配置主唱/和声分离模型。",
        { stage: "harmony" },
      );
    }
    if (input.voice.kind === "rvc" && !input.toolchain.rvc) {
      throw new AudioPipelineError("RVC_MODEL_REQUIRED", "所选自定义音色需要 RVC 推理环境。", {
        stage: "convert",
      });
    }
    if (input.voice.kind === "rvc") {
      await verifyExpectedFile(input.voice.modelPath, input.voice.modelSha256, "RVC 模型", "convert");
      if (input.voice.indexPath && input.voiceOptions.indexRate > 0) {
        await verifyExpectedFile(
          input.voice.indexPath,
          input.voice.indexSha256!,
          "RVC 索引",
          "convert",
        );
      }
    }

    emit("clip", 8, "正在准备要翻唱的范围");
    let songForSeparation = input.sourcePath;
    if (input.selection.kind === "clip") {
      const clipped = join(stageRoot, "clip_source.wav");
      await runCommand("clip", clipCommand(input.toolchain, input.sourcePath, clipped, input.selection));
      await requireCommandOutput("clip", clipped);
      songForSeparation = clipped;
    }

    emit("separate", 16, "正在分离人声与伴奏");
    const separationInputDir = join(stageRoot, "separation-input");
    const separationOutputDir = join(stageRoot, "separation-output");
    await mkdir(separationInputDir, { recursive: true });
    await mkdir(separationOutputDir, { recursive: true });
    const sourceCopy = join(separationInputDir, basename(songForSeparation));
    await copyFile(songForSeparation, sourceCopy);
    await runCommand(
      "separate",
      msstSeparateCommand(input.toolchain.msst, separationInputDir, separationOutputDir),
    );
    const sourceStem = basename(sourceCopy).replace(/\.[^./]+$/,"");
    const separatedVocals = await locate("separate", separationOutputDir, ["vocals.wav",sourceStem+"_vocals.wav"]);
    const separatedInstrumental = await locate("separate", separationOutputDir, ["instrumental.wav",sourceStem+"_instrumental.wav"]);

    emit("harmony", 34, input.mix.preserveHarmony ? "正在拆分主唱与原唱和声" :
      input.voice.kind === "rvc" ? "按设置转换整条人声（含主唱与和声）" : "不换声，使用原曲人声");
    let leadForConversion = separatedVocals;
    let harmony: string | undefined;
    if (input.mix.preserveHarmony) {
      const fresh = await mkdtemp(join(stageRoot, "verified-harmony-"));
      const harmonyInputDir = join(fresh, "input");
      const harmonyOutputDir = join(fresh, "output");
      const inputStem = "original-voices";
      await mkdir(harmonyInputDir);
      await mkdir(harmonyOutputDir);
      // Do not give the mixed input a filename accepted for the lead output.
      await copyFile(separatedVocals, join(harmonyInputDir, inputStem+".wav"));
      await runCommand(
        "harmony",
        karaokeSeparateCommand(input.toolchain.karaoke!, harmonyInputDir, harmonyOutputDir),
      );
      const stemNames = (names: string[]) => names.flatMap(name=>[name+".wav",inputStem+"_"+name+".wav"]);
      leadForConversion = await findFileByName(harmonyOutputDir,
        stemNames(["vocals","lead","lead_vocals","lead vocals"]), "harmony", true);
      harmony = await findFileByName(harmonyOutputDir,
        stemNames(["harmony","backing","backing_vocals","backing vocals","instrumental"]), "harmony", true);
      const duration = async (path: string) => {
        const out = await runCommand("harmony",ffprobeDurationCommand(input.toolchain,path));
        return parseDuration(out.stdout) ?? parseDuration(out.stderr);
      };
      const digest = async (path: string) => {
        const out = await runCommand("harmony",canonicalAudioDigestCommand(input.toolchain,path));
        return /^SHA256=([a-f0-9]{64})$/i.exec(out.stdout.trim())?.[1].toLowerCase();
      };
      const mixedSec=await duration(separatedVocals), leadSec=await duration(leadForConversion), harmonySec=await duration(harmony);
      if (mixedSec === null || leadSec === null || harmonySec === null ||
          Math.abs(mixedSec-leadSec) > .25 || Math.abs(mixedSec-harmonySec) > .25) {
        throw unreliableHarmony("分轨时长与原人声不对齐");
      }
      const original=await digest(separatedVocals), lead=await digest(leadForConversion), backing=await digest(harmony);
      if (!original || !lead || !backing || new Set([original,lead,backing]).size !== 3) {
        throw unreliableHarmony("主唱、和声与混合人声未能识别为不同的音频");
      }
      if (input.voice.kind==="rvc" && input.mix.effects?.smartHarmony) {
        emit("harmony", 42, "正在检查和声里是否混有主唱");
        const adjusted = await rebalanceHarmony(input.toolchain, fresh, leadForConversion, harmony, runCommand);
        if (adjusted) {
          leadForConversion = adjusted.lead;
          harmony = adjusted.harmony;
          emit("harmony", 49, `已修正约 ${adjusted.seconds} 秒疑似混入和声的主唱`);
        } else {
          emit("harmony", 49, "未确认有主唱串音，保留原和声");
        }
      }
    }

    emit("convert", 51, input.voice.kind === "rvc"
      ? (input.mix.preserveHarmony ? "正在把分轨主唱换成所选音色" : "正在把整条人声换成所选音色")
      : "正在使用默认原声处理");
    let converted = leadForConversion;
    if (input.voice.kind === "rvc") {
      const rvcOutput = join(stageRoot, "lead_rvc.wav");
      const stagedModel = join(stageRoot, "model.pth");
      await copyFile(input.voice.modelPath, stagedModel);
      if ((await sha256File(stagedModel)) !== input.voice.modelSha256) {
        throw new AudioPipelineError("INVALID_INPUT", "RVC 模型复制后的哈希与音色清单不一致。", {
          stage: "convert",
        });
      }
      let stagedIndexArg: string | undefined;
      if (input.voice.indexPath) {
        // FAISS opens indexes through a C++ byte-string API that fails for many
        // non-ASCII Windows paths. A relative ASCII argument under an injected cwd
        // avoids that limitation without placing user data in the repository.
        const stagedIndex = join(stageRoot, "voice.index");
        await copyFile(input.voice.indexPath, stagedIndex);
        if ((await sha256File(stagedIndex)) !== input.voice.indexSha256) {
          throw new AudioPipelineError("INVALID_INPUT", "RVC 索引哈希与音色清单不一致。", {
            stage: "convert",
          });
        }
        stagedIndexArg = "voice.index";
      }
      await runCommand(
        "convert",
        rvcConvertCommand(input.toolchain.rvc!, {
          modelPath: "model.pth",
          indexPath: stagedIndexArg,
          input: leadForConversion,
          output: rvcOutput,
          voice: input.voiceOptions,
          cwd: stageRoot,
        }),
      );
      await requireCommandOutput("convert", rvcOutput);
      converted = rvcOutput;
    }

    emit("postprocess", 68, "正在清理电音毛刺并对齐人声电平");
    const finalWavWork = join(stageRoot, "final.wav");
    if (input.mix.effects && input.voice.kind === "rvc") {
      await renderStudioMix({
        input, stageRoot, converted, reference: leadForConversion,
        instrumental: separatedInstrumental, harmony, output: finalWavWork,
        run: runCommand, onMix: () => emit("mix", 84, "正在混合主唱、伴奏与和声"),
      });
    } else {
      const clean = join(stageRoot, "lead_clean.wav");
      await runCommand(
        "postprocess",
        cleanVocalCommand(input.toolchain, converted, clean, input.voiceOptions.preset),
      );
      await requireCommandOutput("postprocess", clean);
      let leadForMix = clean;

      if (input.mix.alignLeadToOriginal) {
        const original = await runCommand("postprocess", measureLufsCommand(input.toolchain, leadForConversion));
        const processed = await runCommand("postprocess", measureLufsCommand(input.toolchain, clean));
        const originalLufs = parseIntegratedLufs(original.stderr);
        const processedLufs = parseIntegratedLufs(processed.stderr);
        if (originalLufs !== null && processedLufs !== null) {
          const gainDb = Math.abs(originalLufs - processedLufs) >= 0.2 ? originalLufs - processedLufs : 0;
          if (Math.abs(gainDb) >= 0.2) {
            const normalized = join(stageRoot, "lead_norm.wav");
            await runCommand(
              "postprocess",
              normalizeGainCommand(input.toolchain, clean, normalized, gainDb),
            );
            await requireCommandOutput("postprocess", normalized);
            leadForMix = normalized;
          }
        }
      }

      emit("mix", 84, "正在混合新主唱、伴奏与原唱和声");
      await runCommand(
        "mix",
        mixCommand(input.toolchain, {
          lead: leadForMix,
          instrumental: separatedInstrumental,
          harmony,
          output: finalWavWork,
          leadGain: input.mix.leadGain,
          instrumentalGain: input.mix.instrumentalGain,
          harmonyGain: input.mix.harmonyGain,
          limiterLimit: input.mix.limiterLimit,
          sampleRate: input.mix.sampleRate,
          channels: input.mix.channels,
        }),
      );
    }
    await requireCommandOutput("mix", finalWavWork);

    emit("export", 90, "正在验证成品 WAV");
    const finalProbe = await runCommand("export", ffprobeDurationCommand(input.toolchain, finalWavWork));
    const outputDurationSec = parseDuration(finalProbe.stdout) ?? parseDuration(finalProbe.stderr);
    if (outputDurationSec === null || outputDurationSec <= 0) {
      throw new AudioPipelineError("MISSING_OUTPUT", "混音完成但没有可验证的成品时长。", {
        stage: "export",
      });
    }

    let finalMp3Work: string | null = null;
    if (input.exportMp3) {
      emit("export", 94, "正在导出 MP3");
      finalMp3Work = join(stageRoot, "final.mp3");
      await runCommand("export", exportMp3Command(input.toolchain, finalWavWork, finalMp3Work));
      await requireCommandOutput("export", finalMp3Work);
    }

    emit("export", 98, "正在校验并发布成品");
    const published = await publishAtomically({
      artifactId: input.artifactId,
      finalRoot,
      wav: finalWavWork,
      mp3: finalMp3Work,
      signal: context.signal,
    });
    if (published.wavBytes <= 0) {
      throw new AudioPipelineError("PUBLISH_FAILED", "发布后的 WAV 为空。", { stage: "export" });
    }
    emit("export", 100, "成品已完成");

    return {
      id: input.artifactId,
      recipeHash,
      recipe,
      wavPath: published.wavPath,
      mp3Path: published.mp3Path,
      wavBytes: published.wavBytes,
      mp3Bytes: published.mp3Bytes,
      wavSha256: published.wavSha256,
      mp3Sha256: published.mp3Sha256,
      durationSec: outputDurationSec,
      workDir,
    };
  }
}

export function computeRecipeHash(input: CoverInput, pipelineVersion = COVER_PIPELINE_VERSION): string {
  return sha256(canonicalJson(buildRecipe(input, pipelineVersion)));
}

export function buildRecipe(input: CoverInput, pipelineVersion = COVER_PIPELINE_VERSION): CoverRecipe {
  return {
    pipelineVersion,
    sourceSha256: input.sourceSha256,
    toolFingerprint: input.toolFingerprint,
    selection:
      input.selection.kind === "clip"
        ? {
            kind: "clip",
            startSec: input.selection.startSec,
            durationSec: input.selection.durationSec,
          }
        : { kind: "full" },
    voice: {
      kind: input.voice.kind,
      id: input.voice.id,
      fingerprint: input.voice.fingerprint,
    },
    voiceOptions: { ...input.voiceOptions },
    mix: { ...input.mix },
    exportMp3: input.exportMp3,
  };
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string" || typeof value === "number") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  throw new Error(`cannot hash value of type ${typeof value}`);
}

export function parseDuration(text: string): number | null {
  const trimmed = text.trim();
  const simple = /^([0-9]+(?:\.[0-9]+)?)$/.exec(trimmed);
  if (simple) {
    const value = Number(simple[1]);
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  const clock = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text);
  if (!clock) return null;
  const value = Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3]);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function unreliableHarmony(reason: string) {
  return new AudioPipelineError("HARMONY_UNRELIABLE",
    `无法确认可靠的主唱与和声分轨（${reason}），未送入换声。请更换兼容的双轨分离模型，或明确选择转换整条人声。`, {stage:"harmony"});
}

async function findFileByName(root: string, names: readonly string[], stage: CoverStage, unique = false): Promise<string> {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  const found: string[] = [];
  const walk = async (directory: string, depth: number): Promise<void> => {
    if (depth > 6) return;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        await walk(path, depth + 1);
      } else if (entry.isFile() && wanted.has(entry.name.toLowerCase())) {
        found.push(path);
      }
    }
  };
  await walk(root, 0);
  found.sort((a, b) => a.localeCompare(b));
  if (unique && found.length !== 1) throw unreliableHarmony(found.length ? "同一输出角色有多份文件" : "缺少模型直接输出的主唱或和声轨");
  if (!found.length) {
    throw new AudioPipelineError(
      "MISSING_OUTPUT",
      `“${stage}”阶段没有生成可识别的 ${names.join(" / ")}。`,
      { stage },
    );
  }
  return found[0]!;
}

async function publishAtomically(options: {
  artifactId: string;
  finalRoot: string;
  wav: string;
  mp3: string | null;
  signal: AbortSignal;
}): Promise<{
  wavPath: string;
  mp3Path: string | null;
  wavBytes: number;
  mp3Bytes: number | null;
  wavSha256: string;
  mp3Sha256: string | null;
}> {
  throwIfCancelled(options.signal);
  const targetDir = resolve(options.finalRoot, options.artifactId);
  const relativeTarget = relative(resolve(options.finalRoot), targetDir);
  if (!relativeTarget || relativeTarget.startsWith("..") || relativeTarget.includes("/") || relativeTarget.includes("\\")) {
    throw new AudioPipelineError("INVALID_INPUT", "成品 ID 无效。", { stage: "export" });
  }
  const staging = join(options.finalRoot, `.publish-${options.artifactId}-${randomUUID()}`);
  await mkdir(staging, { recursive: true });
  const stagedWav = join(staging, "final.wav");
  const stagedMp3 = options.mp3 ? join(staging, "final.mp3") : null;
  let wavSha256 = "";
  let wavBytes = 0;
  let mp3Sha256: string | null = null;
  let mp3Bytes: number | null = null;
  try {
    wavSha256 = await verifiedCopy(options.wav, stagedWav);
    wavBytes = (await stat(stagedWav)).size;
    if (options.mp3 && stagedMp3) {
      mp3Sha256 = await verifiedCopy(options.mp3, stagedMp3);
      mp3Bytes = (await stat(stagedMp3)).size;
    }
    await mkdir(options.finalRoot, { recursive: true });
    let destinationExists = true;
    try {
      await stat(targetDir);
    } catch {
      destinationExists = false;
    }
    if (destinationExists) throw new AudioPipelineError("PUBLISH_FAILED", "成品 ID 已存在，拒绝覆盖。", { stage: "export" });
    throwIfCancelled(options.signal);
    await rename(staging, targetDir);
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    if (error instanceof AudioPipelineError) throw error;
    throw new AudioPipelineError(
      "PUBLISH_FAILED",
      `发布成品失败：${error instanceof Error ? error.message : String(error)}`,
      { stage: "export", cause: error },
    );
  }
  return {
    wavPath: join(targetDir, "final.wav"),
    mp3Path: stagedMp3 ? join(targetDir, "final.mp3") : null,
    wavBytes,
    mp3Bytes,
    wavSha256,
    mp3Sha256,
  };
}

async function verifiedCopy(source: string, destination: string): Promise<string> {
  await copyFile(source, destination);
  const [sourceHash, destinationHash] = await Promise.all([sha256File(source), sha256File(destination)]);
  if (sourceHash !== destinationHash) {
    throw new AudioPipelineError("PUBLISH_FAILED", "成品复制后的哈希校验不一致。", { stage: "export" });
  }
  return destinationHash;
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function verifyExpectedFile(
  path: string,
  expectedSha256: string,
  label: string,
  stage: CoverStage,
): Promise<void> {
  let actual: string;
  try {
    actual = await sha256File(path);
  } catch {
    throw new AudioPipelineError("INVALID_INPUT", `找不到或无法读取${label}。`, { stage });
  }
  if (actual !== expectedSha256) {
    throw new AudioPipelineError("INVALID_INPUT", `${label}的 SHA-256 与音色清单不一致。`, { stage });
  }
}

function validateInput(input: CoverInput): void {
  if (!/^[a-f0-9]{64}$/.test(input.sourceSha256)) throw new AudioPipelineError("INVALID_INPUT", "原曲 SHA-256 无效。");
  if (!/^[a-f0-9]{64}$/.test(input.toolFingerprint)) {
    throw new AudioPipelineError("INVALID_INPUT", "运行环境指纹必须是 SHA-256。");
  }
  if (!input.sourcePath || !input.workDir || !input.finalRoot) {
    throw new AudioPipelineError("INVALID_INPUT", "原曲、工作目录和成品目录不能为空。");
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/.test(input.artifactId)) {
    throw new AudioPipelineError("INVALID_INPUT", "成品 ID 必须是稳定的字母数字标识。");
  }
  if (!Number.isFinite(input.voiceOptions.pitchSemitones) || input.voiceOptions.pitchSemitones < -24 || input.voiceOptions.pitchSemitones > 24) {
    throw new AudioPipelineError("INVALID_INPUT", "升降调必须在 -24 到 24 半音之间。");
  }
  if (!input.toolchain.ffmpeg || !input.toolchain.ffprobe) {
    throw new AudioPipelineError("INVALID_INPUT", "尚未选择 FFmpeg。");
  }
  if (!input.voice.id || !input.voice.name || !input.voice.fingerprint) {
    throw new AudioPipelineError("INVALID_INPUT", "音色显示信息不完整。");
  }
  if (!/^[a-f0-9]{64}$/.test(input.voice.fingerprint)) {
    throw new AudioPipelineError("INVALID_INPUT", "音色指纹必须是 SHA-256。");
  }
  if (input.selection.kind !== "full" && input.selection.kind !== "clip") {
    throw new AudioPipelineError("INVALID_INPUT", "未知的翻唱范围。");
  }
  if (input.selection.kind === "clip") {
    if (input.selection.startSec < 0 || !Number.isFinite(input.selection.startSec)) {
      throw new AudioPipelineError("INVALID_INPUT", "片段起点必须为非负数。");
    }
    if (!Number.isFinite(input.selection.durationSec) || input.selection.durationSec <= 0) {
      throw new AudioPipelineError("INVALID_INPUT", "片段时长必须大于 0。");
    }
  }
  if (input.voice.kind !== "source-passthrough" && input.voice.kind !== "rvc") {
    throw new AudioPipelineError("INVALID_INPUT", "未知的音色类型。");
  }
  if (input.voice.kind === "rvc") {
    if (!/^[a-f0-9]{64}$/.test(input.voice.modelSha256)) {
      throw new AudioPipelineError("INVALID_INPUT", "RVC 模型哈希无效。");
    }
    if (input.voice.indexPath && !input.voice.indexSha256) {
      throw new AudioPipelineError("INVALID_INPUT", "带索引的 RVC 音色必须提供索引 SHA-256。");
    }
    if (input.voice.indexSha256 && !/^[a-f0-9]{64}$/.test(input.voice.indexSha256)) {
      throw new AudioPipelineError("INVALID_INPUT", "RVC 索引哈希无效。");
    }
  }
  if (!Number.isInteger(input.voiceOptions.pitchSemitones)) {
    throw new AudioPipelineError("INVALID_INPUT", "升降调必须是整数半音。");
  }
  if (
    !Number.isInteger(input.voiceOptions.speakerId) ||
    input.voiceOptions.speakerId < 0 ||
    input.voiceOptions.speakerId > 10000
  ) {
    throw new AudioPipelineError("INVALID_INPUT", "说话人编号无效。");
  }
  if (input.mix.effects) singingEffects(input.mix.effects);
  if (!Number.isFinite(input.voiceOptions.indexRate) || input.voiceOptions.indexRate < 0 || input.voiceOptions.indexRate > 1) {
    throw new AudioPipelineError("INVALID_INPUT", "索引混合比例必须在 0 到 1 之间。");
  }
  if (!Number.isFinite(input.voiceOptions.protect) || input.voiceOptions.protect < 0 || input.voiceOptions.protect > 0.5) {
    throw new AudioPipelineError("INVALID_INPUT", "清辅音保护比例必须在 0 到 0.5 之间。");
  }
  if (!Number.isFinite(input.voiceOptions.rmsMixRate) || input.voiceOptions.rmsMixRate < 0 || input.voiceOptions.rmsMixRate > 1) {
    throw new AudioPipelineError("INVALID_INPUT", "响度混合比例必须在 0 到 1 之间。");
  }
  if (!["clean", "natural", "none"].includes(input.voiceOptions.preset)) {
    throw new AudioPipelineError("INVALID_INPUT", "未知的人声清理预设。");
  }
  for (const [name, gain] of Object.entries({
    leadGain: input.mix.leadGain,
    instrumentalGain: input.mix.instrumentalGain,
    harmonyGain: input.mix.harmonyGain,
  })) {
    if (!Number.isFinite(gain) || gain < 0 || gain > 4) {
      throw new AudioPipelineError("INVALID_INPUT", `${name} 必须在 0 到 4 之间。`);
    }
  }
  if (!Number.isFinite(input.mix.limiterLimit) || input.mix.limiterLimit < 0.0625 || input.mix.limiterLimit > 1) {
    throw new AudioPipelineError("INVALID_INPUT", "限幅器阈值必须在 0.0625 到 1 之间。");
  }
  if (
    !Number.isInteger(input.mix.sampleRate) ||
    input.mix.sampleRate < 8000 ||
    input.mix.sampleRate > 192000 ||
    ![1, 2].includes(input.mix.channels)
  ) {
    throw new AudioPipelineError("INVALID_INPUT", "混音采样率或声道数无效。");
  }
  if (input.voice.kind === "rvc" && !input.voice.modelPath) {
    throw new AudioPipelineError("INVALID_INPUT", "RVC 音色缺少模型路径。");
  }
}

async function ensureSource(path: string): Promise<void> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size <= 0) throw new Error("missing");
  } catch {
    throw new AudioPipelineError("SOURCE_MISSING", "找不到原曲文件。");
  }
}

function throwIfCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw new AudioPipelineError("CANCELLED", "任务已取消。");
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

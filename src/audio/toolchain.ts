/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AudioSelection,
  CommandSpec,
  MsstProfile,
  RvcProfile,
  RuntimeToolchain,
  VoiceProcessingOptions,
} from "./types.ts";

const RVC_INFERENCE_SHIM = fileURLToPath(
  new URL("./rvc-inference.py", import.meta.url),
);

function msst(profile: MsstProfile): CommandSpec {
  const args = [
    profile.script,
    "--model_type",
    profile.modelType,
    "--config_path",
    profile.configPath,
    "--start_check_point",
    profile.checkpointPath,
  ];
  // Callers append input/output flags through the stage-specific builders below.
  return { executable: profile.executable, args, cwd: profile.root };
}

export function ffprobeDurationCommand(toolchain: RuntimeToolchain, input: string): CommandSpec {
  return {
    executable: toolchain.ffprobe,
    args: [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      input,
    ],
  };
}

export function clipCommand(
  toolchain: RuntimeToolchain,
  input: string,
  output: string,
  selection: Extract<AudioSelection, { kind: "clip" }>,
): CommandSpec {
  assertFiniteNonnegative(selection.startSec, "startSec");
  assertPositive(selection.durationSec, "durationSec");
  return {
    executable: toolchain.ffmpeg,
    args: [
      "-hide_banner",
      "-y",
      "-ss",
      formatSeconds(selection.startSec),
      "-t",
      formatSeconds(selection.durationSec),
      "-i",
      input,
      "-vn",
      "-ar",
      "44100",
      "-ac",
      "2",
      "-c:a",
      "pcm_s16le",
      output,
    ],
  };
}

export function msstSeparateCommand(
  profile: MsstProfile,
  inputDir: string,
  outputDir: string,
): CommandSpec {
  const base = msst(profile);
  return {
    ...base,
    args: [
      ...base.args,
      "--input_folder",
      inputDir,
      "--store_dir",
      outputDir,
      "--extract_instrumental",
      "--disable_detailed_pbar",
    ],
  };
}

export function karaokeSeparateCommand(
  profile: MsstProfile,
  inputDir: string,
  outputDir: string,
): CommandSpec {
  const base = msst(profile);
  return {
    ...base,
    // This stage takes the isolated vocal mix and requires two actual model outputs.
    // MSST's optional residual adds an "instrumental" stem; it can shadow an existing
    // "Instrumental" stem on case-insensitive filesystems.
    args: [...base.args,"--input_folder",inputDir,"--store_dir",outputDir,"--disable_detailed_pbar"],
  };
}

export function canonicalAudioDigestCommand(toolchain: RuntimeToolchain, path: string): CommandSpec {
  return {
    executable: toolchain.ffmpeg,
    args: ["-v","error","-nostdin","-i",path,"-map","0:a:0","-vn","-ar","44100","-ac","2",
      "-c:a","pcm_s16le","-f","hash","-hash","sha256","-"],
  };
}

export function rvcConvertCommand(
  profile: RvcProfile,
  options: {
    modelPath: string;
    indexPath?: string;
    input: string;
    output: string;
    voice: VoiceProcessingOptions;
    /** Optional process working directory, used when staging an ASCII index path. */
    cwd?: string;
  },
): CommandSpec {
  const pitch = options.voice.pitchSemitones;
  const speakerId = options.voice.speakerId;
  const indexRate = options.voice.indexRate;
  const protect = options.voice.protect;
  const rmsMixRate = options.voice.rmsMixRate;
  if (!Number.isInteger(pitch) || pitch < -24 || pitch > 24) {
    throw new Error("pitchSemitones must be an integer between -24 and 24");
  }
  if (!Number.isInteger(speakerId) || speakerId < 0 || speakerId > 10000) {
    throw new Error("speakerId must be an integer between 0 and 10000");
  }
  if (!Number.isFinite(indexRate) || indexRate < 0 || indexRate > 1) {
    throw new Error("indexRate must be between 0 and 1");
  }
  if (!Number.isFinite(protect) || protect < 0 || protect > 0.5) {
    throw new Error("protect must be between 0 and 0.5");
  }
  if (!Number.isFinite(rmsMixRate) || rmsMixRate < 0 || rmsMixRate > 1) {
    throw new Error("rmsMixRate must be between 0 and 1");
  }
  const cwd = options.cwd ?? profile.root;
  const sameWorkingDirectory = resolve(cwd) === resolve(profile.root);
  const cliPath =
    sameWorkingDirectory || isAbsolute(profile.cliPath)
      ? profile.cliPath
      : resolve(profile.root, profile.cliPath);
  const executable =
    sameWorkingDirectory ||
    isAbsolute(profile.executable) ||
    (!profile.executable.includes("/") && !profile.executable.includes("\\"))
      ? profile.executable
      : resolve(profile.root, profile.executable);
  const commandPath = (value: string) =>
    isAbsolute(value) ? value : resolve(cwd, value);
  const args = [
    RVC_INFERENCE_SHIM,
    cliPath,
    "--model",
    commandPath(options.modelPath),
    "--input",
    commandPath(options.input),
    "--output",
    commandPath(options.output),
    "--pitch",
    String(pitch),
    "--speaker-id",
    String(speakerId),
    "--index-rate",
    String(indexRate),
    "--protect",
    String(protect),
    "--rms-mix-rate",
    String(rmsMixRate),
  ];
  if (options.voice.f0Method) {
    if (!["pm", "rmvpe"].includes(options.voice.f0Method)) throw new Error("音高算法无效。");
    args.push("--f0-method", options.voice.f0Method);
  }
  if (indexRate > 0 && options.indexPath) args.push("--index", commandPath(options.indexPath));
  return { executable, args, cwd };
}

export function cleanVocalCommand(
  toolchain: RuntimeToolchain,
  input: string,
  output: string,
  preset: VoiceProcessingOptions["preset"],
): CommandSpec {
  const filter =
    preset === "none"
      ? null
      : preset === "natural"
        ? "highpass=f=65,lowpass=f=16000,equalizer=f=3200:width_type=q:w=1.2:g=-0.8,agate=threshold=0.012:ratio=3:attack=5:release=220"
        : "highpass=f=70,lowpass=f=15500,equalizer=f=3200:width_type=q:w=1.2:g=-1.5,equalizer=f=7000:width_type=q:w=1.5:g=-2.5,agate=threshold=0.0178:ratio=4:attack=5:release=250";
  const args = ["-hide_banner", "-y", "-i", input];
  if (filter) args.push("-af", filter);
  args.push("-ar", "40000", "-ac", "1", "-c:a", "pcm_s16le", output);
  return { executable: toolchain.ffmpeg, args };
}

export function measureLufsCommand(toolchain: RuntimeToolchain, input: string): CommandSpec {
  return {
    executable: toolchain.ffmpeg,
    args: [
      "-hide_banner",
      "-nostats",
      "-i",
      input,
      "-af",
      "ebur128=framelog=quiet",
      "-f",
      "null",
      "-",
    ],
  };
}

export function parseIntegratedLufs(stderr: string): number | null {
  const matches = [...stderr.matchAll(/I:\s*(-?\d+(?:\.\d+)?)\s*LUFS/g)];
  return matches.length ? Number(matches.at(-1)![1]) : null;
}

export function normalizeGainCommand(
  toolchain: RuntimeToolchain,
  input: string,
  output: string,
  gainDb: number,
): CommandSpec {
  if (!Number.isFinite(gainDb)) throw new Error("gainDb must be finite");
  return {
    executable: toolchain.ffmpeg,
    args: [
      "-hide_banner",
      "-y",
      "-i",
      input,
      "-af",
      `volume=${gainDb.toFixed(3)}dB`,
      "-ar",
      "40000",
      "-ac",
      "1",
      "-c:a",
      "pcm_s16le",
      output,
    ],
  };
}

export function mixCommand(
  toolchain: RuntimeToolchain,
  options: {
    lead: string;
    instrumental: string;
    harmony?: string;
    output: string;
    leadGain: number;
    instrumentalGain: number;
    harmonyGain: number;
    limiterLimit: number;
    sampleRate: number;
    channels: 1 | 2;
  },
): CommandSpec {
  for (const [name, value] of Object.entries({
    leadGain: options.leadGain,
    instrumentalGain: options.instrumentalGain,
    harmonyGain: options.harmonyGain,
  })) {
    if (!Number.isFinite(value) || value < 0 || value > 4) {
      throw new Error(`${name} must be between 0 and 4`);
    }
  }
  if (!Number.isFinite(options.limiterLimit) || options.limiterLimit < 0.0625 || options.limiterLimit > 1) {
    throw new Error("limiterLimit must be between 0.0625 and 1");
  }
  if (
    !Number.isInteger(options.sampleRate) ||
    options.sampleRate < 8000 ||
    options.sampleRate > 192000 ||
    !Number.isInteger(options.channels) ||
    ![1, 2].includes(options.channels)
  ) {
    throw new Error("sampleRate or channels is out of range");
  }
  const channels = options.harmony ? 3 : 2;
  const filters = [
    `[0:a]aresample=44100,aformat=channel_layouts=stereo,volume=${options.leadGain}[lead]`,
    `[1:a]volume=${options.instrumentalGain}[inst]`,
  ];
  if (options.harmony) filters.push(`[2:a]volume=${options.harmonyGain}[harmony]`);
  const inputs =
    channels === 3 ? "[lead][inst][harmony]" : "[lead][inst]";
  filters.push(
    `${inputs}amix=inputs=${channels}:duration=longest:dropout_transition=0:normalize=0,alimiter=limit=${options.limiterLimit}[mix]`,
  );
  const args = ["-hide_banner", "-y", "-i", options.lead, "-i", options.instrumental];
  if (options.harmony) args.push("-i", options.harmony);
  args.push(
    "-filter_complex",
    filters.join(";"),
    "-map",
    "[mix]",
    "-ar",
    String(options.sampleRate),
    "-ac",
    String(options.channels),
    "-c:a",
    "pcm_s16le",
    options.output,
  );
  return { executable: toolchain.ffmpeg, args };
}

export function exportMp3Command(
  toolchain: RuntimeToolchain,
  wav: string,
  mp3: string,
  bitrateKbps = 320,
): CommandSpec {
  if (!Number.isInteger(bitrateKbps) || bitrateKbps < 64 || bitrateKbps > 320) {
    throw new Error("MP3 bitrate must be an integer between 64 and 320 kbps");
  }
  return {
    executable: toolchain.ffmpeg,
    args: [
      "-hide_banner",
      "-y",
      "-i",
      wav,
      "-vn",
      "-codec:a",
      "libmp3lame",
      "-b:a",
      `${bitrateKbps}k`,
      mp3,
    ],
  };
}

export function sliceClipCommand(
  toolchain: RuntimeToolchain,
  input: string,
  output: string,
  startSec: number,
  durationSec: number,
): CommandSpec {
  assertFiniteNonnegative(startSec, "startSec");
  assertPositive(durationSec, "durationSec");
  return {
    executable: toolchain.ffmpeg,
    args: [
      "-hide_banner",
      "-y",
      "-ss",
      formatSeconds(startSec),
      "-t",
      formatSeconds(durationSec),
      "-i",
      input,
      "-vn",
      "-ar",
      "44100",
      "-ac",
      "1",
      "-c:a",
      "pcm_s16le",
      output,
    ],
  };
}

export function resolveDefaultMsstRoots(msstRoot: string, rvcRoot: string): RuntimeToolchain {
  return {
    ffmpeg: "ffmpeg",
    ffprobe: "ffprobe",
    msst: {
      executable: join(msstRoot, "env", "python.exe"),
      root: msstRoot,
      script: "inference.py",
      modelType: "mel_band_roformer",
      configPath: "configs/config_vocals_mel_band_roformer_kim.yaml",
      checkpointPath: "pretrain/MelBandRoformer_kim.ckpt",
    },
    rvc: {
      executable: join(rvcRoot, "env", "python.exe"),
      root: rvcRoot,
      cliPath: "infer/cli.py",
    },
  };
}

function assertPositive(value: number, name: string): void {
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive finite number`);
}

function assertFiniteNonnegative(value: number, name: string): void {
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a non-negative finite number`);
}

function formatSeconds(value: number): string {
  return Number(value.toFixed(3)).toString();
}

/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import type { SingingEffects } from "./effects.ts";

export type AudioErrorCode =
  | "INVALID_INPUT"
  | "SOURCE_MISSING"
  | "TOOL_FAILED"
  | "TOOL_TIMEOUT"
  | "CANCELLED"
  | "MISSING_OUTPUT"
  | "HARMONY_MODEL_MISSING"
  | "HARMONY_UNRELIABLE"
  | "RVC_MODEL_REQUIRED"
  | "EXPORT_FAILED"
  | "PUBLISH_FAILED";

export class AudioPipelineError extends Error {
  readonly code: AudioErrorCode;
  readonly stage?: string;

  constructor(code: AudioErrorCode, message: string, options: { stage?: string; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "AudioPipelineError";
    this.code = code;
    this.stage = options.stage;
  }
}

export interface CommandSpec {
  executable: string;
  args: readonly string[];
  cwd?: string;
}

export interface MsstProfile {
  executable: string;
  root: string;
  script: string;
  modelType: string;
  configPath: string;
  checkpointPath: string;
}

export interface RvcProfile {
  executable: string;
  root: string;
  cliPath: string;
}

export interface RuntimeToolchain {
  ffmpeg: string;
  ffprobe: string;
  msst: MsstProfile;
  karaoke?: MsstProfile;
  rvc?: RvcProfile;
}

export type AudioSelection =
  | { kind: "full" }
  | { kind: "clip"; startSec: number; durationSec: number };

export type VoiceChoice =
  | {
      kind: "source-passthrough";
      id: string;
      name: string;
      fingerprint: string;
    }
  | {
      kind: "rvc";
      id: string;
      name: string;
      modelPath: string;
      modelSha256: string;
      indexPath?: string;
      indexSha256?: string;
      /** 外部引擎宿主机挂载声线（/models/voices/<mountedVoiceId>/）时的标识；此时 modelPath/indexPath 不使用。 */
      mountedVoiceId?: string;
      fingerprint: string;
    };

export interface VoiceProcessingOptions {
  f0Method?: SingingEffects["f0Method"];
  pitchSemitones: number;
  speakerId: number;
  indexRate: number;
  protect: number;
  rmsMixRate: number;
  preset: "clean" | "natural" | "none";
}

export interface MixOptions {
  effects?: SingingEffects;
  leadGain: number;
  instrumentalGain: number;
  harmonyGain: number;
  preserveHarmony: boolean;
  alignLeadToOriginal: boolean;
  limiterLimit: number;
  sampleRate: number;
  channels: 1 | 2;
}

export interface CoverInput {
  sourcePath: string;
  sourceSha256: string;
  /** Hash/signature of the selected local runtime and model versions for cache keys. */
  toolFingerprint: string;
  workDir: string;
  finalRoot: string;
  artifactId: string;
  selection: AudioSelection;
  voice: VoiceChoice;
  voiceOptions: VoiceProcessingOptions;
  mix: MixOptions;
  toolchain: RuntimeToolchain;
  exportMp3: boolean;
}

export interface CoverOutput {
  id: string;
  recipeHash: string;
  recipe: CoverRecipe;
  wavPath: string;
  mp3Path: string | null;
  wavBytes: number;
  mp3Bytes: number | null;
  wavSha256: string;
  mp3Sha256: string | null;
  durationSec: number | null;
  workDir: string;
}

export interface CoverRecipe {
  pipelineVersion: string;
  sourceSha256: string;
  toolFingerprint: string;
  selection: AudioSelection;
  voice: {
    kind: VoiceChoice["kind"];
    id: string;
    fingerprint: string;
  };
  voiceOptions: VoiceProcessingOptions;
  mix: MixOptions;
  exportMp3: boolean;
}

/** Integration aliases used by the plugin control layer. */
export type PipelineInput = CoverInput;
export type PipelineResult = CoverOutput;
export type PipelineToolchain = RuntimeToolchain;

export type CoverStage =
  | "probe"
  | "clip"
  | "separate"
  | "harmony"
  | "convert"
  | "postprocess"
  | "mix"
  | "export";

export interface CoverProgress {
  stage: CoverStage;
  percent: number;
  message: string;
}

export interface CoverRunContext {
  signal: AbortSignal;
  onProgress?: (progress: CoverProgress) => void;
}

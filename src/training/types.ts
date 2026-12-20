/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import type { DurationBenchmark, ManagedModelManifest } from "../audio/training.ts";
import type { SampleHealthIssue, TrainingSlicePlan } from "../audio/slice.ts";
import type { VoiceRecord } from "../core/model.ts";

export type TrainingInputSource = {
  /** A regular audio file or a directory containing audio files. */
  path: string;
  /** When set, the resolved source (including symlink targets) must remain inside this directory. */
  allowedRoot?: string;
  /** Optional metadata captured when the browser upload was accepted. */
  uploadId?: string;
  name?: string;
  mimeType?: string;
  sizeBytes?: number;
  sha256?: string;
};

export type TrainingStageCode =
  | "queued"
  | "resolving"
  | "analyzing"
  | "slicing"
  | "preprocess"
  | "extractF0"
  | "extractHubert"
  | "train"
  | "buildIndex"
  | "preview"
  | "packaging"
  | "completed"
  | "failed"
  | "cancelled";

export type TrainingJobStatus = "queued" | "training" | "completed" | "failed" | "cancelled";

export interface TrainingEnvironment {
  ffmpeg: string;
  ffprobe: string;
  rvcPython: string;
  rvcRoot: string;
}

export interface TrainingStartRequest {
  /** Opaque plugin-generated ID. User-facing voice names never enter filesystem paths. */
  voiceId?: string;
  /** Display-only label; path separators and control characters are rejected. */
  name: string;
  sources: readonly TrainingInputSource[];
  /** Target optimizer update count. The coordinator converts this to whole RVC epochs. */
  steps: number;
  outputDirectory?: string;
  batchSize?: number;
  /** This plugin currently approves the 40k / v2 RVC profile. */
  sampleRate?: "40k";
  modelVersion?: "v2";
  gpuDevice?: string;
  maxClipCount?: number;
  maxSourceDurationSec?: number;
  maxSourceFiles?: number;
  silenceNoiseDb?: number;
  silenceMinDurationSec?: number;
  stageTimeoutsMs?: Partial<Record<TrainingStageCode, number>>;
  /** Required by the browser controller when samples will be uploaded to an external engine. */
  externalUploadConfirmed?: boolean;
}

export interface TrainingEstimateSummary {
  expectedMs: number;
  lowerMs: number;
  upperMs: number;
  expectedMinutes: number;
  lowerMinutes: number;
  upperMinutes: number;
  calibrationRatio: number;
}

export interface TrainingErrorView {
  code: string;
  message: string;
  retryable: boolean;
  stage?: TrainingStageCode;
}

export interface TrainingJobSummary {
  id: string;
  type: "training";
  backend: "local" | "external";
  status: TrainingJobStatus;
  progress: number;
  stage: string;
  stageCode: TrainingStageCode;
  message: string;
  voiceId: string;
  voiceName: string;
  requestedSteps: number;
  totalEpochs: number | null;
  optimizerStepsEstimate: number | null;
  batchSize: number;
  clipCount: number | null;
  sourceDurationSec: number | null;
  excludedSourceCount: number;
  sampleHealth: {
    ready: boolean;
    issues: readonly SampleHealthIssue[];
    unverifiedChecks: readonly string[];
  } | null;
  estimate: TrainingEstimateSummary | null;
  elapsedMs: number;
  remainingMs: number | null;
  cancelRequested: boolean;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  error?: string;
  errorCode?: string;
  retryable?: boolean;
  /** An external job whose remote ID is known can resume without another upload. */
  retryAvailable?: boolean;
  /** The original submission may have reached the remote engine; it is never re-sent automatically. */
  submissionUncertain?: boolean;
}

export type TrainingCoordinatorEvent =
  | {
      type: "queued" | "updated" | "completed" | "failed" | "cancelled";
      job: TrainingJobSummary;
      voice?: VoiceRecord;
      benchmark?: DurationBenchmark;
    };

export interface TrainingResult {
  jobId: string;
  voiceId: string;
  voice: VoiceRecord;
  modelPath: string;
  indexPath: string;
  previewPath: string;
  manifestPath: string;
  manifest: ManagedModelManifest & {
    requestedSteps: number;
    totalEpochs: number;
    optimizerStepsEstimate: number;
  };
  sourceDurationSec: number;
  clipCount: number;
  rejectedClipCount: number;
  excludedSourceCount: number;
  elapsedMs: number;
  benchmark: DurationBenchmark;
}

export interface TrainingJobInternal {
  version: 1;
  id: string;
  voiceId: string;
  voiceName: string;
  sources: TrainingInputSource[];
  steps: number;
  outputDirectory: string;
  batchSize: number;
  sampleRate: "40k";
  modelVersion: "v2";
  gpuDevice: string;
  maxClipCount: number;
  maxSourceDurationSec: number;
  maxSourceFiles: number;
  silenceNoiseDb: number;
  silenceMinDurationSec: number;
  stageTimeoutsMs: Partial<Record<TrainingStageCode, number>>;
  status: TrainingJobStatus;
  progress: number;
  stageCode: TrainingStageCode;
  message: string;
  requestedSteps: number;
  totalEpochs: number | null;
  optimizerStepsEstimate: number | null;
  clipCount: number | null;
  sourceDurationSec: number | null;
  excludedSourceCount: number;
  sampleHealth: TrainingJobSummary["sampleHealth"];
  estimate: TrainingEstimateSummary | null;
  elapsedMs: number;
  remainingMs: number | null;
  cancelRequested: boolean;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** Persisted only so a restart can remove this task's private RVC workspace. */
  workspaceRunId?: string;
  error?: string;
  errorCode?: string;
  retryable?: boolean;
  result?: Omit<TrainingResult, "voice" | "benchmark">;
}

export interface TrainingPersistedState {
  version: 1;
  benchmark: DurationBenchmark;
  jobs: TrainingJobInternal[];
}

export interface TrainingRepository {
  load(): Promise<TrainingPersistedState>;
  save(state: TrainingPersistedState): Promise<void>;
}

export type TrainingVoiceWriter = (
  voice: VoiceRecord,
  selectedOutputDirectory?: string,
) => Promise<void>;

/** Shared surface used by the browser controller to route local and external jobs. */
export interface TrainingBackendService {
  initialize(): Promise<void>;
  enqueueStart(raw: TrainingStartRequest): Promise<TrainingJobSummary>;
  cancel(jobId: string): Promise<TrainingJobSummary | null>;
  resume?(jobId: string): Promise<TrainingJobSummary | null>;
  list(): TrainingJobSummary[];
  get(jobId: string): TrainingJobSummary | null;
  estimateTraining(steps: number, clipCount?: number): TrainingEstimateSummary;
  shutdown(): Promise<void>;
}

export interface PreparedAudioAnalysis {
  plan: TrainingSlicePlan;
  excludedSources: Array<{
    source: string;
    durationSec: number;
    reason: string;
  }>;
  clippingRatio: number;
  audioFiles: number;
}

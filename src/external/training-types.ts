/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import type { ExternalArtifactDescriptor } from "./types.ts";
import type {
  TrainingJobSummary,
  TrainingStageCode,
} from "../training/types.ts";

export type ExternalTrainingSubmitState =
  | "pending"
  | "submitting"
  | "submitted"
  | "uncertain"
  | "not_submitted";

export type ExternalTrainingResumeState = "poll" | "download" | "publish";

export interface ExternalTrainingLimits {
  maxUploadBytes: number;
  maxSourceFiles: number;
  maxSourceDurationSec?: number;
  maxSteps?: number;
  maxModelBytes: number;
  maxIndexBytes: number;
  maxPreviewBytes: number;
  maxPreviewDurationSec?: number;
}

export interface ExternalTrainingSource {
  path: string;
  allowedRoot?: string;
  uploadId?: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
}

export interface ExternalTrainingMetrics {
  requestedSteps: number;
  totalEpochs: number;
  optimizerStepsEstimate: number;
  sourceDurationSec: number;
  clipCount: number;
  rejectedClipCount: number;
  excludedSourceCount: number;
  elapsedMs: number;
}

export interface ExternalTrainingVerifiedArtifacts {
  model: ExternalArtifactDescriptor;
  index: ExternalArtifactDescriptor;
  preview: ExternalArtifactDescriptor;
}

export interface ExternalTrainingJobInternal {
  version: 1;
  id: string;
  voiceId: string;
  voiceName: string;
  sources: ExternalTrainingSource[];
  uploadIds: string[];
  steps: number;
  outputDirectory: string;
  batchSize: number;
  sampleRate: "40k";
  modelVersion: "v2";
  maxClipCount: number;
  maxSourceDurationSec: number;
  maxSourceFiles: number;
  silenceNoiseDb: number;
  silenceMinDurationSec: number;
  configId: string;
  limits: ExternalTrainingLimits;
  status: TrainingJobSummary["status"];
  progress: number;
  stageCode: TrainingStageCode;
  message: string;
  requestedSteps: number;
  totalEpochs: number | null;
  optimizerStepsEstimate: number | null;
  clipCount: number | null;
  sourceDurationSec: number | null;
  excludedSourceCount: number;
  elapsedMs: number;
  remainingMs: number | null;
  cancelRequested: boolean;
  cancelPending: boolean;
  submitState: ExternalTrainingSubmitState;
  resumeState?: ExternalTrainingResumeState;
  externalJobId?: string;
  uploadConfirmedAt?: string;
  sourceCount: number;
  sourceBytes: number;
  verified?: ExternalTrainingVerifiedArtifacts;
  metrics?: ExternalTrainingMetrics;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  error?: string;
  errorCode?: string;
  retryable?: boolean;
}

export interface ExternalTrainingPersistedState {
  version: 1;
  jobs: ExternalTrainingJobInternal[];
}

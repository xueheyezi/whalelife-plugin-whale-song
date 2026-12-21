/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import type { StateRoot } from "../core/model.ts";

export const EXTERNAL_ENGINE_PROTOCOL = "whale-song-engine/v1" as const;
export const EXTERNAL_ENGINE_CONFIG_FILE = "external-engine.json" as const;

export type ExternalEngineMode = "local-docker" | "remote-https";
export type ExternalEngineStatus = "unconfigured" | "checking" | "ready" | "error";

export interface ExternalEngineCapabilities {
  singingEffects?: boolean;
  cover: boolean;
  training: boolean;
  harmony?: boolean;
  harmonyRouting?: "lead-only-v1";
}

export interface ExternalEnginePublicState {
  configured: boolean;
  effectiveBackend: "local" | "external";
  readyForCover: boolean;
  readyForTraining: boolean;
  trainingBackend: "local" | "external";
  status: ExternalEngineStatus;
  mode: ExternalEngineMode | null;
  displayUrl?: string;
  version?: string;
  detail: string;
  reasonCode?: string;
  checkedAt?: string;
  busy: boolean;
  capabilities: ExternalEngineCapabilities;
}

export interface ExternalEngineConfig {
  version: 1;
  id: string;
  url: string;
  token: string | null;
}

export interface ValidatedExternalEngineUrl {
  /** Canonical origin, with no path, query, fragment or credentials. */
  url: string;
  mode: ExternalEngineMode;
  protocol: "http:" | "https:";
  hostname: string;
  port: number;
  authority: string;
  socketHost: string;
  isIpLiteral: boolean;
}

export interface ExternalEngineLimits {
  maxUploadBytes: number;
  maxDurationSec?: number;
  training?: ExternalTrainingLimits;
}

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

export interface ExternalEngineHealth {
  protocol: typeof EXTERNAL_ENGINE_PROTOCOL;
  status: "ok" | "ready";
  version: string;
  capabilities: {
    singingEffects?: boolean;
    cover: boolean;
    training: boolean;
    harmony?: boolean;
    harmonyRouting?: "lead-only-v1";
  };
  limits: ExternalEngineLimits;
}

export type ExternalEngineJobStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export interface ExternalArtifactDescriptor {
  sizeBytes: number;
  sha256: string;
  durationSec?: number;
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

export interface ExternalTrainingArtifacts {
  model: ExternalArtifactDescriptor;
  index: ExternalArtifactDescriptor;
  preview: ExternalArtifactDescriptor;
}

export type ExternalTrainingStage =
  | "queued"
  | "analyzing"
  | "slicing"
  | "preprocess"
  | "extractF0"
  | "extractHubert"
  | "train"
  | "buildIndex"
  | "preview"
  | "packaging"
  | "completed";

export interface ExternalJobStatus {
  id?: string;
  status: ExternalEngineJobStatus;
  progress: number;
  stage?: string;
  errorCode?: string;
  wav?: ExternalArtifactDescriptor;
  mp3?: ExternalArtifactDescriptor;
}

export interface ExternalTrainingJobStatus {
  id?: string;
  status: ExternalEngineJobStatus;
  progress: number;
  stage?: ExternalTrainingStage;
  metrics?: Partial<ExternalTrainingMetrics>;
  artifacts?: Partial<ExternalTrainingArtifacts>;
  errorCode?: string;
}

export interface ExternalMountedVoiceFile {
  filename: string;
  sizeBytes: number;
  sha256: string;
}

export interface ExternalMountedVoice {
  id: string;
  name?: string;
  model: ExternalMountedVoiceFile;
  index?: ExternalMountedVoiceFile;
}

export interface HttpsUpgradeInput {
  sourceUrl: string;
  url: string;
  token?: string;
}

export interface ExternalEngineActionAdapter {
  upgradeToHttps?(input: HttpsUpgradeInput, signal?: AbortSignal): Promise<void>;
  state(signal?: AbortSignal): Promise<ExternalEnginePublicState>;
  stateWithSnapshot?(signal?: AbortSignal): Promise<{ engine: ExternalEnginePublicState; state: StateRoot }>;
  save(
    input: { url: string; token?: string; clearToken?: boolean },
    signal?: AbortSignal,
  ): Promise<ExternalEnginePublicState>;
  test(signal?: AbortSignal): Promise<ExternalEnginePublicState>;
  clear(signal?: AbortSignal): Promise<ExternalEnginePublicState>;
  withMountedVoices?<T>(
    apply: (voices: ExternalMountedVoice[], configId: string) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
}

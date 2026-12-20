/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { redactedState } from "../../src/core/redact.ts";
import { MemoryConfigAccess, StateRepository } from "../../src/core/store.ts";
import { ExternalEngineError } from "../../src/external/errors.ts";
import {
  parseExternalHealth,
  parseExternalJobStatus,
  parseExternalTrainingJobStatus,
} from "../../src/external/protocol.ts";
import {
  EXTERNAL_ENGINE_PROTOCOL,
  type ExternalEnginePublicState,
} from "../../src/external/types.ts";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_C = "c".repeat(64);

const TRAINING_LIMITS = {
  maxUploadBytes: 2_000_000_000,
  maxSourceFiles: 500,
  maxSourceDurationSec: 86_400,
  maxSteps: 10_000,
  maxModelBytes: 1_000_000_000,
  maxIndexBytes: 250_000_000,
  maxPreviewBytes: 64_000_000,
  maxPreviewDurationSec: 60,
} as const;

const COMPLETE_METRICS = {
  requestedSteps: 1800,
  totalEpochs: 12,
  optimizerStepsEstimate: 1824,
  sourceDurationSec: 925.4,
  clipCount: 74,
  rejectedClipCount: 5,
  excludedSourceCount: 1,
  elapsedMs: 1_234_567,
} as const;

const COMPLETE_ARTIFACTS = {
  model: { sizeBytes: 120_000_000, sha256: SHA_A },
  index: { sizeBytes: 20_000_000, sha256: SHA_B },
  preview: {
    sizeBytes: 1_000_000,
    sha256: SHA_C,
    durationSec: 12.4,
  },
} as const;

function protocolInvalid(work: () => unknown): void {
  assert.throws(
    work,
    (error: unknown) =>
      error instanceof ExternalEngineError && error.code === "protocol_invalid",
  );
}

test("health keeps cover-only services compatible and defaults training to false", () => {
  const health = parseExternalHealth({
    protocol: EXTERNAL_ENGINE_PROTOCOL,
    status: "ready",
    version: "1.2.3",
    capabilities: { cover: true, harmony: true },
    limits: { maxUploadBytes: 1024, maxDurationSec: 30 },
  });
  assert.deepEqual(health, {
    protocol: EXTERNAL_ENGINE_PROTOCOL,
    status: "ready",
    version: "1.2.3",
    capabilities: { cover: true, training: false, harmony: true },
    limits: { maxUploadBytes: 1024, maxDurationSec: 30 },
  });

  const explicit = parseExternalHealth({
    protocol: EXTERNAL_ENGINE_PROTOCOL,
    status: "ok",
    version: "1.2.4",
    capabilities: { cover: true, training: false },
    limits: { maxUploadBytes: 2048 },
  });
  assert.equal(explicit.capabilities.training, false);
  assert.equal(Object.hasOwn(explicit.limits, "training"), false);
});

test("health parses and bounds the training capability limits", () => {
  const health = parseExternalHealth({
    protocol: EXTERNAL_ENGINE_PROTOCOL,
    status: "ready",
    version: "2.0.0",
    capabilities: { cover: true, training: true },
    limits: {
      maxUploadBytes: 4_000_000_000,
      training: TRAINING_LIMITS,
    },
  });
  assert.equal(health.capabilities.training, true);
  assert.deepEqual(health.limits.training, TRAINING_LIMITS);

  const minimal = parseExternalHealth({
    protocol: EXTERNAL_ENGINE_PROTOCOL,
    status: "ready",
    version: "2.0.1",
    capabilities: { cover: true, training: true },
    limits: {
      maxUploadBytes: 4_000_000_000,
      training: {
        maxUploadBytes: 2_000_000_000,
        maxSourceFiles: 1,
        maxModelBytes: 1,
        maxIndexBytes: 1,
        maxPreviewBytes: 1,
      },
    },
  });
  assert.deepEqual(minimal.limits.training, {
    maxUploadBytes: 2_000_000_000,
    maxSourceFiles: 1,
    maxModelBytes: 1,
    maxIndexBytes: 1,
    maxPreviewBytes: 1,
  });

  const snakeCase = parseExternalHealth({
    protocol: EXTERNAL_ENGINE_PROTOCOL,
    status: "ready",
    version: "2.0.2",
    capabilities: { cover: true, training: true },
    limits: {
      max_upload_bytes: 4_000_000_000,
      training: {
        max_upload_bytes: 2_000_000_000,
        max_source_files: 500,
        max_source_duration_sec: 86_400,
        max_steps: 10_000,
        max_model_bytes: 1_000_000_000,
        max_index_bytes: 250_000_000,
        max_preview_bytes: 64_000_000,
        max_preview_duration_sec: 60,
      },
    },
  });
  assert.deepEqual(snakeCase.limits.training, TRAINING_LIMITS);
});

test("health rejects missing, malformed and out-of-range training limits", () => {
  const raw = (training: unknown, capabilitiesTraining: unknown = true) => ({
    protocol: EXTERNAL_ENGINE_PROTOCOL,
    status: "ready",
    version: "2.0.0",
    capabilities: { cover: true, training: capabilitiesTraining },
    limits: {
      maxUploadBytes: 4_000_000_000,
      ...(training === Symbol.for("missing") ? {} : { training }),
    },
  });

  protocolInvalid(() => parseExternalHealth(raw(Symbol.for("missing"))));
  protocolInvalid(() => parseExternalHealth(raw(null)));
  protocolInvalid(() => parseExternalHealth(raw([])));
  protocolInvalid(() =>
    parseExternalHealth(raw({ ...TRAINING_LIMITS, maxUploadBytes: 0 })),
  );
  protocolInvalid(() =>
    parseExternalHealth(raw({ ...TRAINING_LIMITS, maxUploadBytes: 1.5 })),
  );
  protocolInvalid(() =>
    parseExternalHealth(raw({ ...TRAINING_LIMITS, maxSourceFiles: 0 })),
  );
  protocolInvalid(() =>
    parseExternalHealth(raw({ ...TRAINING_LIMITS, maxSourceFiles: 501 })),
  );
  protocolInvalid(() =>
    parseExternalHealth(raw({ ...TRAINING_LIMITS, maxSourceDurationSec: 0 })),
  );
  protocolInvalid(() =>
    parseExternalHealth(raw({ ...TRAINING_LIMITS, maxSteps: 0 })),
  );
  protocolInvalid(() =>
    parseExternalHealth(raw({ ...TRAINING_LIMITS, maxSteps: 10_001 })),
  );
  protocolInvalid(() =>
    parseExternalHealth(raw({ ...TRAINING_LIMITS, maxModelBytes: "100" })),
  );
  protocolInvalid(() =>
    parseExternalHealth(raw({ ...TRAINING_LIMITS, maxIndexBytes: -1 })),
  );
  protocolInvalid(() =>
    parseExternalHealth(raw({ ...TRAINING_LIMITS, maxPreviewBytes: 0 })),
  );
  protocolInvalid(() =>
    parseExternalHealth(raw({ ...TRAINING_LIMITS, maxPreviewDurationSec: 61 })),
  );
  protocolInvalid(() => parseExternalHealth(raw(undefined, "true")));
  protocolInvalid(() => parseExternalHealth(raw(undefined, null)));
});

test("training job status allows partial running metrics and validates complete output", () => {
  const running = parseExternalTrainingJobStatus(
    {
      id: "train-remote-1",
      status: "running",
      progress: 37.4,
      stage: "extractF0",
      metrics: {
        requestedSteps: 1800,
        clipCount: 14,
        elapsedMs: 3000,
      },
      error: { code: "REMOTE_RETRY" },
    },
    "train-remote-1",
  );
  assert.deepEqual(running, {
    id: "train-remote-1",
    status: "running",
    progress: 37,
    stage: "extractF0",
    metrics: {
      requestedSteps: 1800,
      clipCount: 14,
      elapsedMs: 3000,
    },
    errorCode: "REMOTE_RETRY",
  });

  const completed = parseExternalTrainingJobStatus({
    jobId: "train-remote-2",
    status: "completed",
    progress: 100,
    stage: "completed",
    metrics: COMPLETE_METRICS,
    artifacts: COMPLETE_ARTIFACTS,
  });
  assert.deepEqual(completed, {
    id: "train-remote-2",
    status: "completed",
    progress: 100,
    stage: "completed",
    metrics: COMPLETE_METRICS,
    artifacts: COMPLETE_ARTIFACTS,
  });

  const withExpectedId = parseExternalTrainingJobStatus(
    {
      status: "queued",
      progress: 0,
      stage: "queued",
    },
    "train-local-id",
  );
  assert.deepEqual(withExpectedId, {
    id: "train-local-id",
    status: "queued",
    progress: 0,
    stage: "queued",
  });

  const previewWithoutDuration = parseExternalTrainingJobStatus({
    status: "completed",
    progress: 100,
    stage: "completed",
    metrics: COMPLETE_METRICS,
    artifacts: {
      model: COMPLETE_ARTIFACTS.model,
      index: COMPLETE_ARTIFACTS.index,
      preview: {
        sizeBytes: COMPLETE_ARTIFACTS.preview.sizeBytes,
        sha256: COMPLETE_ARTIFACTS.preview.sha256,
      },
    },
  });
  assert.deepEqual(previewWithoutDuration.artifacts?.preview, {
    sizeBytes: COMPLETE_ARTIFACTS.preview.sizeBytes,
    sha256: COMPLETE_ARTIFACTS.preview.sha256,
  });
});

test("completed training requires every metric and all three verified artifacts", () => {
  const completed = {
    id: "train-complete",
    status: "completed",
    progress: 100,
    stage: "completed",
    metrics: COMPLETE_METRICS,
    artifacts: COMPLETE_ARTIFACTS,
  };

  for (const key of Object.keys(COMPLETE_METRICS)) {
    const metrics: Record<string, unknown> = { ...COMPLETE_METRICS };
    delete metrics[key];
    protocolInvalid(() =>
      parseExternalTrainingJobStatus({ ...completed, metrics }),
    );
  }
  for (const key of ["model", "index", "preview"] as const) {
    const artifacts: Record<string, unknown> = { ...COMPLETE_ARTIFACTS };
    delete artifacts[key];
    protocolInvalid(() =>
      parseExternalTrainingJobStatus({ ...completed, artifacts }),
    );
  }
  protocolInvalid(() =>
    parseExternalTrainingJobStatus({ ...completed, metrics: undefined }),
  );
  protocolInvalid(() =>
    parseExternalTrainingJobStatus({ ...completed, metrics: [] }),
  );
  protocolInvalid(() =>
    parseExternalTrainingJobStatus({
      ...completed,
      artifacts: {
        ...COMPLETE_ARTIFACTS,
        model: { sizeBytes: 0, sha256: SHA_A },
      },
    }),
  );
  protocolInvalid(() =>
    parseExternalTrainingJobStatus({
      ...completed,
      artifacts: {
        ...COMPLETE_ARTIFACTS,
        preview: {
          sizeBytes: COMPLETE_ARTIFACTS.preview.sizeBytes,
          sha256: "not-a-sha",
          durationSec: 12,
        },
      },
    }),
  );
  protocolInvalid(() =>
    parseExternalTrainingJobStatus({
      ...completed,
      artifacts: {
        ...COMPLETE_ARTIFACTS,
        preview: { ...COMPLETE_ARTIFACTS.preview, durationSec: 0 },
      },
    }),
  );
});

test("training job status rejects unknown stages, unsafe identity and malformed progress", () => {
  const base = {
    id: "train-stage",
    status: "running",
    progress: 50,
    stage: "train",
  };
  for (const stage of [
    "",
    "separating",
    "extractf0",
    "completed ",
    "../train",
    42,
  ]) {
    protocolInvalid(() =>
      parseExternalTrainingJobStatus({ ...base, stage }),
    );
  }
  for (const progress of [-0.01, 100.01, Number.NaN, Number.POSITIVE_INFINITY, "50"]) {
    protocolInvalid(() =>
      parseExternalTrainingJobStatus({ ...base, progress }),
    );
  }
  protocolInvalid(() =>
    parseExternalTrainingJobStatus({ ...base, status: "packaging" }),
  );
  protocolInvalid(() =>
    parseExternalTrainingJobStatus(base, "different-remote-id"),
  );
  protocolInvalid(() =>
    parseExternalTrainingJobStatus({ ...base, id: "../escape" }),
  );
  protocolInvalid(() =>
    parseExternalTrainingJobStatus({
      ...base,
      metrics: { requestedSteps: 0 },
    }),
  );
  protocolInvalid(() =>
    parseExternalTrainingJobStatus({
      ...base,
      metrics: { totalEpochs: 1.5 },
    }),
  );
  protocolInvalid(() =>
    parseExternalTrainingJobStatus({
      ...base,
      metrics: { elapsedMs: -1 },
    }),
  );

  const unsafeError = parseExternalTrainingJobStatus({
    ...base,
    error: "secret token and path",
  });
  assert.equal(unsafeError.errorCode, undefined);
  assert.equal(JSON.stringify(unsafeError).includes("secret token"), false);

  const cover = parseExternalJobStatus({
    id: "cover-1",
    status: "running",
    progress: 25,
    stage: "separating",
  });
  assert.equal(cover.stage, "separating");
});

test("public engine state carries local and external training readiness without leaking remote tokens", async () => {
  const repo = new StateRepository(new MemoryConfigAccess());
  const state = await repo.read();
  const qq = { available: false, voiceApi: false, detail: "未启用" };
  const components: Parameters<typeof redactedState>[1]["components"] = [];
  const externalState: ExternalEnginePublicState & { token: string } = {
    configured: true,
    effectiveBackend: "external",
    readyForCover: true,
    readyForTraining: true,
    trainingBackend: "external",
    status: "ready",
    mode: "remote-https",
    displayUrl: "https://private-engine.example.com",
    version: "2.0.0",
    detail: "外部训练引擎已就绪。",
    checkedAt: "2026-12-18T00:00:00.000Z",
    busy: false,
    capabilities: { cover: true, training: true, harmony: true },
    token: "never-leak-this-token",
  };

  const remote = redactedState(
    state,
    { components, onboardingComplete: true, qq, externalEngine: externalState },
    { remote: true },
  );
  assert.equal(remote.externalEngine.capabilities.training, true);
  assert.equal(remote.externalEngine.readyForTraining, true);
  assert.equal(remote.externalEngine.trainingBackend, "external");
  assert.equal(remote.externalEngine.displayUrl, "https://private-engine.example.com");
  assert.equal(JSON.stringify(remote).includes("private-engine.example.com"), true);
  assert.equal(JSON.stringify(remote).includes("never-leak-this-token"), false);

  const local = redactedState(state, {
    components,
    onboardingComplete: true,
    qq,
    externalEngine: {
      ...externalState,
      effectiveBackend: "local",
      readyForCover: false,
      readyForTraining: true,
      trainingBackend: "local",
      mode: "local-docker",
      displayUrl: "http://127.0.0.1:8787",
    },
  });
  assert.equal(local.externalEngine.readyForTraining, true);
  assert.equal(local.externalEngine.trainingBackend, "local");
  assert.equal(local.externalEngine.displayUrl, "http://127.0.0.1:8787");

  const unavailableExternal = redactedState(state, {
    components,
    onboardingComplete: false,
    qq,
    externalEngine: {
      ...externalState,
      status: "error",
      readyForTraining: true,
    },
  });
  assert.equal(unavailableExternal.externalEngine.readyForTraining, false);
  assert.equal(unavailableExternal.externalEngine.trainingBackend, "external");

  const unconfigured = redactedState(state, {
    components,
    onboardingComplete: false,
    qq,
  });
  assert.equal(unconfigured.externalEngine.readyForTraining, false);
  assert.equal(unconfigured.externalEngine.trainingBackend, "local");
  assert.equal(unconfigured.externalEngine.capabilities.training, false);
});

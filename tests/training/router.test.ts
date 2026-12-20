/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExternalTrainingRoute } from "../../src/external/controller.ts";
import { ExternalEngineError } from "../../src/external/errors.ts";
import {
  EXTERNAL_ENGINE_PROTOCOL,
  type ExternalEngineHealth,
} from "../../src/external/types.ts";
import { TrainingRouter } from "../../src/training/router.ts";
import type {
  TrainingJobSummary,
  TrainingStartRequest,
} from "../../src/training/types.ts";

type RouterOptions = ConstructorParameters<typeof TrainingRouter>[0];

function jobSummary(
  id: string,
  backend: "local" | "external",
): TrainingJobSummary {
  return {
    id,
    type: "training",
    backend,
    status: "queued",
    progress: 0,
    stage: "排队中",
    stageCode: "queued",
    message: "等待训练",
    voiceId: `voice-${backend === "local" ? "1".repeat(24) : "2".repeat(24)}`,
    voiceName: backend === "local" ? "本机声线" : "外部声线",
    requestedSteps: 800,
    totalEpochs: null,
    optimizerStepsEstimate: null,
    batchSize: 4,
    clipCount: null,
    sourceDurationSec: null,
    excludedSourceCount: 0,
    sampleHealth: null,
    estimate: null,
    elapsedMs: 0,
    remainingMs: null,
    cancelRequested: false,
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
    startedAt: null,
    finishedAt: null,
  };
}

function trainingRequest(): TrainingStartRequest {
  return {
    name: "路由器测试",
    sources: [
      {
        path: join(tmpdir(), "router-source.wav"),
        allowedRoot: tmpdir(),
        uploadId: "upload-router",
      },
    ],
    steps: 800,
    outputDirectory: join(tmpdir(), "router-voices"),
    externalUploadConfirmed: true,
  };
}

function health(): ExternalEngineHealth {
  return {
    protocol: EXTERNAL_ENGINE_PROTOCOL,
    status: "ready",
    version: "1.0.0",
    capabilities: { cover: true, training: true },
    limits: {
      maxUploadBytes: 1024 * 1024,
      training: {
        maxUploadBytes: 1024 * 1024,
        maxSourceFiles: 5,
        maxModelBytes: 1024 * 1024,
        maxIndexBytes: 1024 * 1024,
        maxPreviewBytes: 1024 * 1024,
      },
    },
  };
}

function createRouter(route: ExternalTrainingRoute) {
  const calls = {
    localInitialize: 0,
    externalInitialize: 0,
    localEnqueue: [] as TrainingStartRequest[],
    externalEnqueue: [] as Array<{
      request: TrainingStartRequest;
      route: ExternalTrainingRoute | undefined;
    }>,
  };
  const localJob = jobSummary("tr_111111111111111111", "local");
  const externalJob = jobSummary("tr_222222222222222222", "external");
  const local = {
    async initialize() {
      calls.localInitialize += 1;
    },
    async enqueueStart(request: TrainingStartRequest) {
      calls.localEnqueue.push(request);
      return localJob;
    },
    async cancel() {
      return localJob;
    },
    list() {
      return [localJob];
    },
    get() {
      return null;
    },
    estimateTraining() {
      return {
        expectedMs: 1,
        lowerMs: 1,
        upperMs: 1,
        expectedMinutes: 1,
        lowerMinutes: 1,
        upperMinutes: 1,
        calibrationRatio: 1,
      };
    },
    async shutdown() {},
  } as unknown as RouterOptions["local"];
  const external = {
    async initialize() {
      calls.externalInitialize += 1;
    },
    async enqueueStart(
      request: TrainingStartRequest,
      selectedRoute?: ExternalTrainingRoute,
    ) {
      calls.externalEnqueue.push({ request, route: selectedRoute });
      return externalJob;
    },
    async cancel() {
      return externalJob;
    },
    async resume() {
      return externalJob;
    },
    list() {
      return [externalJob];
    },
    get() {
      return null;
    },
    estimateTraining() {
      return {
        expectedMs: 1,
        lowerMs: 1,
        upperMs: 1,
        expectedMinutes: 1,
        lowerMinutes: 1,
        upperMinutes: 1,
        calibrationRatio: 1,
      };
    },
    async shutdown() {},
  } as unknown as RouterOptions["external"];
  const engine: RouterOptions["engine"] = {
    async withTrainingRoute<T>(
      work: (selectedRoute: ExternalTrainingRoute) => Promise<T>,
    ): Promise<T> {
      return work(structuredClone(route));
    },
  };
  return {
    router: new TrainingRouter({ local, external, engine }),
    calls,
    localJob,
    externalJob,
  };
}

test("a cover-only external engine leaves training on the local backend", async () => {
  const { router, calls, localJob } = createRouter({
    backend: "local",
    ready: false,
  });
  const request = trainingRequest();

  const result = await router.enqueueStart(request);

  assert.equal(result, localJob);
  assert.deepEqual(calls.localEnqueue, [request]);
  assert.equal(calls.externalEnqueue.length, 0);
});

test("an external engine that declares training but is not ready fails closed instead of using local", async () => {
  const cases: Array<{ reasonCode: string; expected: string }> = [
    { reasonCode: "config_invalid", expected: "config_invalid" },
    { reasonCode: "network", expected: "network" },
    { reasonCode: "request_timeout", expected: "request_timeout" },
    { reasonCode: "training_unsupported", expected: "training_unsupported" },
    { reasonCode: "unsupported", expected: "training_unsupported" },
  ];

  for (const entry of cases) {
    const { router, calls } = createRouter({
      backend: "external",
      ready: false,
      reasonCode: entry.reasonCode,
    });
    await assert.rejects(
      router.enqueueStart(trainingRequest()),
      (error: unknown) =>
        error instanceof ExternalEngineError &&
        error.code === entry.expected,
      entry.reasonCode,
    );
    assert.equal(calls.localEnqueue.length, 0, entry.reasonCode);
    assert.equal(calls.externalEnqueue.length, 0, entry.reasonCode);
  }
});

test("a ready external training route forwards the health-qualified route to the external coordinator", async () => {
  const route: ExternalTrainingRoute = {
    backend: "external",
    ready: true,
    configId: "config-training-123",
    health: health(),
  };
  const { router, calls, externalJob } = createRouter(route);
  const request = trainingRequest();

  const result = await router.enqueueStart(request);

  assert.equal(result, externalJob);
  assert.equal(calls.localEnqueue.length, 0);
  assert.equal(calls.externalEnqueue.length, 1);
  assert.equal(calls.externalEnqueue[0]!.request, request);
  assert.deepEqual(calls.externalEnqueue[0]!.route, route);
});

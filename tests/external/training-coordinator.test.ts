/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";
import { join } from "node:path";
import test from "node:test";
import type { VoiceRecord } from "../../src/core/model.ts";
import { MemoryConfigAccess, StateRepository } from "../../src/core/store.ts";
import { ExternalEngineController, type ExternalTrainingRoute } from "../../src/external/controller.ts";
import { ExternalEngineError } from "../../src/external/errors.ts";
import { ExternalEngineConfigRepository } from "../../src/external/repository.ts";
import { AtomicExternalTrainingRepository } from "../../src/external/training-repository.ts";
import { ExternalTrainingCoordinator } from "../../src/external/training-coordinator.ts";
import type {
  DownloadResponse,
  ExternalEngineTransport,
  JsonResponse,
  MultipartPart,
} from "../../src/external/transport.ts";
import {
  EXTERNAL_ENGINE_PROTOCOL,
  type ExternalEngineConfig,
  type ExternalEngineHealth,
  type ExternalTrainingJobStatus,
  type ExternalTrainingMetrics,
} from "../../src/external/types.ts";
import type {
  TrainingStartRequest,
  TrainingVoiceWriter,
} from "../../src/training/types.ts";
import { FakeExternalTransport, artifactDescriptor, wavBuffer } from "./fixtures.ts";

const REMOTE_JOB_ID = "training-remote-1";
const SPEC_SECRET_TOKEN = "training-secret-token";
const MODEL_BYTES = Buffer.from("whale-song-external-model-bytes");
const INDEX_BYTES = Buffer.from("whale-song-external-index-bytes");
const PREVIEW_BYTES = wavBuffer(1);
const MODEL_PATH = `/v1/training-jobs/${REMOTE_JOB_ID}/model`;
const INDEX_PATH = `/v1/training-jobs/${REMOTE_JOB_ID}/index`;
const PREVIEW_PATH = `/v1/training-jobs/${REMOTE_JOB_ID}/preview`;
const REMOTE_PATH = `/v1/training-jobs/${REMOTE_JOB_ID}`;

const MODEL_DESCRIPTOR = artifactDescriptor(MODEL_BYTES);
const INDEX_DESCRIPTOR = artifactDescriptor(INDEX_BYTES);
const PREVIEW_DESCRIPTOR = artifactDescriptor(PREVIEW_BYTES, 1);

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function trainingHealth(maxSteps = 5_000): ExternalEngineHealth {
  return {
    protocol: EXTERNAL_ENGINE_PROTOCOL,
    status: "ready",
    version: "1.0.0",
    capabilities: { cover: true, training: true },
    limits: {
      maxUploadBytes: 32 * 1024 * 1024,
      maxDurationSec: 300,
      training: {
        maxUploadBytes: 32 * 1024 * 1024,
        maxSourceFiles: 10,
        maxSourceDurationSec: 300,
        maxSteps,
        maxModelBytes: 4 * 1024 * 1024,
        maxIndexBytes: 1024 * 1024,
        maxPreviewBytes: 4 * 1024 * 1024,
        maxPreviewDurationSec: 10,
      },
    },
  };
}

function trainingMetrics(
  requestedSteps = 800,
  overrides: Partial<ExternalTrainingMetrics> = {},
): ExternalTrainingMetrics {
  return {
    requestedSteps,
    totalEpochs: 16,
    optimizerStepsEstimate: requestedSteps + 32,
    sourceDurationSec: 42.5,
    clipCount: 12,
    rejectedClipCount: 2,
    excludedSourceCount: 1,
    elapsedMs: 12_345,
    ...overrides,
  };
}

function completedStatus(
  requestedSteps = 800,
  overrides: Partial<ExternalTrainingMetrics> = {},
): ExternalTrainingJobStatus {
  return {
    id: REMOTE_JOB_ID,
    status: "completed",
    progress: 100,
    stage: "completed",
    metrics: trainingMetrics(requestedSteps, overrides),
    artifacts: {
      model: MODEL_DESCRIPTOR,
      index: INDEX_DESCRIPTOR,
      preview: PREVIEW_DESCRIPTOR,
    },
  };
}

interface PostCall {
  config: ExternalEngineConfig;
  path: string;
  parts: MultipartPart[];
  options: {
    timeoutMs?: number;
    maxUploadBytes: number;
    headers?: Record<string, string>;
  };
}

interface DownloadCall {
  config: ExternalEngineConfig;
  path: string;
  destination: string;
  options: {
    timeoutMs?: number;
    maxBytes?: number;
    expectedSize?: number;
    allowNotFound?: boolean;
    submission?: boolean;
  };
}

class TrainingFakeTransport implements ExternalEngineTransport {
  readonly postCalls: PostCall[] = [];
  readonly pollCalls: string[] = [];
  readonly downloadCalls: DownloadCall[] = [];
  readonly deleteCalls: string[] = [];
  readonly pollResponses: Array<unknown | Error> = [];
  readonly downloadErrors = new Map<string, Array<unknown | Error>>();
  readonly deleteStatusCodes: number[] = [];
  readonly pollEntered: Promise<void>;
  #resolvePollEntered: (() => void) | undefined;
  submitResponse: unknown = { jobId: REMOTE_JOB_ID };
  submitError: unknown;
  hangPolls = false;

  constructor() {
    this.pollEntered = new Promise<void>((resolve) => {
      this.#resolvePollEntered = resolve;
    });
  }

  async getJson(
    _config: ExternalEngineConfig,
    path: string,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<JsonResponse> {
    if (options.signal?.aborted) {
      throw new ExternalEngineError("request_cancelled");
    }
    this.pollCalls.push(path);
    if (this.hangPolls) {
      this.#resolvePollEntered?.();
      return await new Promise<JsonResponse>((_resolve, reject) => {
        const signal = options.signal;
        const abort = () => {
          signal?.removeEventListener("abort", abort);
          reject(new ExternalEngineError("request_cancelled"));
        };
        if (signal?.aborted) {
          abort();
        } else {
          signal?.addEventListener("abort", abort, { once: true });
        }
      });
    }
    const next = this.pollResponses.shift();
    if (next === undefined) throw new ExternalEngineError("network");
    if (next instanceof Error) throw next;
    return {
      statusCode: 200,
      headers: { "content-type": "application/json" },
      value: structuredClone(next),
    };
  }

  async postMultipartJson(
    config: ExternalEngineConfig,
    path: string,
    parts: readonly MultipartPart[],
    options: {
      signal?: AbortSignal;
      timeoutMs?: number;
      maxUploadBytes: number;
      headers?: Record<string, string>;
    },
  ): Promise<JsonResponse> {
    if (options.signal?.aborted) {
      throw new ExternalEngineError("request_cancelled");
    }
    this.postCalls.push({
      config: structuredClone(config),
      path,
      parts: [...parts],
      options: {
        timeoutMs: options.timeoutMs,
        maxUploadBytes: options.maxUploadBytes,
        ...(options.headers ? { headers: { ...options.headers } } : {}),
      },
    });
    if (this.submitError !== undefined) throw this.submitError;
    return {
      statusCode: 202,
      headers: { "content-type": "application/json" },
      value: structuredClone(this.submitResponse),
    };
  }

  async deleteJob(
    config: ExternalEngineConfig,
    path: string,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<void> {
    const result = await this.deleteJobDetailed(config, path, options);
    if (![200, 202, 204, 404, 409].includes(result.statusCode)) {
      throw new ExternalEngineError("request_rejected");
    }
  }

  async deleteJobDetailed(
    _config: ExternalEngineConfig,
    path: string,
    _options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<{ statusCode: number }> {
    this.deleteCalls.push(path);
    return { statusCode: this.deleteStatusCodes.shift() ?? 204 };
  }

  async download(
    config: ExternalEngineConfig,
    path: string,
    destination: string,
    options: {
      signal?: AbortSignal;
      timeoutMs?: number;
      maxBytes?: number;
      expectedSize?: number;
      allowNotFound?: boolean;
      submission?: boolean;
    } = {},
  ): Promise<DownloadResponse> {
    if (options.signal?.aborted) {
      throw new ExternalEngineError("request_cancelled");
    }
    this.downloadCalls.push({
      config: structuredClone(config),
      path,
      destination,
      options: {
        timeoutMs: options.timeoutMs,
        maxBytes: options.maxBytes,
        expectedSize: options.expectedSize,
        allowNotFound: options.allowNotFound,
        submission: options.submission,
      },
    });
    const failure = this.downloadErrors.get(path)?.shift();
    if (failure !== undefined) throw failure;
    const bytes =
      path === MODEL_PATH
        ? MODEL_BYTES
        : path === INDEX_PATH
          ? INDEX_BYTES
          : path === PREVIEW_PATH
            ? PREVIEW_BYTES
            : undefined;
    if (!bytes) {
      if (options.allowNotFound) {
        return {
          statusCode: 404,
          headers: {},
          sizeBytes: 0,
          notFound: true,
        };
      }
      throw new ExternalEngineError("not_found");
    }
    if (options.maxBytes !== undefined && bytes.byteLength > options.maxBytes) {
      throw new ExternalEngineError("artifact_too_large");
    }
    await writeFile(destination, bytes);
    const headers: IncomingHttpHeaders = {};
    return {
      statusCode: 200,
      headers,
      sizeBytes: bytes.byteLength,
    };
  }
}

interface VoiceWrite {
  voice: VoiceRecord;
  outputDirectory: string | undefined;
}

interface CoordinatorOverrides {
  transport?: TrainingFakeTransport;
  voiceWriter?: TrainingVoiceWriter;
  retryAttempts?: number;
  pollIntervalMs?: number;
  lifetime?: AbortSignal;
}

async function createHarness(
  t: { after(fn: () => unknown): void },
  options: {
    transport?: TrainingFakeTransport;
    voiceWriter?: TrainingVoiceWriter;
    retryAttempts?: number;
  } = {},
) {
  const root = await mkdtemp(
    join(process.cwd(), ".external-training-coordinator-test-"),
  );
  const sourceDirectory = join(root, "sources");
  const outputDirectory = join(root, "voices");
  await mkdir(sourceDirectory, { recursive: true });
  await mkdir(outputDirectory, { recursive: true });
  const firstSourceBytes = Buffer.from("private-training-source-one");
  const secondSourceBytes = Buffer.from("private-training-source-two");
  const firstSourcePath = join(sourceDirectory, "private-alpha.wav");
  const secondSourcePath = join(sourceDirectory, "private-beta.MP3");
  await writeFile(firstSourcePath, firstSourceBytes);
  await writeFile(secondSourcePath, secondSourceBytes);

  const statePath = join(root, "external-training-state.json");
  const access = new MemoryConfigAccess();
  const configs = new ExternalEngineConfigRepository(access);
  const config = await configs.save({
    url: "http://127.0.0.1:8787/",
    token: SPEC_SECRET_TOKEN,
  });
  const health = trainingHealth();
  const route: ExternalTrainingRoute = {
    backend: "external",
    ready: true,
    configId: config.id,
    health,
  };
  const transport = options.transport ?? new TrainingFakeTransport();
  const voices: VoiceWrite[] = [];
  const defaultWriter: TrainingVoiceWriter = async (voice, output) => {
    voices.push({
      voice: structuredClone(voice),
      outputDirectory: output,
    });
  };
  const coordinators: ExternalTrainingCoordinator[] = [];
  const makeCoordinator = (overrides: CoordinatorOverrides = {}) => {
    const coordinator = new ExternalTrainingCoordinator({
      repository: new AtomicExternalTrainingRepository(statePath),
      configs,
      transport: overrides.transport ?? transport,
      external: { trainingRoute: async () => structuredClone(route) },
      voiceWriter: overrides.voiceWriter ?? options.voiceWriter ?? defaultWriter,
      retryAttempts: overrides.retryAttempts ?? options.retryAttempts ?? 1,
      pollIntervalMs: overrides.pollIntervalMs ?? 10,
      ...(overrides.lifetime ? { lifetime: overrides.lifetime } : {}),
    });
    coordinators.push(coordinator);
    return coordinator;
  };
  const coordinator = makeCoordinator();
  t.after(async () => {
    await Promise.allSettled(coordinators.map((item) => item.shutdown()));
    await rm(root, { recursive: true, force: true });
  });

  const sources = [
    {
      path: firstSourcePath,
      allowedRoot: sourceDirectory,
      uploadId: "upload-training-a",
    },
    {
      path: secondSourcePath,
      allowedRoot: sourceDirectory,
      uploadId: "upload-training-b",
    },
  ] as const;
  const request = (
    overrides: Partial<TrainingStartRequest> = {},
  ): TrainingStartRequest => ({
    name: "潮汐声线",
    sources,
    steps: 800,
    outputDirectory,
    batchSize: 4,
    maxClipCount: 12,
    maxSourceDurationSec: 120,
    maxSourceFiles: 5,
    silenceNoiseDb: -40,
    silenceMinDurationSec: 0.35,
    externalUploadConfirmed: true,
    ...overrides,
  });

  return {
    root,
    sourceDirectory,
    outputDirectory,
    statePath,
    access,
    configs,
    config,
    health,
    transport,
    voices,
    coordinators,
    makeCoordinator,
    coordinator,
    request,
    firstSourceBytes,
    secondSourceBytes,
  };
}

async function waitWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

test("uploads multiple samples with an idempotency key, verifies artifacts, writes the manifest, and publishes the voice", async (t) => {
  const harness = await createHarness(t);
  harness.transport.pollResponses.push(completedStatus());
  const queued = await harness.coordinator.enqueueStart(
    harness.request({ maxSourceDurationSec: 999 }),
  );
  await harness.coordinator.waitForIdle();

  const completed = harness.coordinator.get(queued.id);
  assert.ok(completed);
  assert.equal(completed.backend, "external");
  assert.equal(completed.status, "completed");
  assert.equal(completed.progress, 100);
  assert.equal(completed.requestedSteps, 800);
  assert.equal(completed.totalEpochs, 16);
  assert.equal(completed.optimizerStepsEstimate, 832);
  assert.equal(completed.clipCount, 12);
  assert.equal(completed.sourceDurationSec, 42.5);
  assert.equal(completed.excludedSourceCount, 1);
  assert.equal(completed.elapsedMs, 12_345);
  assert.equal(completed.retryAvailable, undefined);
  assert.equal(completed.submissionUncertain, undefined);
  assert.deepEqual(await harness.coordinator.activity(), {
    busy: false,
    unknownSubmission: false,
  });

  assert.equal(harness.transport.postCalls.length, 1);
  const post = harness.transport.postCalls[0]!;
  assert.equal(post.config.id, harness.config.id);
  assert.equal(post.config.token, SPEC_SECRET_TOKEN);
  assert.equal(post.path, "/v1/training-jobs");
  assert.equal(post.options.headers?.["Idempotency-Key"], queued.id);
  assert.equal(post.options.maxUploadBytes, 32 * 1024 * 1024);
  assert.deepEqual(
    post.parts.map((part) => [part.kind, part.name]),
    [
      ["field", "request"],
      ["file", "sample-0"],
      ["file", "sample-1"],
    ],
  );
  const requestPart = post.parts[0]!;
  const firstPart = post.parts[1]!;
  const secondPart = post.parts[2]!;
  assert.equal(requestPart.kind, "field");
  if (requestPart.kind !== "field") assert.fail("request must be a field part");
  assert.equal(firstPart.kind, "file");
  assert.equal(secondPart.kind, "file");
  if (firstPart.kind !== "file" || secondPart.kind !== "file") {
    assert.fail("samples must be file parts");
  }
  assert.equal(firstPart.filename, "sample-0.wav");
  assert.equal(firstPart.contentType, "audio/wav");
  assert.equal(firstPart.path, join(harness.sourceDirectory, "private-alpha.wav"));
  assert.equal(secondPart.filename, "sample-1.mp3");
  assert.equal(secondPart.contentType, "audio/mpeg");
  assert.equal(secondPart.path, join(harness.sourceDirectory, "private-beta.MP3"));

  const body = JSON.parse(requestPart.bytes.toString("utf8")) as {
    protocol: string;
    extension: string;
    jobId: string;
    voice: { id: string; name: string };
    training: {
      requestedSteps: number;
      sampleRate: string;
      modelVersion: string;
      maxSourceDurationSec: number;
    };
    samples: Array<{
      part: string;
      filename: string;
      mimeType: string;
      sizeBytes: number;
      sha256: string;
    }>;
  };
  assert.equal(body.protocol, EXTERNAL_ENGINE_PROTOCOL);
  assert.equal(body.extension, "training-v1");
  assert.equal(body.jobId, queued.id);
  assert.deepEqual(body.voice, { id: queued.voiceId, name: "潮汐声线" });
  assert.equal(body.training.requestedSteps, 800);
  assert.equal(body.training.sampleRate, "40k");
  assert.equal(body.training.modelVersion, "v2");
  assert.equal(body.training.maxSourceDurationSec, 300);
  assert.deepEqual(body.samples, [
    {
      part: "sample-0",
      filename: "sample-0.wav",
      mimeType: "audio/wav",
      sizeBytes: harness.firstSourceBytes.byteLength,
      sha256: sha256(harness.firstSourceBytes),
    },
    {
      part: "sample-1",
      filename: "sample-1.mp3",
      mimeType: "audio/mpeg",
      sizeBytes: harness.secondSourceBytes.byteLength,
      sha256: sha256(harness.secondSourceBytes),
    },
  ]);
  const serializedBody = JSON.stringify(body);
  assert.equal(serializedBody.includes("private-alpha.wav"), false);
  assert.equal(serializedBody.includes("private-beta.MP3"), false);
  assert.equal(serializedBody.includes(harness.root), false);
  assert.equal(serializedBody.includes(SPEC_SECRET_TOKEN), false);

  assert.deepEqual(
    harness.transport.downloadCalls.map((call) => call.path),
    [MODEL_PATH, INDEX_PATH, PREVIEW_PATH],
  );
  assert.ok(harness.transport.pollCalls.length >= 1);
  assert.equal(harness.transport.deleteCalls.length, 0);

  const finalDirectory = join(harness.outputDirectory, queued.voiceId);
  assert.deepEqual(
    (await readdir(finalDirectory)).sort(),
    ["manifest.json", "model.pth", "preview.wav", "voice.index"],
  );
  assert.deepEqual(await readFile(join(finalDirectory, "model.pth")), MODEL_BYTES);
  assert.deepEqual(await readFile(join(finalDirectory, "voice.index")), INDEX_BYTES);
  assert.deepEqual(await readFile(join(finalDirectory, "preview.wav")), PREVIEW_BYTES);
  const manifest = JSON.parse(
    await readFile(join(finalDirectory, "manifest.json"), "utf8"),
  ) as Record<string, unknown>;
  assert.equal(manifest.format, "whale-song-rvc-v1");
  assert.equal(manifest.createdBy, "whale-song-training");
  assert.equal(manifest.voiceId, queued.voiceId);
  assert.equal(manifest.modelSha256, MODEL_DESCRIPTOR.sha256);
  assert.equal(manifest.indexSha256, INDEX_DESCRIPTOR.sha256);
  assert.equal(manifest.steps, 800);
  assert.equal(manifest.clipCount, 12);
  assert.equal(manifest.requestedSteps, 800);
  assert.equal(manifest.totalEpochs, 16);
  assert.equal(manifest.optimizerStepsEstimate, 832);
  await assert.rejects(
    stat(join(harness.outputDirectory, `.training-external-${queued.id}`)),
  );

  assert.equal(harness.voices.length, 2);
  const queuedVoice = harness.voices[0]!;
  assert.equal(queuedVoice.voice.id, queued.voiceId);
  assert.equal(queuedVoice.voice.status, "training");
  assert.equal(queuedVoice.voice.name, "潮汐声线");
  assert.equal(queuedVoice.outputDirectory, harness.outputDirectory);
  const readyVoice = harness.voices[1]!;
  assert.equal(readyVoice.voice.id, queued.voiceId);
  assert.equal(readyVoice.voice.status, "ready");
  assert.equal(readyVoice.voice.kind, "custom-rvc");
  assert.equal(readyVoice.voice.modelPath, join(finalDirectory, "model.pth"));
  assert.equal(readyVoice.voice.modelSha256, MODEL_DESCRIPTOR.sha256);
  assert.equal(readyVoice.voice.indexPath, join(finalDirectory, "voice.index"));
  assert.equal(readyVoice.voice.indexSha256, INDEX_DESCRIPTOR.sha256);
  assert.equal(readyVoice.voice.previewPath, join(finalDirectory, "preview.wav"));
  assert.equal(readyVoice.outputDirectory, harness.outputDirectory);
  assert.equal(JSON.stringify(completed).includes(SPEC_SECRET_TOKEN), false);
});

test("shutdown leaves an unreadable external training state document untouched", async (t) => {
  const root = await mkdtemp(
    join(process.cwd(), ".external-training-corrupt-state-"),
  );
  t.after(() => rm(root, { recursive: true, force: true }));
  const statePath = join(root, "external-training-state.json");
  const original = '{"version":1,"jobs":[';
  await writeFile(statePath, original, "utf8");
  const configs = new ExternalEngineConfigRepository(new MemoryConfigAccess());
  const coordinator = new ExternalTrainingCoordinator({
    repository: new AtomicExternalTrainingRepository(statePath),
    configs,
    transport: new TrainingFakeTransport(),
    external: {
      trainingRoute: async () => ({
        backend: "local",
        ready: false,
      }),
    },
    voiceWriter: async () => undefined,
  });

  await assert.rejects(coordinator.initialize(), /JSON|状态/);
  await coordinator.shutdown();
  assert.equal(await readFile(statePath, "utf8"), original);
});

test("cancelling while submit config is loading cannot start a POST or resurrect an uncertain job", async (t) => {
  const harness = await createHarness(t);
  const originalRead = harness.configs.read.bind(harness.configs);
  let entered!: () => void;
  const configReadEntered = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const holdRead = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reads = 0;
  harness.configs.read = async () => {
    reads += 1;
    entered();
    await holdRead;
    return originalRead();
  };

  const queued = await harness.coordinator.enqueueStart(harness.request());
  await configReadEntered;
  const cancelled = await harness.coordinator.cancel(queued.id);
  assert.equal(cancelled?.status, "cancelled");
  release();
  await harness.coordinator.waitForIdle();

  const final = harness.coordinator.get(queued.id);
  assert.equal(final?.status, "cancelled");
  assert.equal(final?.submissionUncertain, undefined);
  assert.equal(reads, 1);
  assert.equal(harness.transport.postCalls.length, 0);
  assert.deepEqual(await harness.coordinator.activity(), {
    busy: false,
    unknownSubmission: false,
  });
});

test("a cancellation requested during local publication waits for the atomic publish outcome", async (t) => {
  let readyEntered!: () => void;
  const readyStarted = new Promise<void>((resolve) => {
    readyEntered = resolve;
  });
  let release!: () => void;
  const holdReady = new Promise<void>((resolve) => {
    release = resolve;
  });
  const voiceWriter: TrainingVoiceWriter = async (voice) => {
    if (voice.status === "ready") {
      readyEntered();
      await holdReady;
    }
  };
  const harness = await createHarness(t, { voiceWriter });
  harness.transport.pollResponses.push(completedStatus());
  const queued = await harness.coordinator.enqueueStart(harness.request());
  await readyStarted;

  let settled = false;
  const cancelAttempt = harness.coordinator.cancel(queued.id).then((result) => {
    settled = true;
    return result;
  });
  await new Promise<void>((resolve) => setTimeout(resolve, 20));
  assert.equal(settled, false);
  release();
  const result = await cancelAttempt;
  await harness.coordinator.waitForIdle();

  assert.equal(result?.status, "completed");
  assert.equal(harness.coordinator.get(queued.id)?.status, "completed");
  assert.equal(harness.transport.deleteCalls.length, 0);
});

test("cancel keeps ownership recoverable when the frozen engine config can no longer be read", async (t) => {
  const harness = await createHarness(t);
  harness.transport.hangPolls = true;
  const queued = await harness.coordinator.enqueueStart(harness.request());
  await waitWithTimeout(
    harness.transport.pollEntered,
    5_000,
    "the coordinator did not enter remote polling",
  );
  await harness.configs.save({
    url: "http://127.0.0.1:8788/",
    token: "replacement-token",
  });

  const pending = await harness.coordinator.cancel(queued.id);
  assert.equal(pending?.status, "training");
  assert.equal(pending?.cancelRequested, true);
  assert.match(pending?.stage ?? "", /取消尚未确认/);
  assert.equal(harness.transport.deleteCalls.length, 0);
  assert.equal((await harness.coordinator.activity()).busy, true);
});

test("a POST response without a remote ID becomes uncertain, is never re-sent after restart, and is released only by explicit cancellation", async (t) => {
  const harness = await createHarness(t);
  harness.transport.submitResponse = { status: "accepted" };
  const queued = await harness.coordinator.enqueueStart(harness.request());
  await harness.coordinator.waitForIdle();

  const failed = harness.coordinator.get(queued.id);
  assert.equal(failed?.status, "failed");
  assert.equal(failed?.errorCode, "EXTERNAL_SUBMISSION_UNCERTAIN");
  assert.equal(failed?.submissionUncertain, true);
  assert.equal(failed?.retryAvailable, undefined);
  assert.equal(harness.transport.postCalls.length, 1);
  assert.deepEqual(await harness.coordinator.activity(), {
    busy: true,
    unknownSubmission: true,
  });

  await harness.coordinator.shutdown();
  const restarted = harness.makeCoordinator();
  await restarted.initialize();
  await restarted.waitForIdle();
  const afterRestart = restarted.get(queued.id);
  assert.equal(afterRestart?.status, "failed");
  assert.equal(afterRestart?.errorCode, "EXTERNAL_SUBMISSION_UNCERTAIN");
  assert.equal(afterRestart?.submissionUncertain, true);
  assert.equal(harness.transport.postCalls.length, 1);
  assert.equal(harness.transport.deleteCalls.length, 0);
  assert.deepEqual(await restarted.activity(), {
    busy: true,
    unknownSubmission: true,
  });
  await assert.rejects(
    restarted.resume(queued.id),
    /不能重发|明确取消/,
  );

  const cancelled = await restarted.cancel(queued.id);
  assert.equal(cancelled?.status, "cancelled");
  assert.equal(cancelled?.errorCode, "EXTERNAL_SUBMISSION_ABANDONED");
  assert.equal(harness.transport.postCalls.length, 1);
  assert.equal(harness.transport.deleteCalls.length, 0);
  assert.deepEqual(await restarted.activity(), {
    busy: false,
    unknownSubmission: false,
  });
});

test("a legacy DNS-blocked training job upgrades in place and resumes without uploading samples twice", async (t) => {
  const h = await createHarness(t);
  h.transport.pollResponses.push(new ExternalEngineError("network"));
  const queued = await h.coordinator.enqueueStart(h.request());
  await h.coordinator.waitForIdle();
  await h.coordinator.shutdown();
  const sourceUrl = "http://engine.example.test:9880";
  await h.access.save("external-engine.json", { ...h.config, url: sourceUrl });
  const restarted = h.makeCoordinator();
  h.transport.pollResponses.push(new ExternalEngineError("address_blocked"));
  await restarted.initialize();
  await restarted.waitForIdle();
  const transport = new FakeExternalTransport();
  transport.healthError = new ExternalEngineError("address_blocked");
  const engine = new ExternalEngineController({
    repo: new StateRepository(h.access), configs: h.configs, transport,
  });
  engine.bindActivity({
    busy: async () => (await restarted.activity()).busy,
    hasUnknownSubmission: async () => (await restarted.activity()).unknownSubmission,
    migrationJobs: () => restarted.migrationJobs(),
  });
  assert.equal((await engine.state()).reasonCode, "address_blocked");
  await assert.rejects(engine.clear(), { code: "config_busy" });
  transport.healthError = undefined;
  transport.healthValue = trainingHealth();
  transport.statusResponses.push({ id: REMOTE_JOB_ID, status: "running", progress: 50 });
  const url = "https://engine.example.test";
  await engine.upgradeToHttps({ sourceUrl, url });
  assert.deepEqual(await h.configs.read(), { ...h.config, url, token: null });
  assert.deepEqual(transport.pollCalls, [REMOTE_PATH]);
  h.transport.pollResponses.push(completedStatus());
  await restarted.resume(queued.id);
  await restarted.waitForIdle();
  assert.equal(restarted.get(queued.id)?.status, "completed");
  assert.equal(h.transport.postCalls.length, 1);
  assert.equal(transport.postCalls.length, 0);
  await engine.clear();
  assert.equal(await h.configs.read(), null);
});

test("restarting with a known remote ID resumes polling and publication without submitting again", async (t) => {
  const harness = await createHarness(t);
  harness.transport.pollResponses.push(
    new ExternalEngineError("network"),
    completedStatus(),
  );
  const queued = await harness.coordinator.enqueueStart(harness.request());
  await harness.coordinator.waitForIdle();

  const interrupted = harness.coordinator.get(queued.id);
  assert.equal(interrupted?.status, "failed");
  assert.equal(interrupted?.errorCode, "EXTERNAL_NETWORK");
  assert.equal(interrupted?.retryAvailable, true);
  assert.equal(harness.transport.postCalls.length, 1);
  assert.equal(harness.transport.pollCalls.length, 1);
  assert.equal(harness.transport.downloadCalls.length, 0);

  await harness.coordinator.shutdown();
  const restarted = harness.makeCoordinator();
  await restarted.initialize();
  await restarted.waitForIdle();

  const completed = restarted.get(queued.id);
  assert.equal(completed?.status, "completed", JSON.stringify(completed));
  assert.equal(completed?.progress, 100);
  assert.equal(completed?.clipCount, 12);
  assert.equal(completed?.voiceId, queued.voiceId);
  assert.equal(harness.transport.postCalls.length, 1);
  assert.equal(harness.transport.pollCalls.length, 2);
  assert.deepEqual(
    harness.transport.downloadCalls.map((call) => call.path),
    [MODEL_PATH, INDEX_PATH, PREVIEW_PATH],
  );
  assert.equal(harness.voices.at(-1)?.voice.status, "ready");
  assert.deepEqual(
    (await readdir(join(harness.outputDirectory, queued.voiceId))).sort(),
    ["manifest.json", "model.pth", "preview.wav", "voice.index"],
  );
  assert.deepEqual(await restarted.activity(), {
    busy: false,
    unknownSubmission: false,
  });
});

test("a download failure can be resumed and verifies artifacts without a second POST", async (t) => {
  const harness = await createHarness(t);
  harness.transport.pollResponses.push(
    completedStatus(),
    completedStatus(),
  );
  harness.transport.downloadErrors.set(MODEL_PATH, [
    new ExternalEngineError("network"),
  ]);
  const queued = await harness.coordinator.enqueueStart(harness.request());
  await harness.coordinator.waitForIdle();

  const interrupted = harness.coordinator.get(queued.id);
  assert.equal(interrupted?.status, "failed");
  assert.equal(interrupted?.errorCode, "EXTERNAL_NETWORK");
  assert.equal(interrupted?.retryAvailable, true);
  assert.equal(harness.transport.postCalls.length, 1);
  assert.equal(
    harness.transport.downloadCalls.filter((call) => call.path === MODEL_PATH)
      .length,
    1,
  );

  const resumed = await harness.coordinator.resume(queued.id);
  assert.ok(resumed);
  await harness.coordinator.waitForIdle();
  const completed = harness.coordinator.get(queued.id);
  assert.equal(completed?.status, "completed");
  assert.equal(completed?.sourceDurationSec, 42.5);
  assert.equal(harness.transport.postCalls.length, 1);
  assert.equal(harness.transport.pollCalls.length, 2);
  assert.equal(
    harness.transport.downloadCalls.filter((call) => call.path === MODEL_PATH)
      .length,
    2,
  );
  assert.equal(harness.voices.at(-1)?.voice.status, "ready");
  await assert.rejects(
    stat(join(harness.outputDirectory, `.training-external-${queued.id}`)),
  );
});

test("an already-aborted coordinator recovers durable state without scheduling network work", async (t) => {
  const harness = await createHarness(t);
  harness.transport.pollResponses.push(new ExternalEngineError("network"));
  const queued = await harness.coordinator.enqueueStart(harness.request());
  await harness.coordinator.waitForIdle();
  assert.equal(harness.coordinator.get(queued.id)?.status, "failed");
  await harness.coordinator.shutdown();
  const pollsBeforeRestart = harness.transport.pollCalls.length;
  const postsBeforeRestart = harness.transport.postCalls.length;

  const restarted = harness.makeCoordinator({
    lifetime: AbortSignal.abort(),
  });
  await restarted.initialize();
  await waitWithTimeout(
    restarted.waitForIdle(),
    2_000,
    "pre-aborted coordinator waited for queued work",
  );
  assert.equal(restarted.get(queued.id)?.status, "queued");
  assert.equal(restarted.get(queued.id)?.retryAvailable, undefined);
  assert.equal(harness.transport.pollCalls.length, pollsBeforeRestart);
  assert.equal(harness.transport.postCalls.length, postsBeforeRestart);
  await assert.rejects(
    restarted.enqueueStart(harness.request()),
    /已关闭/,
  );
});

test("an unconfirmed cancel keeps ownership busy, while confirmation 200/202/204/404 releases it", async (t) => {
  const first = await createHarness(t);
  first.transport.hangPolls = true;
  first.transport.deleteStatusCodes.push(409, 200);
  const queued = await first.coordinator.enqueueStart(first.request());
  await waitWithTimeout(
    first.transport.pollEntered,
    5_000,
    "the coordinator did not enter remote polling",
  );

  const pending = await first.coordinator.cancel(queued.id);
  assert.equal(pending?.status, "training");
  assert.equal(pending?.cancelRequested, true);
  assert.equal(first.transport.deleteCalls.length, 1);
  assert.equal(first.transport.deleteCalls[0], REMOTE_PATH);
  assert.deepEqual(await first.coordinator.activity(), {
    busy: true,
    unknownSubmission: false,
  });

  const confirmed = await first.coordinator.cancel(queued.id);
  assert.equal(confirmed?.status, "cancelled");
  assert.equal(confirmed?.errorCode, "CANCELLED");
  assert.equal(first.transport.deleteCalls.length, 2);
  assert.deepEqual(await first.coordinator.activity(), {
    busy: false,
    unknownSubmission: false,
  });
  await first.coordinator.waitForIdle();

  for (const statusCode of [200, 202, 204, 404]) {
    await t.test(`HTTP ${statusCode} confirms cancellation`, async (subtest) => {
      const harness = await createHarness(subtest);
      harness.transport.hangPolls = true;
      harness.transport.deleteStatusCodes.push(statusCode);
      const job = await harness.coordinator.enqueueStart(harness.request());
      await waitWithTimeout(
        harness.transport.pollEntered,
        5_000,
        "the coordinator did not enter remote polling",
      );

      const cancelled = await harness.coordinator.cancel(job.id);
      assert.equal(cancelled?.status, "cancelled");
      assert.equal(cancelled?.errorCode, "CANCELLED");
      assert.equal(harness.transport.deleteCalls.length, 1);
      assert.equal(harness.transport.deleteCalls[0], REMOTE_PATH);
      assert.deepEqual(await harness.coordinator.activity(), {
        busy: false,
        unknownSubmission: false,
      });
      await harness.coordinator.waitForIdle();
    });
  }
});

test("external training refuses to upload samples without explicit browser confirmation", async (t) => {
  const harness = await createHarness(t);
  const request = harness.request();
  delete request.externalUploadConfirmed;

  await assert.rejects(
    harness.coordinator.enqueueStart(request),
    /明确确认/,
  );
  assert.equal(harness.coordinator.list().length, 0);
  assert.equal(harness.transport.postCalls.length, 0);
  assert.equal(harness.voices.length, 0);
});

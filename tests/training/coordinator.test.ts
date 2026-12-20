/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { assertManagedVoiceModel } from "../../src/audio/training.ts";
import type { VoiceRecord } from "../../src/core/model.ts";
import {
  TrainingCoordinator,
} from "../../src/training/coordinator.ts";
import {
  AsyncGpuMutex,
  type TrainingGpuLease,
  type TrainingGpuMutex,
} from "../../src/training/mutex.ts";
import {
  MemoryTrainingRepository,
  initialTrainingState,
} from "../../src/training/repository.ts";
import {
  createFakeRvcEnvironment,
  FakeRvcRunner,
  rvcWorkspaceNames,
} from "./fake-rvc.ts";
import type {
  TrainingCoordinatorEvent,
  TrainingJobInternal,
  TrainingStartRequest,
} from "../../src/training/types.ts";

async function createHarness(
  runner: FakeRvcRunner,
  overrides: {
    repository?: MemoryTrainingRepository;
    gpuMutex?: TrainingGpuMutex;
  } = {},
) {
  const root = await mkdtemp(join(process.cwd(), ".training-coordinator-test-"));
  const sourceDir = join(root, "source");
  const outputDir = join(root, "exports");
  await mkdir(sourceDir, { recursive: true });
  await mkdir(outputDir, { recursive: true });
  const sourcePath = join(sourceDir, "long-recording.wav");
  await writeFile(sourcePath, Buffer.from("test source placeholder"));
  const { environment, rvcRoot } = await createFakeRvcEnvironment(root);
  const repository = overrides.repository ?? new MemoryTrainingRepository();
  const voiceWrites: VoiceRecord[] = [];
  const events: TrainingCoordinatorEvent[] = [];
  const coordinator = new TrainingCoordinator({
    repository,
    environment,
    defaultOutputDirectory: outputDir,
    gpuMutex: overrides.gpuMutex ?? new AsyncGpuMutex(),
    runner,
    voiceWriter: async (voice) => {
      voiceWrites.push(structuredClone(voice));
    },
    now: () => new Date(),
  });
  coordinator.subscribe((event) => events.push(event));
  await coordinator.initialize();
  return {
    root,
    rvcRoot,
    environment,
    repository,
    sourceDir,
    sourcePath,
    outputDir,
    voiceWrites,
    events,
    coordinator,
  };
}

function request(
  sourcePath: string,
  sourceDir: string,
  outputDirectory: string,
  overrides: Partial<TrainingStartRequest> = {},
): TrainingStartRequest {
  return {
    name: "海盐",
    sources: [{ path: sourcePath, allowedRoot: sourceDir }],
    steps: 60,
    outputDirectory,
    ...overrides,
  };
}

test("TrainingCoordinator completes long-audio slicing, RVC training, managed manifest, preview, and history", async (t) => {
  const runner = new FakeRvcRunner({ sourceDurationSec: 35 });
  const harness = await createHarness(runner);
  t.after(() => rm(harness.root, { recursive: true, force: true }));

  const queued = await harness.coordinator.enqueueStart(
    request(harness.sourcePath, harness.sourceDir, harness.outputDir, {
      steps: 60,
      batchSize: 4,
      gpuDevice: "0",
    }),
  );
  assert.equal(queued.type, "training");
  assert.match(queued.voiceId, /^voice-[a-f0-9]{24}$/);
  await harness.coordinator.waitForIdle();

  const completed = harness.coordinator.get(queued.id);
  assert.ok(completed);
  assert.equal(completed.status, "completed");
  assert.equal(completed.progress, 100);
  assert.equal(completed.requestedSteps, 60);
  assert.equal(completed.totalEpochs, 60);
  assert.equal(completed.optimizerStepsEstimate, 60);
  assert.equal(completed.clipCount, 2);
  assert.equal(completed.sourceDurationSec, 35);
  assert.equal(completed.sampleHealth?.ready, true);
  assert.deepEqual(completed.sampleHealth?.unverifiedChecks, ["伴奏残留", "多人声"]);
  assert.equal(completed.error, undefined);
  assert.ok(completed.estimate && completed.estimate.expectedMs > completed.estimate.lowerMs);
  assert.ok(completed.elapsedMs >= 0);
  assert.equal(completed.remainingMs, 0);

  const finalDir = join(harness.outputDir, queued.voiceId);
  const manifestPath = join(finalDir, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, unknown>;
  assert.equal(manifest.format, "whale-song-rvc-v1");
  assert.equal(manifest.createdBy, "whale-song-training");
  assert.equal(manifest.requestedSteps, 60);
  assert.equal(manifest.totalEpochs, 60);
  assert.equal(manifest.optimizerStepsEstimate, 60);
  assert.equal(String(manifest.modelSha256).length, 64);
  assert.equal(String(manifest.indexSha256).length, 64);
  assert.doesNotThrow(() =>
    assertManagedVoiceModel(manifest, {
      voiceId: queued.voiceId,
      modelSha256: String(manifest.modelSha256),
      indexSha256: String(manifest.indexSha256),
    }),
  );
  const report = JSON.parse(
    await readFile(join(finalDir, "training-report.json"), "utf8"),
  ) as Record<string, unknown>;
  assert.match(String(report.qualityGate), /试听/);
  assert.equal(JSON.stringify(report).includes(harness.root), false);

  const model = await stat(join(finalDir, "model.pth"));
  const index = await stat(join(finalDir, "voice.index"));
  const preview = await stat(join(finalDir, "preview.wav"));
  assert.equal(model.size, 64);
  assert.equal(index.size, 48);
  assert.ok(preview.size > 1_000_000);
  const finalVoice = harness.voiceWrites.at(-1)!;
  assert.equal(finalVoice.status, "ready");
  assert.equal(finalVoice.kind, "custom-rvc");
  assert.equal(finalVoice.id, queued.voiceId);
  assert.equal(finalVoice.name, "海盐");
  assert.equal(finalVoice.clipCount, 2);
  assert.equal(finalVoice.modelPath, join(finalDir, "model.pth"));
  assert.equal(finalVoice.indexPath, join(finalDir, "voice.index"));
  assert.equal(finalVoice.previewPath, join(finalDir, "preview.wav"));

  assert.equal((await rvcWorkspaceNames(harness.rvcRoot)).length, 0);
  const trainCall = runner.calls.find((command) => command.args[0] === "train/train.py");
  assert.ok(trainCall);
  const experimentName = trainCall.args[trainCall.args.indexOf("-e") + 1]!;
  await assert.rejects(
    stat(join(harness.rvcRoot, "assets", "weights", `${experimentName}.pth`)),
  );
  const { readdir } = await import("node:fs/promises");
  assert.equal(
    (await readdir(join(harness.rvcRoot, "assets", "weights"))).some((name) =>
      name.startsWith(`${experimentName}_e`),
    ),
    false,
  );
  assert.deepEqual(await parserFiles(join(harness.outputDir)), [queued.voiceId]);
  assert.ok(harness.events.some((event) => event.type === "completed"));
  assert.ok(harness.events.some((event) => event.type === "updated" && event.job.progress > 50));
  assert.equal(harness.coordinator.benchmark.calibrationRatio === 1, false);

  assert.equal(trainCall.args[trainCall.args.indexOf("-te") + 1], "60");
  assert.equal(trainCall.args[trainCall.args.indexOf("-bs") + 1], "4");
  assert.match(runner.calls[0]!.executable, /ffprobe|ffmpeg/i);
  assert.equal(JSON.stringify(harness.coordinator.list()).includes(harness.root), false);

  const historical = await harness.repository.load();
  assert.equal(historical.jobs.length, 1);
  assert.equal(historical.jobs[0]!.status, "completed");
  assert.equal(historical.jobs[0]!.result?.voiceId, queued.voiceId);
  assert.notEqual(historical.benchmark.calibrationRatio, 1);
});

test("cancelling an active training stops the process tree and preserves only the completed queued voice", async (t) => {
  let signalSeen: AbortSignal | undefined;
  let startedResolve: (signal: AbortSignal | undefined) => void = () => undefined;
  const started = new Promise<AbortSignal | undefined>((resolve) => {
    startedResolve = resolve;
  });
  const runner = new FakeRvcRunner({
    sourceDurationSec: 35,
    blockTraining: true,
    onTrainingStarted: (signal) => {
      signalSeen = signal;
      startedResolve(signal);
    },
  });
  let acquisitions = 0;
  let releases = 0;
  const inner = new AsyncGpuMutex();
  const trackingMutex: TrainingGpuMutex = {
    async acquire(signal?: AbortSignal): Promise<TrainingGpuLease> {
      acquisitions += 1;
      const lease = await inner.acquire(signal);
      return {
        async release() {
          releases += 1;
          await lease.release();
        },
      };
    },
  };
  const harness = await createHarness(runner, { gpuMutex: trackingMutex });
  t.after(() => rm(harness.root, { recursive: true, force: true }));

  const first = await harness.coordinator.enqueueStart(
    request(harness.sourcePath, harness.sourceDir, harness.outputDir, { name: "第一声线" }),
  );
  const second = await harness.coordinator.enqueueStart(
    request(harness.sourcePath, harness.sourceDir, harness.outputDir, { name: "第二声线" }),
  );
  await waitWithTimeout(started, 5_000, "training did not start");
  assert.ok(signalSeen);
  await harness.coordinator.cancel(first.id);
  await harness.coordinator.waitForIdle();

  const cancelled = harness.coordinator.get(first.id);
  const completed = harness.coordinator.get(second.id);
  assert.equal(cancelled?.status, "cancelled");
  assert.equal(cancelled?.cancelRequested, true);
  assert.equal(cancelled?.stageCode, "cancelled");
  assert.equal(completed?.status, "completed");
  assert.equal(acquisitions, 2);
  assert.equal(releases, 2);
  assert.deepEqual(await parserFiles(harness.outputDir), [second.voiceId]);
  await assert.rejects(stat(join(harness.outputDir, first.voiceId)));
  assert.equal((await rvcWorkspaceNames(harness.rvcRoot)).length, 0);
  const failedVoice = harness.voiceWrites.find(
    (voice) => voice.id === first.voiceId && voice.status === "failed",
  );
  assert.ok(failedVoice);
  assert.match(failedVoice.error ?? "", /取消/);
});

test("silent or too-short audio fails before RVC and removes all partial output", async (t) => {
  const runner = new FakeRvcRunner({ sourceDurationSec: 5 });
  const harness = await createHarness(runner);
  t.after(() => rm(harness.root, { recursive: true, force: true }));

  const queued = await harness.coordinator.enqueueStart(
    request(harness.sourcePath, harness.sourceDir, harness.outputDir),
  );
  await harness.coordinator.waitForIdle();
  const failed = harness.coordinator.get(queued.id);
  assert.equal(failed?.status, "failed");
  assert.equal(failed?.errorCode, "INSUFFICIENT_SAMPLES");
  assert.match(failed?.error ?? "", /10–20 秒/);
  assert.equal(failed?.retryable, true);
  assert.equal(runner.calls.some((call) => call.args[0]?.endsWith(".py")), false);
  assert.deepEqual(await parserFiles(harness.outputDir), []);
  assert.equal((await rvcWorkspaceNames(harness.rvcRoot)).length, 0);
  const failedVoice = harness.voiceWrites.at(-1)!;
  assert.equal(failedVoice.status, "failed");
  assert.match(failedVoice.error ?? "", /10–20 秒/);
});

test("a tool failure records the true stage, sanitizes host paths, and rejects overwriting the failed voice id", async (t) => {
  const runner = new FakeRvcRunner({
    sourceDurationSec: 35,
    failStage: "train",
  });
  const harness = await createHarness(runner);
  t.after(() => rm(harness.root, { recursive: true, force: true }));

  const queued = await harness.coordinator.enqueueStart(
    request(harness.sourcePath, harness.sourceDir, harness.outputDir, {
      voiceId: "voice-12345678",
    }),
  );
  await harness.coordinator.waitForIdle();
  const failed = harness.coordinator.get(queued.id);
  assert.equal(failed?.status, "failed");
  assert.equal(failed?.errorCode, "TOOL_FAILED");
  assert.equal(failed?.stageCode, "train");
  assert.match(failed?.error ?? "", /训练专属音色模型失败/);
  assert.equal((failed?.error ?? "").includes(harness.root), false);
  assert.deepEqual(await parserFiles(harness.outputDir), []);
  await assert.rejects(
    harness.coordinator.enqueueStart(
      request(harness.sourcePath, harness.sourceDir, harness.outputDir, {
        voiceId: "voice-12345678",
      }),
    ),
    /已存在训练记录/,
  );
});

test("restart recovery marks in-flight work interrupted and never reruns it", async (t) => {
  const root = await mkdtemp(join(process.cwd(), ".training-recovery-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { environment, rvcRoot } = await createFakeRvcEnvironment(root);
  const state = initialTrainingState();
  const interrupted: TrainingJobInternal = {
    version: 1,
    id: "tr_abcdef123456789012",
    voiceId: "voice-12345678",
    voiceName: "中断测试",
    sources: [],
    steps: 100,
    outputDirectory: join(root, "exports"),
    batchSize: 4,
    sampleRate: "40k",
    modelVersion: "v2",
    gpuDevice: "0",
    maxClipCount: 512,
    maxSourceDurationSec: 7200,
    maxSourceFiles: 500,
    silenceNoiseDb: -40,
    silenceMinDurationSec: 0.35,
    stageTimeoutsMs: {},
    status: "training",
    progress: 55,
    stageCode: "train",
    message: "训练专属音色模型",
    requestedSteps: 100,
    totalEpochs: 100,
    optimizerStepsEstimate: 100,
    clipCount: 20,
    sourceDurationSec: 600,
    excludedSourceCount: 0,
    sampleHealth: null,
    estimate: null,
    elapsedMs: 10_000,
    remainingMs: 60_000,
    cancelRequested: false,
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:10.000Z",
    startedAt: "2026-12-18T00:00:00.000Z",
    finishedAt: null,
  };
  state.jobs.push(interrupted);
  const repository = new MemoryTrainingRepository(state);
  const runner = new FakeRvcRunner();
  const voices: VoiceRecord[] = [];
  const coordinator = new TrainingCoordinator({
    repository,
    environment,
    runner,
    voiceWriter: async (voice) => {
      voices.push(voice);
    },
  });
  await coordinator.initialize();
  await coordinator.waitForIdle();
  const recovered = coordinator.get(interrupted.id);
  assert.equal(recovered?.status, "failed");
  assert.equal(recovered?.errorCode, "TRAINING_INTERRUPTED");
  assert.equal(recovered?.progress, 100);
  assert.match(recovered?.error ?? "", /不会自动重启/);
  assert.equal(runner.calls.length, 0);
  assert.equal(voices.at(-1)?.status, "failed");
  assert.equal((await rvcWorkspaceNames(rvcRoot)).length, 0);
  assert.equal((await repository.load()).jobs[0]!.status, "failed");
});

test("trainer summary estimation exposes calibrated range and validates step bounds", async (t) => {
  const runner = new FakeRvcRunner();
  const harness = await createHarness(runner);
  t.after(() => rm(harness.root, { recursive: true, force: true }));
  const estimate = harness.coordinator.estimateTraining(200, 20);
  assert.equal(estimate.expectedMinutes >= estimate.lowerMinutes, true);
  assert.equal(estimate.expectedMinutes <= estimate.upperMinutes, true);
  assert.throws(() => harness.coordinator.estimateTraining(5, 1), /训练步数/);
  assert.throws(() => harness.coordinator.estimateTraining(100, 0), /片段数量/);
});

async function parserFiles(directory: string): Promise<string[]> {
  const { readdir } = await import("node:fs/promises");
  return (await readdir(directory)).sort();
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

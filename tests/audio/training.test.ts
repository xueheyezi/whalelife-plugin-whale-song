/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  assertManagedVoiceModel,
  calibrateTrainingBenchmark,
  estimateTrainingDuration,
  interpolateArgTemplate,
  planTrainingClipExtraction,
  planRvcTraining,
  TrainingExecutionError,
  TrainingExecutor,
  type DurationBenchmark,
  type RvcTrainingProfile,
} from "../../src/audio/training.ts";
import type { ProcessRunRequest } from "../../src/audio/runner.ts";
import { planTrainingSlices } from "../../src/audio/slice.ts";
import type { RuntimeToolchain } from "../../src/audio/types.ts";

const template = (name: string) => ({
  argsTemplate: [name, "--data", "{{datasetDir}}", "--steps", "{{steps}}", "--batch", "{{batchSize}}"],
});

const profile: RvcTrainingProfile = {
  executable: "python",
  root: "rvc",
  stages: {
    preprocess: template("preprocess.py"),
    extractFeatures: template("extract.py"),
    train: template("train.py"),
    buildIndex: template("index.py"),
    preview: template("preview.py"),
  },
};

const workspace = {
  voiceId: "voice_12345678",
  datasetDir: "data/dataset",
  experimentDir: "data/experiment",
  assetsDir: "data/assets",
  indexDir: "data/index",
  previewDir: "data/preview",
  sampleManifest: "data/samples.json",
  referenceClip: "data/reference.wav",
  experimentName: "voice_12345678",
  pretrainedModelPath: "rvc/pretrained/base.pt",
};

test("training plan produces argv arrays and never interpolates unknown values", () => {
  const plan = planRvcTraining(profile, workspace, { steps: 120, clipCount: 18, batchSize: 8 });
  assert.equal(plan.stages.length, 5);
  assert.equal(plan.steps, 120);
  assert.deepEqual(plan.stages[0]!.command.args, [
    "preprocess.py",
    "--data",
    "data/dataset",
    "--steps",
    "120",
    "--batch",
    "8",
  ]);
  assert.equal(plan.stages[0]!.execution, "planned");
  const highest = planRvcTraining(profile, workspace, {
    steps: 5000,
    clipCount: 18,
    batchSize: 8,
  });
  assert.equal(highest.steps, 5000);
  assert.throws(
    () => planRvcTraining(profile, workspace, {
      steps: 5001,
      clipCount: 18,
      batchSize: 8,
    }),
    /between 20 and 5000/,
  );
  assert.throws(() => interpolateArgTemplate(["{{missing}}"], {}), /unknown placeholder/);
  assert.throws(() => planRvcTraining(profile, { ...workspace, voiceId: "../name" }, {
    steps: 120,
    clipCount: 18,
    batchSize: 8,
  }), /generated opaque ID/);
});

test("training estimates carry uncertainty and calibrate from real completed duration", () => {
  const benchmark: DurationBenchmark = {
    msPerStep: 500,
    msPerClip: 1_000,
    fixedOverheadMs: 60_000,
    calibrationRatio: 1,
  };
  const expected = estimateTrainingDuration(benchmark, { steps: 100, clipCount: 20 });
  assert.ok(expected.lowerMs < expected.expectedMs && expected.expectedMs < expected.upperMs);
  const calibrated = calibrateTrainingBenchmark(
    benchmark,
    expected.expectedMs * 1.2,
    { steps: 100, clipCount: 20 },
    0.5,
  );
  assert.ok(calibrated.calibrationRatio > 1 && calibrated.calibrationRatio < 1.2);
});

test("model import accepts only plugin-managed manifests with matching hashes", () => {
  const hash = "b".repeat(64);
  const manifest = {
    format: "whale-song-rvc-v1",
    voiceId: "voice_12345678",
    createdBy: "whale-song-training",
    modelSha256: hash,
    steps: 100,
    clipCount: 20,
    createdAt: "2026-12-18T00:00:00.000Z",
  };
  assert.doesNotThrow(() => assertManagedVoiceModel(manifest, {
    voiceId: "voice_12345678",
    modelSha256: hash,
  }));
  assert.throws(() => assertManagedVoiceModel({ ...manifest, createdBy: "third-party" }, {
    voiceId: "voice_12345678",
    modelSha256: hash,
  }), /第三方模型/);
  assert.throws(() => assertManagedVoiceModel(manifest, {
    voiceId: "voice_12345678",
    modelSha256: "c".repeat(64),
  }), /哈希/);
});

test("training clip extraction keeps safe IDs and creates one argv command per slice", () => {
  const toolchain: RuntimeToolchain = {
    ffmpeg: "ffmpeg-restricted",
    ffprobe: "ffprobe-restricted",
    msst: {
      executable: "python",
      root: "msst",
      script: "inference.py",
      modelType: "mel_band_roformer",
      configPath: "configs/vocals.yaml",
      checkpointPath: "pretrain/vocals.ckpt",
    },
  };
  const slices = planTrainingSlices({
    durationSec: 32,
    silences: [],
  });
  const extraction = planTrainingClipExtraction(toolchain, "long-recording.wav", slices, "dataset");
  assert.equal(extraction.commands.length, 2);
  assert.deepEqual(extraction.commands.map((item) => item.outputPath), [
    join("dataset", "clip-001.wav"),
    join("dataset", "clip-002.wav"),
  ]);
  assert.ok(extraction.commands.every((item) => item.command.executable === "ffmpeg-restricted"));
  assert.equal(extraction.manifest.clips.length, 2);
  assert.equal(extraction.manifest.format, "whale-song-training-clips-v1");
});

test("TrainingExecutor runs all planned stages and only reports outputs newly created by this run", async (t) => {
  const root = await mkdtemp(join(process.cwd(), ".audio-training-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "out"), { recursive: true });
  const outputs = {
    modelPath: join(root, "out", "model.pth"),
    indexPath: join(root, "out", "voice.faiss"),
    previewPath: join(root, "out", "preview.wav"),
  };
  const calls: string[] = [];
  const runner = {
    async run(request: ProcessRunRequest) {
      const stage = request.args?.[0] ?? "";
      calls.push(stage);
      if (stage === "train.py") await writeFile(outputs.modelPath, "model-bytes");
      if (stage === "index.py") await writeFile(outputs.indexPath, "index-bytes");
      if (stage === "preview.py") await writeFile(outputs.previewPath, "preview-bytes");
      return {
        exitCode: 0,
        terminatingSignal: null,
        stdout: "",
        stderr: "",
        durationMs: 1,
        timedOut: false,
        cancelled: false,
        outputTruncated: false,
        spawnError: null,
      };
    },
  };
  const plan = planRvcTraining(profile, workspace, { steps: 100, clipCount: 18, batchSize: 8 });
  const result = await new TrainingExecutor({ runner: runner as never }).run(plan, {
    signal: new AbortController().signal,
    outputs,
    now: () => new Date("2026-12-18T01:02:03.000Z"),
  });
  assert.deepEqual(calls, [
    "preprocess.py",
    "extract.py",
    "train.py",
    "index.py",
    "preview.py",
  ]);
  assert.equal(result.manifest.format, "whale-song-rvc-v1");
  assert.equal(result.manifest.createdBy, "whale-song-training");
  assert.equal(result.manifest.modelSha256.length, 64);
  assert.equal(result.manifest.indexSha256?.length, 64);
  assert.equal(result.manifest.createdAt, "2026-12-18T01:02:03.000Z");
  assert.equal(result.previewPath, outputs.previewPath);
});

test("TrainingExecutor refuses an old checkpoint before launching any training command", async (t) => {
  const root = await mkdtemp(join(process.cwd(), ".audio-training-old-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const outputs = {
    modelPath: join(root, "old.pth"),
    indexPath: join(root, "old.index"),
    previewPath: join(root, "preview.wav"),
  };
  await writeFile(outputs.modelPath, "third-party checkpoint");
  let calls = 0;
  const plan = planRvcTraining(profile, workspace, { steps: 100, clipCount: 18, batchSize: 8 });
  await assert.rejects(
    new TrainingExecutor({
      runner: {
        async run() {
          calls += 1;
          throw new Error("must not run");
        },
      } as never,
    }).run(plan, { signal: new AbortController().signal, outputs }),
    (error: unknown) => error instanceof TrainingExecutionError && error.code === "INVALID_PLAN",
  );
  assert.equal(calls, 0);
});

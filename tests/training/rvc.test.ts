/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  buildRvcCommandSet,
  createRvcWorkspacePaths,
  stageProgressFromLine,
  stepsToWholeEpochs,
  trainingStepFromLine,
} from "../../src/training/rvc.ts";
import {
  createFakeRvcEnvironment,
} from "./fake-rvc.ts";

test("RVC commands match the documented local script argv contracts", async (t) => {
  const root = await mkdtemp(join(process.cwd(), ".training-rvc-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { environment, rvcRoot } = await createFakeRvcEnvironment(root);
  const workspace = createRvcWorkspacePaths(
    environment,
    "voice-12345678",
    "1234567890abcdef12345678",
    join(root, ".staging"),
  );
  const commands = buildRvcCommandSet(environment, workspace, {
    batchSize: 4,
    totalEpochs: 25,
    saveEveryEpochs: 6,
    stageTimeoutsMs: {},
    gpuDevice: "1",
    modelVersion: "v2",
    indexCpuThreads: 2,
  });

  assert.equal(commands.preprocess.executable, environment.rvcPython);
  assert.equal(commands.preprocess.cwd, rvcRoot);
  assert.deepEqual(commands.preprocess.args, [
    "train/preprocess.py",
    workspace.datasetDir,
    "40000",
    "1",
    workspace.experimentDir,
    "True",
    "3.7",
  ]);
  assert.deepEqual(commands.extractF0.args, [
    "train/dataset/extract_f0.py",
    "cuda",
    "1",
    "0",
    "1",
    workspace.experimentDir,
    "true",
  ]);
  assert.deepEqual(commands.extractHubert.args, [
    "train/dataset/extract_hubert_feature.py",
    "cuda:1",
    "1",
    "0",
    "1",
    workspace.experimentDir,
    "v2",
    "true",
  ]);
  assert.deepEqual(commands.train.args, [
    "train/train.py",
    "-e",
    workspace.experimentName,
    "-sr",
    "40k",
    "-f0",
    "1",
    "-bs",
    "4",
    "-g",
    "1",
    "-te",
    "25",
    "-se",
    "6",
    "-pg",
    "assets/pretrained_v2/f0G40k.pth",
    "-pd",
    "assets/pretrained_v2/f0D40k.pth",
    "-l",
    "0",
    "-c",
    "0",
    "-sw",
    "1",
    "-v",
    "v2",
  ]);
  assert.deepEqual(commands.buildIndex.args, [
    "train/train_index.py",
    workspace.experimentName,
    "v2",
    workspace.outsideIndexRoot,
    "2",
    "single",
  ]);
  assert.ok(commands.preview.args.includes("--overwrite"));
  assert.equal(commands.preview.args[commands.preview.args.indexOf("--model") + 1], workspace.modelWeightPath);
  assert.equal(commands.preview.env?.CUDA_VISIBLE_DEVICES, "1");
  assert.equal(commands.preview.env?.RVC_OFFLINE_CUDA_GRAPH, "0");
});

test("requested optimizer steps convert to complete RVC epochs and estimate actual steps", () => {
  assert.deepEqual(stepsToWholeEpochs(100, 3), {
    totalEpochs: 34,
    optimizerStepsEstimate: 102,
    saveEveryEpochs: 8,
  });
  assert.deepEqual(stepsToWholeEpochs(20, 100), {
    totalEpochs: 1,
    optimizerStepsEstimate: 100,
    saveEveryEpochs: 1,
  });
  assert.deepEqual(stepsToWholeEpochs(5000, 10), {
    totalEpochs: 500,
    optimizerStepsEstimate: 5000,
    saveEveryEpochs: 125,
  });
  assert.throws(() => stepsToWholeEpochs(19, 1), /训练步数/);
  assert.throws(() => stepsToWholeEpochs(5001, 1), /训练步数/);
});

test("RVC progress parsers accept local Chinese logs and ignore unrelated output", () => {
  assert.deepEqual(
    stageProgressFromLine("[数据切分] 进度：4/12 | 0_0.wav"),
    { completed: 4, total: 12 },
  );
  assert.deepEqual(
    stageProgressFromLine("[HuBERT特征] 进度：2/5 | 成功：2 | 失败：0 | 0_2.wav"),
    { completed: 2, total: 5 },
  );
  assert.deepEqual(trainingStepFromLine("训练轮次：7 [25%]"), {
    epoch: 7,
    epochPercent: 25,
  });
  assert.equal(stageProgressFromLine("unrelated diagnostic"), null);
  assert.equal(trainingStepFromLine("[10, 0.0001]"), null);
});

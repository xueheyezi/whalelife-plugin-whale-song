/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  ConfigTrainingRepository,
  FileTrainingRepository,
  initialTrainingState,
  TrainingStateFormatError,
} from "../../src/training/repository.ts";

class MemoryConfig {
  readonly values = new Map<string, unknown>();
  async read<T>(file: string): Promise<T> {
    return (structuredClone(this.values.get(file) ?? {}) as T);
  }
  async save<T>(file: string, value: T): Promise<void> {
    this.values.set(file, structuredClone(value));
  }
}

test("FileTrainingRepository atomically persists and reloads validated benchmark state", async (t) => {
  const root = await mkdtemp(join(process.cwd(), ".training-repository-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "state", "training.json");
  const repository = new FileTrainingRepository(path);
  const empty = await repository.load();
  assert.deepEqual(empty, initialTrainingState());
  const next = initialTrainingState();
  next.benchmark.calibrationRatio = 1.25;
  await repository.save(next);
  const loaded = await new FileTrainingRepository(path).load();
  assert.equal(loaded.benchmark.calibrationRatio, 1.25);
  assert.equal((await readFile(path, "utf8")).endsWith("\n"), true);
});

test("FileTrainingRepository refuses corrupt or unsupported files without overwriting them", async (t) => {
  const root = await mkdtemp(join(process.cwd(), ".training-repository-corrupt-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "training.json");
  await writeFile(path, "{not-json", "utf8");
  const repository = new FileTrainingRepository(path);
  await assert.rejects(repository.load(), TrainingStateFormatError);
  assert.equal(await readFile(path, "utf8"), "{not-json");

  await writeFile(path, JSON.stringify({ version: 99, benchmark: {}, jobs: [] }), "utf8");
  await assert.rejects(repository.load(), TrainingStateFormatError);
  const preserved = JSON.parse(await readFile(path, "utf8")) as { version: number };
  assert.equal(preserved.version, 99);
});

test("ConfigTrainingRepository adapts the WhaleLife ctx.config reader/saver contract", async () => {
  const config = new MemoryConfig();
  const repository = new ConfigTrainingRepository(config, "training-state.json");
  const empty = await repository.load();
  assert.equal(empty.version, 1);
  const state = initialTrainingState();
  state.benchmark.msPerStep = 900;
  await repository.save(state);
  assert.equal(config.values.has("training-state.json"), true);
  const loaded = await repository.load();
  assert.equal(loaded.benchmark.msPerStep, 900);
  await config.save("training-state.json", { version: 2 });
  await assert.rejects(repository.load(), TrainingStateFormatError);
});

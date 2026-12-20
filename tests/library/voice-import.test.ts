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
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import test from "node:test";
import { MemoryConfigAccess, StateRepository } from "../../src/core/store.ts";
import { VoiceService } from "../../src/library/voices.ts";
import {
  PythonRvcImportValidator,
  RvcImportValidationError,
  VoiceImportService,
  type RvcImportValidation,
  type RvcImportValidator,
} from "../../src/library/voice-import.ts";
import { UploadStore } from "../../src/web/uploads.ts";
import type { ProcessRunResult } from "../../src/audio/runner.ts";

const SHA256 = /^[a-f0-9]{64}$/;

function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function validation(hasIndex: boolean): RvcImportValidation {
  return {
    format: "whale-song-rvc-import-validation-v1",
    version: "v2",
    sampleRateHz: 40000,
    hasPitch: true,
    expectedIndexDimension: 768,
    speakerCount: 1,
    tensorCount: 457,
    ...(hasIndex ? { indexDimension: 768, indexVectors: 2048 } : {}),
  };
}

async function harness(
  t: { after(fn: () => unknown): void },
  validatorFactory?: (paths: string[]) => RvcImportValidator,
  access: MemoryConfigAccess = new MemoryConfigAccess(),
) {
  const root = await mkdtemp(join(process.cwd(), ".voice-import-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const uploadsRoot = join(root, "uploads");
  const voicesRoot = join(root, "voices");
  await Promise.all([
    mkdir(uploadsRoot, { recursive: true }),
    mkdir(voicesRoot, { recursive: true }),
  ]);
  const repo = new StateRepository(access);
  await repo.update((state) => {
    state.settings.directories.voices = voicesRoot;
  });
  const uploads = new UploadStore({
    root: uploadsRoot,
    repo,
    maxUploadBytes: () => 8 * 1024 * 1024,
    maxCollectionBytes: () => 16 * 1024 * 1024,
  });
  await uploads.init();
  const observed: string[] = [];
  const validator =
    validatorFactory?.(observed) ??
    ({
      async validate(input) {
        observed.push(input.modelPath);
        assert.equal(isAbsolute(input.modelPath), true);
        assert.ok(input.modelPath.includes("voices"));
        assert.ok(input.modelPath.startsWith(join(voicesRoot, ".voice-import-")));
        if (input.indexPath) {
          observed.push(input.indexPath);
          assert.ok(input.indexPath.endsWith("voice.index"));
        }
        return validation(Boolean(input.indexPath));
      },
    } satisfies RvcImportValidator);
  const service = new VoiceImportService({
    repo,
    uploads,
    uploadsRoot,
    voicesRoot: () => voicesRoot,
    validator,
  });
  return { root, uploadsRoot, voicesRoot, repo, access, uploads, service, observed };
}

class FailingAccess extends MemoryConfigAccess {
  failSaves = false;

  override async save<T>(file: string, value: T): Promise<void> {
    if (this.failSaves) throw new Error("simulated save failure");
    await super.save(file, value);
  }
}

async function upload(
  uploads: UploadStore,
  bytes: Buffer,
  name: string,
  purpose: "voice-model" | "voice-index",
  batchId = `batch-${purpose.replace("-", "")}`,
) {
  return uploads.acceptBuffer(bytes, {
    purpose,
    batchId,
    name,
  });
}

test("imports a managed RVC model and optional index atomically", async (t) => {
  const h = await harness(t);
  const modelBytes = Buffer.from("verified-model");
  const indexBytes = Buffer.from("verified-index");
  const model = await upload(h.uploads, modelBytes, "my-voice.pth", "voice-model");
  const index = await upload(h.uploads, indexBytes, "my-voice.index", "voice-index");

  // Upload timestamps use the real wall clock; keep the service clock neutral.
  const service = new VoiceImportService({
    repo: h.repo,
    uploads: h.uploads,
    uploadsRoot: h.uploadsRoot,
    voicesRoot: () => h.voicesRoot,
    validator: {
      async validate(input) {
        h.observed.push(input.modelPath);
        return validation(Boolean(input.indexPath));
      },
    },
  });
  const voice = await service.importVoice({
    name: "本机已有音色",
    modelUploadId: model.id,
    indexUploadId: index.id,
  });

  assert.equal(voice.kind, "custom-rvc");
  assert.equal(voice.origin, "imported");
  assert.equal(voice.status, "ready");
  assert.equal(voice.name, "本机已有音色");
  assert.match(voice.modelSha256 ?? "", SHA256);
  assert.equal(voice.modelSha256, digest(modelBytes));
  assert.equal(voice.indexSha256, digest(indexBytes));
  assert.equal(voice.sizeBytes, modelBytes.length + indexBytes.length);
  assert.equal(voice.storageRoot, resolve(h.voicesRoot));
  assert.equal(voice.modelPath, join(resolve(h.voicesRoot), voice.id, "model.pth"));
  assert.equal(voice.indexPath, join(resolve(h.voicesRoot), voice.id, "voice.index"));
  assert.deepEqual(await readFile(voice.modelPath!), modelBytes);
  assert.deepEqual(await readFile(voice.indexPath!), indexBytes);

  const manifest = JSON.parse(
    await readFile(join(dirname(voice.modelPath!), "manifest.json"), "utf8"),
  ) as Record<string, unknown>;
  assert.equal(manifest.format, "whale-song-rvc-import-v1");
  assert.equal(manifest.origin, "imported");
  assert.equal(manifest.modelSha256, digest(modelBytes));
  assert.equal(manifest.indexSha256, digest(indexBytes));
  assert.equal(JSON.stringify(manifest).includes(h.uploadsRoot), false);

  const state = await h.repo.read();
  assert.equal(state.voices.some((entry) => entry.id === voice.id), true);
  assert.equal(state.uploads.length, 0);
  assert.deepEqual(await readdir(resolve(h.voicesRoot)), [voice.id]);
});

test("voice asset uploads require their specific extensions", async (t) => {
  const h = await harness(t);
  await assert.rejects(
    upload(h.uploads, Buffer.from("wrong"), "voice.pth", "voice-index"),
    /必须.*index/,
  );
  await assert.rejects(
    upload(h.uploads, Buffer.from("wrong"), "voice.index", "voice-model"),
    /必须.*pth/,
  );
  assert.equal((await h.repo.read()).uploads.length, 0);
  assert.deepEqual(await readdir(resolve(h.uploadsRoot)), []);
});

test("imports a model without an index and leaves no staging directory", async (t) => {
  const h = await harness(t);
  const modelBytes = Buffer.from("model-only");
  const model = await upload(h.uploads, modelBytes, "model-only.pth", "voice-model");
  const service = new VoiceImportService({
    repo: h.repo,
    uploads: h.uploads,
    uploadsRoot: h.uploadsRoot,
    voicesRoot: () => h.voicesRoot,
    validator: {
      async validate(input) {
        assert.equal(input.indexPath, undefined);
        return validation(false);
      },
    },
  });
  const voice = await service.importVoice({
    name: "无索引音色",
    modelUploadId: model.id,
  });
  assert.equal(voice.indexPath, undefined);
  assert.equal(voice.indexSha256, undefined);
  assert.equal(voice.sizeBytes, modelBytes.length);
  assert.equal((await h.repo.read()).uploads.length, 0);
  assert.deepEqual(await readdir(resolve(h.voicesRoot)), [voice.id]);
});

test("imported voices can be renamed or removed while the built-in DFY voice stays protected", async (t) => {
  const h = await harness(t);
  const model = await upload(
    h.uploads,
    Buffer.from("removable-model"),
    "removable.pth",
    "voice-model",
  );
  const voice = await h.service.importVoice({
    name: "可管理音色",
    modelUploadId: model.id,
  });
  const voices = new VoiceService(h.repo);
  const renamed = await voices.rename({
    voiceId: voice.id,
    name: "重命名后的音色",
  });
  assert.equal(renamed.name, "重命名后的音色");
  await assert.rejects(
    voices.rename({
      voiceId: "builtin-dfy-yu01",
      name: "不能改名",
    }),
    /内置公共音色不能重命名/,
  );
  await assert.rejects(
    voices.remove({ voiceId: "builtin-dfy-yu01" }),
    /默认公共音色不能删除/,
  );
  const removed = await voices.remove({ voiceId: voice.id });
  assert.equal(removed.filesRemoved, true);
  assert.equal(
    (await h.repo.read()).voices.some((entry) => entry.id === voice.id),
    false,
  );
  await assert.rejects(readFile(voice.modelPath!), /ENOENT/);
});

test("voice removal restores its managed directory when saving state fails", async (t) => {
  const access = new FailingAccess();
  const h = await harness(t, undefined, access);
  const model = await upload(
    h.uploads,
    Buffer.from("rollback-model"),
    "rollback.pth",
    "voice-model",
  );
  const voice = await h.service.importVoice({
    name: "回滚测试音色",
    modelUploadId: model.id,
  });
  const voices = new VoiceService(h.repo);
  access.failSaves = true;
  await assert.rejects(
    voices.remove({ voiceId: voice.id }),
    /删除音色失败：simulated save failure/,
  );
  assert.equal(
    (await h.repo.read()).voices.some((entry) => entry.id === voice.id),
    true,
  );
  assert.deepEqual(await readdir(resolve(h.voicesRoot)), [voice.id]);
  assert.equal((await stat(voice.modelPath!)).isFile(), true);
});

test("voice removal reports leftover files without reviving the deleted record", async (t) => {
  const h = await harness(t);
  const model = await upload(
    h.uploads,
    Buffer.from("cleanup-failure-model"),
    "cleanup-failure.pth",
    "voice-model",
  );
  const voice = await h.service.importVoice({
    name: "清理失败音色",
    modelUploadId: model.id,
  });
  const voices = new VoiceService(h.repo, {
    async removeDirectory() {
      throw new Error("simulated cleanup failure");
    },
  });
  const removed = await voices.remove({ voiceId: voice.id });
  assert.equal(removed.filesRemoved, false);
  assert.equal(
    (await h.repo.read()).voices.some((entry) => entry.id === voice.id),
    false,
  );
  const entries = await readdir(resolve(h.voicesRoot));
  assert.equal(entries.length, 1);
  assert.match(entries[0]!, /^\.delete-/);
});

test("failed validation keeps uploads and leaves no partial voice", async (t) => {
  const h = await harness(t, () => ({
    async validate() {
      throw new RvcImportValidationError("模型结构无效。");
    },
  }));
  const model = await upload(
    h.uploads,
    Buffer.from("not-rvc"),
    "broken.pth",
    "voice-model",
  );
  await assert.rejects(
    h.service.importVoice({ name: "坏模型", modelUploadId: model.id }),
    /模型结构无效/,
  );
  const state = await h.repo.read();
  assert.equal(state.uploads.length, 1);
  assert.equal(state.uploads[0]?.id, model.id);
  assert.equal(state.voices.some((voice) => voice.origin === "imported"), false);
  assert.deepEqual(await readdir(resolve(h.voicesRoot)), []);
});

test("changed, escaped, wrong-purpose and mismatched-index uploads are rejected", async (t) => {
  const h = await harness(t);
  const modelBytes = Buffer.from("original-model");
  const model = await upload(h.uploads, modelBytes, "voice.pth", "voice-model");
  await writeFile(model.tempPath, Buffer.from("changed-model"));
  await assert.rejects(
    h.service.importVoice({ name: "被修改", modelUploadId: model.id }),
    /不一致|变化/,
  );

  const index = await upload(
    h.uploads,
    Buffer.from("index"),
    "voice.index",
    "voice-index",
  );
  await assert.rejects(
    h.service.importVoice({ name: "用途错误", modelUploadId: index.id }),
    /用途|无效|模型/,
  );

  const good = await upload(
    h.uploads,
    Buffer.from("good-model"),
    "good.pth",
    "voice-model",
  );
  await h.repo.update((state) => {
    state.uploads.find((entry) => entry.id === good.id)!.tempPath = join(
      h.root,
      "outside.pth",
    );
  });
  await writeFile(join(h.root, "outside.pth"), Buffer.from("good-model"));
  await assert.rejects(
    h.service.importVoice({ name: "越界", modelUploadId: good.id }),
    /越出|上传目录/,
  );
  assert.equal((await h.repo.read()).voices.some((voice) => voice.origin === "imported"), false);
});

test("duplicate names and inconsistent validator index metadata fail before publication", async (t) => {
  const h = await harness(t, () => ({
    async validate() {
      return validation(false);
    },
  }));
  const duplicate = await upload(
    h.uploads,
    Buffer.from("duplicate"),
    "duplicate.pth",
    "voice-model",
  );
  await assert.rejects(
    h.service.importVoice({ name: "大肥鱼", modelUploadId: duplicate.id }),
    /已经有名为/,
  );

  const model = await upload(h.uploads, Buffer.from("model"), "m.pth", "voice-model");
  const index = await upload(h.uploads, Buffer.from("index"), "m.index", "voice-index");
  await assert.rejects(
    h.service.importVoice({
      name: "可疑索引",
      modelUploadId: model.id,
      indexUploadId: index.id,
    }),
    /维度|索引/,
  );
  const state = await h.repo.read();
  assert.equal(state.voices.some((voice) => voice.origin === "imported"), false);
  assert.equal(state.uploads.length, 3);
  assert.deepEqual(await readdir(resolve(h.voicesRoot)), []);
});

test("concurrent imports are serialized so two uploads cannot claim the same name", async (t) => {
  const h = await harness(t);
  const first = await upload(
    h.uploads,
    Buffer.from("first-model"),
    "first.pth",
    "voice-model",
  );
  const second = await upload(
    h.uploads,
    Buffer.from("second-model"),
    "second.pth",
    "voice-model",
  );
  let release!: () => void;
  const gate = new Promise<void>((resolveGate) => {
    release = resolveGate;
  });
  let entered!: () => void;
  const waiting = new Promise<void>((resolveEntered) => {
    entered = resolveEntered;
  });
  let active = 0;
  let maximumActive = 0;
  const service = new VoiceImportService({
    repo: h.repo,
    uploads: h.uploads,
    uploadsRoot: h.uploadsRoot,
    voicesRoot: () => h.voicesRoot,
    validator: {
      async validate() {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        entered();
        await gate;
        active -= 1;
        return validation(false);
      },
    },
  });
  const firstRun = service.importVoice({
    name: "同名并发音色",
    modelUploadId: first.id,
  });
  await waiting;
  const secondRun = service.importVoice({
    name: "同名并发音色",
    modelUploadId: second.id,
  });
  await new Promise<void>((resolveTick) => setImmediate(resolveTick));
  assert.equal(maximumActive, 1);
  release();
  const imported = await firstRun;
  await assert.rejects(secondRun, /已经有名为/);
  assert.equal(maximumActive, 1);
  const state = await h.repo.read();
  assert.equal(
    state.voices.filter((voice) => voice.origin === "imported").length,
    1,
  );
  assert.deepEqual(await readdir(resolve(h.voicesRoot)), [imported.id]);
});

test("Python validator uses the documented CLI, safe environment and bounded result", async () => {
  const root = await mkdtemp(join(tmpdir(), "whale-song-validator-"));
  try {
    const python = join(root, "python.exe");
    const model = join(root, "模型 文件.pth");
    const index = join(root, "索引 文件.index");
    const request = { modelPath: model, indexPath: index };
    const calls: Array<Record<string, unknown>> = [];
    const result: ProcessRunResult = {
      exitCode: 0,
      terminatingSignal: null,
      stdout:
        'WHALE_SONG_RVC_VALIDATION:{"format":"whale-song-rvc-import-validation-v1","version":"v2","sampleRateHz":40000,"hasPitch":true,"expectedIndexDimension":768,"speakerCount":1,"tensorCount":457,"indexDimension":768,"indexVectors":2048}\n',
      stderr: "",
      durationMs: 5,
      timedOut: false,
      cancelled: false,
      outputTruncated: false,
      spawnError: null,
    };
    const validator = new PythonRvcImportValidator({
      pythonPath: () => python,
      scriptPath: join(root, "validate-rvc-import.py"),
      runner: {
        async run(input) {
          calls.push(input as unknown as Record<string, unknown>);
          return result;
        },
      },
    });
    const parsed = await validator.validate(request);
    assert.equal(parsed.expectedIndexDimension, 768);
    assert.equal(parsed.indexVectors, 2048);
    assert.deepEqual(calls[0]?.args, [
      join(root, "validate-rvc-import.py"),
      resolve(model),
      "--index",
      resolve(index),
    ]);
    assert.equal((calls[0]?.env as NodeJS.ProcessEnv).PYTHONNOUSERSITE, "1");
    assert.equal((calls[0]?.env as NodeJS.ProcessEnv).CUDA_VISIBLE_DEVICES, "");
    assert.equal((calls[0]?.env as NodeJS.ProcessEnv).TORCH_FORCE_NO_WEIGHTS_ONLY_LOAD, "0");

    const modelOnly = new PythonRvcImportValidator({
      pythonPath: () => python,
      scriptPath: join(root, "validate-rvc-import.py"),
      runner: {
        async run(input) {
          assert.deepEqual(input.args, [
            join(root, "validate-rvc-import.py"),
            resolve(model),
          ]);
          return {
            ...result,
            stdout: result.stdout.replace(',"indexDimension":768,"indexVectors":2048', ""),
          };
        },
      },
    });
    const parsedWithoutIndex = await modelOnly.validate({ modelPath: model });
    assert.equal(parsedWithoutIndex.indexDimension, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Python validator maps missing configuration, tool errors, cancellation and timeouts", async () => {
  const unconfigured = new PythonRvcImportValidator({
    pythonPath: () => "",
  });
  await assert.rejects(
    unconfigured.validate({ modelPath: "unused.pth" }),
    /配置本机 RVC Python/,
  );

  const base: ProcessRunResult = {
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
  const python = join(tmpdir(), "fake-python");
  const scriptPath = join(tmpdir(), "validate-rvc-import.py");
  const withResult = (result: Partial<ProcessRunResult>) =>
    new PythonRvcImportValidator({
      pythonPath: () => python,
      scriptPath,
      runner: {
        async run() {
          return { ...base, ...result };
        },
      },
    });
  await assert.rejects(
    withResult({
      exitCode: 2,
      stderr: "WHALE_SONG_RVC_VALIDATION_ERROR:索引维度不一致。\n",
    }).validate({ modelPath: "model.pth" }),
    /索引维度不一致/,
  );
  await assert.rejects(
    withResult({ cancelled: true }).validate({ modelPath: "model.pth" }),
    /取消/,
  );
  await assert.rejects(
    withResult({ timedOut: true }).validate({ modelPath: "model.pth" }),
    /超时/,
  );
  await assert.rejects(
    withResult({ spawnError: "ENOENT" }).validate({ modelPath: "model.pth" }),
    /无法启动/,
  );
  await assert.rejects(
    withResult({ stdout: "unexpected output", exitCode: 0 }).validate({
      modelPath: "model.pth",
    }),
    /没有返回有效结果/,
  );
});

test(
  "real RVC Python validates a supplied model and optional index",
  {
    skip:
      !process.env.WHALE_SONG_TEST_RVC_PYTHON ||
      !process.env.WHALE_SONG_TEST_RVC_MODEL,
  },
  async () => {
    const validator = new PythonRvcImportValidator({
      pythonPath: () => process.env.WHALE_SONG_TEST_RVC_PYTHON!,
    });
    const parsed = await validator.validate({
      modelPath: process.env.WHALE_SONG_TEST_RVC_MODEL!,
      ...(process.env.WHALE_SONG_TEST_RVC_INDEX
        ? { indexPath: process.env.WHALE_SONG_TEST_RVC_INDEX }
        : {}),
    });
    assert.equal(parsed.format, "whale-song-rvc-import-validation-v1");
    assert.ok(["v1", "v2"].includes(parsed.version));
    assert.ok([32000, 40000, 48000].includes(parsed.sampleRateHz));
    assert.ok(parsed.tensorCount >= 50);
  },
);

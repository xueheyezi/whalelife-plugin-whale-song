import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import type { UploadRecord, VoiceRecord } from "../../src/core/model.ts";
import { MemoryConfigAccess, StateRepository } from "../../src/core/store.ts";
import {
  ensureDefaultWorkspaceDirectories,
  resolveDefaultWorkspaceDirectories,
  resolveEnvironmentDiscoveryRoots,
  resolveInternalDataRoot,
  shouldRetainTrainingUpload,
} from "../../src/main.ts";
import {
  TrainingCoordinator,
} from "../../src/training/coordinator.ts";
import { MemoryTrainingRepository } from "../../src/training/repository.ts";
import type { TrainingStartRequest } from "../../src/training/types.ts";
import { HostTrainingVoiceWriter } from "../../src/training/voice-writer.ts";
import { WebTrainingController } from "../../src/training/web-controller.ts";
import {
  createFakeRvcEnvironment,
  FakeRvcRunner,
  pcm16Wav,
} from "./fake-rvc.ts";

function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function withTemp(task: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(process.cwd(), ".training-adapter-test-"));
  try {
    await task(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function readyFixture(
  voicesRoot: string,
  options: {
    id?: string;
    name?: string;
    model?: Buffer;
    index?: Buffer;
    preview?: Buffer;
    modelSha256?: string;
    indexSha256?: string;
    manifestModelSha256?: string;
  } = {},
) {
  const id = options.id ?? "voice-12345678";
  const name = options.name ?? "海盐";
  const directory = join(voicesRoot, id);
  const modelPath = join(directory, "model.pth");
  const indexPath = join(directory, "voice.index");
  const previewPath = join(directory, "preview.wav");
  const manifestPath = join(directory, "manifest.json");
  const model = options.model ?? Buffer.from("verified-model");
  const index = options.index ?? Buffer.from("verified-index");
  const preview = options.preview ?? pcm16Wav(1);
  const modelSha256 = digest(model);
  const indexSha256 = digest(index);
  await mkdir(directory, { recursive: true });
  await Promise.all([
    writeFile(modelPath, model),
    writeFile(indexPath, index),
    writeFile(previewPath, preview),
    writeFile(
      manifestPath,
      JSON.stringify({
        format: "whale-song-rvc-v1",
        voiceId: id,
        createdBy: "whale-song-training",
        modelSha256: options.manifestModelSha256 ?? modelSha256,
        indexSha256,
        steps: 100,
        clipCount: 20,
        createdAt: "2026-12-18T00:00:00.000Z",
      }),
    ),
  ]);
  const voice: VoiceRecord = {
    id,
    name,
    kind: "custom-rvc",
    origin: "trained",
    status: "ready",
    stepCount: 100,
    sourceDurationSec: 600,
    clipCount: 20,
    estimatedMinutes: 12,
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
    modelPath,
    modelSha256: options.modelSha256 ?? modelSha256,
    indexPath,
    indexSha256: options.indexSha256 ?? indexSha256,
    previewPath,
  };
  return {
    voice,
    directory,
    modelPath,
    indexPath,
    previewPath,
    manifestPath,
    model,
    index,
    preview,
  };
}

test("host voice writer verifies artifacts, upserts by voice ID, and reuses an owned preview track", async (t) => {
  await withTemp(async (root) => {
    const voicesRoot = join(root, "voices");
    const repo = new StateRepository(new MemoryConfigAccess());
    const writer = new HostTrainingVoiceWriter(repo, voicesRoot);
    const first = await readyFixture(voicesRoot);
    await writer.write(first.voice);

    const initial = await repo.read();
    const published = initial.voices.find((voice) => voice.id === first.voice.id);
    assert.ok(published);
    assert.equal(published.storageRoot, resolve(voicesRoot));
    assert.equal(published.sizeBytes, first.model.length + first.index.length + first.preview.length);
    assert.match(published.previewTrackId ?? "", /^[a-f0-9-]{36}$/);
    const preview = initial.tracks.find((track) => track.id === published.previewTrackId);
    assert.ok(preview);
    assert.equal(preview.recipe.kind, "voice-preview");
    assert.equal(preview.filePath, first.previewPath);
    assert.equal(preview.durationSec, 1);

    await repo.update((state) => {
      state.voices.find((voice) => voice.id === first.voice.id)!.name = "海盐重命名";
      state.playlists.push({
        id: "playlist-preview",
        name: "试听",
        trackIds: [preview.id],
        createdAt: "2026-12-18T00:00:00.000Z",
        updatedAt: "2026-12-18T00:00:00.000Z",
      });
    });

    const replacementModel = Buffer.from("verified-model-v2");
    const replacementIndex = Buffer.from("verified-index-v2");
    const replacementPreview = pcm16Wav(1.5);
    await Promise.all([
      writeFile(first.modelPath, replacementModel),
      writeFile(first.indexPath, replacementIndex),
      writeFile(first.previewPath, replacementPreview),
    ]);
    const replacementManifest = {
      format: "whale-song-rvc-v1",
      voiceId: first.voice.id,
      createdBy: "whale-song-training",
      modelSha256: digest(replacementModel),
      indexSha256: digest(replacementIndex),
      steps: 100,
      clipCount: 20,
      createdAt: "2026-12-18T00:00:00.000Z",
    };
    await writeFile(first.manifestPath, JSON.stringify(replacementManifest));
    await writer.write({
      ...first.voice,
      name: "旧名称",
      createdAt: "2026-12-19T00:00:00.000Z",
      updatedAt: "2026-12-19T00:00:00.000Z",
      modelSha256: digest(replacementModel),
      indexSha256: digest(replacementIndex),
    });

    const updated = await repo.read();
    const voice = updated.voices.find((entry) => entry.id === first.voice.id);
    assert.ok(voice);
    assert.equal(voice.name, "海盐重命名");
    assert.equal(voice.createdAt, first.voice.createdAt);
    assert.equal(voice.previewTrackId, preview.id);
    assert.equal(updated.tracks.filter((track) => track.voiceId === voice.id).length, 1);
    const refreshed = updated.tracks.find((track) => track.id === preview.id);
    assert.equal(refreshed?.title, "海盐重命名 · 音色试听");
    assert.equal(refreshed?.durationSec, 1.5);
    assert.equal(refreshed?.sha256, digest(replacementPreview));
    assert.deepEqual(updated.playlists[0]?.trackIds, [preview.id]);
    assert.equal(
      voice.sizeBytes,
      replacementModel.length + replacementIndex.length + replacementPreview.length,
    );
  });
});

test("host voice writer rejects escaped paths, mismatched hashes, malformed manifests, and invalid preview WAVs atomically", async (t) => {
  await withTemp(async (root) => {
    const voicesRoot = join(root, "voices");
    const repo = new StateRepository(new MemoryConfigAccess());
    const writer = new HostTrainingVoiceWriter(repo, voicesRoot);

    const escaped = await readyFixture(voicesRoot);
    await assert.rejects(
      writer.write({ ...escaped.voice, modelPath: join(root, "elsewhere", "model.pth") }),
      /托管目录/,
    );
    assert.equal((await repo.read()).voices.some((voice) => voice.id === escaped.voice.id), false);

    const modelHash = await readyFixture(voicesRoot, {
      id: "voice-22345678",
      modelSha256: "a".repeat(64),
    });
    await assert.rejects(writer.write(modelHash.voice), /不一致/);

    const indexHash = await readyFixture(voicesRoot, {
      id: "voice-32345678",
      indexSha256: "b".repeat(64),
    });
    await assert.rejects(writer.write(indexHash.voice), /不一致/);

    const manifestMismatch = await readyFixture(voicesRoot, {
      id: "voice-42345678",
      manifestModelSha256: "c".repeat(64),
    });
    await assert.rejects(writer.write(manifestMismatch.voice), /哈希与清单不一致/);

    const tooShort = await readyFixture(voicesRoot, {
      id: "voice-52345678",
      preview: pcm16Wav(0.2),
    });
    await assert.rejects(writer.write(tooShort.voice), /时长无效/);

    const missingManifest = await readyFixture(voicesRoot, { id: "voice-62345678" });
    await rm(missingManifest.manifestPath);
    await assert.rejects(writer.write(missingManifest.voice), /普通文件/);

    const state = await repo.read();
    assert.equal(state.voices.filter((voice) => voice.kind === "custom-rvc").length, 0);
    assert.equal(state.tracks.length, 0);
  });
});

test("host voice writer never downgrades an already verified ready voice during crash recovery", async () => {
  await withTemp(async (root) => {
    const voicesRoot = join(root, "voices");
    const repo = new StateRepository(new MemoryConfigAccess());
    const writer = new HostTrainingVoiceWriter(repo, () => voicesRoot);
    const fixture = await readyFixture(voicesRoot);
    await writer.write(fixture.voice);
    const before = await repo.read();

    await writer.write({
      id: fixture.voice.id,
      name: fixture.voice.name,
      kind: "custom-rvc",
      origin: "trained",
      status: "failed",
      stepCount: 100,
      sourceDurationSec: 600,
      clipCount: 20,
      estimatedMinutes: 12,
      error: "stale crash state",
      createdAt: fixture.voice.createdAt,
      updatedAt: "2026-12-19T00:00:00.000Z",
    });
    const after = await repo.read();
    const voice = after.voices.find((entry) => entry.id === fixture.voice.id);
    assert.equal(voice?.status, "ready");
    assert.equal(voice?.modelPath, fixture.modelPath);
    assert.equal(voice?.previewTrackId, before.voices.find((entry) => entry.id === fixture.voice.id)?.previewTrackId);
    assert.equal(after.tracks.length, 1);
  });
});

test("TrainingCoordinator and host voice writer publish one usable trained voice and preview track", async (t) => {
  await withTemp(async (root) => {
    const sourceDir = join(root, "source");
    const voicesRoot = join(root, "voices");
    const laterVoicesRoot = join(root, "voices-after-settings-change");
    await mkdir(sourceDir, { recursive: true });
    await mkdir(voicesRoot, { recursive: true });
    await mkdir(laterVoicesRoot, { recursive: true });
    const sourcePath = join(sourceDir, "recording.wav");
    await writeFile(sourcePath, Buffer.from("test source placeholder"));
    const { environment } = await createFakeRvcEnvironment(root);
    const stateRepo = new StateRepository(new MemoryConfigAccess());
    let configuredRoot = voicesRoot;
    const writer = new HostTrainingVoiceWriter(stateRepo, () => configuredRoot);
    const coordinator = new TrainingCoordinator({
      repository: new MemoryTrainingRepository(),
      environment,
      runner: new FakeRvcRunner({ sourceDurationSec: 35 }),
      voiceWriter: (voice, selectedOutputDirectory) => {
        return writer.write(voice, selectedOutputDirectory);
      },
    });
    await coordinator.initialize();
    const queued = await coordinator.enqueueStart({
      name: "集成音色",
      sources: [{ path: sourcePath, allowedRoot: sourceDir }],
      steps: 60,
      outputDirectory: voicesRoot,
    });
    configuredRoot = laterVoicesRoot;
    await coordinator.waitForIdle();

    const job = coordinator.get(queued.id);
    assert.equal(job?.status, "completed", JSON.stringify(job));
    const state = await stateRepo.read();
    const voice = state.voices.find((entry) => entry.id === queued.voiceId);
    assert.ok(voice);
    assert.equal(voice.status, "ready");
    assert.equal(voice.kind, "custom-rvc");
    assert.equal(voice.name, "集成音色");
    assert.equal(voice.storageRoot, resolve(voicesRoot));
    assert.ok(voice.modelSha256 && voice.indexSha256);
    assert.equal(voice.previewTrackId !== undefined, true);
    const preview = state.tracks.find((track) => track.id === voice.previewTrackId);
    assert.ok(preview);
    assert.equal(preview.voiceId, voice.id);
    assert.equal(preview.title, "集成音色 · 音色试听");
    assert.equal(preview.recipe.kind, "voice-preview");
    assert.equal(preview.durationSec, 12);
    assert.equal(state.settings.defaultVoiceId, voice.id);
  });
});

test("local training protects uploads referenced by queued or active jobs", async () => {
  await withTemp(async (root) => {
    const sourceDir = join(root, "source");
    const voicesRoot = join(root, "voices");
    await mkdir(sourceDir, { recursive: true });
    await mkdir(voicesRoot, { recursive: true });
    const sourcePath = join(sourceDir, "recording.wav");
    await writeFile(sourcePath, Buffer.from("test source placeholder"));
    const { environment } = await createFakeRvcEnvironment(root);
    const coordinator = new TrainingCoordinator({
      repository: new MemoryTrainingRepository(),
      environment,
      runner: new FakeRvcRunner({ sourceDurationSec: 15 }),
    });
    await coordinator.initialize();
    await coordinator.enqueueStart({
      name: "保留测试",
      sources: [{ path: sourcePath, allowedRoot: sourceDir }],
      steps: 60,
      outputDirectory: voicesRoot,
    });
    assert.equal(
      coordinator.protectsUpload({ tempPath: sourcePath }),
      true,
    );
    assert.equal(
      coordinator.protectsUpload({
        id: "unrelated-upload",
        tempPath: join(root, "unrelated.wav"),
      }),
      false,
    );
    await coordinator.shutdown();
  });
});

test("uninitialized training state retains uploads during every later cleanup path", () => {
  const upload = { id: "upload-1", tempPath: "/uploads/upload-1.wav" };
  assert.equal(
    shouldRetainTrainingUpload(
      {
        initialized: false,
        local: { protectsUpload: () => false },
        external: { protectsUpload: () => false },
      },
      upload,
    ),
    true,
  );
  assert.equal(
    shouldRetainTrainingUpload(
      {
        initialized: true,
        local: { protectsUpload: () => false },
        external: { protectsUpload: () => true },
      },
      upload,
    ),
    true,
  );
});

async function trainingHarness(options: {
  now?: () => Date;
  pause?: Promise<void>;
} = {}) {
  const root = await mkdtemp(join(process.cwd(), ".web-training-controller-test-"));
  const uploadsRoot = join(root, "uploads");
  const voicesRoot = join(root, "voices");
  await mkdir(uploadsRoot, { recursive: true });
  await mkdir(voicesRoot, { recursive: true });
  const repo = new StateRepository(new MemoryConfigAccess());
  await repo.update((state) => {
    state.settings.directories.voices = voicesRoot;
  });
  const requests: TrainingStartRequest[] = [];
  let active = 0;
  let maxActive = 0;
  const training = {
    async enqueueStart(request: TrainingStartRequest) {
      requests.push(structuredClone(request));
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        if (options.pause) await options.pause;
        else await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
        return { id: `tr_${String(requests.length).padStart(18, "0")}` };
      } finally {
        active -= 1;
      }
    },
  } as unknown as TrainingCoordinator;
  const controller = new WebTrainingController({
    repo,
    training,
    uploadsRoot,
    ...(options.now ? { now: options.now } : {}),
  });
  const addUpload = async (
    id: string,
    batchId = "batch-0001",
    createdAt = "2026-12-18T00:00:00.000Z",
  ) => {
    const tempPath = join(uploadsRoot, `${id}.wav`);
    const bytes = pcm16Wav(0.5);
    await writeFile(tempPath, bytes);
    const record = {
      id,
      batchId,
      purpose: "training" as const,
      name: `${id}.wav`,
      relativeName: `${id}.wav`,
      sizeBytes: bytes.length,
      sha256: digest(bytes),
      mimeType: "audio/wav",
      tempPath,
      createdAt,
    };
    await repo.update((state) => {
      state.uploads.push(record);
    });
    return { record, bytes };
  };
  return {
    root,
    uploadsRoot,
    voicesRoot,
    repo,
    requests,
    controller,
    addUpload,
    active: () => active,
    maxActive: () => maxActive,
  };
}

test("web training controller validates selected uploads, maps the batch, and serializes starts", async (t) => {
  const pause = new Promise<void>((resolvePromise) => {
    queueMicrotask(resolvePromise);
  });
  const h = await trainingHarness({
    now: () => new Date("2026-12-18T01:00:00.000Z"),
    pause,
  });
  t.after(() => rm(h.root, { recursive: true, force: true }));
  const first = await h.addUpload("upload-0001");
  const second = await h.addUpload("upload-0002");
  const signal = new AbortController().signal;

  await Promise.all([
    h.controller.start(
      {
        name: "海盐",
        steps: 100,
        uploadIds: [first.record.id, second.record.id],
        collectionId: "batch-0001",
        outputDirectory: h.voicesRoot,
      },
      signal,
    ),
    h.controller.start(
      {
        name: "晚风",
        steps: 120,
        uploadIds: [first.record.id],
        collectionId: "",
        outputDirectory: h.voicesRoot,
      },
      signal,
    ),
  ]);

  assert.equal(h.maxActive(), 1);
  assert.equal(h.requests.length, 2);
  assert.deepEqual(h.requests[0]?.sources, [
    {
      path: first.record.tempPath,
      allowedRoot: h.uploadsRoot,
      uploadId: first.record.id,
      name: first.record.name,
      mimeType: first.record.mimeType,
      sizeBytes: first.record.sizeBytes,
      sha256: first.record.sha256,
    },
    {
      path: second.record.tempPath,
      allowedRoot: h.uploadsRoot,
      uploadId: second.record.id,
      name: second.record.name,
      mimeType: second.record.mimeType,
      sizeBytes: second.record.sizeBytes,
      sha256: second.record.sha256,
    },
  ]);
  assert.equal(h.requests[0]?.outputDirectory, resolve(h.voicesRoot));
  assert.equal(h.requests[0]?.name, "海盐");
  assert.equal(h.requests[1]?.name, "晚风");
  assert.equal(h.requests[1]?.sources.length, 1);
});

test("web training controller rejects expired, escaped, changed, wrong-batch, and oversized upload sets before enqueue", async (t) => {
  const h = await trainingHarness({
    now: () => new Date("2026-12-19T01:00:00.000Z"),
  });
  t.after(() => rm(h.root, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  const input = (uploadIds: string[], collectionId = "batch-0001", outputDirectory = h.voicesRoot) => ({
    name: `音色-${uploadIds.length}`,
    steps: 100,
    uploadIds,
    collectionId,
    outputDirectory,
  });

  const expired = await h.addUpload(
    "upload-expired",
    "batch-expired",
    "2026-12-17T23:59:59.000Z",
  );
  await assert.rejects(
    h.controller.start(input([expired.record.id], "batch-expired"), signal),
    /已经过期|过期/,
  );

  const outsidePath = join(h.root, "outside.wav");
  await writeFile(outsidePath, expired.bytes);
  await h.repo.update((state) => {
    state.uploads.push({
      ...expired.record,
      id: "upload-outside",
      batchId: "batch-outside",
      tempPath: outsidePath,
      createdAt: "2026-12-19T00:30:00.000Z",
    });
  });
  await assert.rejects(
    h.controller.start(input(["upload-outside"], "batch-outside"), signal),
    /私有上传目录/,
  );

  const changed = await h.addUpload("upload-changed", "batch-changed", "2026-12-19T00:30:00.000Z");
  await writeFile(changed.record.tempPath, Buffer.from("changed"));
  await assert.rejects(
    h.controller.start(input([changed.record.id], "batch-changed"), signal),
    /发生变化/,
  );

  const one = await h.addUpload("upload-one", "batch-one", "2026-12-19T00:30:00.000Z");
  const two = await h.addUpload("upload-two", "batch-two", "2026-12-19T00:30:00.000Z");
  await assert.rejects(
    h.controller.start(input([one.record.id, two.record.id], "batch-one"), signal),
    /不一致/,
  );
  await assert.rejects(
    h.controller.start(input([one.record.id, two.record.id], ""), signal),
    /同一个上传批次/,
  );
  await assert.rejects(
    h.controller.start(input([one.record.id], "", join(h.root, "other-voices")), signal),
    /输出目录/,
  );

  const many: UploadRecord[] = [];
  for (let index = 0; index < 501; index += 1) {
    many.push({
      ...one.record,
      id: `upload-many-${String(index).padStart(4, "0")}`,
      batchId: "batch-many",
    });
  }
  await h.repo.update((state) => {
    state.uploads.push(...many);
  });
  await assert.rejects(
    h.controller.start(input([], "batch-many"), signal),
    /最多使用 500/,
  );
  assert.equal(h.requests.length, 0);
});

test("internal data root honors the explicit override and isolates profiles by the host token", () => {
  const relative = resolveInternalDataRoot(
    { csrfToken: "a".repeat(64) },
    { WHALE_SONG_DATA_DIR: "custom-whale-song-data" },
  );
  assert.equal(relative, resolve("custom-whale-song-data"));
  assert.equal(isAbsolute(relative), true);

  const first = resolveInternalDataRoot(
    { csrfToken: "1".repeat(64) },
    {
      LOCALAPPDATA: join(process.cwd(), "test-local-app-data"),
      XDG_DATA_HOME: join(process.cwd(), "test-xdg-data"),
    },
  );
  const second = resolveInternalDataRoot(
    { csrfToken: "2".repeat(64) },
    {
      LOCALAPPDATA: join(process.cwd(), "test-local-app-data"),
      XDG_DATA_HOME: join(process.cwd(), "test-xdg-data"),
    },
  );
  assert.notEqual(first, second);
  assert.equal(first.endsWith(join("profiles", "1".repeat(24))), true);
  assert.equal(second.endsWith(join("profiles", "2".repeat(24))), true);
});

test("first run creates four default workspaces and preserves later user choices", async (t) => {
  const root = await mkdtemp(join(process.cwd(), ".default-workspaces-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const environment = { WHALE_SONG_DATA_DIR: join(root, "plugin-data") };
  const repo = new StateRepository(new MemoryConfigAccess());
  const initial = await repo.read();
  const expected = resolveDefaultWorkspaceDirectories(initial, environment);
  assert.equal(new Set(Object.values(expected)).size, 4);
  assert.deepEqual(
    Object.keys(expected).sort(),
    ["exports", "songs", "tools", "voices"],
  );

  const created = await ensureDefaultWorkspaceDirectories(repo, environment);
  assert.deepEqual(created, expected);
  for (const directory of Object.values(created)) {
    await access(directory, constants.R_OK | constants.W_OK);
  }
  assert.deepEqual((await repo.read()).settings.directories, expected);

  const customTools = join(root, "my-tools");
  await repo.update((state) => {
    state.settings.directories.tools = customTools;
  });
  const preserved = await ensureDefaultWorkspaceDirectories(repo, environment);
  assert.equal(preserved.tools, customTools);
  assert.equal(preserved.songs, expected.songs);
});

test("discovery root defaults to the bounded parent of a normal WhaleLife install", () => {
  const fixtureRoot = resolve(process.cwd(), ".discovery-root-fixture");
  const moduleUrl = pathToFileURL(
    join(fixtureRoot, "whalelife", "plugins", "whale-song", "src", "main.ts"),
  ).href;
  assert.deepEqual(resolveEnvironmentDiscoveryRoots({}, moduleUrl), [
    fixtureRoot,
  ]);
});

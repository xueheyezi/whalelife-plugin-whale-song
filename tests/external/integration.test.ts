/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BUILTIN_DFY_VOICE_ID } from "../../src/core/model.ts";
import type { ComponentHealth } from "../../src/core/redact.ts";
import { MemoryConfigAccess, StateRepository } from "../../src/core/store.ts";
import { ExternalEngineError } from "../../src/external/errors.ts";
import { ExternalEngineController } from "../../src/external/controller.ts";
import { ExternalEngineConfigRepository } from "../../src/external/repository.ts";
import { JobQueue, type CoverWorker } from "../../src/jobs/queue.ts";
import type { CoverCoordinator } from "../../src/pipeline/coordinator.ts";
import { UploadStore } from "../../src/web/uploads.ts";
import { WhaleSongActions } from "../../src/web/actions.ts";
import { FakeExternalTransport } from "./fixtures.ts";

const silentLogger = {
  log() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
};

const LOCAL = { remote: false, signal: new AbortController().signal };
const REMOTE = {
  remote: true,
  address: "http://192.168.10.8:9270/plugins/whale-song/",
  signal: new AbortController().signal,
};

type ExternalMode = "unconfigured" | "ready" | "error" | "unavailable";

function health(localReady: boolean): {
  components: ComponentHealth[];
  onboardingComplete: boolean;
  qq: {
    available: boolean;
    voiceApi: boolean;
    detail: string;
  };
} {
  const labels = [
    ["nvidia-gpu", "NVIDIA 显卡"],
    ["python", "Python 运行环境"],
    ["ffmpeg", "FFmpeg 音频工具"],
    ["rvc", "RVC 转换引擎"],
    ["msst", "MSST 人声分离"],
    ["qq", "官方 QQ 插件"],
  ] as const;
  return {
    components: labels.map(([id, label]) => ({
      id,
      label,
      status: localReady ? "ready" : id === "nvidia-gpu" ? "missing" : "ready",
      detail: localReady ? "已就绪。" : id === "nvidia-gpu" ? "未检测到显卡。" : "已就绪。",
      required: true,
    })),
    onboardingComplete: localReady,
    qq: {
      available: true,
      voiceApi: true,
      detail: "语音条接口可用",
    },
  };
}

async function harness(
  t: { after(fn: () => unknown): void },
  options: {
    mode: ExternalMode;
    localReady: boolean;
    access?: MemoryConfigAccess;
  },
) {
  const root = await mkdtemp(join(tmpdir(), "whale-song-integration-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directories = {
    tools: join(root, "tools"),
    songs: join(root, "songs"),
    exports: join(root, "exports"),
    voices: join(root, "voices"),
  };
  await Promise.all(
    [...Object.values(directories), join(root, "uploads")].map((path) =>
      mkdir(path, { recursive: true }),
    ),
  );
  const sourceBytes = Buffer.from("integration-source-audio");
  const sourcePath = join(directories.songs, "song.mp3");
  await writeFile(sourcePath, sourceBytes);
  const access = options.access ?? new MemoryConfigAccess();
  const repo = new StateRepository(access);
  const songId = "1".repeat(64);
  await repo.update((state) => {
    state.settings.directories = directories;
    state.voices.find((voice) => voice.id === BUILTIN_DFY_VOICE_ID)!.status = "ready";
    state.songs.push({
      id: songId,
      title: "夜航",
      artist: "测试歌手",
      source: "upload",
      sha256: createHash("sha256").update(sourceBytes).digest("hex"),
      durationSec: 120,
      sizeBytes: sourceBytes.byteLength,
      createdAt: "2026-12-18T00:00:00.000Z",
      localPath: sourcePath,
    });
  });
  const transport = new FakeExternalTransport();
  let configId: string | undefined;
  const configs = new ExternalEngineConfigRepository(access);
  if (options.mode === "unavailable") {
    await access.save("external-engine.json", "damaged-config");
  } else if (options.mode !== "unconfigured") {
    const config = await configs.save({
      url: "http://127.0.0.1:8787/",
      token: "integration-secret-token",
    });
    configId = config.id;
    if (options.mode === "error") {
      transport.healthError = new ExternalEngineError("network");
    }
  }
  const controller = new ExternalEngineController({
    repo,
    configs,
    transport,
    logger: silentLogger,
    cacheTtlMs: -1,
  });
  const worker: CoverWorker = {
    async run() {
      throw new Error("this integration test only inspects queued routing");
    },
  };
  const queue = new JobQueue({
    repo,
    worker,
    logger: silentLogger,
    lifetime: new AbortController().signal,
    router: () => controller.route(),
    routeGuard: (work) => controller.withCoverRouteGuard(work),
  });
  const uploads = new UploadStore({
    root: join(root, "uploads"),
    repo,
    maxUploadBytes: () => 128 * 1024 * 1024,
    maxCollectionBytes: () => 256 * 1024 * 1024,
  });
  const actions = new WhaleSongActions({
    repo,
    uploads,
    queue,
    coordinator: {} as unknown as CoverCoordinator,
    externalEngine: controller,
    health: async () => health(options.localReady),
  });
  return {
    root,
    access,
    repo,
    configs,
    configId,
    transport,
    controller,
    queue,
    actions,
    songId,
  };
}

test("cover enqueue holds the configuration guard through durable job commit", async (t) => {
  let stateSaveEntered!: () => void;
  const waitingForStateSave = new Promise<void>((resolve) => {
    stateSaveEntered = resolve;
  });
  let releaseStateSave!: () => void;
  const blockedStateSave = new Promise<void>((resolve) => {
    releaseStateSave = resolve;
  });
  t.after(() => releaseStateSave());

  let blocked = false;
  class BlockingAccess extends MemoryConfigAccess {
    override async save<T>(file: string, value: T): Promise<void> {
      const candidate = value as { jobs?: unknown[] } | undefined;
      if (
        file === "state.json" &&
        Array.isArray(candidate?.jobs) &&
        candidate.jobs.length > 0 &&
        !blocked
      ) {
        blocked = true;
        stateSaveEntered();
        await blockedStateSave;
      }
      await super.save(file, value);
    }
  }

  const access = new BlockingAccess();
  const fixture = await harness(t, {
    mode: "ready",
    localReady: true,
    access,
  });
  const enqueue = fixture.queue.enqueue({
    songQuery: "夜航",
    outputKind: "voice",
    clipDurationSec: 30,
    voiceId: "source-passthrough",
    deliverToQQ: false,
  });
  await waitingForStateSave;
  const original = await fixture.configs.read();
  assert.ok(original);

  const saveAttempt = fixture.controller.save({
    url: "https://changed.example.test/",
  });
  const clearAttempt = fixture.controller.clear();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(await fixture.configs.read(), original);

  releaseStateSave();
  const job = await enqueue;
  assert.equal(job.execution?.backend, "external");
  assert.equal(job.execution?.configId, original.id);
  const results = await Promise.allSettled([saveAttempt, clearAttempt]);
  for (const result of results) {
    assert.equal(result.status, "rejected");
    if (result.status === "rejected") {
      assert.equal(result.reason instanceof ExternalEngineError, true);
      assert.equal(
        (result.reason as ExternalEngineError).code,
        "config_busy",
      );
    }
  }
  assert.deepEqual(await fixture.configs.read(), original);
});

test("real actions, external controller and queue keep backend ownership aligned across availability states", async (t) => {
  const modes: Array<{ mode: ExternalMode; localReady: boolean }> = [];
  for (const mode of [
    "unconfigured",
    "ready",
    "error",
    "unavailable",
  ] as const) {
    for (const localReady of [true, false]) modes.push({ mode, localReady });
  }

  for (const { mode, localReady } of modes) {
    const h = await harness(t, { mode, localReady });
    const state = await h.actions.state(LOCAL);
    const expectedExternal = mode !== "unconfigured";
    const expectedReady =
      mode === "ready" ? true : mode === "unconfigured" ? localReady : false;

    assert.equal(
      state.externalEngine.effectiveBackend,
      expectedExternal ? "external" : "local",
      `${mode}/${localReady}: effective backend`,
    );
    assert.equal(
      state.externalEngine.readyForCover,
      expectedReady,
      `${mode}/${localReady}: authoritative cover readiness`,
    );
    assert.equal(
      state.onboarding.complete,
      expectedReady,
      `${mode}/${localReady}: onboarding readiness`,
    );
    assert.equal(
      state.components.find((entry) => entry.id === "nvidia-gpu")?.status,
      localReady ? "ready" : "missing",
      "local component truth must remain visible",
    );
    assert.equal(
      JSON.stringify(state).includes("integration-secret-token"),
      false,
    );

    const action = h.actions.action(
      "start-cover",
      {
        songId: h.songId,
        voiceId: BUILTIN_DFY_VOICE_ID,
        outputs: { full: true },
        processing: { instrumental: true },
      },
      LOCAL,
    );
    if (mode === "unavailable") {
      await assert.rejects(
        action,
        (error: unknown) =>
          error instanceof Error &&
          /不会静默回退本机/.test(error.message),
      );
      assert.equal((await h.repo.read()).jobs.length, 0);
    } else {
      const result = (await action) as {
        jobs: Array<{ id: string }>;
      };
      assert.equal(result.jobs.length, 1);
      const job = (await h.repo.read()).jobs.find(
        (entry) => entry.id === result.jobs[0]!.id,
      );
      assert.deepEqual(
        job?.execution,
        expectedExternal
          ? {
              backend: "external",
              configId: h.configId,
              submitState: "pending",
            }
          : { backend: "local" },
        `${mode}/${localReady}: persisted queue execution`,
      );
    }
  }
});

test("external actions work from local and remote sessions and reject changes during active jobs", async (t) => {
  const h = await harness(t, { mode: "unconfigured", localReady: true });

  const localBefore = await h.actions.state(LOCAL);
  assert.equal(localBefore.externalEngine.effectiveBackend, "local");
  assert.equal(localBefore.externalEngine.readyForCover, true);
  assert.equal(localBefore.onboarding.complete, true);

  const saved = (await h.actions.action(
    "save-external-engine",
    {
      url: "https://engine.example.com/",
      token: "integration-secret-token",
    },
    LOCAL,
  )) as {
    saved: boolean;
    externalEngine: {
      effectiveBackend: string;
      readyForCover: boolean;
    };
  };
  assert.equal(saved.saved, true);
  assert.equal(saved.externalEngine.effectiveBackend, "external");
  assert.equal(saved.externalEngine.readyForCover, true);

  const remoteSaved = (await h.actions.action(
    "save-external-engine",
    { url: "https://engine.example.com/" },
    REMOTE,
  )) as {
    saved: boolean;
    externalEngine: { effectiveBackend: string; readyForCover: boolean };
  };
  assert.equal(remoteSaved.saved, true);
  assert.equal(remoteSaved.externalEngine.effectiveBackend, "external");

  const remoteState = await h.actions.state(REMOTE);
  assert.equal(remoteState.remote, true);
  assert.equal(remoteState.externalEngine.displayUrl, "https://engine.example.com");
  assert.equal(remoteState.externalEngine.effectiveBackend, "external");
  assert.equal(remoteState.externalEngine.readyForCover, true);
  assert.equal(JSON.stringify(remoteState).includes("integration-secret-token"), false);

  const tested = (await h.actions.action(
    "test-external-engine",
    {},
    REMOTE,
  )) as {
    externalEngine: { effectiveBackend: string; readyForCover: boolean };
  };
  assert.equal(tested.externalEngine.effectiveBackend, "external");
  assert.equal(tested.externalEngine.readyForCover, true);

  const queued = (await h.actions.action(
    "start-cover",
    {
      songId: h.songId,
      voiceId: BUILTIN_DFY_VOICE_ID,
      outputs: { full: true },
      processing: { instrumental: true },
    },
    LOCAL,
  )) as { jobs: Array<{ id: string }> };
  assert.equal(queued.jobs.length, 1);
  const configBefore = await h.configs.read();
  await assert.rejects(
    h.actions.action(
      "save-external-engine",
      { url: "http://localhost:9999/" },
      LOCAL,
    ),
    /仍未结束|不能修改|外部引擎/,
  );
  await assert.rejects(
    h.actions.action("clear-external-engine", {}, LOCAL),
    /仍未结束|不能清除|外部引擎/,
  );
  assert.deepEqual(await h.configs.read(), configBefore);

  const busyTest = (await h.actions.action(
    "test-external-engine",
    {},
    LOCAL,
  )) as { externalEngine: { busy: boolean } };
  assert.equal(busyTest.externalEngine.busy, true);

  await h.repo.update((state) => {
    const job = state.jobs[0]!;
    job.status = "failed";
    job.stage = { name: "failed", label: "失败", progress: 1 };
  });
  const cleared = (await h.actions.action(
    "clear-external-engine",
    {},
    LOCAL,
  )) as {
    cleared: boolean;
    externalEngine: {
      effectiveBackend: string;
      readyForCover: boolean;
      status: string;
    };
  };
  assert.equal(cleared.cleared, true);
  assert.equal(cleared.externalEngine.effectiveBackend, "local");
  assert.equal(cleared.externalEngine.readyForCover, false);
  assert.equal(cleared.externalEngine.status, "unconfigured");

  const afterClear = await h.actions.state(LOCAL);
  assert.equal(afterClear.externalEngine.effectiveBackend, "local");
  assert.equal(afterClear.externalEngine.readyForCover, true);
  assert.equal(afterClear.onboarding.complete, true);
});

test("external routing remains external when health fails and never silently runs local", async (t) => {
  const h = await harness(t, { mode: "error", localReady: true });
  const queued = (await h.actions.action(
    "start-cover",
    {
      songId: h.songId,
      voiceId: BUILTIN_DFY_VOICE_ID,
      outputs: { full: true },
      processing: { instrumental: true },
    },
    LOCAL,
  )) as { jobs: Array<{ id: string }> };
  const job = (await h.repo.read()).jobs.find(
    (entry) => entry.id === queued.jobs[0]!.id,
  );
  assert.equal(job?.execution?.backend, "external");
  assert.equal(job?.execution?.configId, h.configId);
  assert.equal(
    (await h.actions.state(LOCAL)).externalEngine.effectiveBackend,
    "external",
  );
  assert.equal(
    (await h.actions.state(LOCAL)).onboarding.complete,
    false,
  );
});

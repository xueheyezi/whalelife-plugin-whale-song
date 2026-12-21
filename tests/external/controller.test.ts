/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DEFAULT_SETTINGS,
  type CoverRequest,
  type JobRecord,
  type PluginSettings,
} from "../../src/core/model.ts";
import { MemoryConfigAccess, StateRepository } from "../../src/core/store.ts";
import {
  ExternalEngineController,
  type ExternalCoverExecutionInput,
  type ExternalCoverProgress,
} from "../../src/external/controller.ts";
import { ExternalEngineError } from "../../src/external/errors.ts";
import { ExternalEngineConfigRepository } from "../../src/external/repository.ts";
import type { ExternalEngineConfig } from "../../src/external/types.ts";
import {
  artifactDescriptor,
  FakeExternalTransport,
  READY_HEALTH,
  REMOTE_JOB_ID,
  wavBuffer,
} from "./fixtures.ts";

const silentLogger = {
  log() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
};

interface Fixture {
  root: string;
  access: MemoryConfigAccess;
  repo: StateRepository;
  configs: ExternalEngineConfigRepository;
  config: ExternalEngineConfig;
  controller: ExternalEngineController;
  transport: FakeExternalTransport;
  source: Buffer;
  sourcePath: string;
  settings: PluginSettings;
  request: CoverRequest;
  exportsDir: string;
  workDir: string;
}

async function fixture(
  t: { after(fn: () => unknown): void },
  options: {
    jobId?: string;
    sourceDurationSec?: number;
    pollIntervalMs?: number;
  } = {},
): Promise<Fixture> {
  const root = await mkdtemp(join(process.cwd(), ".whale-song-controller-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const access = new MemoryConfigAccess();
  const repo = new StateRepository(access);
  await repo.read();
  const configs = new ExternalEngineConfigRepository(access);
  const config = await configs.save({
    url: "http://127.0.0.1:8787",
    token: "controller-secret-token",
  });
  const transport = new FakeExternalTransport();
  const controller = new ExternalEngineController({
    repo,
    configs,
    transport,
    logger: silentLogger,
    pollIntervalMs: options.pollIntervalMs ?? 1,
  });
  const source = Buffer.from("source-audio-bytes");
  const sourcePath = join(root, "source.mp3");
  await writeFile(sourcePath, source);
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.directories = {
    tools: join(root, "tools"),
    songs: join(root, "songs"),
    exports: join(root, "exports"),
    voices: join(root, "voices"),
  };
  const request: CoverRequest = {
    songId: "song-0000000000000001",
    outputKind: "clip",
    clipStartSec: 0,
    clipDurationSec: 1,
    voiceId: "source-passthrough",
    voiceMode: "source-passthrough",
    deliverToQQ: false,
  };
  const jobId = options.jobId ?? "job-00000001";
  const now = "2026-12-18T00:00:00.000Z";
  await repo.update((state) => {
    const job: JobRecord = {
      id: jobId,
      createdAt: now,
      updatedAt: now,
      status: "running",
      progress: 1,
      stage: { name: "running", label: "运行", progress: 1 },
      request: {
        ...structuredClone(request),
        execution: { backend: "external", configId: config.id },
      },
      execution: { backend: "external", configId: config.id },
      voiceId: request.voiceId,
      cancelRequested: false,
    };
    state.jobs.unshift(job);
  });
  return {
    root,
    access,
    repo,
    configs,
    config,
    controller,
    transport,
    source,
    sourcePath,
    settings,
    request,
    exportsDir: join(root, "exports"),
    workDir: join(root, "work"),
  };
}

function coverInput(
  f: Fixture,
  options: {
    jobId?: string;
    voice?: ExternalCoverExecutionInput["voice"];
  } = {},
): ExternalCoverExecutionInput {
  return {
    jobId: options.jobId ?? "job-00000001",
    configId: f.config.id,
    request: structuredClone(f.request),
    sourcePath: f.sourcePath,
    sourceName: "source.mp3",
    sourceMime: "audio/mpeg",
    sourceSha256: createHash("sha256").update(f.source).digest("hex"),
    sourceDurationSec: 1,
    selection: { kind: "clip", startSec: 0, durationSec: 1 },
    voice: options.voice ?? {
      kind: "source-passthrough",
      id: "source-passthrough",
      name: "原声伴唱",
      fingerprint: "a".repeat(64),
    },
    settings: f.settings,
    exportsDir: f.exportsDir,
    workDir: f.workDir,
    maxResultBytes: 4 * 1024 * 1024,
  };
}

function progress(
  signal = new AbortController().signal,
  isUserCancellation?: () => boolean,
): ExternalCoverProgress {
  return {
    signal,
    async stage() {},
    ...(isUserCancellation ? { isUserCancellation } : {}),
  };
}

function runningStatus(id = REMOTE_JOB_ID) {
  return {
    id,
    status: "running",
    progress: 45,
    stage: "convert",
  };
}

test("external cover uploads RVC assets, polls, verifies artifacts and publishes atomically", async (t) => {
  const f = await fixture(t);
  const wav = wavBuffer(1);
  const mp3 = Buffer.from("ID3-verified-mp3");
  f.transport.wavBytes = wav;
  f.transport.mp3Bytes = mp3;
  f.transport.statusResponses = [
    runningStatus(),
    {
      id: REMOTE_JOB_ID,
      status: "completed",
      progress: 100,
      wav: artifactDescriptor(wav, 1),
    },
  ];
  f.transport.mp3Headers = {
    "x-whale-size-bytes": String(mp3.byteLength),
    "x-whale-sha256": createHash("sha256").update(mp3).digest("hex"),
  };
  const model = Buffer.from("RVC-MODEL-BYTES");
  const index = Buffer.from("RVC-INDEX-BYTES");
  const modelPath = join(f.root, "voice.pth");
  const indexPath = join(f.root, "voice.index");
  await Promise.all([writeFile(modelPath, model), writeFile(indexPath, index)]);
  const modelSha = createHash("sha256").update(model).digest("hex");
  const indexSha = createHash("sha256").update(index).digest("hex");

  const result = await f.controller.runCover(
    coverInput(f, {
      voice: {
        kind: "rvc",
        id: "voice-1",
        name: "小雪鱼",
        modelPath,
        modelSha256: modelSha,
        indexPath,
        indexSha256: indexSha,
        fingerprint: "b".repeat(64),
      },
    }),
    progress(),
  );

  assert.equal(f.transport.postCalls.length, 1);
  const post = f.transport.postCalls[0]!;
  assert.equal(post.path, "/v1/cover-jobs");
  assert.equal(post.headers?.["Idempotency-Key"], "job-00000001");
  assert.deepEqual(
    post.parts.map((part) => part.name),
    ["request", "source", "model", "index"],
  );
  const requestPart = post.parts[0]!;
  assert.equal(requestPart.kind, "field");
  if (requestPart.kind === "field") {
    const sent = JSON.parse(requestPart.bytes.toString("utf8")) as {
      protocol: string;
      jobId: string;
      voice: { kind: string };
    };
    assert.equal(sent.protocol, "whale-song-engine/v1");
    assert.equal(sent.jobId, "job-00000001");
    assert.equal(sent.voice.kind, "rvc");
  }
  assert.deepEqual(f.transport.pollCalls, [
    `/v1/cover-jobs/${REMOTE_JOB_ID}`,
    `/v1/cover-jobs/${REMOTE_JOB_ID}`,
  ]);
  assert.deepEqual(f.transport.downloadCalls, [
    `/v1/cover-jobs/${REMOTE_JOB_ID}/wav`,
    `/v1/cover-jobs/${REMOTE_JOB_ID}/mp3`,
  ]);

  assert.deepEqual(await readFile(result.audio.wavPath), wav);
  assert.deepEqual(await readFile(result.audio.mp3Path!), mp3);
  assert.equal(result.audio.durationSec, 1);
  assert.equal(result.audio.wavSha256, artifactDescriptor(wav, 1).sha256);
  assert.equal(result.audio.mp3Sha256, artifactDescriptor(mp3).sha256);
  assert.equal(result.recipe.backend, "external");
  assert.equal(result.recipe.externalJobId, REMOTE_JOB_ID);
  assert.equal(result.recipe.exportMp3, true);
  await assert.rejects(stat(join(f.workDir, "external")));

  const saved = (await f.repo.read()).jobs.find(
    (job) => job.id === "job-00000001",
  );
  assert.equal(saved?.execution?.submitState, "submitted");
  assert.equal(saved?.execution?.externalJobId, REMOTE_JOB_ID);
  assert.equal(JSON.stringify(saved).includes(f.config.token!), false);
});

test("external cover with an engine-mounted builtin voice omits model/index uploads and sends mountedId", async (t) => {
  const f = await fixture(t);
  const wav = wavBuffer(1);
  f.transport.wavBytes = wav;
  f.transport.mp3Bytes = null;
  f.transport.statusResponses = [
    runningStatus(),
    {
      id: REMOTE_JOB_ID,
      status: "completed",
      progress: 100,
      wav: artifactDescriptor(wav, 1),
    },
  ];
  await f.controller.runCover(
    coverInput(f, {
      voice: {
        kind: "rvc",
        id: "builtin-dfy-yu01",
        name: "大肥鱼",
        modelPath: "",
        modelSha256: "c".repeat(64),
        indexPath: "",
        indexSha256: "d".repeat(64),
        mountedVoiceId: "dfy",
        fingerprint: "e".repeat(64),
      },
    }),
    progress(),
  );
  await f.repo.reload();
  const saved = (await f.repo.read()).jobs.find((job) => job.id === "job-00000001");
  assert.deepEqual(saved?.execution?.submittedVoice, { name: "大肥鱼", fingerprint: "e".repeat(64) });
  assert.equal(saved?.execution?.submittedClipStartSec, 0);
  assert.equal(f.transport.postCalls.length, 1);
  const post = f.transport.postCalls[0]!;
  assert.deepEqual(
    post.parts.map((part) => part.name),
    ["request", "source"],
  );
  const requestPart = post.parts[0]!;
  assert.equal(requestPart.kind, "field");
  if (requestPart.kind === "field") {
    const sent = JSON.parse(requestPart.bytes.toString("utf8")) as {
      voice: { kind: string; mountedId?: string; modelSha256?: string; indexSha256?: string };
    };
    assert.equal(sent.voice.kind, "rvc");
    assert.equal(sent.voice.mountedId, "dfy");
    assert.equal(sent.voice.modelSha256, "c".repeat(64));
    assert.equal(sent.voice.indexSha256, "d".repeat(64));
  }
});

test("external QQ file delivery does not apply WAV voice duration limits", async (t) => {
  const f = await fixture(t);
  const wav = wavBuffer(3);
  f.transport.wavBytes = wav;
  f.transport.mp3Bytes = null;
  f.transport.statusResponses = [
    {
      id: REMOTE_JOB_ID,
      status: "completed",
      progress: 100,
      wav: artifactDescriptor(wav, 3),
    },
  ];
  const input = coverInput(f);
  input.request = {
    ...input.request,
    outputKind: "full",
    clipStartSec: undefined,
    clipDurationSec: undefined,
    deliverToQQ: true,
    deliveryFormat: "file",
    qqTarget: {
      channel: "qq",
      account: "robot",
      peer: "direct:123456",
      sender: "123456",
      sessionId: "session-1",
    },
  };
  input.selection = { kind: "full" };
  input.sourceDurationSec = 3;
  input.settings = {
    ...input.settings,
    maxQQVoiceBytes: 100,
  };
  const result = await f.controller.runCover(input, progress());
  assert.equal(result.audio.durationSec, 3);
  assert.equal(result.audio.mp3Path, undefined);
});

test("a persisted remote job resumes without health probing or a second POST, and reuses an already published artifact", async (t) => {
  const f = await fixture(t);
  const remoteId = "remote-job-plus+1";
  const wav = wavBuffer(1);
  f.transport.wavBytes = wav;
  f.transport.mp3Bytes = null;
  f.transport.healthError = new ExternalEngineError("network");
  const completed = {
    id: remoteId,
    status: "completed",
    progress: 100,
    wav: artifactDescriptor(wav, 1),
  };
  f.transport.statusResponses = [completed, completed];
  await f.repo.update((state) => {
    const job = state.jobs.find((entry) => entry.id === "job-00000001")!;
    const execution = {
      backend: "external" as const,
      configId: f.config.id,
      submitState: "submitted" as const,
      externalJobId: remoteId,
    };
    job.execution = execution;
    job.request.execution = execution;
  });
  const input = { ...coverInput(f), externalJobId: remoteId };

  const first = await f.controller.runCover(input, progress());
  assert.equal(first.recipe.externalJobId, remoteId);
  assert.equal(f.transport.postCalls.length, 0);
  assert.equal(f.transport.healthCalls, 0);
  assert.deepEqual(f.transport.pollCalls, [
    "/v1/cover-jobs/remote-job-plus%2B1",
  ]);
  assert.equal(
    (await readFile(first.audio.wavPath)).byteLength,
    wav.byteLength,
  );

  const second = await f.controller.runCover(input, progress());
  assert.equal(second.audio.wavPath, first.audio.wavPath);
  assert.equal(second.audio.wavSha256, first.audio.wavSha256);
  assert.equal(f.transport.postCalls.length, 0);
  assert.equal(f.transport.healthCalls, 0);
  assert.deepEqual(f.transport.pollCalls, [
    "/v1/cover-jobs/remote-job-plus%2B1",
    "/v1/cover-jobs/remote-job-plus%2B1",
  ]);
});

test("transient poll failures retry with backoff and exhausted failures stay recoverable without another POST", async (t) => {
  const f = await fixture(t);
  const remoteId = "remote-transient-poll";
  const wav = wavBuffer(1);
  f.transport.wavBytes = wav;
  f.transport.mp3Bytes = null;
  const completed = {
    id: remoteId,
    status: "completed",
    progress: 100,
    wav: artifactDescriptor(wav, 1),
  };
  await f.repo.update((state) => {
    const job = state.jobs.find((entry) => entry.id === "job-00000001")!;
    const execution = {
      backend: "external" as const,
      configId: f.config.id,
      submitState: "submitted" as const,
      externalJobId: remoteId,
      resumeState: "poll" as const,
    };
    job.execution = execution;
    job.request.execution = execution;
  });
  const input = { ...coverInput(f), externalJobId: remoteId };

  f.transport.statusResponses = [
    new ExternalEngineError("network"),
    completed,
  ];
  await f.controller.runCover(input, progress());
  assert.equal(f.transport.postCalls.length, 0);
  assert.equal(f.transport.pollCalls.length, 2);
  assert.equal(
    (await f.repo.read()).jobs[0]?.execution?.resumeState,
    undefined,
  );

  // Exhaust the bounded transient retry window. The known remote ID remains
  // persisted and continues to reserve the external engine configuration.
  await f.repo.update((state) => {
    const job = state.jobs.find((entry) => entry.id === "job-00000001")!;
    job.execution!.resumeState = "poll";
    job.request.execution!.resumeState = "poll";
  });
  f.transport.statusResponses = [];
  const before = f.transport.pollCalls.length;
  await assert.rejects(
    f.controller.runCover(input, progress()),
    (error: unknown) =>
      error instanceof ExternalEngineError && error.code === "network",
  );
  assert.equal(f.transport.pollCalls.length - before, 5);
  await f.repo.update((state) => {
    state.jobs[0]!.status = "failed";
  });
  const pending = (await f.repo.read()).jobs[0]!;
  assert.equal(pending.execution?.externalJobId, remoteId);
  assert.equal(pending.execution?.resumeState, "poll");
  assert.equal((await f.controller.state()).busy, true);
  await assert.rejects(
    f.controller.save({ url: "http://localhost:9999/" }),
    (error: unknown) =>
      error instanceof ExternalEngineError && error.code === "config_busy",
  );

  f.transport.statusResponses = [completed];
  await f.controller.runCover(input, progress());
  const recovered = (await f.repo.read()).jobs[0]!;
  assert.equal(recovered.execution?.resumeState, undefined);
  assert.equal(f.transport.postCalls.length, 0);
});

test("transient download failures retry; exhausted download or publish failures retain recovery state", async (t) => {
  const f = await fixture(t, { jobId: "job-download-retry" });
  const remoteId = "remote-download-retry";
  const wav = wavBuffer(1);
  const mp3 = Buffer.from("ID3-retried-mp3");
  f.transport.wavBytes = wav;
  f.transport.mp3Bytes = mp3;
  const completed = {
    id: remoteId,
    status: "completed",
    progress: 100,
    wav: artifactDescriptor(wav, 1),
    mp3: artifactDescriptor(mp3),
  };
  await f.repo.update((state) => {
    const job = state.jobs.find((entry) => entry.id === "job-download-retry")!;
    const execution = {
      backend: "external" as const,
      configId: f.config.id,
      submitState: "submitted" as const,
      externalJobId: remoteId,
    };
    job.execution = execution;
    job.request.execution = execution;
  });
  const input = {
    ...coverInput(f, { jobId: "job-download-retry" }),
    externalJobId: remoteId,
  };
  f.transport.statusResponses = [completed];
  f.transport.wavDownloadErrors = [
    new ExternalEngineError("network"),
    new ExternalEngineError("request_timeout"),
  ];
  f.transport.mp3DownloadErrors = [new ExternalEngineError("network")];
  await f.controller.runCover(input, progress());
  assert.equal(f.transport.postCalls.length, 0);
  assert.deepEqual(f.transport.downloadCalls, [
    `/v1/cover-jobs/${remoteId}/wav`,
    `/v1/cover-jobs/${remoteId}/wav`,
    `/v1/cover-jobs/${remoteId}/wav`,
    `/v1/cover-jobs/${remoteId}/mp3`,
    `/v1/cover-jobs/${remoteId}/mp3`,
  ]);

  // Failure after the remote job completed remains attached to its exact ID.
  f.transport.statusResponses = [completed];
  f.transport.wavDownloadErrors = [
    new ExternalEngineError("network"),
    new ExternalEngineError("network"),
    new ExternalEngineError("network"),
    new ExternalEngineError("network"),
    new ExternalEngineError("network"),
  ];
  await assert.rejects(
    f.controller.runCover(input, progress()),
    (error: unknown) =>
      error instanceof ExternalEngineError && error.code === "network",
  );
  await f.repo.update((state) => {
    state.jobs.find((entry) => entry.id === "job-download-retry")!.status =
      "failed";
  });
  let pending = (await f.repo.read()).jobs.find(
    (entry) => entry.id === "job-download-retry",
  )!;
  assert.equal(pending.execution?.externalJobId, remoteId);
  assert.equal(pending.execution?.resumeState, "download");

  // A non-writable export destination leaves the validated remote task in
  // publish recovery instead of creating a new submission key.
  const blocked = join(f.root, "blocked-exports");
  await writeFile(blocked, "not a directory");
  await f.repo.update((state) => {
    const job = state.jobs.find((entry) => entry.id === "job-download-retry")!;
    job.execution!.resumeState = "download";
    job.request.execution!.resumeState = "download";
  });
  f.transport.statusResponses = [completed];
  await assert.rejects(
    f.controller.runCover(
      { ...input, exportsDir: blocked },
      progress(),
    ),
    (error: unknown) =>
      error instanceof ExternalEngineError && error.code === "export_failed",
  );
  pending = (await f.repo.read()).jobs.find(
    (entry) => entry.id === "job-download-retry",
  )!;
  assert.equal(pending.execution?.externalJobId, remoteId);
  assert.equal(pending.execution?.resumeState, "publish");

  f.transport.statusResponses = [completed];
  await f.controller.runCover(input, progress());
  pending = (await f.repo.read()).jobs.find(
    (entry) => entry.id === "job-download-retry",
  )!;
  assert.equal(pending.execution?.resumeState, undefined);
  assert.equal(f.transport.postCalls.length, 0);
});

test("definitive remote failure clears recovery ownership while unconfirmed cancellation keeps it", async (t) => {
  const failedFixture = await fixture(t, { jobId: "job-remote-failed" });
  const failedId = "remote-terminal-failed";
  const wav = wavBuffer(1);
  const failedStatus = {
    id: failedId,
    status: "failed",
    progress: 100,
    errorCode: "GPU_OOM",
  };
  await failedFixture.repo.update((state) => {
    const job = state.jobs.find((entry) => entry.id === "job-remote-failed")!;
    const execution = {
      backend: "external" as const,
      configId: failedFixture.config.id,
      submitState: "submitted" as const,
      externalJobId: failedId,
      resumeState: "poll" as const,
    };
    job.execution = execution;
    job.request.execution = execution;
  });
  failedFixture.transport.statusResponses = [failedStatus];
  failedFixture.transport.wavBytes = wav;
  await assert.rejects(
    failedFixture.controller.runCover(
      {
        ...coverInput(failedFixture, { jobId: "job-remote-failed" }),
        externalJobId: failedId,
      },
      progress(),
    ),
    (error: unknown) =>
      error instanceof ExternalEngineError && error.code === "job_failed",
  );
  assert.equal(
    (await failedFixture.repo.read()).jobs.find(
      (entry) => entry.id === "job-remote-failed",
    )?.execution?.resumeState,
    undefined,
  );
  await failedFixture.repo.update((state) => {
    state.jobs.find((entry) => entry.id === "job-remote-failed")!.status =
      "failed";
  });
  assert.equal((await failedFixture.controller.state()).busy, false);

  const cancelFixture = await fixture(t, {
    jobId: "job-cancel-unconfirmed",
    pollIntervalMs: 500,
  });
  cancelFixture.transport.statusResponses = [runningStatus()];
  cancelFixture.transport.deleteError = new ExternalEngineError("network");
  const abort = new AbortController();
  setTimeout(() => abort.abort(), 20);
  await assert.rejects(
    cancelFixture.controller.runCover(
      coverInput(cancelFixture, { jobId: "job-cancel-unconfirmed" }),
      progress(abort.signal, () => true),
    ),
    (error: unknown) =>
      error instanceof ExternalEngineError &&
      error.code === "cancel_unconfirmed",
  );
  await cancelFixture.repo.update((state) => {
    state.jobs.find((entry) => entry.id === "job-cancel-unconfirmed")!.status =
      "failed";
  });
  const pendingCancel = (await cancelFixture.repo.read()).jobs.find(
    (entry) => entry.id === "job-cancel-unconfirmed",
  )!;
  assert.equal(pendingCancel.execution?.externalJobId, REMOTE_JOB_ID);
  assert.equal(pendingCancel.execution?.resumeState, "poll");
  assert.equal((await cancelFixture.controller.state()).busy, true);

  cancelFixture.transport.deleteError = undefined;
  await cancelFixture.controller.cancelCover(
    { configId: cancelFixture.config.id, externalJobId: REMOTE_JOB_ID },
    new AbortController().signal,
  );
  assert.equal(cancelFixture.transport.deleteCalls.length, 2);
});

test("passthrough external covers never upload a model and enforce result descriptors", async (t) => {
  const f = await fixture(t);
  const wav = wavBuffer(1);
  const mp3 = Buffer.from("ID3-passthrough");
  f.transport.wavBytes = wav;
  f.transport.mp3Bytes = mp3;
  f.transport.statusResponses = [
    {
      id: REMOTE_JOB_ID,
      status: "completed",
      progress: 100,
      wav: artifactDescriptor(wav, 1),
      mp3: artifactDescriptor(mp3),
    },
  ];
  await f.controller.runCover(coverInput(f), progress());
  assert.deepEqual(
    f.transport.postCalls[0]!.parts.map((part) => part.name),
    ["request", "source"],
  );

  const cases: Array<{
    name: string;
    arrange: () => { expected: string; targetJob: string };
  }> = [
    {
      name: "missing mp3 descriptor",
      arrange: () => {
        f.transport.wavBytes = wav;
        f.transport.mp3Bytes = mp3;
        f.transport.mp3Headers = {};
        f.transport.statusResponses = [
          {
            id: REMOTE_JOB_ID,
            status: "completed",
            progress: 100,
            wav: artifactDescriptor(wav, 1),
          },
        ];
        return { expected: "artifact_missing", targetJob: "job-missing-mp3" };
      },
    },
    {
      name: "mp3 hash mismatch",
      arrange: () => {
        f.transport.wavBytes = wav;
        f.transport.mp3Bytes = mp3;
        f.transport.statusResponses = [
          {
            id: REMOTE_JOB_ID,
            status: "completed",
            progress: 100,
            wav: artifactDescriptor(wav, 1),
            mp3: { sizeBytes: mp3.byteLength, sha256: "0".repeat(64) },
          },
        ];
        return { expected: "artifact_hash_mismatch", targetJob: "job-bad-hash" };
      },
    },
    {
      name: "mp3 size mismatch",
      arrange: () => {
        f.transport.wavBytes = wav;
        f.transport.mp3Bytes = mp3;
        f.transport.statusResponses = [
          {
            id: REMOTE_JOB_ID,
            status: "completed",
            progress: 100,
            wav: artifactDescriptor(wav, 1),
            mp3: { ...artifactDescriptor(mp3), sizeBytes: mp3.byteLength + 1 },
          },
        ];
        return { expected: "artifact_size_mismatch", targetJob: "job-bad-size" };
      },
    },
    {
      name: "invalid WAV header",
      arrange: () => {
        const invalid = Buffer.from("not a wave file");
        f.transport.wavBytes = invalid;
        f.transport.statusResponses = [
          {
            id: REMOTE_JOB_ID,
            status: "completed",
            progress: 100,
            wav: artifactDescriptor(invalid, 1),
            mp3: artifactDescriptor(mp3),
          },
        ];
        return { expected: "artifact_wav_invalid", targetJob: "job-bad-wav" };
      },
    },
    {
      name: "WAV duration mismatch",
      arrange: () => {
        f.transport.wavBytes = wav;
        f.transport.statusResponses = [
          {
            id: REMOTE_JOB_ID,
            status: "completed",
            progress: 100,
            wav: artifactDescriptor(wav, 2),
            mp3: artifactDescriptor(mp3),
          },
        ];
        return {
          expected: "artifact_duration_mismatch",
          targetJob: "job-bad-duration",
        };
      },
    },
  ];

  for (const [index, entry] of cases.entries()) {
    const arranged = entry.arrange();
    const jobId = arranged.targetJob.padEnd(12, "x").slice(0, 12);
    const now = "2026-12-18T00:00:01.000Z";
    await f.repo.update((state) => {
      state.jobs.unshift({
        id: jobId,
        createdAt: now,
        updatedAt: now,
        status: "running",
        progress: 1,
        stage: { name: "running", label: "运行", progress: 1 },
        request: {
          ...structuredClone(f.request),
          execution: { backend: "external", configId: f.config.id },
        },
        execution: { backend: "external", configId: f.config.id },
        voiceId: f.request.voiceId,
        cancelRequested: false,
      });
    });
    await assert.rejects(
      f.controller.runCover(
        coverInput(f, { jobId }),
        progress(),
      ),
      (error: unknown) =>
        error instanceof ExternalEngineError && error.code === arranged.expected,
      `${index}: ${entry.name}`,
    );
    await assert.rejects(stat(join(f.exportsDir, jobId)));
    await assert.rejects(stat(join(f.workDir, "external")));
  }
});

test("user cancellation deletes the remote job while host stop does not", async (t) => {
  for (const user of [true, false]) {
    const f = await fixture(t, {
      jobId: user ? "job-user-cancel" : "job-host-stop",
      pollIntervalMs: 500,
    });
    const controller = f.controller;
    const abort = new AbortController();
    let userCancelled = false;
    f.transport.statusResponses = [runningStatus(), runningStatus()];
    setTimeout(() => {
      userCancelled = user;
      abort.abort();
    }, 25);
    const run = controller.runCover(
      coverInput(f, {
        jobId: user ? "job-user-cancel" : "job-host-stop",
      }),
      progress(abort.signal, () => userCancelled),
    );
    await assert.rejects(
      run,
      (error: unknown) =>
        error instanceof ExternalEngineError &&
        error.code === "request_cancelled",
    );
    assert.deepEqual(
      f.transport.deleteCalls,
      user ? [`/v1/cover-jobs/${REMOTE_JOB_ID}`] : [],
    );
    assert.equal(f.transport.downloadCalls.length, 0);
    const job = (await f.repo.read()).jobs.find(
      (entry) => entry.id === (user ? "job-user-cancel" : "job-host-stop"),
    );
    assert.equal(job?.execution?.submitState, "submitted");
    assert.equal(job?.execution?.externalJobId, REMOTE_JOB_ID);
  }
});

test("lost submission response is persisted as uncertain and is never retried automatically", async (t) => {
  const f = await fixture(t);
  f.transport.submitError = new ExternalEngineError("network", {
    submissionUncertain: true,
  });
  await assert.rejects(
    f.controller.runCover(coverInput(f), progress()),
    (error: unknown) =>
      error instanceof ExternalEngineError && error.code === "network",
  );
  assert.equal(f.transport.postCalls.length, 1);
  assert.equal(f.transport.pollCalls.length, 0);
  const job = (await f.repo.read()).jobs.find(
    (entry) => entry.id === "job-00000001",
  );
  assert.equal(job?.execution?.submitState, "uncertain");
  assert.equal(job?.execution?.externalJobId, undefined);
  assert.equal(job?.request.execution?.submitState, "uncertain");
});

test("cancelling an in-flight submission keeps it uncertain instead of claiming it was cancelled", async (t) => {
  const f = await fixture(t);
  let startedResolve: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    startedResolve = resolve;
  });
  f.transport.postHook = async (signal) => {
    startedResolve?.();
    await new Promise<void>((_resolve, reject) => {
      const fail = () =>
        reject(new ExternalEngineError("request_cancelled"));
      if (signal?.aborted) {
        fail();
        return;
      }
      signal?.addEventListener("abort", fail, { once: true });
    });
  };
  const abort = new AbortController();
  const running = f.controller.runCover(
    coverInput(f),
    progress(abort.signal, () => true),
  );
  await started;
  abort.abort();
  await assert.rejects(
    running,
    (error: unknown) =>
      error instanceof ExternalEngineError &&
      error.code === "submission_uncertain" &&
      error.submissionUncertain === true,
  );
  assert.equal(f.transport.postCalls.length, 1);
  assert.equal(f.transport.pollCalls.length, 0);
  assert.equal(f.transport.deleteCalls.length, 0);
  const job = (await f.repo.read()).jobs.find(
    (entry) => entry.id === "job-00000001",
  );
  assert.equal(job?.execution?.submitState, "uncertain");
  assert.equal(job?.execution?.externalJobId, undefined);
  assert.equal(job?.request.execution?.submitState, "uncertain");
});

test("mountedVoices queries /v1/voices and validates protocol entries", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "whale-song-mounted-voices-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const access = new MemoryConfigAccess();
  const repo = new StateRepository(access);
  await repo.read();
  const configs = new ExternalEngineConfigRepository(access);
  await configs.save({ url: "http://127.0.0.1:8787/", token: "secret" });
  const transport = new FakeExternalTransport();
  const modelSha = "1".repeat(64);
  const indexSha = "2".repeat(64);
  transport.voicesValue = {
    protocol: "whale-song-engine/v1",
    voices: [
      {
        id: "dfy",
        name: "dfy",
        model: { filename: "yu01.pth", sizeBytes: 55_193_472, sha256: modelSha },
        index: {
          filename: "yu01.index",
          sizeBytes: 111_206_619,
          sha256: indexSha,
        },
      },
    ],
  };
  const controller = new ExternalEngineController({
    repo,
    configs,
    transport,
    logger: silentLogger,
  });
  const voices = await controller.mountedVoices();
  assert.deepEqual(voices, [
    {
      id: "dfy",
      name: "dfy",
      model: { filename: "yu01.pth", sizeBytes: 55_193_472, sha256: modelSha },
      index: { filename: "yu01.index", sizeBytes: 111_206_619, sha256: indexSha },
    },
  ]);
  transport.voicesValue = {
    voices: [
      {
        id: "../escape",
        model: { filename: "model.pth", sizeBytes: 1, sha256: modelSha },
      },
    ],
  };
  await assert.rejects(
    controller.mountedVoices(),
    (error: unknown) =>
      error instanceof ExternalEngineError && error.code === "protocol_invalid",
  );
  transport.voicesError = new ExternalEngineError("network");
  await assert.rejects(controller.mountedVoices(), /network|外部引擎/);
});

test("configuration status derives backend ownership, stays redacted, and blocks mutation while busy", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "whale-song-config-state-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const access = new MemoryConfigAccess();
  const repo = new StateRepository(access);
  await repo.read();
  const transport = new FakeExternalTransport();
  const logged: unknown[][] = [];
  const controller = new ExternalEngineController({
    repo,
    configAccess: access,
    transport,
    logger: {
      ...silentLogger,
      warn: (...args: unknown[]) => logged.push(args),
    },
    cacheTtlMs: -1,
  });

  transport.healthError = new Error("server echoed controller-secret-token");
  const failed = await controller.save({
    url: "https://engine.example.com/",
    token: "controller-secret-token",
  });
  assert.equal(failed.configured, true);
  assert.equal(failed.effectiveBackend, "external");
  assert.equal(failed.readyForCover, false);
  assert.equal(failed.status, "error");
  assert.equal(JSON.stringify(failed).includes("controller-secret-token"), false);
  assert.equal(
    logged.some((args) =>
      JSON.stringify(args).includes("controller-secret-token"),
    ),
    false,
  );
  assert.equal(failed.displayUrl, "https://engine.example.com");

  transport.healthError = undefined;
  const tested = await controller.test();
  assert.equal(tested.effectiveBackend, "external");
  assert.equal(tested.readyForCover, true);
  assert.equal(tested.status, "ready");

  const savedConfig = await new ExternalEngineConfigRepository(access).read();
  assert.ok(savedConfig);
  await repo.update((state) => {
    state.jobs.push({
      id: "job-active-external",
      createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-18T00:00:00.000Z",
      status: "running",
      progress: 10,
      stage: { name: "running", label: "运行", progress: 10 },
      request: {
        outputKind: "full",
        voiceId: "source-passthrough",
        deliverToQQ: false,
        execution: { backend: "external", configId: savedConfig.id },
      },
      execution: { backend: "external", configId: savedConfig.id },
      voiceId: "source-passthrough",
      cancelRequested: false,
    });
  });
  await assert.rejects(
    controller.save({ url: "http://localhost:9999/" }),
    (error: unknown) =>
      error instanceof ExternalEngineError && error.code === "config_busy",
  );
  await assert.rejects(
    controller.clear(),
    (error: unknown) =>
      error instanceof ExternalEngineError && error.code === "config_busy",
  );
  assert.deepEqual(
    await new ExternalEngineConfigRepository(access).read(),
    savedConfig,
  );

  await repo.update((state) => {
    const job = state.jobs.find((entry) => entry.id === "job-active-external")!;
    const execution = {
      backend: "external" as const,
      configId: savedConfig.id,
      submitState: "uncertain" as const,
    };
    job.status = "failed";
    job.error = {
      code: "external_submission_uncertain",
      message: "提交结果未知",
      retryable: false,
    };
    job.execution = execution;
    job.request.execution = execution;
  });
  const unknown = await controller.state();
  assert.equal(unknown.status, "error");
  assert.equal(unknown.readyForCover, false);
  assert.equal(unknown.reasonCode, "submission_uncertain");
  assert.equal(unknown.busy, true);
  assert.equal(unknown.capabilities.cover, false);
  await assert.rejects(
    controller.clear(),
    (error: unknown) =>
      error instanceof ExternalEngineError && error.code === "config_busy",
  );

  await access.save("external-engine.json", "damaged-config");
  const damaged = await controller.test();
  assert.equal(damaged.configured, true);
  assert.equal(damaged.effectiveBackend, "external");
  assert.equal(damaged.readyForCover, false);
  assert.equal(damaged.reasonCode, "config_invalid");
  await assert.rejects(controller.route());
});

test("a ready health response controlling a non-cover capability is rejected", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "whale-song-unsupported-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const access = new MemoryConfigAccess();
  const repo = new StateRepository(access);
  await repo.read();
  const transport = new FakeExternalTransport();
  transport.healthValue = {
    ...READY_HEALTH,
    capabilities: { cover: false, training: false },
  };
  const controller = new ExternalEngineController({
    repo,
    configAccess: access,
    transport,
  });
  const state = await controller.save({ url: "http://localhost:8787/" });
  assert.equal(state.status, "error");
  assert.equal(state.reasonCode, "unsupported");
  assert.equal(state.effectiveBackend, "external");
  assert.equal(state.readyForCover, false);
  assert.equal(state.capabilities.cover, false);
});

test("legacy external harmony capability does not silently send whole vocals for a lead-only request",async t=>{
  const f=await fixture(t);
  f.transport.healthValue={
    protocol:"whale-song-engine/v1",status:"ready",version:"1.0.0",
    capabilities:{cover:true,training:false,harmony:true},limits:{maxUploadBytes:8*1024*1024},
  };
  const input=coverInput(f,{voice:{kind:"rvc",id:"fixture-voice",name:"Fixture",modelPath:join(f.root,"dummy-model.pth"),
    modelSha256:"e".repeat(64),fingerprint:"e".repeat(64)}});
  input.request={...input.request,keepHarmony:true,autoHarmony:true};
  await assert.rejects(f.controller.runCover(input,progress()),{code:"harmony_unverified"});
  assert.equal(f.transport.postCalls.length,0,"no original or model was uploaded");
});

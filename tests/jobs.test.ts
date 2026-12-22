/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MemoryConfigAccess, StateRepository } from "../src/core/store.ts";
import type { CoverRequest, DeliveryState, TrackRecord } from "../src/core/model.ts";
import {
  JobError,
  JobQueue,
  type CoverWorker,
  type QQPublisher,
} from "../src/jobs/queue.ts";

const logger = {
  log() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
};

function target() {
  return {
    channel: "qq" as const,
    account: "robot",
    peer: "direct:123456",
    sender: "123456",
    sessionId: "session-123",
    personaId: "persona-1",
  };
}

function request(deliver = true): CoverRequest {
  return {
    songQuery: "夜航",
    outputKind: "voice",
    clipDurationSec: 30,
    voiceId: "source-passthrough",
    voiceMode: "source-passthrough",
    deliverToQQ: deliver,
    ...(deliver ? { qqTarget: target() } : {}),
  };
}

function track(id = "track-0000000000000001"): TrackRecord {
  const now = new Date().toISOString();
  const sha = "a".repeat(64);
  return {
    id,
    title: "夜航",
    artist: "",
    songId: "song-1",
    voiceId: "source-passthrough",
    voiceName: "原声伴唱",
    outputKind: "voice",
    rangeStartSec: 0,
    rangeDurationSec: 30,
    durationSec: 30,
    format: "wav",
    mimeType: "audio/wav",
    sizeBytes: 1024,
    sha256: sha,
    createdAt: now,
    filePath: "C:\\unused\\track.wav",
    recipe: { pipeline: "test" },
    delivery: {
      state: "not_requested",
      actionId: "none",
      fileSha256: sha,
      updatedAt: now,
    },
  };
}

function fileTrack(id = "track-0000000000000001"): TrackRecord {
  const value = track(id);
  value.outputKind = "full";
  value.mp3Path = "C:\\unused\\track.mp3";
  value.mp3SizeBytes = 2048;
  value.mp3Sha256 = "b".repeat(64);
  return value;
}

async function persistentFileTrack(
  id = "track-0000000000000001",
  bytes = Buffer.from("ID3-persistent-test-mp3"),
): Promise<{ root: string; track: TrackRecord }> {
  const root = await mkdtemp(join(tmpdir(), "whale-song-jobs-file-"));
  const mp3Path = join(root, "track.mp3");
  await writeFile(mp3Path, bytes);
  const value = fileTrack(id);
  value.mp3Path = mp3Path;
  value.mp3SizeBytes = bytes.length;
  value.mp3Sha256 = createHash("sha256").update(bytes).digest("hex");
  return { root, track: value };
}

async function waitFor(
  check: () => boolean | Promise<boolean>,
  timeout = 2000,
): Promise<void> {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > timeout) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("a QQ cover job persists, runs serially, sends once and records delivery", async () => {
  const repo = new StateRepository(new MemoryConfigAccess());
  let sends = 0;
  let experiences = 0;
  const worker: CoverWorker = {
    async run(_job, progress) {
      await progress.stage("separating", "分离人声", 40);
      return { track: track() };
    },
  };
  const publisher: QQPublisher = {
    async sendJobResult(_job, _track, delivery, signal) {
      assert.equal(delivery.state, "submitting");
      assert.equal(signal.aborted, false);
      sends += 1;
      return { state: "sent", messageId: "qq-message-1" };
    },
  };
  const queue = new JobQueue({
    repo,
    worker,
    publisher,
    experiences: {
      async record() {
        experiences += 1;
      },
    },
    logger,
    lifetime: new AbortController().signal,
  });
  await queue.recover();
  const created = await queue.enqueue(request());
  queue.start();
  // Poll through the public repository rather than queue internals.
  const start = Date.now();
  let state = await repo.read();
  while (state.jobs[0]?.status !== "delivered" && Date.now() - start < 2000) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    state = await repo.read();
  }
  const job = state.jobs.find((entry) => entry.id === created.id);
  assert.equal(job?.status, "delivered");
  assert.equal(job?.delivery?.messageId, "qq-message-1");
  assert.equal(sends, 1);
  assert.equal(experiences, 1);
  assert.equal(state.tracks[0]?.delivery.state, "sent");
  queue.stop();
});

test("an uncertain QQ result stays blocked from automatic retry", async () => {
  const repo = new StateRepository(new MemoryConfigAccess());
  let sends = 0;
  const queue = new JobQueue({
    repo,
    worker: { async run() { return { track: track() }; } },
    publisher: {
      async sendJobResult() {
        sends += 1;
        return { state: "uncertain", error: "timeout after submit" };
      },
    },
    logger,
    lifetime: new AbortController().signal,
  });
  await queue.enqueue(request());
  queue.start();
  const start = Date.now();
  let state = await repo.read();
  while (state.jobs[0]?.delivery?.state !== "uncertain" && Date.now() - start < 2000) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    state = await repo.read();
  }
  assert.equal(state.jobs[0]?.delivery?.state, "uncertain");
  await assert.rejects(queue.retryDelivery(state.jobs[0]!.id), /结果未知/);
  assert.equal(sends, 1);
  queue.stop();
});

test("an uncertain voice result also blocks switching to file delivery", async () => {
  const repo = new StateRepository(new MemoryConfigAccess());
  let sends = 0;
  const queue = new JobQueue({
    repo,
    worker: { async run() { return { track: fileTrack() }; } },
    publisher: {
      async sendJobResult() {
        sends += 1;
        return { state: "uncertain", error: "timeout after submit" };
      },
    },
    logger,
    lifetime: new AbortController().signal,
  });
  const created = await queue.enqueue(request());
  queue.start();
  await waitFor(
    async () => (await repo.read()).jobs[0]?.deliveries?.voice?.state === "uncertain",
  );
  await assert.rejects(queue.retryDelivery(created.id, "file"), /结果未知/);
  assert.equal(sends, 1);
  queue.stop();
});

test("an explicit manual resend marks only the retry call as safe to replay", async () => {
  const repo = new StateRepository(new MemoryConfigAccess());
  const retryFlags: Array<boolean | undefined> = [];
  const queue = new JobQueue({
    repo,
    worker: { async run() { return { track: track() }; } },
    publisher: {
      async sendJobResult(_job, _track, _delivery, _signal, options) {
        retryFlags.push(options?.retry);
        return retryFlags.length === 1
          ? { state: "not_sent", error: "platform explicitly failed before send" }
          : { state: "sent", messageId: "qq-retry" };
      },
    },
    logger,
    lifetime: new AbortController().signal,
  });
  const created = await queue.enqueue(request());
  queue.start();
  await waitFor(async () => (await repo.read()).jobs[0]?.delivery?.state === "not_sent");
  const retried = await queue.retryDelivery(created.id);
  assert.equal(retried.status, "delivered");
  assert.equal(retried.delivery?.state, "sent");
  assert.deepEqual(retryFlags, [false, true]);
  queue.stop();
});

test("a media receipt is persisted before the notice stage and its independent receipt is saved", async (t) => {
  const repo = new StateRepository(new MemoryConfigAccess());
  let duringNotice: Awaited<ReturnType<StateRepository["read"]>> | undefined;
  let noticeCalls = 0;
  const queue = new JobQueue({
    repo,
    worker: { async run() { return { track: track() }; } },
    publisher: {
      async sendJobResult() {
        return { state: "sent", messageId: "media-1" };
      },
      async notifyDelivery() {
        noticeCalls += 1;
        duringNotice = await repo.read();
        return { state: "sent", messageId: "notice-1" };
      },
    },
    logger,
    lifetime: new AbortController().signal,
  });
  t.after(() => queue.stop());
  const created = await queue.enqueue(request());
  queue.start();
  await waitFor(
    async () =>
      (await repo.read()).jobs.find((entry) => entry.id === created.id)
        ?.delivery?.notice?.state === "sent",
  );
  const savedDuringNotice = duringNotice?.jobs.find(
    (entry) => entry.id === created.id,
  );
  assert.equal(noticeCalls, 1);
  assert.equal(savedDuringNotice?.status, "delivered");
  assert.equal(savedDuringNotice?.delivery?.state, "sent");
  assert.equal(savedDuringNotice?.delivery?.messageId, "media-1");
  assert.equal(savedDuringNotice?.delivery?.notice?.state, "uncertain");
  const state = await repo.read();
  const job = state.jobs.find((entry) => entry.id === created.id)!;
  assert.equal(job.delivery?.messageId, "media-1");
  assert.deepEqual(job.delivery?.notice, {
    state: "sent",
    messageId: "notice-1",
  });
  assert.deepEqual(state.tracks[0]?.delivery?.notice, {
    state: "sent",
    messageId: "notice-1",
  });
});

test("a stuck notice times out without changing a confirmed media receipt", async (t) => {
  const repo = new StateRepository(new MemoryConfigAccess());
  let noticeStarted = false;
  let recorded = 0;
  const queue = new JobQueue({
    repo,
    worker: { async run() { return { track: track() }; } },
    publisher: {
      async sendJobResult() {
        return { state: "sent", messageId: "media-timeout-safe" };
      },
      notifyDelivery() {
        noticeStarted = true;
        return new Promise(() => undefined);
      },
    },
    experiences: {
      async record() {
        recorded += 1;
      },
    },
    noticeTimeoutMs: 40,
    logger,
    lifetime: new AbortController().signal,
  });
  t.after(() => queue.stop());
  const created = await queue.enqueue(request());
  queue.start();
  await waitFor(() => noticeStarted && recorded === 1);
  const state = await repo.read();
  const job = state.jobs.find((entry) => entry.id === created.id)!;
  assert.equal(job.status, "delivered");
  assert.equal(job.delivery?.state, "sent");
  assert.equal(job.delivery?.messageId, "media-timeout-safe");
  assert.deepEqual(job.delivery?.notice, { state: "uncertain" });
  assert.equal(state.tracks[0]?.delivery?.state, "sent");
  assert.deepEqual(state.tracks[0]?.delivery?.notice, { state: "uncertain" });
});

test("a media send timeout remains uncertain and cannot retry or switch format", async (t) => {
  const repo = new StateRepository(new MemoryConfigAccess());
  const { root, track: mp3Track } = await persistentFileTrack();
  t.after(() => rm(root, { recursive: true, force: true }));
  await repo.update((state) => {
    state.settings.directories.exports = root;
  });
  let sends = 0;
  const queue = new JobQueue({
    repo,
    worker: { async run() { return { track: structuredClone(mp3Track) }; } },
    publisher: {
      sendJobResult() {
        sends += 1;
        return new Promise(() => undefined);
      },
    },
    deliveryTimeoutMs: 40,
    logger,
    lifetime: new AbortController().signal,
  });
  t.after(() => queue.stop());
  const created = await queue.enqueue(request());
  queue.start();
  await waitFor(
    async () =>
      (await repo.read()).jobs.find((entry) => entry.id === created.id)
        ?.delivery?.state === "uncertain",
  );
  const job = (await repo.read()).jobs.find((entry) => entry.id === created.id)!;
  assert.match(job.delivery?.error ?? "", /超时|结果未知/);
  await assert.rejects(queue.retryDelivery(created.id), /结果未知/);
  await assert.rejects(queue.retryDelivery(created.id, "file"), /结果未知/);
  assert.equal(sends, 1);
});

test("cancelling an in-flight media send still records a non-retryable uncertain receipt", async (t) => {
  const repo = new StateRepository(new MemoryConfigAccess());
  let started = false;
  const queue = new JobQueue({
    repo,
    worker: { async run() { return { track: track() }; } },
    publisher: {
      sendJobResult() {
        started = true;
        return new Promise(() => undefined);
      },
    },
    deliveryTimeoutMs: 5_000,
    logger,
    lifetime: new AbortController().signal,
  });
  t.after(() => queue.stop());
  const created = await queue.enqueue(request());
  queue.start();
  await waitFor(async () => {
    const job = (await repo.read()).jobs.find(
      (entry) => entry.id === created.id,
    );
    return started && job?.delivery?.state === "submitting";
  });
  await queue.cancel(created.id);
  await waitFor(
    async () =>
      (await repo.read()).jobs.find((entry) => entry.id === created.id)
        ?.delivery?.state === "uncertain",
  );
  const job = (await repo.read()).jobs.find((entry) => entry.id === created.id)!;
  assert.equal(job.delivery?.state, "uncertain");
  assert.match(job.delivery?.error ?? "", /取消|结果未知/);
  await assert.rejects(queue.retryDelivery(created.id), /结果未知/);
});

test("automatic file delivery validates the trusted export root before submitting", async (t) => {
  const repo = new StateRepository(new MemoryConfigAccess());
  const { root: sourceRoot, track: mp3Track } = await persistentFileTrack();
  const exportRoot = await mkdtemp(
    join(tmpdir(), "whale-song-untrusted-exports-"),
  );
  t.after(async () => {
    await Promise.all([
      rm(sourceRoot, { recursive: true, force: true }),
      rm(exportRoot, { recursive: true, force: true }),
    ]);
  });
  await repo.update((state) => {
    state.settings.directories.exports = exportRoot;
  });
  let sends = 0;
  const queue = new JobQueue({
    repo,
    worker: { async run() { return { track: structuredClone(mp3Track) }; } },
    publisher: {
      async sendJobResult() {
        sends += 1;
        return { state: "sent", messageId: "must-not-send" };
      },
    },
    logger,
    lifetime: new AbortController().signal,
  });
  t.after(() => queue.stop());
  const created = await queue.enqueue({
    ...request(),
    outputKind: "full",
    deliveryFormat: "file",
  });
  queue.start();
  await waitFor(
    async () =>
      (await repo.read()).jobs.find((entry) => entry.id === created.id)
        ?.status === "failed",
  );
  const job = (await repo.read()).jobs.find((entry) => entry.id === created.id)!;
  assert.equal(sends, 0);
  assert.equal(job.error?.code, "file");
  assert.match(job.error?.message ?? "", /受信任的成品导出目录/);
  assert.equal((job.error?.message ?? "").includes(sourceRoot), false);
  assert.equal((job.error?.message ?? "").includes(exportRoot), false);
});

test("retry-delivery rejects an MP3 outside the trusted export root before publisher work", async (t) => {
  const repo = new StateRepository(new MemoryConfigAccess());
  const { root: sourceRoot, track: mp3Track } = await persistentFileTrack();
  const exportRoot = await mkdtemp(
    join(tmpdir(), "whale-song-retry-exports-"),
  );
  t.after(async () => {
    await Promise.all([
      rm(sourceRoot, { recursive: true, force: true }),
      rm(exportRoot, { recursive: true, force: true }),
    ]);
  });
  await repo.update((state) => {
    state.settings.directories.exports = exportRoot;
  });
  let sends = 0;
  const queue = new JobQueue({
    repo,
    worker: { async run() { return { track: structuredClone(mp3Track) }; } },
    publisher: {
      async sendJobResult() {
        sends += 1;
        return { state: "sent", messageId: "voice-only" };
      },
    },
    logger,
    lifetime: new AbortController().signal,
  });
  t.after(() => queue.stop());
  const created = await queue.enqueue(request());
  queue.start();
  await waitFor(
    async () =>
      (await repo.read()).jobs.find((entry) => entry.id === created.id)
        ?.deliveries?.voice?.state === "sent",
  );
  await assert.rejects(
    queue.retryDelivery(created.id, "file"),
    /受信任的成品导出目录/,
  );
  assert.equal(sends, 1);
});

test("automatic file delivery persists MP3 metadata and uses the initial file action", async (t) => {
  const repo = new StateRepository(new MemoryConfigAccess());
  const { root, track: mp3Track } = await persistentFileTrack();
  t.after(() => rm(root, { recursive: true, force: true }));
  await repo.update((state) => {
    state.settings.directories.exports = root;
  });
  let observed: DeliveryState | undefined;
  const queue = new JobQueue({
    repo,
    worker: {
      async run() {
        return { track: structuredClone(mp3Track) };
      },
    },
    publisher: {
      async sendJobResult(_job, _track, delivery) {
        observed = structuredClone(delivery);
        return { state: "sent", messageId: "file-message-1" };
      },
    },
    logger,
    lifetime: new AbortController().signal,
  });
  const created = await queue.enqueue({
    ...request(),
    outputKind: "full",
    deliveryFormat: "file",
  });
  queue.start();
  await waitFor(
    async () =>
      (await repo.read()).jobs[0]?.deliveries?.file?.state === "sent",
  );
  const state = await repo.read();
  const job = state.jobs.find((entry) => entry.id === created.id)!;
  const savedTrack = state.tracks[0]!;
  assert.equal(job.request.deliveryFormat, "file");
  assert.equal(observed?.format, "file");
  assert.equal(observed?.actionId, `whale-song:${created.id}:file`);
  assert.equal(observed?.attempt, 0);
  assert.equal(observed?.fileSha256, mp3Track.mp3Sha256);
  assert.equal(observed?.fileSizeBytes, mp3Track.mp3SizeBytes);
  assert.equal(job.deliveries?.file?.messageId, "file-message-1");
  assert.equal(job.delivery?.format, "file");
  assert.equal(savedTrack.mp3SizeBytes, mp3Track.mp3SizeBytes);
  assert.equal(savedTrack.mp3Sha256, mp3Track.mp3Sha256);
  assert.equal(savedTrack.deliveries?.file?.state, "sent");
  queue.stop();
});

test("a confirmed voice delivery does not block a separate initial MP3 delivery", async (t) => {
  const repo = new StateRepository(new MemoryConfigAccess());
  const { root, track: mp3Track } = await persistentFileTrack();
  t.after(() => rm(root, { recursive: true, force: true }));
  await repo.update((state) => {
    state.settings.directories.exports = root;
  });
  const calls: Array<{ format?: string; actionId: string }> = [];
  const queue = new JobQueue({
    repo,
    worker: { async run() { return { track: structuredClone(mp3Track) }; } },
    publisher: {
      async sendJobResult(_job, _track, delivery) {
        calls.push({ format: delivery.format, actionId: delivery.actionId });
        return {
          state: "sent",
          messageId: delivery.format === "file" ? "file-message" : "voice-message",
        };
      },
    },
    logger,
    lifetime: new AbortController().signal,
  });
  const created = await queue.enqueue(request());
  queue.start();
  await waitFor(
    async () => (await repo.read()).jobs[0]?.deliveries?.voice?.state === "sent",
  );
  const sentFile = await queue.retryDelivery(created.id, "file");
  assert.equal(sentFile.delivery?.format, "file");
  assert.equal(sentFile.delivery?.state, "sent");
  assert.deepEqual(
    calls.map((call) => call.format),
    ["voice", "file"],
  );
  assert.deepEqual(
    calls.map((call) => call.actionId),
    [`whale-song:${created.id}:voice`, `whale-song:${created.id}:file`],
  );
  const state = await repo.read();
  assert.equal(state.jobs[0]?.deliveries?.voice?.state, "sent");
  assert.equal(state.jobs[0]?.deliveries?.file?.state, "sent");
  assert.equal(state.tracks[0]?.deliveries?.voice?.messageId, "voice-message");
  assert.equal(state.tracks[0]?.deliveries?.file?.messageId, "file-message");
  queue.stop();
});

test("definitive file failures retry with persisted versioned action IDs", async (t) => {
  const repo = new StateRepository(new MemoryConfigAccess());
  const { root, track: mp3Track } = await persistentFileTrack();
  t.after(() => rm(root, { recursive: true, force: true }));
  await repo.update((state) => {
    state.settings.directories.exports = root;
  });
  const actionIds: string[] = [];
  let attempt = 0;
  const queue = new JobQueue({
    repo,
    worker: { async run() { return { track: structuredClone(mp3Track) }; } },
    publisher: {
      async sendJobResult(_job, _track, delivery) {
        actionIds.push(delivery.actionId);
        attempt += 1;
        return attempt < 3
          ? { state: "not_sent", error: "platform rejected before submit" }
          : { state: "sent", messageId: "file-final" };
      },
    },
    logger,
    lifetime: new AbortController().signal,
  });
  const created = await queue.enqueue({
    ...request(),
    outputKind: "full",
    deliveryFormat: "file",
  });
  queue.start();
  await waitFor(
    async () => (await repo.read()).jobs[0]?.deliveries?.file?.state === "not_sent",
  );
  const firstRetry = await queue.retryDelivery(created.id, "file");
  assert.equal(firstRetry.deliveries?.file?.attempt, 1);
  assert.equal(firstRetry.deliveries?.file?.state, "not_sent");
  const secondRetry = await queue.retryDelivery(created.id, "file");
  assert.equal(secondRetry.deliveries?.file?.attempt, 2);
  assert.equal(secondRetry.deliveries?.file?.state, "sent");
  assert.deepEqual(actionIds, [
    `whale-song:${created.id}:file`,
    `whale-song:${created.id}:file:retry-1`,
    `whale-song:${created.id}:file:retry-2`,
  ]);
  queue.stop();
});

test("file retry is refused without persistent MP3 metadata", async () => {
  const repo = new StateRepository(new MemoryConfigAccess());
  let sends = 0;
  const queue = new JobQueue({
    repo,
    worker: { async run() { return { track: track() }; } },
    publisher: {
      async sendJobResult() {
        sends += 1;
        return { state: "sent", messageId: "should-not-send" };
      },
    },
    logger,
    lifetime: new AbortController().signal,
  });
  const created = await queue.enqueue(request());
  queue.start();
  await waitFor(
    async () => (await repo.read()).jobs[0]?.deliveries?.voice?.state === "sent",
  );
  await assert.rejects(
    queue.retryDelivery(created.id, "file"),
    /MP3/,
  );
  assert.equal(sends, 1);
  queue.stop();
});

test("restart marks local in-flight work interrupted and pending delivery not sent", async () => {
  const access = new MemoryConfigAccess();
  const repo = new StateRepository(access);
  await repo.update((state) => {
    state.jobs.push(
      {
        id: "job-interrupted",
        createdAt: "2026-12-18T00:00:00.000Z",
        updatedAt: "2026-12-18T00:00:00.000Z",
        status: "running",
        progress: 35,
        stage: { name: "running", label: "正在处理", progress: 35 },
        request: request(false),
        voiceId: "source-passthrough",
        cancelRequested: false,
      },
      {
        id: "job-pending",
        createdAt: "2026-12-18T00:00:01.000Z",
        updatedAt: "2026-12-18T00:00:01.000Z",
        status: "ready",
        progress: 100,
        stage: { name: "exported", label: "完成", progress: 100 },
        request: request(true),
        voiceId: "source-passthrough",
        cancelRequested: false,
        delivery: {
          state: "pending",
          actionId: "whale-song:job-pending:voice",
          fileSha256: "a".repeat(64),
          updatedAt: "2026-12-18T00:00:01.000Z",
        },
      },
    );
  });
  const queue = new JobQueue({
    repo,
    worker: { async run() { throw new Error("must not run"); } },
    logger,
    lifetime: new AbortController().signal,
  });
  await queue.recover();
  const state = await repo.read();
  assert.equal(state.jobs.find((job) => job.id === "job-interrupted")?.status, "failed");
  assert.equal(state.jobs.find((job) => job.id === "job-interrupted")?.error?.code, "interrupted");
  assert.equal(state.jobs.find((job) => job.id === "job-pending")?.delivery?.state, "not_sent");
});

test("queue freezes routed execution, dedupes by backend/config and never accepts request overrides", async () => {
  const repo = new StateRepository(new MemoryConfigAccess());
  let routed: { backend: "local" } | { backend: "external"; configId: string } = {
    backend: "local",
  };
  let routerFailure: unknown;
  const queue = new JobQueue({
    repo,
    worker: { async run() { return { track: track() }; } },
    logger,
    lifetime: new AbortController().signal,
    router: async () => {
      if (routerFailure !== undefined) throw routerFailure;
      return routed;
    },
  });
  const base = request(false);
  const localFirst = await queue.enqueue(base);
  const localDuplicate = await queue.enqueue(base);
  assert.equal(localDuplicate.id, localFirst.id);
  assert.deepEqual(localFirst.execution, { backend: "local" });

  routed = { backend: "external", configId: "config-ext-001" };
  const externalFirst = await queue.enqueue(base);
  const externalDuplicate = await queue.enqueue(base);
  assert.equal(externalFirst.id, externalDuplicate.id);
  assert.notEqual(externalFirst.id, localFirst.id);
  assert.deepEqual(externalFirst.execution, {
    backend: "external",
    configId: "config-ext-001",
    submitState: "pending",
  });

  routed = { backend: "external", configId: "config-ext-002" };
  const otherConfig = await queue.enqueue(base);
  assert.notEqual(otherConfig.id, externalFirst.id);
  assert.equal(otherConfig.execution?.configId, "config-ext-002");

  routerFailure = Object.assign(new Error("router-secret-must-not-leak"), {
    code: "config_invalid",
  });
  await assert.rejects(
    queue.enqueue(base),
    (error: unknown) => {
      assert.equal(error instanceof JobError, true);
      assert.equal((error as JobError).code, "config_invalid");
      assert.equal(String(error).includes("router-secret-must-not-leak"), false);
      return true;
    },
  );

  const unmanagedRepo = new StateRepository(new MemoryConfigAccess());
  const unmanaged = new JobQueue({
    repo: unmanagedRepo,
    worker: { async run() { return { track: track() }; } },
    logger,
    lifetime: new AbortController().signal,
  });
  const forged = await unmanaged.enqueue({
    ...base,
    execution: {
      backend: "external",
      configId: "config-forged-1",
    },
  });
  assert.deepEqual(forged.execution, { backend: "local" });
});

test("worker progress distinguishes user cancellation from WhaleLife host stop", async () => {
  let startedResolve: (() => void) | undefined;
  let observedUserCancellation: boolean | undefined;
  const repo = new StateRepository(new MemoryConfigAccess());
  const queue = new JobQueue({
    repo,
    router: async () => ({ backend: "external", configId: "config-ext-003" }),
    worker: {
      run(_job, progress) {
        startedResolve?.();
        return new Promise((_resolve, reject) => {
          progress.signal.addEventListener(
            "abort",
            () => {
              observedUserCancellation = progress.isUserCancellation?.();
              reject(new Error("worker stopped"));
            },
            { once: true },
          );
        });
      },
    },
    logger,
    lifetime: new AbortController().signal,
  });
  const started = new Promise<void>((resolve) => {
    startedResolve = resolve;
  });
  const job = await queue.enqueue(request(false));
  queue.start();
  await started;
  await queue.cancel(job.id);
  assert.equal(observedUserCancellation, true);
  await waitFor(async () =>
    (await repo.read()).jobs.find((entry) => entry.id === job.id)?.status ===
      "cancelled",
  );
  queue.stop();

  const lifetime = new AbortController();
  let hostStartedResolve: (() => void) | undefined;
  let hostObserved: boolean | undefined;
  const hostRepo = new StateRepository(new MemoryConfigAccess());
  const hostQueue = new JobQueue({
    repo: hostRepo,
    router: async () => ({ backend: "external", configId: "config-ext-004" }),
    worker: {
      run(_job, progress) {
        hostStartedResolve?.();
        return new Promise((_resolve, reject) => {
          progress.signal.addEventListener(
            "abort",
            () => {
              hostObserved = progress.isUserCancellation?.();
              reject(new Error("host stopped"));
            },
            { once: true },
          );
        });
      },
    },
    logger,
    lifetime: lifetime.signal,
  });
  const hostStarted = new Promise<void>((resolve) => {
    hostStartedResolve = resolve;
  });
  const hostJob = await hostQueue.enqueue(request(false));
  hostQueue.start();
  await hostStarted;
  lifetime.abort();
  assert.equal(hostObserved, false);
  await new Promise((resolve) => setTimeout(resolve, 20));
  hostQueue.stop();
  assert.equal(
    (await hostRepo.read()).jobs.find((entry) => entry.id === hostJob.id)
      ?.status,
    "resolving",
  );
  const recovery = new JobQueue({
    repo: hostRepo,
    worker: { async run() { throw new Error("must not run"); } },
    logger,
    lifetime: new AbortController().signal,
  });
  await recovery.recover();
  const recovered = (await hostRepo.read()).jobs.find(
    (entry) => entry.id === hostJob.id,
  );
  assert.equal(recovered?.status, "queued");
  assert.equal(recovered?.error, undefined);
  assert.equal(recovered?.execution?.submitState, "pending");
  assert.equal(recovered?.execution?.externalJobId, undefined);
});

const REMOTE_JOB_ID = "remote-job-plus+1";

test("external jobs with a persisted remote ID resume without routing or resubmitting", async () => {
  const repo = new StateRepository(new MemoryConfigAccess());
  await repo.update((state) => {
    const base = request(false);
    state.jobs.push({
      id: "job-external-resume",
      createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-18T00:00:00.000Z",
      status: "running",
      progress: 42,
      stage: { name: "external-upload", label: "外部处理中", progress: 42 },
      request: {
        ...base,
        execution: {
          backend: "external",
          configId: "config-ext-resume",
          submitState: "submitted",
          externalJobId: REMOTE_JOB_ID,
        },
      },
      execution: {
        backend: "external",
        configId: "config-ext-resume",
        submitState: "submitted",
        externalJobId: REMOTE_JOB_ID,
      },
      voiceId: base.voiceId,
      cancelRequested: false,
    });
  });
  let routed = 0;
  const queue = new JobQueue({
    repo,
    router: async () => {
      routed += 1;
      return { backend: "external", configId: "config-ext-new" };
    },
    worker: {
      async run(job) {
        assert.equal(job.execution?.externalJobId, REMOTE_JOB_ID);
        assert.equal(job.execution?.configId, "config-ext-resume");
        return { track: track() };
      },
    },
    logger,
    lifetime: new AbortController().signal,
  });
  await queue.recover();
  const recovered = (await repo.read()).jobs[0]!;
  assert.equal(recovered.status, "queued");
  assert.equal(recovered.error, undefined);
  assert.equal(recovered.execution?.submitState, "submitted");
  queue.start();
  await waitFor(async () => (await repo.read()).jobs[0]?.status === "ready");
  assert.equal(routed, 0);
  queue.stop();
});

test("restart preserves known remote identities for both recovery and cancellation", async () => {
  const repo = new StateRepository(new MemoryConfigAccess());
  await repo.update((state) => {
    const base = request(false);
    const timestamp = "2026-12-18T00:00:00.000Z";
    const make = (
      id: string,
      externalJobId: string,
      resumeState: "poll" | "download" | "publish",
      cancelRequested: boolean,
    ) => ({
      id,
      createdAt: timestamp,
      updatedAt: timestamp,
      status: "failed" as const,
      progress: 40,
      stage: { name: "external-resume", label: "待恢复", progress: 40 },
      request: {
        ...structuredClone(base),
        execution: {
          backend: "external" as const,
          configId: "config-ext-recover",
          submitState: "submitted" as const,
          externalJobId,
          resumeState,
        },
      },
      execution: {
        backend: "external" as const,
        configId: "config-ext-recover",
        submitState: "submitted" as const,
        externalJobId,
        resumeState,
      },
      voiceId: base.voiceId,
      error: {
        code: cancelRequested
          ? "external_cancel_unconfirmed"
          : "external_network",
        message: "网络暂时不可用。",
        retryable: false,
      },
      cancelRequested,
    });
    state.jobs.push(
      make("job-recover-known", "remote-recover-known", "download", false),
      make(
        "job-cancel-known",
        "remote-cancel-known",
        "poll",
        true,
      ),
    );
  });
  const recovery = new JobQueue({
    repo,
    worker: { async run() { throw new Error("must not run automatically"); } },
    logger,
    lifetime: new AbortController().signal,
  });
  await recovery.recover();
  const state = await repo.read();
  const resumed = state.jobs.find((entry) => entry.id === "job-recover-known")!;
  assert.equal(resumed.status, "queued");
  assert.equal(resumed.error, undefined);
  assert.equal(resumed.execution?.externalJobId, "remote-recover-known");
  assert.equal(resumed.execution?.resumeState, "download");
  const cancelled = state.jobs.find((entry) => entry.id === "job-cancel-known")!;
  assert.equal(cancelled.status, "queued");
  assert.equal(cancelled.cancelRequested, true);
  assert.equal(cancelled.execution?.externalJobId, "remote-cancel-known");
  assert.equal(cancelled.execution?.resumeState, "poll");
  assert.equal(cancelled.error, undefined);
});

test("history retention never evicts active or blocked external jobs", async () => {
  const repo = new StateRepository(new MemoryConfigAccess());
  const base = request(false);
  await repo.update((state) => {
    const timestamp = "2026-12-18T00:00:00.000Z";
    const terminal = Array.from({ length: 260 }, (_, index) => ({
      id: `terminal-${String(index).padStart(3, "0")}`,
      createdAt: timestamp,
      updatedAt: timestamp,
      status: "cancelled" as const,
      progress: 100,
      stage: { name: "cancelled", label: "已取消", progress: 100 },
      request: { ...structuredClone(base), execution: { backend: "local" as const } },
      execution: { backend: "local" as const },
      voiceId: base.voiceId,
      cancelRequested: true,
    }));
    const protectedResume = {
      ...terminal[0]!,
      id: "protected-known-resume",
      status: "failed" as const,
      stage: { name: "external-resume", label: "待恢复", progress: 40 },
      request: {
        ...structuredClone(base),
        execution: {
          backend: "external" as const,
          configId: "config-protected",
          submitState: "submitted" as const,
          externalJobId: "remote-protected-resume",
          resumeState: "poll" as const,
        },
      },
      execution: {
        backend: "external" as const,
        configId: "config-protected",
        submitState: "submitted" as const,
        externalJobId: "remote-protected-resume",
        resumeState: "poll" as const,
      },
      cancelRequested: false,
    };
    const protectedUnknown = {
      ...protectedResume,
      id: "protected-unknown-submit",
      request: {
        ...structuredClone(base),
        execution: {
          backend: "external" as const,
          configId: "config-protected",
          submitState: "uncertain" as const,
        },
      },
      execution: {
        backend: "external" as const,
        configId: "config-protected",
        submitState: "uncertain" as const,
      },
      error: {
        code: "external_submission_uncertain",
        message: "提交结果未知。",
        retryable: false,
      },
    };
    state.jobs = [...terminal, protectedResume, protectedUnknown];
  });
  const queue = new JobQueue({
    repo,
    worker: { async run() { throw new Error("must not run"); } },
    logger,
    lifetime: new AbortController().signal,
  });
  const fresh = await queue.enqueue(base);
  const jobs = (await repo.read()).jobs;
  assert.equal(jobs.length, 250);
  assert.ok(jobs.some((entry) => entry.id === fresh.id));
  assert.ok(jobs.some((entry) => entry.id === "protected-known-resume"));
  assert.ok(jobs.some((entry) => entry.id === "protected-unknown-submit"));
  assert.ok(jobs.filter((entry) => entry.id.startsWith("terminal-")).length <= 247);
});

test("an external submission without a remote ID blocks new external work until explicitly abandoned", async () => {
  const repo = new StateRepository(new MemoryConfigAccess());
  const started: string[] = [];
  const queue = new JobQueue({
    repo,
    router: async () => ({ backend: "external", configId: "config-ext-unknown" }),
    worker: {
      async run(job) {
        started.push(job.id);
        return { track: track() };
      },
    },
    logger,
    lifetime: new AbortController().signal,
  });
  const base = request(false);
  const uncertain = await queue.enqueue(base);
  await repo.update((state) => {
    const job = state.jobs.find((entry) => entry.id === uncertain.id)!;
    const execution = {
      backend: "external" as const,
      configId: "config-ext-unknown",
      submitState: "submitting" as const,
    };
    job.status = "running";
    job.progress = 10;
    job.stage = {
      name: "external-upload",
      label: "上传到外部引擎",
      progress: 10,
    };
    job.error = undefined;
    job.execution = execution;
    job.request.execution = execution;
  });

  const recovery = new JobQueue({
    repo,
    router: async () => ({ backend: "external", configId: "config-ext-unknown" }),
    worker: { async run() { throw new Error("must not run"); } },
    logger,
    lifetime: new AbortController().signal,
  });
  await recovery.recover();
  const recoveredUnknown = (await repo.read()).jobs.find(
    (entry) => entry.id === uncertain.id,
  );
  assert.equal(recoveredUnknown?.status, "failed");
  assert.equal(
    recoveredUnknown?.error?.code,
    "external_submission_uncertain",
  );
  assert.equal(recoveredUnknown?.error?.retryable, false);
  assert.equal(recoveredUnknown?.execution?.submitState, "uncertain");
  const duplicate = await queue.enqueue(base);
  assert.equal(duplicate.id, uncertain.id);

  const other = await queue.enqueue({ ...base, songQuery: "另一首" });
  queue.start();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(started, []);
  assert.equal(
    (await repo.read()).jobs.find((entry) => entry.id === other.id)?.status,
    "queued",
  );

  const abandoned = await queue.cancel(uncertain.id);
  assert.equal(abandoned.status, "cancelled");
  assert.equal(abandoned.error?.code, "external_submission_abandoned");
  await waitFor(async () =>
    (await repo.read()).jobs.find((entry) => entry.id === other.id)?.status ===
      "ready",
  );
  assert.deepEqual(started, [other.id]);

  const fresh = await queue.enqueue(base);
  assert.notEqual(fresh.id, uncertain.id);
  queue.stop();
});

test("a known remote job stays deduplicated after transient failure and resumes without a new submission", async () => {
  const repo = new StateRepository(new MemoryConfigAccess());
  const remoteId = "remote-resume-queue";
  let runs = 0;
  const queue = new JobQueue({
    repo,
    router: async () => ({ backend: "external", configId: "config-ext-queue" }),
    worker: {
      async run(job) {
        runs += 1;
        await repo.update((state) => {
          const target = state.jobs.find((entry) => entry.id === job.id)!;
          const execution = {
            backend: "external" as const,
            configId: "config-ext-queue",
            submitState: "submitted" as const,
            externalJobId: remoteId,
            resumeState: "poll" as const,
          };
          target.execution = execution;
          target.request.execution = execution;
          target.status = "running";
        });
        if (runs === 1) {
          throw new JobError(
            "external_network",
            "无法连接外部引擎。",
            true,
          );
        }
        return { track: track(job.id) };
      },
    },
    logger,
    lifetime: new AbortController().signal,
  });
  const base = request(false);
  const created = await queue.enqueue(base);
  queue.start();
  await waitFor(async () => (await repo.read()).jobs[0]?.status === "failed");
  let failed = (await repo.read()).jobs[0]!;
  assert.equal(failed.execution?.externalJobId, remoteId);
  assert.equal(failed.execution?.resumeState, "poll");
  assert.equal(failed.error?.retryable, false);

  const duplicate = await queue.enqueue(base);
  assert.equal(duplicate.id, created.id);
  assert.equal(runs, 1);

  const resumed = await queue.resume(created.id);
  assert.equal(resumed.status, "queued");
  await waitFor(
    async () => (await repo.read()).jobs[0]?.status === "ready",
  );
  const ready = (await repo.read()).jobs[0]!;
  assert.equal(runs, 2);
  assert.equal(ready.execution?.externalJobId, remoteId);
  assert.equal(ready.execution?.resumeState, undefined);
  assert.equal(ready.error, undefined);
  queue.stop();
});

test("a known remote cancellation calls DELETE once, keeps failures blocked, and can be retried safely", async () => {
  const repo = new StateRepository(new MemoryConfigAccess());
  const remoteId = "remote-cancel-queue";
  let runs = 0;
  let cancels = 0;
  let failCancel = true;
  const queue = new JobQueue({
    repo,
    router: async () => ({ backend: "external", configId: "config-ext-cancel" }),
    worker: {
      async run(job) {
        runs += 1;
        await repo.update((state) => {
          const target = state.jobs.find((entry) => entry.id === job.id)!;
          const execution = {
            backend: "external" as const,
            configId: "config-ext-cancel",
            submitState: "submitted" as const,
            externalJobId: remoteId,
            resumeState: "poll" as const,
          };
          target.execution = execution;
          target.request.execution = execution;
          target.status = "running";
        });
        if (runs === 1) {
          throw new JobError(
            "external_network",
            "无法连接外部引擎。",
            true,
          );
        }
        return { track: track(job.id) };
      },
      async cancel(job) {
        assert.equal(job.execution?.externalJobId, remoteId);
        cancels += 1;
        if (failCancel) {
          failCancel = false;
          throw new JobError(
            "external_network",
            "无法连接外部引擎。",
            true,
          );
        }
      },
    },
    logger,
    lifetime: new AbortController().signal,
  });
  const base = request(false);
  const created = await queue.enqueue(base);
  queue.start();
  await waitFor(async () => (await repo.read()).jobs[0]?.status === "failed");

  await queue.cancel(created.id);
  await waitFor(
    async () =>
      (await repo.read()).jobs[0]?.error?.code ===
      "external_cancel_unconfirmed",
  );
  let failedCancel = (await repo.read()).jobs[0]!;
  assert.equal(runs, 1);
  assert.equal(cancels, 1);
  assert.equal(failedCancel.status, "failed");
  assert.equal(failedCancel.cancelRequested, true);
  assert.equal(failedCancel.execution?.externalJobId, remoteId);
  assert.equal(failedCancel.execution?.resumeState, "poll");

  const stillBlocked = await queue.enqueue(base);
  assert.equal(stillBlocked.id, created.id);

  await queue.cancel(created.id);
  await waitFor(async () => (await repo.read()).jobs[0]?.status === "cancelled");
  const cancelled = (await repo.read()).jobs[0]!;
  assert.equal(cancels, 2);
  assert.equal(cancelled.error?.code, "external_cancelled");
  assert.equal(cancelled.execution?.resumeState, undefined);

  const fresh = await queue.enqueue(base);
  assert.notEqual(fresh.id, created.id);
  await waitFor(
    async () =>
      (await repo.read()).jobs.find((entry) => entry.id === fresh.id)?.status ===
      "ready",
  );
  queue.stop();
});

test("cancelling a running known remote job confirms DELETE even before controller cancellation handling", async () => {
  const repo = new StateRepository(new MemoryConfigAccess());
  const remoteId = "remote-cancel-active";
  let startedResolve: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    startedResolve = resolve;
  });
  let runs = 0;
  let cancels = 0;
  let failCancel = true;
  const queue = new JobQueue({
    repo,
    router: async () => ({ backend: "external", configId: "config-ext-active" }),
    worker: {
      async run(job, progress) {
        runs += 1;
        await repo.update((state) => {
          const target = state.jobs.find((entry) => entry.id === job.id)!;
          const execution = {
            backend: "external" as const,
            configId: "config-ext-active",
            submitState: "submitted" as const,
            externalJobId: remoteId,
            resumeState: "poll" as const,
          };
          target.execution = execution;
          target.request.execution = execution;
          target.status = "running";
        });
        startedResolve?.();
        return await new Promise<never>((_resolve, reject) => {
          progress.signal.addEventListener(
            "abort",
            () =>
              reject(
                new JobError("cancelled", "任务在本地准备阶段被取消。"),
              ),
            { once: true },
          );
        });
      },
      async cancel(job, progress) {
        assert.equal(job.execution?.externalJobId, remoteId);
        assert.equal(progress.signal.aborted, false);
        cancels += 1;
        if (failCancel) {
          failCancel = false;
          throw new JobError(
            "external_network",
            "暂时无法确认远端取消。",
            true,
          );
        }
      },
    },
    logger,
    lifetime: new AbortController().signal,
  });
  const base = request(false);
  const created = await queue.enqueue(base);
  queue.start();
  await started;
  await queue.cancel(created.id);
  await waitFor(
    async () =>
      (await repo.read()).jobs[0]?.error?.code ===
      "external_cancel_unconfirmed",
  );
  const unconfirmed = (await repo.read()).jobs[0]!;
  assert.equal(runs, 1);
  assert.equal(cancels, 1);
  assert.equal(unconfirmed.status, "failed");
  assert.equal(unconfirmed.cancelRequested, true);
  assert.equal(unconfirmed.execution?.externalJobId, remoteId);
  assert.equal(unconfirmed.execution?.resumeState, "poll");
  assert.equal((await queue.enqueue(base)).id, created.id);

  await queue.cancel(created.id);
  await waitFor(async () => (await repo.read()).jobs[0]?.status === "cancelled");
  const cancelled = (await repo.read()).jobs[0]!;
  assert.equal(cancels, 2);
  assert.equal(cancelled.error?.code, "external_cancelled");
  assert.equal(cancelled.execution?.resumeState, undefined);
  queue.stop();
});

test("cancelling an in-flight submission without a remote ID keeps the submission locked", async () => {
  const repo = new StateRepository(new MemoryConfigAccess());
  const started: string[] = [];
  let startedResolve: (() => void) | undefined;
  const firstStarted = new Promise<void>((resolve) => {
    startedResolve = resolve;
  });
  let firstId: string | undefined;
  const queue = new JobQueue({
    repo,
    router: async () => ({ backend: "external", configId: "config-ext-post" }),
    worker: {
      async run(job, progress) {
        started.push(job.id);
        if (job.id !== firstId) return { track: track(job.id) };
        await repo.update((state) => {
          const target = state.jobs.find((entry) => entry.id === job.id)!;
          const execution = {
            backend: "external" as const,
            configId: "config-ext-post",
            submitState: "submitting" as const,
          };
          target.execution = execution;
          target.request.execution = execution;
          target.status = "running";
        });
        startedResolve?.();
        return await new Promise<never>((_resolve, reject) => {
          progress.signal.addEventListener(
            "abort",
            () => {
              void repo
                .update((state) => {
                  const target = state.jobs.find(
                    (entry) => entry.id === job.id,
                  )!;
                  const execution = {
                    backend: "external" as const,
                    configId: "config-ext-post",
                    submitState: "uncertain" as const,
                  };
                  target.execution = execution;
                  target.request.execution = execution;
                })
                .then(() =>
                  reject(
                    new JobError(
                      "external_submission_uncertain",
                      "外部提交结果未知。",
                      false,
                    ),
                  ),
                )
                .catch(reject);
            },
            { once: true },
          );
        });
      },
    },
    logger,
    lifetime: new AbortController().signal,
  });
  const base = request(false);
  const created = await queue.enqueue(base);
  firstId = created.id;
  queue.start();
  await firstStarted;
  await queue.cancel(created.id);
  await waitFor(
    async () =>
      (await repo.read()).jobs.find((entry) => entry.id === created.id)?.error
        ?.code === "external_submission_uncertain",
  );
  const uncertain = (await repo.read()).jobs.find(
    (entry) => entry.id === created.id,
  )!;
  assert.equal(uncertain.status, "failed");
  assert.equal(uncertain.cancelRequested, true);
  assert.equal(uncertain.execution?.submitState, "uncertain");
  assert.equal(uncertain.execution?.externalJobId, undefined);
  assert.equal(uncertain.error?.retryable, false);
  assert.equal((await queue.enqueue(base)).id, created.id);

  const other = await queue.enqueue({ ...base, songQuery: "另一首" });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(started, [created.id]);
  assert.equal(
    (await repo.read()).jobs.find((entry) => entry.id === other.id)?.status,
    "queued",
  );

  const abandoned = await queue.cancel(created.id);
  assert.equal(abandoned.error?.code, "external_submission_abandoned");
  await waitFor(async () =>
    (await repo.read()).jobs.some(
      (entry) => entry.id === other.id && entry.status === "ready",
    ),
  );
  assert.deepEqual(started, [created.id, other.id]);
  queue.stop();
});

test("restart after cancelling an in-flight POST preserves the uncertain submission lock", async () => {
  const repo = new StateRepository(new MemoryConfigAccess());
  const base = request(false);
  await repo.update((state) => {
    state.jobs.push({
      id: "job-post-cancel-restart",
      createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-18T00:00:00.000Z",
      status: "running",
      progress: 10,
      stage: {
        name: "external-upload",
        label: "上传原曲与音色",
        progress: 10,
      },
      request: {
        ...base,
        execution: {
          backend: "external",
          configId: "config-ext-restart-unknown",
          submitState: "submitting",
        },
      },
      execution: {
        backend: "external",
        configId: "config-ext-restart-unknown",
        submitState: "submitting",
      },
      voiceId: base.voiceId,
      cancelRequested: true,
    });
  });
  const recovery = new JobQueue({
    repo,
    router: async () => ({
      backend: "external",
      configId: "config-ext-restart-unknown",
    }),
    worker: { async run() { throw new Error("must not run"); } },
    logger,
    lifetime: new AbortController().signal,
  });
  await recovery.recover();
  const job = (await repo.read()).jobs[0]!;
  assert.equal(job.status, "failed");
  assert.equal(job.error?.code, "external_submission_uncertain");
  assert.equal(job.error?.retryable, false);
  assert.equal(job.cancelRequested, true);
  assert.equal(job.execution?.submitState, "uncertain");
  assert.equal(job.execution?.externalJobId, undefined);
  assert.equal((await recovery.enqueue(base)).id, job.id);
});

test("a definitive remote failure clears recovery ownership and permits a new request", async () => {
  const repo = new StateRepository(new MemoryConfigAccess());
  let runs = 0;
  const queue = new JobQueue({
    repo,
    router: async () => ({ backend: "external", configId: "config-ext-failed" }),
    worker: {
      async run(job) {
        runs += 1;
        await repo.update((state) => {
          const target = state.jobs.find((entry) => entry.id === job.id)!;
          const execution = {
            backend: "external" as const,
            configId: "config-ext-failed",
            submitState: "submitted" as const,
            externalJobId: "remote-definitive-failure",
            resumeState: "poll" as const,
          };
          target.execution = execution;
          target.request.execution = execution;
          target.status = "running";
        });
        if (runs === 1) {
          throw new JobError(
            "external_job_failed",
            "外部引擎报告翻唱任务失败。",
            false,
          );
        }
        return { track: track(job.id) };
      },
    },
    logger,
    lifetime: new AbortController().signal,
  });
  const base = request(false);
  const created = await queue.enqueue(base);
  queue.start();
  await waitFor(async () => (await repo.read()).jobs[0]?.status === "failed");
  const failed = (await repo.read()).jobs.find(
    (entry) => entry.id === created.id,
  )!;
  assert.equal(failed.execution?.resumeState, undefined);
  const fresh = await queue.enqueue(base);
  assert.notEqual(fresh.id, created.id);
  await waitFor(
    async () =>
      (await repo.read()).jobs.find((entry) => entry.id === fresh.id)?.status ===
      "ready",
  );
  queue.stop();
});

test("manual QQ file recipient choices exclude indistinguishable masked identities", async () => {
  const repo = new StateRepository(new MemoryConfigAccess());
  const queue = new JobQueue({ repo, logger, lifetime: new AbortController().signal, worker: { async run() { throw Error("worker should not run"); } } });
  const now = new Date().toISOString();
  const full = fileTrack();
  const task = (id: string, requested: CoverRequest, trackId?: string) => ({
    id, createdAt: now, updatedAt: now, status: "ready" as const, progress: 100,
    stage: {name: "ready", label: "ready", progress: 100}, voiceId: "source-passthrough",
    cancelRequested: false, request: requested, ...(trackId ? {trackId} : {}),
  });
  await repo.update(state => {
    state.tracks.push(full);
    state.jobs.push(task("studio-original",request(false),full.id));
    state.jobs.push(task("private-a",request()));
    state.jobs.push(task("private-b",{...request(),qqTarget:{...target(),peer:"direct:777456",sender:"777456",sessionId:"another-private-qa"}}));
    state.jobs.push(task("private-c",{...request(),qqTarget:{...target(),peer:"direct:555994",sender:"555994",sessionId:"distinct-private-qa"}}));
  });
  assert.deepEqual(await queue.playerRecipients(full.id),[{jobId:"private-c",label:"点歌好友 · QQ 尾号 994"}]);
  await repo.update(state => { state.jobs[0].request.qqTarget=target(); });
  assert.deepEqual(await queue.playerRecipients(full.id),[{jobId:"studio-original",label:"原点歌私聊 · QQ 尾号 456"}]);
});

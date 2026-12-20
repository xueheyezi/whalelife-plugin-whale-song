/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CoverRequest, DeliveryState, JobRecord, TrackRecord } from "../src/core/model.ts";
import {
  QQ_FILE_SAFE_MAX_BYTES,
  mp3DeliveryMetadataProblem,
} from "../src/core/delivery.ts";
import {
  OfficialQQPublisher,
  QQServiceRegistry,
  hasQQFileCapability,
  hasQQVoiceCapability,
  safeQQFileName,
  safeQQFileError,
  validateVoiceWav,
  type QQSendMediaInput,
  type QQSendFileInput,
  type QQService,
} from "../src/qq/bridge.ts";

function wav(seconds = 0.01): Buffer {
  const sampleRate = 8000;
  const samples = Math.max(1, Math.round(seconds * sampleRate));
  const dataLength = samples * 2;
  const bytes = Buffer.alloc(44 + dataLength);
  bytes.write("RIFF", 0, "latin1");
  bytes.writeUInt32LE(36 + dataLength, 4);
  bytes.write("WAVE", 8, "latin1");
  bytes.write("fmt ", 12, "latin1");
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(sampleRate, 24);
  bytes.writeUInt32LE(sampleRate * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36, "latin1");
  bytes.writeUInt32LE(dataLength, 40);
  return bytes;
}

function fixture(bytes: Buffer, filePath: string): { job: JobRecord; track: TrackRecord } {
  const now = "2026-12-18T00:00:00.000Z";
  const sha = createHash("sha256").update(bytes).digest("hex");
  const track: TrackRecord = {
    id: "00000000-0000-4000-8000-000000000001",
    title: "夜航",
    artist: "",
    songId: null,
    voiceId: "source-passthrough",
    voiceName: "原声伴唱",
    outputKind: "voice",
    rangeStartSec: 0,
    rangeDurationSec: 1,
    durationSec: 1,
    format: "wav",
    mimeType: "audio/wav",
    sizeBytes: bytes.length,
    sha256: sha,
    createdAt: now,
    filePath,
    recipe: { pipeline: "test" },
    delivery: {
      state: "pending",
      actionId: "whale-song:job:voice",
      fileSha256: sha,
      updatedAt: now,
    },
  };
  const request: CoverRequest = {
    songQuery: "夜航",
    outputKind: "voice",
    clipDurationSec: 1,
    voiceId: "source-passthrough",
    voiceMode: "source-passthrough",
    deliverToQQ: true,
    qqTarget: {
      channel: "qq",
      account: "robot",
      peer: "direct:123456",
      sender: "123456",
      sessionId: "session-1",
      personaId: "persona-1",
    },
  };
  const job: JobRecord = {
    id: "job-1",
    createdAt: now,
    updatedAt: now,
    status: "delivering",
    progress: 100,
    stage: { name: "qq-delivery", label: "发送", progress: 100 },
    request,
    voiceId: "source-passthrough",
    trackId: track.id,
    cancelRequested: false,
    delivery: track.delivery,
  };
  return { job, track };
}

async function fileFixture(mp3: Buffer): Promise<{
  root: string;
  job: JobRecord;
  track: TrackRecord;
  delivery: DeliveryState;
}> {
  const root = await mkdtemp(join(tmpdir(), "whale-qq-file-"));
  const wavBytes = wav();
  const wavPath = join(root, "final.wav");
  const mp3Path = join(root, "final.mp3");
  await writeFile(wavPath, wavBytes);
  await writeFile(mp3Path, mp3);
  const { job, track } = fixture(wavBytes, wavPath);
  const mp3Sha = createHash("sha256").update(mp3).digest("hex");
  track.mp3Path = mp3Path;
  track.mp3SizeBytes = mp3.length;
  track.mp3Sha256 = mp3Sha;
  track.outputKind = "full";
  const delivery: DeliveryState = {
    state: "pending",
    actionId: "whale-song:job-1:file",
    fileSha256: mp3Sha,
    format: "file",
    attempt: 0,
    fileSizeBytes: mp3.length,
    updatedAt: "2026-12-18T00:00:00.000Z",
  };
  track.delivery = delivery;
  track.deliveries = { file: delivery };
  job.request.outputKind = "full";
  job.request.deliveryFormat = "file";
  job.delivery = delivery;
  job.deliveries = { file: delivery };
  return { root, job, track, delivery };
}

test("WAV validation rejects fake RIFF, empty data and oversized files", () => {
  assert.doesNotThrow(() => validateVoiceWav(wav(), 25 * 1024 * 1024));
  const empty = Buffer.from(wav());
  empty.writeUInt32LE(0, 40);
  assert.throws(() => validateVoiceWav(empty, 25 * 1024 * 1024), /音频数据/);
  assert.throws(() => validateVoiceWav(Buffer.from("not bytes"), 25 * 1024 * 1024), /RIFF/);
  assert.throws(() => validateVoiceWav(wav(1), 64), /25 MiB/);
});

test("official QQ publisher sends one stable WAV voice and confirms the real message ID", async () => {
  const root = await mkdtemp(join(tmpdir(), "whale-qq-"));
  const bytes = wav();
  const path = join(root, "final.wav");
  await writeFile(path, bytes);
  const { job, track } = fixture(bytes, path);
  const registry = new QQServiceRegistry();
  registry.attach(
    {
      outboundVoiceApiVersion: "1.0.0",
      async getSelfId() {
        return "robot";
      },
      async sendMedia(input: QQSendMediaInput) {
        assert.equal(input.sessionId, "session-1");
        assert.equal(input.userId, "123456");
        assert.equal(input.personaId, "persona-1");
        assert.equal(input.actionId, "whale-song:job:voice");
        assert.equal(input.parts[0].id, track.sha256);
        assert.equal(Buffer.from(input.parts[0].base64, "base64").equals(bytes), true);
        return {
          status: "sent",
          confirmed: true,
          parts: [{ state: "sent", messageId: "message-42" }],
        };
      },
      async mediaDelivery() {
        throw new Error("must not be called after confirmed success");
      },
      async sendText() {
        return { status: "sent", messageId: "note-1" };
      },
    },
    new AbortController().signal,
  );
  const publisher = new OfficialQQPublisher(registry, () => 25 * 1024 * 1024);
  const result = await publisher.sendJobResult(
    job,
    track,
    track.delivery,
    new AbortController().signal,
  );
  assert.deepEqual(result, { state: "sent", messageId: "message-42" });
});

test("uncertain send queries receipts once and never retries automatically", async () => {
  const root = await mkdtemp(join(tmpdir(), "whale-qq-"));
  const bytes = wav();
  const path = join(root, "final.wav");
  await writeFile(path, bytes);
  const { job, track } = fixture(bytes, path);
  const registry = new QQServiceRegistry();
  let sends = 0;
  let queries = 0;
  registry.attach(
    {
      outboundVoiceApiVersion: "1.0.0",
      async sendMedia() {
        sends += 1;
        return { status: "uncertain", confirmed: false, retryAutomatically: false };
      },
      async mediaDelivery() {
        queries += 1;
        return { status: "not_found", confirmed: false };
      },
    },
    new AbortController().signal,
  );
  const result = await new OfficialQQPublisher(
    registry,
    () => 25 * 1024 * 1024,
  ).sendJobResult(job, track, track.delivery, new AbortController().signal);
  assert.equal(result.state, "uncertain");
  assert.equal(sends, 1);
  assert.equal(queries, 1);
});

test("a send call interrupted after entering the platform is conservatively uncertain", async () => {
  const root = await mkdtemp(join(tmpdir(), "whale-qq-"));
  const bytes = wav();
  const path = join(root, "final.wav");
  await writeFile(path, bytes);
  const { job, track } = fixture(bytes, path);
  const registry = new QQServiceRegistry();
  const controller = new AbortController();
  let queries = 0;
  registry.attach(
    {
      outboundVoiceApiVersion: "1.0.0",
      async sendMedia(_input, options) {
        controller.abort(new DOMException("cancelled in flight", "AbortError"));
        assert.equal(options?.signal?.aborted, true);
        throw new DOMException("cancelled in flight", "AbortError");
      },
      async mediaDelivery() {
        queries += 1;
        return { status: "uncertain", confirmed: false };
      },
    },
    new AbortController().signal,
  );
  const result = await new OfficialQQPublisher(
    registry,
    () => 25 * 1024 * 1024,
  ).sendJobResult(job, track, track.delivery, controller.signal);
  assert.equal(result.state, "uncertain");
  assert.match(result.error ?? "", /结果未知|禁止自动重发/);
  assert.equal(queries, 1);
});

test("manual delivery retry reaches the official retry path with the same action", async () => {
  const root = await mkdtemp(join(tmpdir(), "whale-qq-"));
  const bytes = wav();
  const path = join(root, "final.wav");
  await writeFile(path, bytes);
  const { job, track } = fixture(bytes, path);
  const registry = new QQServiceRegistry();
  let retry: boolean | undefined;
  registry.attach(
    {
      outboundVoiceApiVersion: "1.0.0",
      async sendMedia(input, options) {
        retry = options?.retry;
        assert.equal(input.actionId, "whale-song:job:voice");
        return { status: "sent", confirmed: true, messageId: "retry-ok" };
      },
      async mediaDelivery() {
        throw new Error("not needed");
      },
      async sendText() {
        return { status: "sent", messageId: "note-retry" };
      },
    },
    new AbortController().signal,
  );
  const result = await new OfficialQQPublisher(
    registry,
    () => 25 * 1024 * 1024,
  ).sendJobResult(job, track, track.delivery, new AbortController().signal, {
    retry: true,
  });
  assert.equal(result.state, "sent");
  assert.equal(retry, true);
});

test("a historical task is blocked if the QQ bot account changed", async () => {
  const root = await mkdtemp(join(tmpdir(), "whale-qq-"));
  const bytes = wav();
  const path = join(root, "final.wav");
  await writeFile(path, bytes);
  const { job, track } = fixture(bytes, path);
  job.request.qqTarget!.account = "old-robot";
  const registry = new QQServiceRegistry();
  let called = false;
  registry.attach(
    {
      outboundVoiceApiVersion: "1.0.0",
      getSelfId() {
        return "new-robot";
      },
      async sendMedia() {
        called = true;
        return { status: "sent", confirmed: true, messageId: "wrong" };
      },
      async mediaDelivery() {
        return { status: "not_found" };
      },
    },
    new AbortController().signal,
  );
  const result = await new OfficialQQPublisher(
    registry,
    () => 25 * 1024 * 1024,
  ).sendJobResult(job, track, track.delivery, new AbortController().signal);
  assert.equal(result.state, "not_sent");
  assert.match(result.error ?? "", /账号已切换/);
  assert.equal(called, false);
});

test("follow-up text is skipped when the original QQ task session is no longer current", async () => {
  const root = await mkdtemp(join(tmpdir(), "whale-qq-"));
  const bytes = wav();
  const path = join(root, "final.wav");
  await writeFile(path, bytes);
  const { job, track } = fixture(bytes, path);
  const registry = new QQServiceRegistry();
  let textCalls = 0;
  registry.attach(
    {
      outboundVoiceApiVersion: "1.0.0",
      async sendMedia() {
        return { status: "sent", confirmed: true, messageId: "voice-ok" };
      },
      async mediaDelivery() {
        return { status: "sent", confirmed: true, messageId: "voice-ok" };
      },
      async sendText() {
        textCalls += 1;
        return { status: "sent", messageId: "must-not-send" };
      },
    },
    new AbortController().signal,
  );
  const publisher = new OfficialQQPublisher(
    registry,
    () => 25 * 1024 * 1024,
    async (sessionId) => sessionId === "currently-selected",
  );
  const result = await publisher.sendJobResult(
    job,
    track,
    track.delivery,
    new AbortController().signal,
  );
  assert.equal(result.state, "sent");
  const notice = await publisher.notifyDelivery(
    job,
    track,
    "voice",
    { sent: true },
    new AbortController().signal,
  );
  assert.equal(notice.state, "not_sent");
  assert.equal(textCalls, 0);
});

test("a changed file digest is refused before any QQ submit", async () => {
  const root = await mkdtemp(join(tmpdir(), "whale-qq-"));
  const bytes = wav();
  const path = join(root, "final.wav");
  await writeFile(path, bytes);
  const { job, track } = fixture(bytes, path);
  track.sha256 = "b".repeat(64);
  const registry = new QQServiceRegistry();
  let called = false;
  registry.attach(
    {
      outboundVoiceApiVersion: "1.0.0",
      async sendMedia() {
        called = true;
        return { status: "sent", confirmed: true, messageId: "x" };
      },
      async mediaDelivery() {
        return { status: "not_found" };
      },
    },
    new AbortController().signal,
  );
  const result = await new OfficialQQPublisher(
    registry,
    () => 25 * 1024 * 1024,
  ).sendJobResult(job, track, track.delivery, new AbortController().signal);
  assert.equal(result.state, "not_sent");
  assert.match(result.error ?? "", /摘要/);
  assert.equal(called, false);
});

test("QQ capability probing exposes file support independently from voice support", async () => {
  const registry = new QQServiceRegistry();
  const v031: QQService = {
    outboundVoiceApiVersion: "1.0.0",
    async sendMedia() {
      return { status: "not_submitted" };
    },
    async mediaDelivery() {
      return { status: "not_found" };
    },
  };
  registry.attach(v031, new AbortController().signal);
  assert.equal(hasQQVoiceCapability(v031), true);
  assert.equal(hasQQFileCapability(v031), false);
  assert.deepEqual(await registry.health(), {
    available: true,
    voiceApi: true,
    fileApi: false,
    detail: "官方 QQ WAV 语音条接口可用；音频文件需要 QQ 插件 0.32.0 或更新版本",
  });

  const v032: QQService = {
    ...v031,
    outboundFileApiVersion: "1.0.0",
    async sendFile() {
      return { status: "not_submitted" };
    },
  };
  registry.attach(v032, new AbortController().signal);
  assert.equal(hasQQVoiceCapability(v032), true);
  assert.equal(hasQQFileCapability(v032), true);
  assert.deepEqual(await registry.health(), {
    available: true,
    voiceApi: true,
    fileApi: true,
    detail: "官方 QQ WAV 语音条与音频文件接口可用",
  });
});

test("official QQ publisher sends MP3 bytes with the exact v0.32 file contract", async () => {
  const mp3 = Buffer.from("ID3-official-file-bytes");
  const { root, job, track, delivery } = await fileFixture(mp3);
  const registry = new QQServiceRegistry();
  let sendOptions: Record<string, unknown> | undefined;
  const notices: Array<{ messageId: string; text: string }> = [];
  registry.attach(
    {
      outboundVoiceApiVersion: "1.0.0",
      outboundFileApiVersion: "1.0.0",
      async getSelfId() {
        return "robot";
      },
      async sendMedia() {
        throw new Error("voice transport must not be used");
      },
      async sendFile(input: QQSendFileInput, options) {
        assert.deepEqual(Object.keys(input).sort(), [
          "actionId",
          "base64",
          "name",
          "sessionId",
          "userId",
        ]);
        sendOptions = options as Record<string, unknown>;
        assert.equal(input.sessionId, "session-1");
        assert.equal(input.userId, "123456");
        assert.equal(input.actionId, "whale-song:job-1:file");
        assert.equal(input.name, "《夜航》（本鱼翻唱）.mp3");
        assert.equal(Buffer.from(input.base64, "base64").equals(mp3), true);
        return {
          status: "sent",
          confirmed: true,
          duplicate: true,
          messageId: "file-message-9",
          retryAutomatically: false,
        };
      },
      async mediaDelivery() {
        throw new Error("query must not run after confirmed success");
      },
      async sendText(input) {
        notices.push(input);
        return { status: "sent", messageId: "note-file" };
      },
    },
    new AbortController().signal,
  );
  const publisher = new OfficialQQPublisher(
    registry,
    () => 25 * 1024 * 1024,
  );
  const result = await publisher.sendJobResult(
    job,
    track,
    delivery,
    new AbortController().signal,
    { trustedExportRoot: root },
  );
  assert.deepEqual(result, {
    state: "sent",
    messageId: "file-message-9",
  });
  assert.deepEqual(Object.keys(sendOptions ?? {}), ["signal"]);
  assert.equal((sendOptions?.signal as AbortSignal).aborted, false);
  assert.equal(notices.length, 0);
  const notice = await publisher.notifyDelivery(
    job,
    track,
    "file",
    { sent: true },
    new AbortController().signal,
  );
  assert.deepEqual(notice, { state: "sent", messageId: "note-file" });
  assert.equal(notices.length, 1);
  assert.equal(notices[0]?.messageId, "whale-song:job-1:file:done");
  assert.match(notices[0]?.text ?? "", /音频文件/);
});

test("file not_submitted is definitive, notices use file_failed, and no query is made", async () => {
  const mp3 = Buffer.from("ID3-definitive-rejection");
  const { root, job, track, delivery } = await fileFixture(mp3);
  const registry = new QQServiceRegistry();
  let queries = 0;
  const notices: Array<{ messageId: string }> = [];
  registry.attach(
    {
      outboundVoiceApiVersion: "1.0.0",
      outboundFileApiVersion: "1.0.0",
      async sendMedia() {
        throw new Error("voice transport must not be used");
      },
      async sendFile() {
        return {
          status: "not_submitted",
          confirmed: false,
          retryAutomatically: false,
          error: "好友不在白名单",
        };
      },
      async mediaDelivery() {
        queries += 1;
        return { status: "not_found" };
      },
      async sendText(input) {
        notices.push(input);
        return { status: "sent", messageId: "note-failed" };
      },
    },
    new AbortController().signal,
  );
  const publisher = new OfficialQQPublisher(
    registry,
    () => 25 * 1024 * 1024,
  );
  const result = await publisher.sendJobResult(
    job,
    track,
    delivery,
    new AbortController().signal,
    { trustedExportRoot: root },
  );
  assert.equal(result.state, "not_sent");
  assert.match(result.error ?? "", /白名单/);
  assert.equal(queries, 0);
  assert.equal(notices.length, 0);
  const notice = await publisher.notifyDelivery(
    job,
    track,
    "file",
    { sent: false, error: result.error },
    new AbortController().signal,
  );
  assert.equal(notice.state, "sent");
  assert.equal(notices[0]?.messageId, "whale-song:job-1:file:failed");
});

test("uncertain file receipt queries mediaDelivery once and requires a matching file part", async () => {
  const mp3 = Buffer.from("ID3-uncertain-confirmed-by-query");
  const { root, job, track, delivery } = await fileFixture(mp3);
  const registry = new QQServiceRegistry();
  let sends = 0;
  let queries = 0;
  registry.attach(
    {
      outboundVoiceApiVersion: "1.0.0",
      outboundFileApiVersion: "1.0.0",
      async sendMedia() {
        throw new Error("voice transport must not be used");
      },
      async sendFile() {
        sends += 1;
        return {
          status: "uncertain",
          confirmed: false,
          retryAutomatically: false,
        };
      },
      async mediaDelivery(input) {
        queries += 1;
        assert.equal(input.actionId, "whale-song:job-1:file");
        return {
          status: "sent",
          confirmed: true,
          parts: [
            {
              type: "file",
              state: "sent",
              messageId: "queried-file-message",
            },
          ],
        };
      },
    },
    new AbortController().signal,
  );
  const result = await new OfficialQQPublisher(
    registry,
    () => 25 * 1024 * 1024,
  ).sendJobResult(job, track, delivery, new AbortController().signal, {
    trustedExportRoot: root,
  });
  assert.deepEqual(result, {
    state: "sent",
    messageId: "queried-file-message",
  });
  assert.equal(sends, 1);
  assert.equal(queries, 1);
});

test("a thrown sendFile result remains uncertain even if a query has the wrong part type", async () => {
  const mp3 = Buffer.from("ID3-thrown-file-call");
  const { root, job, track, delivery } = await fileFixture(mp3);
  const registry = new QQServiceRegistry();
  let queries = 0;
  registry.attach(
    {
      outboundVoiceApiVersion: "1.0.0",
      outboundFileApiVersion: "1.0.0",
      async sendMedia() {
        throw new Error("voice transport must not be used");
      },
      async sendFile() {
        throw new DOMException("connection dropped", "AbortError");
      },
      async mediaDelivery() {
        queries += 1;
        return {
          status: "sent",
          confirmed: true,
          parts: [
            { type: "voice", state: "sent", messageId: "wrong-type" },
          ],
        };
      },
    },
    new AbortController().signal,
  );
  const result = await new OfficialQQPublisher(
    registry,
    () => 25 * 1024 * 1024,
  ).sendJobResult(job, track, delivery, new AbortController().signal, {
    trustedExportRoot: root,
  });
  assert.equal(result.state, "uncertain");
  assert.match(result.error ?? "", /结果未知|禁止自动重发/);
  assert.equal(queries, 1);
});

test("a file query receipt without a confirmed file part remains uncertain", async () => {
  const mp3 = Buffer.from("ID3-file-query-without-parts");
  const { root, job, track, delivery } = await fileFixture(mp3);
  const registry = new QQServiceRegistry();
  registry.attach(
    {
      outboundVoiceApiVersion: "1.0.0",
      outboundFileApiVersion: "1.0.0",
      async sendMedia() {
        throw new Error("voice transport must not be used");
      },
      async sendFile() {
        return { status: "uncertain", confirmed: false };
      },
      async mediaDelivery() {
        return {
          status: "sent",
          confirmed: true,
          messageId: "untyped-top-level-message",
        };
      },
    },
    new AbortController().signal,
  );
  const result = await new OfficialQQPublisher(
    registry,
    () => 25 * 1024 * 1024,
  ).sendJobResult(job, track, delivery, new AbortController().signal, {
    trustedExportRoot: root,
  });
  assert.equal(result.state, "uncertain");
  assert.match(result.error ?? "", /音频文件发送记录|结果未知/);
});

test("filesystem failures use fixed safe reasons without exposing host paths", async (t) => {
  const hostPath = "C:\\Users\\alice\\private\\final.mp3";
  for (const [code, expected] of [
    ["ENOENT", /不存在|无法访问/],
    ["EACCES", /没有权限/],
    ["EPERM", /没有权限/],
    ["ELOOP", /链接|无效/],
    ["EIO", /输入输出错误/],
  ] as const) {
    const message = safeQQFileError(
      Object.assign(new Error(`cannot read ${hostPath}`), { code }),
      "MP3 成品文件",
    );
    assert.match(message, expected);
    assert.equal(message.includes(hostPath), false);
    assert.equal(message.includes("alice"), false);
  }
  assert.equal(
    safeQQFileError(new Error(`unexpected ${hostPath}`), "WAV 成品文件"),
    "无法读取WAV 成品文件。",
  );

  const mp3 = Buffer.from("ID3-missing-file");
  const mp3Fixture = await fileFixture(mp3);
  t.after(() => rm(mp3Fixture.root, { recursive: true, force: true }));
  await rm(join(mp3Fixture.root, "final.mp3"));
  const registry = new QQServiceRegistry();
  let fileCalled = false;
  registry.attach(
    {
      outboundVoiceApiVersion: "1.0.0",
      outboundFileApiVersion: "1.0.0",
      async sendMedia() {
        return { status: "not_submitted" };
      },
      async sendFile() {
        fileCalled = true;
        return { status: "sent", confirmed: true, messageId: "wrong" };
      },
      async mediaDelivery() {
        return { status: "not_found" };
      },
    },
    new AbortController().signal,
  );
  const mp3Result = await new OfficialQQPublisher(
    registry,
    () => 25 * 1024 * 1024,
  ).sendJobResult(
    mp3Fixture.job,
    mp3Fixture.track,
    mp3Fixture.delivery,
    new AbortController().signal,
    { trustedExportRoot: mp3Fixture.root },
  );
  assert.equal(mp3Result.state, "not_sent");
  assert.equal(fileCalled, false);
  assert.match(mp3Result.error ?? "", /MP3.*不存在|无法访问/);
  assert.equal((mp3Result.error ?? "").includes(mp3Fixture.root), false);
  assert.equal((mp3Result.error ?? "").includes("final.mp3"), false);

  const wavRoot = await mkdtemp(join(tmpdir(), "whale-qq-missing-wav-"));
  t.after(() => rm(wavRoot, { recursive: true, force: true }));
  const wavBytes = wav();
  const wavPath = join(wavRoot, "final.wav");
  await writeFile(wavPath, wavBytes);
  const wavFixture = fixture(wavBytes, wavPath);
  await rm(wavPath);
  const wavRegistry = new QQServiceRegistry();
  wavRegistry.attach(
    {
      outboundVoiceApiVersion: "1.0.0",
      async sendMedia() {
        return { status: "not_submitted" };
      },
      async mediaDelivery() {
        return { status: "not_found" };
      },
    },
    new AbortController().signal,
  );
  const wavResult = await new OfficialQQPublisher(
    wavRegistry,
    () => 25 * 1024 * 1024,
  ).sendJobResult(
    wavFixture.job,
    wavFixture.track,
    wavFixture.track.delivery,
    new AbortController().signal,
  );
  assert.equal(wavResult.state, "not_sent");
  assert.match(wavResult.error ?? "", /WAV.*不存在|无法访问/);
  assert.equal((wavResult.error ?? "").includes(wavRoot), false);
});

test("a hanging sendText is cut off by the notice AbortSignal", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "whale-qq-text-timeout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bytes = wav();
  const path = join(root, "final.wav");
  await writeFile(path, bytes);
  const { job, track } = fixture(bytes, path);
  let textCalls = 0;
  const registry = new QQServiceRegistry();
  registry.attach(
    {
      outboundVoiceApiVersion: "1.0.0",
      async sendMedia() {
        return { status: "sent", confirmed: true, messageId: "voice-ok" };
      },
      async mediaDelivery() {
        return { status: "not_found" };
      },
      sendText() {
        textCalls += 1;
        return new Promise(() => undefined);
      },
    },
    new AbortController().signal,
  );
  const startedAt = Date.now();
  const notice = await new OfficialQQPublisher(
    registry,
    () => 25 * 1024 * 1024,
  ).notifyDelivery(
    job,
    track,
    "voice",
    { sent: true },
    AbortSignal.timeout(40),
  );
  assert.deepEqual(notice, { state: "uncertain" });
  assert.equal(textCalls, 1);
  assert.equal(Date.now() - startedAt < 1_000, true);
});

test("file metadata enforces the 20 MiB safe cap and SHA-256 shape", () => {
  const boundary = {
    mp3Path: "C:\\exports\\final.mp3",
    mp3SizeBytes: QQ_FILE_SAFE_MAX_BYTES,
    mp3Sha256: "a".repeat(64),
  };
  assert.equal(mp3DeliveryMetadataProblem(boundary), undefined);
  assert.match(
    mp3DeliveryMetadataProblem({
      ...boundary,
      mp3SizeBytes: QQ_FILE_SAFE_MAX_BYTES + 1,
    }) ?? "",
    /20 MiB/,
  );
  assert.match(
    mp3DeliveryMetadataProblem({ ...boundary, mp3Sha256: "bad" }) ?? "",
    /SHA-256/,
  );
});

test("deterministic QQ filenames are safe, bounded and Windows-compatible", () => {
  const name = safeQQFileName({
    title: "CON",
    artist: "bad/name:*?\u202e" + "鲸".repeat(200),
  });
  assert.equal(name.endsWith(".mp3"), true);
  assert.equal(Buffer.byteLength(name) <= 255, true);
  assert.equal(Buffer.byteLength(name) > 240, true);
  assert.doesNotMatch(name, /[<>:"/\\|?*\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u);
  assert.equal(name, name.trim());
  assert.equal(name.endsWith("."), false);
  assert.equal(
    safeQQFileName({ title: "夜航", artist: "阿澈" }),
    "《夜航》 - 阿澈（本鱼翻唱）.mp3",
  );
});

/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  MemoryConfigAccess,
  StateFormatError,
  StateRepository,
  initialiseState,
  validateState,
} from "../src/core/store.ts";
import {
  BUILTIN_DFY_METADATA,
  BUILTIN_DFY_VOICE_ID,
  builtinDfyVoice,
  resolveBuiltinDfyPaths,
} from "../src/core/model.ts";
import {
  QQ_FILE_SAFE_MAX_BYTES,
  resolveTrustedMP3Delivery,
  resolveTrustedMP3DeliverySync,
  sanitiseDeliveryError,
} from "../src/core/delivery.ts";
import {
  applySettingsPatch,
  ensureWritableDirectory,
} from "../src/core/settings.ts";
import { redactedState } from "../src/core/redact.ts";
import { PlaylistService } from "../src/library/playlists.ts";
import path from "node:path";
import { tmpdir } from "node:os";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";

test("state initialisation persists a pending built-in voice and random CSRF token", async () => {
  const access = new MemoryConfigAccess();
  const repo = new StateRepository(access);
  const state = await repo.read();
  assert.equal(state.version, 2);
  assert.equal(state.voices[0]?.id, "source-passthrough");
  assert.equal(state.voices[0]?.origin, "source");
  assert.equal(state.voices[1]?.id, BUILTIN_DFY_VOICE_ID);
  assert.equal(state.voices[1]?.name, "大肥鱼");
  assert.equal(state.voices[1]?.kind, "builtin-rvc");
  assert.equal(state.voices[1]?.origin, "builtin");
  assert.equal(state.voices[1]?.status, "missing");
  assert.equal(state.voices[1]?.storageRoot, undefined);
  assert.equal(state.voices[1]?.modelPath, undefined);
  assert.equal(state.voices[1]?.indexPath, undefined);
  assert.equal(state.voices[1]?.author, "铭言sir");
  assert.equal(state.voices[1]?.license, "CC BY-NC-SA 4.0");
  assert.equal(state.settings.defaultVoiceId, BUILTIN_DFY_VOICE_ID);
  assert.match(state.csrfToken, /^[a-f0-9]{64}$/);
  assert.equal((await access.read<{ version: number }>("state.json")).version, 2);
});

test("v1 state migrates and persists the v2 pending built-in voice on first read", async () => {
  const access = new MemoryConfigAccess();
  const legacy = initialiseState("2026-12-18T00:00:00.000Z");
  (legacy as unknown as { version: number }).version = 1;
  const index = legacy.voices.findIndex((voice) => voice.id === BUILTIN_DFY_VOICE_ID);
  legacy.voices[index] = {
    ...legacy.voices[index]!,
    status: "ready",
  };
  await access.save("state.json", legacy);

  const state = await new StateRepository(access).read();

  assert.equal(state.version, 2);
  assert.equal(
    state.voices.find((voice) => voice.id === BUILTIN_DFY_VOICE_ID)?.status,
    "missing",
  );
  const persisted = await access.read<{ version: number; voices: Array<{ id: string; status: string }> }>("state.json");
  assert.equal(persisted.version, 2);
  assert.equal(
    persisted.voices.find((voice) => voice.id === BUILTIN_DFY_VOICE_ID)?.status,
    "missing",
  );
});

test("legacy voices migrate without losing defaults and the DFY metadata is canonical", () => {
  const raw = initialiseState("2026-12-18T00:00:00.000Z");
  raw.voices = raw.voices.filter((voice) => voice.id === "source-passthrough");
  delete (raw.voices[0]! as Partial<(typeof raw.voices)[number]>).origin;
  raw.voices.push({
    id: "legacy-trained-voice",
    name: "旧自训音色",
    kind: "custom-rvc",
    status: "ready",
    stepCount: 100,
    sourceDurationSec: 120,
    clipCount: 12,
    estimatedMinutes: 10,
    createdAt: "2026-12-17T00:00:00.000Z",
    updatedAt: "2026-12-17T00:00:00.000Z",
  } as (typeof raw.voices)[number]);
  raw.voices.push({
    id: BUILTIN_DFY_VOICE_ID,
    name: "被篡改的名称",
    kind: "custom-rvc",
    origin: "trained",
    status: "failed",
    stepCount: null,
    sourceDurationSec: null,
    clipCount: null,
    estimatedMinutes: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  });
  raw.settings.defaultVoiceId = "legacy-trained-voice";

  const migrated = validateState(raw);
  assert.deepEqual(
    migrated.voices.slice(0, 2).map((voice) => voice.id),
    ["source-passthrough", BUILTIN_DFY_VOICE_ID],
  );
  const builtin = migrated.voices.find((voice) => voice.id === BUILTIN_DFY_VOICE_ID);
  assert.equal(builtin?.name, BUILTIN_DFY_METADATA.name);
  assert.equal(builtin?.kind, "builtin-rvc");
  assert.equal(builtin?.origin, "builtin");
  assert.equal(builtin?.status, "missing");
  assert.equal(builtin?.storageRoot, undefined);
  assert.equal(builtin?.modelPath, undefined);
  assert.equal(builtin?.indexPath, undefined);
  assert.equal(builtin?.modelSha256, BUILTIN_DFY_METADATA.modelSha256);
  assert.equal(builtin?.indexSha256, BUILTIN_DFY_METADATA.indexSha256);
  assert.equal(builtin?.createdAt, "2026-12-01T00:00:00.000Z");
  const legacy = migrated.voices.find((voice) => voice.id === "legacy-trained-voice");
  assert.equal(legacy?.origin, "trained");
  assert.equal(migrated.settings.defaultVoiceId, "legacy-trained-voice");
});

test("managed built-in voice records retain canonical installation paths across migration", () => {
  const raw = initialiseState("2026-12-18T00:00:00.000Z");
  const storageRoot = path.join(tmpdir(), "whale-song-managed-dfy");
  const paths = resolveBuiltinDfyPaths(storageRoot);
  const index = raw.voices.findIndex((voice) => voice.id === BUILTIN_DFY_VOICE_ID);
  raw.voices[index] = builtinDfyVoice("2026-12-01T00:00:00.000Z", {
    storageRoot,
  });
  raw.settings.defaultVoiceId = BUILTIN_DFY_VOICE_ID;

  const migrated = validateState(raw);
  const builtin = migrated.voices.find((voice) => voice.id === BUILTIN_DFY_VOICE_ID);
  assert.equal(builtin?.status, "ready");
  assert.equal(builtin?.storageRoot, paths.storageRoot);
  assert.equal(builtin?.modelPath, paths.modelPath);
  assert.equal(builtin?.indexPath, paths.indexPath);
  assert.equal(migrated.settings.defaultVoiceId, BUILTIN_DFY_VOICE_ID);
});

test("legacy source passthrough default migrates to the built-in DFY voice", () => {
  const raw = initialiseState("2026-12-18T00:00:00.000Z");
  raw.settings.defaultVoiceId = "source-passthrough";

  const migrated = validateState(raw);

  assert.equal(migrated.settings.defaultVoiceId, BUILTIN_DFY_VOICE_ID);
});

test("corrupt state is rejected instead of overwritten", async () => {
  const access = new MemoryConfigAccess();
  await access.save("state.json", { version: 99 });
  const repo = new StateRepository(access);
  await assert.rejects(repo.read(), StateFormatError);
  assert.deepEqual(await access.read("state.json"), { version: 99 });
});

test("settings reject relative paths and invalid default voices", async () => {
  const state = initialiseState("2026-12-18T00:00:00.000Z");
  assert.throws(
    () => applySettingsPatch(state, { directories: { songs: "relative/music" } }),
    /绝对路径/,
  );
  assert.throws(
    () => applySettingsPatch(state, { defaultVoiceId: "missing" }),
    /默认音色/,
  );
  assert.throws(
    () => applySettingsPatch(state, { defaultVoiceId: "source-passthrough" }),
    /停止作为默认/,
  );
  const next = applySettingsPatch(state, {
    defaultClipSeconds: 25,
  });
  assert.equal(next.defaultClipSeconds, 25);
  const old = initialiseState();
  Object.assign(old.settings, {siteUrl: "https://retired.invalid", randomSearchTerms: ["legacy"]});
  old.settings.defaultClipSeconds = 25;
  const migrated = validateState(old);
  assert.equal("siteUrl" in migrated.settings, false);
  assert.equal("randomSearchTerms" in migrated.settings, false);
  assert.equal(migrated.settings.defaultClipSeconds, 25);
});

test("selected host directories are validated locally and redacted remotely", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "whale-song-dir-"));
  const selected = await ensureWritableDirectory(path.join(root, "songs"));
  const state = initialiseState("2026-12-18T00:00:00.000Z");
  state.settings.directories.songs = selected.path;
  const redacted = redactedState(state, {
    components: [],
    onboardingComplete: true,
    qq: { available: false, voiceApi: false, detail: "offline" },
  });
  assert.deepEqual(redacted.config.directories.songs, {
    configured: true,
    displayName: "songs",
  });
  assert.equal(redacted.paths.downloads, selected.path);
  assert.equal(redacted.config.paths.downloads, selected.path);
  assert.equal(JSON.stringify(redacted.config.directories).includes(root), false);
  assert.equal(
    redacted.voices.some(
      (voice) =>
        voice.id === "source-passthrough" ||
        voice.kind === "source-passthrough",
    ),
    false,
  );
  const remote = redactedState(
    {
      ...state,
      settings: {
        ...state.settings,
        directories: {
          tools: path.join(root, "tools"),
          songs: selected.path,
          exports: path.join(root, "exports"),
          voices: path.join(root, "voices"),
        },
      },
    },
    {
      components: [],
      onboardingComplete: true,
      qq: { available: false, voiceApi: false, detail: "offline" },
    },
    { remote: true, address: "http://192.168.10.8:9270/plugins/whale-song/" },
  );
  assert.equal(remote.remote, true);
  assert.deepEqual(remote.paths, { tools: "", downloads: "", exports: "", voices: "" });
  assert.equal(JSON.stringify(remote).includes(root), false);
});

test("playlists preserve track membership across multiple lists and delete safely", async () => {
  const repo = new StateRepository(new MemoryConfigAccess());
  const now = new Date().toISOString();
  await repo.update((state) => {
    state.tracks.push({
      id: "00000000-0000-4000-8000-000000000001",
      title: "夜航",
      artist: "",
      songId: null,
      voiceId: "source-passthrough",
      voiceName: "原声伴唱",
      outputKind: "voice",
      rangeStartSec: 0,
      rangeDurationSec: 30,
      durationSec: 30,
      format: "wav",
      mimeType: "audio/wav",
      sizeBytes: 1024,
      sha256: "a".repeat(64),
      createdAt: now,
      filePath: path.join(tmpdir(), "unused.wav"),
      recipe: {},
      delivery: {
        state: "not_requested",
        actionId: "none",
        fileSha256: "a".repeat(64),
        updatedAt: now,
      },
    });
  });
  const service = new PlaylistService(repo);
  const first = await service.create({
    name: "夜里听",
    trackIds: ["00000000-0000-4000-8000-000000000001"],
  });
  const second = await service.create({ name: "收藏" });
  await service.edit({
    playlistId: second.id,
    addTrackIds: ["00000000-0000-4000-8000-000000000001"],
  });
  await service.remove({ playlistId: first.id });
  const state = await repo.read();
  assert.equal(state.tracks.length, 1);
  assert.deepEqual(state.playlists.find((entry) => entry.id === second.id)?.trackIds, [
    "00000000-0000-4000-8000-000000000001",
  ]);
});

test("legacy voice deliveries migrate into per-format maps and multi-format projections use the latest receipt", () => {
  const raw = initialiseState("2026-12-18T00:00:00.000Z");
  const legacyDelivery = {
    state: "not_sent" as const,
    actionId: "whale-song:job-legacy:voice",
    fileSha256: "a".repeat(64),
    updatedAt: "2026-12-18T00:01:00.000Z",
  };
  raw.jobs.push({
    id: "job-legacy",
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:01:00.000Z",
    status: "ready",
    progress: 100,
    stage: { name: "exported", label: "成品已生成", progress: 100 },
    request: {
      songId: "song-1",
      outputKind: "voice",
      voiceId: "source-passthrough",
      deliverToQQ: true,
      qqTarget: {
        channel: "qq",
        account: "robot",
        peer: "direct:123456",
        sender: "123456",
        sessionId: "session-1",
      },
    },
    voiceId: "source-passthrough",
    cancelRequested: false,
    delivery: legacyDelivery,
  });
  raw.tracks.push({
    id: "track-legacy",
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
    sha256: "a".repeat(64),
    createdAt: "2026-12-18T00:00:00.000Z",
    filePath: path.join(tmpdir(), "legacy.wav"),
    mp3Path: path.join(tmpdir(), "legacy.mp3"),
    mp3SizeBytes: 2048,
    mp3Sha256: "b".repeat(64),
    recipe: {},
    delivery: {
      state: "sent",
      actionId: "whale-song:track-legacy:voice",
      fileSha256: "a".repeat(64),
      updatedAt: "2026-12-18T00:01:00.000Z",
    },
    deliveries: {
      voice: {
        state: "sent",
        actionId: "whale-song:track-legacy:voice",
        fileSha256: "a".repeat(64),
        updatedAt: "2026-12-18T00:01:00.000Z",
      },
      file: {
        state: "not_sent",
        actionId: "whale-song:track-legacy:file:retry-2",
        fileSha256: "b".repeat(64),
        updatedAt: "2026-12-18T00:02:00.000Z",
      },
    },
  } as (typeof raw.tracks)[number]);
  const migrated = validateState(raw);
  const job = migrated.jobs.find((entry) => entry.id === "job-legacy")!;
  assert.equal(job.request.deliveryFormat, "voice");
  assert.equal(job.delivery?.format, "voice");
  assert.equal(job.deliveries?.voice?.state, "not_sent");
  const track = migrated.tracks.find((entry) => entry.id === "track-legacy")!;
  assert.equal(track.deliveries?.voice?.state, "sent");
  assert.equal(track.deliveries?.file?.attempt, 2);
  assert.equal(track.delivery?.format, "file");
  assert.equal(track.delivery?.state, "not_sent");
  assert.equal(migrated.version, 2);
});

test("malformed per-format delivery maps are rejected instead of discarded", () => {
  const raw = initialiseState("2026-12-18T00:00:00.000Z") as unknown as {
    jobs: Array<Record<string, unknown>>;
  };
  raw.jobs.push({
    id: "job-bad-delivery",
    request: {
      outputKind: "voice",
      voiceId: "source-passthrough",
      deliverToQQ: false,
      deliveryFormat: "email",
    },
    deliveries: "broken",
  });
  assert.throws(() => validateState(raw), StateFormatError);
});

test("redacted file eligibility requires real MP3 metadata within 20 MiB and no uncertain format", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "whale-song-redact-root-"));
  const outside = await mkdtemp(
    path.join(tmpdir(), "whale-song-redact-outside-"),
  );
  t.after(async () => {
    await Promise.all([
      rm(root, { recursive: true, force: true }),
      rm(outside, { recursive: true, force: true }),
    ]);
  });
  const mp3Bytes = Buffer.from("ID3-redacted-file-eligibility");
  const mp3Path = path.join(root, "final.mp3");
  const outsideMp3 = path.join(outside, "track.mp3");
  const linkedDirectory = path.join(root, "linked");
  await writeFile(mp3Path, mp3Bytes);
  await writeFile(outsideMp3, mp3Bytes);
  let linkCreated = false;
  try {
    await symlink(
      outside,
      linkedDirectory,
      process.platform === "win32" ? "junction" : "dir",
    );
    linkCreated = true;
  } catch (error) {
    if (
      process.platform !== "win32" ||
      !["EPERM", "EACCES"].includes(
        typeof error === "object" && error && "code" in error
          ? String(error.code)
          : "",
      )
    ) {
      throw error;
    }
  }
  const mp3Metadata = {
    mp3SizeBytes: mp3Bytes.length,
    mp3Sha256: "b".repeat(64),
  };
  const state = initialiseState("2026-12-18T00:00:00.000Z");
  state.settings.directories.exports = root;
  const base = {
    id: "track-file",
    title: "夜航",
    artist: "",
    songId: null,
    voiceId: "source-passthrough",
    voiceName: "原声伴唱",
    outputKind: "full" as const,
    rangeStartSec: 0,
    rangeDurationSec: 120,
    durationSec: 120,
    format: "wav" as const,
    mimeType: "audio/wav" as const,
    sizeBytes: 1024,
    sha256: "a".repeat(64),
    createdAt: "2026-12-18T00:00:00.000Z",
    filePath: path.join(root, "final.wav"),
    mp3Path,
    ...mp3Metadata,
    recipe: {},
    delivery: {
      state: "sent" as const,
      actionId: "whale-song:track-file:voice",
      fileSha256: "a".repeat(64),
      updatedAt: "2026-12-18T00:00:00.000Z",
    },
    deliveries: {
      voice: {
        state: "sent" as const,
        actionId: "whale-song:track-file:voice",
        fileSha256: "a".repeat(64),
        updatedAt: "2026-12-18T00:00:00.000Z",
      },
    },
  };
  state.tracks = [
    base,
    {
      ...base,
      id: "track-oversize",
      mp3SizeBytes: QQ_FILE_SAFE_MAX_BYTES + 1,
    },
    {
      ...base,
      id: "track-uncertain",
      deliveries: {
        ...base.deliveries,
        file: {
          state: "uncertain" as const,
          actionId: "whale-song:track-uncertain:file",
          fileSha256: "b".repeat(64),
          updatedAt: "2026-12-18T00:00:01.000Z",
        },
      },
    },
    {
      ...base,
      id: "track-untrusted-path",
      mp3Path: outsideMp3,
    },
    {
      ...base,
      id: "track-linked-ancestor",
      mp3Path: path.join(linkedDirectory, "track.mp3"),
    },
  ];
  const rendered = redactedState(state, {
    components: [],
    onboardingComplete: true,
    qq: { available: true, voiceApi: true, fileApi: true, detail: "ready" },
  });
  assert.equal(rendered.tracks[0]?.fileEligible, true);
  assert.equal(rendered.tracks[0]?.voiceEligible, true);
  assert.equal(rendered.tracks[0]?.deliveries.voice?.state, "sent");
  assert.equal(JSON.stringify(rendered).includes("track.mp3"), false);
  assert.equal(rendered.tracks[1]?.fileEligible, false);
  assert.equal(rendered.tracks[2]?.fileEligible, false);
  assert.equal(rendered.tracks[2]?.voiceEligible, false);
  assert.equal(rendered.tracks[3]?.fileEligible, false);
  assert.equal(rendered.tracks[4]?.fileEligible, false);
  const verified = await resolveTrustedMP3Delivery(base, undefined, root);
  assert.equal(verified.ok, true);
  const verifiedSync = resolveTrustedMP3DeliverySync(base, undefined, root);
  assert.equal(verifiedSync.ok, true);
  const linked = await resolveTrustedMP3Delivery(
    state.tracks[4]!,
    undefined,
    root,
  );
  assert.equal(linked.ok, false);
  if (!linked.ok) {
    if (linkCreated) assert.match(linked.error, /符号链接|目录联接/);
    assert.equal(linked.error.includes(root), false);
  }
});

test("delivery errors are sanitised before track or job state exposure", () => {
  const raw = initialiseState("2026-12-18T00:00:00.000Z");
  const secretPath = "C:\\Users\\alice\\private\\final.mp3";
  const message =
    `ENOENT: cannot open '${secretPath}' at ` +
    "/home/alice/private/final.mp3 or \\\\server\\share\\private.mp3\n";
  const delivery = {
    state: "not_sent" as const,
    actionId: "whale-song:job-secret:file",
    fileSha256: "a".repeat(64),
    format: "file" as const,
    error: message,
    updatedAt: "2026-12-18T00:00:00.000Z",
  };
  raw.tracks.push({
    id: "track-secret",
    title: "夜航",
    artist: "",
    songId: null,
    voiceId: "source-passthrough",
    voiceName: "原声伴唱",
    outputKind: "full",
    rangeStartSec: 0,
    rangeDurationSec: 60,
    durationSec: 60,
    format: "wav",
    mimeType: "audio/wav",
    sizeBytes: 1024,
    sha256: "a".repeat(64),
    createdAt: "2026-12-18T00:00:00.000Z",
    filePath: secretPath,
    recipe: {},
    delivery,
    deliveries: { file: delivery },
  });
  raw.jobs.push({
    id: "job-secret",
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
    status: "ready",
    progress: 100,
    stage: { name: "qq-file-not_sent", label: "未发送", progress: 100 },
    request: {
      outputKind: "full",
      voiceId: "source-passthrough",
      deliverToQQ: true,
      deliveryFormat: "file",
      qqTarget: {
        channel: "qq",
        account: "robot",
        peer: "direct:123456",
        sender: "123456",
        sessionId: "session-1",
      },
    },
    voiceId: "source-passthrough",
    trackId: "track-secret",
    cancelRequested: false,
    error: {
      code: "file",
      message: `无法读取 ${secretPath}`,
      retryable: false,
    },
    delivery,
    deliveries: { file: delivery },
  });

  const rendered = redactedState(raw, {
    components: [],
    onboardingComplete: true,
    qq: { available: true, voiceApi: true, fileApi: true, detail: "ready" },
  });
  const serialised = JSON.stringify(rendered);
  assert.equal(serialised.includes("alice"), false);
  assert.equal(serialised.includes("Users"), false);
  assert.equal(serialised.includes("\\\\server\\share"), false);
  assert.match(rendered.tracks[0]?.delivery?.error ?? "", /\[本机路径\]/);
  assert.match(rendered.tracks[0]?.deliveries.file?.error ?? "", /\[本机路径\]/);
  assert.match(rendered.jobs[0]?.delivery?.error ?? "", /\[本机路径\]/);
  assert.match(rendered.jobs[0]?.deliveries?.file?.error ?? "", /\[本机路径\]/);
  assert.match(rendered.jobs[0]?.error?.message ?? "", /\[本机路径\]/);
  assert.match(sanitiseDeliveryError(message), /\[本机路径\]/);
  const spacedPosix = sanitiseDeliveryError(
    "cannot open /home/alice smith/private/final.mp3 failed",
  );
  assert.equal(spacedPosix.includes("alice smith"), false);
  assert.equal(spacedPosix.includes("private/final.mp3"), false);
  assert.equal(sanitiseDeliveryError("\u0000\n").includes("\n"), false);
});

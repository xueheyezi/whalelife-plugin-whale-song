/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  BUILTIN_DFY_VOICE_ID,
  builtinDfyVoice,
  resolveBuiltinDfyPaths,
} from "../../src/core/model.ts";
import {
  MemoryConfigAccess,
  StateRepository,
  type ConfigAccess,
} from "../../src/core/store.ts";
import {
  BuiltinDfyVoiceInstaller,
  BuiltinVoiceInstallError,
  type BuiltinDfyAssetDefinition,
} from "../../src/library/builtin-voice-installer.ts";

const ORIGIN = "https://modelscope.cn";
const CDN = "https://cdn-lfs-cn-1.modelscope.cn";

function asset(
  filename: "model.pth" | "voice.index",
  bytes: Buffer,
  path: string,
): BuiltinDfyAssetDefinition {
  return {
    filename,
    label: filename === "model.pth" ? "模型" : "索引",
    sourceUrl: `${ORIGIN}/fixture/${path}`,
    allowedOrigins: [ORIGIN, CDN],
    expectedBytes: bytes.length,
    maxBytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

async function fixture(t: { after(fn: () => unknown): void }) {
  const root = await mkdtemp(join(tmpdir(), "whale-song-builtin-voice-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const voices = join(root, "voices");
  await mkdir(voices, { recursive: true });
  const model = Buffer.from("synthetic-model-bytes-0123456789");
  const index = Buffer.from("synthetic-index-bytes-abcdefghijk");
  const assets = [
    asset("model.pth", model, "yu01.pth"),
    asset("voice.index", index, "yu01.index"),
  ];
  const repo = new StateRepository(new MemoryConfigAccess());
  await repo.update((state) => {
    state.settings.directories.voices = voices;
  });
  return { root, voices, model, index, assets, repo };
}

function downloadFetch(
  assets: readonly BuiltinDfyAssetDefinition[],
  bytes: readonly Buffer[],
  onRequest?: (url: string, range: string | null) => void,
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const raw = String(input);
    const url = new URL(raw);
    const range = new Headers(init?.headers).get("range");
    onRequest?.(raw, range);
    if (url.origin === ORIGIN) {
      return new Response(null, {
        status: 302,
        headers: {
          location: `${CDN}/signed?auth_key=short-lived&file=${encodeURIComponent(url.pathname)}`,
        },
      });
    }
    assert.equal(url.origin, CDN);
    const file = decodeURIComponent(url.searchParams.get("file") ?? "");
    const index = assets.findIndex((entry) => entry.sourceUrl.endsWith(file));
    assert.notEqual(index, -1, `unexpected download ${raw}`);
    const payload = bytes[index]!;
    if (range) {
      assert.equal(range, `bytes=${payload.length - range.length}-`);
    }
    return new Response(new Uint8Array(payload), {
      status: 200,
      headers: { "content-length": String(payload.length) },
    });
  }) as typeof fetch;
}

test("built-in DFY starts missing and installs pinned files atomically as default", async (t) => {
  const f = await fixture(t);
  const initial = await f.repo.read();
  const before = initial.voices.find((voice) => voice.id === BUILTIN_DFY_VOICE_ID);
  assert.equal(before?.status, "missing");
  assert.equal(initial.settings.defaultVoiceId, BUILTIN_DFY_VOICE_ID);

  const calls: Array<{ url: string; range: string | null }> = [];
  const installer = new BuiltinDfyVoiceInstaller({
    repo: f.repo,
    voicesRoot: () => f.voices,
    fetchImpl: downloadFetch(f.assets, [f.model, f.index], (url, range) => {
      calls.push({ url, range });
    }),
    freeBytes: async () => BigInt(1024 ** 3),
    now: () => new Date("2026-12-20T01:02:03.000Z"),
    assets: f.assets,
  });

  const installed = await installer.install();
  const expected = resolveBuiltinDfyPaths(f.voices);
  assert.equal(installed.status, "ready");
  assert.equal(installed.storageRoot, expected.storageRoot);
  assert.equal(installed.modelPath, expected.modelPath);
  assert.equal(installed.indexPath, expected.indexPath);
  assert.deepEqual(await readFile(expected.modelPath), f.model);
  assert.deepEqual(await readFile(expected.indexPath), f.index);
  const manifest = JSON.parse(
    await readFile(join(expected.directory, "manifest.json"), "utf8"),
  ) as { format: string; files: Array<{ filename: string }> };
  assert.equal(manifest.format, "whale-song-builtin-dfy-install-v2");
  assert.deepEqual(
    manifest.files.map((file) => file.filename),
    ["model.pth", "voice.index"],
  );
  await assert.rejects(stat(join(f.voices, ".whale-song-builtin-dfy-staging")), {
    code: "ENOENT",
  });
  const state = await f.repo.read();
  assert.equal(state.settings.defaultVoiceId, BUILTIN_DFY_VOICE_ID);
  assert.equal(
    state.voices.find((voice) => voice.id === BUILTIN_DFY_VOICE_ID)?.status,
    "ready",
  );
  assert.equal(calls.length, 4);
  assert.ok(calls.some((call) => call.url.includes("auth_key=short-lived")));
  assert.ok(
    calls
      .filter((call) => call.url.startsWith(ORIGIN))
      .every((call) => !call.url.includes("auth_key")),
  );

  const repeated = await installer.install();
  assert.deepEqual(repeated, installed);
  assert.equal(calls.length, 4);
});

test("built-in installer rejects a checksum mismatch without publishing files", async (t) => {
  const f = await fixture(t);
  const wrong = Buffer.alloc(f.model.length, 0);
  const installer = new BuiltinDfyVoiceInstaller({
    repo: f.repo,
    voicesRoot: () => f.voices,
    fetchImpl: downloadFetch(f.assets, [wrong, f.index]),
    freeBytes: async () => BigInt(1024 ** 3),
    assets: f.assets,
  });
  await assert.rejects(
    installer.install(),
    (error: unknown) =>
      error instanceof BuiltinVoiceInstallError &&
      error.code === "CHECKSUM_MISMATCH",
  );
  const state = await f.repo.read();
  assert.equal(
    state.voices.find((voice) => voice.id === BUILTIN_DFY_VOICE_ID)?.status,
    "missing",
  );
  await assert.rejects(stat(resolveBuiltinDfyPaths(f.voices).directory), {
    code: "ENOENT",
  });
  await assert.rejects(stat(join(f.voices, ".whale-song-builtin-dfy-staging")), {
    code: "ENOENT",
  });
});

test("cancelled built-in download keeps .part data and resumes with Range", async (t) => {
  const f = await fixture(t);
  const half = Math.floor(f.model.length / 2);
  const controller = new AbortController();
  let firstChunkWritten!: () => void;
  const started = new Promise<void>((resolvePromise) => {
    firstChunkWritten = resolvePromise;
  });
  let modelRequests = 0;
  const firstFetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.origin === ORIGIN) {
      return new Response(null, {
        status: 302,
        headers: { location: `${CDN}/signed?file=${encodeURIComponent(url.pathname)}` },
      });
    }
    modelRequests += 1;
    const stream = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(f.model.subarray(0, half));
        firstChunkWritten();
      },
      pull() {
        return new Promise<void>(() => undefined);
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-length": String(f.model.length) },
    });
  }) as typeof fetch;
  const firstInstaller = new BuiltinDfyVoiceInstaller({
    repo: f.repo,
    voicesRoot: () => f.voices,
    fetchImpl: firstFetch,
    freeBytes: async () => BigInt(1024 ** 3),
    assets: f.assets,
  });
  const pending = firstInstaller.install(controller.signal);
  await started;
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
  controller.abort("test-cancel");
  await assert.rejects(
    pending,
    (error: unknown) =>
      error instanceof BuiltinVoiceInstallError && error.code === "CANCELLED",
  );
  assert.equal(modelRequests, 1);
  const partPath = join(
    f.voices,
    ".whale-song-builtin-dfy-staging",
    "model.pth.part",
  );
  assert.equal((await stat(partPath)).size, half);

  const ranges: Array<string | null> = [];
  const secondFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const range = new Headers(init?.headers).get("range");
    if (url.origin === ORIGIN) {
      return new Response(null, {
        status: 302,
        headers: { location: `${CDN}/signed?file=${encodeURIComponent(url.pathname)}` },
      });
    }
    const name = decodeURIComponent(url.searchParams.get("file") ?? "");
    if (name.endsWith("/yu01.pth")) {
      ranges.push(range);
      assert.equal(range, `bytes=${half}-`);
      return new Response(new Uint8Array(f.model.subarray(half)), {
        status: 206,
        headers: {
          "content-length": String(f.model.length - half),
          "content-range": `bytes ${half}-${f.model.length - 1}/${f.model.length}`,
        },
      });
    }
    ranges.push(range);
    return new Response(new Uint8Array(f.index), {
      status: 200,
      headers: { "content-length": String(f.index.length) },
    });
  }) as typeof fetch;
  const resumed = new BuiltinDfyVoiceInstaller({
    repo: f.repo,
    voicesRoot: () => f.voices,
    fetchImpl: secondFetch,
    freeBytes: async () => BigInt(1024 ** 3),
    assets: f.assets,
  });
  const installed = await resumed.install();
  assert.equal(installed.status, "ready");
  assert.deepEqual(ranges, [`bytes=${half}-`, null]);
  assert.deepEqual(await readFile(resolveBuiltinDfyPaths(f.voices).modelPath), f.model);
});

test("built-in installer refuses untrusted redirects and unmanaged conflicts", async (t) => {
  const f = await fixture(t);
  const redirectInstaller = new BuiltinDfyVoiceInstaller({
    repo: f.repo,
    voicesRoot: () => f.voices,
    fetchImpl: (async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://evil.example/model.pth" },
      })) as typeof fetch,
    freeBytes: async () => BigInt(1024 ** 3),
    assets: f.assets,
  });
  await assert.rejects(
    redirectInstaller.install(),
    (error: unknown) =>
      error instanceof BuiltinVoiceInstallError &&
      error.code === "DOWNLOAD_FAILED",
  );

  const target = resolveBuiltinDfyPaths(f.voices).directory;
  await mkdir(target, { recursive: true });
  await writeFile(join(target, "user-file.txt"), "keep me");
  const conflictInstaller = new BuiltinDfyVoiceInstaller({
    repo: f.repo,
    voicesRoot: () => f.voices,
    fetchImpl: downloadFetch(f.assets, [f.model, f.index]),
    freeBytes: async () => BigInt(1024 ** 3),
    assets: f.assets,
  });
  await assert.rejects(
    conflictInstaller.install(),
    (error: unknown) =>
      error instanceof BuiltinVoiceInstallError &&
      error.code === "ALREADY_EXISTS",
  );
  assert.equal(await readFile(join(target, "user-file.txt"), "utf8"), "keep me");
});

test("built-in installer rolls back activation when saving state fails", async (t) => {
  const f = await fixture(t);
  const memory = new MemoryConfigAccess();
  let failNextSave = false;
  const access: ConfigAccess = {
    read: memory.read.bind(memory),
    async save(file, value) {
      if (failNextSave) throw new Error("simulated save failure");
      await memory.save(file, value);
    },
  };
  const repo = new StateRepository(access);
  await repo.update((state) => {
    state.settings.directories.voices = f.voices;
  });
  failNextSave = true;
  const installer = new BuiltinDfyVoiceInstaller({
    repo,
    voicesRoot: () => f.voices,
    fetchImpl: downloadFetch(f.assets, [f.model, f.index]),
    freeBytes: async () => BigInt(1024 ** 3),
    assets: f.assets,
  });
  await assert.rejects(
    installer.install(),
    (error: unknown) =>
      error instanceof BuiltinVoiceInstallError &&
      error.code === "INSTALL_FAILED",
  );
  const paths = resolveBuiltinDfyPaths(f.voices);
  await assert.rejects(stat(paths.directory), { code: "ENOENT" });
  assert.equal((await repo.read()).settings.defaultVoiceId, BUILTIN_DFY_VOICE_ID);
  assert.equal(
    (await repo.read()).voices.find((voice) => voice.id === BUILTIN_DFY_VOICE_ID)?.status,
    "missing",
  );
  assert.equal((await lstat(join(f.voices, ".whale-song-builtin-dfy-staging"))).isDirectory(), true);
});

test("local installation and loss of local files both preserve a verified engine mount", async (t) => {
  const f = await fixture(t);
  await f.repo.update((state) => {
    const index = state.voices.findIndex(v => v.id === BUILTIN_DFY_VOICE_ID);
    state.voices[index] = builtinDfyVoice(state.updatedAt, {
      externalMountId: "dfy",
      externalMountConfigId: "config-engine-a",
    });
  });
  const installer = new BuiltinDfyVoiceInstaller({
    repo: f.repo,
    voicesRoot: () => f.voices,
    fetchImpl: downloadFetch(f.assets, [f.model, f.index]),
    freeBytes: async () => BigInt(1024 ** 3),
    assets: f.assets,
  });
  const installed = await installer.install();
  assert.equal(installed.externalMountId, "dfy");
  assert.equal(installed.storageRoot, f.voices);
  await rm(installed.modelPath!);
  const reconciled = await installer.reconcile();
  assert.equal(reconciled.externalMountId, "dfy");
  assert.equal(reconciled.externalMountConfigId, "config-engine-a");
  assert.equal(reconciled.storageRoot, undefined);
  assert.equal(reconciled.status, "ready");
});

test("reconcile adopts a complete managed directory without network access", async (t) => {
  const f = await fixture(t);
  await new BuiltinDfyVoiceInstaller({
    repo: f.repo,
    voicesRoot: () => f.voices,
    fetchImpl: downloadFetch(f.assets, [f.model, f.index]),
    freeBytes: async () => BigInt(1024 ** 3),
    assets: f.assets,
  }).install();
  await f.repo.update((state) => {
    const index = state.voices.findIndex((voice) => voice.id === BUILTIN_DFY_VOICE_ID);
    state.voices[index] = builtinDfyVoice("2026-12-20T00:00:00.000Z");
  });
  let fetched = 0;
  const reconciled = await new BuiltinDfyVoiceInstaller({
    repo: f.repo,
    voicesRoot: () => f.voices,
    fetchImpl: (async () => {
      fetched += 1;
      throw new Error("network must not run during reconcile");
    }) as typeof fetch,
    freeBytes: async () => BigInt(1024 ** 3),
    assets: f.assets,
  }).reconcile();
  assert.equal(reconciled.status, "ready");
  assert.equal(fetched, 0);
  assert.equal((await f.repo.read()).settings.defaultVoiceId, BUILTIN_DFY_VOICE_ID);
});

test("reconcile restores a missing built-in record without taking over another default", async (t) => {
  const f = await fixture(t);
  await new BuiltinDfyVoiceInstaller({
    repo: f.repo,
    voicesRoot: () => f.voices,
    fetchImpl: downloadFetch(f.assets, [f.model, f.index]),
    freeBytes: async () => BigInt(1024 ** 3),
    assets: f.assets,
  }).install();
  await f.repo.update((state) => {
    const index = state.voices.findIndex((voice) => voice.id === BUILTIN_DFY_VOICE_ID);
    state.voices[index] = builtinDfyVoice("2026-12-20T00:00:00.000Z");
    state.voices.push({
      id: "custom-ready-voice",
      name: "已有自定义音色",
      kind: "custom-rvc",
      origin: "imported",
      status: "ready",
      stepCount: null,
      sourceDurationSec: null,
      clipCount: null,
      estimatedMinutes: null,
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:00.000Z",
    });
    state.settings.defaultVoiceId = "custom-ready-voice";
  });

  const reconciled = await new BuiltinDfyVoiceInstaller({
    repo: f.repo,
    voicesRoot: () => f.voices,
    fetchImpl: (async () => {
      throw new Error("network must not run during reconcile");
    }) as typeof fetch,
    freeBytes: async () => BigInt(1024 ** 3),
    assets: f.assets,
  }).reconcile();

  assert.equal(reconciled.status, "ready");
  assert.equal(
    (await f.repo.read()).settings.defaultVoiceId,
    "custom-ready-voice",
  );
});

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ControlledRuntimeInstaller,
  downloadPinnedPackage,
  RuntimeInstallError,
} from "../../src/runtime/installer.ts";
import type { RuntimeInstallProgress } from "../../src/runtime/installer.ts";
import {
  createZip,
  FakeRuntimeProbe,
  packageDefinition,
  testArchive,
  testManifest,
} from "./fixtures.ts";

async function withTemp(task: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "whale-runtime-install-"));
  try {
    await task(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const hugeSpace = async (): Promise<bigint> => BigInt(1024 * 1024 * 1024);

test("pinned local archive installs atomically, reports progress and preserves source", async () => {
  await withTemp(async (root) => {
    const archiveBytes = testArchive();
    const manifest = testManifest(archiveBytes);
    const archivePath = join(root, "python.zip");
    const installRoot = join(root, "tools");
    await writeFile(archivePath, archiveBytes);
    const probe = new FakeRuntimeProbe();
    const progress: RuntimeInstallProgress[] = [];
    const installer = new ControlledRuntimeInstaller({
      manifest,
      platform: "win32-x64",
      probe,
      freeBytes: hugeSpace,
    });
    const result = await installer.install({
      component: "python",
      installDirectory: installRoot,
      archivePath,
      onProgress: (event) => progress.push(event),
    });
    assert.equal(result.status, "installed");
    assert.equal(await readFile(join(installRoot, "python-test", "python.exe"), "utf8"), "fake-python-v1");
    assert.ok((await stat(archivePath)).isFile());
    assert.deepEqual((await readdir(installRoot)).sort(), ["python-test"]);
    assert.ok(progress.some((event) => event.phase === "extracting"));
    assert.equal(progress.at(-1)?.phase, "completed");
    assert.equal(progress.at(-1)?.percent, 100);
    assert.ok(probe.runs.some((entry) => entry.binary.endsWith("python.exe") && entry.args[0] === "--version"));
  });
});

test("already-ready target is skipped while repair replaces it after validation", async () => {
  await withTemp(async (root) => {
    const archiveBytes = testArchive();
    const manifest = testManifest(archiveBytes);
    const installRoot = join(root, "tools");
    const target = join(installRoot, "python-test");
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "python.exe"), "existing");
    await writeFile(join(target, "python311._pth"), "existing");
    await writeFile(join(target, "old-marker.txt"), "old");
    const probe = new FakeRuntimeProbe();
    const installer = new ControlledRuntimeInstaller({
      manifest,
      platform: "win32-x64",
      probe,
      freeBytes: hugeSpace,
    });
    const skipped = await installer.install({
      component: "python",
      installDirectory: installRoot,
    });
    assert.equal(skipped.status, "skipped");
    assert.equal(await readFile(join(target, "old-marker.txt"), "utf8"), "old");

    const archivePath = join(root, "repair.zip");
    await writeFile(archivePath, archiveBytes);
    const repaired = await installer.install({
      component: "python",
      installDirectory: installRoot,
      archivePath,
      mode: "repair",
    });
    assert.equal(repaired.status, "repaired");
    assert.equal(await readFile(join(target, "python.exe"), "utf8"), "fake-python-v1");
    await assert.rejects(stat(join(target, "old-marker.txt")));
    assert.deepEqual((await readdir(installRoot)).sort(), ["python-test"]);
  });
});

test("post-activation validation failure rolls back the old installation", async () => {
  await withTemp(async (root) => {
    const archiveBytes = testArchive();
    const manifest = testManifest(archiveBytes);
    const archivePath = join(root, "python.zip");
    const installRoot = join(root, "tools");
    const target = join(installRoot, "python-test");
    await writeFile(archivePath, archiveBytes);
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "python.exe"), "old-version");
    await writeFile(join(target, "python311._pth"), "old");
    await writeFile(join(target, "old-marker.txt"), "keep-me");
    const probe = new FakeRuntimeProbe({
      runPredicate: (binary) => binary.includes(".whale-song-work-") || binary.includes("active"),
    });
    const installer = new ControlledRuntimeInstaller({
      manifest,
      platform: "win32-x64",
      probe,
      freeBytes: hugeSpace,
    });
    await assert.rejects(
      installer.install({
        component: "python",
        installDirectory: installRoot,
        archivePath,
        mode: "repair",
      }),
      (error: unknown) => error instanceof RuntimeInstallError && error.code === "VALIDATION_FAILED",
    );
    assert.equal(await readFile(join(target, "python.exe"), "utf8"), "old-version");
    assert.equal(await readFile(join(target, "old-marker.txt"), "utf8"), "keep-me");
    assert.deepEqual((await readdir(installRoot)).sort(), ["python-test"]);
  });
});

test("checksum failure, unsafe archive and low space leave existing target untouched", async () => {
  await withTemp(async (root) => {
    const archiveBytes = testArchive();
    const manifest = testManifest(archiveBytes);
    const installRoot = join(root, "tools");
    const target = join(installRoot, "python-test");
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "python.exe"), "old");
    await writeFile(join(target, "python311._pth"), "old");
    const probe = new FakeRuntimeProbe();
    const installer = new ControlledRuntimeInstaller({
      manifest,
      platform: "win32-x64",
      probe,
      freeBytes: hugeSpace,
    });

    const bad = join(root, "bad.zip");
    const tampered = Buffer.from(archiveBytes);
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
    await writeFile(bad, tampered);
    await assert.rejects(
      installer.install({ component: "python", installDirectory: installRoot, archivePath: bad, mode: "repair" }),
      (error: unknown) => error instanceof RuntimeInstallError && error.code === "CHECKSUM_MISMATCH",
    );
    assert.equal(await readFile(join(target, "python.exe"), "utf8"), "old");

    const traversalBytes = createZip([
      { name: "python.exe", data: Buffer.from("fake-python-v1") },
      { name: "python311._pth", data: Buffer.from("python311.zip\n.\n") },
      { name: "../outside.txt", data: Buffer.from("escape") },
    ]);
    const traversalManifest = testManifest(traversalBytes);
    const traversalPath = join(root, "traversal.zip");
    await writeFile(traversalPath, traversalBytes);
    const traversalInstaller = new ControlledRuntimeInstaller({
      manifest: traversalManifest,
      platform: "win32-x64",
      probe,
      freeBytes: hugeSpace,
    });
    await assert.rejects(
      traversalInstaller.install({
        component: "python",
        installDirectory: installRoot,
        archivePath: traversalPath,
        mode: "repair",
      }),
      (error: unknown) => error instanceof RuntimeInstallError && error.code === "ARCHIVE_UNSAFE",
    );
    await assert.rejects(stat(join(root, "outside.txt")));
    assert.equal(await readFile(join(target, "python.exe"), "utf8"), "old");

    const noSpaceInstaller = new ControlledRuntimeInstaller({
      manifest,
      platform: "win32-x64",
      probe,
      freeBytes: async () => 1n,
    });
    await assert.rejects(
      noSpaceInstaller.install({
        component: "python",
        installDirectory: installRoot,
        archivePath: bad,
        mode: "repair",
      }),
      (error: unknown) => error instanceof RuntimeInstallError && error.code === "INSUFFICIENT_SPACE",
    );
  });
});

test("interrupted activation journal restores the backup without network access", async () => {
  await withTemp(async (root) => {
    const manifest = testManifest(testArchive());
    const installRoot = join(root, "tools");
    await mkdir(join(installRoot, "python-test"), { recursive: true });
    await writeFile(join(installRoot, "python-test", "python.exe"), "half-activated");
    const backupName = ".whale-song-backup-test-python-12345678-1234-1234-1234-123456789abc";
    const workName = ".whale-song-work-12345678-1234-1234-1234-123456789abc";
    await mkdir(join(installRoot, backupName), { recursive: true });
    await writeFile(join(installRoot, backupName, "python.exe"), "old-installed");
    await mkdir(join(installRoot, workName), { recursive: true });
    await writeFile(
      join(installRoot, ".whale-song-install-test-python.json"),
      JSON.stringify({
        format: "whale-song-runtime-install-journal-v1",
        packageId: "test-python",
        backupName,
        workName,
        state: "activated",
        updatedAt: new Date().toISOString(),
      }),
    );
    const installer = new ControlledRuntimeInstaller({
      manifest,
      platform: "win32-x64",
      probe: new FakeRuntimeProbe(),
      freeBytes: hugeSpace,
    });
    assert.equal(await installer.recover(installRoot), 1);
    assert.equal(await readFile(join(installRoot, "python-test", "python.exe"), "utf8"), "old-installed");
    assert.deepEqual((await readdir(installRoot)).sort(), ["python-test"]);
  });
});

test("prepared backup recovery and damaged verified recovery preserve the last good tree", async () => {
  await withTemp(async (root) => {
    const manifest = testManifest(testArchive());
    const installRoot = join(root, "tools");
    const backupName = ".whale-song-backup-test-python-22345678-1234-1234-1234-123456789abc";
    const workName = ".whale-song-work-22345678-1234-1234-1234-123456789abc";
    const journalPath = join(installRoot, ".whale-song-install-test-python.json");
    await mkdir(join(installRoot, backupName), { recursive: true });
    await writeFile(join(installRoot, backupName, "python.exe"), "previous-good");
    await mkdir(join(installRoot, workName), { recursive: true });
    await writeFile(
      journalPath,
      JSON.stringify({
        format: "whale-song-runtime-install-journal-v1",
        packageId: "test-python",
        backupName,
        workName,
        state: "prepared",
        updatedAt: new Date().toISOString(),
      }),
    );
    const probe = new FakeRuntimeProbe();
    const installer = new ControlledRuntimeInstaller({
      manifest,
      platform: "win32-x64",
      probe,
      freeBytes: hugeSpace,
    });
    assert.equal(await installer.recover(installRoot), 1);
    assert.equal(await readFile(join(installRoot, "python-test", "python.exe"), "utf8"), "previous-good");

    // A journal says the new tree passed validation, but the tree is damaged
    // before recovery. The retained backup must win over the damaged tree.
    const secondBackup = ".whale-song-backup-test-python-32345678-1234-1234-1234-123456789abc";
    const secondWork = ".whale-song-work-32345678-1234-1234-1234-123456789abc";
    await writeFile(join(installRoot, "python-test", "python.exe"), "damaged-new");
    await mkdir(join(installRoot, secondBackup), { recursive: true });
    await writeFile(join(installRoot, secondBackup, "python.exe"), "older-but-valid");
    await mkdir(join(installRoot, secondWork), { recursive: true });
    await writeFile(
      journalPath,
      JSON.stringify({
        format: "whale-song-runtime-install-journal-v1",
        packageId: "test-python",
        backupName: secondBackup,
        workName: secondWork,
        state: "verified",
        updatedAt: new Date().toISOString(),
      }),
    );
    assert.equal(await installer.recover(installRoot), 1);
    assert.equal(await readFile(join(installRoot, "python-test", "python.exe"), "utf8"), "older-but-valid");
    assert.deepEqual((await readdir(installRoot)).sort(), ["python-test"]);
  });
});

test("a corrupted recovery journal stops installation instead of overwriting state", async () => {
  await withTemp(async (root) => {
    const installRoot = join(root, "tools");
    await mkdir(installRoot, { recursive: true });
    await writeFile(join(installRoot, ".whale-song-install-test-python.json"), "{broken-json");
    const installer = new ControlledRuntimeInstaller({
      manifest: testManifest(testArchive()),
      platform: "win32-x64",
      probe: new FakeRuntimeProbe(),
      freeBytes: hugeSpace,
    });
    await assert.rejects(
      installer.recover(installRoot),
      (error: unknown) => error instanceof RuntimeInstallError && error.code === "INSTALL_FAILED",
    );
    assert.equal(
      await readFile(join(installRoot, ".whale-song-install-test-python.json"), "utf8"),
      "{broken-json",
    );
  });
});

test("pinned downloader enforces redirect allowlist, resumes and verifies hash", async () => {
  await withTemp(async (root) => {
    const archiveBytes = testArchive();
    const manifest = testManifest(archiveBytes);
    const definition = packageDefinition(manifest);
    const destination = join(root, "download.zip");
    const firstHalf = Math.floor(archiveBytes.length / 2);
    await writeFile(`${destination}.part`, archiveBytes.subarray(0, firstHalf));
    const calls: Array<{ url: string; range: string | null }> = [];
    const fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, range: headers.get("range") });
      if (calls.length === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://cdn.example.test/python.zip" },
        });
      }
      const range = headers.get("range");
      if (range) {
        return new Response(new Uint8Array(archiveBytes.subarray(firstHalf)), {
          status: 206,
          headers: {
            "content-length": String(archiveBytes.length - firstHalf),
            "content-range": `bytes ${firstHalf}-${archiveBytes.length - 1}/${archiveBytes.length}`,
          },
        });
      }
      return new Response(new Uint8Array(archiveBytes), {
        status: 200,
        headers: { "content-length": String(archiveBytes.length) },
      });
    }) as typeof fetch;
    const signal = new AbortController().signal;
    await downloadPinnedPackage({ packageDefinition: definition, destination, fetchImpl, signal });
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.url, "https://example.test/python.zip");
    assert.equal(calls[0]?.range, `bytes=${firstHalf}-`);
    assert.equal(calls[1]?.url, "https://cdn.example.test/python.zip");
    assert.deepEqual(await readFile(destination), archiveBytes);
    await assert.rejects(stat(`${destination}.part`));
  });
});

test("downloader rejects untrusted redirect, bad hash and oversized body", async () => {
  await withTemp(async (root) => {
    const archiveBytes = testArchive();
    const definition = packageDefinition(testManifest(archiveBytes));
    const destination = join(root, "download.zip");
    const signal = new AbortController().signal;
    const redirectFetch = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://evil.example/python.zip" },
      })) as typeof fetch;
    await assert.rejects(
      downloadPinnedPackage({ packageDefinition: definition, destination, fetchImpl: redirectFetch, signal }),
      (error: unknown) => error instanceof RuntimeInstallError && error.code === "DOWNLOAD_FAILED",
    );

    const badFetch = (async () =>
      new Response(Buffer.from("not-the-archive"), {
        status: 200,
        headers: { "content-length": "16" },
      })) as typeof fetch;
    await assert.rejects(
      downloadPinnedPackage({ packageDefinition: definition, destination, fetchImpl: badFetch, signal }),
      (error: unknown) => error instanceof RuntimeInstallError && error.code === "DOWNLOAD_FAILED",
    );

    const wrongSameSize = Buffer.alloc(archiveBytes.length, 0);
    const wrongFetch = (async () =>
      new Response(new Uint8Array(wrongSameSize), {
        status: 200,
        headers: { "content-length": String(wrongSameSize.length) },
      })) as typeof fetch;
    await assert.rejects(
      downloadPinnedPackage({ packageDefinition: definition, destination, fetchImpl: wrongFetch, signal }),
      (error: unknown) => error instanceof RuntimeInstallError && error.code === "CHECKSUM_MISMATCH",
    );

    const oversizedDefinition = {
      ...definition,
      expectedArchiveBytes: undefined,
      maxArchiveBytes: 5,
    };
    const oversizedFetch = (async () =>
      new Response(Buffer.from("123456789"), {
        status: 200,
        headers: { "content-length": "9" },
      })) as typeof fetch;
    await assert.rejects(
      downloadPinnedPackage({
        packageDefinition: oversizedDefinition,
        destination,
        fetchImpl: oversizedFetch,
        signal,
      }),
      (error: unknown) => error instanceof RuntimeInstallError && error.code === "DOWNLOAD_LIMIT",
    );
  });
});

test("pre-aborted install and idle download report retryable cancellation/timeout", async () => {
  await withTemp(async (root) => {
    const archiveBytes = testArchive();
    const manifest = testManifest(archiveBytes);
    const installer = new ControlledRuntimeInstaller({
      manifest,
      platform: "win32-x64",
      probe: new FakeRuntimeProbe(),
      freeBytes: hugeSpace,
    });
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      installer.install({
        component: "python",
        installDirectory: join(root, "tools"),
        archivePath: join(root, "missing.zip"),
        signal: controller.signal,
      }),
      (error: unknown) => error instanceof RuntimeInstallError && error.code === "CANCELLED",
    );
    const never = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise<void>(() => undefined);
      },
    });
    const idleFetch = (async () =>
      new Response(never, {
        status: 200,
        headers: { "content-length": String(archiveBytes.length) },
      })) as typeof fetch;
    await assert.rejects(
      downloadPinnedPackage({
        packageDefinition: packageDefinition(manifest),
        destination: join(root, "idle.zip"),
        fetchImpl: idleFetch,
        signal: new AbortController().signal,
        idleTimeoutMs: 20,
      }),
      (error: unknown) =>
        error instanceof RuntimeInstallError &&
        error.code === "DOWNLOAD_FAILED" &&
        error.retryable,
    );
  });
});

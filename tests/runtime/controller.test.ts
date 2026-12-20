import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_SETTINGS } from "../../src/core/model.ts";
import { MemoryConfigAccess, StateRepository } from "../../src/core/store.ts";
import { RuntimeController } from "../../src/runtime/controller.ts";
import type {
  RuntimeComponentHealth,
  RuntimeInspection,
  RuntimeManager,
  RuntimeManagerInstallResult,
} from "../../src/runtime/manager.ts";
import type { PluginLogger } from "whalelife";

function logger(): PluginLogger {
  const sink = () => undefined;
  return {
    log: sink,
    debug: sink,
    info: sink,
    warn: sink,
    error: sink,
  };
}

function component(
  id: "ffmpeg" | "python" | "gpu" | "msst" | "rvc" | "qq",
  status: RuntimeComponentHealth["status"] = "missing",
): RuntimeComponentHealth {
  const labels: Record<string, string> = {
    ffmpeg: "FFmpeg",
    python: "Python",
    gpu: "GPU",
    msst: "MSST",
    rvc: "RVC",
    qq: "QQ",
  };
  return {
    id,
    label: labels[id]!,
    name: labels[id]!,
    description: `${labels[id]}组件`,
    detail: `${labels[id]}状态`,
    message: `${labels[id]}状态`,
    status,
    required: id === "ffmpeg" || id === "python",
    install: {
      mode: "manual",
      note: `${labels[id]}需手动配置`,
    },
  };
}

function inspection(
  overrides: {
    components?: RuntimeComponentHealth[];
    runtimePatch?: RuntimeInspection["runtimePatch"];
    runtimeReplaceFrom?: RuntimeInspection["runtimeReplaceFrom"];
    onboardingComplete?: boolean;
  } = {},
): RuntimeInspection {
  return {
    components: overrides.components ?? [
      component("ffmpeg"),
      component("python"),
      component("gpu"),
      component("msst"),
      component("rvc"),
      component("qq"),
    ],
    onboardingComplete: overrides.onboardingComplete ?? false,
    resolved: {},
    runtimePatch: overrides.runtimePatch ?? {},
    runtimeReplaceFrom: overrides.runtimeReplaceFrom ?? {},
    packagePlatform: "win32-x64",
  };
}

function installResult(
  componentId: "ffmpeg" | "python",
  installedRoot: string,
  report: RuntimeInspection,
  runtimePatch: RuntimeInspection["runtimePatch"],
): RuntimeManagerInstallResult {
  return {
    install: {
      component: componentId,
      packageId: componentId === "ffmpeg" ? "ffmpeg-9.0.2" : "python-3.11.9",
      version: componentId === "ffmpeg" ? "9.0.2" : "3.11.9",
      status: "installed",
      installedRoot,
      executables:
        componentId === "ffmpeg"
          ? {
              "bin/ffmpeg.exe": join(installedRoot, "ffmpeg.exe"),
              "bin/ffprobe.exe": join(installedRoot, "ffprobe.exe"),
            }
          : { "python.exe": join(installedRoot, "python.exe") },
    },
    report,
    runtimePatch,
  };
}

function manager(overrides: {
  inspect?: () => Promise<RuntimeInspection>;
  install?: RuntimeManager["install"];
} = {}): RuntimeManager {
  return {
    inspect: overrides.inspect ?? (async () => inspection()),
    install:
      overrides.install ??
      (async (request) => {
        const result = inspection({ onboardingComplete: true });
        return installResult(
          request.component as "ffmpeg" | "python",
          request.installDirectory,
          result,
          {},
        );
      }),
    packageFor: () => undefined,
    recover: async () => 0,
  } as unknown as RuntimeManager;
}

test("runtime controller caches inspection, fills only missing discovered paths, and health reflects QQ availability", async (t) => {
  const root = await mkdtemp(join(process.cwd(), ".runtime-controller-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const discovered = join(root, "ffmpeg-discovered.exe");
  const installed = join(root, "ffmpeg-installed.exe");
  let calls = 0;
  const repo = new StateRepository(new MemoryConfigAccess());
  const controller = new RuntimeController({
    repo,
    manager: manager({
      inspect: async () => {
        calls += 1;
        return inspection({
          components: [
            component("ffmpeg", "ready"),
            component("python", "ready"),
            component("gpu"),
            component("msst"),
            component("rvc"),
            component("qq"),
          ],
          runtimePatch: { ffmpegPath: discovered },
          onboardingComplete: true,
        });
      },
    }),
    qqHealth: async () => ({
      available: true,
      voiceApi: true,
      fileApi: false,
      detail: "QQ 语音条可用",
    }),
    logger: logger(),
  });

  const first = await controller.inspect();
  const second = await controller.inspect();
  assert.equal(calls, 1);
  assert.equal(first.components.length, 6);
  assert.equal((await repo.read()).settings.runtime.ffmpegPath, discovered);

  await repo.update((state) => {
    state.settings.runtime.ffmpegPath = installed;
  });
  await controller.inspect(true);
  assert.equal(calls, 2);
  assert.equal((await repo.read()).settings.runtime.ffmpegPath, installed);
  assert.equal(second.onboardingComplete, true);
  const health = await controller.health();
  assert.equal(health.components.find((entry) => entry.id === "qq")?.status, "ready");
  assert.equal(health.onboardingComplete, true);
});

test("runtime controller migrates stale paths only while the observed value is unchanged", async (t) => {
  const root = await mkdtemp(join(process.cwd(), ".runtime-controller-migrate-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stale = join(root, "moved", "ffmpeg.exe");
  const migrated = join(root, "system", "ffmpeg.exe");
  const concurrentInstall = join(root, "managed", "ffmpeg.exe");
  const repo = new StateRepository(new MemoryConfigAccess());
  await repo.update((state) => {
    state.settings.runtime.ffmpegPath = stale;
  });

  let installedDuringInspection = false;
  const controller = new RuntimeController({
    repo,
    manager: manager({
      inspect: async () => {
        if (installedDuringInspection) {
          await repo.update((state) => {
            state.settings.runtime.ffmpegPath = concurrentInstall;
          });
        }
        return inspection({
          components: [
            component("ffmpeg", "ready"),
            component("python", "ready"),
            component("gpu"),
            component("msst"),
            component("rvc"),
            component("qq"),
          ],
          runtimePatch: { ffmpegPath: migrated },
          runtimeReplaceFrom: { ffmpegPath: stale },
          onboardingComplete: true,
        });
      },
    }),
    qqHealth: async () => ({ available: false, voiceApi: false, fileApi: false, detail: "未接入" }),
    logger: logger(),
  });

  await controller.inspect();
  assert.equal((await repo.read()).settings.runtime.ffmpegPath, migrated);

  await repo.update((state) => {
    state.settings.runtime.ffmpegPath = stale;
  });
  installedDuringInspection = true;
  await controller.inspect(true);
  assert.equal(
    (await repo.read()).settings.runtime.ffmpegPath,
    concurrentInstall,
  );
});

test("install and post-install inspection patches cannot overwrite concurrent runtime changes", async (t) => {
  const root = await mkdtemp(join(process.cwd(), ".runtime-controller-install-race-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const oldFfmpeg = join(root, "old", "ffmpeg.exe");
  const oldFfprobe = join(root, "old", "ffprobe.exe");
  const manualFfmpeg = join(root, "manual", "ffmpeg.exe");
  const manualFfprobe = join(root, "manual", "ffprobe.exe");
  const installedFfmpeg = join(root, "installed", "ffmpeg.exe");
  const reportFfprobe = join(root, "reported", "ffprobe.exe");
  const reportMsstPython = join(root, "reported", "msst-python.exe");
  const repo = new StateRepository(new MemoryConfigAccess());
  await repo.update((state) => {
    state.settings.runtime.ffmpegPath = oldFfmpeg;
    state.settings.runtime.ffprobePath = oldFfprobe;
  });

  const controller = new RuntimeController({
    repo,
    manager: manager({
      install: async (request) => {
        await repo.update((state) => {
          state.settings.runtime.ffmpegPath = manualFfmpeg;
          state.settings.runtime.ffprobePath = manualFfprobe;
        });
        const report = inspection({
          components: [
            component("ffmpeg", "ready"),
            component("python", "ready"),
            component("gpu"),
            component("msst"),
            component("rvc"),
            component("qq"),
          ],
          runtimePatch: {
            ffmpegPath: installedFfmpeg,
            ffprobePath: reportFfprobe,
            msstPythonPath: reportMsstPython,
          },
          runtimeReplaceFrom: { ffprobePath: oldFfprobe },
          onboardingComplete: true,
        });
        return installResult(
          request.component as "ffmpeg" | "python",
          request.installDirectory,
          report,
          { ffmpegPath: installedFfmpeg },
        );
      },
    }),
    qqHealth: async () => ({ available: false, voiceApi: false, fileApi: false, detail: "未接入" }),
    logger: logger(),
  });

  await controller.prepare(
    {
      components: ["ffmpeg"],
      directory: join(root, "tools"),
      downloadDirectory: join(root, "downloads"),
      mode: "install",
    },
    new AbortController().signal,
  );
  const saved = (await repo.read()).settings.runtime;
  assert.equal(saved.ffmpegPath, manualFfmpeg);
  assert.equal(saved.ffprobePath, manualFfprobe);
  assert.equal(saved.msstPythonPath, reportMsstPython);
});

test("runtime controller serializes managed installs and reports manual-only components without calling the installer", async (t) => {
  const root = await mkdtemp(join(process.cwd(), ".runtime-controller-install-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = new StateRepository(new MemoryConfigAccess());
  let active = 0;
  let maxActive = 0;
  const installed: Array<{ component: string; directory: string; downloadDirectory?: string }> = [];
  const fakeManager = manager({
    install: async (request) => {
      installed.push({
        component: request.component,
        directory: request.installDirectory,
        downloadDirectory: request.downloadDirectory,
      });
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 15));
      active -= 1;
      const report = inspection({
        components: [
          component("ffmpeg", "ready"),
          component("python", "ready"),
          component("gpu"),
          component("msst"),
          component("rvc"),
          component("qq"),
        ],
        onboardingComplete: true,
      });
      const patch =
        request.component === "ffmpeg"
          ? { ffmpegPath: join(root, "ffmpeg.exe"), ffprobePath: join(root, "ffprobe.exe") }
          : {};
      const componentId = request.component as "ffmpeg" | "python";
      return installResult(componentId, request.installDirectory, report, patch);
    },
  });
  const controller = new RuntimeController({
    repo,
    manager: fakeManager,
    qqHealth: async () => ({ available: false, voiceApi: false, fileApi: false, detail: "未接入" }),
    logger: logger(),
  });
  const directory = join(root, "tools");
  const downloads = join(root, "downloads");
  const signal = new AbortController().signal;

  await Promise.all([
    controller.prepare(
      {
        components: ["ffmpeg"],
        directory,
        downloadDirectory: downloads,
        mode: "install",
      },
      signal,
    ),
    controller.prepare(
      {
        components: ["python"],
        directory,
        downloadDirectory: downloads,
        mode: "repair",
      },
      signal,
    ),
  ]);
  assert.equal(maxActive, 1);
  assert.deepEqual(installed, [
    { component: "ffmpeg", directory, downloadDirectory: downloads },
    { component: "python", directory, downloadDirectory: downloads },
  ]);
  assert.equal((await repo.read()).settings.runtime.ffmpegPath, join(root, "ffmpeg.exe"));

  const manual = await controller.prepare(
    {
      components: ["rvc"],
      directory,
      downloadDirectory: downloads,
      mode: "install",
    },
    signal,
  ) as { results: Array<{ status: string; message: string }> };
  assert.equal(manual.results[0]?.status, "manual_required");
  assert.match(manual.results[0]?.message ?? "", /手动|官方/);
  assert.equal(installed.length, 2);

  await assert.rejects(
    controller.prepare(
      {
        components: [],
        directory,
        downloadDirectory: downloads,
        mode: "install",
      },
      signal,
    ),
    /请选择/,
  );
  await assert.rejects(
    controller.prepare(
      {
        components: ["unknown"],
        directory,
        downloadDirectory: downloads,
        mode: "install",
      },
      signal,
    ),
    /未知/,
  );
});

test("runtime controller reports Linux FFmpeg and Python requests as manual without invoking the installer", async () => {
  const repo = new StateRepository(new MemoryConfigAccess());
  let installs = 0;
  const linux = inspection({
    components: [
      {
        ...component("ffmpeg"),
        install: {
          mode: "manual",
          action: "download",
          note: "Linux 不支持 Windows 固定安装包的一键安装。",
        },
      },
      {
        ...component("python"),
        install: {
          mode: "manual",
          action: "download",
          note: "Linux 不支持 Windows 固定安装包的一键安装。",
        },
      },
      component("gpu"),
      component("msst"),
      component("rvc"),
      component("qq"),
    ],
  });
  linux.packagePlatform = undefined;
  const controller = new RuntimeController({
    repo,
    manager: manager({
      inspect: async () => structuredClone(linux),
      install: async () => {
        installs += 1;
        throw new Error("Linux manual component must not call install");
      },
    }),
    qqHealth: async () => ({ available: false, voiceApi: false, fileApi: false, detail: "未接入" }),
    logger: logger(),
  });

  const result = await controller.prepare(
    {
      components: ["ffmpeg", "python"],
      directory: join(process.cwd(), "tools"),
      downloadDirectory: join(process.cwd(), "downloads"),
      mode: "install",
    },
    new AbortController().signal,
  ) as { results: Array<{ component: string; status: string; action?: string; message: string }> };
  assert.equal(installs, 0);
  assert.deepEqual(
    result.results.map((entry) => entry.status),
    ["manual_required", "manual_required"],
  );
  assert.deepEqual(
    result.results.map((entry) => entry.action),
    ["download", "download"],
  );
  assert.ok(result.results.every((entry) => entry.message.includes("Linux")));
});

test("runtime recovery failure invalidates cached health, redacts host paths, and blocks all installs", async (t) => {
  const root = await mkdtemp(join(process.cwd(), ".runtime-controller-recovery-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = new StateRepository(new MemoryConfigAccess());
  let inspections = 0;
  const fakeManager = manager({
    inspect: async () => {
      inspections += 1;
      return inspection({
        components: [
          component("ffmpeg", "ready"),
          component("python", "ready"),
          component("gpu"),
          component("msst"),
          component("rvc"),
          component("qq"),
        ],
        onboardingComplete: true,
        ...(inspections === 2
          ? { runtimePatch: { ffmpegPath: join(root, "unexpected-recovery-path.exe") } }
          : {}),
      });
    },
  });
  const controller = new RuntimeController({
    repo,
    manager: fakeManager,
    qqHealth: async () => ({ available: false, voiceApi: false, fileApi: false, detail: "未接入" }),
    logger: logger(),
  });
  await controller.inspect();
  controller.markRecoveryFailure(new Error(`无法恢复 ${join(root, "private-tools")}`));
  const recovered = await controller.inspect();
  assert.equal(inspections, 2);
  assert.equal(recovered.onboardingComplete, false);
  const managed = recovered.components.filter((entry) => entry.id === "ffmpeg" || entry.id === "python");
  assert.ok(managed.every((entry) => entry.status === "attention"));
  assert.equal(JSON.stringify(recovered.components).includes(root), false);
  assert.equal(JSON.stringify(recovered.components).includes("private-tools"), false);
  assert.equal((await repo.read()).settings.runtime.ffmpegPath, "");

  await assert.rejects(
    controller.prepare(
      {
        components: ["ffmpeg"],
        directory: join(root, "tools"),
        downloadDirectory: join(root, "downloads"),
        mode: "install",
      },
      new AbortController().signal,
    ),
    /尚未恢复/,
  );
});

test("runtime controller validates aborts and component input before invoking the manager", async () => {
  let installs = 0;
  const repo = new StateRepository(new MemoryConfigAccess());
  const controller = new RuntimeController({
    repo,
    manager: manager({
      install: async () => {
        installs += 1;
        throw new Error("must not run");
      },
    }),
    qqHealth: async () => ({ available: false, voiceApi: false, fileApi: false, detail: "未接入" }),
    logger: logger(),
  });
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    controller.prepare(
      {
        components: ["ffmpeg"],
        directory: join(process.cwd(), "tools"),
        downloadDirectory: join(process.cwd(), "downloads"),
        mode: "install",
      },
      aborted.signal,
    ),
  );
  assert.equal(installs, 0);
  assert.equal(DEFAULT_SETTINGS.directories.tools, "");
});

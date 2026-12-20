import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_SETTINGS } from "../../src/core/model.ts";
import {
  BUILTIN_RUNTIME_MANIFEST,
  RUNTIME_MANIFEST_FORMAT,
  validateRuntimeManifest,
} from "../../src/runtime/manifest.ts";
import { REQUIRED_RVC_FILES } from "../../src/training/rvc.ts";
import {
  inspectRuntime,
  RuntimeManager,
} from "../../src/runtime/manager.ts";
import { ControlledRuntimeInstaller, RuntimeInstallError } from "../../src/runtime/installer.ts";
import {
  FakeRuntimeProbe,
  testArchive,
  testManifest,
} from "./fixtures.ts";

async function withTemp(task: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "whale-runtime-manager-"));
  try {
    await task(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("built-in manifest pins only HTTPS packages with verified hashes", () => {
  assert.equal(BUILTIN_RUNTIME_MANIFEST.format, RUNTIME_MANIFEST_FORMAT);
  assert.deepEqual(
    BUILTIN_RUNTIME_MANIFEST.packages.map((entry) => entry.component).sort(),
    ["ffmpeg", "python"],
  );
  for (const entry of BUILTIN_RUNTIME_MANIFEST.packages) {
    assert.match(entry.sha256, /^[a-f0-9]{64}$/);
    assert.match(entry.sourceUrl, /^https:\/\//);
    assert.ok(entry.allowedOrigins.includes(new URL(entry.sourceUrl).origin));
    assert.ok(entry.requiredFiles.every((file) => !file.startsWith("/") && !file.includes("..")));
  }
  assert.throws(
    () =>
      validateRuntimeManifest({
        ...BUILTIN_RUNTIME_MANIFEST,
        packages: [{ ...BUILTIN_RUNTIME_MANIFEST.packages[0], sha256: "not-a-hash" }],
      }),
    /SHA-256/,
  );
  assert.throws(
    () =>
      validateRuntimeManifest({
        ...BUILTIN_RUNTIME_MANIFEST,
        packages: [{ ...BUILTIN_RUNTIME_MANIFEST.packages[0], sourceUrl: "http://example.test/a.zip" }],
      }),
    /HTTPS/,
  );
});

test("Linux inspection presents FFmpeg and Python as manual installs instead of Windows packages", async () => {
  const settings = structuredClone(DEFAULT_SETTINGS);
  const report = await inspectRuntime(settings, {
    probe: new FakeRuntimeProbe(),
    platformNode: "linux",
  });
  assert.equal(report.packagePlatform, undefined);
  assert.equal(report.onboardingComplete, false);
  assert.deepEqual(report.runtimePatch, {});

  for (const id of ["ffmpeg", "python"] as const) {
    const component = report.components.find((entry) => entry.id === id);
    assert.equal(component?.status, "missing");
    assert.equal(component?.install.mode, "manual");
    assert.equal(component?.install.action, "download");
    assert.equal(component?.install.packageId, undefined);
    assert.equal(component?.install.version, undefined);
    assert.match(component?.install.note ?? "", /Linux.*不支持.*一键安装/);
    assert.match(component?.message ?? "", /Linux.*不支持.*一键安装/);
    assert.match(component?.guideUrl ?? "", /^https:\/\//);
  }
  assert.equal(
    report.components.find((entry) => entry.id === "ffmpeg")?.guideUrl,
    "https://ffmpeg.org/download.html",
  );
  assert.equal(
    report.components.find((entry) => entry.id === "python")?.guideUrl,
    "https://www.python.org/downloads/source/",
  );
});

test("inspection discovers installed tools in the selected directory without exposing paths", async () => {
  await withTemp(async (toolsRoot) => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.directories.tools = toolsRoot;
    const probe = new FakeRuntimeProbe();
    const ffmpegRoot = join(toolsRoot, "ffmpeg-9.0.2");
    const ffmpeg = join(ffmpegRoot, "bin", "ffmpeg.exe");
    const ffprobe = join(ffmpegRoot, "bin", "ffprobe.exe");
    const python = join(toolsRoot, "python-3.11.9", "python.exe");
    probe.executables.add(ffmpeg);
    probe.executables.add(ffprobe);
    probe.executables.add(python);
    probe.pathNames.set("nvidia-smi", join(toolsRoot, "nvidia-smi.exe"));
    probe.executables.add(join(toolsRoot, "nvidia-smi.exe"));

    const report = await inspectRuntime(settings, {
      probe,
      platform: "win32-x64",
      platformNode: "win32",
    });
    const byId = new Map(report.components.map((component) => [component.id, component]));
    assert.equal(byId.get("ffmpeg")?.status, "ready");
    assert.equal(byId.get("python")?.status, "ready");
    assert.equal(byId.get("rvc")?.status, "missing");
    assert.equal(report.runtimePatch.ffmpegPath, ffmpeg);
    assert.equal(report.runtimePatch.ffprobePath, ffprobe);
    assert.equal(byId.get("python")?.message.includes("基础环境"), true);
    assert.equal(report.resolved.python, python);
    assert.equal(byId.get("ffmpeg")?.install.version, "9.0.2");
    assert.equal(byId.get("ffmpeg")?.install.mode, "managed");
    assert.equal(byId.get("ffmpeg")?.install.action, "install");
    assert.equal(byId.get("gpu")?.install.action, "download");
    assert.equal(byId.get("msst")?.install.action, "download");
    assert.equal(byId.get("rvc")?.install.action, "download");
    assert.match(byId.get("gpu")?.install.downloadUrl ?? "", /^https:\/\//);
    assert.ok(byId.get("ffmpeg")?.guideUrl?.startsWith("https://"));
    const publicText = JSON.stringify(report.components);
    assert.equal(publicText.includes(toolsRoot), false);
    assert.equal(/[A-Za-z]:\\/.test(publicText), false);
  });
});

test("bounded discovery recognizes nested FFmpeg, MSST, harmony and RVC installations", async () => {
  await withTemp(async (root) => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    const probe = new FakeRuntimeProbe();
    const touch = async (path: string, executable = false) => {
      if (executable) probe.executables.add(path);
      else probe.files.add(path);
    };

    const ffmpegRoot = join(root, "tools", "ffmpeg");
    const ffmpeg = join(ffmpegRoot, "ffmpeg.exe");
    const ffprobe = join(ffmpegRoot, "ffprobe.exe");
    await mkdir(ffmpegRoot, { recursive: true });
    await Promise.all([touch(ffmpeg, true), touch(ffprobe, true)]);

    const msstRoot = join(root, "MusicTools", "01_人声分离_MSST-GUI");
    const msstPython = join(msstRoot, "env", "python.exe");
    const msstScript = join(msstRoot, "inference.py");
    const msstConfig = join(
      msstRoot,
      "configs",
      "config_vocals_mel_band_roformer_kim.yaml",
    );
    const msstModel = join(msstRoot, "pretrain", "MelBandRoformer_kim.ckpt");
    const karaokeConfig = join(
      msstRoot,
      "configs",
      "config_karaoke_becruily.yaml",
    );
    const karaokeModel = join(
      msstRoot,
      "pretrain",
      "mel_band_roformer_karaoke_becruily.ckpt",
    );
    await Promise.all([
      mkdir(join(msstRoot, "env"), { recursive: true }),
      mkdir(join(msstRoot, "configs"), { recursive: true }),
      mkdir(join(msstRoot, "pretrain"), { recursive: true }),
    ]);
    await Promise.all([
      touch(msstPython, true),
      touch(msstScript),
      touch(msstConfig),
      touch(msstModel),
      touch(karaokeConfig),
      touch(karaokeModel),
    ]);

    const rvcRoot = join(root, "voice-runtime", "RVC");
    const rvcPython = join(root, "voice-runtime", "py312", "python.exe");
    const rvcCli = join(rvcRoot, "infer", "cli.py");
    await Promise.all([
      mkdir(join(rvcRoot, "infer"), { recursive: true }),
      mkdir(join(root, "voice-runtime", "py312"), { recursive: true }),
    ]);
    await Promise.all([touch(rvcPython, true), touch(rvcCli)]);
    for (const relativePath of REQUIRED_RVC_FILES) {
      await touch(join(rvcRoot, ...relativePath.split("/")));
    }
    const nvidiaSmi = join(root, "nvidia-smi.exe");
    await touch(nvidiaSmi, true);
    probe.pathNames.set("nvidia-smi", nvidiaSmi);

    const report = await inspectRuntime(settings, {
      probe,
      platform: "win32-x64",
      platformNode: "win32",
      discoveryRoots: [root],
    });
    const byId = new Map(
      report.components.map((component) => [component.id, component]),
    );
    assert.equal(byId.get("gpu")?.status, "ready");
    assert.equal(byId.get("ffmpeg")?.status, "ready");
    assert.equal(byId.get("python")?.status, "ready");
    assert.equal(byId.get("msst")?.status, "ready");
    assert.equal(byId.get("rvc")?.status, "ready");
    assert.equal(byId.get("rvc")?.trainingReady, true);
    assert.equal(report.onboardingComplete, true);
    assert.equal(report.runtimePatch.ffmpegPath, ffmpeg);
    assert.equal(report.runtimePatch.ffprobePath, ffprobe);
    assert.equal(report.runtimePatch.msstRoot, msstRoot);
    assert.equal(report.runtimePatch.msstPythonPath, msstPython);
    assert.equal(report.runtimePatch.msstConfigPath, msstConfig);
    assert.equal(report.runtimePatch.msstModelPath, msstModel);
    assert.equal(report.runtimePatch.karaokeConfigPath, karaokeConfig);
    assert.equal(report.runtimePatch.karaokeModelPath, karaokeModel);
    assert.equal(report.runtimePatch.rvcRoot, rvcRoot);
    assert.equal(report.runtimePatch.rvcPythonPath, rvcPython);
    assert.equal(report.runtimePatch.rvcCliPath, rvcCli);
    assert.equal(JSON.stringify(report.components).includes(root), false);
  });
});

test("Linux discovery recognizes bin executables, venv Python, and RVC pretrained resources", async () => {
  await withTemp(async (root) => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.directories.tools = root;
    const probe = new FakeRuntimeProbe();
    const touch = async (path: string, executable = false) => {
      if (executable) probe.executables.add(path);
      else probe.files.add(path);
    };

    const ffmpegRoot = join(root, "ffmpeg");
    const ffmpeg = join(ffmpegRoot, "bin", "ffmpeg");
    const ffprobe = join(ffmpegRoot, "bin", "ffprobe");
    await mkdir(join(ffmpegRoot, "bin"), { recursive: true });

    const msstRoot = join(root, "msst");
    const msstPython = join(msstRoot, "env", "bin", "python3");
    const msstScript = join(msstRoot, "inference.py");
    const msstConfig = join(
      msstRoot,
      "configs",
      "config_vocals_mel_band_roformer_kim.yaml",
    );
    const msstModel = join(msstRoot, "pretrain", "MelBandRoformer_kim.ckpt");
    await Promise.all([
      mkdir(join(msstRoot, "env"), { recursive: true }),
      mkdir(join(msstRoot, "configs"), { recursive: true }),
      mkdir(join(msstRoot, "pretrain"), { recursive: true }),
    ]);

    const rvcParent = join(root, "rvc");
    const rvcRoot = join(rvcParent, "RVC");
    const rvcPython = join(rvcParent, "py312", "bin", "python");
    const rvcCli = join(rvcRoot, "infer", "cli.py");
    await Promise.all([
      mkdir(join(rvcRoot, "infer"), { recursive: true }),
      mkdir(join(rvcParent, "py312"), { recursive: true }),
    ]);
    await Promise.all([
      touch(ffmpeg, true),
      touch(ffprobe, true),
      touch(msstPython, true),
      touch(msstScript),
      touch(msstConfig),
      touch(msstModel),
      touch(rvcPython, true),
      touch(rvcCli),
      ...REQUIRED_RVC_FILES.map((relativePath) =>
        touch(join(rvcRoot, ...relativePath.split("/")))
      ),
    ]);
    const nvidiaSmi = join(root, "nvidia-smi");
    await touch(nvidiaSmi, true);
    probe.pathNames.set("nvidia-smi", nvidiaSmi);

    const report = await inspectRuntime(settings, {
      probe,
      platformNode: "linux",
    });
    const byId = new Map(
      report.components.map((component) => [component.id, component]),
    );
    assert.equal(report.packagePlatform, undefined);
    for (const id of ["gpu", "ffmpeg", "python", "msst", "rvc"] as const) {
      assert.equal(byId.get(id)?.status, "ready");
    }
    assert.equal(byId.get("ffmpeg")?.install.mode, "manual");
    assert.equal(byId.get("python")?.install.mode, "manual");
    assert.equal(byId.get("rvc")?.trainingReady, true);
    assert.equal(report.onboardingComplete, true);
    assert.equal(report.runtimePatch.ffmpegPath, ffmpeg);
    assert.equal(report.runtimePatch.ffprobePath, ffprobe);
    assert.equal(report.runtimePatch.msstPythonPath, msstPython);
    assert.equal(report.runtimePatch.msstRoot, msstRoot);
    assert.equal(report.runtimePatch.rvcPythonPath, rvcPython);
    assert.equal(report.runtimePatch.rvcRoot, rvcRoot);
    assert.equal(report.runtimePatch.rvcCliPath, rvcCli);
    assert.equal(JSON.stringify(report.components).includes(root), false);
  });
});

test("RVC inference without a private model does not block safe onboarding", async () => {
  await withTemp(async (root) => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.runtime.ffmpegPath = join(root, "ffmpeg.exe");
    settings.runtime.ffprobePath = join(root, "ffprobe.exe");
    settings.runtime.msstPythonPath = join(root, "python.exe");
    settings.runtime.msstRoot = join(root, "msst");
    settings.runtime.msstScriptPath = join(root, "msst", "inference.py");
    settings.runtime.msstConfigPath = join(root, "msst", "config.yaml");
    settings.runtime.msstModelPath = join(root, "msst", "model.ckpt");
    settings.runtime.rvcPythonPath = join(root, "python.exe");
    settings.runtime.rvcRoot = join(root, "rvc");
    settings.runtime.rvcCliPath = join(root, "rvc", "infer", "cli.py");
    const probe = new FakeRuntimeProbe();
    for (const path of [
      settings.runtime.ffmpegPath,
      settings.runtime.ffprobePath,
      settings.runtime.msstPythonPath,
      settings.runtime.rvcPythonPath,
      join(root, "nvidia-smi.exe"),
    ]) {
      probe.executables.add(path);
    }
    for (const path of [
      settings.runtime.msstScriptPath,
      settings.runtime.msstConfigPath,
      settings.runtime.msstModelPath,
      settings.runtime.rvcCliPath,
    ]) {
      probe.files.add(path);
    }
    probe.pathNames.set("nvidia-smi", join(root, "nvidia-smi.exe"));
    const report = await inspectRuntime(settings, {
      probe,
      platform: "win32-x64",
      platformNode: "win32",
    });
    const rvc = report.components.find((component) => component.id === "rvc");
    assert.equal(rvc?.status, "ready");
    assert.equal(rvc?.trainingReady, false);
    assert.match(rvc?.message ?? "", /内置大肥鱼|自训音色/);
    assert.equal(report.onboardingComplete, true);
    assert.equal(report.runtimePatch.rvcModelPath, undefined);
    const text = JSON.stringify(report.components);
    assert.equal(text.includes(root), false);
  });
});

test("stale FFmpeg paths migrate to verified PATH fallbacks without leaking paths", async () => {
  await withTemp(async (root) => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    const movedFfmpeg = join(root, "moved", "ffmpeg.exe");
    const brokenFfprobe = join(root, "moved", "ffprobe.exe");
    const freshFfmpeg = join(root, "system", "ffmpeg.exe");
    const freshFfprobe = join(root, "system", "ffprobe.exe");
    settings.runtime.ffmpegPath = movedFfmpeg;
    settings.runtime.ffprobePath = brokenFfprobe;

    const probe = new FakeRuntimeProbe();
    probe.executables.add(brokenFfprobe);
    probe.executables.add(freshFfmpeg);
    probe.executables.add(freshFfprobe);
    probe.runResults.set(brokenFfprobe, false);
    probe.pathNames.set("ffmpeg", freshFfmpeg);
    probe.pathNames.set("ffprobe", freshFfprobe);

    const report = await inspectRuntime(settings, {
      probe,
      platform: "win32-x64",
      platformNode: "win32",
    });
    const ffmpeg = report.components.find((component) => component.id === "ffmpeg");
    assert.equal(ffmpeg?.status, "ready");
    assert.equal(report.runtimePatch.ffmpegPath, freshFfmpeg);
    assert.equal(report.runtimePatch.ffprobePath, freshFfprobe);
    assert.equal(report.runtimeReplaceFrom?.ffmpegPath, movedFfmpeg);
    assert.equal(report.runtimeReplaceFrom?.ffprobePath, brokenFfprobe);
    assert.equal(JSON.stringify(report.components).includes(root), false);
  });
});

test("Linux inspection accepts python3 from PATH for MSST and RVC", async () => {
  await withTemp(async (root) => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    const python3 = join(root, "system", "python3");
    const msstRoot = join(root, "msst");
    const msstScript = join(msstRoot, "inference.py");
    const msstConfig = join(msstRoot, "config.yaml");
    const msstModel = join(msstRoot, "model.ckpt");
    const rvcRoot = join(root, "rvc");
    const rvcCli = join(rvcRoot, "infer", "cli.py");
    settings.runtime.ffmpegPath = join(root, "ffmpeg");
    settings.runtime.ffprobePath = join(root, "ffprobe");
    settings.runtime.msstRoot = msstRoot;
    settings.runtime.msstScriptPath = msstScript;
    settings.runtime.msstConfigPath = msstConfig;
    settings.runtime.msstModelPath = msstModel;
    settings.runtime.rvcRoot = rvcRoot;
    settings.runtime.rvcCliPath = rvcCli;

    const probe = new FakeRuntimeProbe();
    for (const executable of [
      settings.runtime.ffmpegPath,
      settings.runtime.ffprobePath,
      python3,
    ]) {
      probe.executables.add(executable);
    }
    for (const file of [
      msstScript,
      msstConfig,
      msstModel,
      rvcCli,
      ...REQUIRED_RVC_FILES.map((relativePath) =>
        join(rvcRoot, ...relativePath.split("/"))
      ),
    ]) {
      probe.files.add(file);
    }
    probe.pathNames.set("python3", python3);

    const report = await inspectRuntime(settings, {
      probe,
      platformNode: "linux",
    });
    const byId = new Map(
      report.components.map((component) => [component.id, component]),
    );
    assert.equal(byId.get("python")?.status, "ready");
    assert.equal(byId.get("msst")?.status, "ready");
    assert.equal(byId.get("rvc")?.status, "ready");
    assert.equal(byId.get("rvc")?.trainingReady, true);
    assert.equal(report.resolved.python, python3);
    assert.equal(report.runtimePatch.msstPythonPath, python3);
    assert.equal(report.runtimePatch.rvcPythonPath, python3);
  });
});

test("stale configured paths migrate to scanned tools when PATH has no fallback", async () => {
  await withTemp(async (root) => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    const stale = join(root, "moved");
    settings.runtime.ffmpegPath = join(stale, "ffmpeg.exe");
    settings.runtime.ffprobePath = join(stale, "ffprobe.exe");
    settings.runtime.msstPythonPath = join(stale, "msst-python.exe");
    settings.runtime.rvcPythonPath = join(stale, "rvc-python.exe");

    const ffmpegRoot = join(root, "tools", "ffmpeg");
    const ffmpeg = join(ffmpegRoot, "ffmpeg.exe");
    const ffprobe = join(ffmpegRoot, "ffprobe.exe");
    const msstRoot = join(root, "MusicTools", "01_人声分离_MSST-GUI");
    const msstPython = join(msstRoot, "env", "python.exe");
    const msstScript = join(msstRoot, "inference.py");
    const msstConfig = join(
      msstRoot,
      "configs",
      "config_vocals_mel_band_roformer_kim.yaml",
    );
    const msstModel = join(msstRoot, "pretrain", "MelBandRoformer_kim.ckpt");
    const rvcParent = join(root, "voice-runtime");
    const rvcRoot = join(rvcParent, "RVC");
    const rvcPython = join(rvcParent, "py312", "python.exe");
    const rvcCli = join(rvcRoot, "infer", "cli.py");
    const probe = new FakeRuntimeProbe();
    for (const directory of [
      ffmpegRoot,
      join(msstRoot, "env"),
      join(msstRoot, "configs"),
      join(msstRoot, "pretrain"),
      join(rvcRoot, "infer"),
      join(rvcParent, "py312"),
    ]) {
      await mkdir(directory, { recursive: true });
    }
    for (const executable of [ffmpeg, ffprobe, msstPython, rvcPython]) {
      probe.executables.add(executable);
    }
    for (const file of [msstScript, msstConfig, msstModel, rvcCli]) {
      probe.files.add(file);
    }

    const report = await inspectRuntime(settings, {
      probe,
      platform: "win32-x64",
      platformNode: "win32",
      discoveryRoots: [root],
    });
    for (const id of ["ffmpeg", "python", "msst", "rvc"]) {
      assert.equal(
        report.components.find((component) => component.id === id)?.status,
        "ready",
      );
    }
    assert.equal(report.runtimePatch.ffmpegPath, ffmpeg);
    assert.equal(report.runtimePatch.ffprobePath, ffprobe);
    assert.equal(report.runtimePatch.msstPythonPath, msstPython);
    assert.equal(report.runtimePatch.rvcPythonPath, rvcPython);
    assert.equal(report.runtimeReplaceFrom?.ffmpegPath, settings.runtime.ffmpegPath);
    assert.equal(report.runtimeReplaceFrom?.ffprobePath, settings.runtime.ffprobePath);
    assert.equal(
      report.runtimeReplaceFrom?.msstPythonPath,
      settings.runtime.msstPythonPath,
    );
    assert.equal(
      report.runtimeReplaceFrom?.rvcPythonPath,
      settings.runtime.rvcPythonPath,
    );
  });
});

test("executable path matching follows Linux case sensitivity and Windows case insensitivity", async () => {
  await withTemp(async (root) => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.directories.tools = root;
    const configuredRoot = join(root, "FFmpeg");
    const actualRoot = join(root, "ffmpeg");
    const configuredFfmpeg = join(configuredRoot, "bin", "ffmpeg");
    const configuredFfprobe = join(configuredRoot, "bin", "ffprobe");
    const actualFfmpeg = join(actualRoot, "bin", "ffmpeg");
    const actualFfprobe = join(actualRoot, "bin", "ffprobe");
    settings.runtime.ffmpegPath = configuredFfmpeg;
    settings.runtime.ffprobePath = configuredFfprobe;
    await mkdir(join(actualRoot, "bin"), { recursive: true });
    const probe = new FakeRuntimeProbe();
    probe.executables.add(actualFfmpeg);
    probe.executables.add(actualFfprobe);

    const linuxReport = await inspectRuntime(settings, {
      probe,
      platformNode: "linux",
    });
    assert.equal(linuxReport.runtimePatch.ffmpegPath, actualFfmpeg);
    assert.equal(linuxReport.runtimePatch.ffprobePath, actualFfprobe);
    assert.equal(linuxReport.runtimeReplaceFrom?.ffmpegPath, configuredFfmpeg);
    assert.equal(linuxReport.runtimeReplaceFrom?.ffprobePath, configuredFfprobe);

    const windowsReport = await inspectRuntime(settings, {
      probe,
      platform: "win32-x64",
      platformNode: "win32",
    });
    assert.equal(windowsReport.runtimePatch.ffmpegPath, undefined);
    assert.equal(windowsReport.runtimePatch.ffprobePath, undefined);
    assert.equal(windowsReport.runtimeReplaceFrom?.ffmpegPath, undefined);
    assert.equal(windowsReport.runtimeReplaceFrom?.ffprobePath, undefined);
  });
});

test("MSST health requires an existing inferred config and working Python dependencies", async () => {
  await withTemp(async (root) => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    const msstRoot = join(root, "msst");
    const msstPython = join(root, "python.exe");
    const msstScript = join(msstRoot, "inference.py");
    const msstModel = join(msstRoot, "pretrain", "MelBandRoformer_kim.ckpt");
    const msstConfig = join(
      msstRoot,
      "configs",
      "config_vocals_mel_band_roformer_kim.yaml",
    );
    settings.runtime.msstRoot = msstRoot;
    settings.runtime.msstPythonPath = msstPython;
    settings.runtime.msstScriptPath = msstScript;
    settings.runtime.msstModelPath = msstModel;

    const probe = new FakeRuntimeProbe();
    probe.executables.add(msstPython);
    probe.files.add(msstScript);
    probe.files.add(msstModel);
    const missingConfig = await inspectRuntime(settings, {
      probe,
      platform: "win32-x64",
      platformNode: "win32",
    });
    const configComponent = missingConfig.components.find(
      (component) => component.id === "msst",
    );
    assert.equal(configComponent?.status, "missing");
    assert.match(configComponent?.detail ?? "", /YAML 配置/);

    const missingDependencyProbe = new FakeRuntimeProbe({
      runPredicate: (_binary, args) =>
        !(args[0] === "-c" && args[1]?.includes("librosa")),
    });
    missingDependencyProbe.executables.add(msstPython);
    missingDependencyProbe.files.add(msstScript);
    missingDependencyProbe.files.add(msstModel);
    missingDependencyProbe.files.add(msstConfig);
    const missingDependency = await inspectRuntime(settings, {
      probe: missingDependencyProbe,
      platform: "win32-x64",
      platformNode: "win32",
    });
    const dependencyComponent = missingDependency.components.find(
      (component) => component.id === "msst",
    );
    assert.equal(dependencyComponent?.status, "missing");
    assert.match(dependencyComponent?.detail ?? "", /运行依赖/);

    const healthyProbe = new FakeRuntimeProbe();
    healthyProbe.executables.add(msstPython);
    healthyProbe.files.add(msstScript);
    healthyProbe.files.add(msstModel);
    healthyProbe.files.add(msstConfig);
    const healthy = await inspectRuntime(settings, {
      probe: healthyProbe,
      platform: "win32-x64",
      platformNode: "win32",
    });
    assert.equal(
      healthy.components.find((component) => component.id === "msst")?.status,
      "ready",
    );
  });
});

test("verified PATH Python is persisted for each tool while failed dependency probes are not", async () => {
  await withTemp(async (root) => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.runtime.ffmpegPath = join(root, "ffmpeg.exe");
    settings.runtime.ffprobePath = join(root, "ffprobe.exe");
    settings.runtime.msstRoot = join(root, "msst");
    settings.runtime.msstScriptPath = join(root, "msst", "inference.py");
    settings.runtime.msstConfigPath = join(root, "msst", "config.yaml");
    settings.runtime.msstModelPath = join(root, "msst", "model.ckpt");
    settings.runtime.rvcRoot = join(root, "rvc");
    settings.runtime.rvcCliPath = join(root, "rvc", "infer", "cli.py");
    const pathPython = join(root, "path-python", "python.exe");
    const probe = new FakeRuntimeProbe({
      runPredicate: (_binary, args) => args[0] !== "-c",
    });
    for (const path of [
      settings.runtime.ffmpegPath,
      settings.runtime.ffprobePath,
      pathPython,
    ]) {
      probe.executables.add(path);
    }
    for (const path of [
      settings.runtime.msstScriptPath,
      settings.runtime.msstConfigPath,
      settings.runtime.msstModelPath,
      settings.runtime.rvcCliPath,
    ]) {
      probe.files.add(path);
    }
    probe.pathNames.set("python", pathPython);

    const rejected = await inspectRuntime(settings, {
      probe,
      platform: "win32-x64",
      platformNode: "win32",
    });
    assert.equal(rejected.runtimePatch.msstPythonPath, undefined);
    assert.equal(rejected.runtimePatch.rvcPythonPath, undefined);

    const healthyProbe = new FakeRuntimeProbe();
    healthyProbe.executables.add(settings.runtime.ffmpegPath);
    healthyProbe.executables.add(settings.runtime.ffprobePath);
    healthyProbe.executables.add(pathPython);
    for (const path of [
      settings.runtime.msstScriptPath,
      settings.runtime.msstConfigPath,
      settings.runtime.msstModelPath,
      settings.runtime.rvcCliPath,
    ]) {
      healthyProbe.files.add(path);
    }
    healthyProbe.pathNames.set("python", pathPython);
    const accepted = await inspectRuntime(settings, {
      probe: healthyProbe,
      platform: "win32-x64",
      platformNode: "win32",
    });
    assert.equal(accepted.runtimePatch.msstPythonPath, pathPython);
    assert.equal(accepted.runtimePatch.rvcPythonPath, pathPython);
    assert.equal(accepted.resolved.python, pathPython);
    assert.equal(
      accepted.components.find((component) => component.id === "msst")?.status,
      "ready",
    );
    assert.equal(
      accepted.components.find((component) => component.id === "rvc")?.status,
      "ready",
    );
  });
});

test("manager skips an already-ready component and rejects manual-only installs", async () => {
  await withTemp(async (root) => {
    const archive = testArchive();
    const manifest = testManifest(archive);
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.runtime.ffmpegPath = join(root, "ffmpeg.exe");
    settings.runtime.ffprobePath = join(root, "ffprobe.exe");
    const probe = new FakeRuntimeProbe();
    probe.executables.add(settings.runtime.ffmpegPath);
    probe.executables.add(settings.runtime.ffprobePath);
    let installerCreated = 0;
    const manager = new RuntimeManager(() => settings, {
      probe,
      manifest: {
        ...manifest,
        packages: [
          {
            ...manifest.packages[0]!,
            component: "ffmpeg",
            id: "test-ffmpeg",
            installDirectory: "ffmpeg-test",
          },
        ],
      },
      platform: "win32-x64",
      installerFactory: () => {
        installerCreated += 1;
        return new ControlledRuntimeInstaller({
          probe,
          manifest,
          platform: "win32-x64",
          freeBytes: async () => BigInt(1024 * 1024 * 1024),
        });
      },
    });
    const result = await manager.install({
      component: "ffmpeg",
      installDirectory: root,
    });
    assert.equal(result.install.status, "skipped");
    assert.equal(result.install.executables["bin/ffmpeg.exe"], settings.runtime.ffmpegPath);
    assert.equal(installerCreated, 0);
    await assert.rejects(
      manager.install({ component: "rvc", installDirectory: root }),
      (error: unknown) => error instanceof RuntimeInstallError && error.code === "PACKAGE_UNAVAILABLE",
    );
  });
});

test("manager applies a verified install to settings only through the returned patch", async () => {
  await withTemp(async (root) => {
    const probe = new FakeRuntimeProbe();
    const installedPython = join(root, "python-3.11.9", "python.exe");
    const manager = new RuntimeManager(() => structuredClone(DEFAULT_SETTINGS), {
      probe,
      manifest: BUILTIN_RUNTIME_MANIFEST,
      platform: "win32-x64",
      installerFactory: () => ({
        packageFor: () => BUILTIN_RUNTIME_MANIFEST.packages[1],
        recover: async () => 0,
        install: async (request) => {
          probe.executables.add(installedPython);
          return {
            component: request.component,
            packageId: "python-3.11.9-embed-win64",
            version: "3.11.9",
            status: "installed",
            installedRoot: join(root, "python-3.11.9"),
            executables: {
              "python.exe": installedPython,
            },
          };
        },
      }),
    });
    const result = await manager.install({
      component: "python",
      installDirectory: root,
      downloadDirectory: join(root, "downloads"),
    });
    assert.deepEqual(result.runtimePatch, {});
    assert.equal(result.install.status, "installed");
    assert.equal(result.report.resolved.python, installedPython);
    assert.equal(
      result.report.components.find((component) => component.id === "python")?.status,
      "ready",
    );
  });
});

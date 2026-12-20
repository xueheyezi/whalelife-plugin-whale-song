/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Context } from "whalelife";
import { AsyncGpuMutex } from "./training/mutex.ts";
import { TrainingCoordinator } from "./training/coordinator.ts";
import { FileTrainingRepository } from "./training/repository.ts";
import type { TrainingEnvironment } from "./training/types.ts";
import { HostTrainingVoiceWriter, WebTrainingController } from "./training/index.ts";
import { TrainingRouter } from "./training/router.ts";
import { StateRepository } from "./core/store.ts";
import type { DirectoryConfig, StateRoot } from "./core/model.ts";
import { applySettingsPatch } from "./core/settings.ts";
import { ExternalEngineController } from "./external/controller.ts";
import { ExternalEngineConfigRepository } from "./external/repository.ts";
import { ExternalTrainingCoordinator } from "./external/training-coordinator.ts";
import { AtomicExternalTrainingRepository } from "./external/training-repository.ts";
import { ExternalHttpTransport } from "./external/transport.ts";
import { JobQueue, type CoverWorker, type ExperienceRecorder } from "./jobs/queue.ts";
import {
  PythonRvcImportValidator,
  VoiceImportService,
} from "./library/voice-import.ts";
import { BuiltinDfyVoiceInstaller } from "./library/builtin-voice-installer.ts";
import { CoverCoordinator } from "./pipeline/coordinator.ts";
import { OfficialQQPublisher, QQServiceRegistry, type QQService } from "./qq/bridge.ts";
import { registerQQTools } from "./qq/tools.ts";
import { RuntimeController } from "./runtime/controller.ts";
import { RuntimeManager } from "./runtime/manager.ts";
import { WhaleSongActions, type WebTrainingAdapter } from "./web/actions.ts";
import { WhaleSongWeb } from "./web/server.ts";
import { UploadStore } from "./web/uploads.ts";

/**
 * Internal uploads and temporary RVC work use a private host-level directory.
 * The profile suffix comes from the host-backed plugin state token, so separate
 * WhaleLife profiles do not share uploads while updates keep their queue data.
 */
export function resolveInternalDataRoot(
  state: Pick<StateRoot, "csrfToken">,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const override = environment.WHALE_SONG_DATA_DIR?.trim();
  if (override) return resolve(override);
  let base: string;
  if (process.platform === "win32") {
    const localAppData = environment.LOCALAPPDATA?.trim();
    base = localAppData && isAbsolute(localAppData)
      ? localAppData
      : join(homedir(), "AppData", "Local");
    base = join(base, "WhaleLife", "WhaleSong");
  } else if (process.platform === "darwin") {
    base = join(homedir(), "Library", "Application Support", "WhaleLife", "WhaleSong");
  } else {
    const xdg = environment.XDG_DATA_HOME?.trim();
    base = xdg && isAbsolute(xdg)
      ? xdg
      : join(homedir(), ".local", "share");
    base = join(base, "whalelife", "whale-song");
  }
  return join(resolve(base), "profiles", state.csrfToken.slice(0, 24));
}

export type DefaultWorkspaceDirectories = DirectoryConfig;

/**
 * Gives first-run users a complete, writable workspace immediately. Their
 * existing choices are never overwritten, and all values stay host-only until
 * an explicit local action reads the configuration.
 */
export function resolveDefaultWorkspaceDirectories(
  state: Pick<StateRoot, "csrfToken">,
  environment: NodeJS.ProcessEnv = process.env,
): DefaultWorkspaceDirectories {
  const root = join(resolveInternalDataRoot(state, environment), "workspace");
  return {
    tools: join(root, "tools"),
    songs: join(root, "songs"),
    exports: join(root, "exports"),
    voices: join(root, "voices"),
  };
}

export async function ensureDefaultWorkspaceDirectories(
  repo: StateRepository,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<DefaultWorkspaceDirectories> {
  const current = await repo.read();
  const defaults = resolveDefaultWorkspaceDirectories(current, environment);
  const missing = (Object.keys(defaults) as Array<keyof DirectoryConfig>).filter(
    (key) => !current.settings.directories[key],
  );
  for (const key of missing) {
    await mkdir(defaults[key], { recursive: true, mode: 0o700 });
  }
  if (!missing.length) return current.settings.directories;
  const patch = Object.fromEntries(
    missing.map((key) => [key, defaults[key]]),
  ) as Partial<DirectoryConfig>;
  const updated = await repo.update((state) => {
    state.settings = applySettingsPatch(state, {
      directories: patch,
    });
    return structuredClone(state.settings.directories);
  });
  return updated;
}

/**
 * The plugin is normally installed as
 * `<install-root>/<WhaleLife>/plugins/<plugin>`. Existing audio tools often
 * live beside the WhaleLife folder, so inspecting that bounded parent once at
 * startup lets local upgrades recognize an environment the user already owns.
 * No other plugin's data or configuration is read.
 */
export function resolveEnvironmentDiscoveryRoots(
  environment: NodeJS.ProcessEnv = process.env,
  moduleUrl: string = import.meta.url,
): string[] {
  const explicit = environment.WHALE_SONG_DISCOVERY_ROOTS?.trim();
  if (explicit) {
    return [...new Set(
      explicit
        .split(process.platform === "win32" ? ";" : ":")
        .map((entry) => entry.trim().replace(/^"|"$/g, ""))
        .filter((entry) => entry && isAbsolute(entry))
        .map((entry) => resolve(entry)),
    )];
  }
  if (moduleUrl.startsWith("file:")) {
    try {
      const pluginRoot = dirname(dirname(fileURLToPath(moduleUrl)));
      const pluginsRoot = dirname(pluginRoot);
      if (basename(pluginsRoot).toLowerCase() === "plugins") {
        const hostRoot = dirname(pluginsRoot);
        const parent = dirname(hostRoot);
        const safeParent =
          parent !== hostRoot &&
          parent !== homedir() &&
          dirname(parent) !== parent;
        return safeParent ? [parent] : [];
      }
    } catch {
      // Fall through to no automatic root when the module URL is synthetic.
    }
  }
  return [];
}

function unavailableTraining(message: string): WebTrainingAdapter {
  return {
    async start() {
      throw new Error(message);
    },
    async cancel() {
      throw new Error(message);
    },
    async resume() {
      throw new Error(message);
    },
    async listJobs() {
      return [];
    },
    async estimate(steps) {
      return {
        minutesFor100Steps: Math.max(1, Math.round(steps * 0.18)),
        measured: false,
      };
    },
  };
}

export function shouldRetainTrainingUpload(
  state: {
    initialized: boolean;
    local: Pick<TrainingCoordinator, "protectsUpload">;
    external: Pick<ExternalTrainingCoordinator, "protectsUpload">;
  },
  upload: { id?: string; tempPath: string },
): boolean {
  if (!state.initialized) return true;
  return (
    state.local.protectsUpload(upload) ||
    state.external.protectsUpload(upload)
  );
}

export async function apply(ctx: Context): Promise<void> {
  const repo = new StateRepository(ctx.config, "state.json");
  let state = await repo.read();
  let cachedSettings = state.settings;
  const stopStateCache = repo.onChanged((next) => {
    cachedSettings = next.settings;
  });

  const dataRoot = resolveInternalDataRoot(state);
  await mkdir(dataRoot, { recursive: true, mode: 0o700 });
  await ensureDefaultWorkspaceDirectories(repo);
  state = await repo.read();
  cachedSettings = state.settings;
  const uploadsRoot = resolve(dataRoot, "uploads");
  const uploads = new UploadStore({
    root: uploadsRoot,
    repo,
    maxUploadBytes: () => cachedSettings.maxUploadBytes,
    maxCollectionBytes: () => cachedSettings.maxTrainingCollectionBytes,
  });
  const builtinVoiceInstaller = new BuiltinDfyVoiceInstaller({
    repo,
    voicesRoot: () => cachedSettings.directories.voices,
  });
  try {
    await builtinVoiceInstaller.reconcile();
  } catch (error) {
    ctx.logger.warn("鲸鱼歌声无法核对本机大肥鱼音色文件，将等待用户重新安装", {
      code: "builtin_voice_reconcile",
      error: error instanceof Error ? error.name : "unknown",
    });
  }

  const qqRegistry = new QQServiceRegistry();
  const runtimeManager = new RuntimeManager(() => cachedSettings, {
    discoveryRoots: resolveEnvironmentDiscoveryRoots(),
  });
  const runtimeController = new RuntimeController({
    repo,
    manager: runtimeManager,
    qqHealth: () => qqRegistry.health(),
    logger: ctx.logger,
  });
  await runtimeController.inspect();
  if (cachedSettings.directories.tools) {
    try {
      await runtimeManager.recover(cachedSettings.directories.tools);
      await runtimeController.inspect(true);
    } catch (error) {
      runtimeController.markRecoveryFailure(error);
    }
  }

  const gpuMutex = new AsyncGpuMutex();
  const externalConfigs = new ExternalEngineConfigRepository(ctx.config);
  const externalTransport = new ExternalHttpTransport();
  const externalEngine = new ExternalEngineController({
    repo,
    configs: externalConfigs,
    transport: externalTransport,
    logger: ctx.logger,
  });
  await externalEngine.reconcileMountedVoice();
  const coordinator = new CoverCoordinator({
    repo,
    dataRoot,
    external: externalEngine,
  });
  const coverWorker: CoverWorker = {
    async run(job, progress) {
      const execution =
        job.execution ?? job.request.execution ?? { backend: "local" as const };
      if (execution.backend === "external") {
        return coordinator.run(job, progress);
      }
      const lease = await gpuMutex.acquire(progress.signal);
      try {
        return await coordinator.run(job, progress);
      } finally {
        await lease.release();
      }
    },
    async cancel(job, progress) {
      return coordinator.cancel(job, progress);
    },
  };
  const publisher = new OfficialQQPublisher(
    qqRegistry,
    () => cachedSettings.maxQQVoiceBytes,
    async (sessionId) =>
      typeof ctx.sessions?.current === "function" &&
      (await ctx.sessions.current()) === sessionId,
  );
  const experiences: ExperienceRecorder | undefined =
    ctx.memory && typeof ctx.memory.recordExperience === "function"
      ? {
          async record(sessionId, eventId, outcome, text, occurredAt) {
            await ctx.memory!.recordExperience(sessionId, {
              event_id: eventId,
              outcome,
              text,
              origin: { platform: "QQ 私聊", action: "鲸鱼歌声点唱" },
              occurred_at: occurredAt,
            });
          },
        }
      : undefined;
  const queue = new JobQueue({
    repo,
    worker: coverWorker,
    publisher,
    ...(experiences ? { experiences } : {}),
    logger: ctx.logger,
    lifetime: ctx.signal,
    router: () => externalEngine.route(),
    routeGuard: (work) => externalEngine.withCoverRouteGuard(work),
  });
  await queue.recover();
  queue.start();

  const trainingEnvironment: TrainingEnvironment = {
    get ffmpeg() {
      return cachedSettings.runtime.ffmpegPath;
    },
    get ffprobe() {
      return cachedSettings.runtime.ffprobePath;
    },
    get rvcPython() {
      return cachedSettings.runtime.rvcPythonPath;
    },
    get rvcRoot() {
      return cachedSettings.runtime.rvcRoot;
    },
  };
  const voiceWriter = new HostTrainingVoiceWriter(
    repo,
    () => cachedSettings.directories.voices,
  );
  const training = new TrainingCoordinator({
    repository: new FileTrainingRepository(join(dataRoot, "training-state.json")),
    environment: trainingEnvironment,
    gpuMutex,
    voiceWriter: (voice, selectedOutputDirectory) => {
      return voiceWriter.write(voice, selectedOutputDirectory);
    },
  });
  const externalTraining = new ExternalTrainingCoordinator({
    repository: new AtomicExternalTrainingRepository(
      join(dataRoot, "external-training-state.json"),
    ),
    configs: externalConfigs,
    transport: externalTransport,
    external: externalEngine,
    voiceWriter: (voice, selectedOutputDirectory) => {
      return voiceWriter.write(voice, selectedOutputDirectory);
    },
    lifetime: ctx.signal,
  });
  externalEngine.bindActivity({
    migrationJobs: () => externalTraining.migrationJobs(),
    async busy() {
      return (await externalTraining.activity()).busy;
    },
    async hasUnknownSubmission() {
      return (await externalTraining.activity()).unknownSubmission;
    },
  });
  let trainingInitialized = false;
  uploads.setRetentionGuard((upload) =>
    shouldRetainTrainingUpload(
      {
        initialized: trainingInitialized,
        local: training,
        external: externalTraining,
      },
      upload,
    ),
  );
  const trainingRouter = new TrainingRouter({
    local: training,
    external: externalTraining,
    engine: externalEngine,
  });
  let trainingAdapter: WebTrainingAdapter;
  let trainingFailure: unknown;
  try {
    await trainingRouter.initialize();
    trainingInitialized = true;
    trainingAdapter = new WebTrainingController({
      repo,
      training: trainingRouter,
      uploadsRoot,
    });
  } catch (error) {
    trainingFailure = error;
    ctx.logger.error("鲸鱼歌声训练状态无法读取，已停用训练功能并保留原数据", {
      code: "training_state_invalid",
    });
    trainingAdapter = unavailableTraining(
      "训练状态文件损坏或版本不受支持；自动训练已停用，原数据未被覆盖。",
    );
  }
  // External training state must be loaded before old uploads are pruned so
  // active or uncertain submissions keep their source files across restarts.
  await uploads.init({ prune: false });
  if (trainingInitialized) await uploads.prune();

  const voiceImports = new VoiceImportService({
    repo,
    uploads,
    uploadsRoot,
    voicesRoot: () => cachedSettings.directories.voices,
    validator: new PythonRvcImportValidator({
      pythonPath: () => cachedSettings.runtime.rvcPythonPath,
    }),
  });

  const actions = new WhaleSongActions({
    repo,
    uploads,
    queue,
    coordinator,
    training: trainingAdapter,
    voiceImports,
    builtinVoiceInstaller,
    runtime: runtimeController,
    externalEngine,
    health: () => runtimeController.health(),
  });
  new WhaleSongWeb({
    repo,
    uploads,
    actions,
    signal: ctx.signal,
    maxUploadBytes: () => cachedSettings.maxUploadBytes,
    maxTrainingCollectionBytes: () => cachedSettings.maxTrainingCollectionBytes,
  }).register(ctx);

  let activeQQ:
    | {
        service: QQService;
        cleanup: () => void;
      }
    | undefined;
  const clearQQ = (): void => {
    activeQQ?.cleanup();
    activeQQ = undefined;
  };
  const removeQQWatch = ctx.optional?.<QQService>("qq", (binding) => {
    clearQQ();
    if (!binding) return;
    const service = binding.service;
    qqRegistry.attach(service, binding.signal);
    let disposeTools: (() => void) | undefined;
    try {
      disposeTools = registerQQTools(ctx, {
        repo,
        queue,
        qqHealth: () => qqRegistry.health(),
      });
    } catch (error) {
      qqRegistry.detach(service);
      throw error;
    }
    let disposed = false;
    const cleanup = () => {
      if (disposed) return;
      disposed = true;
      qqRegistry.detach(service);
      disposeTools();
    };
    const active = { service, cleanup };
    try {
      activeQQ = active;
      binding.effect(() => () => {
        cleanup();
        if (activeQQ === active) activeQQ = undefined;
      });
    } catch (error) {
      cleanup();
      if (activeQQ === active) activeQQ = undefined;
      throw error;
    }
  });

  let stopped = false;
  let pruning = false;
  const pruneTimer = setInterval(() => {
    if (stopped || pruning || !trainingInitialized) return;
    pruning = true;
    void uploads
      .prune()
      .catch(() => {
        ctx.logger.warn("鲸鱼歌声过期上传清理失败", { code: "upload_prune" });
      })
      .finally(() => {
        pruning = false;
      });
  }, 60 * 60 * 1000);
  pruneTimer.unref();

  ctx.effect(() => async () => {
    stopped = true;
    clearInterval(pruneTimer);
    clearQQ();
    removeQQWatch?.();
    queue.stop();
    await Promise.allSettled([trainingRouter.shutdown()]);
    if (trainingInitialized) await uploads.prune().catch(() => undefined);
    stopStateCache();
  });

  ctx.logger.info("鲸鱼歌声已加载", {
    training: trainingFailure ? "unavailable" : "ready",
  });
}

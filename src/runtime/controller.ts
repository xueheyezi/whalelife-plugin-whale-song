/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import type { PluginLogger } from "whalelife";
import { resolve } from "node:path";
import type { RedactedState, RuntimeSettings } from "../core/model.ts";
import { applySettingsPatch } from "../core/settings.ts";
import type { StateRepository } from "../core/store.ts";
import type { RuntimeActionAdapter } from "../web/actions.ts";
import type { RuntimeComponentHealth, RuntimeInspection, RuntimeManager } from "./manager.ts";

export interface RuntimeControllerHealth {
  components: RuntimeComponentHealth[];
  onboardingComplete: boolean;
  qq: RedactedState["qq"];
}

const MANAGED = new Set(["ffmpeg", "python"]);
const MANUAL = new Set(["gpu", "msst", "rvc", "qq"]);

function hostPathKey(value: string): string {
  const normalized = resolve(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/**
 * Connects read-only runtime discovery and controlled installs to the host's
 * persistent state. Host paths stay inside the local-only action response.
 */
export class RuntimeController implements RuntimeActionAdapter {
  readonly #repo: StateRepository;
  readonly #manager: RuntimeManager;
  readonly #qqHealth: () => Promise<RedactedState["qq"]>;
  readonly #logger: PluginLogger;
  #tail: Promise<unknown> = Promise.resolve();
  #recoveryFailure: string | undefined;
  #cachedInspection: RuntimeInspection | undefined;
  #cachedAt = 0;

  constructor(options: {
    repo: StateRepository;
    manager: RuntimeManager;
    qqHealth: () => Promise<RedactedState["qq"]>;
    logger: PluginLogger;
  }) {
    this.#repo = options.repo;
    this.#manager = options.manager;
    this.#qqHealth = options.qqHealth;
    this.#logger = options.logger;
  }

  markRecoveryFailure(error: unknown): void {
    this.#recoveryFailure =
      error instanceof Error ? error.message : "上次工具安装事务恢复失败。";
    this.#cachedInspection = undefined;
    this.#cachedAt = 0;
    this.#logger.warn("鲸鱼歌声工具安装事务恢复失败", {
      code: "runtime_recovery",
      error: this.#recoveryFailure.slice(0, 300),
    });
  }

  async inspect(force = false): Promise<RuntimeInspection> {
    const current = Date.now();
    if (!force && this.#cachedInspection && current - this.#cachedAt < 10_000) {
      return structuredClone(this.#cachedInspection);
    }
    const inspection = await this.#manager.inspect();
    // Discovery fills empty settings and may migrate an executable path that
    // failed verification. A migration is conditional on the old value still
    // being present, so an install that finished while the inspection was in
    // flight can never be overwritten by this older result.
    if (!this.#recoveryFailure) {
      await this.#persistInspectionPatch(inspection);
    }
    const rendered = !this.#recoveryFailure ? inspection : {
      ...inspection,
      components: inspection.components.map((component) =>
        MANAGED.has(component.id)
          ? {
              ...component,
              status: "attention" as const,
              detail: "上次安装事务未恢复，已暂停安装；请检查所选工具目录和安装日志。",
              message: "上次安装事务未恢复，已暂停安装；请检查所选工具目录和安装日志。",
            }
          : component,
      ),
      onboardingComplete: false,
    };
    this.#cachedInspection = structuredClone(rendered);
    this.#cachedAt = current;
    return rendered;
  }

  async health(force = false): Promise<RuntimeControllerHealth> {
    const [inspection, qq] = await Promise.all([
      this.inspect(force),
      this.#qqHealth(),
    ]);
    const qqStatus: RuntimeComponentHealth["status"] =
      qq.available && qq.voiceApi ? "ready" : "attention";
    return {
      components: inspection.components.map((component) =>
        component.id === "qq"
          ? {
              ...component,
              status: qqStatus,
              detail: qq.detail,
              message: qq.detail,
            }
          : component,
      ),
      onboardingComplete: inspection.onboardingComplete,
      qq,
    };
  }

  prepare(
    input: {
      components: string[];
      directory: string;
      downloadDirectory: string;
      mode: "install" | "repair";
    },
    signal: AbortSignal,
  ): Promise<unknown> {
    const run = this.#tail
      .catch(() => undefined)
      .then(() => this.#prepare(input, signal));
    void run.catch(() => {
      this.#cachedInspection = undefined;
      this.#cachedAt = 0;
    });
    this.#tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #prepare(
    input: {
      components: string[];
      directory: string;
      downloadDirectory: string;
      mode: "install" | "repair";
    },
    signal: AbortSignal,
  ): Promise<unknown> {
    signal.throwIfAborted();
    if (this.#recoveryFailure) {
      throw new Error("上次工具安装事务尚未恢复，请先检查安装日志和现有文件。");
    }
    if (!Array.isArray(input.components) || input.components.some((item) => typeof item !== "string")) {
      throw new Error("运行环境组件列表格式无效。");
    }
    if (input.mode !== "install" && input.mode !== "repair") {
      throw new Error("工具安装模式无效。");
    }
    const requested = [...new Set(input.components)];
    if (!requested.length || requested.length > 16) {
      throw new Error("请选择需要安装或修复的工具。");
    }
    const unknown = requested.filter((component) => !MANAGED.has(component) && !MANUAL.has(component));
    if (unknown.length) throw new Error(`未知运行环境组件：${unknown.join("、")}。`);

    const before = await this.inspect(true);
    const results: Record<string, unknown>[] = [];
    for (const component of requested) {
      signal.throwIfAborted();
      // A managed component is only installable when the host has a verified
      // package platform. Linux users install FFmpeg/Python themselves and
      // provide their existing paths through the manual component flow.
      if (!MANAGED.has(component) || !before.packagePlatform) {
        const health = before.components.find((entry) => entry.id === component);
        results.push({
          component,
          status: "manual_required",
          action: health?.install.action ?? "manual",
          message:
            health?.install?.note ??
            "这个组件需要按官方说明安装，或导入已有运行环境。",
          guideUrl: health?.guideUrl,
          downloadUrl: health?.install.downloadUrl,
        });
        continue;
      }
      const previousRuntime = {
        ...(await this.#repo.read()).settings.runtime,
      };
      const installed = await this.#manager.install({
        component: component as "ffmpeg" | "python",
        installDirectory: input.directory,
        downloadDirectory: input.downloadDirectory,
        mode: input.mode,
        signal,
      });
      await this.#persistInstallPatch(installed.runtimePatch, previousRuntime);
      await this.#persistInspectionPatch(installed.report);
      results.push({
        component,
        status: installed.install.status,
        version: installed.install.version,
        packageId: installed.install.packageId,
        installedRoot: installed.install.installedRoot,
        executables: installed.install.executables,
      });
    }
    const report = await this.inspect(true);
    return {
      results,
      components: report.components,
      onboardingComplete: report.onboardingComplete,
      message:
        results.some((item) => item.status === "manual_required")
          ? "受控组件已处理；标记为手动导入的组件仍需按说明完成。"
          : "工具安装或修复已完成并重新检查。",
    };
  }

  async #persistInstallPatch(
    patch: Partial<RuntimeSettings>,
    previous: RuntimeSettings,
  ): Promise<void> {
    if (!Object.keys(patch).length) return;
    await this.#repo.update((state) => {
      const unchanged = Object.fromEntries(
        Object.entries(patch).filter(([key]) => {
          const typedKey = key as keyof RuntimeSettings;
          return state.settings.runtime[typedKey] === previous[typedKey];
        }),
      ) as Partial<RuntimeSettings>;
      if (!Object.keys(unchanged).length) return;
      state.settings = applySettingsPatch(state, { runtime: unchanged });
    });
  }

  async #persistInspectionPatch(inspection: RuntimeInspection): Promise<void> {
    const patch = inspection.runtimePatch;
    const replaceFrom = inspection.runtimeReplaceFrom ?? {};
    if (!Object.keys(patch).length) return;
    await this.#repo.update((state) => {
      const missing = Object.fromEntries(
        Object.entries(patch).filter(([key]) => {
          const typedKey = key as keyof RuntimeSettings;
          const current = state.settings.runtime[typedKey];
          if (!current) return true;
          const observed = replaceFrom[typedKey];
          return (
            typeof observed === "string" &&
            hostPathKey(current) === hostPathKey(observed)
          );
        }),
      ) as Partial<RuntimeSettings>;
      if (!Object.keys(missing).length) return;
      state.settings = applySettingsPatch(state, { runtime: missing });
    });
  }
}

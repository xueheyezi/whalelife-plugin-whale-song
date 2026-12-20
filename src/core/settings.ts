/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { constants } from "node:fs";
import { access, mkdir, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import {
  DEFAULT_VOICE_ID,
  type DirectoryConfig,
  type OutputKind,
  type PluginSettings,
  type RuntimeSettings,
  type StateRoot,
} from "./model.ts";

type UnknownRecord = Record<string, unknown>;

function object(value: unknown, name: string): UnknownRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${name} 必须是对象。`);
  }
  return value as UnknownRecord;
}

function boundedNumber(value: unknown, min: number, max: number, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${name} 必须在 ${min}–${max} 之间。`);
  }
  return value;
}

function boolean(value: unknown, name: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${name} 必须是布尔值。`);
  return value;
}

function cleanName(value: unknown, name: string, max = 80): string {
  if (typeof value !== "string") throw new Error(`${name} 必须是文字。`);
  const cleaned = value.trim().replace(/[\u0000-\u001f\u007f]/g, "");
  if (!cleaned) throw new Error(`${name} 不能为空。`);
  if (Array.from(cleaned).length > max) throw new Error(`${name} 最多 ${max} 个字符。`);
  return cleaned;
}

export function validateHostPath(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} 不能为空。`);
  const cleaned = value.trim();
  if (/[\u0000-\u001f\u007f]/.test(cleaned) || cleaned.length > 1000) {
    throw new Error(`${name} 含无效字符或过长。`);
  }
  if (!isAbsolute(cleaned)) throw new Error(`${name} 必须是主机上的绝对路径。`);
  return resolve(cleaned);
}

export async function ensureWritableDirectory(path: string): Promise<{
  path: string;
  displayName: string;
}> {
  const target = validateHostPath(path, "目录");
  await mkdir(target, { recursive: true });
  const info = await stat(target);
  if (!info.isDirectory()) throw new Error("选择的路径不是目录。");
  await access(target, constants.R_OK | constants.W_OK);
  const parts = target.split(/[\\/]/).filter(Boolean);
  return { path: target, displayName: parts.at(-1) ?? target };
}

export function sanitizeVoiceName(value: unknown, existing: string[], ownId?: string): string {
  const candidate = cleanName(value, "音色名称", 32).replace(/[\\/:*?"<>|]/g, "").trim();
  if (!candidate) throw new Error("音色名称不能只包含路径分隔符或保留字符。");
  const duplicate = existing.some(
    (name) => name.localeCompare(candidate, "zh-CN", { sensitivity: "accent" }) === 0 && name !== ownId,
  );
  if (duplicate) throw new Error(`已经有名为“${candidate}”的音色。`);
  return candidate;
}

export interface SettingsPatch {
  directories?: Partial<DirectoryConfig>;
  runtime?: Partial<RuntimeSettings>;
  defaultVoiceId?: string;
  defaultKeySemitones?: number;
  defaultOutputKind?: OutputKind;
  defaultClipSeconds?: number;
  voiceClipSeconds?: number;
  keepHarmony?: boolean;
  eqAndDeartifact?: boolean;
  loudnessTarget?: boolean;
  siteUrl?: string;
  randomSearchTerms?: string[];
  lan?: Partial<PluginSettings["lan"]>;
}

export function applySettingsPatch(
  state: StateRoot,
  rawPatch: unknown,
): PluginSettings {
  const patch = object(rawPatch, "设置");
  const next = structuredClone(state.settings);

  if (patch.directories !== undefined) {
    const directories = object(patch.directories, "目录设置");
    for (const key of ["tools", "songs", "exports", "voices"] as const) {
      if (directories[key] === undefined) continue;
      const target = validateHostPath(directories[key], `目录 ${key}`);
      next.directories[key] = target;
    }
  }

  if (patch.runtime !== undefined) {
    const runtime = object(patch.runtime, "运行环境");
    const allowed = new Set<keyof RuntimeSettings>([
      "ffmpegPath",
      "ffprobePath",
      "msstPythonPath",
      "msstRoot",
      "msstScriptPath",
      "msstModelType",
      "msstConfigPath",
      "msstModelPath",
      "karaokeRoot",
      "karaokeScriptPath",
      "karaokeModelType",
      "karaokeConfigPath",
      "karaokeModelPath",
      "rvcPythonPath",
      "rvcRoot",
      "rvcCliPath",
      "rvcModelPath",
      "rvcIndexPath",
    ]);
    for (const [key, value] of Object.entries(runtime)) {
      if (!allowed.has(key as keyof RuntimeSettings)) throw new Error(`未知运行环境字段：${key}`);
      if (value === undefined) continue;
      if (key === "msstModelType" || key === "karaokeModelType") {
        if (typeof value !== "string" || !/^[a-z0-9_.-]{1,80}$/i.test(value.trim())) {
          throw new Error("MSST 模型类型无效。");
        }
        next.runtime[key] = value.trim();
        continue;
      }
      next.runtime[key as keyof RuntimeSettings] = value === ""
        ? ""
        : validateHostPath(value, `运行环境 ${key}`);
    }
  }

  if (patch.defaultVoiceId !== undefined) {
    if (typeof patch.defaultVoiceId !== "string") throw new Error("默认音色 ID 无效。");
    const voice = state.voices.find((entry) => entry.id === patch.defaultVoiceId);
    if (!voice || voice.status !== "ready") throw new Error("默认音色必须是已就绪的本机音色。");
    if (voice.id === DEFAULT_VOICE_ID) {
      throw new Error("旧的原声伴唱已停止作为默认可选音色。");
    }
    next.defaultVoiceId = voice.id;
  }
  if (patch.defaultKeySemitones !== undefined) {
    next.defaultKeySemitones = Math.round(
      boundedNumber(patch.defaultKeySemitones, -12, 12, "默认升降调"),
    );
  }
  if (patch.defaultOutputKind !== undefined) {
    if (!["full", "clip", "voice"].includes(String(patch.defaultOutputKind))) {
      throw new Error("默认成品类型无效。");
    }
    next.defaultOutputKind = patch.defaultOutputKind as OutputKind;
  }
  if (patch.defaultClipSeconds !== undefined) {
    next.defaultClipSeconds = Math.round(
      boundedNumber(patch.defaultClipSeconds, 5, 60, "默认片段秒数"),
    );
  }
  if (patch.voiceClipSeconds !== undefined) {
    next.voiceClipSeconds = Math.round(
      boundedNumber(patch.voiceClipSeconds, 5, 60, "语音条秒数"),
    );
  }
  if (patch.keepHarmony !== undefined) next.keepHarmony = boolean(patch.keepHarmony, "保留和声");
  if (patch.eqAndDeartifact !== undefined) {
    next.eqAndDeartifact = boolean(patch.eqAndDeartifact, "EQ 与去伪影");
  }
  if (patch.loudnessTarget !== undefined) {
    next.loudnessTarget = boolean(patch.loudnessTarget, "响度对齐");
  }
  if (patch.siteUrl !== undefined) {
    if (typeof patch.siteUrl !== "string") throw new Error("音乐网站地址必须是文字。");
    let url: URL;
    try {
      url = new URL(patch.siteUrl.trim());
    } catch {
      throw new Error("音乐网站地址格式无效。");
    }
    if (url.protocol !== "https:" || url.username || url.password || url.port) {
      throw new Error("音乐网站地址必须是标准 HTTPS 地址，不能包含账号、密码或自定义端口。");
    }
    if (url.href.length > 500) throw new Error("音乐网站地址过长。");
    const clean = `${url.origin}${url.pathname}`;
    next.siteUrl =
      ["www.jbsou.cn", "jbsou.cn"].includes(url.hostname) ? "https://www.jbsou.cn/" : clean;
  }
  if (patch.randomSearchTerms !== undefined) {
    if (!Array.isArray(patch.randomSearchTerms)) throw new Error("随机歌曲关键词必须是数组。");
    const terms = patch.randomSearchTerms.map((term) => cleanName(term, "随机歌曲关键词", 40));
    if (!terms.length || terms.length > 20) throw new Error("随机歌曲关键词需要 1–20 项。");
    next.randomSearchTerms = [...new Set(terms)];
  }
  if (patch.lan !== undefined) {
    const lan = object(patch.lan, "局域网设置");
    if (lan.enabled !== undefined) next.lan.enabled = boolean(lan.enabled, "局域网访问");
    if (lan.deviceNameHint !== undefined) {
      next.lan.deviceNameHint = cleanName(lan.deviceNameHint, "设备名称提示", 40);
    }
  }

  return next;
}

export function countMissingRuntime(settings: PluginSettings): Array<keyof RuntimeSettings> {
  return (Object.keys(settings.runtime) as Array<keyof RuntimeSettings>).filter(
    (key) => !settings.runtime[key],
  );
}

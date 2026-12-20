/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import type { Context, ToolDefinition, ToolSession } from "whalelife";
import { sanitiseDeliveryError } from "../core/delivery.ts";
import {
  BUILTIN_DFY_VOICE_ID,
  DEFAULT_VOICE_ID,
  type CoverRequest,
  type JobRecord,
  type OutputKind,
  type QQDeliveryFormat,
  type QQTarget,
  type StateRoot,
} from "../core/model.ts";
import type { StateRepository } from "../core/store.ts";
import type { JobQueue } from "../jobs/queue.ts";

type SingArgs = {
  song?: string;
  random?: boolean;
  kind?: OutputKind | "auto";
  clip_seconds?: number;
  clip_start_seconds?: number;
  voice?: string;
  key?: number;
  keep_harmony?: boolean;
  eq_and_deartifact?: boolean;
  loudness_target?: boolean;
  site_url?: string;
  delivery_format?: QQDeliveryFormat;
};

type StatusArgs = {
  job_id?: string;
};

type CancelArgs = {
  job_id?: string;
};

function targetFromSession(session: ToolSession): QQTarget {
  if (session.permission !== "full") {
    throw new Error("QQ 点歌需要当前会话具备完全执行权限。");
  }
  if (session.transientContext === true) {
    throw new Error("本轮含临时外部资料，不能把点歌内容保存成后台任务。");
  }
  if (
    session.channel !== "qq" ||
    typeof session.id !== "string" ||
    !session.id ||
    typeof session.account !== "string" ||
    !session.account ||
    typeof session.sender !== "string" ||
    !/^[1-9]\d{4,19}$/.test(session.sender) ||
    session.peer !== `direct:${session.sender}` ||
    !session.peer
  ) {
    throw new Error("只能在已验证的 QQ 私聊中自动点歌；网页创作请使用鲸鱼歌声创作室。");
  }
  return {
    channel: "qq",
    account: session.account,
    peer: session.peer,
    sender: session.sender,
    sessionId: session.id,
    ...(session.personaId ? { personaId: session.personaId } : {}),
  };
}

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== "string") throw new Error(`${field} 必须是文字。`);
  const result = value.trim().replace(/[\u0000-\u001f\u007f]/g, "");
  if (!result) throw new Error(`${field} 不能为空。`);
  if (Array.from(result).length > max) throw new Error(`${field} 过长。`);
  return result;
}

function integer(value: unknown, field: string, min: number, max: number): number {
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
    throw new Error(`${field} 必须是 ${min}–${max} 的整数。`);
  }
  return value as number;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new Error(`${field} 必须是布尔值。`);
  return value;
}

function jbsouUrl(value: unknown): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string") throw new Error("网站地址必须是文字。");
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("网站地址无效。");
  }
  if (
    url.protocol !== "https:" ||
    !["www.jbsou.cn", "jbsou.cn"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.port
  ) {
    throw new Error("当前只适配了 https://www.jbsou.cn 公开音乐搜索站。");
  }
  return "https://www.jbsou.cn/";
}

function selectVoice(state: StateRoot, requested: string | undefined) {
  const needle = requested?.trim();
  const isFormalVoice = (entry: StateRoot["voices"][number]) =>
    entry.id !== DEFAULT_VOICE_ID && entry.kind !== "source-passthrough";
  if (
    needle &&
    state.voices.some(
      (entry) =>
        !isFormalVoice(entry) &&
        (entry.id === needle ||
          entry.name.localeCompare(needle, "zh-CN", {
            sensitivity: "accent",
          }) === 0),
    )
  ) {
    throw new Error("原声伴唱已停用，请先安装或选择大肥鱼等正式音色。");
  }
  const voice = needle
    ? state.voices.find(
        (entry) =>
          isFormalVoice(entry) &&
          entry.status === "ready" &&
          (entry.id === needle || entry.name.localeCompare(needle, "zh-CN", { sensitivity: "accent" }) === 0),
      )
    : state.voices.find(
        (entry) =>
          isFormalVoice(entry) &&
          entry.id === state.settings.defaultVoiceId &&
          entry.status === "ready",
      ) ??
      state.voices.find(
        (entry) =>
          isFormalVoice(entry) &&
          entry.id === BUILTIN_DFY_VOICE_ID &&
          entry.status === "ready",
      ) ??
      state.voices.find(
        (entry) =>
          isFormalVoice(entry) && entry.status === "ready",
      );
  if (!voice) {
    throw new Error(needle ? `找不到可用音色“${needle}”。` : "默认音色尚未就绪。");
  }
  return voice;
}

function buildRequest(
  args: SingArgs,
  session: ToolSession,
  state: StateRoot,
): CoverRequest {
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("点歌参数无效。");
  const allowed = new Set([
    "song",
    "random",
    "kind",
    "clip_seconds",
    "clip_start_seconds",
    "voice",
    "key",
    "keep_harmony",
    "eq_and_deartifact",
    "loudness_target",
    "site_url",
    "delivery_format",
  ]);
  if (Object.keys(args).some((key) => !allowed.has(key))) throw new Error("点歌参数包含未知字段。");
  if (args.random !== undefined && typeof args.random !== "boolean") {
    throw new Error("random 必须是布尔值。");
  }
  const songQuery = args.song === undefined || args.song === "" ? undefined : text(args.song, "歌名", 120);
  const random = args.random === true || !songQuery;
  const deliveryFormat: QQDeliveryFormat =
    args.delivery_format ?? "voice";
  if (deliveryFormat !== "voice" && deliveryFormat !== "file") {
    throw new Error("delivery_format 必须是 voice 或 file。");
  }
  const rawKind = args.kind ?? "auto";
  if (!["auto", "full", "clip", "voice"].includes(rawKind)) throw new Error("成品类型无效。");
  const outputKind: OutputKind =
    rawKind === "auto"
      ? random
        ? "clip"
        : deliveryFormat === "file"
          ? "full"
          : "voice"
      : (rawKind as OutputKind);
  if (deliveryFormat === "file" && outputKind === "voice") {
    throw new Error("音频文件投递不能同时选择 voice 成品类型；请改用 full 或 clip。");
  }
  const clipDurationSec =
    args.clip_seconds !== undefined
      ? integer(args.clip_seconds, "片段秒数", 5, 600)
      : outputKind === "voice"
        ? state.settings.voiceClipSeconds
        : state.settings.defaultClipSeconds;
  const clipStartSec =
    args.clip_start_seconds !== undefined
      ? integer(args.clip_start_seconds, "片段起点", 0, 24 * 60 * 60)
      : undefined;
  const voice = selectVoice(state, args.voice);
  const key =
    args.key === undefined
      ? state.settings.defaultKeySemitones
      : integer(args.key, "升降调", -12, 12);
  const keepHarmony = optionalBoolean(args.keep_harmony, "保留和声");
  const eqAndDeartifact = optionalBoolean(args.eq_and_deartifact, "EQ 与去伪影");
  const loudnessTarget = optionalBoolean(args.loudness_target, "响度对齐");
  const siteUrl = jbsouUrl(args.site_url);
  return {
    ...(songQuery ? { songQuery } : {}),
    random,
    outputKind,
    ...(outputKind !== "full" ? { clipDurationSec } : {}),
    ...(clipStartSec !== undefined ? { clipStartSec } : {}),
    voiceId: voice.id,
    voiceMode: "rvc",
    keySemitones: key,
    keepHarmony: keepHarmony ?? state.settings.keepHarmony,
    eqAndDeartifact: eqAndDeartifact ?? state.settings.eqAndDeartifact,
    loudnessTarget: loudnessTarget ?? state.settings.loudnessTarget,
    deliverToQQ: true,
    deliveryFormat,
    qqTarget: targetFromSession(session),
    ...(siteUrl ? { siteUrl } : {}),
  };
}

function visibleJob(job: JobRecord): Record<string, unknown> {
  const delivery = (value: JobRecord["delivery"]) =>
    value
      ? {
          state: value.state,
          format: value.format,
          ...(value.attempt !== undefined ? { attempt: value.attempt } : {}),
          ...(value.messageId ? { confirmed: true } : {}),
          ...(value.error
            ? { error: sanitiseDeliveryError(value.error) }
            : {}),
        }
      : undefined;
  return {
    jobId: job.id,
    status: job.status,
    progress: job.progress,
    stage: job.stage.label,
    outputKind: job.request.outputKind,
    deliveryFormat: job.request.deliveryFormat ?? "voice",
    ...(job.error
      ? {
          error: {
            ...job.error,
            message: sanitiseDeliveryError(job.error.message),
          },
        }
      : {}),
    ...(job.delivery ? { delivery: delivery(job.delivery) } : {}),
    ...(job.deliveries
      ? {
          deliveries: Object.fromEntries(
            Object.entries(job.deliveries).map(([format, value]) => [
              format,
              delivery(value),
            ]),
          ),
        }
      : {}),
  };
}

function sameTarget(job: JobRecord, session: ToolSession): boolean {
  const target = job.request.qqTarget;
  return Boolean(
    target &&
      session.channel === "qq" &&
      session.id === target.sessionId &&
      session.account === target.account &&
      session.peer === target.peer &&
      session.sender === target.sender,
  );
}

export function registerQQTools(
  ctx: Context,
  options: {
    repo: StateRepository;
    queue: JobQueue;
    qqHealth: () => Promise<{
      available: boolean;
      voiceApi: boolean;
      fileApi?: boolean;
      detail: string;
    }>;
  },
): () => void {
  const { repo, queue, qqHealth } = options;
  const disposers: Array<() => void> = [];
  const register = <Args, Result>(definition: ToolDefinition<Args, Result>): (() => void) => {
    try {
      const dispose = ctx.tools.register(definition);
      disposers.push(dispose);
      return dispose;
    } catch (error) {
      for (const dispose of [...disposers].reverse()) {
        try {
          dispose();
        } catch {
          // Keep unwinding all partially registered tools.
        }
      }
      disposers.length = 0;
      throw error;
    }
  };
  register<SingArgs, Record<string, unknown>>({
    name: "whale_song_sing",
    danger: "ask",
    origin: { platform: "QQ 私聊", action: "点唱歌曲" },
    description:
      "在已验证的 QQ 私聊里自动点唱。用户说“唱一下《某首歌》”“给我唱某歌”“随便唱个片段”“发一段语音”“唱整首”“发音频文件”时调用。传 song=用户点名的歌名；用户说“随便/任意/来一首”时不传 song 并设 random=true。delivery_format 默认 voice（WAV 语音条）；用户明确要整首 MP3/音频文件时设 file，需要 QQ 插件 0.32.0 或更新版本。kind=auto 会根据整首/片段/语音请求选择。工具只创建后台任务并立即返回，随后会自动找歌、下载或复用本机原曲、分离、换声、混音，并按所选格式发回当前 QQ 私聊，不需要重复调用。当前会话必须有完全执行权限。",
    schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        song: { type: "string", maxLength: 120, description: "用户明确点名的歌曲名；随便唱时不填。" },
        random: { type: "boolean", description: "用户没点名或明确说随便唱时设为 true。" },
        kind: {
          type: "string",
          enum: ["auto", "full", "clip", "voice"],
          description: "整首=full，精选片段=clip，QQ 语音条=voice；不确定用 auto。",
        },
        clip_seconds: { type: "integer", minimum: 5, maximum: 600 },
        clip_start_seconds: { type: "integer", minimum: 0, maximum: 86400 },
        voice: { type: "string", maxLength: 80, description: "可选的音色 ID 或用户自定义名称。" },
        key: { type: "integer", minimum: -12, maximum: 12 },
        keep_harmony: { type: "boolean" },
        eq_and_deartifact: { type: "boolean" },
        loudness_target: { type: "boolean" },
        site_url: {
          type: "string",
          maxLength: 300,
          description: "用户明确提供时填写；当前只接受 jbsou.cn 地址。",
        },
        delivery_format: {
          type: "string",
          enum: ["voice", "file"],
          description:
            "投递形式：voice 为 WAV 语音条（默认），file 为完整 MP3 音频文件（需要 QQ 插件 0.32.0+）。",
        },
      },
    },
    async run(args, session) {
      try {
        const requestedFormat: QQDeliveryFormat =
          args?.delivery_format ?? "voice";
        if (requestedFormat !== "voice" && requestedFormat !== "file") {
          return { ok: false, status: "blocked", message: "delivery_format 必须是 voice 或 file。" };
        }
        const health = await qqHealth();
        if (!health.available) {
          return { ok: false, status: "blocked", message: health.detail };
        }
        if (requestedFormat === "voice" && !health.voiceApi) {
          return { ok: false, status: "blocked", message: health.detail };
        }
        if (requestedFormat === "file" && health.fileApi !== true) {
          return {
            ok: false,
            status: "blocked",
            message:
              "当前官方 QQ 插件不支持公开音频文件接口，需要 0.32.0 或更新版本；也可以改用 voice 发送 WAV 语音条。",
          };
        }
        const state = await repo.read();
        const request = buildRequest(args, session, state);
        const job = await queue.enqueue(request);
        return {
          ok: true,
          status: "queued",
          jobId: job.id,
          deliveryFormat: request.deliveryFormat ?? "voice",
          message:
            request.deliveryFormat === "file"
              ? "已经开始制作。完成后会自动把 MP3 音频文件发回这条 QQ 私聊；不会重复创建同一任务。"
              : "已经开始制作。完成后会自动把语音条发回这条 QQ 私聊；不会重复创建同一任务。",
          statusTool: "whale_song_status",
        };
      } catch (error) {
        return {
          ok: false,
          status: "blocked",
          message: error instanceof Error ? error.message : "点歌请求无效。",
        };
      }
    },
    });

  register<StatusArgs, Record<string, unknown>>({
    name: "whale_song_status",
    danger: "safe",
    origin: { platform: "QQ 私聊", action: "查询点歌进度" },
    description:
      "查询当前 QQ 私聊最近一次鲸鱼歌声任务，或按 job_id 查询本会话的指定任务；分别显示语音条和音频文件的投递状态。不会重发或重复开始任务。",
    schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        job_id: { type: "string", maxLength: 80 },
      },
    },
    async run(args, session) {
      try {
        const state = await repo.read();
        const own = state.jobs.filter((job) => sameTarget(job, session));
        const job = args.job_id
          ? own.find((entry) => entry.id === args.job_id)
          : own[0];
        if (!job) return { ok: false, message: "这个 QQ 私聊里没有找到对应任务。" };
        return { ok: true, job: visibleJob(job) };
      } catch {
        return { ok: false, message: "任务状态暂时无法读取。" };
      }
    },
    });

  register<CancelArgs, Record<string, unknown>>({
    name: "whale_song_cancel",
    danger: "safe",
    origin: { platform: "QQ 私聊", action: "取消点歌" },
    description:
      "用户明确说不要唱了、停下或取消鲸鱼歌声任务时调用。只取消当前 QQ 私聊里的任务；若语音条或音频文件发送已提交，不会伪称撤回。",
    schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        job_id: { type: "string", maxLength: 80 },
      },
    },
    async run(args, session) {
      try {
        const state = await repo.read();
        const own = state.jobs.filter((job) => sameTarget(job, session));
        const job = args.job_id
          ? own.find((entry) => entry.id === args.job_id)
          : own.find((entry) => !["ready", "delivered", "failed", "cancelled"].includes(entry.status));
        if (!job) return { ok: false, message: "没有可取消的任务。" };
        const cancelled = await queue.cancel(job.id);
        return {
          ok: true,
          jobId: job.id,
          status: cancelled.status,
          message: cancelled.status === "cancelled" ? "任务已取消。" : "正在停止当前步骤。",
        };
      } catch (error) {
        return {
          ok: false,
          message: error instanceof Error ? error.message : "任务无法取消。",
        };
      }
    },
    });
  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose();
      } catch {
        // Host cleanup is idempotent; keep releasing the remaining tools.
      }
    }
  };
}

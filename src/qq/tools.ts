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
import { legacyPlatformHint, unsupportedPlatformMessage, type SongPlatformHint } from "../sources/named-song.ts";
import { isAutomaticMusicSite } from "../sources/configured-site.ts";

type SingArgs = {
  song?: string;
  artist?: string;
  source_hint?: SongPlatformHint;
  random?: boolean;
  kind?: OutputKind | "auto";
  clip_seconds?: number;
  clip_start_seconds?: number;
  voice?: string;
  key?: number;
  keep_harmony?: boolean;
  eq_and_deartifact?: boolean;
  loudness_target?: boolean;
  delivery_format?: QQDeliveryFormat | "player";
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
  const qqTarget = targetFromSession(session);
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("点歌参数无效。");
  const allowed = new Set([
    "song",
    "artist",
    "source_hint",
    "random",
    "kind",
    "clip_seconds",
    "clip_start_seconds",
    "voice",
    "key",
    "keep_harmony",
    "eq_and_deartifact",
    "loudness_target",
    "delivery_format",
  ]);
  if (Object.keys(args).some((key) => !allowed.has(key))) throw new Error("点歌参数包含未知字段。");
  if (args.random !== undefined && typeof args.random !== "boolean") {
    throw new Error("random 必须是布尔值。");
  }
  const rawSong = args.song === undefined || args.song === "" ? undefined : text(args.song, "歌名", 120);
  if (args.source_hint !== undefined && args.source_hint !== "netease" && args.source_hint !== "qq_music") {
    throw new Error("source_hint 只能描述网易云音乐或 QQ 音乐，不能设置网址或授权来源。");
  }
  const platform = args.source_hint ?? (rawSong && legacyPlatformHint(rawSong));
  if (platform) throw new Error(unsupportedPlatformMessage(platform));
  const songQuery = rawSong;
  const songArtist = args.artist === undefined ? undefined : text(args.artist, "歌手", 120);
  if (songArtist && !songQuery) throw new Error("指定歌手时也请提供歌名。");
  if (args.random === true && songQuery) throw new Error("已指定歌名，不能再设为随机。");
  const random = !songQuery;
  const deliveryFormat = args.delivery_format === undefined ? "voice" : args.delivery_format;
  if (!["voice", "file", "player"].includes(deliveryFormat)) {
    throw new Error("delivery_format 必须是 voice、file 或 player。");
  }
  const rawKind = args.kind ?? "auto";
  if (!["auto", "full", "clip", "voice"].includes(rawKind)) throw new Error("成品类型无效。");
  const playerOnly = deliveryFormat === "player";
  const wantsClip = args.clip_seconds !== undefined || args.clip_start_seconds !== undefined;
  let outputKind: OutputKind;
  if (rawKind === "auto") {
    if (random || (playerOnly && wantsClip)) outputKind = "clip";
    else outputKind = deliveryFormat === "voice" ? "voice" : "full";
  } else {
    outputKind = playerOnly && rawKind === "voice" ? "clip" : rawKind;
  }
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
  return {
    ...(songQuery ? { songQuery } : {}),
    ...(songArtist ? { songArtist } : {}),
    random,
    outputKind,
    ...(outputKind !== "full" ? { clipDurationSec } : {}),
    ...(clipStartSec !== undefined ? { clipStartSec } : {}),
    voiceId: voice.id,
    voiceMode: "rvc",
    ...(songQuery && !random && isAutomaticMusicSite(state.settings.musicSite) && state.settings.musicSite.qqFallback ? {
      musicSiteRevision: state.settings.musicSite.revision,
      ...(isAutomaticMusicSite(state.settings.musicSiteBackup) && state.settings.musicSiteBackup.qqFallback ? {musicSiteBackupRevision:state.settings.musicSiteBackup.revision} : {}),
    } : {}),
    keySemitones: key,
    effects: { ...state.settings.effects },
    instrumental: state.settings.instrumental,
    keepHarmony: keepHarmony ?? state.settings.keepHarmony,
    autoHarmony: keepHarmony === undefined,
    eqAndDeartifact: eqAndDeartifact ?? state.settings.eqAndDeartifact,
    loudnessTarget: loudnessTarget ?? state.settings.loudnessTarget,
    deliverToQQ: !playerOnly,
    ...(!playerOnly ? { deliveryFormat } : {}),
    qqTarget,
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
    deliveryFormat: job.request.deliverToQQ ? job.request.deliveryFormat ?? "voice" : "player",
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
      "在有完全权限的 QQ 私聊中点歌。说“不用发到 QQ”“别发给我”“我去插件听”“只存播放器”时，必须设 delivery_format=player，即使要求整首 MP3 也只保存，不再调用其他发送工具。若是在补充上一首的要求，改用 whale_song_player_only，切勿重新点歌。普通点歌默认 voice，要求发文件用 file。song 必须原样保留用户点到的歌名，只填歌名，禁止翻译、改写成别名或猜测成其他文字；用户说了歌手就另填 artist；明确指定网易云音乐或 QQ 音乐时填 source_hint，不要假装能从该平台专用接口取歌。随便唱时不填歌名并设 random=true。只用本机唯一精确匹配，版本不明确就停止；只有主人已开启网站/音乐库的 QQ 点歌回退且本机确实未命中，才查已保存来源。queued 只表示请求已收到并进入原曲查找，不代表已经找到原曲、排入演唱或一定成功；入队后不要重复调用，也不要对用户说“排上了”“已经进队列了”或“唱完会送来”，只说明正在查找并核对原曲版本。",
    schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        song: { type: "string", maxLength: 120, description: "原样保留用户点到的歌曲名，不得翻译、改写或猜测；只填歌曲名，不拼接歌手、平台或版本说明；随便唱时不填。" },
        artist: { type: "string", maxLength: 120, description: "用户明确指定的原唱或版本歌手；不知道时不要猜。" },
        source_hint: { type: "string", enum: ["netease", "qq_music"], description: "只在用户指定网易云音乐或 QQ 音乐时填；插件不支持从这两类站自动取曲，不会换站。" },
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
        keep_harmony: { type: "boolean", description: "true 尝试只换分轨主唱并保留原和声；没有兼容分轨能力时停止。false 明确允许将主唱和和声整条转换。" },
        eq_and_deartifact: { type: "boolean" },
        loudness_target: { type: "boolean" },
        delivery_format: {
          type: "string",
          enum: ["voice", "file", "player"],
          description:
            "只在插件听或不要发 QQ 必选 player，点名默认整首，随机默认片段。普通语音条用 voice（默认），不要语音而要发 MP3 文件用 file。",
        },
      },
    },
    async run(args, session) {
      try {
        const state = await repo.read();
        const request = buildRequest(args, session, state);
        if (request.deliverToQQ) {
          const health = await qqHealth();
          if (!health.available || (request.deliveryFormat === "voice" && !health.voiceApi)) {
            return { ok: false, status: "blocked", message: health.detail };
          }
          if (request.deliveryFormat === "file" && health.fileApi !== true) {
            return {
              ok: false,
              status: "blocked",
              message: "当前官方 QQ 插件不支持公开音频文件接口，需要 0.32.0 或更新版本；也可以改用 voice 发送 WAV 语音条。",
            };
          }
        }
        const job = await queue.enqueue(request);
        return {
          ok: true,
          status: "queued",
          jobId: job.id,
          deliveryFormat: request.deliverToQQ ? request.deliveryFormat : "player",
          message:
            !request.deliverToQQ
              ? "已收到点歌请求，正在查找并核对原曲版本。找到合适版本后才会开始制作；完成后只保存到鲸鱼歌声的成品播放器，不会自动发到 QQ。"
              : request.deliveryFormat === "file"
                ? "已收到点歌请求，正在查找并核对原曲版本。找到合适版本后才会开始制作；完成后会把 MP3 音频文件发回这条 QQ 私聊，不会重复创建同一任务。"
                : "已收到点歌请求，正在查找并核对原曲版本。找到合适版本后才会开始制作；完成后会把语音条发回这条 QQ 私聊，不会重复创建同一任务。",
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

  register<StatusArgs, Record<string, unknown>>({
    name: "whale_song_player_only",
    danger: "safe",
    origin: { platform: "QQ 私聊", action: "改为只存播放器" },
    description:
      "已经点过歌，用户补充“刚才那首不用发了”“继续唱，别发 QQ”“我去播放器里听”时调用。仅关闭这首歌的自动发送，继续原任务，不取消、不重做、不另发。默认当前私聊最近一次点歌，指定其他任务时填 job_id。",
    schema: {
      type: "object",
      additionalProperties: false,
      properties: { job_id: { type: "string", maxLength: 80 } },
    },
    async run(args, session) {
      try {
        targetFromSession(session);
        const jobId = args.job_id === undefined ? undefined : text(args.job_id, "任务编号", 80);
        const job = (await repo.read()).jobs.find(
          (entry) => sameTarget(entry, session) && (jobId === undefined || jobId === entry.id),
        );
        if (!job) return { ok: false, message: "这个 QQ 私聊里没有找到对应任务。" };
        const saved = await queue.keepInPlayer(job.id);
        return {
          ok: true,
          jobId: saved.id,
          status: saved.status,
          deliveryFormat: "player",
          message: "这首歌只保存到鲸鱼歌声的成品播放器，不会自动发到 QQ。原来的歌曲长度和制作设置不变。",
        };
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : "暂时无法更改发送方式。" };
      }
    },
  });

  register<CancelArgs, Record<string, unknown>>({
    name: "whale_song_cancel",
    danger: "safe",
    origin: { platform: "QQ 私聊", action: "取消点歌" },
    description:
      "仅在用户明确要求停止制作时调用。只说不用发 QQ、改在播放器听时用 whale_song_player_only。只取消当前 QQ 私聊里的任务，无法撤回已提交的发送。",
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

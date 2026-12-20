/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import type { DeliveryState, JobRecord, TrackRecord } from "../core/model.ts";
import {
  QQ_FILE_SAFE_MAX_BYTES,
  deliveryFormatFromActionId,
  deliveryFormatOf,
  resolveTrustedMP3Delivery,
  sanitiseDeliveryError,
} from "../core/delivery.ts";
import type {
  QQDeliveryNoticeOutcome,
  QQDeliveryNoticeResult,
  QQPublisher,
  QQPublisherResult,
} from "../jobs/queue.ts";

export interface QQMediaPart {
  type: "voice";
  id: string;
  mime: "audio/wav";
  base64: string;
}

export interface QQSendMediaInput {
  sessionId: string;
  userId: string;
  actionId: string;
  personaId?: string;
  parts: [QQMediaPart];
}

export interface QQSendFileInput {
  sessionId: string;
  userId: string;
  name: string;
  base64: string;
  actionId: string;
}

export interface QQDeliveryReceipt {
  status?: string;
  confirmed?: boolean;
  messageId?: string;
  retryAutomatically?: boolean;
  duplicate?: boolean;
  error?: string;
  deliveryId?: string;
  parts?: Array<{
    type?: "voice" | "file" | "image" | "text";
    state?: string;
    messageId?: string;
    id?: string;
  }>;
}

export interface QQService {
  apiVersion?: string;
  outboundVoiceApiVersion?: string;
  outboundFileApiVersion?: string;
  status?(): unknown | Promise<unknown>;
  getSelfId?(): string | null | Promise<string | null>;
  sendMedia(
    input: QQSendMediaInput,
    options?: { signal?: AbortSignal; retry?: boolean },
  ): Promise<QQDeliveryReceipt>;
  sendFile?(
    input: QQSendFileInput,
    options?: { signal?: AbortSignal },
  ): Promise<QQDeliveryReceipt>;
  mediaDelivery(input: {
    sessionId: string;
    userId: string;
    actionId: string;
  }): Promise<QQDeliveryReceipt>;
  sendText?(input: {
    userId: string;
    messageId: string;
    text: string;
  }): Promise<unknown>;
}

function now(): string {
  return new Date().toISOString();
}

function validMessageId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value !== "0";
}

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function fileErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

/** File-system errors are mapped to fixed messages so host paths never escape. */
export function safeQQFileError(
  error: unknown,
  label: "WAV 成品文件" | "MP3 成品文件",
): string {
  switch (fileErrorCode(error)) {
    case "ENOENT":
      return `${label}不存在或已被移动。`;
    case "EACCES":
    case "EPERM":
      return `没有权限读取${label}。`;
    case "EISDIR":
    case "ENOTDIR":
    case "ENAMETOOLONG":
      return `${label}路径无效。`;
    case "ELOOP":
      return `${label}路径包含无法解析的链接。`;
    case "EMFILE":
    case "ENFILE":
      return `系统暂时无法打开${label}。`;
    case "EIO":
      return `读取${label}时发生输入输出错误。`;
    default:
      return `无法读取${label}。`;
  }
}

function abortError(signal: AbortSignal): Error {
  return (
    signal.reason instanceof Error
      ? signal.reason
      : new DOMException("操作已取消或超时", "AbortError")
  );
}

async function waitForAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) throw abortError(signal);
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function hasQQVoiceCapability(
  service: QQService | undefined,
): service is QQService {
  return Boolean(
    service &&
      service.outboundVoiceApiVersion === "1.0.0" &&
      typeof service.sendMedia === "function" &&
      typeof service.mediaDelivery === "function",
  );
}

export function hasQQFileCapability(
  service: QQService | undefined,
): service is QQService {
  return Boolean(
    service &&
      service.outboundFileApiVersion === "1.0.0" &&
      typeof service.sendFile === "function" &&
      typeof service.mediaDelivery === "function",
  );
}

export function validateVoiceWav(bytes: Buffer, maximum: number): void {
  if (bytes.length > maximum) throw new Error("WAV 语音条超过 QQ 的 25 MiB 上限。");
  if (
    bytes.length < 44 ||
    bytes.toString("latin1", 0, 4) !== "RIFF" ||
    bytes.toString("latin1", 8, 12) !== "WAVE" ||
    bytes.readUInt32LE(4) !== bytes.length - 8
  ) {
    throw new Error("语音条不是完整的 RIFF/WAVE 文件。");
  }
  let blockAlign = 0;
  let hasData = false;
  for (let offset = 12; offset < bytes.length; ) {
    if (bytes.length - offset < 8) throw new Error("WAV 分块不完整。");
    const kind = bytes.toString("latin1", offset, offset + 4);
    const length = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    offset = start + length + (length % 2);
    if (offset > bytes.length) throw new Error("WAV 数据越界。");
    if (kind === "fmt ") {
      if (blockAlign || length < 16) throw new Error("WAV 格式块无效。");
      blockAlign = bytes.readUInt16LE(start + 12);
      if (!blockAlign) throw new Error("WAV 块对齐为空。");
    } else if (kind === "data") {
      if (!blockAlign || !length || length % blockAlign) {
        throw new Error("WAV 音频数据无效。");
      }
      hasData = true;
    }
  }
  if (!hasData) throw new Error("WAV 缺少音频数据。");
}

const ILLEGAL_FILE_NAME =
  /[<>:"/\\|?*\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu;
const WINDOWS_RESERVED =
  /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/iu;

function truncateUtf8(value: string, maximumBytes: number): string {
  let result = "";
  for (const character of value) {
    if (Buffer.byteLength(result + character, "utf8") > maximumBytes) break;
    result += character;
  }
  return result;
}

/**
 * Produces the exact deterministic filename sent to QQ. The extension is
 * kept, while untrusted song metadata is normalized to one safe basename.
 */
export function safeQQFileName(
  track: Pick<TrackRecord, "title" | "artist">,
): string {
  const clean = (value: string) =>
    value
      .normalize("NFC")
      .replace(ILLEGAL_FILE_NAME, "_")
      .replace(/\s+/g, " ")
      .replace(/^[ .]+|[ .]+$/g, "");
  const title = clean(track.title) || "鲸鱼歌声翻唱";
  const artist = clean(track.artist);
  let stem = `《${title}》${artist ? ` - ${artist}` : ""}（本鱼翻唱）`;
  stem = stem.replace(/^[ .]+|[ .]+$/g, "") || "鲸鱼歌声翻唱";
  if (WINDOWS_RESERVED.test(stem)) stem = `鲸鱼歌声_${stem}`;
  stem = truncateUtf8(stem, 255 - Buffer.byteLength(".mp3", "utf8"));
  stem = stem.replace(/[ .]+$/g, "") || "鲸鱼歌声翻唱";
  if (WINDOWS_RESERVED.test(`${stem}.mp3`)) stem = `鲸鱼歌声_${stem}`;
  return `${stem}.mp3`;
}

export class QQServiceRegistry {
  #service: QQService | undefined;
  #lifetime: AbortSignal | undefined;

  attach(service: QQService, lifetime: AbortSignal): void {
    this.#service = service;
    this.#lifetime = lifetime;
  }

  detach(service: QQService): void {
    if (this.#service === service) {
      this.#service = undefined;
      this.#lifetime = undefined;
    }
  }

  get available(): QQService | undefined {
    return this.#lifetime?.aborted ? undefined : this.#service;
  }

  async health(): Promise<{
    available: boolean;
    voiceApi: boolean;
    fileApi: boolean;
    detail: string;
  }> {
    const service = this.available;
    if (!service) {
      return {
        available: false,
        voiceApi: false,
        fileApi: false,
        detail: "未安装、未启用或尚未连接官方 QQ 插件",
      };
    }
    let online = true;
    try {
      const status = await service.status?.();
      if (status && typeof status === "object") {
        const record = status as Record<string, unknown>;
        if (
          record.online === false ||
          (typeof record.state === "string" && record.state !== "online")
        ) {
          online = false;
        }
      }
    } catch {
      online = false;
    }
    if (!online) {
      return {
        available: false,
        voiceApi: false,
        fileApi: false,
        detail: "QQ 插件当前离线或未启用",
      };
    }
    const voiceApi = hasQQVoiceCapability(service);
    const fileApi = hasQQFileCapability(service);
    const detail =
      voiceApi && fileApi
        ? "官方 QQ WAV 语音条与音频文件接口可用"
        : voiceApi
          ? "官方 QQ WAV 语音条接口可用；音频文件需要 QQ 插件 0.32.0 或更新版本"
          : fileApi
            ? "官方 QQ 音频文件接口可用；WAV 语音条需要 QQ 插件 0.23.0 或更新版本"
            : "需要支持公开媒体接口的 QQ 插件 0.23.0 或更新版本";
    return { available: true, voiceApi, fileApi, detail };
  }
}

export class OfficialQQPublisher implements QQPublisher {
  readonly #registry: QQServiceRegistry;
  readonly #maxQQVoiceBytes: () => number;
  readonly #notificationAllowed: (sessionId: string) => boolean | Promise<boolean>;
  readonly #maxQQFileBytes: () => number;

  constructor(
    registry: QQServiceRegistry,
    maxQQVoiceBytes: () => number,
    notificationAllowed: (
      sessionId: string,
    ) => boolean | Promise<boolean> = () => true,
    maxQQFileBytes: () => number = () => QQ_FILE_SAFE_MAX_BYTES,
  ) {
    this.#registry = registry;
    this.#maxQQVoiceBytes = maxQQVoiceBytes;
    this.#notificationAllowed = notificationAllowed;
    this.#maxQQFileBytes = maxQQFileBytes;
  }

  async sendJobResult(
    job: JobRecord,
    track: TrackRecord,
    delivery: DeliveryState,
    signal: AbortSignal,
    options?: { retry?: boolean; trustedExportRoot?: string },
  ): Promise<QQPublisherResult> {
    const target = job.request.qqTarget;
    if (!target) {
      return { state: "not_sent", error: "任务没有原始 QQ 私聊目标。" };
    }
    const qq = this.#registry.available;
    const format = deliveryFormatOf(
      delivery,
      job.request.deliveryFormat ?? "voice",
    );
    const actionFormat = deliveryFormatFromActionId(delivery.actionId);
    if (actionFormat && actionFormat !== format) {
      return {
        state: "not_sent",
        error: "QQ 投递动作编号与投递格式不一致，已拒绝发送。",
      };
    }
    if (format === "file") {
      return this.#sendFile(
        track,
        delivery,
        target,
        qq,
        signal,
        options?.trustedExportRoot,
      );
    }

    if (!hasQQVoiceCapability(qq)) {
      return {
        state: "not_sent",
        error: "官方 QQ 插件不支持 WAV 语音条公开接口。",
      };
    }
    if (track.mimeType !== "audio/wav") {
      return {
        state: "not_sent",
        error: "当前官方 QQ 接口只能发送 WAV 语音条。",
      };
    }
    const accountProblem = await this.#accountProblem(qq, target.account);
    if (accountProblem) return { state: "not_sent", error: accountProblem };
    let bytes: Buffer;
    try {
      const info = await lstat(track.filePath);
      if (
        !info.isFile() ||
        info.isSymbolicLink() ||
        info.size !== track.sizeBytes
      ) {
        return {
          state: "not_sent",
          error: "成品文件大小与任务记录不一致。",
        };
      }
      bytes = await readFile(track.filePath);
      const actualDigest = digest(bytes);
      if (
        actualDigest !== track.sha256 ||
        actualDigest !== delivery.fileSha256
      ) {
        return {
          state: "not_sent",
          error: "成品文件摘要与生成记录不一致，已拒绝发送。",
        };
      }
    } catch (error) {
      return {
        state: "not_sent",
        error: safeQQFileError(error, "WAV 成品文件"),
      };
    }
    try {
      validateVoiceWav(bytes, this.#maxQQVoiceBytes());
    } catch (error) {
      return {
        state: "not_sent",
        error:
          error instanceof Error && error.message
            ? error.message
            : "WAV 语音条格式无效。",
      };
    }
    if (signal.aborted) return { state: "cancelled", error: "发送已取消。" };

    const input: QQSendMediaInput = {
      sessionId: target.sessionId,
      userId: target.sender,
      actionId: delivery.actionId,
      ...(target.personaId ? { personaId: target.personaId } : {}),
      parts: [
        {
          type: "voice",
          id: track.sha256,
          mime: "audio/wav",
          base64: bytes.toString("base64"),
        },
      ],
    };

    let receipt: QQDeliveryReceipt;
    try {
      receipt = await qq.sendMedia(input, {
        signal,
        retry: options?.retry === true,
      });
    } catch {
      receipt = {
        status: "uncertain",
        confirmed: false,
        retryAutomatically: false,
        error: signal.aborted
          ? "发送调用在平台提交阶段被取消或中断，结果未知，禁止自动重发。"
          : "QQ 发送调用异常结束，结果未知，禁止自动重发。",
      };
    }
    let result = this.#normalise(receipt, "voice");
    if (result.state === "uncertain") {
      try {
        const queried = await qq.mediaDelivery({
          sessionId: target.sessionId,
          userId: target.sender,
          actionId: delivery.actionId,
        });
        const confirmed = this.#normalise(queried, "voice", true);
        if (confirmed.state === "sent") result = confirmed;
      } catch {
        // Query failure does not turn an unknown submission into a retryable one.
      }
    }
    return result;
  }

  async #sendFile(
    track: TrackRecord,
    delivery: DeliveryState,
    target: NonNullable<JobRecord["request"]["qqTarget"]>,
    qq: QQService | undefined,
    signal: AbortSignal,
    trustedExportRoot?: string,
  ): Promise<QQPublisherResult> {
    if (!hasQQFileCapability(qq)) {
      return {
        state: "not_sent",
        error: "官方 QQ 插件不支持公开音频文件接口，需要 0.32.0 或更新版本。",
      };
    }
    const configuredMaximum = this.#maxQQFileBytes();
    const maximum =
      Number.isFinite(configuredMaximum) && configuredMaximum > 0
        ? Math.min(
            QQ_FILE_SAFE_MAX_BYTES,
            Math.floor(configuredMaximum),
          )
        : QQ_FILE_SAFE_MAX_BYTES;
    const verified = await resolveTrustedMP3Delivery(
      track,
      maximum,
      trustedExportRoot,
    );
    if (!verified.ok) return { state: "not_sent", error: verified.error };
    const metadata = verified.file;
    const accountProblem = await this.#accountProblem(qq, target.account);
    if (accountProblem) return { state: "not_sent", error: accountProblem };
    if (
      delivery.fileSizeBytes !== undefined &&
      delivery.fileSizeBytes !== metadata.sizeBytes
    ) {
      return {
        state: "not_sent",
        error: "MP3 文件大小与投递记录不一致，已拒绝发送。",
      };
    }
    let bytes: Buffer;
    try {
      bytes = await readFile(metadata.canonicalPath);
      const verifiedAgain = await resolveTrustedMP3Delivery(
        track,
        maximum,
        trustedExportRoot,
      );
      if (
        !verifiedAgain.ok ||
        verifiedAgain.file.canonicalPath !== metadata.canonicalPath
      ) {
        return {
          state: "not_sent",
          error:
            verifiedAgain.ok
              ? "MP3 成品路径在读取期间发生变化，已拒绝发送。"
              : verifiedAgain.error,
        };
      }
      if (
        bytes.length !== metadata.sizeBytes ||
        digest(bytes) !== metadata.sha256 ||
        digest(bytes) !== delivery.fileSha256
      ) {
        return {
          state: "not_sent",
          error: "MP3 文件摘要与生成记录不一致，已拒绝发送。",
        };
      }
    } catch (error) {
      return {
        state: "not_sent",
        error: safeQQFileError(error, "MP3 成品文件"),
      };
    }
    if (signal.aborted) return { state: "not_sent", error: "发送已取消。" };

    const input: QQSendFileInput = {
      sessionId: target.sessionId,
      userId: target.sender,
      name: safeQQFileName(track),
      base64: bytes.toString("base64"),
      actionId: delivery.actionId,
    };
    let receipt: QQDeliveryReceipt;
    try {
      receipt = await qq.sendFile!(input, { signal });
    } catch {
      receipt = {
        status: "uncertain",
        confirmed: false,
        retryAutomatically: false,
        error: signal.aborted
          ? "文件发送调用在提交阶段被取消或中断，结果未知，禁止自动重发。"
          : "QQ 文件发送调用异常结束，结果未知，禁止自动重发。",
      };
    }
    let result = this.#normalise(receipt, "file");
    if (result.state === "uncertain") {
      try {
        const queried = await qq.mediaDelivery({
          sessionId: target.sessionId,
          userId: target.sender,
          actionId: delivery.actionId,
        });
        const confirmed = this.#normalise(queried, "file", true);
        if (confirmed.state === "sent") result = confirmed;
      } catch {
        // A lookup failure remains unknown and therefore cannot authorize retry.
      }
    }
    return result;
  }

  async notifyDelivery(
    job: JobRecord,
    track: TrackRecord,
    format: "voice" | "file",
    outcome: QQDeliveryNoticeOutcome,
    signal: AbortSignal,
  ): Promise<QQDeliveryNoticeResult> {
    const target = job.request.qqTarget;
    const qq = this.#registry.available;
    if (!target || !qq?.sendText || signal.aborted) {
      return { state: "not_sent" };
    }
    if (await this.#accountProblem(qq, target.account)) {
      return { state: "not_sent" };
    }
    return this.#sendNotice(
      qq,
      target,
      job,
      track,
      signal,
      format,
      outcome.sent,
      outcome.error ? sanitiseDeliveryError(outcome.error) : undefined,
    );
  }

  async notifyFailure(
    job: JobRecord,
    message: string,
    signal: AbortSignal,
  ): Promise<"sent" | "not_sent" | "uncertain"> {
    const target = job.request.qqTarget;
    const qq = this.#registry.available;
    if (!target || !qq?.sendText || signal.aborted) return "not_sent";
    if (await this.#accountProblem(qq, target.account)) return "not_sent";
    const text = `鲸鱼歌声这次没有完成：${sanitiseDeliveryError(message)}`;
    const result = await this.#sendText(
      qq,
      target.sessionId,
      target.sender,
      `whale-song:${job.id}:${job.request.deliveryFormat === "file" ? "file:" : ""}failed`,
      text,
      signal,
    );
    return result.state;
  }

  async #sendNotice(
    qq: QQService,
    target: NonNullable<JobRecord["request"]["qqTarget"]>,
    job: JobRecord,
    track: TrackRecord,
    signal: AbortSignal,
    format: "voice" | "file",
    sent: boolean,
    error?: string,
  ): Promise<{ state: "sent" | "not_sent" | "uncertain"; messageId?: string }> {
    const kind = format === "file" ? "音频文件" : "语音条";
    const text = sent
      ? `《${track.title}》唱好了，刚刚的${kind}就是成品。`
      : `《${track.title}》已经唱好并保存在播放器里，但 QQ ${kind}还没有发出：${error ?? "当前不可发送"}`;
    const outcome = sent ? "done" : "failed";
    return this.#sendText(
      qq,
      target.sessionId,
      target.sender,
      `whale-song:${job.id}:${format === "file" ? "file:" : ""}${outcome}`,
      text,
      signal,
    );
  }

  async #sendText(
    qq: QQService,
    sessionId: string,
    userId: string,
    messageId: string,
    text: string,
    signal: AbortSignal,
  ): Promise<{
    state: "sent" | "not_sent" | "uncertain";
    messageId?: string;
  }> {
    if (!qq.sendText || signal.aborted) return { state: "not_sent" };
    try {
      const allowed = await waitForAbort(
        Promise.resolve(this.#notificationAllowed(sessionId)),
        signal,
      );
      if (!allowed || signal.aborted) {
        return { state: "not_sent" };
      }
    } catch {
      return { state: "not_sent" };
    }
    let started = false;
    try {
      const pending = Promise.resolve().then(() =>
        qq.sendText!({
          userId,
          messageId,
          text,
        }),
      );
      started = true;
      const result = (await waitForAbort(pending, signal)) as Record<
        string,
        unknown
      >;
      if (result?.status === "uncertain") return { state: "uncertain" };
      if (result?.status === "sent" || result?.status === "generated") {
        return {
          state: result.status === "sent" ? "sent" : "not_sent",
          ...(validMessageId(result.messageId)
            ? { messageId: result.messageId }
            : {}),
        };
      }
      return { state: "not_sent" };
    } catch {
      return { state: started ? "uncertain" : "not_sent" };
    }
  }

  async #accountProblem(
    qq: QQService,
    expected: string,
  ): Promise<string | undefined> {
    if (typeof qq.getSelfId !== "function") return undefined;
    try {
      const actual = await qq.getSelfId();
      if (!actual) {
        return "无法确认当前 QQ 机器人账号，已阻止发送。";
      }
      if (actual !== expected) {
        return "原任务使用的 QQ 机器人账号已切换，已阻止向可能不同的账号发送。";
      }
    } catch {
      return "读取当前 QQ 机器人账号失败，已阻止发送。";
    }
    return undefined;
  }

  #normalise(
    receipt: QQDeliveryReceipt,
    format: "voice" | "file",
    query = false,
  ): QQPublisherResult {
    const typedParts = receipt.parts?.some((part) => part.type !== undefined);
    const matchingParts = receipt.parts?.filter(
      (part) => !typedParts || part.type === format,
    );
    if (
      query &&
      format === "file" &&
      (!receipt.parts ||
        !receipt.parts.some(
          (part) =>
            part.type === "file" &&
            part.state === "sent" &&
            validMessageId(part.messageId),
        ))
    ) {
      return {
        state: "uncertain",
        error:
          receipt.error ??
          "QQ 回执中没有匹配的音频文件发送记录。",
      };
    }
    if (
      query &&
      typedParts &&
      (!matchingParts ||
        !matchingParts.some(
          (part) => part.state === "sent" && validMessageId(part.messageId),
        ))
    ) {
      return {
        state: "uncertain",
        error:
          receipt.error ??
          `QQ 回执中没有匹配的${format === "file" ? "文件" : "语音"}发送记录。`,
      };
    }
    const confirmedMessageId =
      (validMessageId(receipt.messageId) ? receipt.messageId : undefined) ??
      matchingParts?.find(
        (part) =>
          (!typedParts || part.type === format) &&
          validMessageId(part.messageId),
      )?.messageId;
    if (
      receipt.confirmed === true &&
      receipt.status === "sent" &&
      confirmedMessageId
    ) {
      return { state: "sent", messageId: confirmedMessageId };
    }
    if (
      receipt.status === "uncertain" ||
      receipt.parts?.some((part) => part.state === "pending")
    ) {
      return {
        state: "uncertain",
        error: receipt.error ?? "QQ 发送结果未知。",
      };
    }
    if (
      receipt.status === "not_submitted" ||
      receipt.status === "cancelled" ||
      receipt.status === "failed"
    ) {
      return {
        state: receipt.status === "cancelled" ? "cancelled" : "not_sent",
        error: receipt.error ?? "QQ 明确未发送。",
      };
    }
    return {
      state: "uncertain",
      error: receipt.error ?? "QQ 回执不完整，按结果未知处理。",
    };
  }
}

export function qqTargetNotice(job: JobRecord): string | undefined {
  if (!job.request.qqTarget) return undefined;
  return `QQ 私聊 ${now()}`;
}

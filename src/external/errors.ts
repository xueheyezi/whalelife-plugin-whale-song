/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

export type ExternalEngineErrorCode =
  | "config_missing"
  | "config_invalid"
  | "config_busy"
  | "upgrade_invalid"
  | "upgrade_unverified"
  | "config_changed"
  | "url_invalid"
  | "address_blocked"
  | "redirect_blocked"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "request_rejected"
  | "request_timeout"
  | "request_cancelled"
  | "network"
  | "proxy_incompatible"
  | "internal"
  | "protocol_invalid"
  | "unsupported"
  | "harmony_unverified"
  | "upload_too_large"
  | "upload_changed"
  | "voice_too_long"
  | "submission_uncertain"
  | "cancel_unconfirmed"
  | "job_queued"
  | "job_running"
  | "job_failed"
  | "job_cancelled"
  | "training_unsupported"
  | "training_upload_confirmation_required"
  | "training_limit_exceeded"
  | "training_manifest_invalid"
  | "training_source_missing"
  | "training_staging_exists"
  | "training_publish_failed"
  | "poll_timeout"
  | "artifact_missing"
  | "artifact_too_large"
  | "artifact_size_mismatch"
  | "artifact_hash_mismatch"
  | "artifact_wav_invalid"
  | "artifact_duration_mismatch"
  | "export_failed";

const DETAILS: Record<ExternalEngineErrorCode, string> = {
  config_missing: "尚未配置外部引擎。",
  config_invalid: "外部引擎配置损坏或无效；已停止使用外部引擎。",
  config_busy: "仍有未结束或待恢复的外部任务，暂时不能修改或清除外部引擎配置。",
  upgrade_invalid: "只能将被阻止的旧 HTTP 地址迁移到同一主机的 HTTPS 服务，请刷新后重试。",
  upgrade_unverified: "HTTPS 服务未能确认原有任务编号，已保留原配置。",
  config_changed: "任务排队后外部引擎配置已变化，已拒绝继续执行。",
  url_invalid: "外部引擎地址无效，请检查协议、主机和端口。",
  address_blocked: "外部引擎地址没有通过本机网络安全检查。",
  redirect_blocked: "外部引擎返回了重定向，已按安全策略拒绝跟随。",
  unauthorized: "外部引擎拒绝了身份验证，请检查访问令牌。",
  forbidden: "外部引擎不允许当前请求。",
  not_found: "外部引擎接口或任务不存在。",
  request_rejected: "外部引擎拒绝了请求。",
  request_timeout: "外部引擎响应超时。",
  request_cancelled: "外部引擎请求已取消。",
  network: "无法连接外部引擎。",
  proxy_incompatible: "无法安全地使用宿主代理连接外部引擎，未改走直连。如果是本地 HTTP 引擎，请检查宿主已有的代理例外配置，或改用 HTTPS。",
  internal: "外部训练任务在本地处理时发生内部错误。",
  protocol_invalid: "外部引擎响应不符合鲸鱼歌声协议。",
  unsupported: "外部引擎不支持本次任务所需能力。",
  harmony_unverified: "外部引擎未明确支持只转换分轨主唱。已停止，未上传音频。请改用支持主唱分轨的引擎，或明确选择转换整条人声。",
  upload_too_large: "上传内容超过外部引擎允许的大小。",
  upload_changed: "上传文件在提交前发生变化。",
  voice_too_long: "外部引擎返回的成品超过当前 QQ 语音条大小上限。",
  submission_uncertain: "外部引擎可能已经接收任务，但未收到可靠回执；不会自动重发。",
  cancel_unconfirmed: "未能确认外部引擎已取消任务；已保留远端任务编号，可继续重试取消。",
  job_queued: "任务正在外部引擎排队。",
  job_running: "外部引擎正在处理任务。",
  job_failed: "外部引擎报告任务失败。",
  job_cancelled: "外部引擎已取消这个任务。",
  training_unsupported: "外部引擎尚未声明声音训练能力。",
  training_upload_confirmation_required: "向外部引擎上传训练样本前需要明确确认。",
  training_limit_exceeded: "训练样本或训练参数超过外部引擎允许的上限。",
  training_manifest_invalid: "外部训练产物清单与本次训练记录不一致。",
  training_source_missing: "训练样本在提交前已过期、变化或不可用。",
  training_staging_exists: "训练音色暂存目录或目标目录已存在，已拒绝覆盖。",
  training_publish_failed: "无法把外部训练产物原子保存到音色目录。",
  poll_timeout: "等待外部引擎完成任务超时。",
  artifact_missing: "外部引擎没有提供所需的成品文件。",
  artifact_too_large: "外部引擎返回的成品超过允许的大小。",
  artifact_size_mismatch: "外部引擎成品大小与声明不一致。",
  artifact_hash_mismatch: "外部引擎成品 SHA-256 与声明不一致。",
  artifact_wav_invalid: "外部引擎返回的 WAV 文件头无效。",
  artifact_duration_mismatch: "外部引擎成品时长无效或与声明不一致。",
  export_failed: "无法把外部引擎成品原子保存到导出目录。",
};

export class ExternalEngineError extends Error {
  readonly code: ExternalEngineErrorCode;
  readonly retryable: boolean;
  readonly submissionUncertain: boolean;

  constructor(
    code: ExternalEngineErrorCode,
    options: { retryable?: boolean; submissionUncertain?: boolean } = {},
  ) {
    super(DETAILS[code]);
    this.name = "ExternalEngineError";
    this.code = code;
    this.retryable =
      options.retryable ??
      (code === "network" || code === "request_timeout");
    this.submissionUncertain = options.submissionUncertain ?? false;
    if (code === "cancel_unconfirmed") this.retryable = false;
  }
}

export function externalErrorDetail(code: string): string {
  return DETAILS[code as ExternalEngineErrorCode] ?? "外部引擎发生错误。";
}

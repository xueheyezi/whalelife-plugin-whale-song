/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { createReadStream } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { ProcessRunner } from "../audio/runner.ts";
import type { UploadRecord, VoiceRecord } from "../core/model.ts";
import {
  ensureWritableDirectory,
  sanitizeVoiceName,
} from "../core/settings.ts";
import type { StateRepository } from "../core/store.ts";
import { UPLOAD_RETENTION_MS, type UploadStore } from "../web/uploads.ts";

const VALIDATION_MARKER = "WHALE_SONG_RVC_VALIDATION:";
const VALIDATION_ERROR_MARKER = "WHALE_SONG_RVC_VALIDATION_ERROR:";
const MAX_FUTURE_CLOCK_SKEW_MS = 5 * 60_000;
const VALIDATION_TIMEOUT_MS = 2 * 60_000;
const UPLOAD_ID = /^[a-f0-9-]{16,64}$/i;
const SHA256 = /^[a-f0-9]{64}$/;

export interface RvcImportValidation {
  format: "whale-song-rvc-import-validation-v1";
  version: "v1" | "v2";
  sampleRateHz: 32000 | 40000 | 48000;
  hasPitch: boolean;
  expectedIndexDimension: number;
  speakerCount: number;
  tensorCount: number;
  indexDimension?: number;
  indexVectors?: number;
}

export interface RvcImportValidator {
  validate(
    input: { modelPath: string; indexPath?: string },
    signal?: AbortSignal,
  ): Promise<RvcImportValidation>;
}

export class RvcImportValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RvcImportValidationError";
  }
}

function parseValidation(value: unknown): RvcImportValidation {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RvcImportValidationError("模型校验器返回了无效结果。");
  }
  const result = value as Record<string, unknown>;
  const integer = (key: string, minimum: number, maximum: number): number => {
    const candidate = result[key];
    if (
      typeof candidate !== "number" ||
      !Number.isInteger(candidate) ||
      candidate < minimum ||
      candidate > maximum
    ) {
      throw new RvcImportValidationError("模型校验器返回的元数据无效。");
    }
    return candidate;
  };
  if (result.format !== "whale-song-rvc-import-validation-v1") {
    throw new RvcImportValidationError("模型校验器版本不受支持。");
  }
  if (result.version !== "v1" && result.version !== "v2") {
    throw new RvcImportValidationError("模型版本不受支持。");
  }
  const sampleRateHz = integer("sampleRateHz", 8000, 192000);
  if (
    sampleRateHz !== 32000 &&
    sampleRateHz !== 40000 &&
    sampleRateHz !== 48000
  ) {
    throw new RvcImportValidationError("模型采样率不受支持。");
  }
  if (typeof result.hasPitch !== "boolean") {
    throw new RvcImportValidationError("模型的音高能力标记无效。");
  }
  const expectedIndexDimension = integer("expectedIndexDimension", 1, 4096);
  const speakerCount = integer("speakerCount", 1, 10000);
  const tensorCount = integer("tensorCount", 50, 100000);
  const parsed: RvcImportValidation = {
    format: "whale-song-rvc-import-validation-v1",
    version: result.version,
    sampleRateHz: sampleRateHz as 32000 | 40000 | 48000,
    hasPitch: result.hasPitch,
    expectedIndexDimension,
    speakerCount,
    tensorCount,
  };
  if (result.indexDimension !== undefined || result.indexVectors !== undefined) {
    const indexDimension = integer("indexDimension", 1, 4096);
    const indexVectors = integer("indexVectors", 1, 100000000);
    if (indexDimension !== expectedIndexDimension) {
      throw new RvcImportValidationError("索引维度与模型不一致。");
    }
    parsed.indexDimension = indexDimension;
    parsed.indexVectors = indexVectors;
  }
  return parsed;
}

function validationError(stderr: string): string | undefined {
  const line = stderr
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => entry.startsWith(VALIDATION_ERROR_MARKER));
  if (!line) return undefined;
  const message = line.slice(VALIDATION_ERROR_MARKER.length).trim();
  return Array.from(message.replace(/[\u0000-\u001f\u007f]/g, " "))
    .slice(0, 300)
    .join("");
}

export class PythonRvcImportValidator implements RvcImportValidator {
  readonly #runner: Pick<ProcessRunner, "run">;
  readonly #pythonPath: () => string;
  readonly #scriptPath: string;

  constructor(options: {
    pythonPath: () => string;
    runner?: Pick<ProcessRunner, "run">;
    scriptPath?: string;
  }) {
    this.#pythonPath = options.pythonPath;
    this.#runner = options.runner ?? new ProcessRunner();
    this.#scriptPath =
      options.scriptPath ??
      fileURLToPath(new URL("./validate-rvc-import.py", import.meta.url));
  }

  async validate(
    input: { modelPath: string; indexPath?: string },
    signal?: AbortSignal,
  ): Promise<RvcImportValidation> {
    const executable = this.#pythonPath().trim();
    if (!executable) {
      throw new RvcImportValidationError(
        "导入已有音色前，请先在设置中配置本机 RVC Python，用于安全校验模型。",
      );
    }
    if (!isAbsolute(executable)) {
      throw new RvcImportValidationError(
        "RVC Python 路径必须是主机上的绝对路径。",
      );
    }
    const args = [
      this.#scriptPath,
      resolve(input.modelPath),
      ...(input.indexPath
        ? ["--index", resolve(input.indexPath)]
        : []),
    ];
    const result = await this.#runner.run({
      executable,
      args,
      cwd: dirname(this.#scriptPath),
      env: {
        ...process.env,
        PYTHONUTF8: "1",
        PYTHONIOENCODING: "utf-8",
        PYTHONNOUSERSITE: "1",
        PYTHONDONTWRITEBYTECODE: "1",
        CUDA_VISIBLE_DEVICES: "",
        TORCH_FORCE_NO_WEIGHTS_ONLY_LOAD: "0",
      },
      timeoutMs: VALIDATION_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
      maxOutputBytes: 128 * 1024,
    });
    if (result.cancelled || signal?.aborted) {
      throw new RvcImportValidationError("音色校验已取消。");
    }
    if (result.timedOut) {
      throw new RvcImportValidationError(
        "音色模型校验超时，请检查 RVC Python 环境后重试。",
      );
    }
    if (result.spawnError) {
      throw new RvcImportValidationError(
        "无法启动配置的 RVC Python 来校验音色模型。",
      );
    }
    if (result.exitCode !== 0) {
      throw new RvcImportValidationError(
        validationError(result.stderr) ||
          "模型或索引校验失败，请确认它们是有效的 RVC 文件。",
      );
    }
    const marker = result.stdout
      .split(/\r?\n/)
      .map((entry) => entry.trim())
      .find((entry) => entry.startsWith(VALIDATION_MARKER));
    if (!marker) {
      throw new RvcImportValidationError("模型校验器没有返回有效结果。");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(marker.slice(VALIDATION_MARKER.length));
    } catch {
      throw new RvcImportValidationError("模型校验器返回的数据无法解析。");
    }
    return parseValidation(parsed);
  }
}

function isWithin(root: string, candidate: string): boolean {
  let left = resolve(root);
  let right = resolve(candidate);
  if (process.platform === "win32") {
    left = left.toLowerCase();
    right = right.toLowerCase();
  }
  const rel = relative(left, right);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

function uploadId(value: unknown, label: string): string {
  if (typeof value !== "string" || !UPLOAD_ID.test(value)) {
    throw new Error(`${label}无效。`);
  }
  return value;
}

async function sha256File(path: string): Promise<string> {
  try {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) {
      hash.update(chunk as Buffer);
    }
    return hash.digest("hex");
  } catch {
    throw new Error("音色文件无法读取，请检查所选目录权限后重试。");
  }
}

function filesystemError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as NodeJS.ErrnoException).code;
  return (
    typeof code === "string" &&
    [
      "EACCES",
      "EEXIST",
      "EFBIG",
      "EIO",
      "ENOENT",
      "ENOSPC",
      "ENOTDIR",
      "EPERM",
      "EROFS",
      "EXDEV",
      "UNKNOWN",
    ].includes(code)
  );
}

async function verifyUpload(
  upload: UploadRecord,
  uploadsRoot: string,
  purpose: "voice-model" | "voice-index",
  nowMs: number,
): Promise<{ path: string; sizeBytes: number; sha256: string }> {
  if (
    upload.purpose !== purpose ||
    typeof upload.tempPath !== "string" ||
    !isAbsolute(upload.tempPath) ||
    upload.tempPath.includes("\0") ||
    !SHA256.test(upload.sha256) ||
    !Number.isSafeInteger(upload.sizeBytes) ||
    upload.sizeBytes <= 0
  ) {
    throw new Error(
      purpose === "voice-model"
        ? "模型上传记录无效，请重新选择 .pth 文件。"
        : "索引上传记录无效，请重新选择 .index 文件。",
    );
  }
  const expectedExtension = purpose === "voice-model" ? ".pth" : ".index";
  if (!upload.name.toLowerCase().endsWith(expectedExtension)) {
    throw new Error(`文件扩展名必须是 ${expectedExtension}。`);
  }
  const createdAt = Date.parse(upload.createdAt);
  if (
    !Number.isFinite(createdAt) ||
    createdAt > nowMs + MAX_FUTURE_CLOCK_SKEW_MS ||
    nowMs - createdAt > UPLOAD_RETENTION_MS
  ) {
    throw new Error("上传文件已经过期，请重新选择模型或索引。");
  }
  if (!isWithin(uploadsRoot, upload.tempPath)) {
    throw new Error("上传路径越出插件私有上传目录，已拒绝导入。");
  }
  const canonicalRoot = await realpath(uploadsRoot).catch(() => {
    throw new Error("插件私有上传目录不可用，请重新选择文件。");
  });
  let info: Awaited<ReturnType<typeof lstat>>;
  let canonicalFile: string;
  try {
    info = await lstat(upload.tempPath);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("not-file");
    canonicalFile = await realpath(upload.tempPath);
  } catch {
    throw new Error("上传文件不存在、发生变化或不是普通文件，请重新选择。");
  }
  if (!isWithin(canonicalRoot, canonicalFile)) {
    throw new Error("上传路径越出插件私有上传目录，已拒绝导入。");
  }
  const current = await stat(canonicalFile).catch(() => undefined);
  if (
    !current?.isFile() ||
    current.size <= 0 ||
    current.size !== upload.sizeBytes
  ) {
    throw new Error("上传文件已经变化，请重新选择模型或索引。");
  }
  const hash = await sha256File(canonicalFile);
  if (hash !== upload.sha256) {
    throw new Error("上传文件内容与记录不一致，请重新选择模型或索引。");
  }
  return { path: canonicalFile, sizeBytes: current.size, sha256: hash };
}

export class VoiceImportService {
  readonly #repo: StateRepository;
  readonly #uploads: UploadStore;
  readonly #uploadsRoot: string;
  readonly #voicesRoot: () => string;
  readonly #validator: RvcImportValidator;
  readonly #now: () => Date;
  #tail: Promise<unknown> = Promise.resolve();

  constructor(options: {
    repo: StateRepository;
    uploads: UploadStore;
    uploadsRoot: string;
    voicesRoot: () => string;
    validator: RvcImportValidator;
    now?: () => Date;
  }) {
    this.#repo = options.repo;
    this.#uploads = options.uploads;
    this.#uploadsRoot = resolve(options.uploadsRoot);
    this.#voicesRoot = options.voicesRoot;
    this.#validator = options.validator;
    this.#now = options.now ?? (() => new Date());
  }

  async importVoice(
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<VoiceRecord> {
    const run = this.#tail
      .catch(() => undefined)
      .then(() => this.#importVoice(payload, signal));
    this.#tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #importVoice(
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<VoiceRecord> {
    signal?.throwIfAborted();
    const modelUploadId = uploadId(payload.modelUploadId, "模型上传 ID ");
    const indexUploadId =
      payload.indexUploadId === undefined ||
      payload.indexUploadId === null ||
      payload.indexUploadId === ""
        ? undefined
        : uploadId(payload.indexUploadId, "索引上传 ID ");
    if (indexUploadId === modelUploadId) {
      throw new Error("模型文件和索引文件不能使用同一个上传。");
    }

    const state = await this.#repo.read();
    const name = sanitizeVoiceName(
      payload.name,
      state.voices.map((voice) => voice.name),
    );
    const modelUpload = state.uploads.find(
      (upload) => upload.id === modelUploadId,
    );
    if (!modelUpload) {
      throw new Error("模型上传已经失效，请重新选择 .pth 文件。");
    }
    const indexUpload = indexUploadId
      ? state.uploads.find((upload) => upload.id === indexUploadId)
      : undefined;
    if (indexUploadId && !indexUpload) {
      throw new Error("索引上传已经失效，请重新选择 .index 文件。");
    }

    const configuredRoot = this.#voicesRoot().trim();
    if (!configuredRoot) {
      throw new Error("请先在设置中选择保存音色模型的目录。");
    }
    let voicesRoot: string;
    try {
      voicesRoot = (await ensureWritableDirectory(configuredRoot)).path;
    } catch (error) {
      if (filesystemError(error)) {
        throw new Error(
          "音色模型目录不可写或空间不足，请检查目录权限后重试。",
        );
      }
      throw error;
    }
    const now = this.#now();
    const nowIso = now.toISOString();
    const model = await verifyUpload(
      modelUpload,
      this.#uploadsRoot,
      "voice-model",
      now.getTime(),
    );
    const index = indexUpload
      ? await verifyUpload(
          indexUpload,
          this.#uploadsRoot,
          "voice-index",
          now.getTime(),
        )
      : undefined;

    const voiceId = randomUUID();
    const stagingDirectory = join(voicesRoot, `.voice-import-${voiceId}`);
    const finalDirectory = join(voicesRoot, voiceId);
    let published = false;
    try {
      await mkdir(stagingDirectory, { mode: 0o700 });
      const stagingModel = join(stagingDirectory, "model.pth");
      const stagingIndex = join(stagingDirectory, "voice.index");
      await copyFile(
        model.path,
        stagingModel,
        constants.COPYFILE_EXCL,
      );
      if (indexUpload) {
        await copyFile(
          index!.path,
          stagingIndex,
          constants.COPYFILE_EXCL,
        );
      }
      const [modelSha256, indexSha256] = await Promise.all([
        sha256File(stagingModel),
        indexUpload ? sha256File(stagingIndex) : Promise.resolve(undefined),
      ]);
      if (
        modelSha256 !== model.sha256 ||
        (index && indexSha256 !== index.sha256)
      ) {
        throw new Error("模型或索引在上传后发生变化，请重新选择。");
      }
      const validation = await this.#validator.validate(
        {
          modelPath: stagingModel,
          ...(index ? { indexPath: stagingIndex } : {}),
        },
        signal,
      );
      if (
        index &&
        (validation.indexDimension === undefined ||
          validation.indexDimension !== validation.expectedIndexDimension)
      ) {
        throw new Error("索引维度与模型不一致。");
      }
      const totalSize = model.sizeBytes + (index?.sizeBytes ?? 0);
      const manifest = {
        format: "whale-song-rvc-import-v1",
        voiceId,
        name,
        origin: "imported",
        modelSha256,
        ...(indexSha256 ? { indexSha256 } : {}),
        createdAt: nowIso,
        validation,
      };
      await writeFile(
        join(stagingDirectory, "manifest.json"),
        JSON.stringify(manifest, null, 2),
        { encoding: "utf8", flag: "wx", mode: 0o600 },
      );
      await rename(stagingDirectory, finalDirectory);
      published = true;

      const record: VoiceRecord = {
        id: voiceId,
        name,
        kind: "custom-rvc",
        origin: "imported",
        status: "ready",
        stepCount: null,
        sourceDurationSec: null,
        clipCount: null,
        estimatedMinutes: null,
        createdAt: nowIso,
        updatedAt: nowIso,
        storageRoot: voicesRoot,
        sizeBytes: totalSize,
        modelPath: join(finalDirectory, "model.pth"),
        modelSha256,
        ...(indexSha256
          ? {
              indexPath: join(finalDirectory, "voice.index"),
              indexSha256,
            }
          : {}),
        description: validation.hasPitch
          ? `从已有 RVC ${validation.version} 模型导入（${validation.sampleRateHz / 1000} kHz，带音高${validation.speakerCount > 1 ? "，默认说话人 0" : ""}）。`
          : `从已有 RVC ${validation.version} 模型导入（${validation.sampleRateHz / 1000} kHz${validation.speakerCount > 1 ? "，默认说话人 0" : ""}）。`,
        modelVersion: validation.version,
        sampleRateHz: validation.sampleRateHz,
        speakerId: 0,
      };
      try {
        await this.#repo.update((draft) => {
          record.name = sanitizeVoiceName(
            record.name,
            draft.voices.map((voice) => voice.name),
          );
          record.updatedAt = new Date().toISOString();
          draft.voices.push(structuredClone(record));
        });
      } catch (error) {
        await rm(finalDirectory, { recursive: true, force: true }).catch(
          () => undefined,
        );
        published = false;
        throw error;
      }
      await Promise.allSettled([
        this.#uploads.remove(modelUpload.id),
        ...(indexUpload ? [this.#uploads.remove(indexUpload.id)] : []),
      ]);
      return structuredClone(record);
    } catch (error) {
      if (filesystemError(error)) {
        throw new Error(
          "音色文件无法保存或读取，请检查所选目录权限与剩余空间后重试。",
        );
      }
      throw error;
    } finally {
      if (!published) {
        await rm(stagingDirectory, { recursive: true, force: true }).catch(
          () => undefined,
        );
      }
    }
  }
}

/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import type { IncomingHttpHeaders } from "node:http";
import { ExternalEngineError } from "./errors.ts";
import {
  EXTERNAL_ENGINE_PROTOCOL,
  type ExternalArtifactDescriptor,
  type ExternalEngineHealth,
  type ExternalEngineJobStatus,
  type ExternalJobStatus,
  type ExternalMountedVoice,
  type ExternalMountedVoiceFile,
  type ExternalTrainingArtifacts,
  type ExternalTrainingJobStatus,
  type ExternalTrainingLimits,
  type ExternalTrainingMetrics,
  type ExternalTrainingStage,
} from "./types.ts";

type UnknownRecord = Record<string, unknown>;

function object(value: unknown): UnknownRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as UnknownRecord)
    : undefined;
}

function safeIdentifier(value: unknown, max = 80): string | undefined {
  return typeof value === "string" &&
    value.length <= max &&
    /^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(value)
    ? value
    : undefined;
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0
    ? value
    : undefined;
}

function positiveFinite(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value > 0
    ? value
    : undefined;
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0
    ? value
    : undefined;
}

function normalizeSha(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const value = raw.trim().toLowerCase();
  return /^[a-f0-9]{64}$/.test(value) ? value : undefined;
}

function artifact(value: unknown): ExternalArtifactDescriptor | undefined {
  const entry = object(value);
  if (!entry) return undefined;
  const sizeBytes = positiveInteger(entry.sizeBytes ?? entry.size_bytes);
  const sha256 = normalizeSha(entry.sha256 ?? entry.hash);
  const durationSec = positiveFinite(entry.durationSec ?? entry.duration_sec ?? entry.duration);
  if (!sizeBytes || !sha256) return undefined;
  return {
    sizeBytes,
    sha256,
    ...(durationSec !== undefined ? { durationSec } : {}),
  };
}

function parseErrorCode(root: UnknownRecord): string | undefined {
  const error = root.error;
  if (typeof error === "string") return safeIdentifier(error, 64);
  const objectError = object(error);
  return safeIdentifier(
    objectError?.code ?? objectError?.reason ?? objectError?.type,
    64,
  );
}

function ownField(
  entry: UnknownRecord,
  ...names: string[]
): { present: boolean; value: unknown } {
  for (const name of names) {
    if (Object.hasOwn(entry, name)) {
      return { present: true, value: entry[name] };
    }
  }
  return { present: false, value: undefined };
}

function boundedPositiveInteger(
  value: unknown,
  max?: number,
): number | undefined {
  const parsed = positiveInteger(value);
  if (!parsed || (max !== undefined && parsed > max)) return undefined;
  return parsed;
}

export function parseExternalHealth(raw: unknown): ExternalEngineHealth {
  const value = object(raw);
  if (
    !value ||
    value.protocol !== EXTERNAL_ENGINE_PROTOCOL ||
    (value.status !== "ok" && value.status !== "ready")
  ) {
    throw new ExternalEngineError("protocol_invalid");
  }
  const version = safeIdentifier(value.version, 80);
  const capabilities = object(value.capabilities);
  const limits = object(value.limits);
  if (!version || !capabilities || !limits) {
    throw new ExternalEngineError("protocol_invalid");
  }
  if (typeof capabilities.cover !== "boolean") {
    throw new ExternalEngineError("protocol_invalid");
  }
  if (capabilities.training !== undefined && typeof capabilities.training !== "boolean") {
    throw new ExternalEngineError("protocol_invalid");
  }
  const training = capabilities.training ?? false;
  if (capabilities.singingEffects !== undefined && typeof capabilities.singingEffects !== "boolean") {
    throw new ExternalEngineError("protocol_invalid");
  }
  if (
    capabilities.harmony !== undefined &&
    typeof capabilities.harmony !== "boolean"
  ) {
    throw new ExternalEngineError("protocol_invalid");
  }
  const maxUploadBytes = positiveInteger(
    limits.maxUploadBytes ?? limits.max_upload_bytes,
  );
  if (!maxUploadBytes) throw new ExternalEngineError("protocol_invalid");
  const maxDurationSec = positiveFinite(
    limits.maxDurationSec ?? limits.max_duration_sec ?? limits.maxDuration,
  );
  let trainingLimits: ExternalTrainingLimits | undefined;
  if (training) {
    const rawTraining = object(limits.training);
    if (!rawTraining) throw new ExternalEngineError("protocol_invalid");
    const required = (names: string[], max?: number): number => {
      const field = ownField(rawTraining, ...names);
      const parsed = field.present
        ? boundedPositiveInteger(field.value, max)
        : undefined;
      if (parsed === undefined) throw new ExternalEngineError("protocol_invalid");
      return parsed;
    };
    const optional = (names: string[], max?: number): number | undefined => {
      const field = ownField(rawTraining, ...names);
      if (!field.present) return undefined;
      const parsed = boundedPositiveInteger(field.value, max);
      if (parsed === undefined) throw new ExternalEngineError("protocol_invalid");
      return parsed;
    };
    const maxTrainingUploadBytes = required(
      ["maxUploadBytes", "max_upload_bytes"],
    );
    const maxSourceFiles = required(["maxSourceFiles", "max_source_files"], 500);
    const maxSourceDurationSec = optional([
      "maxSourceDurationSec",
      "max_source_duration_sec",
    ]);
    const maxSteps = optional(["maxSteps", "max_steps"], 10_000);
    const maxModelBytes = required(["maxModelBytes", "max_model_bytes"]);
    const maxIndexBytes = required(["maxIndexBytes", "max_index_bytes"]);
    const maxPreviewBytes = required([
      "maxPreviewBytes",
      "max_preview_bytes",
    ]);
    const maxPreviewDurationSec = optional(
      ["maxPreviewDurationSec", "max_preview_duration_sec"],
      60,
    );
    trainingLimits = {
      maxUploadBytes: maxTrainingUploadBytes,
      maxSourceFiles,
      ...(maxSourceDurationSec !== undefined ? { maxSourceDurationSec } : {}),
      ...(maxSteps !== undefined ? { maxSteps } : {}),
      maxModelBytes,
      maxIndexBytes,
      maxPreviewBytes,
      ...(maxPreviewDurationSec !== undefined
        ? { maxPreviewDurationSec }
        : {}),
    };
  }
  return {
    protocol: EXTERNAL_ENGINE_PROTOCOL,
    status: value.status,
    version,
    capabilities: {
      cover: capabilities.cover,
      ...(capabilities.singingEffects === true ? { singingEffects: true } : {}),
      training,
      ...(typeof capabilities.harmony === "boolean"
        ? { harmony: capabilities.harmony }
        : {}),
      ...(capabilities.harmony === true && capabilities.harmonyRouting === "lead-only-v1"
        ? { harmonyRouting: "lead-only-v1" as const } : {}),
    },
    limits: {
      maxUploadBytes,
      ...(maxDurationSec !== undefined ? { maxDurationSec } : {}),
      ...(trainingLimits ? { training: trainingLimits } : {}),
    },
  };
}

function mountedVoiceFile(raw: unknown, required: boolean): ExternalMountedVoiceFile | undefined {
  const entry = object(raw);
  if (!entry) {
    if (required) throw new ExternalEngineError("protocol_invalid");
    return undefined;
  }
  const filename =
    typeof entry.filename === "string" && entry.filename.trim() && entry.filename.length <= 255
      ? entry.filename.trim()
      : undefined;
  const sizeBytes = positiveInteger(entry.sizeBytes ?? entry.size_bytes);
  const sha256 = normalizeSha(entry.sha256 ?? entry.hash);
  if (!filename || !sizeBytes || !sha256) throw new ExternalEngineError("protocol_invalid");
  return { filename, sizeBytes, sha256 };
}

export function parseExternalMountedVoices(raw: unknown): ExternalMountedVoice[] {
  const value = object(raw);
  if (!value || !Array.isArray(value.voices)) throw new ExternalEngineError("protocol_invalid");
  const voices: ExternalMountedVoice[] = [];
  for (const item of value.voices) {
    const entry = object(item);
    if (!entry) throw new ExternalEngineError("protocol_invalid");
    const id =
      typeof entry.id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(entry.id)
        ? entry.id
        : undefined;
    if (!id) throw new ExternalEngineError("protocol_invalid");
    const model = mountedVoiceFile(entry.model, true)!;
    const index = mountedVoiceFile(entry.index, false);
    const name =
      typeof entry.name === "string" && entry.name.trim() && entry.name.length <= 120
        ? entry.name.trim()
        : undefined;
    voices.push({ id, ...(name ? { name } : {}), model, ...(index ? { index } : {}) });
  }
  return voices;
}

export function parseExternalJobId(raw: unknown): string {
  const value = object(raw);
  const nested = object(value?.job);
  const id =
    safeIdentifier(value?.id, 128) ??
    safeIdentifier(value?.jobId, 128) ??
    safeIdentifier(nested?.id, 128);
  if (!id || id === "." || id === "..") {
    throw new ExternalEngineError("protocol_invalid");
  }
  return id;
}

function findArtifacts(root: UnknownRecord): {
  wav?: ExternalArtifactDescriptor;
  mp3?: ExternalArtifactDescriptor;
} {
  const result = object(root.result) ?? object(root.output);
  const artifacts = object(root.artifacts) ?? object(root.files);
  const directWav =
    artifact(root.wav) ??
    artifact(result?.wav) ??
    artifact(artifacts?.wav);
  const directMp3 =
    artifact(root.mp3) ??
    artifact(result?.mp3) ??
    artifact(artifacts?.mp3);
  const flatMp3 = artifact({
    sizeBytes:
      root.mp3SizeBytes ?? root.mp3_size_bytes ?? result?.mp3SizeBytes,
    sha256: root.mp3Sha256 ?? root.mp3_sha256 ?? result?.mp3Sha256,
    durationSec:
      root.mp3DurationSec ?? root.mp3_duration_sec ?? result?.mp3DurationSec,
  });
  const topLevel = artifact(root) ?? artifact(result);
  const wav = directWav ?? topLevel;
  const mp3 = directMp3 ?? flatMp3;
  return {
    ...(wav ? { wav } : {}),
    ...(mp3 ? { mp3 } : {}),
  };
}

export function parseExternalJobStatus(
  raw: unknown,
  expectedId?: string,
): ExternalJobStatus {
  const value = object(raw);
  if (!value) throw new ExternalEngineError("protocol_invalid");
  if (
    ![
      "queued",
      "running",
      "completed",
      "failed",
      "cancelled",
    ].includes(String(value.status))
  ) {
    throw new ExternalEngineError("protocol_invalid");
  }
  if (
    typeof value.progress !== "number" ||
    !Number.isFinite(value.progress) ||
    value.progress < 0 ||
    value.progress > 100
  ) {
    throw new ExternalEngineError("protocol_invalid");
  }
  const returnedId = safeIdentifier(value.id ?? value.jobId, 128);
  if (expectedId && returnedId && returnedId !== expectedId) {
    throw new ExternalEngineError("protocol_invalid");
  }
  const stage = safeIdentifier(value.stage, 64);
  const artifacts = findArtifacts(value);
  return {
    ...(expectedId ? { id: expectedId } : returnedId ? { id: returnedId } : {}),
    status: value.status as ExternalEngineJobStatus,
    progress: Math.round(value.progress),
    ...(stage ? { stage } : {}),
    ...(parseErrorCode(value) ? { errorCode: parseErrorCode(value) } : {}),
    ...artifacts,
  };
}

const TRAINING_STAGES: ReadonlySet<string> = new Set([
  "queued",
  "analyzing",
  "slicing",
  "preprocess",
  "extractF0",
  "extractHubert",
  "train",
  "buildIndex",
  "preview",
  "packaging",
  "completed",
]);

function trainingArtifact(
  value: unknown,
  options: { allowDuration: boolean },
): ExternalArtifactDescriptor {
  const entry = object(value);
  if (!entry) throw new ExternalEngineError("protocol_invalid");
  const rawSize = ownField(entry, "sizeBytes", "size_bytes");
  const sizeBytes = rawSize.present
    ? positiveInteger(rawSize.value)
    : undefined;
  const rawSha = ownField(entry, "sha256", "hash");
  const sha256 = rawSha.present ? normalizeSha(rawSha.value) : undefined;
  if (!sizeBytes || !sha256) throw new ExternalEngineError("protocol_invalid");
  if (!options.allowDuration) return { sizeBytes, sha256 };
  const rawDuration = ownField(
    entry,
    "durationSec",
    "duration_sec",
    "duration",
  );
  if (!rawDuration.present) return { sizeBytes, sha256 };
  const durationSec = positiveFinite(rawDuration.value);
  if (durationSec === undefined) throw new ExternalEngineError("protocol_invalid");
  return { sizeBytes, sha256, durationSec };
}

function trainingArtifactRoots(root: UnknownRecord): UnknownRecord[] {
  const result = object(root.result) ?? object(root.output);
  return [
    object(root.artifacts),
    object(root.files),
    object(result?.artifacts),
    object(result?.files),
    result,
    root,
  ].filter((entry): entry is UnknownRecord => entry !== undefined);
}

function findTrainingArtifactRaw(
  roots: readonly UnknownRecord[],
  name: "model" | "index" | "preview",
): { present: boolean; value: unknown } {
  for (const entry of roots) {
    if (Object.hasOwn(entry, name)) return { present: true, value: entry[name] };
  }
  return { present: false, value: undefined };
}

function parseTrainingMetrics(
  raw: unknown,
  required: boolean,
): Partial<ExternalTrainingMetrics> | undefined {
  if (raw === undefined && !required) return undefined;
  const entry = object(raw);
  if (!entry) throw new ExternalEngineError("protocol_invalid");
  const bounded = (
    names: string[],
    min: number,
    max?: number,
  ): number | undefined => {
    const field = ownField(entry, ...names);
    if (!field.present) return undefined;
    const parsed =
      min === 0
        ? nonNegativeInteger(field.value)
        : positiveInteger(field.value);
    if (
      parsed === undefined ||
      parsed < min ||
      (max !== undefined && parsed > max)
    ) {
      throw new ExternalEngineError("protocol_invalid");
    }
    return parsed;
  };
  const values: Partial<ExternalTrainingMetrics> = {};
  const requestedSteps = bounded(
    ["requestedSteps", "requested_steps"],
    1,
    10_000,
  );
  if (requestedSteps !== undefined) values.requestedSteps = requestedSteps;
  const totalEpochs = bounded(["totalEpochs", "total_epochs"], 1);
  if (totalEpochs !== undefined) values.totalEpochs = totalEpochs;
  const optimizerStepsEstimate = bounded(
    ["optimizerStepsEstimate", "optimizer_steps_estimate"],
    1,
  );
  if (optimizerStepsEstimate !== undefined) {
    values.optimizerStepsEstimate = optimizerStepsEstimate;
  }
  const rawDuration = ownField(
    entry,
    "sourceDurationSec",
    "source_duration_sec",
  );
  if (rawDuration.present) {
    const sourceDurationSec = positiveFinite(rawDuration.value);
    if (sourceDurationSec === undefined) {
      throw new ExternalEngineError("protocol_invalid");
    }
    values.sourceDurationSec = sourceDurationSec;
  }
  const clipCount = bounded(["clipCount", "clip_count"], 1);
  if (clipCount !== undefined) values.clipCount = clipCount;
  const rejectedClipCount = bounded(
    ["rejectedClipCount", "rejected_clip_count"],
    0,
  );
  if (rejectedClipCount !== undefined) {
    values.rejectedClipCount = rejectedClipCount;
  }
  const excludedSourceCount = bounded(
    ["excludedSourceCount", "excluded_source_count"],
    0,
  );
  if (excludedSourceCount !== undefined) {
    values.excludedSourceCount = excludedSourceCount;
  }
  const rawElapsed = ownField(entry, "elapsedMs", "elapsed_ms");
  if (rawElapsed.present) {
    const elapsedMs = nonNegativeInteger(rawElapsed.value);
    if (elapsedMs === undefined) throw new ExternalEngineError("protocol_invalid");
    values.elapsedMs = elapsedMs;
  }
  if (required) {
    for (const key of [
      "requestedSteps",
      "totalEpochs",
      "optimizerStepsEstimate",
      "sourceDurationSec",
      "clipCount",
      "rejectedClipCount",
      "excludedSourceCount",
      "elapsedMs",
    ] as const) {
      if (!Object.hasOwn(values, key)) {
        throw new ExternalEngineError("protocol_invalid");
      }
    }
    return values as ExternalTrainingMetrics;
  }
  return values;
}

export function parseExternalTrainingJobStatus(
  raw: unknown,
  expectedId?: string,
): ExternalTrainingJobStatus {
  const value = object(raw);
  if (!value) throw new ExternalEngineError("protocol_invalid");
  if (
    !["queued", "running", "completed", "failed", "cancelled"].includes(
      String(value.status),
    )
  ) {
    throw new ExternalEngineError("protocol_invalid");
  }
  if (
    typeof value.progress !== "number" ||
    !Number.isFinite(value.progress) ||
    value.progress < 0 ||
    value.progress > 100
  ) {
    throw new ExternalEngineError("protocol_invalid");
  }
  const nested = object(value.job);
  const rawId = ownField(value, "id", "jobId");
  const returnedRaw = rawId.present ? rawId.value : nested?.id;
  let returnedId: string | undefined;
  if (returnedRaw !== undefined) {
    returnedId = safeIdentifier(returnedRaw, 128);
    if (!returnedId || returnedId === "." || returnedId === "..") {
      throw new ExternalEngineError("protocol_invalid");
    }
    if (expectedId && returnedId !== expectedId) {
      throw new ExternalEngineError("protocol_invalid");
    }
  }
  let stage: ExternalTrainingStage | undefined;
  if (Object.hasOwn(value, "stage")) {
    if (
      typeof value.stage !== "string" ||
      !TRAINING_STAGES.has(value.stage)
    ) {
      throw new ExternalEngineError("protocol_invalid");
    }
    stage = value.stage as ExternalTrainingStage;
  }
  const status = value.status as ExternalEngineJobStatus;
  const completed = status === "completed";
  const rawMetrics = value.metrics;
  const metrics = parseTrainingMetrics(rawMetrics, completed);
  const roots = trainingArtifactRoots(value);
  const rawModel = findTrainingArtifactRaw(roots, "model");
  const rawIndex = findTrainingArtifactRaw(roots, "index");
  const rawPreview = findTrainingArtifactRaw(roots, "preview");
  const artifacts: Partial<ExternalTrainingArtifacts> = {};
  if (rawModel.present) {
    artifacts.model = trainingArtifact(rawModel.value, {
      allowDuration: false,
    });
  }
  if (rawIndex.present) {
    artifacts.index = trainingArtifact(rawIndex.value, {
      allowDuration: false,
    });
  }
  if (rawPreview.present) {
    artifacts.preview = trainingArtifact(rawPreview.value, {
      allowDuration: true,
    });
  }
  if (
    completed &&
    (!artifacts.model || !artifacts.index || !artifacts.preview)
  ) {
    throw new ExternalEngineError("protocol_invalid");
  }
  const errorCode = parseErrorCode(value);
  return {
    ...(expectedId ? { id: expectedId } : returnedId ? { id: returnedId } : {}),
    status,
    progress: Math.round(value.progress),
    ...(stage ? { stage } : {}),
    ...(metrics ? { metrics } : {}),
    ...(Object.keys(artifacts).length > 0 ? { artifacts } : {}),
    ...(errorCode ? { errorCode } : {}),
  };
}

function headerText(
  headers: IncomingHttpHeaders,
  ...names: string[]
): string | undefined {
  for (const name of names) {
    const value = headers[name];
    if (Array.isArray(value)) return value[0];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function digestSha(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const direct = normalizeSha(value);
  if (direct) return direct;
  const match = /sha-256\s*=\s*(?::([^:]+):|([A-Za-z0-9+/=_-]+))/i.exec(value);
  if (!match) return undefined;
  try {
    const bytes = Buffer.from(match[1] ?? match[2] ?? "", match[1] ? "base64" : "base64url");
    if (bytes.length !== 32) return undefined;
    return bytes.toString("hex");
  } catch {
    return undefined;
  }
}

export function artifactFromResponseHeaders(
  headers: IncomingHttpHeaders,
  options: { includeDuration: boolean },
): ExternalArtifactDescriptor | undefined {
  const rawSize = headerText(
    headers,
    "x-whale-size-bytes",
    "x-whale-size",
  );
  const sizeBytes =
    positiveInteger(rawSize === undefined ? undefined : Number(rawSize)) ??
    positiveInteger(Number(headerText(headers, "content-length")));
  const sha256 =
    normalizeSha(headerText(headers, "x-whale-sha256", "x-whale-song-sha256", "x-checksum-sha256")) ??
    digestSha(
      headerText(
        headers,
        "digest",
        "content-digest",
        "repr-digest",
      ),
    );
  const durationSec = options.includeDuration
    ? positiveFinite(
        Number(
          headerText(
            headers,
            "x-whale-duration-sec",
            "x-whale-song-duration",
            "x-whale-duration",
          ),
        ),
      )
    : undefined;
  if (!sizeBytes || !sha256) return undefined;
  return {
    sizeBytes,
    sha256,
    ...(durationSec !== undefined ? { durationSec } : {}),
  };
}

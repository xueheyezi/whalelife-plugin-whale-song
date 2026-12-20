/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rm,
} from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseWavHeader, type WavInfo } from "../audio/wav.ts";
import { ExternalEngineError } from "./errors.ts";
import type { ExternalArtifactDescriptor } from "./types.ts";

export interface VerifiedExternalArtifact {
  sizeBytes: number;
  sha256: string;
  durationSec?: number;
}

export interface PublishedExternalAudio {
  wavPath: string;
  mp3Path?: string;
  wavBytes: number;
  wavSha256: string;
  mp3Bytes?: number;
  mp3Sha256?: string;
  durationSec: number;
  wavInfo: WavInfo;
}

function throwIfCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw new ExternalEngineError("request_cancelled");
}

async function sha256File(path: string, signal: AbortSignal): Promise<string> {
  throwIfCancelled(signal);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    throwIfCancelled(signal);
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

function durationMatches(actual: number, declared: number): boolean {
  if (!Number.isFinite(actual) || !Number.isFinite(declared)) return false;
  const tolerance = Math.max(
    0.1,
    Math.min(0.5, Math.max(actual, declared) * 0.005),
  );
  return Math.abs(actual - declared) <= tolerance;
}

export async function verifyWavArtifact(
  path: string,
  declared: ExternalArtifactDescriptor,
  options: {
    signal: AbortSignal;
    maxBytes: number;
    expectedDurationSec?: number;
  },
): Promise<VerifiedExternalArtifact & { wavInfo: WavInfo }> {
  throwIfCancelled(options.signal);
  if (
    !Number.isSafeInteger(declared.sizeBytes) ||
    declared.sizeBytes <= 0 ||
    declared.sizeBytes > options.maxBytes
  ) {
    throw new ExternalEngineError(
      declared.sizeBytes > options.maxBytes
        ? "artifact_too_large"
        : "artifact_size_mismatch",
    );
  }
  if (!/^[a-f0-9]{64}$/.test(declared.sha256)) {
    throw new ExternalEngineError("protocol_invalid");
  }
  if (
    !Number.isFinite(declared.durationSec) ||
    (declared.durationSec ?? 0) <= 0
  ) {
    throw new ExternalEngineError("artifact_duration_mismatch");
  }
  let info;
  try {
    info = await lstat(path);
  } catch {
    throw new ExternalEngineError("artifact_missing");
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size <= 0) {
    throw new ExternalEngineError("artifact_missing");
  }
  if (info.size !== declared.sizeBytes) {
    throw new ExternalEngineError("artifact_size_mismatch");
  }
  const actualSha = await sha256File(path, options.signal);
  if (actualSha !== declared.sha256) {
    throw new ExternalEngineError("artifact_hash_mismatch");
  }

  const headerBytes = Math.min(info.size, 2 * 1024 * 1024);
  const handle = await open(path, "r");
  let header: Buffer;
  try {
    header = Buffer.allocUnsafe(headerBytes);
    const read = await handle.read(header, 0, headerBytes, 0);
    header = header.subarray(0, read.bytesRead);
  } finally {
    await handle.close();
  }
  let wavInfo: WavInfo;
  try {
    wavInfo = parseWavHeader(header, info.size);
  } catch {
    throw new ExternalEngineError("artifact_wav_invalid");
  }
  if (!durationMatches(wavInfo.durationSec, declared.durationSec!)) {
    throw new ExternalEngineError("artifact_duration_mismatch");
  }
  if (
    options.expectedDurationSec !== undefined &&
    (!Number.isFinite(options.expectedDurationSec) ||
      options.expectedDurationSec <= 0 ||
      !durationMatches(wavInfo.durationSec, options.expectedDurationSec))
  ) {
    throw new ExternalEngineError("artifact_duration_mismatch");
  }
  return {
    sizeBytes: info.size,
    sha256: actualSha,
    durationSec: wavInfo.durationSec,
    wavInfo,
  };
}

export async function verifyMp3Artifact(
  path: string,
  declared: ExternalArtifactDescriptor,
  options: {
    signal: AbortSignal;
    maxBytes: number;
    responseSizeBytes: number;
  },
): Promise<VerifiedExternalArtifact> {
  return verifyBinaryArtifact(path, declared, {
    signal: options.signal,
    maxBytes: options.maxBytes,
    responseSizeBytes: options.responseSizeBytes,
  });
}

export async function verifyBinaryArtifact(
  path: string,
  declared: ExternalArtifactDescriptor,
  options: {
    signal: AbortSignal;
    maxBytes: number;
    responseSizeBytes?: number;
  },
): Promise<VerifiedExternalArtifact> {
  throwIfCancelled(options.signal);
  let info;
  try {
    info = await lstat(path);
  } catch {
    throw new ExternalEngineError("artifact_missing");
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size <= 0) {
    throw new ExternalEngineError("artifact_missing");
  }
  if (info.size > options.maxBytes) {
    throw new ExternalEngineError("artifact_too_large");
  }
  if (
    options.responseSizeBytes !== undefined &&
    info.size !== options.responseSizeBytes
  ) {
    throw new ExternalEngineError("artifact_size_mismatch");
  }
  if (info.size !== declared.sizeBytes) {
    throw new ExternalEngineError("artifact_size_mismatch");
  }
  if (!/^[a-f0-9]{64}$/.test(declared.sha256)) {
    throw new ExternalEngineError("protocol_invalid");
  }
  const actualSha = await sha256File(path, options.signal);
  if (actualSha !== declared.sha256) {
    throw new ExternalEngineError("artifact_hash_mismatch");
  }
  return {
    sizeBytes: info.size,
    sha256: actualSha,
    ...(declared?.durationSec !== undefined
      ? { durationSec: declared.durationSec }
      : {}),
  };
}

function assertChild(root: string, target: string): void {
  const base = resolve(root);
  const absolute = resolve(target);
  const rel = relative(
    process.platform === "win32" ? base.toLowerCase() : base,
    process.platform === "win32" ? absolute.toLowerCase() : absolute,
  );
  if (
    !rel ||
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel)
  ) {
    throw new ExternalEngineError("export_failed");
  }
}

async function verifiedPublishedTarget(options: {
  targetDir: string;
  wav: VerifiedExternalArtifact & { wavInfo: WavInfo };
  mp3?: VerifiedExternalArtifact;
  signal: AbortSignal;
}): Promise<PublishedExternalAudio | undefined> {
  let target;
  try {
    target = await lstat(options.targetDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new ExternalEngineError("export_failed");
  }
  if (!target.isDirectory()) throw new ExternalEngineError("export_failed");
  const expectedNames = [
    "final.wav",
    ...(options.mp3 ? ["final.mp3"] : []),
  ].sort();
  let names: string[];
  try {
    names = (await readdir(options.targetDir)).sort();
  } catch {
    throw new ExternalEngineError("export_failed");
  }
  if (
    names.length !== expectedNames.length ||
    names.some((name, index) => name !== expectedNames[index])
  ) {
    throw new ExternalEngineError("export_failed");
  }
  const wavPath = join(options.targetDir, "final.wav");
  const mp3Path = options.mp3 ? join(options.targetDir, "final.mp3") : undefined;
  const wavInfo = await lstat(wavPath).catch(() => undefined);
  if (!wavInfo?.isFile()) throw new ExternalEngineError("export_failed");
  const verifiedWav = await verifyWavArtifact(
    wavPath,
    {
      sizeBytes: options.wav.sizeBytes,
      sha256: options.wav.sha256,
      durationSec: options.wav.wavInfo.durationSec,
    },
    {
      signal: options.signal,
      maxBytes: options.wav.sizeBytes,
    },
  );
  if (options.mp3 && mp3Path) {
    const mp3Info = await lstat(mp3Path).catch(() => undefined);
    if (!mp3Info?.isFile()) throw new ExternalEngineError("export_failed");
    await verifyMp3Artifact(mp3Path, options.mp3, {
      signal: options.signal,
      maxBytes: options.mp3.sizeBytes,
      responseSizeBytes: mp3Info.size,
    });
  }
  return {
    wavPath,
    ...(mp3Path ? { mp3Path } : {}),
    wavBytes: verifiedWav.sizeBytes,
    wavSha256: verifiedWav.sha256,
    ...(options.mp3
      ? { mp3Bytes: options.mp3.sizeBytes, mp3Sha256: options.mp3.sha256 }
      : {}),
    durationSec: verifiedWav.wavInfo.durationSec,
    wavInfo: verifiedWav.wavInfo,
  };
}

export async function publishExternalAudioAtomically(options: {
  jobId: string;
  exportsDir: string;
  workDir: string;
  wavPath: string;
  mp3Path?: string;
  wav: VerifiedExternalArtifact & { wavInfo: WavInfo };
  mp3?: VerifiedExternalArtifact;
  signal: AbortSignal;
}): Promise<PublishedExternalAudio> {
  throwIfCancelled(options.signal);
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/.test(options.jobId)) {
    throw new ExternalEngineError("export_failed");
  }
  const workRoot = resolve(options.workDir);
  const wavSource = resolve(options.wavPath);
  const mp3Source = options.mp3Path ? resolve(options.mp3Path) : undefined;
  assertChild(workRoot, wavSource);
  if (mp3Source) assertChild(workRoot, mp3Source);

  const exportsRoot = resolve(options.exportsDir);
  const targetDir = resolve(exportsRoot, options.jobId);
  assertChild(exportsRoot, targetDir);
  const staging = join(
    exportsRoot,
    `.publish-external-${options.jobId}-${randomUUID()}`,
  );
  assertChild(exportsRoot, staging);

  try {
    await mkdir(exportsRoot, { recursive: true });
    const existing = await verifiedPublishedTarget({
      targetDir,
      wav: options.wav,
      ...(options.mp3 ? { mp3: options.mp3 } : {}),
      signal: options.signal,
    });
    if (existing) return existing;
    await mkdir(staging, { recursive: true });
    const stagedWav = join(staging, "final.wav");
    const stagedMp3 = mp3Source ? join(staging, "final.mp3") : undefined;
    await copyFile(wavSource, stagedWav);
    const copiedWavHash = await sha256File(stagedWav, options.signal);
    if (copiedWavHash !== options.wav.sha256) {
      throw new ExternalEngineError("artifact_hash_mismatch");
    }
    if (mp3Source && stagedMp3 && options.mp3) {
      await copyFile(mp3Source, stagedMp3);
      const copiedMp3Hash = await sha256File(stagedMp3, options.signal);
      if (copiedMp3Hash !== options.mp3.sha256) {
        throw new ExternalEngineError("artifact_hash_mismatch");
      }
    }
    throwIfCancelled(options.signal);
    await rename(staging, targetDir);
    return {
      wavPath: join(targetDir, "final.wav"),
      ...(stagedMp3 ? { mp3Path: join(targetDir, "final.mp3") } : {}),
      wavBytes: options.wav.sizeBytes,
      wavSha256: options.wav.sha256,
      ...(options.mp3
        ? { mp3Bytes: options.mp3.sizeBytes, mp3Sha256: options.mp3.sha256 }
        : {}),
      durationSec: options.wav.wavInfo.durationSec,
      wavInfo: options.wav.wavInfo,
    };
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    if (error instanceof ExternalEngineError) throw error;
    throw new ExternalEngineError("export_failed");
  }
}

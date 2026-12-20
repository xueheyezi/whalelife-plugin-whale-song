/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

export interface WavInfo {
  formatTag: number;
  encoding: "pcm";
  channels: number;
  sampleRate: number;
  byteRate: number;
  blockAlign: number;
  bitsPerSample: number;
  dataBytes: number;
  durationSec: number;
}

export interface VoiceEncoding {
  sampleRate: number;
  channels: 1;
  bitsPerSample: 16;
}

export interface VoiceDeliveryPlan {
  deliverable: boolean;
  encoding: VoiceEncoding | null;
  estimatedBytes: number | null;
  durationSec: number;
  downgraded: boolean;
  reason: string | null;
}

export const QQ_VOICE_MAX_BYTES = 25 * 1024 * 1024;
export const VOICE_ENCODING_PROFILES: readonly VoiceEncoding[] = [
  { sampleRate: 44100, channels: 1, bitsPerSample: 16 },
  { sampleRate: 24000, channels: 1, bitsPerSample: 16 },
  { sampleRate: 16000, channels: 1, bitsPerSample: 16 },
];

/**
 * Parses a PCM RIFF/WAVE header without loading or decoding the audio payload.
 * Callers validating a file may pass its stat size as `totalBytes`; otherwise
 * the provided bytes are treated as the complete file.
 */
export function parseWavHeader(bytes: Uint8Array, totalBytes = bytes.byteLength): WavInfo {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buffer.length < 12 || buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("not a RIFF/WAVE file");
  }
  if (!Number.isSafeInteger(totalBytes) || totalBytes < buffer.length) {
    throw new Error("invalid total WAVE size");
  }
  let offset = 12;
  let format:
    | {
        formatTag: number;
        channels: number;
        sampleRate: number;
        byteRate: number;
        blockAlign: number;
        bitsPerSample: number;
      }
    | undefined;
  let dataBytes: number | undefined;

  while (offset + 8 <= buffer.length) {
    const id = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const payload = offset + 8;
    if (payload + size > buffer.length && id !== "data") {
      throw new Error(`truncated WAVE chunk: ${id}`);
    }
    if (id === "fmt ") {
      if (size < 16 || payload + 16 > buffer.length) throw new Error("truncated WAVE fmt chunk");
      format = {
        formatTag: buffer.readUInt16LE(payload),
        channels: buffer.readUInt16LE(payload + 2),
        sampleRate: buffer.readUInt32LE(payload + 4),
        byteRate: buffer.readUInt32LE(payload + 8),
        blockAlign: buffer.readUInt16LE(payload + 12),
        bitsPerSample: buffer.readUInt16LE(payload + 14),
      };
    } else if (id === "data") {
      if (size === 0xffffffff) {
        // A streamed header can have size 0xffffffff. The duration is still knowable only
        // for the bytes actually supplied, so keep that conservative value.
        dataBytes = Math.max(0, totalBytes - payload);
      } else {
        if (payload + size > totalBytes) throw new Error("truncated WAVE data chunk");
        dataBytes = size;
      }
      if (format) break;
    }
    const alignedSize = size > buffer.length ? buffer.length : size + (size % 2);
    if (payload + alignedSize < payload) throw new Error("WAVE chunk overflow");
    offset = payload + alignedSize;
  }

  if (!format || dataBytes === undefined) throw new Error("WAVE file is missing fmt or data chunk");
  if (format.formatTag !== 1) throw new Error("only integer PCM WAVE is supported");
  if (format.channels < 1 || format.channels > 8) throw new Error("unsupported WAVE channel count");
  if (format.sampleRate < 8000 || format.sampleRate > 192000) throw new Error("unsupported WAVE sample rate");
  if (![8, 16, 24, 32].includes(format.bitsPerSample)) throw new Error("unsupported WAVE bit depth");
  const blockAlign = format.channels * (format.bitsPerSample / 8);
  if (format.blockAlign !== blockAlign) throw new Error("invalid WAVE block alignment");
  const expectedByteRate = format.sampleRate * format.blockAlign;
  if (format.byteRate !== expectedByteRate) throw new Error("invalid WAVE byte rate");
  if (dataBytes % format.blockAlign !== 0) throw new Error("WAVE payload is not aligned to whole frames");

  return {
    ...format,
    encoding: "pcm",
    dataBytes,
    durationSec: dataBytes / format.byteRate,
  };
}

export function estimatePcmWavBytes(
  durationSec: number,
  encoding: VoiceEncoding = VOICE_ENCODING_PROFILES[0]!,
): number {
  if (!Number.isFinite(durationSec) || durationSec < 0) throw new Error("durationSec must be a non-negative finite number");
  const frames = Math.ceil(durationSec * encoding.sampleRate);
  const dataBytes = frames * encoding.channels * (encoding.bitsPerSample / 8);
  return 44 + dataBytes;
}

/**
 * Picks the highest-quality mono PCM WAV that fits the official QQ plugin limit.
 * Returning `deliverable: false` is deliberate when even 16 kHz/16-bit exceeds it.
 */
export function planVoiceDelivery(
  durationSec: number,
  options: { maxBytes?: number; profiles?: readonly VoiceEncoding[] } = {},
): VoiceDeliveryPlan {
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    return {
      deliverable: false,
      encoding: null,
      estimatedBytes: null,
      durationSec: Number.isFinite(durationSec) ? Math.max(0, durationSec) : 0,
      downgraded: false,
      reason: "无法读取有效的音频时长。",
    };
  }
  const maxBytes = options.maxBytes ?? QQ_VOICE_MAX_BYTES;
  const profiles = options.profiles ?? VOICE_ENCODING_PROFILES;
  if (!Number.isFinite(maxBytes) || maxBytes <= 44) throw new Error("maxBytes is too small");
  for (const encoding of profiles) {
    const estimatedBytes = estimatePcmWavBytes(durationSec, encoding);
    if (estimatedBytes <= maxBytes) {
      return {
        deliverable: true,
        encoding,
        estimatedBytes,
        durationSec,
        downgraded: encoding.sampleRate !== profiles[0]?.sampleRate || encoding.channels !== profiles[0]?.channels,
        reason: null,
      };
    }
  }
  const lowest = profiles.at(-1) ?? VOICE_ENCODING_PROFILES.at(-1)!;
  return {
    deliverable: false,
    encoding: null,
    estimatedBytes: estimatePcmWavBytes(durationSec, lowest),
    durationSec,
    downgraded: false,
    reason: `成品按最低可支持的 ${lowest.sampleRate} Hz / ${lowest.bitsPerSample}-bit 单声道 WAV 估算约 ${formatMiB(estimatePcmWavBytes(durationSec, lowest))}，超过 25 MiB 语音条限制。`,
  };
}

function formatMiB(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

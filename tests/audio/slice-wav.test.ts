/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluateSampleHealth,
  parseSilenceDetect,
  planTrainingSlices,
} from "../../src/audio/slice.ts";
import {
  parseWavHeader,
  planVoiceDelivery,
  QQ_VOICE_MAX_BYTES,
} from "../../src/audio/wav.ts";

test("parseSilenceDetect ignores unpaired markers and merges overlapping silence", () => {
  const parsed = parseSilenceDetect([
    "[silencedetect] silence_start: 1",
    "[silencedetect] silence_end: 3 | silence_duration: 2",
    "[silencedetect] silence_start: 2.5",
    "[silencedetect] silence_end: 5 | silence_duration: 2.5",
    "[silencedetect] silence_start: 9",
    "[silencedetect] silence_end: 7",
  ].join("\n"));
  assert.deepEqual(parsed, [{ startSec: 1, endSec: 5, durationSec: 4 }]);
});

test("planTrainingSlices uses natural pauses and keeps every retained clip in range", () => {
  const plan = planTrainingSlices({
    durationSec: 60,
    silences: [
      { startSec: 14, endSec: 16, durationSec: 2 },
      { startSec: 29, endSec: 31, durationSec: 2 },
      { startSec: 44, endSec: 46, durationSec: 2 },
    ],
  });
  assert.equal(plan.slices.length, 4);
  assert.equal(plan.excluded.length, 0);
  for (const [index, slice] of plan.slices.entries()) {
    assert.ok(slice.durationSec >= 10 && slice.durationSec <= 20, `clip ${index + 1}: ${slice.durationSec}`);
    assert.ok(slice.startSec >= 0 && slice.endSec <= 60);
    if (index) assert.ok(slice.startSec >= plan.slices[index - 1]!.endSec, "clips overlap");
  }
});

test("planTrainingSlices splits long speech evenly and reports unusable ranges", () => {
  const continuous = planTrainingSlices({ durationSec: 47, silences: [] });
  assert.equal(continuous.slices.length, 3);
  for (const slice of continuous.slices) {
    assert.ok(slice.durationSec >= 10 && slice.durationSec <= 20);
  }
  assert.equal(continuous.slices.reduce((sum, item) => sum + item.durationSec, 0), 47);
  assert.equal(continuous.excluded.length, 0);

  const custom = planTrainingSlices({
    durationSec: 22,
    silences: [],
    minSec: 12,
    maxSec: 15,
    preferredSec: 13,
  });
  assert.equal(custom.slices.length, 0);
  assert.equal(custom.excluded[0]?.reason, "unsplittable");
});

test("sample health blocks empty or badly damaged data and warns on marginal input", () => {
  const empty = planTrainingSlices({ durationSec: 2, silences: [] });
  assert.equal(evaluateSampleHealth(empty).ready, false);
  assert.ok(evaluateSampleHealth(empty).issues.some((issue) => issue.code === "TOO_FEW_CLIPS"));

  const plan = planTrainingSlices({ durationSec: 180, silences: [] });
  const report = evaluateSampleHealth(plan, {
    activeSpeechRatio: 0.8,
    clippingRatio: 0.02,
    noiseFloorDbfs: -31,
    musicLeakRatio: 0.2,
    multiSpeakerRisk: "medium",
  });
  assert.equal(report.ready, true);
  assert.deepEqual(
    report.issues.map((issue) => issue.code),
    ["CLIPPING", "NOISY", "MUSIC_RESIDUE", "MULTI_SPEAKER"],
  );
});

function pcmWavHeader(dataBytes: number, sampleRate = 44100, channels = 1): Buffer {
  const blockAlign = channels * 2;
  const bytes = Buffer.alloc(44 + dataBytes);
  bytes.write("RIFF", 0, "ascii");
  bytes.writeUInt32LE(36 + dataBytes, 4);
  bytes.write("WAVE", 8, "ascii");
  bytes.write("fmt ", 12, "ascii");
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(channels, 22);
  bytes.writeUInt32LE(sampleRate, 24);
  bytes.writeUInt32LE(sampleRate * blockAlign, 28);
  bytes.writeUInt16LE(blockAlign, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36, "ascii");
  bytes.writeUInt32LE(dataBytes, 40);
  return bytes;
}

test("parseWavHeader reads PCM metadata and rejects malformed headers", () => {
  const header = pcmWavHeader(88200);
  const parsed = parseWavHeader(header);
  assert.equal(parsed.sampleRate, 44100);
  assert.equal(parsed.channels, 1);
  assert.equal(parsed.durationSec, 1);
  assert.equal(parsed.dataBytes, 88200);
  assert.throws(() => parseWavHeader(Buffer.from("not a wav")), /RIFF/);
  assert.equal(parseWavHeader(header.subarray(0, 44), header.length).durationSec, 1);
  const truncated = header.subarray(0, 44);
  assert.throws(() => parseWavHeader(truncated, header.length - 1), /truncated WAVE/);
});

test("QQ voice planning downgrades only when needed and refuses impossible sizes", () => {
  const highQuality = planVoiceDelivery(240);
  assert.equal(highQuality.deliverable, true);
  assert.equal(highQuality.encoding?.sampleRate, 44100);
  assert.equal(highQuality.downgraded, false);

  // 298 seconds of 44.1 kHz mono PCM crosses 25 MiB, so 24 kHz is selected.
  const downgraded = planVoiceDelivery(298);
  assert.equal(downgraded.deliverable, true);
  assert.equal(downgraded.encoding?.sampleRate, 24000);
  assert.equal(downgraded.downgraded, true);
  assert.ok((downgraded.estimatedBytes ?? 0) <= QQ_VOICE_MAX_BYTES);

  const tooLong = planVoiceDelivery(1200);
  assert.equal(tooLong.deliverable, false);
  assert.equal(tooLong.encoding, null);
  assert.match(tooLong.reason ?? "", /25 MiB/);
});

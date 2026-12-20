/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

export interface SilenceInterval {
  startSec: number;
  endSec: number;
  durationSec: number;
}

export interface SliceRange {
  id: string;
  startSec: number;
  endSec: number;
  durationSec: number;
}

export type ExcludedRangeReason = "too-short" | "silent" | "unsplittable";

export interface ExcludedRange extends SliceRange {
  reason: ExcludedRangeReason;
}

export interface TrainingSlicePlan {
  sourceDurationSec: number;
  speechDurationSec: number;
  silenceDurationSec: number;
  slices: SliceRange[];
  excluded: ExcludedRange[];
  rejectedClipCount: number;
}

export interface SampleAudioMetrics {
  /** Fraction of the source that contains speech, from 0 to 1. */
  activeSpeechRatio?: number;
  clippingRatio?: number;
  noiseFloorDbfs?: number;
  musicLeakRatio?: number;
  multiSpeakerRisk?: "low" | "medium" | "high";
}

export interface SampleHealthIssue {
  code:
    | "TOO_FEW_CLIPS"
    | "LOW_SPEECH_RATIO"
    | "CLIPPING"
    | "NOISY"
    | "MUSIC_RESIDUE"
    | "MULTI_SPEAKER";
  severity: "warning" | "blocking";
  message: string;
}

export interface SampleHealthReport {
  ready: boolean;
  issues: SampleHealthIssue[];
}

/**
 * Parses the lines emitted by `ffmpeg -af silencedetect=... -f null -`.
 * Malformed and unpaired markers are ignored instead of producing invented silence.
 */
export function parseSilenceDetect(stderr: string): SilenceInterval[] {
  const intervals: SilenceInterval[] = [];
  let open: number | null = null;
  for (const line of stderr.split(/\r?\n/)) {
    const start = /silence_start:\s*(-?\d+(?:\.\d+)?)/.exec(line);
    if (start) {
      const value = Number(start[1]);
      open = Number.isFinite(value) && value >= 0 ? value : null;
      continue;
    }
    const end = /silence_end:\s*(-?\d+(?:\.\d+)?)/.exec(line);
    if (!end || open === null) continue;
    const endSec = Number(end[1]);
    if (Number.isFinite(endSec) && endSec > open) {
      intervals.push({ startSec: open, endSec, durationSec: endSec - open });
    }
    open = null;
  }
  return normalizeSilences(intervals, Infinity);
}

/**
 * Builds 10–20 second training clips at natural pauses where possible.
 * Short pauses stay inside a clip; long speech runs without pauses are split evenly
 * with every retained clip kept between `minSec` and `maxSec`.
 */
export function planTrainingSlices(options: {
  durationSec: number;
  silences: readonly SilenceInterval[];
  minSec?: number;
  maxSec?: number;
  preferredSec?: number;
  minSilenceSec?: number;
  contextSec?: number;
}): TrainingSlicePlan {
  const durationSec = finiteNonNegative(options.durationSec, "durationSec");
  const minSec = finitePositive(options.minSec ?? 10, "minSec");
  const maxSec = finitePositive(options.maxSec ?? 20, "maxSec");
  const preferredSec = finitePositive(options.preferredSec ?? 15, "preferredSec");
  const minSilenceSec = finiteNonNegative(options.minSilenceSec ?? 0.35, "minSilenceSec");
  const contextSec = finiteNonNegative(options.contextSec ?? 0.12, "contextSec");
  if (minSec > maxSec) throw new Error("minSec must not exceed maxSec");
  if (preferredSec < minSec || preferredSec > maxSec) throw new Error("preferredSec must be within minSec and maxSec");
  if (durationSec <= 0) {
    return {
      sourceDurationSec: 0,
      speechDurationSec: 0,
      silenceDurationSec: 0,
      slices: [],
      excluded: [],
      rejectedClipCount: 0,
    };
  }

  const silences = normalizeSilences(options.silences, durationSec);
  const silenceDurationSec = silences.reduce((sum, item) => sum + item.durationSec, 0);
  const baseClusters = speechClusters(durationSec, silences, minSilenceSec);
  const candidates: Array<Omit<SliceRange, "id">> = [];
  const excluded: Array<Omit<ExcludedRange, "id">> = [];

  for (const cluster of baseClusters) {
    const clusterDuration = cluster.endSec - cluster.startSec;
    if (clusterDuration < minSec) {
      excluded.push({
        startSec: cluster.startSec,
        endSec: cluster.endSec,
        durationSec: clusterDuration,
        reason: clusterDuration <= 0.001 ? "silent" : "too-short",
      });
      continue;
    }
    if (clusterDuration > maxSec && clusterDuration < minSec * 2) {
      excluded.push({
        startSec: cluster.startSec,
        endSec: cluster.endSec,
        durationSec: clusterDuration,
        reason: "unsplittable",
      });
      continue;
    }
    if (clusterDuration <= maxSec) {
      candidates.push({ ...cluster, durationSec: clusterDuration });
      continue;
    }

    const pauses = silences.filter(
      (silence) =>
        silence.durationSec >= minSilenceSec &&
        silence.startSec > cluster.startSec &&
        silence.endSec < cluster.endSec,
    );
    let cursor = cluster.startSec;

    while (cluster.endSec - cursor > maxSec) {
      const remaining = cluster.endSec - cursor;
      // A two-clip tail is split near its midpoint so neither side becomes too short.
      const idealSpan =
        remaining <= maxSec * 2
          ? Math.max(minSec, Math.min(maxSec, remaining / 2))
          : Math.max(minSec, Math.min(maxSec, preferredSec));
      const low = cursor + minSec;
      const high = Math.min(cluster.endSec - minSec, cursor + maxSec);
      const target = cursor + idealSpan;
      const closeEnough = pauses
        .map((silence) => silence.startSec + silence.durationSec / 2)
        .filter((cut) => cut >= low && cut <= high)
        .sort((a, b) => Math.abs(a - target) - Math.abs(b - target) || a - b)[0];
      const cut = closeEnough ?? target;
      candidates.push({
        startSec: cursor,
        endSec: cut,
        durationSec: cut - cursor,
      });
      cursor = cut;
    }
    const tail = cluster.endSec - cursor;
    if (tail >= minSec) {
      candidates.push({ startSec: cursor, endSec: cluster.endSec, durationSec: tail });
    } else if (candidates.length && candidates.at(-1)!.endSec === cursor) {
      const previous = candidates.at(-1)!;
      const combinedDuration = cluster.endSec - previous.startSec;
      candidates.pop();
      if (combinedDuration <= maxSec) {
        candidates.push({
          startSec: previous.startSec,
          endSec: cluster.endSec,
          durationSec: combinedDuration,
        });
      } else {
        const midpoint = previous.startSec + combinedDuration / 2;
        if (midpoint - previous.startSec >= minSec && cluster.endSec - midpoint >= minSec) {
          candidates.push(
            { startSec: previous.startSec, endSec: midpoint, durationSec: midpoint - previous.startSec },
            { startSec: midpoint, endSec: cluster.endSec, durationSec: cluster.endSec - midpoint },
          );
        } else {
          excluded.push({
            startSec: previous.startSec,
            endSec: cluster.endSec,
            durationSec: combinedDuration,
            reason: "unsplittable",
          });
        }
      }
    } else {
      excluded.push({
        startSec: cursor,
        endSec: cluster.endSec,
        durationSec: tail,
        reason: "too-short",
      });
    }
  }

  // Add a little context at free edges, but never create overlapping training clips.
  candidates.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
  let previousAdjustedEnd = 0;
  const adjusted = candidates.map((candidate, index) => {
    const grow =
      candidate.durationSec >= maxSec
        ? 0
        : Math.min(contextSec, (maxSec - candidate.durationSec) / 2);
    const floor = previousAdjustedEnd;
    const ceiling = candidates[index + 1]?.startSec ?? durationSec;
    const startSec = Math.max(floor, candidate.startSec - grow);
    const endSec = Math.min(ceiling, candidate.endSec + grow);
    previousAdjustedEnd = endSec;
    return { startSec, endSec, durationSec: endSec - startSec };
  });
  for (let index = 1; index < adjusted.length; index += 1) {
    const previous = adjusted[index - 1]!;
    const current = adjusted[index]!;
    if (current.startSec < previous.endSec) {
      const startSec = previous.endSec;
      adjusted[index] = {
        startSec,
        endSec: current.endSec,
        durationSec: Math.max(0, current.endSec - startSec),
      };
    }
  }
  adjusted.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);

  const slices = adjusted.map((range, index) => ({ id: `clip-${String(index + 1).padStart(3, "0")}`, ...range }));
  const excludedRows = excluded.map((range, index) => ({
    id: `excluded-${String(index + 1).padStart(3, "0")}`,
    ...range,
  }));
  return {
    sourceDurationSec: durationSec,
    speechDurationSec: Math.max(0, durationSec - silenceDurationSec),
    silenceDurationSec,
    slices,
    excluded: excludedRows,
    rejectedClipCount: excludedRows.length,
  };
}

export function evaluateSampleHealth(
  plan: TrainingSlicePlan,
  metrics: SampleAudioMetrics = {},
): SampleHealthReport {
  const issues: SampleHealthIssue[] = [];
  if (plan.slices.length < 8) {
    issues.push({
      code: "TOO_FEW_CLIPS",
      severity: plan.slices.length === 0 ? "blocking" : "warning",
      message: `只得到 ${plan.slices.length} 个可用片段；建议至少准备 8 个 10–20 秒片段。`,
    });
  }
  const speechRatio =
    metrics.activeSpeechRatio ??
    (plan.sourceDurationSec > 0 ? plan.speechDurationSec / plan.sourceDurationSec : 0);
  if (speechRatio < 0.35) {
    issues.push({
      code: "LOW_SPEECH_RATIO",
      severity: speechRatio < 0.15 ? "blocking" : "warning",
      message: `有效语音只占 ${(speechRatio * 100).toFixed(0)}%，请补充更干净的说话样本。`,
    });
  }
  if ((metrics.clippingRatio ?? 0) > 0.01) {
    issues.push({
      code: "CLIPPING",
      severity: (metrics.clippingRatio ?? 0) > 0.05 ? "blocking" : "warning",
      message: "样本存在削波，请降低录音音量后重新采集。",
    });
  }
  if ((metrics.noiseFloorDbfs ?? -90) > -38) {
    issues.push({
      code: "NOISY",
      severity: (metrics.noiseFloorDbfs ?? -90) > -28 ? "blocking" : "warning",
      message: "底噪偏高，建议使用安静环境或重新录音。",
    });
  }
  if ((metrics.musicLeakRatio ?? 0) > 0.15) {
    issues.push({
      code: "MUSIC_RESIDUE",
      severity: (metrics.musicLeakRatio ?? 0) > 0.35 ? "blocking" : "warning",
      message: "样本可能含有较多伴奏或音乐，优先使用干声录音。",
    });
  }
  if (metrics.multiSpeakerRisk === "high") {
    issues.push({
      code: "MULTI_SPEAKER",
      severity: "blocking",
      message: "疑似包含多人声音；请只保留目标说话人的样本。",
    });
  } else if (metrics.multiSpeakerRisk === "medium") {
    issues.push({
      code: "MULTI_SPEAKER",
      severity: "warning",
      message: "可能存在其他说话人，训练结果可能不稳定。",
    });
  }
  return { ready: !issues.some((issue) => issue.severity === "blocking"), issues };
}

function speechClusters(
  durationSec: number,
  silences: readonly SilenceInterval[],
  minSilenceSec: number,
): Array<{ startSec: number; endSec: number; durationSec: number }> {
  const speech: Array<{ startSec: number; endSec: number }> = [];
  let cursor = 0;
  for (const silence of silences) {
    if (silence.startSec > cursor) speech.push({ startSec: cursor, endSec: silence.startSec });
    cursor = Math.max(cursor, silence.endSec);
  }
  if (cursor < durationSec) speech.push({ startSec: cursor, endSec: durationSec });

  const merged: Array<{ startSec: number; endSec: number }> = [];
  for (const part of speech) {
    const previous = merged.at(-1);
    if (previous && part.startSec - previous.endSec < minSilenceSec) {
      previous.endSec = part.endSec;
    } else {
      merged.push({ ...part });
    }
  }
  return merged.map((part) => ({ ...part, durationSec: part.endSec - part.startSec }));
}

function normalizeSilences(
  intervals: readonly SilenceInterval[],
  durationSec: number,
): SilenceInterval[] {
  const valid = intervals
    .filter(
      (item) =>
        Number.isFinite(item.startSec) &&
        Number.isFinite(item.endSec) &&
        item.startSec >= 0 &&
        item.endSec > item.startSec,
    )
    .map((item) => ({
      startSec: item.startSec,
      endSec: Math.min(item.endSec, durationSec),
    }))
    .filter((item) => item.endSec > item.startSec)
    .sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);

  const merged: Array<{ startSec: number; endSec: number }> = [];
  for (const item of valid) {
    const previous = merged.at(-1);
    if (previous && item.startSec <= previous.endSec) {
      previous.endSec = Math.max(previous.endSec, item.endSec);
    } else {
      merged.push({ ...item });
    }
  }
  return merged.map((item) => ({ ...item, durationSec: item.endSec - item.startSec }));
}

function finitePositive(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive finite number`);
  return value;
}

function finiteNonNegative(value: number, name: string): number {
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a non-negative finite number`);
  return value;
}

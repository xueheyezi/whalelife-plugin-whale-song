/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

// Linear gains, millisecond times and dB values match the approved listening mix.
export const NATURAL_EFFECTS = {
  leadGain: 1,
  soloGain: 1,
  harmonyGain: 1,
  instrumentalGain: 1,
  indexRate: 0,
  rmsMixRate: 0.75,
  protect: 0.33,
  f0Method: "rmvpe" as "rmvpe" | "pm",
  stereo: true,
  smartHarmony: true,
  softenDb: 2.5,
  highPassHz: 65,
  lowPassHz: 16000,
  presenceDb: -0.8,
  gateThreshold: 0.009,
  deEssDb: 3.2,
  roomDb: -32,
  limiterLimit: 0.95,
};
export type SingingEffects = typeof NATURAL_EFFECTS;
const bounds: Record<Exclude<keyof SingingEffects, "stereo" | "smartHarmony" | "f0Method">, [number, number]> = {
  softenDb: [0, 6],
  leadGain: [0, 2], soloGain: [0, 2], harmonyGain: [0, 2], instrumentalGain: [0, 2],
  indexRate: [0, 1], rmsMixRate: [0, 1], protect: [0, 0.5],
  highPassHz: [40, 180], lowPassHz: [8000, 19000], presenceDb: [-6, 3],
  gateThreshold: [0, 0.04], deEssDb: [0, 8], roomDb: [-60, -16], limiterLimit: [0.7, 0.99],
};

export function singingEffects(raw: unknown, base = NATURAL_EFFECTS): SingingEffects {
  const effects = { ...base };
  if (raw === undefined) return effects;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("演唱效果格式无效。");
  for (const [key, value] of Object.entries(raw)) {
    if ((key === "stereo" || key === "smartHarmony") && typeof value === "boolean") effects[key] = value;
    else if (key === "f0Method" && (value === "pm" || value === "rmvpe")) effects.f0Method = value;
    else if (Object.hasOwn(bounds, key) && typeof value === "number" && Number.isFinite(value)) {
      const name = key as keyof typeof bounds;
      const [min, max] = bounds[name];
      if (value < min || value > max) throw new Error("演唱效果参数超出范围。");
      effects[name] = value;
    } else throw new Error("包含未知或无效的演唱效果参数。");
  }
  return effects;
}

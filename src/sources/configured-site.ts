/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { randomUUID } from "node:crypto";
import type { MusicSiteSettings } from "../core/model.ts";
import { resolveOpenSubsonicUrl } from "./opensubsonic.ts";

export function explicitMusicSite(
  url: unknown, confirmed: unknown, qqFallback: unknown, studioLyricsConsent: unknown = false,
): MusicSiteSettings {
  if (confirmed !== true || typeof url !== "string" || url.length > 240 ||
      typeof qqFallback !== "boolean" || typeof studioLyricsConsent !== "boolean") throw new Error("请输入允许访问的 OpenSubsonic HTTPS 地址，并确认仅保存你有权使用的音频和歌词。");
  return { schema: "authorized-opensubsonic-v1", url: resolveOpenSubsonicUrl(url).href,
    qqFallback, revision: randomUUID(), ...(studioLyricsConsent === true ? {studioAutoLyrics:true as const} : {}) };
}

/** Do not silently carry forward legacy preferences or consent limited to the private trial. */
export function sanitiseSavedMusicSite(raw: unknown): MusicSiteSettings | undefined {
  if (!raw || typeof raw !== "object") return;
  const { schema, url, revision, qqFallback, studioAutoLyrics } = raw as Partial<MusicSiteSettings>;
  if (schema !== "authorized-opensubsonic-v1" || typeof url !== "string" ||
      typeof qqFallback !== "boolean" || typeof revision !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(revision)) return;
  try {
    return { schema, url: resolveOpenSubsonicUrl(url).href, revision, qqFallback, ...(studioAutoLyrics === true ? {studioAutoLyrics:true as const} : {}) };
  } catch {}
}

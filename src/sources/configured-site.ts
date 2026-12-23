/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { randomUUID } from "node:crypto";
import type { MusicSiteSettings, PluginSettings } from "../core/model.ts";
import { resolveOpenSubsonicUrl } from "./opensubsonic.ts";
import { isIP } from "node:net";
import { assertSafeHttpsUrl } from "./pinned-https.ts";

export function websiteUrl(input: string): URL {
  const value = input.trim();
  if (!value || value.length > 240 || /[\\\s?#@]/.test(value)) throw new Error("请填写网站首页域名或 HTTPS 地址，不含账号、参数或片段。");
  const url = assertSafeHttpsUrl(/^[a-z]+:\/\//i.test(value) ? value : "https://" + value);
  if (isIP(url.hostname) || !/^(?:[a-z0-9][a-z0-9-]*\.)+[a-z][a-z0-9-]+$/i.test(url.hostname) ||
      /\.(localhost|local|internal|test|invalid|onion|lan|home|arpa)$/i.test(url.hostname)) {
    throw new Error("请填写公网音乐网站域名。");
  }
  return url;
}

export function explicitMusicSite(
  url: unknown, confirmed: unknown, qqFallback: unknown, studioLyricsConsent: unknown = false,
  mode: unknown = "library",
): MusicSiteSettings {
  if (mode === "website") {
    if (confirmed !== true || typeof url !== "string" || typeof qqFallback !== "boolean" ||
        typeof studioLyricsConsent !== "boolean") throw new Error("请确认使用权限后再保存网站。");
    if (qqFallback || studioLyricsConsent) throw new Error("普通网站只支持打开原站并手动导入。");
    return {schema:"manual-website-v1", url:websiteUrl(url).href, qqFallback:false, revision:randomUUID()};
  }
  if (mode !== "library") throw new Error("不支持的音乐来源。");
  if (confirmed !== true || typeof url !== "string" || url.length > 240 ||
      typeof qqFallback !== "boolean" || typeof studioLyricsConsent !== "boolean") throw new Error("请输入允许访问的 OpenSubsonic HTTPS 地址，并确认仅保存你有权使用的音频和歌词。");
  return { schema: "authorized-opensubsonic-v1", url: resolveOpenSubsonicUrl(url).href,
    qqFallback, revision: randomUUID(), ...(studioLyricsConsent === true ? {studioAutoLyrics:true as const} : {}) };
}

/** Resolve a previously offered/queued source by its exact, revocable revision. */
export function musicSiteForRevision(settings: PluginSettings, revision: string | undefined) {
  if (revision && settings.musicSite?.revision === revision) return {slot:"primary" as const, site:settings.musicSite};
  if (revision && settings.musicSite && settings.musicSiteBackup?.revision === revision) return {slot:"backup" as const, site:settings.musicSiteBackup};
}

/** Do not silently carry forward legacy preferences or consent limited to the private trial. */
export function sanitiseSavedMusicSite(raw: unknown): MusicSiteSettings | undefined {
  if (!raw || typeof raw !== "object") return;
  const { schema, url, revision, qqFallback, studioAutoLyrics } = raw as Partial<Omit<MusicSiteSettings,"schema">> & {schema?:string};
  if ((schema !== "authorized-opensubsonic-v1" && schema !== "manual-website-v1" && schema !== "public-website-v1") || typeof url !== "string" ||
      typeof qqFallback !== "boolean" || typeof revision !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(revision)) return;
  try {
    if (schema !== "authorized-opensubsonic-v1") return {schema:"manual-website-v1",url:websiteUrl(url).href,revision,qqFallback:false};
    return { schema, url:resolveOpenSubsonicUrl(url).href, revision, qqFallback, ...(studioAutoLyrics === true ? {studioAutoLyrics:true as const} : {}) };
  } catch {}
}

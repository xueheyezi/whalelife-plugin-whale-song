/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { randomUUID } from "node:crypto";
import type { MusicSiteSettings, PluginSettings, SearchPlatform } from "../core/model.ts";
import { resolveOpenSubsonicUrl } from "./opensubsonic.ts";
import { parseJsonApiProfile, resolveJsonApiUrl, type JsonApiProfile } from "./json-api.ts";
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

/** Hosts whose automatic access terms are unverified and which stay manual-only. */
export function isManualOnlyMusicHost(value: string | URL): boolean {
  try {
    const url = value instanceof URL ? value : new URL(value);
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    return host === "gequhai.com" || host.endsWith(".gequhai.com");
  } catch {
    return false;
  }
}

export function explicitMusicSite(
  url: unknown, confirmed: unknown, qqFallback: unknown, studioLyricsConsent: unknown = false,
  mode: unknown = "library", apiProfile?: unknown, apiAuthorityConfirmed?: unknown,
  provider: unknown = undefined, qqLyricsConsent: unknown = false,
): MusicSiteSettings {
  if (mode !== "json-api" && (apiAuthorityConfirmed === true || (apiProfile !== undefined && apiProfile !== null && apiProfile !== ""))) {
    throw new Error("接口配置仅能用于其他授权网站 API 模式。");
  }
  if (mode !== "website" && provider !== undefined && provider !== null && provider !== "") {
    throw new Error("搜索音源只用于公开音乐网站。");
  }
  if (mode === "json-api") {
    if (confirmed !== true || apiAuthorityConfirmed !== true || typeof url !== "string" || url.length > 240 ||
        typeof qqFallback !== "boolean" || typeof studioLyricsConsent !== "boolean" || typeof qqLyricsConsent !== "boolean") {
      throw new Error("请分别确认正式自动接口的使用授权及音频/歌词使用权，再保存其他网站 API。");
    }
    if (qqLyricsConsent && !qqFallback) throw new Error("允许 QQ 点歌保存歌词前，需同时允许 QQ 点歌搜索网站。");
    const profile = parseJsonApiProfile(apiProfile);
    return {schema:"authorized-json-api-v1", url:resolveJsonApiUrl(url).href, qqFallback, revision:randomUUID(),
      apiProfile:profile, apiAuthorityConfirmed:true, ...(studioLyricsConsent === true ? {studioAutoLyrics:true as const} : {}),
      ...(qqLyricsConsent === true ? {qqAutoLyrics:true as const} : {})};
  }
  if (mode === "website") {
    if (confirmed !== true || typeof url !== "string" || typeof qqFallback !== "boolean" ||
        typeof studioLyricsConsent !== "boolean" || typeof qqLyricsConsent !== "boolean") throw new Error("请确认使用权限后再保存网站。");
    const siteUrl = websiteUrl(url);
    if (isManualOnlyMusicHost(siteUrl)) {
      // Manual-only sites never enable background search, QQ fallback or lyric fetching,
      // even when an older caller submits automatic flags.
      return {schema:"manual-website-v1", url:siteUrl.href, qqFallback:false, revision:randomUUID()};
    }
    if (qqLyricsConsent && !qqFallback) throw new Error("允许 QQ 点歌保存歌词前，需同时允许 QQ 点歌搜索网站。");
    return {schema:"public-website-v1", url:siteUrl.href, qqFallback, provider:searchPlatform(provider),
      revision:randomUUID(), ...(studioLyricsConsent ? {studioAutoLyrics:true as const} : {}),
      ...(qqLyricsConsent ? {qqAutoLyrics:true as const} : {})};
  }
  if (mode !== "library") throw new Error("不支持的音乐来源。");
  if (confirmed !== true || typeof url !== "string" || url.length > 240 ||
      typeof qqFallback !== "boolean" || typeof studioLyricsConsent !== "boolean" || typeof qqLyricsConsent !== "boolean") throw new Error("请输入允许访问的 OpenSubsonic HTTPS 地址，并确认仅保存你有权使用的音频和歌词。");
  if (qqLyricsConsent && !qqFallback) throw new Error("允许 QQ 点歌保存歌词前，需同时允许 QQ 点歌搜索网站。");
  return { schema: "authorized-opensubsonic-v1", url: resolveOpenSubsonicUrl(url).href,
    qqFallback, revision: randomUUID(), ...(studioLyricsConsent === true ? {studioAutoLyrics:true as const} : {}),
    ...(qqLyricsConsent === true ? {qqAutoLyrics:true as const} : {}) };
}

export type AutomaticMusicSite = MusicSiteSettings & ({schema: "authorized-opensubsonic-v1"} |
  {schema:"authorized-json-api-v1"; apiProfile:JsonApiProfile; apiAuthorityConfirmed:true} |
  {schema:"public-website-v1"; provider:SearchPlatform});

export function isAutomaticMusicSite(site: MusicSiteSettings | undefined): site is AutomaticMusicSite {
  return !!site && (site.schema === "authorized-opensubsonic-v1" || (site.schema === "authorized-json-api-v1" &&
    site.apiAuthorityConfirmed === true && !!site.apiProfile) || site.schema === "public-website-v1");
}

export function providerForMusicSite(site: AutomaticMusicSite): "opensubsonic" | "json-api" | "website" {
  return site.schema === "authorized-json-api-v1" ? "json-api" : site.schema === "public-website-v1" ? "website" : "opensubsonic";
}

export function searchPlatform(value: unknown): SearchPlatform {
  if (value === undefined || value === null || value === "") return "netease";
  if (value === "netease" || value === "qq" || value === "kugou" || value === "kuwo") return value;
  throw new Error("请选择有效的网站搜索音源。");
}

/** Resolve a previously offered/queued source by its exact, revocable revision. */
export function musicSiteForRevision(settings: PluginSettings, revision: string | undefined) {
  if (revision && settings.musicSite?.revision === revision) return {slot:"primary" as const, site:settings.musicSite};
  if (revision && settings.musicSite && settings.musicSiteBackup?.revision === revision) return {slot:"backup" as const, site:settings.musicSiteBackup};
}

/** Do not silently carry forward legacy preferences or consent limited to the private trial. */
export function sanitiseSavedMusicSite(raw: unknown): MusicSiteSettings | undefined {
  if (!raw || typeof raw !== "object") return;
  const { schema, url, revision, qqFallback, studioAutoLyrics, qqAutoLyrics, provider, apiProfile, apiAuthorityConfirmed } = raw as Partial<Omit<MusicSiteSettings,"schema">> & {schema?:string};
  if ((schema !== "authorized-opensubsonic-v1" && schema !== "authorized-json-api-v1" && schema !== "manual-website-v1" && schema !== "public-website-v1") || typeof url !== "string" ||
      typeof qqFallback !== "boolean" || typeof revision !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(revision)) return;
  try {
    if (schema === "authorized-json-api-v1") {
      if (apiAuthorityConfirmed !== true) return;
      if (qqAutoLyrics === true && !qqFallback) return;
      return {schema,url:resolveJsonApiUrl(url).href,revision,qqFallback,apiProfile:parseJsonApiProfile(apiProfile),
        apiAuthorityConfirmed:true,...(studioAutoLyrics === true ? {studioAutoLyrics:true as const} : {}),
        ...(qqAutoLyrics === true ? {qqAutoLyrics:true as const} : {})};
    }
    if (schema === "manual-website-v1") {
      return {schema,url:websiteUrl(url).href,revision,qqFallback:false};
    }
    if (schema === "public-website-v1") {
      const siteUrl = websiteUrl(url);
      if (isManualOnlyMusicHost(siteUrl)) {
        // Downgrade previously saved automatic configs for manual-only hosts without
        // inheriting QQ fallback, provider or lyric permissions.
        return {schema:"manual-website-v1",url:siteUrl.href,revision,qqFallback:false};
      }
      if (qqAutoLyrics === true && !qqFallback) return;
      return {schema,url:siteUrl.href,revision,qqFallback,provider:searchPlatform(provider),
        ...(studioAutoLyrics === true ? {studioAutoLyrics:true as const} : {}),
        ...(qqAutoLyrics === true ? {qqAutoLyrics:true as const} : {})};
    }
    if (qqAutoLyrics === true && !qqFallback) return;
    return { schema, url:resolveOpenSubsonicUrl(url).href, revision, qqFallback,
      ...(studioAutoLyrics === true ? {studioAutoLyrics:true as const} : {}),
      ...(qqAutoLyrics === true ? {qqAutoLyrics:true as const} : {}) };
  } catch {}
}

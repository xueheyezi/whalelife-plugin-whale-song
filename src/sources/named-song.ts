/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

/** Structured criteria for a named QQ request. Title-only still works; never guess an artist. */
export type NamedSong = { title: string; artist?: string };
export type SongPlatformHint = "netease" | "qq_music";

const label = (value: string): string => value.normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase();
export const namedSongTitle = (value: string): string => {
  const trimmed = value.normalize("NFKC").trim();
  return trimmed.match(/^《([^《》]+)》$/u)?.[1]?.trim() ?? trimmed;
};

const yorushikaArtists = ["ヨルシカ", "yorushika", "夜鹿"] as const;
const yorushikaTitles = [
  { canonical: "アポリア", aliases: ["困惑", "アポリア", "aporia"], standaloneAliases: [] },
  {
    canonical: "ただ君に晴れ",
    aliases: ["仅予你的晴天", "只给予你的晴天", "ただ君に晴れ"],
    standaloneAliases: ["仅予你的晴天", "只给予你的晴天"],
  },
] as const;

const includesLabel = (values: readonly string[], value: string): boolean =>
  values.some((entry) => label(entry) === value);

function artistAliases(value: string): readonly string[] {
  const normalized = label(value);
  return includesLabel(yorushikaArtists, normalized) ? yorushikaArtists : normalized ? [normalized] : [];
}

function titleGroup(value: string): (typeof yorushikaTitles)[number] | undefined {
  return yorushikaTitles.find((group) => includesLabel(group.aliases, value));
}

function titleAliases(title: string, artist?: string): readonly string[] {
  const normalized = label(title);
  const group = titleGroup(normalized);
  if (group && includesLabel(yorushikaArtists, label(artist ?? ""))) return group.aliases;
  return normalized ? [normalized] : [];
}

function titlesMatch(
  queryTitle: string,
  title: string,
  queryArtist?: string,
  artist?: string,
): boolean {
  const left = label(queryTitle);
  const right = label(title);
  if (!left || !right) return false;
  if (left === right) return true;
  const trustedGroup =
    includesLabel(yorushikaArtists, label(queryArtist ?? "")) ||
    includesLabel(yorushikaArtists, label(artist ?? ""));
  const leftGroup = titleGroup(left);
  return Boolean(trustedGroup && leftGroup && titleGroup(right) === leftGroup);
}

/** Expand only the reviewed artist/title aliases so lookup does not burn site quota on duplicate misses. */
export function canonicalNamedSearch(query: NamedSong): NamedSong {
  const title = namedSongTitle(query.title);
  const artist = query.artist?.trim();
  const group = titleGroup(label(title));
  if (!artist) {
    return {
      title: group && includesLabel(group.standaloneAliases, label(title)) ? group.canonical : title,
    };
  }
  if (!includesLabel(yorushikaArtists, label(artist))) {
    return { title, artist };
  }
  return {
    title: group?.canonical ?? title,
    artist: "ヨルシカ",
  };
}

function combinedLabels(title: string, artist: string): string[] {
  return titleAliases(title, artist).flatMap((t) =>
    artistAliases(artist).flatMap((a) => [t + " " + a, a + " " + t,
      t + " - " + a, a + " - " + t,
      t + " – " + a, a + " – " + t,
      t + " — " + a, a + " — " + t,
      t + " / " + a, a + " / " + t,
      "《" + t + "》 " + a, a + " 《" + t + "》"]));
}

/** Use catalog labels when available. Legacy composite requests must match the whole title/artist pair. */
export function matchesNamedSong(query: NamedSong, title: string, artist: string): boolean {
  const needle = label(query.title);
  if (!needle) return false;
  if (query.artist) {
    return titlesMatch(query.title, title, query.artist, artist) && !!label(artist) &&
      artistAliases(query.artist).some((alias) => artistAliases(artist).includes(alias));
  }
  return titlesMatch(query.title, title, undefined, artist) ||
    (!!label(artist) && combinedLabels(title, artist).includes(needle));
}

/** A filename can establish an artist only when it explicitly names the requested title and artist. */
export function matchesNamedFilename(query: NamedSong, stem: string): boolean {
  return query.artist ? combinedLabels(query.title, query.artist).includes(label(stem)) : label(stem) === label(query.title);
}

/**
 * Compatibility for older assistant inputs that appended a recognized platform to the song field.
 * A quoted literal title is not a hint. Do not interpret these labels as URL/provider overrides.
 */
export function legacyPlatformHint(raw: string): SongPlatformHint | undefined {
  const value = raw.normalize("NFKC").trim();
  if (/^《[^《》]+》$/u.test(value)) return undefined;
  const boundary = /[\s、,;:|】）》)]/u;
  const terms = [
    ["netease", /(?:网易云音乐|网易云|網易雲音樂|網易雲|NetEase Cloud Music)(?:上的|版)?$/iu],
    ["qq_music", /(?:QQ音乐|QQ音樂|QQ Music)(?:上的|版)?$/iu],
  ] as const;
  for (const [platform, re] of terms) {
    const hit = re.exec(value);
    if (hit && hit.index > 0 && boundary.test(value[hit.index - 1]!)) return platform;
  }
  return undefined;
}

export function unsupportedPlatformMessage(platform: SongPlatformHint): string {
  const name = platform === "netease" ? "网易云音乐" : "QQ 音乐";
  return "不能自动从" + name + "取歌，也不会改用别的版本。请获取有权使用的音频后到「创作室」导入，再不指定平台点歌。";
}

/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import assert from "node:assert/strict";
import test from "node:test";
import { canonicalNamedSearch, matchesNamedFilename, matchesNamedSong } from "../../src/sources/named-song.ts";

test("controlled Chinese-title aliases resolve only within the matching artist group", () => {
  for (const queryArtist of ["ヨルシカ", "Yorushika", "夜鹿"]) {
    for (const title of ["困惑", "アポリア", "ｱﾎﾟﾘｱ", "Aporia"]) {
      assert.equal(
        matchesNamedSong({ title, artist: queryArtist }, "アポリア", "ヨルシカ"),
        true,
        `${title} / ${queryArtist}`,
      );
    }
  }
  assert.equal(matchesNamedSong({ title: "困惑" }, "アポリア", "夜鹿"), true);
  assert.equal(matchesNamedSong({ title: "困惑", artist: "ヨルシカ" }, "アポリア", "Other Artist"), false);
  assert.equal(matchesNamedSong({ title: "困惑", artist: "Other Artist" }, "アポリア", "Yorushika"), false);
  assert.equal(matchesNamedSong({ title: "别的困惑", artist: "ヨルシカ" }, "别的困惑", "ヨルシカ"), true);
  assert.equal(matchesNamedSong({ title: "别的困惑", artist: "ヨルシカ" }, "アポリア", "ヨルシカ"), false);
  assert.equal(matchesNamedSong({ title: "困惑", artist: "ヨルシカ" }, "别的困惑", "ヨルシカ"), false);
  assert.equal(matchesNamedSong({ title: "困惑", artist: "ヨルシカ" }, "アポリア", "Matt"), false);
  for (const queryArtist of ["ヨルシカ", "Yorushika", "夜鹿"]) {
    for (const title of ["仅予你的晴天", "只给予你的晴天", "ただ君に晴れ"]) {
      assert.equal(
        matchesNamedSong({ title, artist: queryArtist }, "ただ君に晴れ", "ヨルシカ"),
        true,
        `${title} / ${queryArtist}`,
      );
      assert.equal(
        matchesNamedSong({ title, artist: queryArtist }, "アポリア", "ヨルシカ"),
        false,
        `${title} must not match a different Yorushika song`,
      );
      assert.equal(
        matchesNamedSong({ title, artist: queryArtist }, "ただ君に晴れ", "Other Artist"),
        false,
      );
    }
  }
  assert.equal(matchesNamedSong({ title: "仅予你的晴天" }, "ただ君に晴れ", "ヨルシカ"), true);
});

test("legacy composite requests and filenames use the same controlled aliases", () => {
  for (const title of ["困惑", "アポリア", "Aporia"]) {
    assert.equal(matchesNamedSong({ title: `${title} 夜鹿` }, "アポリア", "Yorushika"), true);
    assert.equal(matchesNamedFilename({ title, artist: "夜鹿" }, "Yorushika - アポリア"), true);
    assert.equal(matchesNamedFilename({ title, artist: "ヨルシカ" }, "夜鹿 - 困惑"), true);
  }
  assert.equal(matchesNamedSong({ title: "别的困惑 夜鹿" }, "アポリア", "Yorushika"), false);
  assert.equal(matchesNamedFilename({ title: "别的困惑", artist: "夜鹿" }, "夜鹿 - アポリア"), false);
});

test("reviewed aliases expand one canonical lookup without general fuzzy matching", () => {
  assert.deepEqual(canonicalNamedSearch({ title: "仅予你的晴天", artist: "夜鹿" }), {
    title: "ただ君に晴れ",
    artist: "ヨルシカ",
  });
  assert.deepEqual(canonicalNamedSearch({ title: "困惑", artist: "Yorushika" }), {
    title: "アポリア",
    artist: "ヨルシカ",
  });
  assert.deepEqual(canonicalNamedSearch({ title: "晴る", artist: "夜鹿" }), {
    title: "晴る",
    artist: "ヨルシカ",
  });
  assert.deepEqual(canonicalNamedSearch({ title: "仅予你的晴天", artist: "其他歌手" }), {
    title: "仅予你的晴天",
    artist: "其他歌手",
  });
  assert.deepEqual(canonicalNamedSearch({ title: "仅予你的晴天" }), { title: "ただ君に晴れ" });
  assert.deepEqual(canonicalNamedSearch({ title: "困惑" }), { title: "困惑" });
});

/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { randomUUID } from "node:crypto";
import type { PlaylistRecord } from "../core/model.ts";
import type { StateRepository } from "../core/store.ts";

function now(): string {
  return new Date().toISOString();
}

function playlistName(value: unknown): string {
  if (typeof value !== "string") throw new Error("歌单名称必须是文字。");
  const cleaned = value.trim().replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ");
  if (!cleaned) throw new Error("歌单名称不能为空。");
  if (Array.from(cleaned).length > 40) throw new Error("歌单名称最多 40 个字符。");
  return cleaned;
}

function trackId(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9-]{16,64}$/i.test(value)) {
    throw new Error("成品 ID 无效。");
  }
  return value;
}

export class PlaylistService {
  readonly #repo: StateRepository;

  constructor(repo: StateRepository) {
    this.#repo = repo;
  }

  async create(payload: Record<string, unknown>): Promise<PlaylistRecord> {
    const name = playlistName(payload.name);
    return this.#repo.update((state) => {
      const initialTrackIds: string[] = [];
      if (payload.trackIds !== undefined) {
        if (!Array.isArray(payload.trackIds) || payload.trackIds.length > 1000) {
          throw new Error("初始成品列表无效。");
        }
        const known = new Set(state.tracks.map((track) => track.id));
        const seen = new Set<string>();
        for (const raw of payload.trackIds) {
          const id = trackId(raw);
          if (!known.has(id)) throw new Error("要加入的成品已经不存在。");
          if (!seen.has(id)) {
            seen.add(id);
            initialTrackIds.push(id);
          }
        }
      }
      if (
        state.playlists.some(
          (entry) => entry.name.localeCompare(name, "zh-CN", { sensitivity: "accent" }) === 0,
        )
      ) {
        throw new Error(`已经有名为“${name}”的歌单。`);
      }
      if (state.playlists.length >= 100) throw new Error("歌单数量已经达到上限。");
      const timestamp = now();
      const playlist: PlaylistRecord = {
        id: randomUUID(),
        name,
        trackIds: initialTrackIds,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      state.playlists.unshift(playlist);
      return structuredClone(playlist);
    });
  }

  async remove(payload: Record<string, unknown>): Promise<{ deleted: true; playlistId: string }> {
    const id = typeof payload.playlistId === "string" ? payload.playlistId : "";
    if (!id) throw new Error("缺少歌单 ID。");
    await this.#repo.update((state) => {
      const index = state.playlists.findIndex((entry) => entry.id === id);
      if (index < 0) throw new Error("找不到这个歌单。");
      state.playlists.splice(index, 1);
    });
    return { deleted: true, playlistId: id };
  }

  async edit(payload: Record<string, unknown>): Promise<PlaylistRecord> {
    const id = typeof payload.playlistId === "string" ? payload.playlistId : "";
    if (!id) throw new Error("缺少歌单 ID。");
    return this.#repo.update((state) => {
      const playlist = state.playlists.find((entry) => entry.id === id);
      if (!playlist) throw new Error("找不到这个歌单。");
      if (payload.name !== undefined) {
        const name = playlistName(payload.name);
        if (
          state.playlists.some(
            (entry) =>
              entry.id !== id &&
              entry.name.localeCompare(name, "zh-CN", { sensitivity: "accent" }) === 0,
          )
        ) {
          throw new Error(`已经有名为“${name}”的歌单。`);
        }
        playlist.name = name;
      }
      if (payload.addTrackIds !== undefined) {
        if (!Array.isArray(payload.addTrackIds) || payload.addTrackIds.length > 1000) {
          throw new Error("要加入的成品列表无效。");
        }
        const known = new Set(state.tracks.map((track) => track.id));
        for (const raw of payload.addTrackIds) {
          const value = trackId(raw);
          if (!known.has(value)) throw new Error("要加入的成品已经不存在。");
          if (!playlist.trackIds.includes(value)) playlist.trackIds.push(value);
        }
      }
      if (payload.removeTrackIds !== undefined) {
        if (!Array.isArray(payload.removeTrackIds) || payload.removeTrackIds.length > 1000) {
          throw new Error("要移出的成品列表无效。");
        }
        const removed = new Set(payload.removeTrackIds.map(trackId));
        playlist.trackIds = playlist.trackIds.filter((value) => !removed.has(value));
      }
      if (payload.order !== undefined) {
        if (!Array.isArray(payload.order) || payload.order.length > 1000) {
          throw new Error("歌单顺序无效。");
        }
        const order = payload.order.map(trackId);
        const current = new Set(playlist.trackIds);
        if (
          order.length !== current.size ||
          new Set(order).size !== order.length ||
          order.some((value) => !current.has(value))
        ) {
          throw new Error("歌单顺序必须且只能包含当前歌单里的全部成品。");
        }
        playlist.trackIds = order;
      }
      playlist.updatedAt = now();
      return structuredClone(playlist);
    });
  }
}

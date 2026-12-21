/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  lstat,
  readdir,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import type {
  DeliveryState,
  JobRecord,
  StateRoot,
  TrackRecord,
} from "../core/model.ts";
import { pathWithinDirectory } from "../core/delivery.ts";
import type { StateRepository } from "../core/store.ts";

const TRACK_ID = /^[a-f0-9-]{16,64}$/i;
const SHA256 = /^[a-f0-9]{64}$/;
const ACTIVE_JOB_STATUSES = new Set<JobRecord["status"]>([
  "queued",
  "resolving",
  "running",
  "exporting",
  "delivering",
]);
const BLOCKED_DELIVERY_STATES = new Set<DeliveryState["state"]>([
  "pending",
  "submitting",
  "uncertain",
]);
const FINAL_FILES = new Set(["final.wav", "final.mp3"]);

function now(): string {
  return new Date().toISOString();
}

function samePath(left: string, right: string): boolean {
  const normalizedLeft = resolve(left);
  const normalizedRight = resolve(right);
  return process.platform === "win32"
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

function safePathText(value: unknown): value is string {
  return (
    typeof value === "string" &&
    Boolean(value.trim()) &&
    isAbsolute(value) &&
    !value.includes("\0")
  );
}

function deliveryEntries(owner: {
  delivery?: DeliveryState;
  deliveries?: Partial<Record<"voice" | "file", DeliveryState>>;
}): DeliveryState[] {
  return [
    ...(owner.delivery ? [owner.delivery] : []),
    ...Object.values(owner.deliveries ?? {}).filter(
      (entry): entry is DeliveryState => Boolean(entry),
    ),
  ];
}

function associatedJobs(state: StateRoot, trackId: string): JobRecord[] {
  return state.jobs.filter(
    (job) => job.id === trackId || job.trackId === trackId,
  );
}

function assertDeletable(
  state: StateRoot,
  track: TrackRecord,
  isJobBusy: (jobId: string) => boolean,
): void {
  if (track.recipe?.kind === "voice-preview") {
    throw new Error("音色试听属于音色库资源，请在音色库中管理。");
  }
  if (deliveryEntries(track).some((entry) => BLOCKED_DELIVERY_STATES.has(entry.state))) {
    throw new Error("这件成品仍在等待发送或发送结果尚未确认，暂时不能删除。");
  }
  const jobs = associatedJobs(state, track.id);
  for (const job of jobs) {
    if (ACTIVE_JOB_STATUSES.has(job.status) || isJobBusy(job.id)) {
      throw new Error("仍有任务正在处理或发送这件成品，请等待完成后再删除。");
    }
    if (deliveryEntries(job).some((entry) => BLOCKED_DELIVERY_STATES.has(entry.state))) {
      throw new Error("这件成品仍在等待发送或发送结果尚未确认，暂时不能删除。");
    }
    if (
      job.status === "ready" &&
      job.request.deliverToQQ &&
      !deliveryEntries(job).some((entry) => entry.state === "sent" || entry.state === "not_sent")
    ) {
      throw new Error("这件成品仍在准备发送到 QQ，请等待发送流程结束。");
    }
  }
  if (isJobBusy(track.id)) {
    throw new Error("仍有任务正在处理或发送这件成品，请等待完成后再删除。");
  }
}

function validateArtifactRecord(track: TrackRecord, exportsRoot: string): {
  root: string;
  directory: string;
  wavPath: string;
  mp3Path?: string;
} {
  if (!TRACK_ID.test(track.id)) throw new Error("成品 ID 无效。");
  if (!safePathText(exportsRoot)) {
    throw new Error("请先配置有效的成品导出目录。");
  }
  if (!safePathText(track.filePath)) {
    throw new Error("这件成品缺少可信的本机路径记录。");
  }
  if (
    !Number.isSafeInteger(track.sizeBytes) ||
    track.sizeBytes <= 0 ||
    !SHA256.test(track.sha256)
  ) {
    throw new Error("这件成品缺少有效的 WAV 大小或摘要记录。");
  }

  const root = resolve(exportsRoot);
  const directory = resolve(root, track.id);
  const wavPath = join(directory, "final.wav");
  const mp3Path =
    track.mp3Path === undefined ? undefined : join(directory, "final.mp3");

  if (
    !pathWithinDirectory(root, directory) ||
    basename(dirname(resolve(track.filePath))) !== track.id ||
    !samePath(track.filePath, wavPath)
  ) {
    throw new Error("成品路径不在当前导出目录对应的成品目录中，已拒绝删除。");
  }
  if (
    track.mp3Path !== undefined &&
    (!safePathText(track.mp3Path) || !mp3Path || !samePath(track.mp3Path, mp3Path))
  ) {
    throw new Error("MP3 成品路径与生成记录不一致，已拒绝删除。");
  }
  if (
    mp3Path &&
    (!Number.isSafeInteger(track.mp3SizeBytes) ||
      (track.mp3SizeBytes ?? 0) <= 0 ||
      !SHA256.test(track.mp3Sha256 ?? ""))
  ) {
    throw new Error("这件成品缺少有效的 MP3 大小或摘要记录。");
  }
  return {
    root,
    directory,
    wavPath,
    ...(mp3Path ? { mp3Path } : {}),
  };
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function verifyFile(
  path: string,
  expected: { sizeBytes: number; sha256: string },
  label: string,
): Promise<void> {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return;
    }
    throw new Error(`${label}无法访问，未删除成品。`);
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error(`${label}不是普通文件，已拒绝删除。`);
  }
  if (info.size !== expected.sizeBytes) {
    throw new Error(`${label}大小与生成记录不一致，已拒绝删除。`);
  }
  let actual: string;
  try {
    actual = await sha256File(path);
  } catch {
    throw new Error(`${label}无法读取，未删除成品。`);
  }
  if (actual !== expected.sha256) {
    throw new Error(`${label}摘要与生成记录不一致，已拒绝删除。`);
  }
}

async function validateFiles(
  paths: ReturnType<typeof validateArtifactRecord>,
  track: TrackRecord,
): Promise<{ exists: boolean; canonicalRoot?: string; canonicalDirectory?: string }> {
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(paths.root);
    const rootInfo = await lstat(canonicalRoot);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
      throw new Error("invalid root");
    }
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return { exists: false };
    }
    throw new Error("成品导出目录无法访问，未删除成品。");
  }

  let directoryInfo;
  try {
    directoryInfo = await lstat(paths.directory);
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return { exists: false };
    }
    throw new Error("成品目录无法访问，未删除成品。");
  }
  if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) {
    throw new Error("成品目录包含符号链接或不是目录，已拒绝删除。");
  }

  let canonicalDirectory: string;
  try {
    canonicalDirectory = await realpath(paths.directory);
  } catch {
    throw new Error("成品目录无法验证，未删除成品。");
  }
  const expectedCanonicalDirectory = join(canonicalRoot, track.id);
  const canonicalRelative = relative(canonicalRoot, canonicalDirectory);
  if (
    !canonicalRelative ||
    canonicalRelative === ".." ||
    canonicalRelative.startsWith(`..${sep}`) ||
    !samePath(canonicalDirectory, expectedCanonicalDirectory)
  ) {
    throw new Error("成品目录越过当前导出目录边界，已拒绝删除。");
  }

  let entries;
  try {
    entries = await readdir(paths.directory, { withFileTypes: true });
  } catch {
    throw new Error("成品目录无法读取，未删除成品。");
  }
  if (entries.some((entry) => !FINAL_FILES.has(entry.name))) {
    throw new Error("成品目录包含非插件生成的附加文件，已拒绝删除。");
  }

  await verifyFile(
    paths.wavPath,
    { sizeBytes: track.sizeBytes, sha256: track.sha256 },
    "WAV 成品",
  );
  if (paths.mp3Path) {
    await verifyFile(
      paths.mp3Path,
      { sizeBytes: track.mp3SizeBytes!, sha256: track.mp3Sha256! },
      "MP3 成品",
    );
  }
  return {
    exists: true,
    canonicalRoot,
    canonicalDirectory,
  };
}

function sameArtifactRecord(left: TrackRecord, right: TrackRecord): boolean {
  return (
    left.id === right.id &&
    left.filePath === right.filePath &&
    left.mp3Path === right.mp3Path &&
    left.sizeBytes === right.sizeBytes &&
    left.sha256 === right.sha256 &&
    left.mp3SizeBytes === right.mp3SizeBytes &&
    left.mp3Sha256 === right.mp3Sha256 &&
    left.recipe?.kind === right.recipe?.kind
  );
}

export interface TrackServiceOptions {
  isJobBusy?: (jobId: string) => boolean;
}

export class TrackService {
  #deletions = Promise.resolve();
  readonly #repo: StateRepository;
  readonly #isJobBusy: (jobId: string) => boolean;

  constructor(repo: StateRepository, options: TrackServiceOptions = {}) {
    this.#repo = repo;
    this.#isJobBusy = options.isJobBusy ?? (() => false);
  }

  remove(payload: Record<string, unknown>) {
    const pending = this.#deletions.then(() => this.#remove(payload));
    this.#deletions = pending.then(() => {}, () => {});
    return pending;
  }

  async #remove(payload: Record<string, unknown>): Promise<{
    deleted: true;
    trackId: string;
    filesRemoved: boolean;
    removedFromPlaylists: number;
  }> {
    if (typeof payload.trackId !== "string" || !TRACK_ID.test(payload.trackId)) {
      throw new Error("成品 ID 无效。");
    }
    const trackId = payload.trackId;
    const snapshot = await this.#repo.read();
    const track = snapshot.tracks.find((entry) => entry.id === trackId);
    if (!track) throw new Error("找不到这首歌的成品。");
    assertDeletable(snapshot, track, this.#isJobBusy);
    // Older cache hits point at the original job's directory. Only the
    // original record can transfer file ownership to a verified alias.
    const ownerId = track.recipe?.cacheReused === true && safePathText(track.filePath)
      ? basename(dirname(resolve(track.filePath))) : track.id;
    const artifact = { ...track, id: ownerId };
    const paths = validateArtifactRecord(
      artifact,
      snapshot.settings.directories.exports,
    );
    const validated = await validateFiles(paths, artifact);
    const sharesFiles = (other: TrackRecord) => other.id !== trackId &&
      (samePath(other.filePath, paths.wavPath) ||
        Boolean(paths.mp3Path && other.mp3Path && samePath(other.mp3Path, paths.mp3Path)));
    const ownsFiles = ownerId === trackId || track.recipe.sharedArtifactOwnerId === ownerId;
    const directoryExists = validated.exists && ownsFiles && !snapshot.tracks.some(sharesFiles);
    // Windows redirected/virtualized directories can expose two absolute
    // spellings for the same directory. Rename both sides through the
    // canonical root validated above so the tombstone stays on one volume
    // and namespace.
    const tombstone = directoryExists
      ? join(validated.canonicalRoot!, `.delete-${trackId}-${randomUUID()}`)
      : undefined;
    if (tombstone) {
      try {
        await rename(validated.canonicalDirectory!, tombstone);
      } catch {
        throw new Error("成品文件正在被使用或没有删除权限，状态未改动。");
      }
    }

    let removedFromPlaylists = 0;
    try {
      removedFromPlaylists = await this.#repo.update((state) => {
        const current = state.tracks.find((entry) => entry.id === trackId);
        if (!current || !sameArtifactRecord(current, track)) {
          throw new Error("成品在删除前发生了变化，已取消删除。");
        }
        assertDeletable(state, current, this.#isJobBusy);
        if (tombstone && state.tracks.some(sharesFiles)) {
          throw new Error("其他成品正在复用这些文件，请刷新后重试。");
        }
        if (validated.exists && ownsFiles && !tombstone) {
          for (const other of state.tracks.filter(sharesFiles)) {
            if (other.recipe.cacheReused === true && other.sha256 === track.sha256 &&
                other.mp3Sha256 === track.mp3Sha256 && samePath(other.filePath, paths.wavPath)) {
              other.recipe.sharedArtifactOwnerId = ownerId;
            }
          }
        }
        state.tracks = state.tracks.filter((entry) => entry.id !== trackId);
        for (const playlist of state.playlists) {
          const retained = playlist.trackIds.filter((id) => id !== trackId);
          if (retained.length !== playlist.trackIds.length) {
            playlist.trackIds = retained;
            playlist.updatedAt = now();
            removedFromPlaylists += 1;
          }
        }
        for (const voice of state.voices) {
          if (voice.previewTrackId === trackId) delete voice.previewTrackId;
        }
        return removedFromPlaylists;
      });
    } catch (error) {
      if (tombstone) {
        try {
          await rename(tombstone, validated.canonicalDirectory!);
        } catch {
          throw new Error(
            "保存删除结果失败，且成品目录回滚失败；请停止任务后检查导出目录。",
          );
        }
      }
      throw new Error(
        `删除成品失败：${error instanceof Error ? error.message : "无法保存删除结果。"}`,
      );
    }

    let filesRemoved = false;
    if (tombstone) {
      try {
        await rm(tombstone, { recursive: true, force: true });
        filesRemoved = true;
      } catch {
        filesRemoved = false;
      }
    }
    return {
      deleted: true,
      trackId,
      filesRemoved,
      removedFromPlaylists,
    };
  }
}

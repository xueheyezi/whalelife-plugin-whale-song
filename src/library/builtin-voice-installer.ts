/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  statfs,
  writeFile,
} from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import {
  BUILTIN_DFY_METADATA,
  BUILTIN_DFY_VOICE_ID,
  builtinDfyVoice,
  resolveBuiltinDfyPaths,
  type StateRoot,
  type VoiceRecord,
} from "../core/model.ts";
import { fetchPinnedAsset } from "../runtime/asset-fetch.ts";
import { ensureWritableDirectory } from "../core/settings.ts";
import type { StateRepository } from "../core/store.ts";
import {
  RuntimeInstallError,
  downloadPinnedFile,
  type PinnedFileDownloadPolicy,
} from "../runtime/installer.ts";

const MANIFEST_FILE = "manifest.json";
const MANIFEST_FORMAT = "whale-song-builtin-dfy-install-v2";
const STAGING_DIRECTORY = ".whale-song-builtin-dfy-staging";
const INSTALL_SAFETY_MARGIN_BYTES = 32 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 32 * 1024;
const SAFE_WORK_ID = /^[a-f0-9-]{20,80}$/;

export type BuiltinDfyAssetFilename = "model.pth" | "voice.index";

export interface BuiltinDfyAssetDefinition extends PinnedFileDownloadPolicy {
  filename: BuiltinDfyAssetFilename;
  label: string;
  expectedBytes: number;
}

export const BUILTIN_DFY_ASSETS: readonly BuiltinDfyAssetDefinition[] = [
  {
    filename: "model.pth",
    label: "模型",
    sourceUrl: BUILTIN_DFY_METADATA.modelUrl,
    allowedOrigins: BUILTIN_DFY_METADATA.allowedOrigins,
    expectedBytes: BUILTIN_DFY_METADATA.modelSizeBytes,
    maxBytes: BUILTIN_DFY_METADATA.modelSizeBytes,
    sha256: BUILTIN_DFY_METADATA.modelSha256,
  },
  {
    filename: "voice.index",
    label: "索引",
    sourceUrl: BUILTIN_DFY_METADATA.indexUrl,
    allowedOrigins: BUILTIN_DFY_METADATA.allowedOrigins,
    expectedBytes: BUILTIN_DFY_METADATA.indexSizeBytes,
    maxBytes: BUILTIN_DFY_METADATA.indexSizeBytes,
    sha256: BUILTIN_DFY_METADATA.indexSha256,
  },
];

export type BuiltinVoiceInstallErrorCode =
  | "INVALID_DIRECTORY"
  | "INSUFFICIENT_SPACE"
  | "ALREADY_EXISTS"
  | "DOWNLOAD_FAILED"
  | "CHECKSUM_MISMATCH"
  | "DOWNLOAD_LIMIT"
  | "INSTALL_FAILED"
  | "CANCELLED";

export class BuiltinVoiceInstallError extends Error {
  readonly code: BuiltinVoiceInstallErrorCode;
  readonly retryable: boolean;

  constructor(
    code: BuiltinVoiceInstallErrorCode,
    message: string,
    options: { retryable?: boolean; cause?: unknown } = {},
  ) {
    super(
      message,
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "BuiltinVoiceInstallError";
    this.code = code;
    this.retryable = options.retryable ?? false;
  }
}

export interface BuiltinDfyVoiceInstallerOptions {
  repo: StateRepository;
  voicesRoot: () => string;
  fetchImpl?: typeof fetch;
  freeBytes?: (directory: string) => Promise<bigint>;
  now?: () => Date;
  idFactory?: () => string;
  idleTimeoutMs?: number;
  assets?: readonly BuiltinDfyAssetDefinition[];
}

interface InstallManifest {
  format: typeof MANIFEST_FORMAT;
  voiceId: typeof BUILTIN_DFY_VOICE_ID;
  installedAt: string;
  author: string;
  sourceUrl: string;
  license: string;
  licenseUrl: string;
  files: Array<{
    filename: BuiltinDfyAssetFilename;
    sizeBytes: number;
    sha256: string;
    sourceUrl: string;
  }>;
}

function cancelled(): BuiltinVoiceInstallError {
  return new BuiltinVoiceInstallError(
    "CANCELLED",
    "已取消下载大肥鱼音色；已完成部分会保留，下次重试会继续校验与续传。",
    { retryable: true },
  );
}

function throwIfCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw cancelled();
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

function installManifest(
  installedAt: string,
  assets: readonly BuiltinDfyAssetDefinition[],
): InstallManifest {
  return {
    format: MANIFEST_FORMAT,
    voiceId: BUILTIN_DFY_VOICE_ID,
    installedAt,
    author: BUILTIN_DFY_METADATA.author,
    sourceUrl: BUILTIN_DFY_METADATA.sourceUrl,
    license: BUILTIN_DFY_METADATA.license,
    licenseUrl: BUILTIN_DFY_METADATA.licenseUrl,
    files: assets.map((asset) => ({
      filename: asset.filename,
      sizeBytes: asset.expectedBytes,
      sha256: asset.sha256,
      sourceUrl: asset.sourceUrl,
    })),
  };
}

function manifestMatches(
  raw: unknown,
  assets: readonly BuiltinDfyAssetDefinition[],
): raw is InstallManifest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const value = raw as Partial<InstallManifest>;
  if (
    value.format !== MANIFEST_FORMAT ||
    value.voiceId !== BUILTIN_DFY_VOICE_ID ||
    value.author !== BUILTIN_DFY_METADATA.author ||
    value.sourceUrl !== BUILTIN_DFY_METADATA.sourceUrl ||
    value.license !== BUILTIN_DFY_METADATA.license ||
    value.licenseUrl !== BUILTIN_DFY_METADATA.licenseUrl ||
    typeof value.installedAt !== "string" ||
    !Number.isFinite(Date.parse(value.installedAt)) ||
    !Array.isArray(value.files) ||
    value.files.length !== assets.length
  ) {
    return false;
  }
  return assets.every((asset, index) => {
    const file = value.files?.[index];
    return Boolean(
      file &&
        file.filename === asset.filename &&
        file.sizeBytes === asset.expectedBytes &&
        file.sha256 === asset.sha256 &&
        file.sourceUrl === asset.sourceUrl,
    );
  });
}

async function defaultFreeBytes(directory: string): Promise<bigint> {
  const info = await statfs(directory, { bigint: true });
  return info.bavail * info.bsize;
}

async function inspectRegularFile(
  path: string,
  expectedBytes: number,
  expectedSha256: string,
): Promise<boolean> {
  try {
    const info = await lstat(path);
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.size !== expectedBytes
    ) {
      return false;
    }
    return (await sha256File(path)) === expectedSha256;
  } catch {
    return false;
  }
}

export class BuiltinDfyVoiceInstaller {
  readonly #repo: StateRepository;
  readonly #voicesRoot: () => string;
  readonly #fetch: typeof fetch;
  readonly #freeBytes: (directory: string) => Promise<bigint>;
  readonly #now: () => Date;
  readonly #idFactory: () => string;
  readonly #idleTimeoutMs?: number;
  readonly #assets: readonly BuiltinDfyAssetDefinition[];
  #tail: Promise<unknown> = Promise.resolve();

  constructor(options: BuiltinDfyVoiceInstallerOptions) {
    this.#repo = options.repo;
    this.#voicesRoot = options.voicesRoot;
    this.#fetch = options.fetchImpl ?? fetchPinnedAsset;
    this.#freeBytes = options.freeBytes ?? defaultFreeBytes;
    this.#now = options.now ?? (() => new Date());
    this.#idFactory = options.idFactory ?? randomUUID;
    this.#idleTimeoutMs = options.idleTimeoutMs;
    this.#assets = options.assets ?? BUILTIN_DFY_ASSETS;
  }

  install(signal: AbortSignal = new AbortController().signal): Promise<VoiceRecord> {
    const run = this.#tail
      .catch(() => undefined)
      .then(() => this.#install(signal));
    this.#tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Repairs only state that can be proven from local files. It never downloads
   * during plugin startup.
   */
  async reconcile(): Promise<VoiceRecord> {
    const state = await this.#repo.read();
    const current = builtinRecord(state);
    if (await this.#installedRecordIsValid(current)) return current;

    const configured = await this.#configuredRoot(false);
    const configuredTarget = configured
      ? resolveBuiltinDfyPaths(configured).directory
      : undefined;
    const adopted =
      configuredTarget && (await this.#verifyManagedDirectory(configuredTarget));
    if (adopted && configured) return this.#persistInstalled(configured, false);
    // Losing local files must not invalidate a separately verified engine mount.
    if (current.storageRoot || (current.status === "ready" && !current.externalMountId)) {
      return this.#persistMissing();
    }
    return current;
  }

  async #install(signal: AbortSignal): Promise<VoiceRecord> {
    throwIfCancelled(signal);
    const state = await this.#repo.read();
    const current = builtinRecord(state);
    if (await this.#installedRecordIsValid(current)) {
      if (current.status === "ready") return current;
    }

    const voicesRoot = await this.#configuredRoot(true);
    const paths = resolveBuiltinDfyPaths(voicesRoot);
    if (await this.#verifyManagedDirectory(paths.directory)) {
      return this.#persistInstalled(voicesRoot, true);
    }

    await this.#assertFreeSpace(voicesRoot);
    const staging = join(voicesRoot, STAGING_DIRECTORY);
    await this.#prepareStaging(staging);
    let backup: string | undefined;
    let activated = false;
    try {
      for (const asset of this.#assets) {
        throwIfCancelled(signal);
        await this.#downloadAsset(asset, join(staging, asset.filename), signal);
      }

      throwIfCancelled(signal);
      for (const asset of this.#assets) {
        if (
          !(await inspectRegularFile(
            join(staging, asset.filename),
            asset.expectedBytes,
            asset.sha256,
          ))
        ) {
          throw new BuiltinVoiceInstallError(
            "CHECKSUM_MISMATCH",
            `大肥鱼音色的${asset.label}文件未通过固定大小与 SHA-256 校验。`,
          );
        }
      }

      const now = this.#now().toISOString();
      await writeFile(
        join(staging, MANIFEST_FILE),
        JSON.stringify(installManifest(now, this.#assets), null, 2),
        { encoding: "utf8", flag: "wx", mode: 0o600 },
      );

      throwIfCancelled(signal);
      if (await this.#pathExists(paths.directory)) {
        if (!(await this.#isManagedDirectory(paths.directory))) {
          throw new BuiltinVoiceInstallError(
            "ALREADY_EXISTS",
            "音色目录中已存在同名目录，但不是鲸鱼歌声管理的安装，未覆盖。",
          );
        }
        backup = join(voicesRoot, `.whale-song-builtin-dfy-backup-${this.#newId()}`);
        await rename(paths.directory, backup);
      }

      try {
        await rename(staging, paths.directory);
        activated = true;
      } catch (error) {
        if (backup) {
          await rename(backup, paths.directory).catch(() => undefined);
          backup = undefined;
        }
        throw new BuiltinVoiceInstallError(
          "INSTALL_FAILED",
          "大肥鱼音色无法原子启用，请检查音色目录权限。",
          { cause: error },
        );
      }

      let installed: VoiceRecord;
      try {
        installed = await this.#persistInstalled(voicesRoot, true);
      } catch (error) {
        await rename(paths.directory, staging).catch(() => undefined);
        if (backup) {
          await rename(backup, paths.directory).catch(() => undefined);
          backup = undefined;
        }
        throw error;
      }
      activated = false;
      if (backup) {
        await rm(backup, { recursive: true, force: true }).catch(() => undefined);
      }
      return installed;
    } catch (error) {
      if (error instanceof BuiltinVoiceInstallError) throw error;
      if (error instanceof RuntimeInstallError) {
        throw this.#mapDownloadError(error);
      }
      throw new BuiltinVoiceInstallError(
        "INSTALL_FAILED",
        "大肥鱼音色下载或安装失败，现有音色和插件状态未被破坏。",
        { cause: error },
      );
    } finally {
      if (!activated) {
        // The staging directory is intentionally retained after a download
        // failure so verified files and .part data can be reused on retry.
        const keepForRetry =
          signal.aborted ||
          (await this.#pathExists(staging)) &&
            (await Promise.all(
              this.#assets.map((asset) =>
                this.#pathExists(join(staging, `${asset.filename}.part`)),
              ),
            )).some(Boolean);
        if (!keepForRetry && !backup && !(await this.#pathExists(paths.directory))) {
          // Preserve useful complete downloads as well; only remove a stage
          // that contains no verifiable asset or partial file.
          const hasVerified = (
            await Promise.all(
              this.#assets.map((asset) =>
                inspectRegularFile(
                  join(staging, asset.filename),
                  asset.expectedBytes,
                  asset.sha256,
                ),
              ),
            )
          ).some(Boolean);
          if (!hasVerified) {
            await rm(staging, { recursive: true, force: true }).catch(
              () => undefined,
            );
          }
        }
      }
    }
  }

  async #configuredRoot(create: boolean): Promise<string> {
    const configured = this.#voicesRoot().trim();
    if (!configured || !isAbsolute(configured)) {
      throw new BuiltinVoiceInstallError(
        "INVALID_DIRECTORY",
        "请先在设置中选择音色模型目录。",
      );
    }
    if (create) {
      try {
        return (await ensureWritableDirectory(configured)).path;
      } catch (error) {
        throw new BuiltinVoiceInstallError(
          "INVALID_DIRECTORY",
          "音色模型目录不可写或空间不足，请检查目录权限后重试。",
          { cause: error },
        );
      }
    }
    return resolve(configured);
  }

  async #assertFreeSpace(root: string): Promise<void> {
    const required = this.#assets.reduce(
      (sum, asset) => sum + asset.expectedBytes,
      INSTALL_SAFETY_MARGIN_BYTES,
    );
    let available: bigint;
    try {
      available = await this.#freeBytes(root);
    } catch (error) {
      throw new BuiltinVoiceInstallError(
        "INSUFFICIENT_SPACE",
        "无法确认音色模型目录的剩余空间。",
        { cause: error },
      );
    }
    if (available < BigInt(required)) {
      throw new BuiltinVoiceInstallError(
        "INSUFFICIENT_SPACE",
        `音色模型目录空间不足，至少需要 ${Math.ceil(required / 1024 / 1024)} MiB。`,
      );
    }
  }

  async #prepareStaging(staging: string): Promise<void> {
    try {
      const info = await lstat(staging);
      if (!info.isDirectory() || info.isSymbolicLink()) {
        throw new BuiltinVoiceInstallError(
          "INVALID_DIRECTORY",
          "大肥鱼音色暂存位置不是普通目录，已停止安装。",
        );
      }
      const allowed = new Set([
        "model.pth",
        "model.pth.part",
        "voice.index",
        "voice.index.part",
        MANIFEST_FILE,
      ]);
      const entries = await readdir(staging);
      if (entries.some((entry) => !allowed.has(entry))) {
        await rm(staging, { recursive: true, force: true });
      } else {
        await rm(join(staging, MANIFEST_FILE), { force: true });
      }
    } catch (error) {
      if (
        error instanceof BuiltinVoiceInstallError ||
        (error as NodeJS.ErrnoException)?.code !== "ENOENT"
      ) {
        throw error;
      }
    }
    await mkdir(staging, { recursive: true, mode: 0o700 });
    const info = await lstat(staging);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new BuiltinVoiceInstallError(
        "INVALID_DIRECTORY",
        "大肥鱼音色暂存位置不是普通目录，已停止安装。",
      );
    }
  }

  async #downloadAsset(
    asset: BuiltinDfyAssetDefinition,
    destination: string,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      await downloadPinnedFile({
        definition: asset,
        destination,
        fetchImpl: this.#fetch,
        signal,
        ...(this.#idleTimeoutMs === undefined
          ? {}
          : { idleTimeoutMs: this.#idleTimeoutMs }),
      });
    } catch (error) {
      if (error instanceof RuntimeInstallError) {
        throw this.#mapDownloadError(error);
      }
      if (signal.aborted) throw cancelled();
      throw error;
    }
  }

  #mapDownloadError(error: RuntimeInstallError): BuiltinVoiceInstallError {
    if (error.code === "CANCELLED") return cancelled();
    if (error.code === "CHECKSUM_MISMATCH") {
      return new BuiltinVoiceInstallError(
        "CHECKSUM_MISMATCH",
        "大肥鱼音色文件 SHA-256 与固定清单不一致，已删除无效文件且未安装。",
      );
    }
    if (error.code === "DOWNLOAD_LIMIT") {
      return new BuiltinVoiceInstallError(
        "DOWNLOAD_LIMIT",
        "大肥鱼音色文件超过固定大小上限，已终止下载且未安装。",
      );
    }
    const message =
      /HTTP \d+/.test(error.message)
        ? `大肥鱼音色下载服务器${error.message.replace(/^下载服务器/, "")}`
        : "下载大肥鱼音色失败，请检查网络连接后重试。";
    return new BuiltinVoiceInstallError("DOWNLOAD_FAILED", message, {
      retryable: error.retryable,
      cause: error,
    });
  }

  async #installedRecordIsValid(record: VoiceRecord): Promise<boolean> {
    if (
      record.status !== "ready" ||
      typeof record.storageRoot !== "string" ||
      typeof record.modelPath !== "string" ||
      typeof record.indexPath !== "string"
    ) {
      return false;
    }
    const paths = resolveBuiltinDfyPaths(record.storageRoot);
    if (
      paths.storageRoot !== resolve(record.storageRoot) ||
      resolve(record.modelPath) !== paths.modelPath ||
      resolve(record.indexPath) !== paths.indexPath
    ) {
      return false;
    }
    return this.#verifyManagedDirectory(paths.directory);
  }

  async #verifyManagedDirectory(directory: string): Promise<boolean> {
    try {
      const info = await lstat(directory);
      if (!info.isDirectory() || info.isSymbolicLink()) return false;
      const manifestPath = join(directory, MANIFEST_FILE);
      const manifestInfo = await lstat(manifestPath);
      if (
        !manifestInfo.isFile() ||
        manifestInfo.isSymbolicLink() ||
        manifestInfo.size <= 0 ||
        manifestInfo.size > MAX_MANIFEST_BYTES
      ) {
        return false;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(await readFile(manifestPath, "utf8"));
      } catch {
        return false;
      }
      if (!manifestMatches(raw, this.#assets)) return false;
      for (const asset of this.#assets) {
        if (
          !(await inspectRegularFile(
            join(directory, asset.filename),
            asset.expectedBytes,
            asset.sha256,
          ))
        ) {
          return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  async #isManagedDirectory(directory: string): Promise<boolean> {
    try {
      const info = await lstat(directory);
      if (!info.isDirectory() || info.isSymbolicLink()) return false;
      const manifestPath = join(directory, MANIFEST_FILE);
      const manifestInfo = await lstat(manifestPath);
      if (
        !manifestInfo.isFile() ||
        manifestInfo.isSymbolicLink() ||
        manifestInfo.size <= 0 ||
        manifestInfo.size > MAX_MANIFEST_BYTES
      ) {
        return false;
      }
      const raw = JSON.parse(await readFile(manifestPath, "utf8"));
      return manifestMatches(raw, this.#assets);
    } catch {
      return false;
    }
  }

  async #persistInstalled(
    root: string | undefined,
    makeDefault: boolean,
  ): Promise<VoiceRecord> {
    const requestedRoot = root;
    try {
      return await this.#repo.update((state) => {
        const current = builtinRecord(state);
        let savedRoot: string;
        if (requestedRoot) {
          savedRoot = requestedRoot;
        } else {
          if (
            current.status !== "ready" ||
            typeof current.storageRoot !== "string"
          ) {
            throw new BuiltinVoiceInstallError(
              "INSTALL_FAILED",
              "大肥鱼音色安装目录已失效，请重新下载安装。",
            );
          }
          savedRoot = resolve(current.storageRoot);
        }
        const now = this.#now().toISOString();
        const installed = builtinDfyVoice(current.createdAt, {
          storageRoot: savedRoot,
          externalMountId: current.externalMountId,
          externalMountConfigId: current.externalMountConfigId,
        });
        installed.updatedAt = now;
        replaceBuiltinRecord(state, installed);
        if (makeDefault) state.settings.defaultVoiceId = installed.id;
        return installed;
      });
    } catch (error) {
      if (error instanceof BuiltinVoiceInstallError) throw error;
      throw new BuiltinVoiceInstallError(
        "INSTALL_FAILED",
        "音色文件已就绪，但插件状态保存失败；现有安装已回滚。",
        { cause: error },
      );
    }
  }

  async #persistMissing(): Promise<VoiceRecord> {
    try {
      return await this.#repo.update((state) => {
        const current = builtinRecord(state);
        const missing = builtinDfyVoice(current.createdAt, {
          externalMountId: current.externalMountId,
          externalMountConfigId: current.externalMountConfigId,
        });
        missing.updatedAt = this.#now().toISOString();
        replaceBuiltinRecord(state, missing);
        return missing;
      });
    } catch (error) {
      if (error instanceof BuiltinVoiceInstallError) throw error;
      throw new BuiltinVoiceInstallError(
        "INSTALL_FAILED",
        "无法保存大肥鱼音色的缺失状态。",
        { cause: error },
      );
    }
  }

  #newId(): string {
    const id = this.#idFactory();
    if (!SAFE_WORK_ID.test(id)) {
      throw new BuiltinVoiceInstallError(
        "INSTALL_FAILED",
        "无法创建安全的安装暂存标识。",
      );
    }
    return id;
  }

  async #pathExists(path: string): Promise<boolean> {
    try {
      await lstat(path);
      return true;
    } catch {
      return false;
    }
  }
}

function builtinRecord(state: StateRoot): VoiceRecord {
  const record = state.voices.find(
    (voice) => voice.id === BUILTIN_DFY_VOICE_ID,
  );
  if (!record) {
    throw new BuiltinVoiceInstallError(
      "INSTALL_FAILED",
      "插件状态中缺少大肥鱼音色记录。",
    );
  }
  return record;
}

function replaceBuiltinRecord(state: StateRoot, record: VoiceRecord): void {
  const index = state.voices.findIndex(
    (voice) => voice.id === BUILTIN_DFY_VOICE_ID,
  );
  if (index < 0) {
    state.voices.unshift(record);
  } else {
    state.voices[index] = record;
  }
}

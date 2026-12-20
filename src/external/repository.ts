/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { createHash, randomUUID } from "node:crypto";
import type { ConfigAccess } from "../core/store.ts";
import { ExternalEngineError } from "./errors.ts";
import {
  EXTERNAL_ENGINE_CONFIG_FILE,
  type ExternalEngineConfig,
  type ValidatedExternalEngineUrl,
  type HttpsUpgradeInput,
} from "./types.ts";
import { isLanAllowedAddress, parseExternalEngineOrigin, validateExternalEngineUrl } from "./url.ts";

type StoredExternalEngineConfig = {
  version: 1;
  id: string;
  url: string;
  token: string | null;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validateToken(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") throw new ExternalEngineError("config_invalid");
  const token = raw.trim();
  if (
    !token ||
    token.length > 4096 ||
    /[\u0000-\u0020\u007f]/.test(token)
  ) {
    throw new ExternalEngineError("config_invalid");
  }
  return token;
}

function derivedId(endpoint: ValidatedExternalEngineUrl): string {
  return createHash("sha256")
    .update(`whale-song-external:v1:${endpoint.url}`)
    .digest("hex")
    .slice(0, 32);
}

function validateConfigId(value: unknown, endpoint: ValidatedExternalEngineUrl): string {
  if (value === undefined) return derivedId(endpoint);
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{8,80}$/.test(value)) {
    throw new ExternalEngineError("config_invalid");
  }
  return value;
}

function parseStored(raw: unknown, inspectOnly = false): ExternalEngineConfig | null {
  if (!isObject(raw)) {
    throw new ExternalEngineError("config_invalid");
  }
  if (Object.keys(raw).length === 0) return null;
  for (const key of Object.keys(raw)) {
    if (!["version", "id", "url", "token"].includes(key)) {
      throw new ExternalEngineError("config_invalid");
    }
  }
  if (raw.version !== undefined && raw.version !== 1) {
    throw new ExternalEngineError("config_invalid");
  }
  if (typeof raw.url !== "string") throw new ExternalEngineError("config_invalid");
  if (!("token" in raw)) throw new ExternalEngineError("config_invalid");
  let endpoint: ValidatedExternalEngineUrl;
  try {
    endpoint = inspectOnly ? parseExternalEngineOrigin(raw.url) : validateExternalEngineUrl(raw.url);
  } catch {
    throw new ExternalEngineError("config_invalid");
  }
  if (endpoint.url !== raw.url) {
    throw new ExternalEngineError("config_invalid");
  }
  return {
    version: 1,
    id: validateConfigId(raw.id, endpoint),
    url: endpoint.url,
    token: validateToken(raw.token),
  };
}

/**
 * Durable storage for external-engine settings. Credentials intentionally live
 * in their own host config document and never enter the plugin's public state.
 */
export class ExternalEngineConfigRepository {
  readonly #access: ConfigAccess;
  readonly #file: string;
  #tail: Promise<unknown> = Promise.resolve();

  constructor(
    access: ConfigAccess,
    file = EXTERNAL_ENGINE_CONFIG_FILE,
  ) {
    this.#access = access;
    this.#file = file;
  }

  async #readStored(inspectOnly = false): Promise<ExternalEngineConfig | null> {
    let raw: unknown;
    try {
      raw = await this.#access.read<unknown>(this.#file);
    } catch {
      throw new ExternalEngineError("config_invalid");
    }
    return parseStored(raw, inspectOnly);
  }

  async read(): Promise<ExternalEngineConfig | null> {
    return this.#serial(() => this.#readStored());
  }

  // Includes canonical legacy HTTP origins. The inspection path validates
  // the current address policy before it makes any request.
  async readForInspection(): Promise<ExternalEngineConfig | null> {
    return this.#serial(() => this.#readStored(true));
  }

  async upgradeToHttps(
    input: HttpsUpgradeInput,
    verify: (candidate: ExternalEngineConfig) => Promise<void>,
  ): Promise<void> {
    return this.#serial(async () => {
      const previous = await this.#readStored(true);
      if (!previous || previous.url !== input.sourceUrl) throw new ExternalEngineError("upgrade_invalid");
      const old = parseExternalEngineOrigin(previous.url);
      const target = validateExternalEngineUrl(input.url);
      if (
        old.protocol !== "http:" || target.protocol !== "https:" ||
        old.hostname !== target.hostname || isLanAllowedAddress(old.hostname)
      ) {
        throw new ExternalEngineError("upgrade_invalid");
      }
      // Keep the job binding, never forward a stored token to a different port.
      const candidate = { ...previous, url: target.url, token: validateToken(input.token) };
      await verify(candidate);
      try {
        await this.#access.save(this.#file, candidate);
      } catch {
        throw new ExternalEngineError("config_invalid");
      }
    });
  }

  async save(input: {
    url: string;
    token?: string;
    clearToken?: boolean;
  }): Promise<ExternalEngineConfig> {
    return this.#serial(async () => {
      if (!isObject(input)) throw new ExternalEngineError("url_invalid");
      if (input.clearToken !== undefined && typeof input.clearToken !== "boolean") {
        throw new ExternalEngineError("config_invalid");
      }
      if (input.clearToken === true && input.token !== undefined) {
        throw new ExternalEngineError("config_invalid");
      }
      let endpoint: ValidatedExternalEngineUrl;
      try {
        endpoint = validateExternalEngineUrl(input.url);
      } catch {
        throw new ExternalEngineError("url_invalid");
      }

      let currentRaw: unknown;
      try {
        currentRaw = await this.#access.read<unknown>(this.#file);
      } catch {
        throw new ExternalEngineError("config_invalid");
      }
      let current: ExternalEngineConfig | null;
      try {
        current = parseStored(currentRaw);
      } catch {
        // A damaged prior document cannot safely preserve an unknown token.
        current = null;
      }

      const sameUrl = current?.url === endpoint.url;
      const id = sameUrl && current ? current.id : randomUUID();
      let token: string | null;
      if (input.clearToken === true) {
        token = null;
      } else if (input.token !== undefined) {
        try {
          token = validateToken(input.token);
        } catch {
          throw new ExternalEngineError("config_invalid");
        }
        if (!token) throw new ExternalEngineError("config_invalid");
      } else {
        token = sameUrl ? current?.token ?? null : null;
      }

      const stored: StoredExternalEngineConfig = {
        version: 1,
        id,
        url: endpoint.url,
        token,
      };
      try {
        await this.#access.save(this.#file, stored);
      } catch {
        throw new ExternalEngineError("config_invalid");
      }
      return structuredClone(stored);
    });
  }

  async clear(): Promise<void> {
    return this.#serial(async () => {
      try {
        await this.#access.save(this.#file, {});
      } catch {
        throw new ExternalEngineError("config_invalid");
      }
    });
  }

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#tail.then(work, work);
    this.#tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

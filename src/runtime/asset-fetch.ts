/*! Copyright (c) 2026 Whale Song contributors. SPDX-License-Identifier: AGPL-3.0-only */
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import { networkAgent } from "../sources/network-policy.ts";
import { resolvePublicTarget, systemDns, type ResolvedTarget } from "../sources/pinned-https.ts";

/** Fetch only the HTTPS GET form used by the pinned installer, one hop at a time.
 * DNS, proxy policy, and TLS checks apply before a byte can be returned. The
 * caller continues to enforce its fixed HTTPS origin list, size, range and hash.
 */
export function createPinnedAssetFetch(
  resolveTarget: (url: URL, signal?: AbortSignal) => Promise<ResolvedTarget> =
    (url, signal) => resolvePublicTarget(url, systemDns, signal),
): typeof fetch {
  return async (input, init) => {
    // Only the restricted form actually used by the bundled installer is needed.
    // Never make this a general fetch replacement or follow a Location implicitly.
    if (input instanceof Request || (init?.method && init.method !== "GET") ||
      init?.redirect !== "manual" || init.body != null) throw new Error("不支持的组件下载请求。");
    const url = new URL(input);
    const signal = init.signal ?? undefined;
    signal?.throwIfAborted();
    if (url.protocol !== "https:" || url.username || url.password || url.hash) {
      throw new Error("组件下载地址无效。");
    }
    const target = await resolveTarget(url, signal);
    const headers = new Headers(init.headers);
    // Range is the only user-supplied request header used by the installer.
    // Never propagate an arbitrary header or allow Host to override TLS origin.
    const range = headers.get("range");
    const agent = await networkAgent(url, signal);
    if (signal?.aborted) { agent.destroy(); signal.throwIfAborted(); }
    return await new Promise<Response>((resolve, reject) => {
      let request: ReturnType<typeof httpsRequest>;
      let headReceived = false;
      let headerTimer: NodeJS.Timeout | undefined;
      const clearHeaderTimer = () => { if (headerTimer) clearTimeout(headerTimer); };
      const failed = () => signal?.aborted
        ? new DOMException("组件下载已取消。", "AbortError")
        : new Error("无法通过宿主网络设置下载组件。");
      try {
        request = httpsRequest({
          protocol: "https:", hostname: url.hostname, family: target.family,
          lookup: (_hostname, _options, callback) => callback(null, target.address, target.family),
          port: url.port ? Number(url.port) : 443,
          path: url.pathname + url.search, method: "GET", agent, signal,
          headers: {
            Host: url.host,
            Connection: "close",
            "User-Agent": "WhaleSong/0.4.30 (+https://github.com/xueheyezi/whalelife-plugin-whale-song)",
            "Accept-Encoding": "identity",
            ...(range ? { Range: range } : {}),
          },
        }, (incoming) => {
          clearHeaderTimer();
          try {
            const status = incoming.statusCode ?? 0;
            const responseHeaders = new Headers();
            for (const [name, value] of Object.entries(incoming.headers)) {
              if (value === undefined) continue;
              for (const entry of Array.isArray(value) ? value : [value]) responseHeaders.append(name, entry);
            }
            // Preserve size limits and range accounting for multi-GB models.
            // Explicitly reject encoded bodies instead of silently changing bytes.
            const encoding = responseHeaders.get("content-encoding");
            if (status < 200 || status > 599 || (encoding && !/^identity$/i.test(encoding.trim()))) throw failed();
            incoming.once("end", () => agent.destroy());
            incoming.once("close", () => agent.destroy());
            // Readable.toWeb defaults to a chunk-count queue unless `size` is
            // supplied. Use a byte budget to keep memory bounded regardless of
            // response size and file-writing speed.
            const body = [204,205,304].includes(status) ? null : Readable.toWeb(incoming, {
              strategy: { highWaterMark: 64 * 1024, size: (chunk: Uint8Array) => chunk.byteLength },
            }) as ReadableStream<Uint8Array>;
            if (!body) incoming.resume();
            const response = new Response(body, { status, headers: responseHeaders });
            headReceived = true;
            // The pinned installer owns the redirect allowlist. Response.url is
            // intentionally not used: URL identity remains in the caller.
            resolve(response);
          } catch { incoming.destroy(); agent.destroy(); reject(failed()); }
        });
      } catch { agent.destroy(); reject(failed()); return; }
      // Bound time through CONNECT/TLS/headers even before a socket is assigned.
      // The installer keeps its own streaming body idle-timeout/cancellation.
      headerTimer = setTimeout(() => { if (!headReceived) request.destroy(failed()); }, 60000);
      headerTimer.unref();
      request.on("error", () => { clearHeaderTimer(); agent.destroy(); if (!headReceived) reject(failed()); });
      request.once("close", () => { clearHeaderTimer(); if (!headReceived) { agent.destroy(); reject(failed()); } });
      request.end();
    });
  };
}

export const fetchPinnedAsset = createPinnedAssetFetch();

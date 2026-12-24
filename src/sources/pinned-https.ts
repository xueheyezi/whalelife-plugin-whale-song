/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { request as httpsRequest } from "node:https";
import { networkAgentForProxy, resolveNetworkProxy } from "./network-policy.ts";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { SourceError, abortError } from "./types.ts";

export type DnsAnswer = { address: string; family: number };
export type DnsResolver = (hostname: string, signal?: AbortSignal) => Promise<readonly DnsAnswer[]>;

export type HttpPurpose = "bootstrap" | "search" | "download" | "lyrics";
export type ResolvedTarget = {
  url: URL;
  address: string;
  family: 4 | 6;
};

export type SafeHttpRequest = {
  target: ResolvedTarget;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  timeoutMs: number;
  maxBytes: number;
  purpose: HttpPurpose;
};

export type SafeHttpResponse = {
  status: number;
  headers: Record<string, string | string[]>;
  body: Uint8Array;
};

export type SafeTransport = (request: SafeHttpRequest) => Promise<SafeHttpResponse>;

const blocked = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blocked.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96],
  ["100::", 64],
  ["2001:2::", 48],
  ["2001:db8::", 32],
  ["2001:10::", 28],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
] as const) {
  blocked.addSubnet(network, prefix, "ipv6");
}

function normaliseMappedIpv4(address: string): string | null {
  const zoneFree = address.split("%")[0].toLowerCase();
  const dotted = zoneFree.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return dotted[1];
  const halves = zoneFree.split("::");
  if (halves.length !== 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  const groups = [...left, ...Array(missing).fill("0"), ...right].map((part) =>
    /^[0-9a-f]{1,4}$/.test(part) ? Number.parseInt(part, 16) : -1,
  );
  if (groups.length !== 8 || groups.some((part) => part < 0)) return null;
  if (!groups.slice(0, 5).every((part) => part === 0) || groups[5] !== 0xffff) return null;
  const hi = groups[6];
  const lo = groups[7];
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/** Rejects loopback, private, link-local, documentation, multicast and unspecified addresses. */
export function isPublicIpAddress(address: string): boolean {
  const mapped = normaliseMappedIpv4(address);
  const candidate = mapped ?? address.split("%")[0];
  const version = isIP(candidate);
  if (version === 4) return !blocked.check(candidate, "ipv4");
  if (version === 6) return !blocked.check(candidate, "ipv6");
  return false;
}

export function assertSafeHttpsUrl(value: string | URL): URL {
  let url: URL;
  try {
    url = value instanceof URL ? new URL(value.href) : new URL(value);
  } catch {
    throw new SourceError("unsafe_url", "网站地址格式不正确。");
  }
  if (url.protocol !== "https:") {
    throw new SourceError("unsafe_url", "只允许访问 HTTPS 网站。");
  }
  if (url.username || url.password || url.hash || (url.port && url.port !== "443")) {
    throw new SourceError("unsafe_url", "下载地址不能包含账号、密码、片段或自定义端口。");
  }
  return url;
}

export async function resolvePublicTarget(
  value: string | URL,
  resolve: DnsResolver,
  signal?: AbortSignal,
): Promise<ResolvedTarget> {
  const url = assertSafeHttpsUrl(value);
  let answers: readonly DnsAnswer[];
  try {
    answers = await resolve(url.hostname, signal);
  } catch (error) {
    if (signal?.aborted) throw abortError(signal);
    if (error instanceof SourceError) throw error;
    throw new SourceError("network", `无法解析网站地址 ${url.hostname}。`, {
      retryable: true,
      cause: error,
    });
  }
  if (!answers.length || answers.some((answer) => !answer || (answer.family !== 4 && answer.family !== 6) || !isPublicIpAddress(answer.address))) {
    throw new SourceError("unsafe_url", "目标网站解析到了本机、私有网络或保留地址，已阻止访问。");
  }
  const first = answers[0];
  return { url, address: first.address, family: first.family as 4 | 6 };
}

function headerValues(
  headers: Record<string, string | string[] | undefined>,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) out[key.toLowerCase()] = value;
  }
  return out;
}

/**
 * Default transport. It connects to the already-validated IP and uses the
 * original hostname only for SNI/Host, eliminating a second DNS lookup.
 */
/** The only non-public exception is an exact operator-pinned TLS IPv4 loopback origin. */
export function trustedOpenSubsonicLoopback(value = process.env.WHALE_SONG_OPENSUBSONIC_LOOPBACK_ORIGIN): string | undefined {
  if (!value || !/^https:\/\/127\.0\.0\.1:[1-9]\d{3,4}$/.test(value)) return;
  try { const u=new URL(value); if (u.origin===value && Number(u.port)>=1024) return value; } catch {}
}

export const systemDns: DnsResolver = async (host, signal) => {
  signal?.throwIfAborted();
  const answers=await lookup(host,{all:true,verbatim:true});
  signal?.throwIfAborted();
  return answers;
};

const RETRYABLE_TRANSPORT_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
]);

function transportErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return;
  const code = error.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,64}$/.test(code) ? code : undefined;
}

function isRetryableTransportError(error: unknown): boolean {
  const code = transportErrorCode(error);
  return Boolean(code && RETRYABLE_TRANSPORT_CODES.has(code));
}

function retryDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal));
      return;
    }
    const finish = () => {
      signal?.removeEventListener("abort", abort);
      resolve();
    };
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(abortError(signal));
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export function createPinnedHttpsTransport(trustedLoopback?: string): SafeTransport {
  return async (input) => {
    const { target } = input;
    const explicitlyTrusted = trustedOpenSubsonicLoopback(trustedLoopback ?? "") === target.url.origin &&
      target.url.hostname === "127.0.0.1" && target.address === "127.0.0.1" && target.family === 4;
    if (target.url.protocol !== "https:" || target.url.username || target.url.password ||
        (!explicitlyTrusted && (Boolean(target.url.port) || !isPublicIpAddress(target.address)))) {
      throw new SourceError("unsafe_url", "连接目标没有通过公网地址校验。");
    }
    input.signal?.throwIfAborted();
    const proxy = await resolveNetworkProxy(target.url, input.signal);
    const deadline = Date.now() + input.timeoutMs;
    const retryAllowed = input.method === "GET" &&
      ["bootstrap", "search", "lyrics"].includes(input.purpose);
    let attempted = false;
    for (;;) {
      if (input.signal?.aborted) throw abortError(input.signal);
      try {
        const agent = networkAgentForProxy(target.url, proxy);
        return await new Promise<SafeHttpResponse>((resolvePromise, reject) => {
          let settled = false;
          const finish = (error: unknown, response?: SafeHttpResponse) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            input.signal?.removeEventListener("abort", onAbort);
            if (error) reject(error);
            else resolvePromise(response!);
          };
          const req = httpsRequest(
            {
              protocol: "https:", agent,
              // With a proxy, Node's proxyEnv issues CONNECT <hostname>:443 and never
              // calls lookup. Without a proxy, this pinned lookup prevents a second
              // DNS query while keeping SNI and certificate checks on the domain.
              hostname: target.url.hostname,
              family: target.family,
              lookup: (_hostname, _options, callback) => callback(null, target.address, target.family),
              port: explicitlyTrusted ? Number(target.url.port) : 443,
              path: `${target.url.pathname}${target.url.search}`,
              method: input.method,
              headers: {
                ...input.headers,
                Host: target.url.host,
                "Accept-Encoding": "identity",
                Connection: "close",
              },
            },
            (res) => {
              if (res.statusCode !== 200) {
                const early={status:res.statusCode ?? 0,headers:headerValues(res.headers),body:new Uint8Array()};
                finish(null,early);
                res.destroy();
                return;
              }
              const chunks: Buffer[] = [];
              let bytes = 0;
              res.on("data", (chunk: Buffer) => {
                bytes += chunk.byteLength;
                if (bytes > input.maxBytes) {
                  res.destroy(new SourceError("file_size", "网站响应超过允许的大小。"));
                  return;
                }
                chunks.push(chunk);
              });
              res.on("error", (error) => finish(error));
              res.on("end", () =>
                finish(null, {
                  status: res.statusCode ?? 0,
                  headers: headerValues(res.headers),
                  body: Buffer.concat(chunks),
                }),
              );
            },
          );
          const onAbort = () => {
            req.destroy(abortError(input.signal));
          };
          const timer = setTimeout(() => {
            req.destroy(new SourceError("network", "网站请求超时。", { retryable: true }));
          }, Math.max(1, deadline - Date.now()));
          input.signal?.addEventListener("abort", onAbort, { once: true });
          req.once("close",()=>agent.destroy());
          req.on("error", (error) => finish(error));
          if (input.body !== undefined) req.write(input.body);
          req.end();
        });
      } catch (error) {
        if (input.signal?.aborted) throw abortError(input.signal);
        if (error instanceof SourceError) throw error;
        const code = transportErrorCode(error) ?? "unknown";
        const remaining = deadline - Date.now();
        if (!attempted && retryAllowed && remaining > 300 && isRetryableTransportError(error)) {
          attempted = true;
          console.warn(`[网络] 网站连接中断（${code}），正在经同一代理重试一次。`);
          await retryDelay(300, input.signal);
          continue;
        }
        if (remaining <= 0) throw new SourceError("network", "网站请求超时。", { retryable: true, cause: error });
        console.warn(`[网络] 网站连接失败（${code}）。`);
        const message = attempted && code === "ECONNRESET"
          ? "网站连接被重置（ECONNRESET），重试一次后仍然断开。请稍后再试。"
          : "连接网站失败。";
        throw new SourceError("network", message, { retryable: true, cause: error });
      }
    }
  };
}


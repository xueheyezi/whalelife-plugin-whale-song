/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { ExternalEngineError } from "./errors.ts";
import type { ValidatedExternalEngineUrl } from "./types.ts";

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type AddressLookup = (
  hostname: string,
) => Promise<readonly ResolvedAddress[]>;

const DEFAULT_LOOKUP: AddressLookup = async (hostname) => {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((record) => ({
    address: record.address,
    family: record.family === 6 ? 6 : 4,
  }));
};

function stripBrackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
}

function normalizeHostname(hostname: string): string {
  return stripBrackets(hostname).toLowerCase().replace(/\.$/, "");
}

function parseIpv4(address: string): number[] | null {
  if (isIP(address) !== 4) return null;
  const parts = address.split(".").map(Number);
  if (
    parts.length !== 4 ||
    parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return null;
  }
  return parts;
}

function parseIpv6(address: string): number[] | null {
  let value = address.toLowerCase();
  if (isIP(value) !== 6) return null;
  value = value.split("%")[0]!;
  const mappedV4 = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(value);
  if (mappedV4) {
    const octets = parseIpv4(mappedV4[2]!);
    if (!octets) return null;
    value =
      mappedV4[1] +
      (((octets[0]! << 8) | octets[1]!) >>> 0).toString(16) +
      ":" +
      (((octets[2]! << 8) | octets[3]!) >>> 0).toString(16);
  }
  const sides = value.split("::");
  if (sides.length > 2) return null;
  const left = sides[0] ? sides[0].split(":") : [];
  const right = sides.length === 2 && sides[1] ? sides[1].split(":") : [];
  if (sides.length === 1 && left.length !== 8) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 0 || (sides.length === 2 && missing < 1)) return null;
  const full = [
    ...left,
    ...Array.from({ length: missing }, () => "0"),
    ...right,
  ];
  if (
    full.length !== 8 ||
    full.some((part) => !/^[0-9a-f]{1,4}$/.test(part))
  ) {
    return null;
  }
  return full.map((part) => Number.parseInt(part, 16));
}

function ipv6Number(parts: readonly number[]): bigint {
  return parts.reduce((value, part) => (value << 16n) | BigInt(part), 0n);
}

function ipv6InPrefix(parts: readonly number[], network: string, bits: number): boolean {
  const target = parseIpv6(network);
  if (!target) return false;
  const shift = BigInt(128 - bits);
  return ipv6Number(parts) >> shift === ipv6Number(target) >> shift;
}

function blockedIpv4(parts: readonly number[]): boolean {
  const [a, b, c] = parts;
  return (
    a === 0 || // "this network"
    a === 10 ||
    a === 100 && b! >= 64 && b! <= 127 || // CGNAT
    a === 127 ||
    a === 169 && b === 254 ||
    a === 172 && b! >= 16 && b! <= 31 ||
    a === 192 && b === 0 && c === 0 ||
    a === 192 && b === 0 && c === 2 ||
    a === 192 && b === 31 && c === 196 ||
    a === 192 && b === 52 && c === 193 ||
    a === 192 && b === 88 && c === 99 ||
    a === 192 && b === 175 && c === 48 ||
    a === 192 && b === 168 ||
    a === 198 && (b === 18 || b === 19) ||
    a === 198 && b === 51 && c === 100 ||
    a === 203 && b === 0 && c === 113 ||
    a! >= 224
  );
}

function blockedIpv6(parts: readonly number[]): boolean {
  // Reject the entire deprecated IPv4-compatible ::/96 range, including the
  // unspecified and loopback spellings. Some OS stacks route ::a.b.c.d
  // through IPv4 even though a literal parse would not look like IPv4.
  if (parts.slice(0, 6).every((part) => part === 0)) return true;
  if (parts.slice(0, 5).every((part) => part === 0) && parts[5] === 0xffff) {
    return true; // IPv4-mapped
  }
  if (parts.slice(0, 4).every((part) => part === 0) && parts[4] === 0xffff) {
    return true; // alternate IPv4-mapped spelling
  }
  for (const [network, bits] of [
    ["64:ff9b::", 96],
    ["64:ff9b:1::", 48],
    ["100::", 64],
    ["2001::", 32], // Teredo
    ["2001:2::", 48],
    ["2001:10::", 28],
    ["2001:db8::", 32],
    ["2002::", 16],
    ["3fff::", 20],
    ["fc00::", 7],
    ["fe80::", 10],
    ["fec0::", 10],
    ["ff00::", 8],
  ] as const) {
    if (ipv6InPrefix(parts, network, bits)) return true;
  }
  return false;
}

export function isBlockedExternalAddress(address: string): boolean {
  const cleaned = stripBrackets(address).split("%")[0]!;
  const v4 = parseIpv4(cleaned);
  if (v4) return blockedIpv4(v4);
  const v6 = parseIpv6(cleaned);
  if (v6) return blockedIpv6(v6);
  return true;
}

export function isLoopbackExternalAddress(address: string): boolean {
  const cleaned = stripBrackets(address).split("%")[0]!;
  return cleaned === "127.0.0.1" || cleaned === "::1";
}

// Only RFC 1918 and IPv6 ULA networks qualify for private LAN access.
export function isPrivateLanAddress(address: string): boolean {
  const cleaned = stripBrackets(address).split("%")[0]!;
  const v4 = parseIpv4(cleaned);
  if (v4) {
    const [a, b] = v4 as [number, number, number, number];
    return (
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  const v6 = parseIpv6(cleaned);
  if (v6) {
    return ipv6InPrefix(v6, "fc00::", 7);
  }
  return false;
}

export function isLanAllowedAddress(address: string): boolean {
  return isLoopbackExternalAddress(address) || isPrivateLanAddress(address);
}

function assertEngineAddress(protocol: string, hostname: string, address: string): void {
  const literal = isIP(hostname) !== 0;
  let allowed: boolean;
  if (protocol === "http:") {
    // A named Docker service may resolve to a LAN address, never to the host itself.
    allowed = literal ? isLanAllowedAddress(address)
      : hostname === "localhost" ? isLoopbackExternalAddress(address)
      : isPrivateLanAddress(address);
  } else {
    // Allow an explicitly entered LAN IP with TLS, but never let a remote
    // HTTPS name silently resolve to a private destination.
    allowed = !isBlockedExternalAddress(address) || (literal && isPrivateLanAddress(address));
  }
  if (!isIP(address) || !allowed) throw new ExternalEngineError("address_blocked");
}

// Parsing is also used to identify a legacy origin for migration. Never connect
// using this result without applying validateExternalEngineUrl first.
export function parseExternalEngineOrigin(raw: unknown): ValidatedExternalEngineUrl {
  if (
    typeof raw !== "string" ||
    !raw ||
    raw.length > 2048 ||
    /[\u0000-\u0020\u007f]/.test(raw) ||
    raw.includes("?") ||
    raw.includes("#")
  ) {
    throw new ExternalEngineError("url_invalid");
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ExternalEngineError("url_invalid");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new ExternalEngineError("url_invalid");
  }
  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    throw new ExternalEngineError("url_invalid");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ExternalEngineError("url_invalid");
  }
  const hostname = normalizeHostname(parsed.hostname);
  if (!hostname || hostname.includes("%")) {
    throw new ExternalEngineError("url_invalid");
  }
  if (hostname.endsWith(".localhost") || (hostname === "localhost" && parsed.protocol !== "http:")) {
    throw new ExternalEngineError("address_blocked");
  }
  const defaultPort = parsed.protocol === "https:" ? 443 : 80;
  const port = parsed.port ? Number(parsed.port) : defaultPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ExternalEngineError("url_invalid");
  }
  const mode: ValidatedExternalEngineUrl["mode"] =
    parsed.protocol === "https:" ? "remote-https" : "local-docker";
  const authorityHost = isIP(hostname) === 6 ? `[${hostname}]` : hostname;
  const authority = port === defaultPort ? authorityHost : `${authorityHost}:${port}`;
  const url = `${parsed.protocol}//${authority}`;
  return {
    url,
    mode,
    protocol: parsed.protocol,
    hostname,
    port,
    authority,
    socketHost: hostname,
    isIpLiteral: Boolean(isIP(hostname)),
  };
}

export function validateExternalEngineUrl(raw: unknown): ValidatedExternalEngineUrl {
  const endpoint = parseExternalEngineOrigin(raw);
  if (endpoint.isIpLiteral) assertEngineAddress(endpoint.protocol, endpoint.hostname, endpoint.hostname);
  return endpoint;
}

export async function resolveExternalEngineAddress(
  endpoint: ValidatedExternalEngineUrl,
  resolver: AddressLookup = DEFAULT_LOOKUP,
): Promise<ResolvedAddress> {
  if (endpoint.isIpLiteral) {
    assertEngineAddress(endpoint.protocol, endpoint.hostname, endpoint.hostname);
    const literalFamily = isIP(endpoint.hostname);
    return {
      address: endpoint.hostname,
      family: literalFamily === 6 ? 6 : 4,
    };
  }

  let records: readonly ResolvedAddress[];
  try {
    records = await resolver(endpoint.hostname);
  } catch {
    throw new ExternalEngineError("network");
  }
  if (!records.length) throw new ExternalEngineError("network");
  for (const record of records) {
    assertEngineAddress(endpoint.protocol, endpoint.hostname, record.address);
  }
  const selected = [...records].sort((left, right) => left.family - right.family)[0]!;
  return { address: selected.address, family: isIP(selected.address) === 6 ? 6 : 4 };
}

export function safeDisplayUrl(endpoint: ValidatedExternalEngineUrl): string {
  return endpoint.url;
}

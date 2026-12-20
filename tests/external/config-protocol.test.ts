/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import assert from "node:assert/strict";
import test from "node:test";
import { MemoryConfigAccess, StateRepository } from "../../src/core/store.ts";
import { ExternalEngineError } from "../../src/external/errors.ts";
import {
  artifactFromResponseHeaders,
  parseExternalHealth,
  parseExternalJobId,
  parseExternalJobStatus,
} from "../../src/external/protocol.ts";
import { ExternalEngineConfigRepository } from "../../src/external/repository.ts";
import { EXTERNAL_ENGINE_PROTOCOL } from "../../src/external/types.ts";
import {
  isBlockedExternalAddress,
  isLoopbackExternalAddress,
  resolveExternalEngineAddress,
  validateExternalEngineUrl,
} from "../../src/external/url.ts";

test("engine origins require TLS for public IPs and accept explicit LAN addresses", () => {
  const valid: Array<[string, string, "local-docker" | "remote-https", number]> = [
    ["http://127.0.0.1:8787/", "http://127.0.0.1:8787", "local-docker", 8787],
    ["http://localhost:8787", "http://localhost:8787", "local-docker", 8787],
    ["http://[::1]:8787/", "http://[::1]:8787", "local-docker", 8787],
    ["http://192.168.1.11:9880", "http://192.168.1.11:9880", "local-docker", 9880],
    ["http://whale-song-engine:9880", "http://whale-song-engine:9880", "local-docker", 9880],
    ["http://engine.example.com:8080", "http://engine.example.com:8080", "local-docker", 8080],
    ["https://8.8.8.8:9880", "https://8.8.8.8:9880", "remote-https", 9880],
    ["https://engine.example.com/", "https://engine.example.com", "remote-https", 443],
    ["https://192.168.1.11:9443", "https://192.168.1.11:9443", "remote-https", 9443],
    ["https://[fd00::1]:8443", "https://[fd00::1]:8443", "remote-https", 8443],
  ];
  for (const [input, url, mode, port] of valid) {
    const endpoint = validateExternalEngineUrl(input);
    assert.equal(endpoint.url, url, input);
    assert.equal(endpoint.mode, mode, input);
    assert.equal(endpoint.port, port, input);
  }
  assert.equal(validateExternalEngineUrl("http://engine.example.com:80").url, "http://engine.example.com");
  assert.equal(validateExternalEngineUrl("https://engine.example.com:443").url, "https://engine.example.com");
  assert.equal(validateExternalEngineUrl("http://[::1]").port, 80);

  for (const value of [
    "http://8.8.8.8:9880",
    "http://[2606:4700:4700::1111]",
    "http://169.254.1.1",
    "http://100.64.0.1",
    "http://[fe80::1]",
    "http://[::ffff:8.8.8.8]",
    "http://user:pass@localhost:8787",
    "http://localhost:8787/?token=secret",
    "http://localhost:8787/#fragment",
    "http://localhost:8787/api",
    "file:///tmp/socket",
    "ftp://engine.example.com",
    "http://",
    "http://host.example:0",
    "http://host.example:65536",
    "http://host.example:abc",
    "http://host.example:9880/path",
    "https://foo.localhost/path",
  ]) {
    assert.throws(
      () => validateExternalEngineUrl(value),
      (error: unknown) => error instanceof ExternalEngineError,
      value,
    );
  }
});

test("resolution validates every DNS answer against the selected engine mode", async () => {
  for (const address of [
    "127.0.0.1",
    "10.0.0.3",
    "172.31.4.2",
    "192.168.1.5",
    "169.254.10.7",
    "100.64.0.1",
    "::1",
    "::127.0.0.1",
    "::7f00:1",
    "fe80::1",
    "fc00::1",
    "fd12::1",
    "::ffff:127.0.0.1",
    "::ffff:10.0.0.1",
    "2001:db8::1",
  ]) {
    assert.equal(isBlockedExternalAddress(address), true, address);
  }
  assert.equal(isLoopbackExternalAddress("127.0.0.1"), true);
  assert.equal(isLoopbackExternalAddress("::1"), true);
  assert.equal(isBlockedExternalAddress("93.184.216.34"), false);
  assert.equal(isBlockedExternalAddress("2606:4700:4700::1111"), false);

  const remote = validateExternalEngineUrl("https://engine.example.com");
  const docker = validateExternalEngineUrl("http://whale-song-engine:9880");
  const localhost = validateExternalEngineUrl("http://localhost:9880");
  for (const [target, address] of [
    [remote, "10.0.0.2"], [remote, "::ffff:127.0.0.1"], [localhost, "192.168.1.2"],
    [docker, "127.0.0.1"], [docker, "8.8.8.8"], [docker, "2606:4700:4700::1111"],
  ] as const) {
    await assert.rejects(resolveExternalEngineAddress(target, async () => [
      { address, family: address.includes(":") ? 6 : 4 },
    ]), { code: "address_blocked" });
  }
  for (const target of [remote, docker]) {
    await assert.rejects(resolveExternalEngineAddress(target, async () => [
      { address: "10.0.0.2", family: 4 }, { address: "2606:4700:4700::1111", family: 6 },
    ]), { code: "address_blocked" });
  }
  const selected = await resolveExternalEngineAddress(docker, async () => [
    { address: "fd00::1", family: 6 }, { address: "172.17.0.2", family: 4 },
  ]);
  assert.deepEqual(selected, { address: "172.17.0.2", family: 4 });
  const preferred = await resolveExternalEngineAddress(remote, async () => [
    { address: "2606:4700:4700::1111", family: 6 },
    { address: "93.184.216.34", family: 4 },
  ]);
  assert.deepEqual(preferred, { address: "93.184.216.34", family: 4 });

  const literal = validateExternalEngineUrl("http://192.168.1.11:9880");
  assert.deepEqual(
    await resolveExternalEngineAddress(literal, async () => {
      throw new Error("IP literals must not call DNS");
    }),
    { address: "192.168.1.11", family: 4 },
  );
  const ipv6 = validateExternalEngineUrl("http://[::1]:9880");
  assert.deepEqual(await resolveExternalEngineAddress(ipv6), { address: "::1", family: 6 });

  const hostname = validateExternalEngineUrl("http://host.example:9880");
  await assert.rejects(
    resolveExternalEngineAddress(hostname, async () => []),
    (error: unknown) => error instanceof ExternalEngineError && error.code === "network",
  );
  await assert.rejects(
    resolveExternalEngineAddress(hostname, async () => {
      throw new Error("dns failure");
    }),
    (error: unknown) => error instanceof ExternalEngineError && error.code === "network",
  );
});

test("external config is isolated, preserves or clears tokens by URL change, and fails closed", async () => {
  const access = new MemoryConfigAccess();
  const configs = new ExternalEngineConfigRepository(access);
  const stateRepo = new StateRepository(access);
  await stateRepo.read();

  const first = await configs.save({
    url: "http://localhost:8787/",
    token: "secret-token-value",
  });
  assert.equal(first.url, "http://localhost:8787");
  assert.equal(first.token, "secret-token-value");
  assert.deepEqual(await access.read("state.json"), await stateRepo.read());
  assert.equal(
    JSON.stringify(await access.read("state.json")).includes("secret-token-value"),
    false,
  );
  assert.equal(
    (await access.read<{ token: string }>("external-engine.json")).token,
    "secret-token-value",
  );

  const preserved = await configs.save({ url: "http://localhost:8787" });
  assert.equal(preserved.token, "secret-token-value");
  assert.equal(preserved.id, first.id);

  const changed = await configs.save({ url: "http://127.0.0.1:8788" });
  assert.equal(changed.token, null);
  assert.notEqual(changed.id, first.id);

  const rewritten = await configs.save({
    url: "http://127.0.0.1:8788",
    token: "next-token",
  });
  assert.equal(rewritten.token, "next-token");
  const cleared = await configs.save({
    url: "http://127.0.0.1:8788",
    clearToken: true,
  });
  assert.equal(cleared.token, null);

  await assert.rejects(
    configs.save({
      url: "http://localhost:8787?token=leak",
      token: "never-print-this-token",
    }),
    (error: unknown) => {
      assert.equal(error instanceof ExternalEngineError, true);
      assert.equal(String(error).includes("never-print-this-token"), false);
      return true;
    },
  );

  for (const damaged of [
    {
      version: 1,
      id: "broken-config-id",
      url: "http://localhost:8787",
      token: 123,
    },
    "damaged-config",
    [],
  ]) {
    await access.save("external-engine.json", damaged);
    await assert.rejects(
      configs.read(),
      (error: unknown) =>
        error instanceof ExternalEngineError && error.code === "config_invalid",
    );
  }
  const nullConfig = new ExternalEngineConfigRepository({
    async read<T>() {
      return null as T;
    },
    async save() {},
  });
  await assert.rejects(
    nullConfig.read(),
    (error: unknown) =>
      error instanceof ExternalEngineError && error.code === "config_invalid",
  );
  await access.save("external-engine.json", {
    version: 1,
    id: "broken-config-id",
    url: "http://localhost:8787",
    token: 123,
  });
  await assert.rejects(
    configs.save({
      url: "http://localhost:8787",
      token: "replacement",
      clearToken: true,
    }),
    (error: unknown) =>
      error instanceof ExternalEngineError && error.code === "config_invalid",
  );
});

test("protocol parsers reject wrong protocol, private capabilities and malformed artifacts", () => {
  const health = parseExternalHealth({
    protocol: EXTERNAL_ENGINE_PROTOCOL,
    status: "ready",
    version: "1.2.3",
    capabilities: { cover: true, harmony: true },
    limits: { maxUploadBytes: 1024, maxDurationSec: 30 },
  });
  assert.equal(health.capabilities.training, false);
  assert.equal(health.capabilities.harmony, true);
  assert.equal(health.limits.maxUploadBytes, 1024);

  for (const invalid of [
    { ...health, protocol: "wrong" },
    { ...health, status: "degraded" },
    { ...health, capabilities: { cover: true, training: true } },
    { ...health, limits: { maxUploadBytes: 0 } },
    { ...health, version: "" },
  ]) {
    assert.throws(
      () => parseExternalHealth(invalid),
      (error: unknown) =>
        error instanceof ExternalEngineError && error.code === "protocol_invalid",
    );
  }

  assert.equal(parseExternalJobId({ jobId: "remote-job-1" }), "remote-job-1");
  assert.throws(() => parseExternalJobId({ id: "../escape" }));
  const status = parseExternalJobStatus(
    {
      id: "remote-job-1",
      status: "completed",
      progress: 100,
      result: {
        wav: {
          sizeBytes: 100,
          sha256: "a".repeat(64),
          durationSec: 2,
        },
      },
    },
    "remote-job-1",
  );
  assert.equal(status.wav?.sizeBytes, 100);
  assert.throws(
    () =>
      parseExternalJobStatus(
        { id: "other", status: "running", progress: 10 },
        "remote-job-1",
      ),
    (error: unknown) =>
      error instanceof ExternalEngineError && error.code === "protocol_invalid",
  );
  assert.throws(
    () => parseExternalJobStatus({ status: "running", progress: 101 }),
    (error: unknown) =>
      error instanceof ExternalEngineError && error.code === "protocol_invalid",
  );
});

test("artifact response headers accept decimal sizes and content length metadata", () => {
  const sha = "b".repeat(64);
  assert.deepEqual(
    artifactFromResponseHeaders(
      {
        "x-whale-size-bytes": "12345",
        "x-whale-sha256": sha,
        "x-whale-duration-sec": "12.5",
      },
      { includeDuration: true },
    ),
    { sizeBytes: 12_345, sha256: sha, durationSec: 12.5 },
  );
  assert.deepEqual(
    artifactFromResponseHeaders(
      {
        "content-length": "99",
        digest: `sha-256=:${Buffer.alloc(32, 7).toString("base64")}:`,
      },
      { includeDuration: false },
    ),
    { sizeBytes: 99, sha256: "07".repeat(32) },
  );
  assert.equal(
    artifactFromResponseHeaders(
      { "x-whale-size-bytes": "not-a-number", "x-whale-sha256": sha },
      { includeDuration: false },
    ),
    undefined,
  );
});

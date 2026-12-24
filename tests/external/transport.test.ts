/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ExternalEngineError } from "../../src/external/errors.ts";
import { ExternalHttpTransport, type MultipartPart } from "../../src/external/transport.ts";
import type { ExternalEngineConfig } from "../../src/external/types.ts";

// These tests deliberately use loopback HTTP servers. A Windows CI runner can
// inherit a proxy policy, so declare the same explicit loopback exception that
// a host needs before allowing cleartext local-engine traffic. Proxy refusal
// itself is covered by tests/runtime/asset-network.test.ts.
const originalNoProxy = {
  lower: process.env.no_proxy,
  upper: process.env.NO_PROXY,
};
test.before(() => {
  const entries = new Set(
    [originalNoProxy.lower, originalNoProxy.upper]
      .flatMap((value) => value?.split(/[,\s]+/) ?? [])
      .filter(Boolean),
  );
  entries.add("localhost");
  entries.add("127.0.0.1");
  process.env.no_proxy = [...entries].join(",");
  process.env.NO_PROXY = process.env.no_proxy;
});
test.after(() => {
  if (originalNoProxy.lower === undefined) delete process.env.no_proxy;
  else process.env.no_proxy = originalNoProxy.lower;
  if (originalNoProxy.upper === undefined) delete process.env.NO_PROXY;
  else process.env.NO_PROXY = originalNoProxy.upper;
});

async function body(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function listen(
  handler: (req: IncomingMessage, res: ServerResponse, raw: Buffer) => void | Promise<void>,
): Promise<{ server: ReturnType<typeof createServer>; origin: string }> {
  const server = createServer((req, res) => {
    void body(req)
      .then((raw) => handler(req, res, raw))
      .catch(() => {
        if (!res.headersSent) res.statusCode = 500;
        res.end();
      });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return { server, origin: `http://127.0.0.1:${address.port}` };
}

test("safe transport sends bearer auth, never follows redirects, and rechecks DNS before each connection", async (t) => {
  const calls: Array<{ path: string; authorization: string | undefined }> = [];
  let redirectedTargetHits = 0;
  const { server, origin } = await listen((req, res) => {
    calls.push({ path: req.url ?? "", authorization: req.headers.authorization });
    if (req.url === "/v1/health") {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          protocol: "whale-song-engine/v1",
          status: "ok",
          version: "1.0.0",
          capabilities: { cover: true },
          limits: { maxUploadBytes: 1024 },
        }),
      );
      return;
    }
    if (req.url === "/redirect") {
      res.statusCode = 302;
      res.setHeader("Location", "/redirect-target");
      res.end("token=secret-token");
      return;
    }
    if (req.url === "/redirect-target") {
      redirectedTargetHits += 1;
      res.end("{}");
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const config: ExternalEngineConfig = {
    version: 1,
    id: "config-test-001",
    url: origin,
    token: "secret-token",
  };
  const transport = new ExternalHttpTransport();
  const health = await transport.getJson(config, "/v1/health");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.authorization, "Bearer secret-token");
  assert.equal(
    (health.value as { protocol: string }).protocol,
    "whale-song-engine/v1",
  );

  await assert.rejects(
    transport.getJson(config, "/redirect"),
    (error: unknown) => {
      assert.equal(error instanceof ExternalEngineError, true);
      assert.equal((error as ExternalEngineError).code, "redirect_blocked");
      assert.equal(String(error).includes("secret-token"), false);
      return true;
    },
  );
  assert.equal(redirectedTargetHits, 0);

  // The first answer is reachable. The second request must reject the entire
  // mixed response before sending credentials, even when IPv4 is preferred.
  let second = false;
  const changingDns = new ExternalHttpTransport({
    addressResolver: async () => second
      ? [{ address: "127.0.0.1", family: 4 }, { address: "2606:4700:4700::1111", family: 6 }]
      : [{ address: "127.0.0.1", family: 4 }],
  });
  const local = { ...config, url: `http://localhost:${new URL(origin).port}` };
  await changingDns.getJson(local, "/v1/health");
  second = true;
  const before = calls.length;
  await assert.rejects(changingDns.getJson(local, "/v1/health"), { code: "address_blocked" });
  assert.equal(calls.length, before);
});

test("multipart cover submission streams named parts and releases uncertainty on response loss", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "whale-song-external-upload-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourcePath = join(root, "source.mp3");
  const modelPath = join(root, "voice.pth");
  const indexPath = join(root, "voice.index");
  await Promise.all([
    writeFile(sourcePath, Buffer.from("SOURCE-CONTENT-123")),
    writeFile(modelPath, Buffer.from("MODEL-CONTENT-456")),
    writeFile(indexPath, Buffer.from("INDEX-CONTENT-789")),
  ]);

  const seen: Array<{
    idempotency: string | undefined;
    authorization: string | undefined;
    contentType: string | undefined;
    contentLength: string | undefined;
    raw: string;
  }> = [];
  let dropResponse = false;
  const { server, origin } = await listen((req, res, raw) => {
    if (req.url === "/v1/cover-jobs") {
      seen.push({
        idempotency: req.headers["idempotency-key"] as string | undefined,
        authorization: req.headers.authorization,
        contentType: req.headers["content-type"] as string | undefined,
        contentLength: req.headers["content-length"] as string | undefined,
        raw: raw.toString("utf8"),
      });
      if (dropResponse) {
        res.destroy();
        return;
      }
      res.statusCode = 202;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ id: "remote-job-42" }));
      return;
    }
    if (req.url === "/submit-redirect") {
      res.statusCode = 302;
      res.setHeader("Location", "/wrong-target");
      res.end();
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const config: ExternalEngineConfig = {
    version: 1,
    id: "config-upload-01",
    url: origin,
    token: "upload-token",
  };
  const transport = new ExternalHttpTransport();
  const parts: MultipartPart[] = [
    {
      kind: "field",
      name: "request",
      contentType: "application/json",
      bytes: Buffer.from(JSON.stringify({ jobId: "local-job-123" })),
    },
    {
      kind: "file",
      name: "source",
      filename: "song.mp3",
      contentType: "audio/mpeg",
      path: sourcePath,
    },
    {
      kind: "file",
      name: "model",
      filename: "voice.pth",
      contentType: "application/octet-stream",
      path: modelPath,
    },
    {
      kind: "file",
      name: "index",
      filename: "voice.index",
      contentType: "application/octet-stream",
      path: indexPath,
    },
  ];
  const accepted = await transport.postMultipartJson(
    config,
    "/v1/cover-jobs",
    parts,
    {
      signal: new AbortController().signal,
      maxUploadBytes: 1024 * 1024,
      headers: { "Idempotency-Key": "local-job-123" },
    },
  );
  assert.deepEqual(accepted.value, { id: "remote-job-42" });
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.idempotency, "local-job-123");
  assert.equal(seen[0]?.authorization, "Bearer upload-token");
  assert.match(seen[0]?.contentType ?? "", /^multipart\/form-data; boundary=/);
  assert.equal(Number(seen[0]?.contentLength), Buffer.byteLength(seen[0]!.raw));
  for (const name of ["request", "source", "model", "index"]) {
    assert.match(seen[0]!.raw, new RegExp(`name="${name}"`));
  }
  for (const content of ["SOURCE-CONTENT-123", "MODEL-CONTENT-456", "INDEX-CONTENT-789"]) {
    assert.equal(seen[0]!.raw.includes(content), true);
  }

  await assert.rejects(
    transport.postMultipartJson(config, "/v1/cover-jobs", parts, {
      signal: new AbortController().signal,
      maxUploadBytes: 8,
    }),
    (error: unknown) =>
      error instanceof ExternalEngineError && error.code === "upload_too_large",
  );
  assert.equal(seen.length, 1);

  dropResponse = true;
  await assert.rejects(
    transport.postMultipartJson(config, "/v1/cover-jobs", parts, {
      signal: new AbortController().signal,
      maxUploadBytes: 1024 * 1024,
      headers: { "Idempotency-Key": "local-job-123" },
    }),
    (error: unknown) => {
      assert.equal(error instanceof ExternalEngineError, true);
      assert.equal((error as ExternalEngineError).submissionUncertain, true);
      assert.equal(String(error).includes("upload-token"), false);
      return true;
    },
  );
  assert.equal(seen.length, 2);

  await assert.rejects(
    transport.postMultipartJson(config, "/submit-redirect", parts, {
      signal: new AbortController().signal,
      maxUploadBytes: 1024 * 1024,
    }),
    (error: unknown) =>
      error instanceof ExternalEngineError &&
      error.code === "redirect_blocked" &&
      error.submissionUncertain,
  );
});

test("downloads clean partial files on size failure and abort without leaking keys", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "whale-song-external-download-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const destination = join(root, "partial.wav");
  const { server, origin } = await listen((req, res) => {
    if (req.url === "/large") {
      res.end(Buffer.alloc(100, 1));
      return;
    }
    if (req.url === "/slow") {
      setTimeout(() => res.end(Buffer.from("late")), 500);
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const config: ExternalEngineConfig = {
    version: 1,
    id: "config-download-1",
    url: origin,
    token: "download-secret",
  };
  const transport = new ExternalHttpTransport();
  await assert.rejects(
    transport.download(config, "/large", destination, {
      maxBytes: 10,
      expectedSize: 100,
    }),
    (error: unknown) =>
      error instanceof ExternalEngineError &&
      ["artifact_too_large", "artifact_size_mismatch"].includes(error.code),
  );
  await assert.rejects(readFile(destination));

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 30);
  await assert.rejects(
    transport.download(config, "/slow", destination, {
      maxBytes: 1024,
      signal: controller.signal,
    }),
    (error: unknown) =>
      error instanceof ExternalEngineError && error.code === "request_cancelled",
  );
  await assert.rejects(readFile(destination));
});

test("DNS resolution honors caller cancellation and request deadlines before opening a socket", async () => {
  const config: ExternalEngineConfig = {
    version: 1,
    id: "config-dns-wait-1",
    url: "https://engine.example.com",
    token: "dns-wait-secret",
  };
  const transport = new ExternalHttpTransport({
    addressResolver: () => new Promise(() => {}),
  });

  const abort = new AbortController();
  setTimeout(() => abort.abort(), 20);
  await assert.rejects(
    transport.getJson(config, "/v1/health", {
      signal: abort.signal,
      timeoutMs: 5_000,
    }),
    (error: unknown) =>
      error instanceof ExternalEngineError && error.code === "request_cancelled",
  );

  const startedAt = Date.now();
  await assert.rejects(
    transport.getJson(config, "/v1/health", { timeoutMs: 20 }),
    (error: unknown) =>
      error instanceof ExternalEngineError && error.code === "request_timeout",
  );
  assert.ok(Date.now() - startedAt < 1_000);
});

/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import assert from "node:assert/strict";
import test from "node:test";
import { MemoryConfigAccess, StateRepository } from "../../src/core/store.ts";
import { ExternalEngineController } from "../../src/external/controller.ts";
import { ExternalEngineError } from "../../src/external/errors.ts";
import { ExternalEngineConfigRepository } from "../../src/external/repository.ts";
import { FakeExternalTransport, READY_HEALTH } from "./fixtures.ts";

test("external controller activity blocks configuration and surfaces an unknown training submission", async () => {
  const access = new MemoryConfigAccess();
  const repo = new StateRepository(access);
  await repo.read();
  const configs = new ExternalEngineConfigRepository(access);
  await configs.save({
    url: "http://127.0.0.1:8787/",
    token: "controller-secret-token",
  });
  const controller = new ExternalEngineController({
    repo,
    configs,
    transport: new FakeExternalTransport(),
    cacheTtlMs: -1,
  });
  let busy = true;
  let unknownSubmission = false;
  controller.bindActivity({
    async busy() {
      return busy;
    },
    async hasUnknownSubmission() {
      return unknownSubmission;
    },
  });

  const occupied = await controller.state();
  assert.equal(occupied.status, "ready");
  assert.equal(occupied.readyForCover, true);
  assert.equal(occupied.busy, true);
  await assert.rejects(
    controller.save({ url: "http://127.0.0.1:8788/" }),
    (error: unknown) =>
      error instanceof ExternalEngineError && error.code === "config_busy",
  );

  busy = false;
  unknownSubmission = true;
  const uncertain = await controller.state();
  assert.equal(uncertain.status, "error");
  assert.equal(uncertain.reasonCode, "submission_uncertain");
  assert.equal(uncertain.readyForCover, false);
  assert.equal(uncertain.readyForTraining, false);
  assert.equal(uncertain.busy, true);
  assert.equal(JSON.stringify(uncertain).includes("controller-secret-token"), false);
});

test("training route selection and enqueue share the configuration mutation guard", async () => {
  const access = new MemoryConfigAccess();
  const repo = new StateRepository(access);
  await repo.read();
  const configs = new ExternalEngineConfigRepository(access);
  const initial = await configs.save({
    url: "http://127.0.0.1:8787/",
    token: "route-secret-token",
  });
  const transport = new FakeExternalTransport();
  transport.healthValue = {
    ...structuredClone(READY_HEALTH),
    capabilities: {
      cover: true,
      training: true,
      harmony: true,
    },
    limits: {
      ...structuredClone(READY_HEALTH.limits),
      training: {
        maxUploadBytes: 16 * 1024 * 1024,
        maxSourceFiles: 4,
        maxModelBytes: 1024 * 1024,
        maxIndexBytes: 1024 * 1024,
        maxPreviewBytes: 1024 * 1024,
      },
    },
  };
  const controller = new ExternalEngineController({
    repo,
    configs,
    transport,
    cacheTtlMs: -1,
  });
  let entered!: () => void;
  const routeEntered = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const holdRoute = new Promise<void>((resolve) => {
    release = resolve;
  });

  const enqueue = controller.withTrainingRoute(async (route) => {
    assert.equal(route.backend, "external");
    assert.equal(route.ready, true);
    assert.equal(route.configId, initial.id);
    entered();
    await holdRoute;
    return "persisted";
  });
  await routeEntered;

  const saveAttempt = controller.save({ url: "https://changed.example.test/" });
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
  const current = await configs.read();
  assert.equal(current?.id, initial.id);
  assert.equal(current?.url, initial.url);

  controller.bindActivity({
    async busy() {
      return true;
    },
    async hasUnknownSubmission() {
      return false;
    },
  });
  release();
  assert.equal(await enqueue, "persisted");
  await assert.rejects(
    saveAttempt,
    (error: unknown) =>
      error instanceof ExternalEngineError && error.code === "config_busy",
  );
});

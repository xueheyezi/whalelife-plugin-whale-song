/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import type {
  ExternalEngineController,
} from "../external/controller.ts";
import {
  ExternalEngineError,
} from "../external/errors.ts";
import type {
  ExternalTrainingCoordinator,
} from "../external/training-coordinator.ts";
import type { TrainingCoordinator } from "./coordinator.ts";
import type {
  TrainingBackendService,
  TrainingEstimateSummary,
  TrainingJobSummary,
  TrainingStartRequest,
} from "./types.ts";

/**
 * Freezes the backend for every new training job. An external engine which
 * only advertises cover capability leaves training on the local backend; an
 * engine which advertises training is never bypassed when it is unhealthy.
 */
export class TrainingRouter implements TrainingBackendService {
  readonly #local: TrainingCoordinator;
  readonly #external: ExternalTrainingCoordinator;
  readonly #engine: Pick<ExternalEngineController, "withTrainingRoute">;

  constructor(options: {
    local: TrainingCoordinator;
    external: ExternalTrainingCoordinator;
    engine: Pick<ExternalEngineController, "withTrainingRoute">;
  }) {
    this.#local = options.local;
    this.#external = options.external;
    this.#engine = options.engine;
  }

  async initialize(): Promise<void> {
    await Promise.all([
      this.#local.initialize(),
      this.#external.initialize(),
    ]);
  }

  async enqueueStart(raw: TrainingStartRequest): Promise<TrainingJobSummary> {
    return this.#engine.withTrainingRoute(async (route) => {
      if (route.backend === "local") {
        return this.#local.enqueueStart(raw);
      }
      if (!route.ready) {
        throw new ExternalEngineError(
          route.reasonCode === "config_invalid"
            ? "config_invalid"
            : route.reasonCode === "network"
              ? "network"
              : route.reasonCode === "request_timeout"
                ? "request_timeout"
                : "training_unsupported",
        );
      }
      return this.#external.enqueueStart(raw, route);
    });
  }

  async cancel(jobId: string): Promise<TrainingJobSummary | null> {
    if (this.#local.get(jobId)) return this.#local.cancel(jobId);
    return this.#external.cancel(jobId);
  }

  async resume(jobId: string): Promise<TrainingJobSummary | null> {
    return this.#external.resume(jobId);
  }

  list(): TrainingJobSummary[] {
    return [...this.#local.list(), ...this.#external.list()].sort(
      (left, right) =>
        right.createdAt.localeCompare(left.createdAt) ||
        right.id.localeCompare(left.id),
    );
  }

  get(jobId: string): TrainingJobSummary | null {
    return this.#local.get(jobId) ?? this.#external.get(jobId);
  }

  estimateTraining(
    steps: number,
    clipCount?: number,
  ): TrainingEstimateSummary {
    return this.#local.estimateTraining(steps, clipCount);
  }

  async shutdown(): Promise<void> {
    await Promise.allSettled([
      this.#local.shutdown(),
      this.#external.shutdown(),
    ]);
  }
}

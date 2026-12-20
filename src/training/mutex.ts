/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

export interface TrainingGpuLease {
  release(): Promise<void>;
}

/**
 * A single durable GPU gate can be shared by training and inference callers.
 * Acquiring is cancellation-aware and queued callers are served in FIFO order.
 */
export interface TrainingGpuMutex {
  acquire(signal?: AbortSignal): Promise<TrainingGpuLease>;
}

interface Waiter {
  aborted: boolean;
  signal?: AbortSignal;
  onAbort?: () => void;
  resolve: (lease: TrainingGpuLease) => void;
  reject: (error: Error) => void;
}

function abortError(): Error {
  const error = new Error("等待 GPU 时任务已取消。");
  error.name = "AbortError";
  return error;
}

export class AsyncGpuMutex implements TrainingGpuMutex {
  #locked = false;
  readonly #waiters: Waiter[] = [];

  async acquire(signal?: AbortSignal): Promise<TrainingGpuLease> {
    if (signal?.aborted) throw abortError();
    if (!this.#locked) {
      this.#locked = true;
      return this.#lease();
    }

    const waiter = { aborted: false } as Waiter;
    const promise = new Promise<TrainingGpuLease>((resolve, reject) => {
      waiter.resolve = resolve;
      waiter.reject = reject;
    });
    waiter.signal = signal;
    if (signal) {
      waiter.onAbort = () => {
        waiter.aborted = true;
        const index = this.#waiters.indexOf(waiter);
        if (index >= 0) this.#waiters.splice(index, 1);
        waiter.reject(abortError());
      };
      signal.addEventListener("abort", waiter.onAbort, { once: true });
    }
    this.#waiters.push(waiter);
    return promise;
  }

  #lease(): TrainingGpuLease {
    let released = false;
    return {
      release: async () => {
        if (released) return;
        released = true;
        this.#next();
      },
    };
  }

  #next(): void {
    while (this.#waiters.length) {
      const waiter = this.#waiters.shift()!;
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener("abort", waiter.onAbort);
      }
      if (waiter.aborted || waiter.signal?.aborted) {
        if (!waiter.aborted) waiter.reject(abortError());
        continue;
      }
      waiter.resolve(this.#lease());
      return;
    }
    this.#locked = false;
  }
}

/** A no-op gate is useful for explicit single-process test setups. */
export const UnlockedGpuMutex: TrainingGpuMutex = {
  async acquire(signal?: AbortSignal): Promise<TrainingGpuLease> {
    if (signal?.aborted) throw abortError();
    return { async release() {} };
  },
};

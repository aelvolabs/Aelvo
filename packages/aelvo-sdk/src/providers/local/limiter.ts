import type { InferenceResponse, InferenceStream, StreamEvent } from "../../contracts/inference.js";
import { CancellationError, ResourceExhaustedError, TimeoutError } from "../../errors/sdk-error.js";

export interface LocalConcurrencyOptions {
  readonly maxConcurrent?: number;
  readonly maxQueueSize?: number;
  readonly queueTimeoutMs?: number;
}

interface Waiter {
  readonly resolve: () => void;
  readonly reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
  cleanupAbort: (() => void) | undefined;
}

/**
 * Bounded per-endpoint/per-provider concurrency limiter for resource-constrained
 * local inference servers, supporting cancellation-aware admission and queue timeouts.
 */
export class LocalConcurrencyLimiter {
  private active = 0;
  private readonly queue: Waiter[] = [];
  private readonly maxConcurrent: number;
  private readonly maxQueueSize: number;
  private readonly queueTimeoutMs: number;

  constructor(options: LocalConcurrencyOptions = {}) {
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? 2);
    this.maxQueueSize = Math.max(0, options.maxQueueSize ?? 16);
    this.queueTimeoutMs = Math.max(0, options.queueTimeoutMs ?? 30_000);
  }

  get activeCount(): number {
    return this.active;
  }

  get pendingCount(): number {
    return this.queue.length;
  }

  async acquire(signal?: AbortSignal, providerId = "local"): Promise<() => void> {
    if (signal?.aborted) {
      throw new CancellationError("Local inference request cancelled before admission", {
        providerId,
        stage: "request",
      });
    }

    if (this.active < this.maxConcurrent) {
      this.active += 1;
    } else {
      if (this.queue.length >= this.maxQueueSize) {
        throw new ResourceExhaustedError(
          `Local inference queue full (${this.queue.length}/${this.maxQueueSize})`,
          { providerId, stage: "request", retryable: false },
        );
      }
      await new Promise<void>((resolve, reject) => {
        const waiter: Waiter = {
          resolve,
          reject,
          timer: undefined,
          cleanupAbort: undefined,
        };

        const removeWaiter = (): void => {
          const idx = this.queue.indexOf(waiter);
          if (idx >= 0) this.queue.splice(idx, 1);
          if (waiter.timer !== undefined) clearTimeout(waiter.timer);
          waiter.cleanupAbort?.();
        };

        if (this.queueTimeoutMs > 0) {
          waiter.timer = setTimeout(() => {
            removeWaiter();
            reject(
              new TimeoutError(
                `Local inference queue wait exceeded ${this.queueTimeoutMs}ms`,
                { providerId, stage: "request", retryable: true },
              ),
            );
          }, this.queueTimeoutMs);
        }

        if (signal !== undefined) {
          const onAbort = (): void => {
            removeWaiter();
            reject(
              new CancellationError("Local inference request cancelled while queued", {
                providerId,
                stage: "request",
              }),
            );
          };
          signal.addEventListener("abort", onAbort, { once: true });
          waiter.cleanupAbort = () => signal.removeEventListener("abort", onAbort);
        }

        this.queue.push(waiter);
      });
      this.active += 1;
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      const next = this.queue.shift();
      if (next !== undefined) {
        if (next.timer !== undefined) clearTimeout(next.timer);
        next.cleanupAbort?.();
        next.resolve();
      }
    };
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal, providerId = "local"): Promise<T> {
    const release = await this.acquire(signal, providerId);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  wrapStream(
    factory: () => InferenceStream,
    signal?: AbortSignal,
    providerId = "local",
  ): InferenceStream {
    const limiter = this;
    const localAbort = new AbortController();
    const combinedSignal =
      signal === undefined ? localAbort.signal : AbortSignal.any([signal, localAbort.signal]);
    let innerStream: InferenceStream | undefined;
    let resolveResponse!: (res: InferenceResponse) => void;
    let rejectResponse!: (err: unknown) => void;
    const responsePromise = new Promise<InferenceResponse>((res, rej) => {
      resolveResponse = res;
      rejectResponse = rej;
    });
    void responsePromise.catch(() => undefined);

    return {
      async *[Symbol.asyncIterator](): AsyncIterator<StreamEvent> {
        let release: (() => void) | undefined;
        let iterator: AsyncIterator<StreamEvent> | undefined;
        try {
          release = await limiter.acquire(combinedSignal, providerId);
          innerStream = factory();
          innerStream.response.then(resolveResponse, rejectResponse);
          iterator = innerStream[Symbol.asyncIterator]();
          while (true) {
            const next = await iterator.next();
            if (next.done) break;
            yield next.value;
          }
        } catch (err) {
          rejectResponse(err);
          throw err;
        } finally {
          try {
            await iterator?.return?.();
          } finally {
            release?.();
          }
        }
      },
      response: responsePromise,
      abort(reason?: string): void {
        localAbort.abort(reason);
        innerStream?.abort(reason);
        rejectResponse(
          new CancellationError(reason ?? "Local stream aborted by caller", {
            providerId,
            stage: "stream_parse",
          }),
        );
      },
    };
  }
}

const SHARED_ENDPOINT_LIMITERS = new Map<string, LocalConcurrencyLimiter>();

/**
 * Returns a shared LocalConcurrencyLimiter keyed by normalized endpoint origin so
 * multiple clients or adapters targeting the same local server share admission limits.
 */
export function getSharedLocalConcurrencyLimiter(
  endpointOrigin: string,
  options?: LocalConcurrencyOptions,
): LocalConcurrencyLimiter {
  if (options !== undefined) {
    // Explicit per-adapter concurrency config creates or updates scoped limiter
    const key = `${endpointOrigin}\u0000${options.maxConcurrent ?? 2}\u0000${options.maxQueueSize ?? 16}`;
    let limiter = SHARED_ENDPOINT_LIMITERS.get(key);
    if (limiter === undefined) {
      limiter = new LocalConcurrencyLimiter(options);
      SHARED_ENDPOINT_LIMITERS.set(key, limiter);
    }
    return limiter;
  }
  let limiter = SHARED_ENDPOINT_LIMITERS.get(endpointOrigin);
  if (limiter === undefined) {
    limiter = new LocalConcurrencyLimiter();
    SHARED_ENDPOINT_LIMITERS.set(endpointOrigin, limiter);
  }
  return limiter;
}

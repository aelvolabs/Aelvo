import {
  CancellationError,
  InvalidRequestError,
  ResourceExhaustedError,
  TimeoutError,
} from "../errors/sdk-error.js";

export interface RateLimitPolicy {
  readonly requestsPerMinute?: number;
  readonly tokensPerMinute?: number;
  readonly maxConcurrent?: number;
  readonly burstMultiplier?: number;
  readonly maxQueueSize?: number;
  readonly queueTimeoutMs?: number;
}

export interface RateLimitScope {
  readonly providerId: string;
  readonly modelId?: string;
  readonly endpointOrigin?: string;
  readonly credentialScope?: string;
  readonly tenantScope?: string;
}

export interface RateLimitPermit {
  readonly waitMs: number;
  readonly reservedTokens: number;
  reconcileTokens(actualTokens: number | undefined): void;
  release(): void;
}

interface TokenBucketState {
  tokens: number;
  readonly capacity: number;
  readonly refillPerMs: number;
  lastRefillMs: number;
}

interface QueuedWaiter {
  readonly estimatedTokens: number;
  readonly resolve: (permit: RateLimitPermit) => void;
  readonly reject: (err: Error) => void;
  readonly enqueuedAtMs: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  cleanupAbort: (() => void) | undefined;
}

interface ScopedLimiterState {
  policy: RateLimitPolicy;
  rpmBucket: TokenBucketState | undefined;
  tpmBucket: TokenBucketState | undefined;
  active: number;
  pausedUntilMs: number;
  readonly queue: QueuedWaiter[];
  drainTimer: ReturnType<typeof setTimeout> | undefined;
}

function makeKey(scope: RateLimitScope): string {
  return [
    scope.providerId,
    scope.endpointOrigin ?? "*",
    scope.modelId ?? "*",
    scope.credentialScope ?? "*",
    scope.tenantScope ?? "*",
  ].join("\u0000");
}

function createBucket(perMinute: number | undefined, burstMultiplier: number, ts: number): TokenBucketState | undefined {
  if (perMinute === undefined || !Number.isFinite(perMinute) || perMinute <= 0) {
    return undefined;
  }
  const mult = Number.isFinite(burstMultiplier) && burstMultiplier >= 1 ? burstMultiplier : 1;
  const capacity = Math.max(1, perMinute * mult);
  return {
    tokens: capacity,
    capacity,
    refillPerMs: perMinute / 60_000,
    lastRefillMs: ts,
  };
}

/**
 * Dual-constraint (RPM + TPM) + concurrency-bounded admission controller with
 * atomic check-and-commit, in-place policy updates, Retry-After cooldown,
 * bounded queue deadlines, AbortSignal cancellation, and actual-usage reconciliation.
 */
export class AdaptiveRateLimiter {
  private readonly states = new Map<string, ScopedLimiterState>();
  private readonly defaultPolicy: RateLimitPolicy;
  private readonly now: () => number;

  constructor(defaultPolicy: RateLimitPolicy = {}, now: () => number = () => Date.now()) {
    this.defaultPolicy = defaultPolicy;
    this.now = now;
  }

  configureScope(scope: RateLimitScope, policy: RateLimitPolicy): void {
    const key = makeKey(scope);
    const ts = this.now();
    const burst = policy.burstMultiplier ?? 1;
    const rpmBucket = createBucket(policy.requestsPerMinute, burst, ts);
    const tpmBucket = createBucket(policy.tokensPerMinute, burst, ts);

    const existing = this.states.get(key);
    if (existing !== undefined) {
      // Update in-place so in-flight permits release back to the same state & queue
      existing.policy = policy;
      existing.rpmBucket = rpmBucket;
      existing.tpmBucket = tpmBucket;
      this.drainQueue(scope, existing);
      return;
    }

    this.states.set(key, {
      policy,
      rpmBucket,
      tpmBucket,
      active: 0,
      pausedUntilMs: 0,
      queue: [],
      drainTimer: undefined,
    });
  }

  private getOrCreate(scope: RateLimitScope): ScopedLimiterState {
    const key = makeKey(scope);
    let state = this.states.get(key);
    if (state === undefined) {
      this.configureScope(scope, this.defaultPolicy);
      state = this.states.get(key)!;
    }
    return state;
  }

  private refill(bucket: TokenBucketState | undefined, ts: number): void {
    if (bucket === undefined || ts <= bucket.lastRefillMs) return;
    const elapsed = ts - bucket.lastRefillMs;
    bucket.tokens = Math.min(bucket.capacity, bucket.tokens + elapsed * bucket.refillPerMs);
    bucket.lastRefillMs = ts;
  }

  notifyRateLimited(scope: RateLimitScope, retryAfterMs: number): void {
    if (!Number.isFinite(retryAfterMs) || retryAfterMs <= 0) return;
    const state = this.getOrCreate(scope);
    const until = this.now() + retryAfterMs;
    if (until > state.pausedUntilMs) {
      state.pausedUntilMs = until;
    }
  }

  private tryCommitNow(
    scope: RateLimitScope,
    state: ScopedLimiterState,
    estimatedTokens: number,
    enqueuedAtMs: number,
  ): RateLimitPermit | undefined {
    const ts = this.now();
    if (ts < state.pausedUntilMs) return undefined;
    if (state.policy.maxConcurrent !== undefined && state.active >= state.policy.maxConcurrent) {
      return undefined;
    }

    this.refill(state.rpmBucket, ts);
    this.refill(state.tpmBucket, ts);

    if (state.rpmBucket !== undefined && state.rpmBucket.tokens < 1) {
      return undefined;
    }
    const reserve = Math.max(0, estimatedTokens);
    if (state.tpmBucket !== undefined) {
      const effectiveNeed = Math.min(reserve, state.tpmBucket.capacity);
      if (state.tpmBucket.tokens < effectiveNeed) {
        return undefined;
      }
    }

    if (state.rpmBucket !== undefined) state.rpmBucket.tokens -= 1;
    const debitedTokens =
      state.tpmBucket !== undefined ? Math.min(reserve, state.tpmBucket.capacity) : 0;
    if (state.tpmBucket !== undefined) state.tpmBucket.tokens -= debitedTokens;
    state.active += 1;

    let released = false;
    let reconciled = false;
    return {
      waitMs: Math.max(0, ts - enqueuedAtMs),
      reservedTokens: debitedTokens,
      reconcileTokens: (actualTokens: number | undefined): void => {
        if (reconciled || actualTokens === undefined || !Number.isFinite(actualTokens) || actualTokens < 0) {
          return;
        }
        reconciled = true;
        if (state.tpmBucket === undefined) return;
        const delta = actualTokens - debitedTokens;
        state.tpmBucket.tokens = Math.min(
          state.tpmBucket.capacity,
          Math.max(-state.tpmBucket.capacity, state.tpmBucket.tokens - delta),
        );
      },
      release: (): void => {
        if (released) return;
        released = true;
        state.active = Math.max(0, state.active - 1);
        this.drainQueue(scope, state);
      },
    };
  }

  private scheduleDrain(scope: RateLimitScope, state: ScopedLimiterState): void {
    if (state.queue.length === 0 || state.drainTimer !== undefined) return;
    const ts = this.now();
    let delayMs = 25;
    if (state.pausedUntilMs > ts) {
      delayMs = Math.max(delayMs, state.pausedUntilMs - ts);
    }
    state.drainTimer = setTimeout(() => {
      state.drainTimer = undefined;
      this.drainQueue(scope, state);
    }, Math.min(delayMs, 500));
  }

  private drainQueue(scope: RateLimitScope, state: ScopedLimiterState): void {
    while (state.queue.length > 0) {
      const head = state.queue[0]!;
      const permit = this.tryCommitNow(scope, state, head.estimatedTokens, head.enqueuedAtMs);
      if (permit === undefined) {
        this.scheduleDrain(scope, state);
        return;
      }
      state.queue.shift();
      if (head.timer !== undefined) clearTimeout(head.timer);
      head.cleanupAbort?.();
      head.resolve(permit);
    }
  }

  async acquire(
    scope: RateLimitScope,
    options: { readonly estimatedTokens?: number; readonly signal?: AbortSignal } = {},
  ): Promise<RateLimitPermit> {
    if (options.signal?.aborted) {
      throw new CancellationError("Request cancelled before rate-limiter admission", {
        providerId: scope.providerId,
        stage: "request",
      });
    }

    const estimatedTokens = options.estimatedTokens ?? 0;
    if (!Number.isFinite(estimatedTokens) || estimatedTokens < 0) {
      throw new InvalidRequestError("estimatedTokens must be a finite non-negative number", {
        providerId: scope.providerId,
        stage: "validation",
      });
    }

    const state = this.getOrCreate(scope);
    if (state.policy.maxConcurrent !== undefined && state.policy.maxConcurrent <= 0) {
      throw new ResourceExhaustedError(
        `Admission disabled (maxConcurrent=${state.policy.maxConcurrent}) for "${scope.providerId}"`,
        { providerId: scope.providerId, stage: "request", retryable: false },
      );
    }

    const enqueuedAtMs = this.now();
    if (state.queue.length === 0) {
      const immediate = this.tryCommitNow(scope, state, estimatedTokens, enqueuedAtMs);
      if (immediate !== undefined) return immediate;
    }

    const maxQueueSize = state.policy.maxQueueSize ?? 32;
    if (state.queue.length >= maxQueueSize) {
      throw new ResourceExhaustedError(
        `Admission queue full for "${scope.providerId}" (${state.queue.length}/${maxQueueSize})`,
        { providerId: scope.providerId, stage: "request", retryable: true },
      );
    }

    const queueTimeoutMs =
      state.policy.queueTimeoutMs !== undefined && state.policy.queueTimeoutMs > 0
        ? state.policy.queueTimeoutMs
        : 30_000;

    return await new Promise<RateLimitPermit>((resolve, reject) => {
      const waiter: QueuedWaiter = {
        estimatedTokens,
        resolve,
        reject,
        enqueuedAtMs,
        timer: undefined,
        cleanupAbort: undefined,
      };

      const remove = (): void => {
        const idx = state.queue.indexOf(waiter);
        if (idx >= 0) state.queue.splice(idx, 1);
        if (waiter.timer !== undefined) clearTimeout(waiter.timer);
        waiter.cleanupAbort?.();
      };

      waiter.timer = setTimeout(() => {
        remove();
        reject(
          new TimeoutError(
            `Admission queue wait exceeded ${queueTimeoutMs}ms for "${scope.providerId}"`,
            { providerId: scope.providerId, stage: "request", retryable: true },
          ),
        );
      }, queueTimeoutMs);

      if (options.signal !== undefined) {
        const onAbort = (): void => {
          remove();
          reject(
            new CancellationError("Request cancelled while waiting in admission queue", {
              providerId: scope.providerId,
              stage: "request",
            }),
          );
        };
        options.signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanupAbort = () => options.signal!.removeEventListener("abort", onAbort);
      }

      state.queue.push(waiter);
      this.scheduleDrain(scope, state);
    });
  }
}

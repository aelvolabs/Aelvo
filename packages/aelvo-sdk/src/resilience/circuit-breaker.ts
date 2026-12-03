import {
  AelvoSdkError,
  AuthenticationError,
  AuthorizationError,
  BillingError,
  CancellationError,
  InvalidConfigError,
  InvalidRequestError,
  QuotaExhaustedError,
  ResourceExhaustedError,
  UnsupportedCapabilityError,
  UnsupportedModelError,
  UnsupportedOperationError,
} from "../errors/sdk-error.js";

export type CircuitState = "closed" | "open" | "half_open";

export interface CircuitBreakerOptions {
  readonly failureThreshold?: number;
  readonly recoveryTimeoutMs?: number;
  readonly halfOpenMaxProbes?: number;
  readonly now?: () => number;
}

export interface CircuitBreakerSnapshot {
  readonly state: CircuitState;
  readonly consecutiveFailures: number;
  readonly halfOpenInFlight: number;
  readonly openedAtMs: number | undefined;
  readonly totalTrips: number;
}

function shouldIgnoreForCircuit(err: unknown): boolean {
  if (
    err instanceof CancellationError ||
    err instanceof InvalidRequestError ||
    err instanceof InvalidConfigError ||
    err instanceof UnsupportedCapabilityError ||
    err instanceof UnsupportedOperationError ||
    err instanceof UnsupportedModelError ||
    err instanceof AuthenticationError ||
    err instanceof AuthorizationError ||
    err instanceof BillingError ||
    err instanceof QuotaExhaustedError
  ) {
    return true;
  }
  return false;
}

/**
 * 3-state circuit breaker (closed -> open -> half_open) with bounded concurrent
 * half-open probes, deterministic clock injection, and caller-error isolation.
 */
export class CircuitBreaker {
  private state: CircuitState = "closed";
  private consecutiveFailures = 0;
  private halfOpenInFlight = 0;
  private openedAtMs: number | undefined;
  private totalTrips = 0;

  private readonly failureThreshold: number;
  private readonly recoveryTimeoutMs: number;
  private readonly halfOpenMaxProbes: number;
  private readonly now: () => number;
  private readonly scopeId: string;

  constructor(scopeId: string, options: CircuitBreakerOptions = {}) {
    this.scopeId = scopeId;
    this.failureThreshold = Math.max(1, options.failureThreshold ?? 5);
    this.recoveryTimeoutMs = Math.max(100, options.recoveryTimeoutMs ?? 30_000);
    this.halfOpenMaxProbes = Math.max(1, options.halfOpenMaxProbes ?? 1);
    this.now = options.now ?? (() => Date.now());
  }

  getState(): CircuitState {
    if (this.state === "open" && this.openedAtMs !== undefined) {
      if (this.now() - this.openedAtMs >= this.recoveryTimeoutMs) {
        return "half_open";
      }
    }
    return this.state;
  }

  getSnapshot(): CircuitBreakerSnapshot {
    return {
      state: this.getState(),
      consecutiveFailures: this.consecutiveFailures,
      halfOpenInFlight: this.halfOpenInFlight,
      openedAtMs: this.openedAtMs,
      totalTrips: this.totalTrips,
    };
  }

  /**
   * Attempts to acquire execution admission. Returns `{ allowed: true, isProbe }`
   * or `{ allowed: false }`. Atomically accounts for `halfOpenInFlight` to prevent
   * concurrent probe overflow.
   */
  tryAcquire(): { readonly allowed: boolean; readonly isProbe: boolean } {
    const ts = this.now();
    if (this.state === "closed") {
      return { allowed: true, isProbe: false };
    }
    if (this.state === "open") {
      if (this.openedAtMs !== undefined && ts - this.openedAtMs >= this.recoveryTimeoutMs) {
        this.state = "half_open";
        this.halfOpenInFlight = 1;
        return { allowed: true, isProbe: true };
      }
      return { allowed: false, isProbe: false };
    }
    // half_open
    if (this.halfOpenInFlight < this.halfOpenMaxProbes) {
      this.halfOpenInFlight += 1;
      return { allowed: true, isProbe: true };
    }
    return { allowed: false, isProbe: false };
  }

  recordSuccess(isProbe = false): void {
    if (isProbe && this.halfOpenInFlight > 0) {
      this.halfOpenInFlight -= 1;
    }
    if (this.state === "half_open") {
      this.state = "closed";
      this.consecutiveFailures = 0;
      this.halfOpenInFlight = 0;
      this.openedAtMs = undefined;
      return;
    }
    if (this.consecutiveFailures > 0) {
      this.consecutiveFailures = Math.max(0, this.consecutiveFailures - 1);
    }
  }

  recordFailure(error: unknown, isProbe = false): void {
    if (isProbe && this.halfOpenInFlight > 0) {
      this.halfOpenInFlight -= 1;
    }
    if (shouldIgnoreForCircuit(error)) {
      return;
    }
    if (this.state === "half_open") {
      this.state = "open";
      this.openedAtMs = this.now();
      this.halfOpenInFlight = 0;
      this.totalTrips += 1;
      return;
    }
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.failureThreshold) {
      this.state = "open";
      this.openedAtMs = this.now();
      this.totalTrips += 1;
    }
  }

  async execute<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      throw new CancellationError(`Request cancelled before circuit breaker "${this.scopeId}"`, {
        stage: "request",
      });
    }
    const { allowed, isProbe } = this.tryAcquire();
    if (!allowed) {
      throw new ResourceExhaustedError(
        `Circuit breaker "${this.scopeId}" is ${this.getState()}`,
        { stage: "request", retryable: true },
      );
    }
    try {
      const result = await fn();
      this.recordSuccess(isProbe);
      return result;
    } catch (err) {
      this.recordFailure(err, isProbe);
      throw err;
    }
  }

  reset(): void {
    this.state = "closed";
    this.consecutiveFailures = 0;
    this.halfOpenInFlight = 0;
    this.openedAtMs = undefined;
  }
}

/**
 * Registry scoping circuit breakers per `(providerId, modelId, endpointOrigin)` so
 * an unavailable model does not trip unrelated models on the same provider.
 */
export class CircuitBreakerRegistry {
  private readonly breakers = new Map<string, CircuitBreaker>();
  private readonly defaults: CircuitBreakerOptions;

  constructor(defaults: CircuitBreakerOptions = {}) {
    this.defaults = defaults;
  }

  get(scope: {
    readonly providerId: string;
    readonly modelId?: string;
    readonly endpointOrigin?: string;
  }): CircuitBreaker {
    const key = `${scope.providerId}\u0000${scope.endpointOrigin ?? "*"}\u0000${scope.modelId ?? "*"}`;
    let cb = this.breakers.get(key);
    if (cb === undefined) {
      cb = new CircuitBreaker(key, this.defaults);
      this.breakers.set(key, cb);
    }
    return cb;
  }

  resetAll(): void {
    for (const cb of this.breakers.values()) {
      cb.reset();
    }
  }
}

export type { AelvoSdkError };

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
  readonly epoch: number;
  readonly consecutiveFailures: number;
  readonly halfOpenInFlight: number;
  readonly openedAtMs: number | undefined;
  readonly totalTrips: number;
}

function shouldIgnoreForCircuit(err: unknown): boolean {
  return (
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
  );
}

/**
 * 3-state circuit breaker (closed -> open -> half_open) with epoch-isolated
 * half-open probes, deterministic clock injection, and caller-error isolation.
 */
export class CircuitBreaker {
  private state: CircuitState = "closed";
  private epoch = 0;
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
      epoch: this.epoch,
      consecutiveFailures: this.consecutiveFailures,
      halfOpenInFlight: this.halfOpenInFlight,
      openedAtMs: this.openedAtMs,
      totalTrips: this.totalTrips,
    };
  }

  /**
   * Attempts to acquire execution admission. Returns `{ allowed, isProbe, epoch }`.
   */
  tryAcquire(): { readonly allowed: boolean; readonly isProbe: boolean; readonly epoch: number } {
    const ts = this.now();
    if (this.state === "closed") {
      return { allowed: true, isProbe: false, epoch: this.epoch };
    }
    if (this.state === "open") {
      if (this.openedAtMs !== undefined && ts - this.openedAtMs >= this.recoveryTimeoutMs) {
        this.state = "half_open";
        this.epoch += 1;
        this.halfOpenInFlight = 1;
        return { allowed: true, isProbe: true, epoch: this.epoch };
      }
      return { allowed: false, isProbe: false, epoch: this.epoch };
    }
    if (this.halfOpenInFlight < this.halfOpenMaxProbes) {
      this.halfOpenInFlight += 1;
      return { allowed: true, isProbe: true, epoch: this.epoch };
    }
    return { allowed: false, isProbe: false, epoch: this.epoch };
  }

  recordSuccess(isProbe = false, probeEpoch?: number): void {
    if (isProbe) {
      if (probeEpoch !== undefined && probeEpoch !== this.epoch) {
        return; // Stale probe from earlier epoch must not mutate newer breaker state
      }
      if (this.halfOpenInFlight > 0) this.halfOpenInFlight -= 1;
    }
    if (this.state === "half_open") {
      this.state = "closed";
      this.epoch += 1;
      this.consecutiveFailures = 0;
      this.halfOpenInFlight = 0;
      this.openedAtMs = undefined;
      return;
    }
    if (this.consecutiveFailures > 0) {
      this.consecutiveFailures = Math.max(0, this.consecutiveFailures - 1);
    }
  }

  recordFailure(error: unknown, isProbe = false, probeEpoch?: number): void {
    if (isProbe) {
      if (probeEpoch !== undefined && probeEpoch !== this.epoch) {
        return;
      }
      if (this.halfOpenInFlight > 0) this.halfOpenInFlight -= 1;
    }
    if (shouldIgnoreForCircuit(error)) {
      return;
    }
    if (this.state === "open") {
      // Do not extend outage window on concurrent failures from already-open state
      return;
    }
    if (this.state === "half_open") {
      this.state = "open";
      this.epoch += 1;
      this.openedAtMs = this.now();
      this.halfOpenInFlight = 0;
      this.totalTrips += 1;
      return;
    }
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.failureThreshold) {
      this.state = "open";
      this.epoch += 1;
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
    const { allowed, isProbe, epoch } = this.tryAcquire();
    if (!allowed) {
      throw new ResourceExhaustedError(
        `Circuit breaker "${this.scopeId}" is ${this.getState()}`,
        { stage: "request", retryable: true },
      );
    }
    try {
      const result = await fn();
      this.recordSuccess(isProbe, epoch);
      return result;
    } catch (err) {
      this.recordFailure(err, isProbe, epoch);
      throw err;
    }
  }

  reset(): void {
    this.state = "closed";
    this.epoch += 1;
    this.consecutiveFailures = 0;
    this.halfOpenInFlight = 0;
    this.openedAtMs = undefined;
  }
}

/**
 * Registry scoping circuit breakers per `(providerId, endpointOrigin, modelId,
 * region, tenantScope, credentialScope)` to prevent cross-model or cross-tenant bleed.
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
    readonly region?: string;
    readonly tenantScope?: string;
    readonly credentialScope?: string;
  }): CircuitBreaker {
    const key = [
      scope.providerId,
      scope.endpointOrigin ?? "*",
      scope.modelId ?? "*",
      scope.region ?? "*",
      scope.tenantScope ?? "*",
      scope.credentialScope ?? "*",
    ].join("\u0000");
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

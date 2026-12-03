import {
  AelvoSdkError,
  AuthenticationError,
  AuthorizationError,
  BillingError,
  CancellationError,
  InvalidRequestError,
  LocalModelUnavailableError,
  LocalServerUnavailableError,
  ModelUnavailableError,
  QuotaExhaustedError,
  RateLimitError,
  UnsupportedCapabilityError,
  UnsupportedModelError,
  UnsupportedOperationError,
} from "../errors/sdk-error.js";

export type ProviderHealthState =
  | "unknown"
  | "healthy"
  | "degraded"
  | "rate_limited"
  | "unavailable"
  | "auth_blocked"
  | "quota_blocked"
  | "disabled";

export type WorkloadClass =
  | "short"
  | "standard"
  | "reasoning"
  | "realtime"
  | "embedding"
  | "rerank";

export interface HealthScope {
  readonly providerId: string;
  readonly modelId?: string;
  readonly endpointOrigin?: string;
  readonly credentialScope?: string;
  readonly workload?: WorkloadClass;
}

export interface HealthSnapshot {
  readonly state: ProviderHealthState;
  readonly sampleCount: number;
  readonly successCount: number;
  readonly failureCount: number;
  readonly successRate: number;
  readonly recentErrorRate: number;
  readonly ewmaLatencyMs: number | undefined;
  readonly p50LatencyMs: number | undefined;
  readonly p95LatencyMs: number | undefined;
  readonly ewmaFirstTokenMs: number | undefined;
  readonly ewmaQueueDelayMs: number | undefined;
  readonly ewmaThroughputTps: number | undefined;
  readonly consecutiveFailures: number;
  readonly lastObservedAtMs: number | undefined;
  readonly rateLimitedUntilMs: number | undefined;
  readonly stale: boolean;
}

export interface ProviderHealthOptions {
  readonly ewmaAlpha?: number;
  readonly maxSamples?: number;
  readonly observationTtlMs?: number;
  readonly degradedErrorRateThreshold?: number;
  readonly unavailableConsecutiveFailures?: number;
  readonly now?: () => number;
}

interface LatencySample {
  readonly tsMs: number;
  readonly latencyMs: number;
  readonly success: boolean;
}

interface MutableHealthRecord {
  state: ProviderHealthState;
  lastNonDisabledState: ProviderHealthState;
  disabled: boolean;
  totalSuccess: number;
  totalFailure: number;
  consecutiveFailures: number;
  ewmaLatencyMs: number | undefined;
  ewmaFirstTokenMs: number | undefined;
  ewmaQueueDelayMs: number | undefined;
  ewmaThroughputTps: number | undefined;
  lastObservedAtMs: number | undefined;
  rateLimitedUntilMs: number | undefined;
  readonly samples: LatencySample[];
}

function scopeKey(scope: HealthScope): string {
  return [
    scope.providerId,
    scope.endpointOrigin ?? "*",
    scope.modelId ?? "*",
    scope.credentialScope ?? "*",
    scope.workload ?? "*",
  ].join("\u0000");
}

function isCallerInputError(err: unknown): boolean {
  return (
    err instanceof CancellationError ||
    err instanceof InvalidRequestError ||
    err instanceof UnsupportedCapabilityError ||
    err instanceof UnsupportedOperationError ||
    err instanceof UnsupportedModelError
  );
}

/**
 * Passive-first, workload-scoped provider/model health tracker with bounded
 * rolling sample windows, EWMA latency/TTFT/throughput estimation, and
 * explicit error-state classification.
 */
export class ProviderHealthTracker {
  private readonly records = new Map<string, MutableHealthRecord>();
  private readonly alpha: number;
  private readonly maxSamples: number;
  private readonly observationTtlMs: number;
  private readonly degradedErrorRateThreshold: number;
  private readonly unavailableConsecutiveFailures: number;
  private readonly now: () => number;

  constructor(options: ProviderHealthOptions = {}) {
    this.alpha = Math.min(1, Math.max(0.01, options.ewmaAlpha ?? 0.25));
    this.maxSamples = Math.max(8, options.maxSamples ?? 64);
    this.observationTtlMs = Math.max(1_000, options.observationTtlMs ?? 5 * 60_000);
    this.degradedErrorRateThreshold = options.degradedErrorRateThreshold ?? 0.25;
    this.unavailableConsecutiveFailures = Math.max(1, options.unavailableConsecutiveFailures ?? 3);
    this.now = options.now ?? (() => Date.now());
  }

  private getOrCreate(scope: HealthScope): MutableHealthRecord {
    const key = scopeKey(scope);
    let rec = this.records.get(key);
    if (rec === undefined) {
      rec = {
        state: "unknown",
        lastNonDisabledState: "unknown",
        disabled: false,
        totalSuccess: 0,
        totalFailure: 0,
        consecutiveFailures: 0,
        ewmaLatencyMs: undefined,
        ewmaFirstTokenMs: undefined,
        ewmaQueueDelayMs: undefined,
        ewmaThroughputTps: undefined,
        lastObservedAtMs: undefined,
        rateLimitedUntilMs: undefined,
        samples: [],
      };
      this.records.set(key, rec);
    }
    return rec;
  }

  private updateEwma(prev: number | undefined, value: number | undefined): number | undefined {
    if (value === undefined || !Number.isFinite(value) || value < 0) return prev;
    if (prev === undefined) return value;
    return this.alpha * value + (1 - this.alpha) * prev;
  }

  private pushSample(rec: MutableHealthRecord, sample: LatencySample): void {
    rec.samples.push(sample);
    if (rec.samples.length > this.maxSamples) {
      rec.samples.shift();
    }
  }

  setDisabled(scope: HealthScope, disabled: boolean): void {
    const rec = this.getOrCreate(scope);
    if (disabled && !rec.disabled) {
      rec.lastNonDisabledState = rec.state;
    }
    rec.disabled = disabled;
    rec.state = disabled ? "disabled" : rec.lastNonDisabledState;
  }

  recordSuccess(
    scope: HealthScope,
    metrics: {
      readonly latencyMs: number;
      readonly firstTokenMs?: number;
      readonly queueDelayMs?: number;
      readonly throughputTps?: number;
    },
  ): void {
    const tsMs = this.now();
    const rec = this.getOrCreate(scope);
    rec.totalSuccess += 1;
    rec.consecutiveFailures = 0;
    rec.rateLimitedUntilMs = undefined;
    rec.lastObservedAtMs = tsMs;
    rec.ewmaLatencyMs = this.updateEwma(rec.ewmaLatencyMs, metrics.latencyMs);
    rec.ewmaFirstTokenMs = this.updateEwma(rec.ewmaFirstTokenMs, metrics.firstTokenMs);
    rec.ewmaQueueDelayMs = this.updateEwma(rec.ewmaQueueDelayMs, metrics.queueDelayMs);
    rec.ewmaThroughputTps = this.updateEwma(rec.ewmaThroughputTps, metrics.throughputTps);
    this.pushSample(rec, { tsMs, latencyMs: metrics.latencyMs, success: true });

    if (!rec.disabled) {
      const errRate = this.computeRecentErrorRate(rec, tsMs);
      rec.state = errRate >= this.degradedErrorRateThreshold ? "degraded" : "healthy";
    }
  }

  recordFailure(
    scope: HealthScope,
    error: unknown,
    metrics: { readonly latencyMs?: number; readonly retryAfterMs?: number } = {},
  ): void {
    if (isCallerInputError(error)) {
      return;
    }

    const tsMs = this.now();
    const rec = this.getOrCreate(scope);
    rec.totalFailure += 1;
    rec.consecutiveFailures += 1;
    rec.lastObservedAtMs = tsMs;
    this.pushSample(rec, {
      tsMs,
      latencyMs: metrics.latencyMs ?? 0,
      success: false,
    });

    if (rec.disabled) {
      rec.state = "disabled";
      return;
    }

    if (error instanceof AuthenticationError || error instanceof AuthorizationError) {
      rec.state = "auth_blocked";
      return;
    }
    if (error instanceof BillingError || error instanceof QuotaExhaustedError) {
      rec.state = "quota_blocked";
      return;
    }
    if (error instanceof RateLimitError) {
      rec.state = "rate_limited";
      const rawRetryAfter =
        metrics.retryAfterMs ??
        (error instanceof AelvoSdkError ? error.retryAfterMs : undefined) ??
        5_000;
      const retryAfter = Number.isFinite(rawRetryAfter) && rawRetryAfter >= 0 ? rawRetryAfter : 5_000;
      rec.rateLimitedUntilMs = tsMs + retryAfter;
      return;
    }
    if (
      error instanceof LocalServerUnavailableError ||
      error instanceof LocalModelUnavailableError ||
      error instanceof ModelUnavailableError ||
      rec.consecutiveFailures >= this.unavailableConsecutiveFailures
    ) {
      rec.state = "unavailable";
      return;
    }

    const errRate = this.computeRecentErrorRate(rec, tsMs);
    rec.state = errRate >= this.degradedErrorRateThreshold || rec.consecutiveFailures >= 2 ? "degraded" : "healthy";
  }

  /**
   * Opt-in active health probe (never called automatically and never runs paid inference).
   */
  async runActiveProbe(
    scope: HealthScope,
    probe: () => Promise<boolean>,
  ): Promise<HealthSnapshot> {
    const t0 = this.now();
    try {
      const ok = await probe();
      const latencyMs = Math.max(0, this.now() - t0);
      if (ok) {
        this.recordSuccess(scope, { latencyMs });
      } else {
        this.recordFailure(
          scope,
          new ModelUnavailableError("Active health probe returned unhealthy", {
            providerId: scope.providerId,
            stage: "connect",
          }),
          { latencyMs },
        );
      }
    } catch (err) {
      this.recordFailure(scope, err, { latencyMs: Math.max(0, this.now() - t0) });
    }
    return this.getSnapshot(scope);
  }

  private computeRecentErrorRate(rec: MutableHealthRecord, tsMs: number): number {
    const valid = rec.samples.filter((s) => tsMs - s.tsMs <= this.observationTtlMs);
    if (valid.length === 0) return 0;
    let failures = 0;
    for (const s of valid) {
      if (!s.success) failures += 1;
    }
    return failures / valid.length;
  }

  getSnapshot(scope: HealthScope): HealthSnapshot {
    const tsMs = this.now();
    const rec = this.records.get(scopeKey(scope));
    if (rec === undefined) {
      return {
        state: "unknown",
        sampleCount: 0,
        successCount: 0,
        failureCount: 0,
        successRate: 1,
        recentErrorRate: 0,
        ewmaLatencyMs: undefined,
        p50LatencyMs: undefined,
        p95LatencyMs: undefined,
        ewmaFirstTokenMs: undefined,
        ewmaQueueDelayMs: undefined,
        ewmaThroughputTps: undefined,
        consecutiveFailures: 0,
        lastObservedAtMs: undefined,
        rateLimitedUntilMs: undefined,
        stale: true,
      };
    }

    const stale =
      rec.lastObservedAtMs === undefined ||
      tsMs - rec.lastObservedAtMs > this.observationTtlMs;

    let effectiveState = rec.state;
    if (
      effectiveState === "rate_limited" &&
      rec.rateLimitedUntilMs !== undefined &&
      tsMs >= rec.rateLimitedUntilMs
    ) {
      effectiveState = "degraded";
    } else if (effectiveState === "unavailable" && stale) {
      effectiveState = "unknown";
    }

    const validSuccessLatencies = rec.samples
      .filter((s) => s.success && tsMs - s.tsMs <= this.observationTtlMs)
      .map((s) => s.latencyMs)
      .sort((a, b) => a - b);

    const p50LatencyMs =
      validSuccessLatencies.length === 0
        ? undefined
        : validSuccessLatencies[Math.floor(0.5 * (validSuccessLatencies.length - 1))];
    const p95LatencyMs =
      validSuccessLatencies.length === 0
        ? undefined
        : validSuccessLatencies[Math.floor(0.95 * (validSuccessLatencies.length - 1))];

    const total = rec.totalSuccess + rec.totalFailure;
    const recentErrorRate = this.computeRecentErrorRate(rec, tsMs);

    return {
      state: effectiveState,
      sampleCount: total,
      successCount: rec.totalSuccess,
      failureCount: rec.totalFailure,
      successRate: total === 0 ? 1 : rec.totalSuccess / total,
      recentErrorRate,
      ewmaLatencyMs: rec.ewmaLatencyMs,
      p50LatencyMs,
      p95LatencyMs,
      ewmaFirstTokenMs: rec.ewmaFirstTokenMs,
      ewmaQueueDelayMs: rec.ewmaQueueDelayMs,
      ewmaThroughputTps: rec.ewmaThroughputTps,
      consecutiveFailures: rec.consecutiveFailures,
      lastObservedAtMs: rec.lastObservedAtMs,
      rateLimitedUntilMs: rec.rateLimitedUntilMs,
      stale,
    };
  }

  isEligible(scope: HealthScope): boolean {
    const snap = this.getSnapshot(scope);
    return (
      snap.state === "unknown" ||
      snap.state === "healthy" ||
      snap.state === "degraded"
    );
  }
}

import type { RealtimeRecoveryConfig } from "../contracts/realtime.js";
import { computeBackoffDelayMs, sleepWithCancellation, type RetryPolicy } from "../core/retry.js";
import {
  AelvoSdkError,
  AuthenticationError,
  AuthorizationError,
  BillingError,
  CancellationError,
  InvalidConfigError,
  InvalidProtocolResponseError,
  InvalidRequestError,
  QuotaExhaustedError,
  UnsupportedCapabilityError,
  UnsupportedModelError,
} from "../errors/sdk-error.js";

export class RealtimeRecoveryPolicy {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly maxTotalDurationMs: number;
  readonly allowReplacementSession: boolean;
  private readonly randomFn: () => number;

  constructor(config: RealtimeRecoveryConfig = {}, randomFn: () => number = Math.random) {
    this.maxAttempts = Math.max(0, Math.min(10, config.maxAttempts ?? 3));
    this.baseDelayMs = Math.max(0, config.baseDelayMs ?? 250);
    this.maxDelayMs = Math.max(this.baseDelayMs, config.maxDelayMs ?? 4_000);
    this.maxTotalDurationMs = Math.max(0, config.maxTotalDurationMs ?? 30_000);
    this.allowReplacementSession = config.allowReplacementSession ?? true;
    this.randomFn = randomFn;
  }

  shouldRetry(error: unknown): boolean {
    if (
      error instanceof AuthenticationError ||
      error instanceof AuthorizationError ||
      error instanceof BillingError ||
      error instanceof QuotaExhaustedError ||
      error instanceof UnsupportedModelError ||
      error instanceof UnsupportedCapabilityError ||
      error instanceof InvalidRequestError ||
      error instanceof InvalidConfigError ||
      error instanceof InvalidProtocolResponseError ||
      error instanceof CancellationError
    ) {
      return false;
    }
    if (error instanceof AelvoSdkError) {
      return error.retryable;
    }
    return false;
  }

  delayMs(attemptIndex: number, retryAfterMs?: number): number {
    const policy: RetryPolicy = {
      maxAttempts: this.maxAttempts,
      baseDelayMs: this.baseDelayMs,
      maxDelayMs: this.maxDelayMs,
      maxTotalElapsedMs: this.maxTotalDurationMs,
      maxRetryAfterMs: this.maxDelayMs,
      jitter: true,
    };
    return computeBackoffDelayMs(attemptIndex, policy, retryAfterMs, this.randomFn);
  }

  async waitBeforeReconnect(delayMs: number, signal?: AbortSignal): Promise<void> {
    await sleepWithCancellation(delayMs, signal);
  }
}

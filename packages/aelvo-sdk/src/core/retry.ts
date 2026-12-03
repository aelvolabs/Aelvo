import { AelvoSdkError, CancellationError } from "../errors/sdk-error.js";

export interface RetryPolicy {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly maxTotalElapsedMs: number;
  readonly maxRetryAfterMs: number;
  readonly jitter?: boolean;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 2, // Conservative default: 1 initial attempt + 1 retry
  baseDelayMs: 300,
  maxDelayMs: 5_000,
  maxTotalElapsedMs: 15_000,
  maxRetryAfterMs: 10_000,
  jitter: true,
};

export function isErrorRetryable(error: unknown, hasEmittedOutput = false): boolean {
  // Never replay automatically once partial output has been delivered to consumer
  if (hasEmittedOutput) return false;
  if (error instanceof AelvoSdkError) {
    return error.retryable;
  }
  return false;
}

export function computeBackoffDelayMs(
  attemptIndex: number,
  policy: RetryPolicy,
  retryAfterMs?: number,
  randomFn: () => number = Math.random,
): number {
  if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
    return Math.min(retryAfterMs, policy.maxRetryAfterMs);
  }
  const exp = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** Math.max(0, attemptIndex));
  if (policy.jitter === false) return Math.round(exp);
  return Math.round(randomFn() * exp);
}

export async function sleepWithCancellation(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) {
    throw new CancellationError("Cancelled during retry backoff");
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = (): void => {
      cleanup();
      reject(new CancellationError("Cancelled during retry backoff"));
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function executeWithRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options: {
    readonly policy?: Partial<RetryPolicy>;
    readonly signal?: AbortSignal;
    readonly hasEmittedOutput?: () => boolean;
    readonly randomFn?: () => number;
  } = {},
): Promise<T> {
  const policy: RetryPolicy = { ...DEFAULT_RETRY_POLICY, ...options.policy };
  const maxAttempts = Number.isFinite(policy.maxAttempts)
    ? Math.min(100, Math.max(1, Math.floor(policy.maxAttempts)))
    : 1;
  const startedAt = Date.now();
  let lastError: unknown;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (options.signal?.aborted) {
      throw new CancellationError("Operation cancelled before attempt");
    }

    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;
      const emitted = options.hasEmittedOutput?.() ?? false;
      if (!isErrorRetryable(error, emitted) || attempt + 1 >= maxAttempts) {
        throw error;
      }

      const retryAfterMs = error instanceof AelvoSdkError ? error.retryAfterMs : undefined;
      const delayMs = computeBackoffDelayMs(attempt, policy, retryAfterMs, options.randomFn);
      const elapsed = Date.now() - startedAt;
      if (elapsed + delayMs > policy.maxTotalElapsedMs) {
        throw error;
      }

      await sleepWithCancellation(delayMs, options.signal);
    }
  }

  throw lastError;
}

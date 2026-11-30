import { describe, expect, it } from "vitest";
import {
  AuthenticationError,
  CancellationError,
  CancellationTracker,
  RateLimitError,
  executeWithRetry,
  isErrorRetryable,
} from "../src/index.js";

describe("Retry and cancellation guarantees", () => {
  it("retries transient RateLimitError within budget and respects Retry-After cap", async () => {
    let attempts = 0;
    const result = await executeWithRetry(
      async () => {
        attempts++;
        if (attempts < 2) {
          throw new RateLimitError("slow down", {
            providerId: "test",
            httpStatus: 429,
            stage: "response",
            retryAfterMs: 25,
          });
        }
        return "ok";
      },
      {
        policy: { maxAttempts: 3, maxRetryAfterMs: 50 },
        randomFn: () => 0.5,
      },
    );

    expect(result).toBe("ok");
    expect(attempts).toBe(2);
  });

  it("never retries AuthenticationError or post-output partial failures", async () => {
    let authAttempts = 0;
    await expect(
      executeWithRetry(async () => {
        authAttempts++;
        throw new AuthenticationError("invalid key", {
          providerId: "test",
          httpStatus: 401,
          stage: "auth",
        });
      }),
    ).rejects.toThrowError(AuthenticationError);
    expect(authAttempts).toBe(1);

    let partialAttempts = 0;
    let emitted = false;
    await expect(
      executeWithRetry(
        async () => {
          partialAttempts++;
          emitted = true;
          throw new RateLimitError("mid-stream limit", {
            providerId: "test",
            httpStatus: 429,
            stage: "stream_parse",
          });
        },
        {
          policy: { maxAttempts: 3 },
          hasEmittedOutput: () => emitted,
        },
      ),
    ).rejects.toThrowError(RateLimitError);
    expect(partialAttempts).toBe(1);
    expect(isErrorRetryable(new RateLimitError("x", { stage: "response" }), true)).toBe(false);
  });

  it("cancels cleanly during retry backoff without leaking timers", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 15);

    await expect(
      executeWithRetry(
        async () => {
          throw new RateLimitError("wait", {
            providerId: "test",
            httpStatus: 429,
            stage: "response",
            retryAfterMs: 5_000,
          });
        },
        {
          policy: { maxAttempts: 3, maxRetryAfterMs: 5_000 },
          signal: ac.signal,
        },
      ),
    ).rejects.toThrowError(CancellationError);
  });

  it("tracks truthful cancellation states without faking remote confirmation", () => {
    const tracker = new CancellationTracker();
    expect(tracker.status).toBe("active");
    tracker.markRequested();
    expect(tracker.status).toBe("cancellation_requested");
    tracker.markStreamStopped();
    expect(tracker.status).toBe("stream_stopped");
    tracker.markRemoteUnknown();
    expect(tracker.status).toBe("remote_unknown");
  });
});

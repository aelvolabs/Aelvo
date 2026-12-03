import { describe, expect, it } from "vitest";
import {
  BudgetManager,
  UsageLedger,
  estimateCostFromPricing,
} from "../src/accounting/index.js";
import {
  RequestCoalescer,
  ResponseCache,
  buildResponseCacheKey,
} from "../src/cache/index.js";
import { assertContextFits, evaluateContextBudget } from "../src/context/index.js";
import {
  AuthenticationError,
  CancellationError,
  InvalidRequestError,
  RateLimitError,
  ResourceExhaustedError,
  TimeoutError,
} from "../src/errors/sdk-error.js";
import {
  AdaptiveRateLimiter,
  CircuitBreaker,
  CircuitBreakerRegistry,
  ProviderHealthTracker,
} from "../src/resilience/index.js";

describe("Resilience, accounting, context budget, and response cache", () => {
  it("tracks workload-isolated health, EWMA latency, rate-limit cooldown, and ignores caller input errors", () => {
    let clock = 1_000;
    const health = new ProviderHealthTracker({ now: () => clock, ewmaAlpha: 0.5 });

    health.recordSuccess({ providerId: "openai", modelId: "gpt-4o", workload: "short" }, { latencyMs: 100 });
    health.recordSuccess({ providerId: "openai", modelId: "gpt-4o", workload: "short" }, { latencyMs: 200 });
    health.recordSuccess({ providerId: "openai", modelId: "gpt-4o", workload: "reasoning" }, { latencyMs: 4_000 });

    const shortSnap = health.getSnapshot({ providerId: "openai", modelId: "gpt-4o", workload: "short" });
    const reasonSnap = health.getSnapshot({ providerId: "openai", modelId: "gpt-4o", workload: "reasoning" });
    expect(shortSnap.ewmaLatencyMs).toBe(150);
    expect(reasonSnap.ewmaLatencyMs).toBe(4_000);

    // Caller InvalidRequestError must not degrade provider health
    health.recordFailure({ providerId: "openai", modelId: "gpt-4o", workload: "short" }, new InvalidRequestError("bad", { stage: "validation" }));
    expect(health.getSnapshot({ providerId: "openai", modelId: "gpt-4o", workload: "short" }).state).toBe("healthy");

    // RateLimitError respects retryAfterMs and recovers after cooldown
    health.recordFailure(
      { providerId: "openai", modelId: "gpt-4o", workload: "short" },
      new RateLimitError("429", { providerId: "openai", stage: "response", retryAfterMs: 500 }),
    );
    expect(health.getSnapshot({ providerId: "openai", modelId: "gpt-4o", workload: "short" }).state).toBe("rate_limited");
    clock += 600;
    expect(health.getSnapshot({ providerId: "openai", modelId: "gpt-4o", workload: "short" }).state).toBe("degraded");

    // AuthenticationError marks auth_blocked
    health.recordFailure({ providerId: "anthropic", modelId: "claude-sonnet-4-5" }, new AuthenticationError("bad key", { providerId: "anthropic", stage: "connect" }));
    expect(health.isEligible({ providerId: "anthropic", modelId: "claude-sonnet-4-5" })).toBe(false);
  });

  it("enforces circuit-breaker state transitions, strict half-open probe concurrency, and model isolation", () => {
    let clock = 10_000;
    const registry = new CircuitBreakerRegistry({
      failureThreshold: 2,
      recoveryTimeoutMs: 1_000,
      halfOpenMaxProbes: 1,
      now: () => clock,
    });

    const m1 = registry.get({ providerId: "google", modelId: "gemini-2.5-flash" });
    const m2 = registry.get({ providerId: "google", modelId: "gemini-2.5-pro" });

    // Caller errors do not trip breaker
    m1.recordFailure(new InvalidRequestError("bad input", { stage: "validation" }));
    m1.recordFailure(new CancellationError("aborted", { stage: "request" }));
    expect(m1.getState()).toBe("closed");

    // 2 transient failures trip m1, leaving m2 closed
    m1.recordFailure(new TimeoutError("t1", { providerId: "google", stage: "request" }));
    m1.recordFailure(new TimeoutError("t2", { providerId: "google", stage: "request" }));
    expect(m1.getState()).toBe("open");
    expect(m2.getState()).toBe("closed");
    expect(m1.tryAcquire().allowed).toBe(false);

    // After cooldown, strictly 1 half-open probe is permitted at a time
    clock += 1_000;
    const probe1 = m1.tryAcquire();
    const probe2 = m1.tryAcquire();
    expect(probe1).toMatchObject({ allowed: true, isProbe: true });
    expect(probe2).toMatchObject({ allowed: false, isProbe: false });

    m1.recordSuccess(true);
    expect(m1.getState()).toBe("closed");

    // Probe failure re-opens immediately
    const cb = new CircuitBreaker("test", { failureThreshold: 1, recoveryTimeoutMs: 500, now: () => clock });
    cb.recordFailure(new TimeoutError("err", { stage: "request" }));
    clock += 500;
    const p = cb.tryAcquire();
    expect(p.allowed).toBe(true);
    cb.recordFailure(new TimeoutError("probe failed", { stage: "request" }), true);
    expect(cb.getState()).toBe("open");
  });

  it("enforces dual RPM + TPM admission atomically without draining RPM by token count, and reconciles usage", async () => {
    const clock = 1_000;
    const limiter = new AdaptiveRateLimiter(
      { requestsPerMinute: 3, tokensPerMinute: 1_000, maxConcurrent: 2, maxQueueSize: 1, queueTimeoutMs: 50 },
      () => clock,
    );
    const scope = { providerId: "openai", modelId: "gpt-4o" };

    // Request 1 reserves 500 tokens: must consume ONLY 1 RPM (not 500!)
    const p1 = await limiter.acquire(scope, { estimatedTokens: 500 });
    const p2 = await limiter.acquire(scope, { estimatedTokens: 400 });
    p1.reconcileTokens(200); // refunds 300 tokens
    p1.release();
    p2.release();

    // Request 3 still has 1 RPM left and 400 TPM left (1000 - 200 - 400 = 400)
    const p3 = await limiter.acquire(scope, { estimatedTokens: 350 });
    p3.release();

    // Request 4 hits RPM=0 -> queues and times out
    await expect(limiter.acquire(scope, { estimatedTokens: 10 })).rejects.toBeInstanceOf(TimeoutError);

    // Pre-cancelled signal rejects immediately
    const ac = new AbortController();
    ac.abort();
    await expect(limiter.acquire(scope, { signal: ac.signal })).rejects.toBeInstanceOf(CancellationError);
  });

  it("deduplicates usage by requestId and prevents concurrent budget oversubscription", () => {
    const pricing = {
      inputPerMillion: 10,
      outputPerMillion: 30,
      currency: "USD",
      effectiveDate: "2026-01-01",
    };
    const est = estimateCostFromPricing(pricing, { inputTokens: 1_000, outputTokens: 1_000 });
    expect(est?.cost).toBeCloseTo(0.04, 6);

    const ledger = new UsageLedger();
    ledger.recordFromMetadata({
      requestId: "r1",
      attemptId: "r1_a0",
      providerId: "openai",
      modelId: "gpt-4o",
      operation: "generate",
      usage: { inputTokens: 100, outputTokens: 50 },
      pricing,
      settled: false,
      succeeded: true,
    });
    // Cumulative overwrite within the same attemptId does not double-count
    ledger.recordFromMetadata({
      requestId: "r1",
      attemptId: "r1_a0",
      providerId: "openai",
      modelId: "gpt-4o",
      operation: "generate",
      usage: { inputTokens: 100, outputTokens: 80 },
      pricing,
      settled: true,
      succeeded: true,
    });
    expect(ledger.getTotals().outputTokens).toBe(80);
    expect(ledger.getTotals().requestCount).toBe(1);

    // Distinct billable attemptId under the same requestId (e.g. fallback after partial stream) accumulates
    ledger.recordFromMetadata({
      requestId: "r1",
      attemptId: "r1_a1",
      providerId: "openai",
      modelId: "gpt-4o",
      operation: "generate",
      usage: { inputTokens: 100, outputTokens: 50 },
      pricing,
      settled: true,
      succeeded: true,
    });
    expect(ledger.getTotals().outputTokens).toBe(130);
    expect(ledger.getTotals().requestCount).toBe(1);
    expect(ledger.getTotals().attemptCount).toBe(2);

    const budget = new BudgetManager({ maxTotalCost: 0.05 });
    const r1 = budget.reserve(0.03);
    expect(() => budget.reserve(0.03)).toThrow(ResourceExhaustedError);
    r1.reconcile(0.02);
    const r2 = budget.reserve(0.03);
    r2.release();
    expect(budget.getSnapshot().remainingCost).toBeCloseTo(0.03, 6);
  });

  it("evaluates context budgets without mutating prompts, enforces cache isolation, and coalesces with independent cancellation", async () => {
    const req = {
      model: "gpt-4o",
      systemInstruction: "You are helpful.",
      messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "A".repeat(400) }] }],
      options: { maxOutputTokens: 100, temperature: 0 },
    };

    const diag = evaluateContextBudget({ request: req, maxContextTokens: 150 });
    expect(diag.fits).toBe(false);
    expect(() => assertContextFits(diag, "openai")).toThrow(InvalidRequestError);

    // Cache disabled by default
    const disabledCache = new ResponseCache();
    expect(disabledCache.enabled).toBe(false);

    let clock = 1_000;
    const cache = new ResponseCache({ enabled: true, maxEntries: 2, ttlMs: 500, now: () => clock });
    const ctxA = { providerId: "openai", endpointOrigin: "https://api.openai.com", modelId: "gpt-4o", tenantScope: "t1" };
    const ctxB = { ...ctxA, tenantScope: "t2" };

    const keyA = buildResponseCacheKey(req, ctxA);
    expect(keyA).not.toContain("helpful");
    expect(keyA).not.toBe(buildResponseCacheKey(req, ctxB));

    cache.set(req, ctxA, {
      providerId: "openai",
      modelId: "gpt-4o",
      message: { role: "assistant", content: [{ type: "text", text: "cached" }] },
      text: "cached",
      toolCalls: [],
      finishReason: "stop",
    });

    expect(cache.get(req, ctxA).hit).toBe(true);
    expect(cache.get(req, ctxB).hit).toBe(false); // Tenant isolation
    clock += 600;
    expect(cache.get(req, ctxA).hit).toBe(false); // TTL expiry

    // Independent consumer cancellation in RequestCoalescer
    const coalescer = new RequestCoalescer();
    let calls = 0;
    const ac1 = new AbortController();
    const ac2 = new AbortController();

    const p1 = coalescer.execute(
      "k1",
      async (sig) => {
        calls += 1;
        await new Promise((r) => setTimeout(r, 40));
        if (sig.aborted) throw new Error("shared aborted");
        return "ok";
      },
      ac1.signal,
    );
    const p2 = coalescer.execute(
      "k1",
      async () => "should-not-run",
      ac2.signal,
    );

    ac1.abort();
    await expect(p1).rejects.toBeInstanceOf(CancellationError);
    expect(await p2).toBe("ok");
    expect(calls).toBe(1);
  });
});

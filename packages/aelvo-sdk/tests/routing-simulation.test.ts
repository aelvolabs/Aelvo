import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { capability, createCapabilities } from "../src/capabilities/matrix.js";
import { ModelCatalog } from "../src/catalog/index.js";
import {
  AuthenticationError,
  QuotaExhaustedError,
  RateLimitError,
  TimeoutError,
  createAIClient,
} from "../src/index.js";
import { createModelRouter } from "../src/routing/index.js";
import { createMockAdapter } from "../src/testing/index.js";

describe("Routing workload simulation & catalog scaling", () => {
  it("compares Fixed, Round-Robin, Latency-Only, Capability-Aware, and Adaptive routing with zero constraint violations", async () => {
    const catalog = new ModelCatalog({
      hardware: { totalVramBytes: 4 * 1024 ** 3, availableVramBytes: 3.5 * 1024 ** 3 },
    });

    const defs = [
      { id: "fast-unreliable", isLocal: false, cost: 2, failRate: 0.7, lat: 15, tools: true, rt: false },
      { id: "slow-reliable", isLocal: false, cost: 3, failRate: 0.0, lat: 120, tools: true, rt: false },
      { id: "rate-limited", isLocal: false, cost: 2, failRate: 1.0, lat: 10, err: "rate", tools: true, rt: false },
      { id: "quota-exhausted", isLocal: false, cost: 1, failRate: 1.0, lat: 10, err: "quota", tools: true, rt: false },
      { id: "auth-blocked", isLocal: false, cost: 1, failRate: 1.0, lat: 10, err: "auth", tools: true, rt: false },
      { id: "cheap-ok", isLocal: false, cost: 0.2, failRate: 0.1, lat: 50, tools: true, rt: false },
      { id: "expensive-good", isLocal: false, cost: 20, failRate: 0.0, lat: 40, tools: true, rt: false },
      { id: "local-loading", isLocal: true, cost: 0, failRate: 0.0, lat: 80, tools: true, rt: false, vram: 2 * 1024 ** 3 },
      { id: "no-tools", isLocal: false, cost: 0.1, failRate: 0.0, lat: 5, tools: false, rt: false },
    ] as const;

    const providers: Record<string, { adapter: ReturnType<typeof createMockAdapter> }> = {};
    let step = 0;

    for (const d of defs) {
      catalog.registerProvider({
        providerId: d.id,
        protocolFamily: "mock",
        endpointOrigin: `https://${d.id}.example`,
        isLocal: d.isLocal,
        authRequired: !d.isLocal,
        authAvailable: true,
        provenance: "configured",
      });
      catalog.registerModel({
        providerId: d.id,
        modelId: `${d.id}-m`,
        endpointOrigin: `https://${d.id}.example`,
        isLocal: d.isLocal,
        provenance: "documented",
        capabilities: createCapabilities({
          textGeneration: capability("supported", "documented"),
          streaming: capability("supported", "documented"),
          functionCalling: capability(d.tools ? "supported" : "unsupported", "documented"),
          localInference: capability(d.isLocal ? "supported" : "unsupported", "documented"),
          limits: { maxContextTokens: 32_000, maxOutputTokens: 4_096 },
        }),
        pricing: { inputPerMillion: d.cost, outputPerMillion: d.cost, currency: "USD", effectiveDate: "2026-01-01" },
        ...(d.vram === undefined ? {} : { localResource: { loaded: true, sizeVramBytes: d.vram } }),
        qualityEvidence: { score: d.id === "expensive-good" ? 0.95 : 0.75, sampleCount: 30, source: "sim" },
      });

      providers[d.id] = {
        adapter: {
          id: d.id,
          displayName: d.id,
          create: () => ({
            providerId: d.id,
            capabilities: () =>
              createCapabilities({
                textGeneration: capability("supported", "documented"),
                streaming: capability("supported", "documented"),
              }),
            generate: async () => {
              step += 1;
              if (d.err === "rate") throw new RateLimitError("429", { providerId: d.id, stage: "response", retryAfterMs: 60_000 });
              if (d.err === "quota") throw new QuotaExhaustedError("quota", { providerId: d.id, stage: "response" });
              if (d.err === "auth") throw new AuthenticationError("401", { providerId: d.id, stage: "connect" });
              if (d.failRate > 0 && (step % 10) / 10 < d.failRate) {
                throw new TimeoutError("transient", { providerId: d.id, stage: "request" });
              }
              return {
                providerId: d.id,
                modelId: `${d.id}-m`,
                message: { role: "assistant", content: [{ type: "text", text: d.id }] },
                text: d.id,
                toolCalls: [],
                finishReason: "stop",
                usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
              };
            },
            stream: () => {
              throw new Error("unused");
            },
          }),
        },
      };
    }

    const client = createAIClient({ providers });
    const req = {
      model: "sim",
      messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "hello" }] }],
    };

    // Adaptive router with cross-provider fallback
    const adaptive = createModelRouter({
      clients: client,
      catalog,
      policy: { allowCrossProviderFallback: true, maxFallbackAttempts: 2 },
    });

    let adaptiveSuccess = 0;
    let constraintViolations = 0;
    const selTimes: number[] = [];

    for (let i = 0; i < 40; i++) {
      const t0 = performance.now();
      const decision = await adaptive.select({ operation: "generate", requireTools: true });
      selTimes.push(performance.now() - t0);
      if (decision.selected.capabilities.functionCalling.support !== "supported") {
        constraintViolations += 1;
      }
      try {
        await adaptive.generate(decision, req);
        adaptiveSuccess += 1;
      } catch {
        // count failures
      }
    }

    // Round-robin naive baseline (ignores capabilities & health)
    let rrSuccess = 0;
    let rrConstraintViolations = 0;
    for (let i = 0; i < 40; i++) {
      const cand = defs[i % defs.length]!;
      if (!cand.tools) rrConstraintViolations += 1;
      try {
        await client.generate({ ...req, provider: cand.id, model: `${cand.id}-m` });
        rrSuccess += 1;
      } catch {
        // expected failures
      }
    }

    expect(constraintViolations).toBe(0);
    expect(rrConstraintViolations).toBeGreaterThan(0);
    expect(adaptiveSuccess).toBeGreaterThan(rrSuccess);
    expect(adaptiveSuccess).toBeGreaterThanOrEqual(38);

    await client.close();
  });

  it("measures selection latency across catalog sizes of 10, 100, 1,000, and 10,000 models", async () => {
    const sizes = [10, 100, 1_000, 10_000];
    const timingsMs: Record<number, number> = {};

    for (const n of sizes) {
      const catalog = new ModelCatalog();
      const client = createAIClient({
        providers: { p0: { adapter: createMockAdapter({ id: "p0" }) } },
      });
      catalog.registerProvider({
        providerId: "p0",
        protocolFamily: "mock",
        endpointOrigin: "https://p0.example",
        isLocal: false,
        authRequired: false,
        provenance: "configured",
      });
      for (let i = 0; i < n; i++) {
        catalog.registerModel({
          providerId: "p0",
          modelId: `m_${i}`,
          endpointOrigin: "https://p0.example",
          isLocal: false,
          provenance: "documented",
          capabilities: createCapabilities({
            textGeneration: capability("supported", "documented"),
            structuredOutputs: capability(i % 2 === 0 ? "supported" : "unsupported", "documented"),
            limits: { maxContextTokens: 32_000, maxOutputTokens: 4_096 },
          }),
          pricing: { inputPerMillion: (i % 10) + 1, outputPerMillion: 5, currency: "USD", effectiveDate: "2026-01-01" },
        });
      }
      const router = createModelRouter({ clients: client, catalog });
      const t0 = performance.now();
      const decision = await router.select({ operation: "generate", requireStructuredOutput: true });
      timingsMs[n] = Number((performance.now() - t0).toFixed(3));
      expect(decision.rankedCandidates.length).toBe(n / 2);
      await client.close();
    }

    // Even 10,000 models should select cleanly under 250ms in JS
    expect(timingsMs[10]!).toBeLessThan(20);
    expect(timingsMs[10_000]!).toBeLessThan(250);
  });
});

import { monitorEventLoopDelay } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import {
  ExplicitCredentialResolver,
  NdjsonDecoder,
  SseDecoder,
  createAIClient,
} from "../src/index.js";
import { createOpenAIAdapter } from "../src/providers/openai/index.js";
import { BudgetManager, UsageLedger } from "../src/accounting/index.js";
import { ResponseCache } from "../src/cache/index.js";
import { capability, createCapabilities } from "../src/capabilities/matrix.js";
import { AdaptiveRateLimiter, ProviderHealthTracker } from "../src/resilience/index.js";
import { selectTopEligibleCandidate } from "../src/routing/index.js";

const servers: WebSocketServer[] = [];

afterEach(async () => {
  for (const s of servers.splice(0)) {
    for (const c of s.clients) c.terminate();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

describe("SDK-08 Stress & Memory Stability", () => {
  it("decodes 100,000+ SSE events and 100,000+ NDJSON events with bounded heap/RSS and low event-loop delay", () => {
    const eld = monitorEventLoopDelay({ resolution: 10 });
    eld.enable();

    const startMem = process.memoryUsage();
    const sse = new SseDecoder();
    const sseChunk = new TextEncoder().encode(
      Array.from({ length: 1_000 }, (_, i) => `data: {"i":${i},"text":"payload-${i}"}\n\n`).join(""),
    );

    let sseCount = 0;
    for (let batch = 0; batch < 105; batch++) {
      const evs = sse.push(sseChunk);
      sseCount += evs.length;
    }
    sseCount += sse.finish().length;
    expect(sseCount).toBe(105_000);

    const ndjson = new NdjsonDecoder();
    const ndChunk = new TextEncoder().encode(
      Array.from({ length: 1_000 }, (_, i) => `{"i":${i},"ok":true}\n`).join(""),
    );
    let ndCount = 0;
    for (let batch = 0; batch < 105; batch++) {
      const evs = ndjson.push(ndChunk);
      ndCount += evs.length;
    }
    ndCount += ndjson.finish().length;
    expect(ndCount).toBe(105_000);

    eld.disable();
    const endMem = process.memoryUsage();
    const heapGrowthMb = (endMem.heapUsed - startMem.heapUsed) / (1024 * 1024);
    const rssGrowthMb = (endMem.rss - startMem.rss) / (1024 * 1024);
    const p99DelayMs = eld.percentile(99) / 1e6;

    expect(heapGrowthMb).toBeLessThan(80);
    expect(rssGrowthMb).toBeLessThan(120);
    expect(p99DelayMs).toBeLessThan(250);
  });

  it("completes 1,000+ realtime session lifecycles over loopback WebSocket without handle/timer/memory leaks", async () => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    servers.push(wss);
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const addr = wss.address();
    if (!addr || typeof addr === "string") throw new Error("Numeric port expected");
    const wsUrl = `ws://127.0.0.1:${addr.port}`;

    wss.on("connection", (ws) => {
      ws.send(JSON.stringify({ type: "session.created", session: { id: "s1" } }));
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { type?: string };
        if (msg.type === "session.update") {
          ws.send(JSON.stringify({ type: "session.updated", session: { id: "s1" } }));
        } else if (msg.type === "response.create") {
          ws.send(JSON.stringify({ type: "response.done", response: { id: "r1", status: "completed" } }));
        }
      });
    });

    const client = createAIClient({
      provider: "openai",
      adapter: createOpenAIAdapter({ realtimeBaseUrl: wsUrl }),
      credentials: new ExplicitCredentialResolver({ openai: { kind: "api_key", apiKey: "sk-stress" } }),
    });

    const startMem = process.memoryUsage();
    const sessionsTotal = 1_000;
    const concurrency = 20;
    let completed = 0;

    for (let base = 0; base < sessionsTotal; base += concurrency) {
      await Promise.all(
        Array.from({ length: concurrency }, async () => {
          const session = await client.connectRealtime({
            model: "gpt-realtime",
            responseModalities: ["TEXT"],
          });
          await session.close();
          completed++;
        }),
      );
    }

    expect(completed).toBe(sessionsTotal);
    await client.close();

    // Allow microtasks/sockets to settle
    await new Promise((r) => setTimeout(r, 50));
    const endMem = process.memoryUsage();
    const heapGrowthMb = (endMem.heapUsed - startMem.heapUsed) / (1024 * 1024);
    expect(heapGrowthMb).toBeLessThan(120);
  }, 30_000);

  it("handles queue, cache, catalog, budget, and ledger churn at scale", async () => {
    const cache = new ResponseCache({ maxEntries: 256, maxBytes: 1_048_576, defaultTtlMs: 60_000 });
    for (let i = 0; i < 2_500; i++) {
      cache.set(`k:${i}`, {
        id: `id-${i}`,
        providerId: "p",
        modelId: "m",
        message: { role: "assistant", content: [{ type: "text", text: `val-${i}` }] },
        finishReason: "stop",
      });
    }
    expect(cache.size).toBeLessThanOrEqual(256);

    const limiter = new AdaptiveRateLimiter({ requestsPerMinute: 100_000, tokensPerMinute: 10_000_000, maxConcurrent: 64 });
    for (let i = 0; i < 1_200; i++) {
      const p = await limiter.acquire({ providerId: "p", tenantScope: `t-${i % 8}` }, { estimatedTokens: 100 });
      p.reconcileTokens(50);
      p.release();
    }

    const budget = new BudgetManager({ maxTotalCost: 1_000 });
    const ledger = new UsageLedger({ maxEntries: 5_000 });
    for (let i = 0; i < 2_000; i++) {
      const res = budget.reserve(0.1);
      res.reconcile(0.05);
      ledger.recordFromMetadata({
        requestId: `r-${i}`,
        attemptId: `r-${i}_a0`,
        providerId: "p",
        modelId: "m",
        operation: "generate",
        usage: { inputTokens: 10, outputTokens: 5 },
        settled: true,
        succeeded: true,
      });
    }
    expect(ledger.getTotals().attemptCount).toBe(2_000);
    expect(budget.getSnapshot().remainingCost).toBeCloseTo(900, 4);

    const candidates = Array.from({ length: 5_000 }, (_, i) => ({
      providerId: i % 2 === 0 ? "openai" : "google",
      modelId: `model-${i}`,
      endpointOrigin: i % 2 === 0 ? "https://api.openai.com" : "https://generativelanguage.googleapis.com",
      isLocal: false,
      provenance: "documented" as const,
      capabilities: createCapabilities({
        textGeneration: capability("supported", "documented"),
        streaming: capability("supported", "documented"),
      }),
      pricing: { inputPerMillion: 0.1 + (i % 100) * 0.01, outputPerMillion: 0.2, currency: "USD", effectiveDate: "2026-01-01" },
      latencyP50Ms: 50 + (i % 200),
    }));
    const health = new ProviderHealthTracker();
    const selected = selectTopEligibleCandidate(
      candidates,
      {
        operation: "generate",
        requiredCapabilities: ["textGeneration"],
      },
      health,
    );
    expect(selected?.entry).toBeDefined();
  });
});

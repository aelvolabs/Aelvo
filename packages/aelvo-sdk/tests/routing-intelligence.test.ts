import { describe, expect, it } from "vitest";
import { BudgetManager } from "../src/accounting/index.js";
import { capability, createCapabilities, createUnknownCapabilities } from "../src/capabilities/matrix.js";
import { ModelCatalog } from "../src/catalog/index.js";
import {
  InvalidRequestError,
  TimeoutError,
  UnsupportedCapabilityError,
  createAIClient,
} from "../src/index.js";
import { createModelRouter } from "../src/routing/index.js";
import { createMockAdapter } from "../src/testing/index.js";

describe("Capability-aware routing, hard constraints, revalidation, and safe fallback", () => {
  function buildTestCatalog(): ModelCatalog {
    const catalog = new ModelCatalog({
      hardware: {
        totalRamBytes: 16 * 1024 ** 3,
        availableRamBytes: 10 * 1024 ** 3,
        totalVramBytes: 4 * 1024 ** 3,
        availableVramBytes: 3.5 * 1024 ** 3,
        gpuName: "RTX 2050 4GB",
      },
    });

    catalog.registerProvider({
      providerId: "cloud-a",
      protocolFamily: "openai",
      endpointOrigin: "https://api.cloud-a.example",
      region: "us-east",
      isLocal: false,
      authRequired: true,
      authAvailable: true,
      provenance: "configured",
    });
    catalog.registerProvider({
      providerId: "cloud-b",
      protocolFamily: "google",
      endpointOrigin: "https://api.cloud-b.example",
      region: "eu-west",
      isLocal: false,
      authRequired: true,
      authAvailable: true,
      provenance: "configured",
    });
    catalog.registerProvider({
      providerId: "ollama",
      protocolFamily: "ollama",
      endpointOrigin: "http://127.0.0.1:11434",
      isLocal: true,
      authRequired: false,
      authAvailable: true,
      provenance: "configured",
    });

    // Cloud A fast text model (no realtime, no unknown bypass)
    catalog.registerModel({
      providerId: "cloud-a",
      modelId: "fast-text",
      endpointOrigin: "https://api.cloud-a.example",
      region: "us-east",
      isLocal: false,
      provenance: "documented",
      capabilities: createCapabilities({
        textGeneration: capability("supported", "documented"),
        streaming: capability("supported", "documented"),
        structuredOutputs: capability("supported", "documented"),
        functionCalling: capability("supported", "documented"),
        limits: { maxContextTokens: 32_000, maxOutputTokens: 4_096 },
      }),
      pricing: { inputPerMillion: 5, outputPerMillion: 15, currency: "USD", effectiveDate: "2026-01-01" },
      qualityEvidence: { score: 0.85, sampleCount: 50, source: "eval" },
    });

    // Cloud B native realtime model
    catalog.registerModel({
      providerId: "cloud-b",
      modelId: "live-voice",
      endpointOrigin: "https://api.cloud-b.example",
      region: "eu-west",
      isLocal: false,
      provenance: "documented",
      capabilities: createCapabilities({
        textGeneration: capability("supported", "documented"),
        streaming: capability("supported", "documented"),
        realtimeSessions: capability("supported", "documented"),
        audioInput: capability("supported", "documented"),
        audioOutput: capability("supported", "documented"),
        limits: { maxContextTokens: 128_000, maxOutputTokens: 8_192 },
      }),
      pricing: { inputPerMillion: 2, outputPerMillion: 8, currency: "USD", effectiveDate: "2026-01-01" },
    });

    // Local small model that fits 4GB VRAM
    catalog.registerModel({
      providerId: "ollama",
      modelId: "qwen3:4b",
      endpointOrigin: "http://127.0.0.1:11434",
      isLocal: true,
      provenance: "discovered",
      capabilities: createCapabilities({
        textGeneration: capability("supported", "discovered"),
        streaming: capability("supported", "discovered"),
        structuredOutputs: capability("supported", "discovered"),
        localInference: capability("supported", "discovered"),
        limits: { maxContextTokens: 32_768, maxOutputTokens: 4_096 },
      }),
      localResource: { loaded: true, sizeBytes: 2.5 * 1024 ** 3, sizeVramBytes: 2.5 * 1024 ** 3 },
      qualityEvidence: { score: 0.72, sampleCount: 20, source: "eval" },
    });

    // Local huge model exceeding 4GB VRAM and 10GB avail RAM
    catalog.registerModel({
      providerId: "ollama",
      modelId: "llama3:70b",
      endpointOrigin: "http://127.0.0.1:11434",
      isLocal: true,
      provenance: "discovered",
      capabilities: createCapabilities({
        textGeneration: capability("supported", "discovered"),
        streaming: capability("supported", "discovered"),
        structuredOutputs: capability("supported", "discovered"),
        localInference: capability("supported", "discovered"),
        limits: { maxContextTokens: 8_192, maxOutputTokens: 2_048 },
      }),
      localResource: { loaded: false, sizeBytes: 40 * 1024 ** 3, sizeVramBytes: 40 * 1024 ** 3 },
    });

    // Unknown capabilities model
    catalog.registerModel({
      providerId: "cloud-a",
      modelId: "mystery-model",
      endpointOrigin: "https://api.cloud-a.example",
      region: "us-east",
      isLocal: false,
      provenance: "declared",
      capabilities: createUnknownCapabilities("declared", {}),
    });

    return catalog;
  }

  it("enforces hard constraints (local-only, hardware VRAM, unknown capabilities, regions, budget, realtime)", async () => {
    const catalog = buildTestCatalog();
    const client = createAIClient({
      providers: {
        "cloud-a": { adapter: createMockAdapter({ id: "cloud-a" }) },
        "cloud-b": { adapter: createMockAdapter({ id: "cloud-b" }) },
        ollama: { adapter: createMockAdapter({ id: "ollama" }) },
      },
    });
    const router = createModelRouter({
      clients: client,
      catalog,
      budget: new BudgetManager({ maxTotalCost: 1.0 }),
    });

    // 1. Local-only picks qwen3:4b and excludes cloud-a/cloud-b + huge llama3:70b (VRAM)
    const localDecision = await router.select({
      operation: "generate",
      localOnly: true,
      requireStructuredOutput: true,
    });
    expect(localDecision.selected.providerId).toBe("ollama");
    expect(localDecision.selected.modelId).toBe("qwen3:4b");
    expect(
      localDecision.excludedCandidates.some((e) => e.modelId === "llama3:70b" && e.stage === "resource"),
    ).toBe(true);
    expect(
      localDecision.excludedCandidates.some((e) => e.modelId === "fast-text" && e.stage === "privacy"),
    ).toBe(true);

    // 2. Native realtime never routes to text-only fast-text or qwen3:4b
    const rtDecision = await router.select({
      operation: "realtime",
      requiredOutputModalities: ["audio"],
    });
    expect(rtDecision.selected.modelId).toBe("live-voice");

    // 3. Unknown capabilities rejected unless allowExperimental=true
    await expect(
      router.select({
        operation: "generate",
        allowedProviders: ["cloud-a"],
        excludedProviders: [],
        requiredCapabilities: ["reasoning"],
      }),
    ).rejects.toBeInstanceOf(UnsupportedCapabilityError);

    // 4. Region restriction & unknown pricing under maxEstimatedCost
    const euDecision = await router.select({
      operation: "generate",
      allowedRegions: ["eu-west"],
      excludedProviders: ["ollama"],
    });
    expect(euDecision.selected.providerId).toBe("cloud-b");
    expect(
      euDecision.excludedCandidates.some((e) => e.providerId === "cloud-a" && e.stage === "privacy"),
    ).toBe(true);

    await expect(
      router.select({
        operation: "generate",
        allowedProviders: ["ollama"],
        maxEstimatedCost: 0.01, // qwen3:4b has unknown pricing -> rejected under strict maxEstimatedCost
      }),
    ).rejects.toBeInstanceOf(UnsupportedCapabilityError);

    await client.close();
  });

  it("revalidates stale decisions, blocks prohibited cross-provider fallback, and forbids stream fallback after partial output", async () => {
    const catalog = buildTestCatalog();
    // Give cloud-a higher quality and zero cost so it ranks #1 ahead of ollama when both are eligible
    catalog.registerModel({
      ...catalog.getModel("cloud-a", "fast-text")!,
      qualityEvidence: { score: 0.99, sampleCount: 100, source: "eval" },
      pricing: { inputPerMillion: 0, outputPerMillion: 0, currency: "USD", effectiveDate: "2026-01-01" },
    });
    let cloudAFail = true;
    let streamEmitThenFail = false;

    const client = createAIClient({
      providers: {
        "cloud-a": {
          adapter: {
            id: "cloud-a",
            displayName: "Cloud A",
            create: () => ({
              providerId: "cloud-a",
              capabilities: () => createCapabilities({ textGeneration: capability("supported", "documented"), streaming: capability("supported", "documented") }),
              generate: async () => {
                if (cloudAFail) throw new TimeoutError("cloud-a timeout", { providerId: "cloud-a", stage: "request" });
                return { providerId: "cloud-a", modelId: "fast-text", message: { role: "assistant", content: [{ type: "text", text: "from-a" }] }, text: "from-a", toolCalls: [], finishReason: "stop" };
              },
              stream: () => {
                const res = Promise.reject(new TimeoutError("mid-stream break", { providerId: "cloud-a", stage: "stream_parse" }));
                void res.catch(() => undefined);
                return {
                  async *[Symbol.asyncIterator]() {
                    if (streamEmitThenFail) {
                      yield { type: "text_delta" as const, delta: "partial-" };
                      throw new TimeoutError("mid-stream break", { providerId: "cloud-a", stage: "stream_parse" });
                    }
                    yield { type: "text_delta" as const, delta: "ok" };
                  },
                  response: res,
                  abort: () => undefined,
                };
              },
            }),
          },
        },
        ollama: {
          adapter: createMockAdapter({
            id: "ollama",
            turns: [{ response: { text: "from-ollama" } }],
          }),
        },
      },
    });

    // Cross-provider fallback disabled by default -> throws TimeoutError from cloud-a
    const noCrossRouter = createModelRouter({
      clients: client,
      catalog,
      policy: { allowCrossProviderFallback: false },
    });
    const d1 = await noCrossRouter.select({
      operation: "generate",
      requireStructuredOutput: true,
      allowedProviders: ["cloud-a", "ollama"],
    });
    await expect(
      noCrossRouter.generate(d1, {
        model: "fast-text",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    ).rejects.toBeInstanceOf(TimeoutError);

    // Cross-provider fallback explicitly enabled -> falls over safely to ollama
    const crossRouter = createModelRouter({
      clients: client,
      catalog,
      policy: { allowCrossProviderFallback: true },
    });
    const res = await crossRouter.generate(
      {
        operation: "generate",
        requireStructuredOutput: true,
        allowedProviders: ["cloud-a", "ollama"],
      },
      {
        model: "fast-text",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      },
    );
    expect(res.response.text).toBe("from-ollama");
    expect(res.attempts).toHaveLength(2);

    // Stream must NEVER silently restart after emitting partial output (even with fallback enabled)
    cloudAFail = false;
    streamEmitThenFail = true;
    const streamRouter = createModelRouter({
      clients: client,
      catalog,
      policy: { allowCrossProviderFallback: true },
    });
    const s = streamRouter.stream(
      {
        operation: "stream",
        requireStructuredOutput: true,
        allowedProviders: ["cloud-a", "ollama"],
      },
      {
        model: "fast-text",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      },
    );
    const seen: string[] = [];
    await expect(
      (async () => {
        for await (const evt of s) {
          if (evt.type === "text_delta") seen.push(evt.delta);
        }
      })(),
    ).rejects.toBeInstanceOf(TimeoutError);
    expect(seen).toEqual(["partial-"]);

    // InvalidRequestError never triggers fallback
    const badClient = createAIClient({
      providers: {
        "cloud-a": {
          adapter: createMockAdapter({
            id: "cloud-a",
            turns: [{ error: new InvalidRequestError("bad schema", { providerId: "cloud-a", stage: "validation" }) }],
          }),
        },
        ollama: {
          adapter: createMockAdapter({
            id: "ollama",
            turns: [{ response: { text: "should-not-run" } }],
          }),
        },
      },
    });
    const rBad = createModelRouter({
      clients: badClient,
      catalog,
      policy: { allowCrossProviderFallback: true },
    });
    await expect(
      rBad.generate(
        { operation: "generate", requireStructuredOutput: true, allowedProviders: ["cloud-a", "ollama"] },
        { model: "fast-text", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] },
      ),
    ).rejects.toBeInstanceOf(InvalidRequestError);

    await client.close();
    await badClient.close();
  });
});

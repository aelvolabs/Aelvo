import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlockedReason, FinishReason, FunctionCallingConfigMode, type GenerateContentResponse } from "@google/genai";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { AelvoApplication } from "../../src/app.js";
import { GoogleGateway, classifyGoogleError, type GoogleSdkClient } from "../../src/intelligence/providers/google/gateway.js";
import { probeLiveSession } from "../../src/intelligence/providers/google/live-probe.js";
import { ProviderRateLimiter, computeRetryDelayMs, extractRetryAfterMs } from "../../src/intelligence/providers/google/rate-limit.js";
import { sanitizeGeminiJsonSchema } from "../../src/intelligence/providers/google/schema.js";
import { UnconfiguredGateway } from "../../src/intelligence/providers/unconfigured.js";
import { SdkProviderGateway } from "../../src/intelligence/runtime/sdk-gateway.js";
import { silentLogger } from "../../src/observability/logger.js";
import { RuntimeMetrics } from "../../src/observability/metrics.js";
import { redactText } from "../../src/observability/redact.js";
import { runDiagnostics } from "../../src/runtime/diagnostics.js";
import type { CredentialBackend } from "../../src/security/credentials/backends.js";
import { GOOGLE_API_KEY_CREDENTIAL } from "../../src/security/credentials/provider.js";
import { AelvoError } from "../../src/shared/errors/index.js";
import { testConfig } from "./helpers.js";

class MemoryCredentialBackend implements CredentialBackend {
  readonly kind = "env" as const;
  private readonly secrets = new Map<string, string>();
  async available(): Promise<boolean> {
    return true;
  }
  async read(name: string): Promise<string | undefined> {
    return this.secrets.get(name);
  }
  async write(name: string, secret: string): Promise<void> {
    this.secrets.set(name, secret);
  }
  async remove(name: string): Promise<void> {
    this.secrets.delete(name);
  }
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function fakeResponse(partial: Partial<GenerateContentResponse>): GenerateContentResponse {
  return partial as GenerateContentResponse;
}

async function* chunksFrom(items: Array<Partial<GenerateContentResponse>>, delayMs = 0): AsyncIterable<GenerateContentResponse> {
  for (const item of items) {
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    yield fakeResponse(item);
  }
}

function makeFakeSdkClient(overrides: Partial<GoogleSdkClient["models"]> = {}): GoogleSdkClient {
  return {
    models: {
      generateContent:
        overrides.generateContent ??
        (async () =>
          fakeResponse({
            candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: FinishReason.STOP }],
            usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 },
          })),
      generateContentStream:
        overrides.generateContentStream ??
        (async () =>
          chunksFrom([
            {
              candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: FinishReason.STOP }],
              usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2 },
            },
          ])),
      get:
        overrides.get ??
        (async ({ model }) => ({
          name: `models/${model}`,
          displayName: "Fake Model",
          inputTokenLimit: 1_048_576,
          outputTokenLimit: 8_192,
          supportedActions: ["generateContent"],
        })),
      list:
        overrides.list ??
        (async () =>
          (async function* () {
            yield {
              name: "models/gemini-2.5-flash",
              displayName: "Gemini 2.5 Flash",
              inputTokenLimit: 1_048_576,
              outputTokenLimit: 65_536,
              supportedActions: ["generateContent"],
              thinking: true,
            };
          })()),
    },
  };
}

describe("GoogleGateway configuration, credentials, and model capabilities", () => {
  it("fails loudly without an API key and never initializes SDK eagerly on construction", async () => {
    expect(() => new GoogleGateway({ apiKey: "", model: "gemini-2.5-flash" })).toThrowError(AelvoError);
    expect(() => new GoogleGateway({ model: "gemini-2.5-flash" })).toThrowError(AelvoError);

    let constructed = 0;
    const gateway = new GoogleGateway({
      apiKey: "AIzaSyFakeKeyValue1234567890abcdefghijk",
      model: "gemini-2.5-flash",
      clientFactory: () => {
        constructed += 1;
        return makeFakeSdkClient();
      },
    });
    expect(constructed).toBe(0);
    await gateway.generate({ system: "sys", messages: [{ role: "user", parts: [{ kind: "text", text: "hi" }] }], tools: [] });
    expect(constructed).toBe(1);
  });

  it("supports credential rotation, invalidation, and dynamic recovery on AelvoApplication", async () => {
    const seenKeys: string[] = [];
    let currentKey: string | undefined = "AIzaSyInitialKey1234567890abcdefghijklm";

    const gateway = new GoogleGateway({
      credentialResolver: async () => currentKey,
      model: "gemini-2.5-flash",
      clientFactory: (key) => {
        seenKeys.push(key);
        return makeFakeSdkClient({
          generateContent: async () => {
            if (key === "AIzaSyInitialKey1234567890abcdefghijklm") {
              currentKey = "AIzaSyRotatedKey1234567890abcdefghijklm";
              throw Object.assign(new Error("API_KEY_INVALID"), { status: 401 });
            }
            return fakeResponse({
              candidates: [{ content: { role: "model", parts: [{ text: "rotated-ok" }] }, finishReason: FinishReason.STOP }],
            });
          },
        });
      },
    });

    const reply = await gateway.generate({
      system: "",
      messages: [{ role: "user", parts: [{ kind: "text", text: "ping" }] }],
      tools: [],
    });
    expect(reply.text).toBe("rotated-ok");
    expect(seenKeys).toEqual([
      "AIzaSyInitialKey1234567890abcdefghijklm",
      "AIzaSyRotatedKey1234567890abcdefghijklm",
    ]);

    currentKey = undefined;
    await expect(
      gateway.generate({ system: "", messages: [{ role: "user", parts: [{ kind: "text", text: "ping" }] }], tools: [] }),
    ).rejects.toMatchObject({ code: "PROVIDER_NOT_CONFIGURED" });

    // Full app lifecycle: unconfigured -> credential set -> configured -> credential delete -> unconfigured
    const root = mkdtempSync(join(tmpdir(), "aelvo-cred-live-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const config = { ...testConfig(join(root, "w"), join(root, "d")), model: "gemini-2.5-flash" };
    const app = await AelvoApplication.create({
      config,
      logger: silentLogger,
      credentialBackend: new MemoryCredentialBackend(),
    });
    cleanups.push(() => app.close());

    expect(app.gateway).toBeInstanceOf(UnconfiguredGateway);
    expect(app.providerCredentialSource).toBe("none");

    await app.credentials.set(GOOGLE_API_KEY_CREDENTIAL, "AIzaSyAppStoredKey1234567890abcdefghijk");
    expect(app.gateway).toBeInstanceOf(SdkProviderGateway);
    expect(app.providerCredentialSource).toBe("store");

    await app.credentials.delete(GOOGLE_API_KEY_CREDENTIAL);
    expect(app.gateway).toBeInstanceOf(UnconfiguredGateway);
    expect(app.providerCredentialSource).toBe("none");
  });

  it("reports known vs unknown model capabilities honestly and enriches from models.get/list", async () => {
    const known = new GoogleGateway({
      apiKey: "AIzaSyCatalogKey1234567890abcdefghijklm",
      model: "gemini-2.5-flash",
      clientFactory: () => makeFakeSdkClient(),
    });
    expect(known.capabilities()).toMatchObject({
      streaming: true,
      functionCalling: true,
      structuredOutput: true,
      thinking: true,
      nativeAudio: false,
      liveSession: false,
      knownModel: true,
      source: "catalog",
    });

    const unknown = new GoogleGateway({
      apiKey: "AIzaSyUnknownKey1234567890abcdefghijklm",
      model: "gemini-experimental-future-99",
      clientFactory: () =>
        makeFakeSdkClient({
          get: async () => ({
            name: "models/gemini-experimental-future-99",
            displayName: "Future 99",
            inputTokenLimit: 2_000_000,
            outputTokenLimit: 16_384,
            supportedActions: ["generateContent", "bidiGenerateContent"],
            thinking: true,
          }),
        }),
    });

    const initialCaps = unknown.capabilities();
    expect(initialCaps.knownModel).toBe(false);
    expect(initialCaps.source).toBe("unknown");
    expect(initialCaps.details).toEqual({
      streaming: "unknown",
      functionCalling: "unknown",
      structuredOutput: "unknown",
      multimodalInput: "unknown",
      nativeAudio: "unknown",
      liveSession: "unknown",
      thinking: "unknown",
    });

    const probe = await unknown.probe();
    expect(probe.ok).toBe(true);
    expect(unknown.capabilities()).toMatchObject({
      streaming: true,
      liveSession: true,
      thinking: true,
      inputTokenLimit: 2_000_000,
      outputTokenLimit: 16_384,
      knownModel: true,
      source: "runtime",
    });

    const listed = await known.listModels(10);
    expect(listed.length).toBe(1);
    expect(listed[0]?.model).toBe("gemini-2.5-flash");
  });

  it("rejects unsupported feature requests on models known not to support them", async () => {
    const embedding = new GoogleGateway({
      apiKey: "AIzaSyEmbedKey1234567890abcdefghijklmno",
      model: "gemini-embedding-001",
      clientFactory: () => makeFakeSdkClient(),
    });
    await expect(
      embedding.generate({
        system: "",
        messages: [{ role: "user", parts: [{ kind: "text", text: "hi" }] }],
        tools: [{ name: "fs_read", description: "read", parameters: { type: "object", properties: {} } }],
      }),
    ).rejects.toMatchObject({ code: "PROVIDER_MODEL_UNSUPPORTED" });

    const flash20 = new GoogleGateway({
      apiKey: "AIzaSyFlash20Key1234567890abcdefghijklm",
      model: "gemini-2.0-flash",
      clientFactory: () => makeFakeSdkClient(),
    });
    await expect(
      flash20.generate({
        system: "",
        messages: [{ role: "user", parts: [{ kind: "text", text: "hi" }] }],
        tools: [],
        thinking: { budgetTokens: 1024 },
      }),
    ).rejects.toMatchObject({ code: "PROVIDER_MODEL_UNSUPPORTED" });
  });
});

describe("GoogleGateway generation, streaming, multimodal, and tool calling", () => {
  it("disables automaticFunctionCalling, disables nested SDK retries, and handles multimodal + thinking", async () => {
    let capturedParams: Record<string, unknown> | undefined;
    const gateway = new GoogleGateway({
      apiKey: "AIzaSyGenKey1234567890abcdefghijklmnop",
      model: "gemini-2.5-flash",
      clientFactory: () =>
        makeFakeSdkClient({
          generateContent: async (params) => {
            capturedParams = params as unknown as Record<string, unknown>;
            return fakeResponse({
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [
                      { text: "internal reasoning step", thought: true },
                      { text: "final visible answer" },
                    ],
                  },
                  finishReason: FinishReason.MAX_TOKENS,
                },
              ],
              usageMetadata: {
                promptTokenCount: 25,
                candidatesTokenCount: 12,
                thoughtsTokenCount: 8,
                cachedContentTokenCount: 4,
                totalTokenCount: 45,
              },
              modelVersion: "gemini-2.5-flash-001",
              responseId: "resp_1",
            });
          },
        }),
    });

    const response = await gateway.generate({
      system: "Be concise.",
      temperature: 0.2,
      maxOutputTokens: 256,
      topP: 0.9,
      topK: 40,
      stopSequences: ["DONE"],
      thinking: { budgetTokens: 512, includeThoughts: true },
      toolChoice: "auto",
      messages: [
        {
          role: "user",
          parts: [
            { kind: "text", text: "Describe image" },
            { kind: "inline_data", mimeType: "image/png", data: "AAAA" },
            { kind: "file_data", mimeType: "application/pdf", fileUri: "gs://bucket/doc.pdf" },
          ],
        },
      ],
      tools: [
        {
          name: "fs_read",
          description: "Read file",
          parameters: z.toJSONSchema(z.object({ path: z.string() }), { io: "input" }) as Record<string, unknown>,
        },
      ],
    });

    expect(response.text).toBe("final visible answer");
    expect(response.reasoning).toBe("internal reasoning step");
    expect(response.finishReason).toBe("MAX_TOKENS");
    expect(response.usage).toEqual({
      inputTokens: 25,
      outputTokens: 12,
      thoughtsTokens: 8,
      cachedInputTokens: 4,
      totalTokens: 45,
    });

    const cfg = (capturedParams as { config: Record<string, unknown> }).config;
    expect(cfg.automaticFunctionCalling).toEqual({ disable: true });
    expect((cfg.httpOptions as { retryOptions?: unknown } | undefined)?.retryOptions).toBeUndefined();
    expect(cfg.toolConfig).toEqual({ functionCallingConfig: { mode: FunctionCallingConfigMode.AUTO } });
    expect(cfg.thinkingConfig).toEqual({ thinkingBudget: 512, includeThoughts: true });
  });

  it("streams incremental deltas in order, isolates cancellation, and never retries mid-stream", async () => {
    const metrics = new RuntimeMetrics();
    let streamAttempts = 0;
    const gateway = new GoogleGateway({
      apiKey: "AIzaSyStreamKey1234567890abcdefghijklm",
      model: "gemini-2.5-flash",
      baseDelayMs: 5,
      metrics,
      clientFactory: () =>
        makeFakeSdkClient({
          generateContentStream: async () => {
            streamAttempts += 1;
            if (streamAttempts === 1) {
              throw Object.assign(new Error("transient 503 before stream"), { status: 503 });
            }
            return chunksFrom([
              { candidates: [{ content: { role: "model", parts: [{ text: "think", thought: true }] } }] },
              { candidates: [{ content: { role: "model", parts: [{ text: "Hello " }] } }] },
              {
                candidates: [
                  {
                    content: {
                      role: "model",
                      parts: [
                        { text: "world" },
                        { functionCall: { id: "c1", name: "fs_list", args: { path: "." } }, thoughtSignature: "sig_1" },
                      ],
                    },
                    finishReason: FinishReason.STOP,
                  },
                ],
                usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 6, totalTokenCount: 16 },
              },
            ]);
          },
        }),
    });

    const events: string[] = [];
    for await (const event of gateway.stream({
      system: "sys",
      messages: [{ role: "user", parts: [{ kind: "text", text: "go" }] }],
      tools: [],
    })) {
      events.push(event.type === "text" ? `text:${event.text}` : event.type);
    }

    expect(streamAttempts).toBe(2);
    expect(events).toEqual(["reasoning", "text:Hello ", "text:world", "function_call", "usage", "done"]);
    expect(metrics.get("provider.stream.ttfb_ms", { model: "gemini-2.5-flash" })?.count).toBe(1);

    // Mid-stream failure after emitting a chunk must NEVER retry
    let midAttempts = 0;
    const midFailGateway = new GoogleGateway({
      apiKey: "AIzaSyMidFailKey1234567890abcdefghijk",
      model: "gemini-2.5-flash",
      baseDelayMs: 5,
      clientFactory: () =>
        makeFakeSdkClient({
          generateContentStream: async () => {
            midAttempts += 1;
            return (async function* () {
              yield fakeResponse({ candidates: [{ content: { role: "model", parts: [{ text: "partial" }] } }] });
              throw Object.assign(new Error("socket dropped"), { code: "ECONNRESET" });
            })();
          },
        }),
    });

    const midEvents: string[] = [];
    await expect(
      (async () => {
        for await (const event of midFailGateway.stream({
          system: "",
          messages: [{ role: "user", parts: [{ kind: "text", text: "hi" }] }],
          tools: [],
        })) {
          midEvents.push(event.type);
        }
      })(),
    ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    expect(midAttempts).toBe(1);
    expect(midEvents).toEqual(["text"]);
  });

  it("closes aborted streams via iterator.return and rejects empty broken streams", async () => {
    let closedByConsumer = false;
    const abortController = new AbortController();
    const slowGateway = new GoogleGateway({
      apiKey: "AIzaSyAbortKey1234567890abcdefghijklmn",
      model: "gemini-2.5-flash",
      clientFactory: () =>
        makeFakeSdkClient({
          generateContentStream: async () => ({
            [Symbol.asyncIterator]() {
              let count = 0;
              return {
                async next() {
                  count += 1;
                  if (count === 1) {
                    return {
                      done: false,
                      value: fakeResponse({ candidates: [{ content: { role: "model", parts: [{ text: "first" }] } }] }),
                    };
                  }
                  await new Promise((r) => setTimeout(r, 200));
                  return { done: true, value: undefined };
                },
                async return() {
                  closedByConsumer = true;
                  return { done: true, value: undefined };
                },
              };
            },
          }),
        }),
    });

    await expect(
      (async () => {
        for await (const event of slowGateway.stream({
          system: "",
          messages: [{ role: "user", parts: [{ kind: "text", text: "hi" }] }],
          tools: [],
          signal: abortController.signal,
        })) {
          if (event.type === "text") abortController.abort();
        }
      })(),
    ).rejects.toMatchObject({ code: "PROVIDER_ABORTED" });
    expect(closedByConsumer).toBe(true);

    const emptyGateway = new GoogleGateway({
      apiKey: "AIzaSyEmptyKey1234567890abcdefghijklmn",
      model: "gemini-2.5-flash",
      clientFactory: () => makeFakeSdkClient({ generateContentStream: async () => chunksFrom([]) }),
    });
    await expect(
      (async () => {
        for await (const _ of emptyGateway.stream({
          system: "",
          messages: [{ role: "user", parts: [{ kind: "text", text: "hi" }] }],
          tools: [],
        })) {
          // empty
        }
      })(),
    ).rejects.toMatchObject({ code: "PROVIDER_RESPONSE_INVALID" });
  });

  it("routes tool calls exclusively through Aelvo RunCoordinator, PolicyService, and ApprovalService", async () => {
    const root = mkdtempSync(join(tmpdir(), "aelvo-gemini-coord-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const workspace = join(root, "workspace");
    const dataDir = join(root, "data");

    let turn = 0;
    const seenRequests: Array<{ contents: unknown[]; config: Record<string, unknown> }> = [];
    const gateway = new GoogleGateway({
      apiKey: "AIzaSyCoordKey1234567890abcdefghijklmn",
      model: "gemini-2.5-flash",
      clientFactory: () =>
        makeFakeSdkClient({
          generateContentStream: async (params) => {
            seenRequests.push({
              contents: params.contents as unknown[],
              config: (params.config ?? {}) as unknown as Record<string, unknown>,
            });
            turn += 1;
            if (turn === 1) {
              return chunksFrom([
                {
                  candidates: [
                    {
                      content: {
                        role: "model",
                        parts: [
                          {
                            functionCall: { id: "fc_read", name: "read_file", args: { path: "note.txt" } },
                            thoughtSignature: "sig_read_1",
                          },
                        ],
                      },
                      finishReason: FinishReason.STOP,
                    },
                  ],
                },
              ]);
            }
            if (turn === 2) {
              return chunksFrom([
                {
                  candidates: [
                    {
                      content: {
                        role: "model",
                        parts: [
                          {
                            functionCall: {
                              id: "fc_delete",
                              name: "delete_path",
                              args: { path: "note.txt" },
                            },
                          },
                        ],
                      },
                      finishReason: FinishReason.STOP,
                    },
                  ],
                },
              ]);
            }
            return chunksFrom([
              {
                candidates: [{ content: { role: "model", parts: [{ text: "Deleted note.txt safely." }] }, finishReason: FinishReason.STOP }],
                usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 8 },
              },
            ]);
          },
        }),
    });

    const app = await AelvoApplication.create({
      config: { ...testConfig(workspace, dataDir), model: "gemini-2.5-flash" },
      logger: silentLogger,
      gateway,
      packageRoot: root,
    });
    cleanups.push(() => app.close());

    writeFileSync(join(workspace, "note.txt"), "hello world", "utf8");

    const waiting = await app.startRun("Read note.txt and delete it");
    expect(waiting.status).toBe("waiting_for_approval");
    expect(waiting.approval?.tool).toBe("delete_path");

    const final = await app.resolveApproval(waiting.approval!.id, true);
    expect(final.status).toBe("completed");
    expect(final.output).toBe("Deleted note.txt safely.");
    expect(() => readFileSync(join(workspace, "note.txt"), "utf8")).toThrow();

    // Verify thoughtSignature round-tripped back to Google on turn 2 and AFC stayed disabled
    expect((seenRequests[0]?.config.automaticFunctionCalling as { disable: boolean }).disable).toBe(true);
    const turn2Contents = JSON.stringify(seenRequests[1]?.contents);
    expect(turn2Contents).toContain("sig_read_1");
    expect(turn2Contents).toContain("hello world");
  });

  it("rejects unsupported JSON schema constructs cleanly instead of silent corruption", () => {
    expect(() =>
      sanitizeGeminiJsonSchema(
        { type: "object", patternProperties: { "^x-": { type: "string" } } },
        "tool:bad",
      ),
    ).toThrowError(/patternProperties/);

    const sanitized = sanitizeGeminiJsonSchema(
      {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          mode: { const: "fast" },
          opt: { type: ["string", "null"] },
        },
      },
      "tool:good",
    );
    expect(sanitized.$schema).toBeUndefined();
    expect(sanitized.properties).toEqual({
      mode: { enum: ["fast"] },
      opt: { anyOf: [{ type: "string" }, { type: "null" }] },
    });
  });
});

describe("Structured outputs, rate limiting, retries, error taxonomy, and redaction", () => {
  it("validates structured JSON and runs bounded single-shot repair without tools", async () => {
    let callNum = 0;
    const seenToolCounts: number[] = [];
    const gateway = new GoogleGateway({
      apiKey: "AIzaSyStructKey1234567890abcdefghijklm",
      model: "gemini-2.5-flash",
      clientFactory: () =>
        makeFakeSdkClient({
          generateContent: async (params) => {
            callNum += 1;
            seenToolCounts.push((params.config?.tools ?? []).length);
            expect(params.config?.responseMimeType).toBe("application/json");
            expect(params.config?.responseSchema).toBeUndefined();
            return fakeResponse({
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [{ text: callNum === 1 ? "{invalid-json" : '{"summary":"ok","count":2}' }],
                  },
                  finishReason: FinishReason.STOP,
                },
              ],
            });
          },
        }),
    });

    const OutputSchema = z.object({ summary: z.string(), count: z.number().int() });
    const result = await gateway.generateStructured({
      system: "Return JSON",
      messages: [{ role: "user", parts: [{ kind: "text", text: "Summarize" }] }],
      tools: [{ name: "fs_read", description: "read", parameters: { type: "object", properties: {} } }],
      structuredOutput: {
        schemaName: "SummaryResult",
        jsonSchema: z.toJSONSchema(OutputSchema) as Record<string, unknown>,
        validate: (v) => {
          const parsed = OutputSchema.safeParse(v);
          return parsed.success ? { ok: true, data: parsed.data } : { ok: false, error: parsed.error.message };
        },
        maxRepairAttempts: 1,
      },
    });

    expect(result.repaired).toBe(true);
    expect(result.data).toEqual({ summary: "ok", count: 2 });
    expect(seenToolCounts).toEqual([1, 0]);
  });

  it("enforces rate limits, Retry-After delays, abort cancellation, and quota vs rate-limit taxonomy", async () => {
    let now = 1_000;
    const limiter = new ProviderRateLimiter({ minIntervalMs: 25, now: () => now });
    expect(await limiter.acquire(10)).toBe(0);

    const retryMs = extractRetryAfterMs({ headers: { "Retry-After": "3" } });
    expect(retryMs).toBe(3_000);
    expect(computeRetryDelayMs({ attempt: 1, baseDelayMs: 200, maxDelayMs: 5_000, retryAfterMs: 1_500, random: () => 0 })).toBe(1_500);

    // Transient 429 retries, whereas hard billing quota fails immediately without retry
    let rateAttempts = 0;
    const rateGateway = new GoogleGateway({
      apiKey: "AIzaSyRateKey1234567890abcdefghijklmno",
      model: "gemini-2.5-flash",
      maxRetries: 2,
      baseDelayMs: 5,
      clientFactory: () =>
        makeFakeSdkClient({
          generateContent: async () => {
            rateAttempts += 1;
            if (rateAttempts === 1) {
              throw Object.assign(new Error("Too many requests"), { status: 429 });
            }
            return fakeResponse({
              candidates: [{ content: { role: "model", parts: [{ text: "recovered" }] }, finishReason: FinishReason.STOP }],
            });
          },
        }),
    });
    expect(
      (await rateGateway.generate({ system: "", messages: [{ role: "user", parts: [{ kind: "text", text: "hi" }] }], tools: [] })).text,
    ).toBe("recovered");
    expect(rateAttempts).toBe(2);

    let quotaAttempts = 0;
    const quotaGateway = new GoogleGateway({
      apiKey: "AIzaSyQuotaKey1234567890abcdefghijklmn",
      model: "gemini-2.5-flash",
      maxRetries: 2,
      baseDelayMs: 5,
      clientFactory: () =>
        makeFakeSdkClient({
          generateContent: async () => {
            quotaAttempts += 1;
            throw Object.assign(new Error("You exceeded your current quota, check your plan and billing details"), {
              status: 429,
            });
          },
        }),
    });
    await expect(
      quotaGateway.generate({ system: "", messages: [{ role: "user", parts: [{ kind: "text", text: "hi" }] }], tools: [] }),
    ).rejects.toMatchObject({ code: "PROVIDER_QUOTA_EXCEEDED", retryable: false });
    expect(quotaAttempts).toBe(1);

    // Distinct error classes & secret redaction
    const leaked = "Failed against https://x.test?key=AIzaSySecretKey1234567890abcdefghijklm";
    expect(redactText(leaked)).not.toContain("AIzaSySecretKey1234567890abcdefghijklm");
    expect(classifyGoogleError(Object.assign(new Error("exceeds the maximum number of tokens"), { status: 400 }), { model: "m" }).code).toBe(
      "PROVIDER_CONTEXT_LENGTH",
    );
    expect(classifyGoogleError(Object.assign(new Error("model not found"), { status: 404 }), { model: "m" }).code).toBe(
      "PROVIDER_MODEL_UNSUPPORTED",
    );
    expect(classifyGoogleError(Object.assign(new Error("invalid argument"), { status: 400 }), { model: "m" }).code).toBe(
      "PROVIDER_INVALID_REQUEST",
    );
    expect(classifyGoogleError(Object.assign(new Error("invalid argument"), { status: 999 }), { model: "m" }).code).toBe(
      "PROVIDER_INVALID_REQUEST",
    );
    expect(
      classifyGoogleError(
        Object.assign(new Error("Retryable HTTP Error: INVALID_ARGUMENT"), { status: 400 }),
        { model: "m" },
      ).code,
    ).toBe("PROVIDER_INVALID_REQUEST");
    expect(classifyGoogleError(new Error("Retryable HTTP Error"), { model: "m" }).code).toBe(
      "PROVIDER_UNAVAILABLE",
    );
    expect(classifyGoogleError(new Error("Retryable HTTP Error: 2026-10-29 18:16:12.858000"), { model: "m" }).code).toBe(
      "PROVIDER_UNAVAILABLE",
    );
    expect(classifyGoogleError(new Error("Retryable HTTP Error: 503"), { model: "m" }).code).toBe(
      "PROVIDER_UNAVAILABLE",
    );
    expect(classifyGoogleError(new Error("some unknown response"), { model: "m" }).code).toBe(
      "PROVIDER_RESPONSE_INVALID",
    );
    expect(
      classifyGoogleError(
        Object.assign(new Error("Retryable HTTP Error: Service Unavailable"), { status: 503 }),
        { model: "m" },
      ).code,
    ).toBe("PROVIDER_UNAVAILABLE");
    expect(
      classifyGoogleError(
        Object.assign(new Error("Service Unavailable"), { status: 503 }),
        { model: "m" },
      ).code,
    ).toBe("PROVIDER_UNAVAILABLE");
    expect(classifyGoogleError(new Error("Retryable HTTP Error: 503"), { model: "m" }).code).toBe(
      "PROVIDER_UNAVAILABLE",
    );
    expect(classifyGoogleError(new Error("some unknown response"), { model: "m" }).code).toBe(
      "PROVIDER_RESPONSE_INVALID",
    );























































































    expect(classifyGoogleError(new Error("Retryable HTTP Error"), { model: "m" }).code).toBe(
      "PROVIDER_UNAVAILABLE",
    );
    expect(classifyGoogleError(new Error("Retryable HTTP Error: 2026-10-29 18:16:12.858000"), { model: "m" }).code).toBe(
      "PROVIDER_UNAVAILABLE",
    );
    expect(classifyGoogleError(new Error("Retryable HTTP Error: 503"), { model: "m" }).code).toBe(
      "PROVIDER_UNAVAILABLE",
    );
    expect(
      classifyGoogleError(
        Object.assign(new Error("Retryable HTTP Error: Service Unavailable"), { status: 503 }),
        { model: "m" },
      ).code,
    ).toBe("PROVIDER_UNAVAILABLE");
    expect(
      classifyGoogleError(
        Object.assign(new Error("Service Unavailable"), { status: 503 }),
        { model: "m" },
      ).code,
    ).toBe("PROVIDER_UNAVAILABLE");
    expect(classifyGoogleError(new Error("Retryable HTTP Error: 503"), { model: "m" }).code).toBe(
      "PROVIDER_UNAVAILABLE",
    );
    expect(classifyGoogleError(new Error("some unknown response"), { model: "m" }).code).toBe(
      "PROVIDER_RESPONSE_INVALID",
    );

    // Request deadline triggers PROVIDER_TIMEOUT
    const timeoutGateway = new GoogleGateway({
      apiKey: "AIzaSyTimeoutKey1234567890abcdefghijkl",
      model: "gemini-2.5-flash",
      maxRetries: 0,
      clientFactory: () =>
        makeFakeSdkClient({
          generateContent: async ({ config }) =>
            new Promise((_resolve, reject) => {
              config?.abortSignal?.addEventListener("abort", () => reject(new Error("aborted")));
            }),
        }),
    });
    await expect(
      timeoutGateway.generate({
        system: "",
        messages: [{ role: "user", parts: [{ kind: "text", text: "slow" }] }],
        tools: [],
        timeoutMs: 25,
      }),
    ).rejects.toMatchObject({ code: "PROVIDER_TIMEOUT", retryable: true });

    // Caller AbortSignal cancels backoff sleep immediately without waiting full delay
    const abortCtrl = new AbortController();
    const backoffGateway = new GoogleGateway({
      apiKey: "AIzaSyBackoffKey1234567890abcdefghijkl",
      model: "gemini-2.5-flash",
      maxRetries: 2,
      baseDelayMs: 5_000,
      maxDelayMs: 10_000,
      clientFactory: () =>
        makeFakeSdkClient({
          generateContent: async () => {
            setTimeout(() => abortCtrl.abort(), 15);
            throw Object.assign(new Error("service overloaded"), { status: 503 });
          },
        }),
    });
    const started = Date.now();
    await expect(
      backoffGateway.generate({
        system: "",
        messages: [{ role: "user", parts: [{ kind: "text", text: "cancel backoff" }] }],
        tools: [],
        signal: abortCtrl.signal,
      }),
    ).rejects.toMatchObject({ code: "PROVIDER_ABORTED" });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("blocks safety responses in generate and stream, reports honest local diagnostics, and preserves Live probe boundary", async () => {
    const blockedGateway = new GoogleGateway({
      apiKey: "AIzaSySafetyKey1234567890abcdefghijklm",
      model: "gemini-2.5-flash",
      clientFactory: () =>
        makeFakeSdkClient({
          generateContent: async () =>
            fakeResponse({
              promptFeedback: { blockReason: BlockedReason.SAFETY, blockReasonMessage: "unsafe" },
            }),
          generateContentStream: async () =>
            chunksFrom([{ candidates: [{ finishReason: FinishReason.SAFETY }] }]),
        }),
    });
    await expect(
      blockedGateway.generate({ system: "", messages: [{ role: "user", parts: [{ kind: "text", text: "bad" }] }], tools: [] }),
    ).rejects.toMatchObject({ code: "PROVIDER_CONTENT_BLOCKED" });
    await expect(
      (async () => {
        for await (const _ of blockedGateway.stream({
          system: "",
          messages: [{ role: "user", parts: [{ kind: "text", text: "bad" }] }],
          tools: [],
        })) {
          // blocked
        }
      })(),
    ).rejects.toMatchObject({ code: "PROVIDER_CONTENT_BLOCKED" });

    // Diagnostics never claims network health without --network
    const root = mkdtempSync(join(tmpdir(), "aelvo-diag-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const app = await AelvoApplication.create({
      config: { ...testConfig(join(root, "w"), join(root, "d")), model: "gemini-2.5-flash", apiKey: "AIzaSyDiagKey00001234567890abcdefghijaa" },
      logger: silentLogger,
    });
    cleanups.push(() => app.close());

    const checks = await runDiagnostics(app, { network: false });
    const netCheck = checks.find((c) => c.name === "provider_network");
    expect(netCheck?.status).toBe("unverified");
    expect(app.health.run().find((c) => c.name === "provider")?.detail).toContain("network not probed");

    // Live probe rejects non-Live models cleanly and handles verified Live client doubles
    const nonLive = await probeLiveSession({
      apiKey: "AIzaSyLiveKey1234567890abcdefghijklmno",
      model: "gemini-2.5-flash",
    });
    expect(nonLive.status).toBe("failed");

    let closedLive = false;
    const liveOk = await probeLiveSession({
      apiKey: "AIzaSyLiveKey1234567890abcdefghijklmno",
      model: "gemini-2.5-flash-native-audio-preview",
      clientFactory: () => ({
        live: {
          connect: async ({ callbacks }) => ({
            sendClientContent: () => {
              callbacks.onmessage({ serverContent: { modelTurn: { parts: [{ text: "live-ok" }] } } } as never);
            },
            close: () => {
              closedLive = true;
            },
          }),
        },
      }),
    });
    expect(liveOk).toMatchObject({ status: "verified", text: "live-ok" });
    expect(closedLive).toBe(true);
  });

  it("sanitizes structured output JSON schemas and maps real API 400/504 errors accurately", async () => {
    let seenJsonSchema: Record<string, unknown> | undefined;
    const gateway = new GoogleGateway({
      apiKey: "AIzaSySchemaKey1234567890abcdefghijklmn",
      model: "gemini-4-hydrogen",
      clientFactory: () =>
        makeFakeSdkClient({
          generateContent: async (params) => {
            seenJsonSchema = params.config?.responseJsonSchema as Record<string, unknown>;
            return fakeResponse({
              candidates: [{ content: { role: "model", parts: [{ text: '{"ok":true}' }] }, finishReason: FinishReason.STOP }],
            });
          },
        }),
    });

    expect(gateway.capabilities()).toMatchObject({
      streaming: true,
      functionCalling: true,
      structuredOutput: true,
      thinking: true,
      knownModel: true,
    });

    await gateway.generateStructured({
      system: "",
      messages: [{ role: "user", parts: [{ kind: "text", text: "go" }] }],
      tools: [],
      structuredOutput: {
        schemaName: "CleanCheck",
        jsonSchema: z.toJSONSchema(z.object({ ok: z.boolean() })) as Record<string, unknown>,
      },
    });
    expect(seenJsonSchema?.$schema).toBeUndefined();

    expect(
      classifyGoogleError(
        Object.assign(new Error("Thinking level MINIMAL is not supported for this model."), { status: 400 }),
        { model: "gemini-3.8-flash" },
      ),
    ).toMatchObject({ code: "PROVIDER_MODEL_UNSUPPORTED", retryable: false });

    expect(
      classifyGoogleError(
        Object.assign(new Error("Deadline expired before operation could complete. DEADLINE_EXCEEDED"), { status: 504 }),
        { model: "gemini-3-flash-preview" },
      ),
    ).toMatchObject({ code: "PROVIDER_TIMEOUT", retryable: true });
  });
});

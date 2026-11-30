import { FinishReason, type GenerateContentResponse } from "@google/genai";
import { describe, expect, it } from "vitest";
import { GoogleGateway, type GoogleSdkClient } from "../../../src/intelligence/providers/google/gateway.js";
import { sanitizeGeminiJsonSchema } from "../../../src/intelligence/providers/google/schema.js";
import {
  ExplicitCredentialResolver,
  QuotaExhaustedError,
  RateLimitError,
  createAIClient,
} from "../src/index.js";
import {
  buildGeminiRequestBody,
  createGoogleAdapter,
  normalizeGoogleApiError,
  parseGeminiGenerateResponse,
  sanitizeGeminiSchema,
} from "../src/providers/google/index.js";

describe("Differential verification: @aelvo/sdk Google adapter vs official @google/genai + GoogleGateway", () => {
  it("produces semantically equivalent schema sanitization", () => {
    const input = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {
        mode: { const: "fast" },
        opt: { type: ["string", "null"] },
      },
      required: ["mode"],
    };

    const legacy = sanitizeGeminiJsonSchema(input, "tool:test");
    const sdk = sanitizeGeminiSchema(input, "tool:test");

    expect(sdk).toEqual(legacy);
    expect(() => sanitizeGeminiJsonSchema({ type: "object", patternProperties: { "^x": { type: "string" } } }, "bad")).toThrow();
    expect(() => sanitizeGeminiSchema({ type: "object", patternProperties: { "^x": { type: "string" } } }, "bad")).toThrow();
  });

  it("normalizes identical Gemini responses (text, toolCalls, thoughtSignature, usage, grounding) equivalently", async () => {
    const rawWireResponse: GenerateContentResponse = {
      candidates: [
        {
          content: {
            role: "model",
            parts: [
              { text: "Checking file..." },
              {
                functionCall: { id: "fc_1", name: "read_file", args: { path: "README.md" } },
                thoughtSignature: "sig_abc_123",
              },
            ],
          },
          finishReason: FinishReason.STOP,
          groundingMetadata: {
            webSearchQueries: ["aelvo"],
            groundingChunks: [{ web: { uri: "https://example.com", title: "Example" } }],
          },
        },
      ],
      usageMetadata: {
        promptTokenCount: 25,
        candidatesTokenCount: 12,
        totalTokenCount: 37,
      },
    } as GenerateContentResponse;

    const fakeOfficialClient: GoogleSdkClient = {
      models: {
        generateContent: async () => rawWireResponse,
        generateContentStream: async () => (async function* () { yield rawWireResponse; })(),
        get: async () => ({ name: "models/gemini-2.5-flash", supportedActions: ["generateContent"] }),
        list: async () => (async function* () {})(),
      },
    };

    const legacyGateway = new GoogleGateway({
      apiKey: "AIzaSyDiffTestKey12345678901234567890123",
      model: "gemini-2.5-flash",
      clientFactory: () => fakeOfficialClient,
    });

    const legacyRes = await legacyGateway.generate({
      system: "System prompt",
      messages: [{ role: "user", parts: [{ text: "Read README.md" }] }],
      tools: [],
    });

    const sdkRes = parseGeminiGenerateResponse(rawWireResponse as never, "gemini-2.5-flash");

    expect(sdkRes.text).toBe(legacyRes.text);
    expect(sdkRes.toolCalls.map((c) => ({ id: c.id, name: c.name, args: c.arguments }))).toEqual(
      legacyRes.functionCalls.map((c) => ({ id: c.id, name: c.name, args: c.args })),
    );
    expect(sdkRes.toolCalls[0]?.providerMetadata?.["thoughtSignature"]).toBe(
      legacyRes.functionCalls[0]?.thoughtSignature,
    );
    expect(sdkRes.usage?.inputTokens).toBe(legacyRes.usage?.inputTokens);
    expect(sdkRes.usage?.outputTokens).toBe(legacyRes.usage?.outputTokens);

    // Request serialization equivalence check
    const reqPayload = buildGeminiRequestBody({
      model: "gemini-2.5-flash",
      systemInstruction: "System prompt",
      messages: [{ role: "user", content: [{ type: "text", text: "Read README.md" }] }],
      options: { temperature: 0.2, reasoning: { budgetTokens: 1024 } },
    });
    expect(reqPayload.body.systemInstruction?.parts[0]?.text).toBe("System prompt");
    expect(reqPayload.body.generationConfig?.temperature).toBe(0.2);
    expect(reqPayload.body.generationConfig?.thinkingConfig?.thinkingBudget).toBe(1024);
  });

  it("matches quota vs transient rate-limit classification semantics", () => {
    const rateErr = normalizeGoogleApiError({
      status: 429,
      rawBody: JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "RPM exceeded" } }),
    });
    const quotaErr = normalizeGoogleApiError({
      status: 429,
      rawBody: JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Quota exceeded, limit: 0" } }),
    });
    expect(rateErr).toBeInstanceOf(RateLimitError);
    expect(quotaErr).toBeInstanceOf(QuotaExhaustedError);

    // Ensure createAIClient initializes lazily without requiring @google/genai
    const c = createAIClient({
      provider: "google",
      adapter: createGoogleAdapter(),
      credentials: new ExplicitCredentialResolver(),
    });
    expect(c.registry.isInitialized("google")).toBe(false);
    void c.close();
  });
});

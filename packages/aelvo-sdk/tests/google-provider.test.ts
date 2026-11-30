import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AuthenticationError,
  CancellationError,
  ContentFilterError,
  ExplicitCredentialResolver,
  InvalidProtocolResponseError,
  InvalidRequestError,
  QuotaExhaustedError,
  RateLimitError,
  TimeoutError,
  UnsupportedCapabilityError,
  UnsupportedModelError,
  createAIClient,
  type InferenceRequest,
  type StreamEvent,
} from "../src/index.js";
import { createGoogleAdapter, sanitizeGeminiSchema } from "../src/providers/google/index.js";

describe("Google Gemini direct REST adapter over controlled local HTTP server", () => {
  let server: ReturnType<typeof createServer>;
  let baseUrl: string;
  const seenRequests: Array<{ url: string; headers: IncomingMessage["headers"]; body: unknown }> = [];

  beforeAll(async () => {
    server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let parsedBody: unknown = rawBody;
      try {
        if (rawBody.length > 0) parsedBody = JSON.parse(rawBody);
      } catch {
        // leave raw
      }
      seenRequests.push({ url: req.url ?? "", headers: req.headers, body: parsedBody });

      const u = new URL(req.url ?? "/", "http://127.0.0.1");

      // Model discovery with pagination
      if (req.method === "GET" && u.pathname === "/v1beta/models") {
        const pageToken = u.searchParams.get("pageToken");
        res.writeHead(200, { "content-type": "application/json", "x-request-id": "req_models_1" });
        if (!pageToken) {
          res.end(
            JSON.stringify({
              models: [
                {
                  name: "models/gemini-2.5-flash",
                  displayName: "Gemini 2.5 Flash",
                  inputTokenLimit: 1_048_576,
                  outputTokenLimit: 65_536,
                  supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
                  thinking: true,
                },
              ],
              nextPageToken: "page_2",
            }),
          );
        } else {
          res.end(
            JSON.stringify({
              models: [
                {
                  name: "models/gemini-2.0-flash",
                  displayName: "Gemini 2.0 Flash",
                  inputTokenLimit: 1_048_576,
                  outputTokenLimit: 8_192,
                  supportedGenerationMethods: ["generateContent"],
                },
              ],
            }),
          );
        }
        return;
      }

      // Non-streaming generateContent
      if (req.method === "POST" && u.pathname.endsWith(":generateContent")) {
        const body = parsedBody as Record<string, unknown>;
        const contentsStr = JSON.stringify(body["contents"] ?? []);

        if (contentsStr.includes("TRIGGER_EMPTY")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ candidates: [] }));
          return;
        }
        if (contentsStr.includes("TRIGGER_SAFETY_PROMPT")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ promptFeedback: { blockReason: "SAFETY", blockReasonMessage: "Blocked prompt" } }));
          return;
        }
        if (contentsStr.includes("TRIGGER_RATE_LIMIT")) {
          res.writeHead(429, { "content-type": "application/json", "retry-after": "1" });
          res.end(
            JSON.stringify({
              error: {
                code: 429,
                status: "RESOURCE_EXHAUSTED",
                message: "Too many requests per minute",
              },
            }),
          );
          return;
        }
        if (contentsStr.includes("TRIGGER_QUOTA_ZERO")) {
          res.writeHead(429, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                code: 429,
                status: "RESOURCE_EXHAUSTED",
                message: "Quota exceeded for quota metric, limit: 0",
                details: [{ reason: "RATE_LIMIT_EXCEEDED", violations: [{ quotaId: "free_tier_requests" }] }],
              },
            }),
          );
          return;
        }
        if (contentsStr.includes("TRIGGER_401")) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: { code: 401, status: "UNAUTHENTICATED", message: "API key not valid: AIzaFakeKey1234567890123456789012345" },
            }),
          );
          return;
        }
        if (contentsStr.includes("TRIGGER_404")) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { code: 404, status: "NOT_FOUND", message: "Model not found" } }));
          return;
        }
        if (contentsStr.includes("TRIGGER_STRUCTURED_OK")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              candidates: [{ content: { role: "model", parts: [{ text: '{"answer":42}' }] }, finishReason: "STOP" }],
              usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 14 },
            }),
          );
          return;
        }
        if (contentsStr.includes("TRIGGER_STRUCTURED_BAD_JSON")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              candidates: [{ content: { role: "model", parts: [{ text: "not-json" }] }, finishReason: "STOP" }],
            }),
          );
          return;
        }
        if (contentsStr.includes("TRIGGER_GROUNDING")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              candidates: [
                {
                  content: { role: "model", parts: [{ text: "Node 24 is LTS." }] },
                  finishReason: "STOP",
                  groundingMetadata: {
                    webSearchQueries: ["nodejs 24 lts"],
                    groundingChunks: [{ web: { uri: "https://nodejs.org/en", title: "Node.js" } }],
                    groundingSupports: [{ segment: { startIndex: 0, endIndex: 15, text: "Node 24 is LTS." }, groundingChunkIndices: [0] }],
                  },
                },
              ],
            }),
          );
          return;
        }
        if (contentsStr.includes("TRIGGER_MULTI_TOOL")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [
                      { thought: true, text: "Thinking...", thoughtSignature: "sig_think_0" },
                      { functionCall: { id: "fc_1", name: "get_time", args: { tz: "UTC" } }, thoughtSignature: "sig_fc_1" },
                      { functionCall: { name: "get_weather", args: { city: "NYC" } } },
                    ],
                  },
                  finishReason: "STOP",
                },
              ],
              usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 8, thoughtsTokenCount: 3, totalTokenCount: 23 },
            }),
          );
          return;
        }

        res.writeHead(200, { "content-type": "application/json", "x-request-id": "req_gen_ok" });
        res.end(
          JSON.stringify({
            candidates: [{ content: { role: "model", parts: [{ text: "Hello from Gemini REST!" }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 6, candidatesTokenCount: 5, totalTokenCount: 11 },
          }),
        );
        return;
      }

      // Streaming SSE streamGenerateContent?alt=sse
      if (req.method === "POST" && u.pathname.endsWith(":streamGenerateContent")) {
        const body = parsedBody as Record<string, unknown>;
        const contentsStr = JSON.stringify(body["contents"] ?? []);

        if (contentsStr.includes("TRIGGER_SLOW_STREAM")) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write('data: {"candidates":[{"content":{"role":"model","parts":[{"text":"part1"}]}}]}\n\n');
          setTimeout(() => {
            if (!res.destroyed) res.end();
          }, 400);
          return;
        }

        if (contentsStr.includes("TRIGGER_ABRUPT_STREAM")) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write('data: {"candidates":[{"content":{"role":"model","parts":[{"text":"partial"}]}}]}\n\n');
          res.destroy();
          return;
        }

        res.writeHead(200, { "content-type": "text/event-stream", "x-request-id": "req_sse_1" });
        const frames = [
          'data: {"candidates":[{"content":{"role":"model","parts":[{"thought":true,"text":"Plan"}]}}]}\n\n',
          'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Hello 🚀 "}]}},{"content":{"role":"model","parts":[{"text":"World"}]}}]}\n\n',
          'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"World"}]},"groundingMetadata":{"webSearchQueries":["q"],"groundingChunks":[{"web":{"uri":"https://example.com","title":"Ex"}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":4,"totalTokenCount":9}}\n\n',
        ];
        // Fragment across small chunks including inside UTF-8 emoji
        const payload = Buffer.from(frames.join(""), "utf8");
        for (let i = 0; i < payload.length; i += 7) {
          res.write(payload.subarray(i, Math.min(payload.length, i + 7)));
        }
        res.end();
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}/v1beta`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function makeClient(apiKey = "AIzaSyTestKey12345678901234567890123456", extraValidator?: (v: unknown) => { valid: boolean; reason?: string }) {
    const creds = new ExplicitCredentialResolver({
      google: { kind: "api_key", apiKey },
    });
    return {
      creds,
      client: createAIClient({
        provider: "google",
        adapter: createGoogleAdapter(
          extraValidator === undefined ? {} : { structuredValidator: extraValidator },
        ),
        baseUrl,
        trustKind: "explicit_local_http",
        allowInsecureLocalHttp: true,
        credentials: creds,
      }),
    };
  }

  it("discovers paginated models and sends x-goog-api-key header (never in URL)", async () => {
    const { client } = makeClient();
    const models = await client.discoverModels("google");
    expect(models.map((m) => m.modelId)).toEqual(["gemini-2.5-flash", "gemini-2.0-flash"]);
    expect(models[0]?.capabilities.reasoning.support).toBe("supported");
    expect(models[0]?.capabilities.reasoning.evidence).toBe("discovered");

    const lastReq = seenRequests[seenRequests.length - 1]!;
    expect(lastReq.headers["x-goog-api-key"]).toBe("AIzaSyTestKey12345678901234567890123456");
    expect(lastReq.url).not.toContain("AIza");
    await client.close();
  });

  it("handles basic generation, thinking, multi-tool calls, and thoughtSignature round-trip", async () => {
    const { client } = makeClient();

    const r1 = await client.generate({
      model: "gemini-2.5-flash",
      systemInstruction: "Be brief.",
      messages: [{ role: "user", content: [{ type: "text", text: "TRIGGER_MULTI_TOOL" }] }],
      tools: [
        { name: "get_time", description: "Get time", parameters: { type: "object", properties: { tz: { type: "string" } } } },
        { name: "get_weather", description: "Get weather", parameters: { type: "object", properties: { city: { type: "string" } } } },
      ],
      options: { reasoning: { budgetTokens: 1024, includeThoughts: true } },
    });

    expect(r1.finishReason).toBe("tool_calls");
    expect(r1.toolCalls.length).toBe(2);
    expect(r1.toolCalls[0]?.id).toBe("fc_1");
    expect(r1.toolCalls[0]?.providerMetadata?.["thoughtSignature"]).toBe("sig_fc_1");
    expect(r1.toolCalls[1]?.id).toMatch(/^synthetic_fc_/);
    expect(r1.toolCalls[1]?.providerMetadata?.["syntheticId"]).toBe(true);
    expect(r1.usage?.reasoningTokens).toBe(3);

    // Round-trip tool calls & responses cleanly
    const r2 = await client.generate({
      model: "gemini-2.5-flash",
      messages: [
        { role: "user", content: [{ type: "text", text: "Check time and weather" }] },
        r1.message,
        {
          role: "tool",
          content: [
            { type: "tool_result", response: { callId: r1.toolCalls[0]!.id, name: "get_time", content: { now: "12:00Z" } } },
            { type: "tool_result", response: { callId: r1.toolCalls[1]!.id, name: "get_weather", content: { temp: 72 } } },
          ],
        },
      ],
    });
    expect(r2.text).toBe("Hello from Gemini REST!");
    const serialized = JSON.stringify(seenRequests[seenRequests.length - 1]!.body);
    expect(serialized).toContain("sig_fc_1");
    expect(serialized).not.toContain("synthetic_fc_");
    await client.close();
  });

  it("streams incremental SSE events across fragmented UTF-8 chunks with grounding and usage", async () => {
    const { client } = makeClient();
    const stream = client.stream({
      model: "gemini-2.5-flash",
      messages: [{ role: "user", content: [{ type: "text", text: "stream please" }] }],
    });

    const events: StreamEvent[] = [];
    for await (const evt of stream) events.push(evt);
    const final = await stream.response;

    expect(final.text).toBe("Hello 🚀 World");
    expect(final.usage?.totalTokens).toBe(9);
    expect(events.some((e) => e.type === "thinking_delta" && e.delta === "Plan")).toBe(true);
    expect(events.some((e) => e.type === "metadata")).toBe(true);
    await client.close();
  });

  it("rejects incompatible options, invalid schemas, empty candidates, and safety blocks", async () => {
    const { client } = makeClient();

    await expect(
      client.generate({
        model: "gemini-2.0-flash",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        options: { reasoning: { budgetTokens: 100 } },
      }),
    ).rejects.toThrowError(UnsupportedCapabilityError);

    expect(() =>
      sanitizeGeminiSchema({ type: "object", patternProperties: { "^a": { type: "string" } } }),
    ).toThrowError(InvalidRequestError);

    await expect(
      client.generate({
        model: "gemini-2.5-flash",
        messages: [{ role: "user", content: [{ type: "text", text: "TRIGGER_EMPTY" }] }],
      }),
    ).rejects.toThrowError(InvalidProtocolResponseError);

    await expect(
      client.generate({
        model: "gemini-2.5-flash",
        messages: [{ role: "user", content: [{ type: "text", text: "TRIGGER_SAFETY_PROMPT" }] }],
      }),
    ).rejects.toThrowError(ContentFilterError);

    await client.close();
  });

  it("distinguishes transient rate limits from permanent quota exhaustion and redacts leaked secrets", async () => {
    const { client } = makeClient();

    await expect(
      client.generate({
        model: "gemini-2.5-flash",
        messages: [{ role: "user", content: [{ type: "text", text: "TRIGGER_RATE_LIMIT" }] }],
      }),
    ).rejects.toThrowError(RateLimitError);

    await expect(
      client.generate({
        model: "gemini-2.5-flash",
        messages: [{ role: "user", content: [{ type: "text", text: "TRIGGER_QUOTA_ZERO" }] }],
      }),
    ).rejects.toThrowError(QuotaExhaustedError);

    try {
      await client.generate({
        model: "gemini-2.5-flash",
        messages: [{ role: "user", content: [{ type: "text", text: "TRIGGER_401" }] }],
      });
    } catch (err) {
      expect(err).toBeInstanceOf(AuthenticationError);
      expect((err as Error).message).not.toContain("AIzaFakeKey");
    }

    await expect(
      client.generate({
        model: "gemini-2.5-flash",
        messages: [{ role: "user", content: [{ type: "text", text: "TRIGGER_404" }] }],
      }),
    ).rejects.toThrowError(UnsupportedModelError);

    await client.close();
  });

  it("validates structured JSON, grounding, multimodal parts, and stream timeouts/cancellation", async () => {
    const { client } = makeClient(undefined, (v) =>
      typeof (v as { answer?: unknown }).answer === "number"
        ? { valid: true }
        : { valid: false, reason: "answer must be number" },
    );

    const okStruct = await client.generate({
      model: "gemini-2.5-flash",
      messages: [{ role: "user", content: [{ type: "text", text: "TRIGGER_STRUCTURED_OK" }] }],
      options: {
        structuredOutput: {
          mode: "json_schema",
          schema: { type: "object", properties: { answer: { type: "number" } }, required: ["answer"] },
        },
      },
    });
    expect(okStruct.structuredJson).toEqual({ answer: 42 });

    await expect(
      client.generate({
        model: "gemini-2.5-flash",
        messages: [{ role: "user", content: [{ type: "text", text: "TRIGGER_STRUCTURED_BAD_JSON" }] }],
        options: { structuredOutput: { mode: "json_object" } },
      }),
    ).rejects.toThrowError(InvalidProtocolResponseError);

    const grounded = await client.generate({
      model: "gemini-2.5-flash",
      messages: [{ role: "user", content: [{ type: "text", text: "TRIGGER_GROUNDING" }] }],
      options: { extensions: { googleSearch: true } },
    });
    expect(grounded.rawMetadata?.["grounding"]).toBeDefined();

    // Rejects arbitrary external image URL (never fetches automatically)
    await expect(
      client.generate({
        model: "gemini-2.5-flash",
        messages: [
          {
            role: "user",
            content: [{ type: "image", source: { kind: "uri", uri: "https://evil.example/a.png" } }],
          },
        ],
      }),
    ).rejects.toThrowError(InvalidRequestError);

    // Stream deadline timeout
    const slowStream = client.stream({
      model: "gemini-2.5-flash",
      messages: [{ role: "user", content: [{ type: "text", text: "TRIGGER_SLOW_STREAM" }] }],
      options: { timeoutMs: 120 },
    });
    await expect(
      (async () => {
        for await (const _ of slowStream) {
          // wait for timeout
        }
      })(),
    ).rejects.toThrowError(TimeoutError);

    // Caller abort cancellation
    const ac = new AbortController();
    const cancelStream = client.stream({
      model: "gemini-2.5-flash",
      messages: [{ role: "user", content: [{ type: "text", text: "TRIGGER_SLOW_STREAM" }] }],
      options: { signal: ac.signal },
    });
    ac.abort();
    await expect(
      (async () => {
        for await (const _ of cancelStream) {
          // aborted
        }
      })(),
    ).rejects.toThrowError(CancellationError);

    await client.close();
  });
});

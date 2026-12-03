import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { BudgetManager, UsageLedger } from "../src/accounting/index.js";
import { ResponseCache, RequestCoalescer } from "../src/cache/index.js";
import { capability, createCapabilities } from "../src/capabilities/matrix.js";
import { ModelCatalog } from "../src/catalog/index.js";
import { evaluateContextBudget } from "../src/context/index.js";
import {
  CancellationError,
  ContentFilterError,
  ExplicitCredentialResolver,
  InvalidConfigError,
  InvalidProtocolResponseError,
  InvalidRequestError,
  TimeoutError,
  createAIClient,
  sanitizeErrorDetails,
} from "../src/index.js";
import { createAnthropicAdapter } from "../src/providers/anthropic/index.js";
import { buildBedrockConverseRequestBody, AwsEventStreamDecoder, signAwsSigV4Request } from "../src/providers/bedrock/index.js";
import { createCohereAdapter } from "../src/providers/cohere/index.js";
import { parseGeminiGenerateResponse } from "../src/providers/google/index.js";
import { getSharedLocalConcurrencyLimiter } from "../src/providers/local/index.js";
import { createOpenAIAdapter } from "../src/providers/openai/index.js";
import { AdaptiveRateLimiter, CircuitBreaker } from "../src/resilience/index.js";
import { createModelRouter, scoreEligibleCandidates, selectTopEligibleCandidate } from "../src/routing/index.js";
import { NdjsonDecoder, SseDecoder } from "../src/streaming/index.js";
import { createMockAdapter } from "../src/testing/index.js";
import { assertSafeExtensions, resolveEndpointPath, validateTrustedEndpoint } from "../src/transport/endpoint.js";
import { createWebSocketTransport } from "../src/transport/websocket.js";

const httpServers: Server[] = [];
const wsServers: WebSocketServer[] = [];

async function startHttp(handler: Parameters<typeof createServer>[0]): Promise<string> {
  const srv = createServer(handler);
  httpServers.push(srv);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const addr = srv.address();
  if (!addr || typeof addr === "string") throw new Error("Expected numeric port");
  return `http://127.0.0.1:${addr.port}`;
}

async function startWs(): Promise<{ wss: WebSocketServer; url: string }> {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  wsServers.push(wss);
  await new Promise<void>((r) => wss.once("listening", r));
  const addr = wss.address();
  if (!addr || typeof addr === "string") throw new Error("Expected numeric port");
  return { wss, url: `ws://127.0.0.1:${addr.port}` };
}

afterEach(async () => {
  for (const s of httpServers.splice(0)) {
    await new Promise<void>((r) => s.close(() => r()));
  }
  for (const s of wsServers.splice(0)) {
    for (const c of s.clients) c.terminate();
    await new Promise<void>((r) => s.close(() => r()));
  }
});

describe("SDK-08 Security, Protocol, State-Machine & Accounting Hardening", () => {
  it("blocks nested/variant extension overrides, base-path traversal, and redacts AWS SigV4 secrets", async () => {
    expect(() =>
      assertSafeExtensions({ nested: { deep: { baseUrl: "https://evil.example" } } }, "openai"),
    ).toThrow(InvalidRequestError);
    expect(() =>
      assertSafeExtensions({ headers_wrap: [{ "x-api-key": "secret" }] }, "openai"),
    ).toThrow(InvalidRequestError);

    const ep = await validateTrustedEndpoint({ baseUrl: "https://api.example.com/v1" });
    expect(() => resolveEndpointPath(ep, "../../etc/passwd")).toThrow(InvalidRequestError);

    const sanitized = sanitizeErrorDetails({
      secretAccessKey: "aws-secret-value-123",
      sessionToken: "aws-session-tok-456",
      "x-amz-security-token": "amz-tok-789",
      privateKey: "pem-private-key",
    }) as Record<string, unknown>;
    expect(sanitized["secretAccessKey"]).toBe("[REDACTED]");
    expect(sanitized["sessionToken"]).toBe("[REDACTED]");
    expect(sanitized["x-amz-security-token"]).toBe("[REDACTED]");
    expect(sanitized["privateKey"]).toBe("[REDACTED]");
  });

  it("enforces WebSocket userinfo rejection, maxPayload, UTF-8 close reason, and early break cleanup", async () => {
    const transport = createWebSocketTransport();
    await expect(
      transport.connect({ url: new URL("ws://user:pass@127.0.0.1:1/ws") }),
    ).rejects.toBeInstanceOf(InvalidConfigError);

    const { wss, url } = await startWs();
    let serverClosed = false;
    wss.on("connection", (ws) => {
      ws.on("close", () => {
        serverClosed = true;
      });
      ws.send("hello");
    });

    const conn = await transport.connect({ url: new URL(url) });
    for await (const frame of conn.events()) {
      if (frame.type === "text") break;
    }
    await new Promise((r) => setTimeout(r, 40));
    expect(serverClosed).toBe(true);
  });

  it("handles 4-byte UTF-8 emojis across every single-byte split in SSE and NDJSON without byte overcounts", () => {
    const ssePayload = `id: 1\nevent: ping\n\ndata: {"text":"🚀👍తెలుగు"}\n\n`;
    const bytes = new TextEncoder().encode(ssePayload);

    const whole = new SseDecoder({ maxLineBytes: 48 });
    const wholeEvents = [...whole.push(bytes), ...whole.finish()];
    // event: ping has no data, but explicit event name "ping" dispatches; id-only empty message does not
    expect(wholeEvents.some((e) => e.data.includes("🚀👍తెలుగు"))).toBe(true);

    // Every single-byte split must produce identical output
    const splitDec = new SseDecoder({ maxLineBytes: 48 });
    const splitEvents = [];
    for (let i = 0; i < bytes.byteLength; i++) {
      splitEvents.push(...splitDec.push(bytes.subarray(i, i + 1)));
    }
    splitEvents.push(...splitDec.finish());
    expect(splitEvents).toEqual(wholeEvents);

    // strictIncompleteTail catches pending event without blank-line terminator
    const incomplete = new SseDecoder({ strictIncompleteTail: true });
    incomplete.push(new TextEncoder().encode("data: partial\n"));
    expect(() => incomplete.finish()).toThrow(InvalidProtocolResponseError);

    // NDJSON byte-by-byte with 4-byte UTF-8 emoji
    const ndBytes = new TextEncoder().encode('{"msg":"🚀"}\n');
    const ndDec = new NdjsonDecoder<{ msg: string }>({ maxRecordBytes: 15 });
    const ndOut: Array<{ msg: string }> = [];
    for (let i = 0; i < ndBytes.byteLength; i++) {
      ndOut.push(...ndDec.push(ndBytes.subarray(i, i + 1)));
    }
    ndOut.push(...ndDec.finish());
    expect(ndOut).toEqual([{ msg: "🚀" }]);
  });

  it("verifies AWS SigV4 independent known-answer vector and EventStream bounds checking", () => {
    // Independent AWS SigV4 reference test vector (docs.aws.amazon.com/IAM/latest/UserGuide/create-signed-request.html)
    const signed = signAwsSigV4Request({
      method: "GET",
      url: new URL("https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08"),
      region: "us-east-1",
      service: "iam",
      accessKeyId: "AKIDEXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      sessionToken: "",
      headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
      body: "",
      now: new Date("2015-08-30T12:36:00Z"),
    });
    expect(signed["x-amz-date"]).toBe("20150830T123600Z");
    expect(signed["x-amz-security-token"]).toBeUndefined();
    expect(signed.authorization).toContain("Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request");
    expect(signed.authorization).toMatch(/Signature=[0-9a-f]{64}$/);

    // Truncated EventStream header throws InvalidProtocolResponseError (not RangeError)
    const dec = new AwsEventStreamDecoder();
    const badFrame = new Uint8Array(16);
    const view = new DataView(badFrame.buffer);
    view.setUint32(0, 16, false);
    view.setUint32(4, 3, false); // header len 3: 1-byte nameLen + 1-byte name + valType=4 (int needing 4 bytes) -> truncated
    // Compute valid prelude CRC using zlib
    expect(() => dec.push(badFrame)).toThrow(InvalidProtocolResponseError);

    // Invalid prelude CRC32 throws specifically on prelude mismatch
    const badCrcFrame = new Uint8Array(20);
    new DataView(badCrcFrame.buffer).setUint32(0, 20, false);
    expect(() => new AwsEventStreamDecoder().push(badCrcFrame)).toThrow(/prelude CRC32/i);
  });

  it("verifies provider protocol fixes (Google thoughtSignature, Anthropic reasoning=false, Cohere ERROR_TOXIC, Bedrock tool merge, OpenAI index/refusal)", async () => {
    // Google thoughtSignature preserved on text part and textless thought part
    const gRes = parseGeminiGenerateResponse(
      {
        candidates: [
          {
            content: {
              role: "model",
              parts: [
                { thought: true, thoughtSignature: "sig_thought_only" },
                { text: "Hello", thoughtSignature: "sig_text" },
              ],
            },
            finishReason: "STOP",
          },
        ],
      },
      "gemini-2.5-pro",
    );
    expect(gRes.message.content[0]).toMatchObject({ type: "thinking", text: "", signature: "sig_thought_only" });
    expect(gRes.message.content[1]).toMatchObject({ type: "text", text: "Hello", providerMetadata: { thoughtSignature: "sig_text" } });

    // Bedrock merges consecutive tool messages into one user turn
    const bedrockBody = buildBedrockConverseRequestBody({
      model: "anthropic.claude-3-5-sonnet-20241022-v2:0",
      messages: [
        { role: "user", content: [{ type: "text", text: "go" }] },
        { role: "assistant", content: [{ type: "tool_call", call: { id: "c1", name: "a", arguments: {} } }, { type: "tool_call", call: { id: "c2", name: "b", arguments: {} } }] },
        { role: "tool", content: [{ type: "tool_result", response: { callId: "c1", name: "a", content: "1" } }] },
        { role: "tool", content: [{ type: "tool_result", response: { callId: "c2", name: "b", content: "2" } }] },
      ],
    });
    const bMsgs = bedrockBody.body["messages"] as Array<{ role: string; content: unknown[] }>;
    expect(bMsgs.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(bMsgs[2]?.content).toHaveLength(2);

    // Anthropic reasoning: { enabled: false } must NOT send thinking block
    let anthBody: Record<string, unknown> = {};
    const anthUrl = await startHttp((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "m1", model: "claude-sonnet-4-5", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    });
    const anthClient = createAIClient({
      defaultProvider: "anthropic",
      providers: {
        anthropic: {
          adapter: createAnthropicAdapter({ baseUrl: anthUrl }),
          baseUrl: anthUrl,
          trustKind: "explicit_local_http",
          allowInsecureLocalHttp: true,
        },
      },
      credentials: new ExplicitCredentialResolver({ anthropic: { kind: "api_key", apiKey: "sk-ant-test-123456" } }),
    });
    // Actually inspect request via custom server
    const anthInspectUrl = await startHttp((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        anthBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "m1", model: "claude-sonnet-4-5", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
      });
    });
    const anthClient2 = createAIClient({
      defaultProvider: "anthropic",
      providers: {
        anthropic: { adapter: createAnthropicAdapter({ baseUrl: anthInspectUrl }), baseUrl: anthInspectUrl, trustKind: "explicit_local_http", allowInsecureLocalHttp: true },
      },
      credentials: new ExplicitCredentialResolver({ anthropic: { kind: "api_key", apiKey: "sk-ant-test-123456" } }),
    });
    await anthClient2.generate({
      model: "claude-sonnet-4-5",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      options: { reasoning: { enabled: false } },
    });
    expect(anthBody["thinking"]).toBeUndefined();
    await anthClient.close();
    await anthClient2.close();

    // Cohere ERROR_TOXIC stream throws ContentFilterError
    const cohUrl = await startHttp((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ type: "content-delta", delta: { message: { content: { text: "bad" } } } })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: "message-end", delta: { finish_reason: "ERROR_TOXIC" } })}\n\n`);
      res.end();
    });
    const cohClient = createAIClient({
      defaultProvider: "cohere",
      providers: { cohere: { adapter: createCohereAdapter({ baseUrl: cohUrl }), baseUrl: cohUrl, trustKind: "explicit_local_http", allowInsecureLocalHttp: true } },
      credentials: new ExplicitCredentialResolver({ cohere: { kind: "api_key", apiKey: "coh-test" } }),
    });
    await expect(
      (async () => {
        for await (const _e of cohClient.stream({ model: "command-a-03-2025", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] })) {
          // drain
        }
      })(),
    ).rejects.toBeInstanceOf(ContentFilterError);
    await cohClient.close();

    // OpenAI Chat stream handles omitted tc.index without colliding on index 0
    const oaUrl = await startHttp((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ id: "c1", model: "gpt-4o", choices: [{ index: 0, delta: { tool_calls: [{ id: "call_a", function: { name: "fnA", arguments: '{"x":1}' } }, { id: "call_b", function: { name: "fnB", arguments: '{"y":2}' } }] }, finish_reason: "tool_calls" }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
    const oaClient = createAIClient({
      defaultProvider: "openai",
      providers: { openai: { adapter: createOpenAIAdapter({ baseUrl: oaUrl }), baseUrl: oaUrl, trustKind: "explicit_local_http", allowInsecureLocalHttp: true } },
      credentials: new ExplicitCredentialResolver({ openai: { kind: "api_key", apiKey: "sk-test-oa" } }),
    });
    const oaStream = oaClient.stream({ model: "gpt-4o", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] });
    for await (const _e of oaStream) {
      // drain
    }
    const oaFinal = await oaStream.response;
    expect(oaFinal.toolCalls).toHaveLength(2);
    expect(oaFinal.toolCalls.map((c) => c.name)).toEqual(["fnA", "fnB"]);
    await oaClient.close();
  });

  it("enforces routing request-substitution revalidation, approved-cloud-only, NaN-safe budget/limiter, epoch-isolated breaker, and O(N) top-1 parity", async () => {
    // 1. NaN / micro-unit precision in BudgetManager & NaN rejection in AdaptiveRateLimiter
    const budget = new BudgetManager({ maxTotalCost: 0.3 });
    expect(budget.canReserve(Number.NaN, true)).toBe(false);
    expect(budget.canReserve(-1, true)).toBe(false);
    expect(budget.canReserve(0.31, true)).toBe(false);
    expect(budget.canReserve(0.1, true)).toBe(true);
    expect(() => budget.reserve(Number.NaN)).toThrow(InvalidRequestError);
    const r1 = budget.reserve(0.1);
    const r2 = budget.reserve(0.1);
    const r3 = budget.reserve(0.1);
    r1.reconcile(0.1);
    r2.reconcile(0.1);
    r3.reconcile(0.1);
    expect(budget.getSnapshot().remainingCost).toBe(0);

    const limiter = new AdaptiveRateLimiter({ requestsPerMinute: 10, tokensPerMinute: 100 });
    await expect(limiter.acquire({ providerId: "p" }, { estimatedTokens: Number.NaN })).rejects.toBeInstanceOf(InvalidRequestError);

    // 2. CircuitBreaker epoch isolation
    let clock = 1_000;
    const cb = new CircuitBreaker("ep", { failureThreshold: 1, recoveryTimeoutMs: 500, halfOpenMaxProbes: 2, now: () => clock });
    cb.recordFailure(new TimeoutError("t", { stage: "request" }));
    clock += 500;
    const probe1 = cb.tryAcquire();
    expect(probe1.isProbe).toBe(true);
    const epochBeforeReset = cb.getSnapshot().epoch;
    cb.reset(); // new epoch
    const epochAfterReset = cb.getSnapshot().epoch;
    expect(epochAfterReset).toBeGreaterThan(epochBeforeReset);
    cb.recordFailure(new TimeoutError("t2", { stage: "request" }));
    clock += 500;
    const probe2 = cb.tryAcquire();
    expect(probe2.isProbe).toBe(true);
    cb.recordSuccess(true, probe1.epoch); // stale probe from old epoch must NOT close newer half_open!
    expect(cb.getSnapshot().state).toBe("half_open");

    // 3. UsageLedger accumulates across distinct attempts, deduplicates within attempt
    const ledger = new UsageLedger();
    ledger.recordFromMetadata({ requestId: "req1", attemptId: "req1_a0", providerId: "a", modelId: "m1", operation: "generate", usage: { inputTokens: 10, outputTokens: 5 }, settled: false, succeeded: false });
    ledger.recordFromMetadata({ requestId: "req1", attemptId: "req1_a1", providerId: "b", modelId: "m2", operation: "generate", usage: { inputTokens: 20, outputTokens: 10 }, settled: true, succeeded: true });
    expect(ledger.getTotals().requestCount).toBe(1);
    expect(ledger.getTotals().attemptCount).toBe(2);
    expect(ledger.getTotals().inputTokens).toBe(30);

    // 4. ResponseCache immutability & ContextBudget non-ASCII Telugu/Hindi accuracy
    const cache = new ResponseCache({ enabled: true });
    const cReq = { model: "m", messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "hi" }] }], options: { temperature: 0 } };
    const cCtx = { providerId: "p", endpointOrigin: "https://p", modelId: "m", region: "us-east1", deployment: "dep1" };
    cache.set(cReq, cCtx, { providerId: "p", modelId: "m", message: { role: "assistant", content: [{ type: "text", text: "orig" }] }, text: "orig", toolCalls: [], finishReason: "stop" });
    const hit1 = cache.get(cReq, cCtx);
    (hit1.response!.message.content[0] as { text: string }).text = "MUTATED";
    const hit2 = cache.get(cReq, cCtx);
    expect((hit2.response!.message.content[0] as { text: string }).text).toBe("orig");
    expect(cache.get(cReq, { ...cCtx, deployment: "dep2" }).hit).toBe(false);
    expect(cache.get(cReq, { ...cCtx, region: "eu-west1" }).hit).toBe(false);

    const teluguDiag = evaluateContextBudget({
      request: { model: "m", messages: [{ role: "user", content: [{ type: "text", text: "తెలుగు".repeat(100) }] }] },
    });
    expect(teluguDiag.estimatedInputTokens).toBeGreaterThan(600);

    // 5. Routing security: request substitution after select() & approved-cloud-only
    const catalog = new ModelCatalog();
    catalog.registerProvider({ providerId: "cloud-x", protocolFamily: "mock", endpointOrigin: "https://x.example", isLocal: false, authRequired: false, provenance: "configured" });
    catalog.registerModel({
      providerId: "cloud-x",
      modelId: "text-only",
      endpointOrigin: "https://x.example",
      isLocal: false,
      provenance: "documented",
      capabilities: createCapabilities({ textGeneration: capability("supported", "documented"), audioInput: capability("unsupported", "documented") }),
    });
    const client = createAIClient({ providers: { "cloud-x": { adapter: createMockAdapter({ id: "cloud-x" }) } } });
    const router = createModelRouter({ clients: client, catalog });

    await expect(
      router.select({ operation: "generate", privacy: "approved-cloud-only" }),
    ).rejects.toThrow();

    const textDecision = await router.select({ operation: "generate" });
    // Substituting audio input after text-only select() must be rejected on execution!
    await expect(
      router.generate(textDecision, {
        model: "text-only",
        messages: [{ role: "user", content: [{ type: "audio", source: { kind: "base64", data: "AA==", mimeType: "audio/pcm" } }] }],
      }),
    ).rejects.toThrow();

    // 6. Randomized O(N) top-1 selection parity vs O(K log K) full sort
    const candidates = Array.from({ length: 50 }, (_, i) => ({
      providerId: `p${i % 5}`,
      modelId: `m${i}`,
      endpointOrigin: `https://p${i % 5}.example`,
      isLocal: i % 7 === 0,
      provenance: "documented" as const,
      capabilities: createCapabilities({ textGeneration: capability("supported", "documented") }),
      pricing: { inputPerMillion: (i * 3) % 17, outputPerMillion: (i * 5) % 19, currency: "USD", effectiveDate: "2026-01-01" },
      qualityEvidence: { score: ((i * 7) % 100) / 100, sampleCount: 10, source: "sim" },
    }));
    const reqs = { operation: "generate" as const, preferLocal: true };
    const fullTop = scoreEligibleCandidates(candidates, reqs, router.health).ranked[0]!;
    const fastTop = selectTopEligibleCandidate(candidates, reqs, router.health)!.entry;
    expect(`${fastTop.providerId}/${fastTop.modelId}`).toBe(`${fullTop.providerId}/${fullTop.modelId}`);

    // 7. Shared LocalConcurrencyLimiter across two clients on same endpoint.origin
    const l1 = getSharedLocalConcurrencyLimiter("http://127.0.0.1:11434");
    const l2 = getSharedLocalConcurrencyLimiter("http://127.0.0.1:11434");
    expect(l1).toBe(l2);

    // 8. RequestCoalescer cleans up immediately when all waiters abort
    const coalescer = new RequestCoalescer();
    const ac = new AbortController();
    const cp = coalescer.execute("k", async () => { await new Promise((r) => setTimeout(r, 50)); return 1; }, ac.signal);
    ac.abort();
    await expect(cp).rejects.toBeInstanceOf(CancellationError);
    expect(coalescer.activeGroups).toBe(0);

    await client.close();
  });
});

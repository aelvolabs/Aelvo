import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  ExplicitCredentialResolver,
  InvalidConfigError,
  LocalModelUnavailableError,
  LocalServerUnavailableError,
  QuotaExhaustedError,
  RateLimitError,
  UnsupportedCapabilityError,
  createAIClient,
  type StreamEvent,
} from "../src/index.js";
import { createCompatibleAdapter } from "../src/providers/compatible/index.js";

const servers: Array<ReturnType<typeof createServer>> = [];

async function startServer(
  handler: (req: IncomingMessage, body: string, res: ServerResponse) => void,
): Promise<string> {
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => handler(req, Buffer.concat(chunks).toString("utf8"), res));
  });
  servers.push(srv);
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const addr = srv.address();
  if (!addr || typeof addr === "string") throw new Error("Expected numeric port");
  return `http://127.0.0.1:${addr.port}/v1`;
}

afterEach(async () => {
  for (const s of servers.splice(0)) {
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

describe("OpenAI-Compatible profiles & Local interoperability", () => {
  it("preserves DeepSeek reasoning_content, OpenRouter attribution headers, Perplexity citations, and Azure api-key", async () => {
    const seenHeaders: Array<IncomingMessage["headers"]> = [];
    const seenUrls: string[] = [];

    const url = await startServer((req, rawBody, res) => {
      seenHeaders.push(req.headers);
      seenUrls.push(req.url ?? "");
      const body = JSON.parse(rawBody) as { stream?: boolean };
      if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: {"choices":[{"index":0,"delta":{"reasoning_content":"Step 1. "}}]}\n\n`,
        );
        res.write(`data: {"choices":[{"index":0,"delta":{"content":"Answer"},"finish_reason":"stop"}]}\n\n`);
        res.end(`data: [DONE]\n\n`);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          model: "sonar",
          citations: ["https://example.com/1"],
          choices: [{ index: 0, message: { role: "assistant", content: "Cited answer" }, finish_reason: "stop" }],
        }),
      );
    });

    const creds = new ExplicitCredentialResolver({
      deepseek: { kind: "api_key", apiKey: "ds-secret" },
      openrouter: { kind: "api_key", apiKey: "or-secret" },
      perplexity: { kind: "api_key", apiKey: "pplx-secret" },
      "azure-openai": { kind: "api_key", apiKey: "az-secret" },
    });

    const client = createAIClient({
      credentials: creds,
      providers: {
        deepseek: {
          adapter: createCompatibleAdapter({ profile: "deepseek", baseUrl: url }),
          baseUrl: url,
          allowInsecureLocalHttp: true,
          trustKind: "explicit_local_http",
        },
        openrouter: {
          adapter: createCompatibleAdapter({ profile: "openrouter", baseUrl: url }),
          baseUrl: url,
          allowInsecureLocalHttp: true,
          trustKind: "explicit_local_http",
        },
        perplexity: {
          adapter: createCompatibleAdapter({ profile: "perplexity", baseUrl: url }),
          baseUrl: url,
          allowInsecureLocalHttp: true,
          trustKind: "explicit_local_http",
        },
        "azure-openai": {
          adapter: createCompatibleAdapter({ profile: "azure-openai", baseUrl: url, apiVersion: "2024-10-21" }),
          baseUrl: url,
          allowInsecureLocalHttp: true,
          trustKind: "explicit_local_http",
        },
      },
    });

    // DeepSeek: reasoning_content stream + explicit json_schema rejection
    const dsEvents: StreamEvent[] = [];
    const dsStream = client.stream({
      provider: "deepseek",
      model: "deepseek-reasoner",
      messages: [{ role: "user", content: [{ type: "text", text: "Why?" }] }],
    });
    for await (const e of dsStream) dsEvents.push(e);
    const dsRes = await dsStream.response;
    expect(dsEvents.some((e) => e.type === "thinking_delta" && e.delta === "Step 1. ")).toBe(true);
    expect(dsRes.message.metadata?.["reasoning_content"]).toBe("Step 1. ");
    await expect(
      client.generate({
        provider: "deepseek",
        model: "deepseek-chat",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        options: { structuredOutput: { mode: "json_schema", schema: { type: "object" } } },
      }),
    ).rejects.toBeInstanceOf(UnsupportedCapabilityError);

    // OpenRouter attribution headers
    await client.generate({
      provider: "openrouter",
      model: "openai/gpt-4o",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    });
    expect(seenHeaders[1]?.["http-referer"]).toBe("https://aelvo.dev");
    expect(seenHeaders[1]?.["x-title"]).toBe("AELVO");
    expect(seenHeaders[1]?.["authorization"]).toBe("Bearer or-secret");

    // Perplexity citations & unsupported tools rejection
    const pplx = await client.generate({
      provider: "perplexity",
      model: "sonar",
      messages: [{ role: "user", content: [{ type: "text", text: "cite" }] }],
    });
    expect(pplx.rawMetadata?.["citations"]).toEqual(["https://example.com/1"]);
    await expect(
      client.generate({
        provider: "perplexity",
        model: "sonar",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        tools: [{ name: "t", description: "t", parameters: { type: "object" } }],
      }),
    ).rejects.toBeInstanceOf(UnsupportedCapabilityError);

    // Azure api-key header + api-version query
    await client.generate({
      provider: "azure-openai",
      model: "gpt-4o",
      messages: [{ role: "user", content: [{ type: "text", text: "az" }] }],
    });
    expect(seenHeaders[3]?.["api-key"]).toBe("az-secret");
    expect(seenUrls[3]).toContain("api-version=2024-10-21");

    await client.close();
  });

  it("supports unauthenticated local loopback OpenAI-compatible servers and classifies local errors", async () => {
    const localUrl = await startServer((req, _body, res) => {
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "qwen2.5-7b-instruct", max_model_len: 32768 }] }));
        return;
      }
      if (req.url === "/v1/chat/completions") {
        const parsed = JSON.parse(_body) as { model?: string };
        if (parsed.model === "missing-model") {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Model not found", code: "model_not_found" } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            model: parsed.model,
            choices: [{ index: 0, message: { role: "assistant", content: "local ok" }, finish_reason: "stop" }],
          }),
        );
      }
    });

    const localClient = createAIClient({
      provider: "openai-compatible",
      adapter: createCompatibleAdapter({ baseUrl: localUrl }),
    });

    const models = await localClient.discoverModels();
    expect(models[0]?.modelId).toBe("qwen2.5-7b-instruct");
    expect(models[0]?.capabilities.limits.maxContextTokens).toBe(32768);

    const res = await localClient.generate({
      model: "qwen2.5-7b-instruct",
      messages: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
    });
    expect(res.text).toBe("local ok");

    await expect(
      localClient.generate({
        model: "missing-model",
        messages: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
      }),
    ).rejects.toBeInstanceOf(LocalModelUnavailableError);
    await localClient.close();

    // Unavailable local server -> LocalServerUnavailableError
    const downClient = createAIClient({
      provider: "vllm",
      adapter: createCompatibleAdapter({ profile: "vllm", baseUrl: "http://127.0.0.1:1/v1" }),
    });
    await expect(
      downClient.generate({
        model: "llama",
        messages: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
      }),
    ).rejects.toBeInstanceOf(LocalServerUnavailableError);
    await downClient.close();

    // Reject remote plaintext HTTP
    const remoteHttp = createAIClient({
      provider: "openai-compatible",
      adapter: createCompatibleAdapter({ baseUrl: "http://example.com/v1" }),
    });
    await expect(
      remoteHttp.generate({
        model: "m",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    ).rejects.toBeInstanceOf(InvalidConfigError);
    await remoteHttp.close();
  });

  it("distinguishes 429 rate_limit from insufficient_quota and keeps secrets redacted", async () => {
    const errUrl = await startServer((_req, rawBody, res) => {
      const parsed = JSON.parse(rawBody) as { model?: string };
      if (parsed.model === "quota") {
        res.writeHead(429, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              message: "You exceeded your current quota for key sk-secret-xyz",
              code: "insufficient_quota",
            },
          }),
        );
        return;
      }
      res.writeHead(429, { "content-type": "application/json", "retry-after": "2" });
      res.end(
        JSON.stringify({
          error: { message: "Rate limit reached (RPM)", code: "rate_limit_exceeded" },
        }),
      );
    });

    const client = createAIClient({
      provider: "groq",
      adapter: createCompatibleAdapter({ profile: "groq", baseUrl: errUrl }),
      baseUrl: errUrl,
      allowInsecureLocalHttp: true,
      trustKind: "explicit_local_http",
      credentials: new ExplicitCredentialResolver({ groq: { kind: "api_key", apiKey: "sk-secret-xyz" } }),
    });

    await expect(
      client.generate({
        model: "quota",
        messages: [{ role: "user", content: [{ type: "text", text: "q" }] }],
      }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(QuotaExhaustedError);
      expect((err as QuotaExhaustedError).retryable).toBe(false);
      expect((err as Error).message).not.toContain("sk-secret-xyz");
      return true;
    });

    await expect(
      client.generate({
        model: "rpm",
        messages: [{ role: "user", content: [{ type: "text", text: "r" }] }],
      }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(RateLimitError);
      expect((err as RateLimitError).retryable).toBe(true);
      expect((err as RateLimitError).retryAfterMs).toBe(2000);
      return true;
    });

    await client.close();
  });
});

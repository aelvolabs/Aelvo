import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  InvalidProtocolResponseError,
  LocalModelUnavailableError,
  LocalServerUnavailableError,
  ResourceExhaustedError,
  UnsupportedOperationError,
  createAIClient,
  type StreamEvent,
} from "../src/index.js";
import { createOllamaAdapter, type OllamaProviderInstance } from "../src/providers/ollama/index.js";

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
  return `http://127.0.0.1:${addr.port}`;
}

afterEach(async () => {
  for (const s of servers.splice(0)) {
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

describe("Ollama native local adapter", () => {
  it("supports /api/tags, /api/show, /api/ps, /api/version, load/unload, /api/chat, /api/generate, and /api/embed without credentials", async () => {
    const seenBodies: Array<{ path: string; body: unknown }> = [];

    const baseUrl = await startServer((req, rawBody, res) => {
      const url = req.url ?? "";
      if (req.method === "GET" && url === "/api/version") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ version: "0.9.1" }));
        return;
      }
      if (req.method === "GET" && url === "/api/tags") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            models: [
              {
                name: "qwen3:4b",
                size: 2_500_000_000,
                details: { family: "qwen3", parameter_size: "4B", quantization_level: "Q4_K_M" },
              },
            ],
          }),
        );
        return;
      }
      if (req.method === "GET" && url === "/api/ps") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            models: [{ name: "qwen3:4b", size: 2_500_000_000, size_vram: 2_200_000_000, context_length: 8192 }],
          }),
        );
        return;
      }

      const parsed = JSON.parse(rawBody) as Record<string, unknown>;
      seenBodies.push({ path: url, body: parsed });

      if (url === "/api/show") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            capabilities: ["completion", "tools", "thinking"],
            details: { family: "qwen3", parameter_size: "4B", quantization_level: "Q4_K_M" },
            thinking: { values: [false, true, "low", "medium", "high"], default: "medium" },
          }),
        );
        return;
      }

      if (url === "/api/embed") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            model: "nomic-embed-text",
            embeddings: [[0.1, 0.2], [0.3, 0.4]],
            prompt_eval_count: 6,
          }),
        );
        return;
      }

      if (url === "/api/generate") {
        if (parsed["keep_alive"] === 0 || parsed["prompt"] === undefined) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ model: parsed["model"], done: true, done_reason: "unload" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            model: "qwen3:4b",
            response: "Generated raw",
            done: true,
            done_reason: "stop",
            prompt_eval_count: 4,
            eval_count: 2,
          }),
        );
        return;
      }

      // /api/chat
      if ((parsed["messages"] as Array<{ role: string }>).some((m) => m.role === "tool")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            model: "qwen3:4b",
            message: { role: "assistant", content: "It is 22C." },
            done: true,
            done_reason: "stop",
            prompt_eval_count: 20,
            eval_count: 5,
            total_duration: 100_000_000,
            eval_duration: 50_000_000,
          }),
        );
        return;
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          model: "qwen3:4b",
          message: {
            role: "assistant",
            thinking: "Need weather tool",
            content: "",
            tool_calls: [{ function: { name: "get_weather", arguments: { city: "Hyderabad" } } }],
          },
          done: true,
          done_reason: "tool_calls",
          prompt_eval_count: 10,
          eval_count: 8,
        }),
      );
    });

    const client = createAIClient({
      provider: "ollama",
      adapter: createOllamaAdapter({ baseUrl }),
    });

    const models = await client.discoverModels();
    expect(models[0]?.modelId).toBe("qwen3:4b");

    const instance = (await client.registry.getInstance("ollama")) as OllamaProviderInstance;
    const health = await instance.lifecycle.health();
    expect(health).toEqual({ healthy: true, status: "ok", version: "0.9.1" });

    const installed = await instance.lifecycle.listInstalled!();
    expect(installed[0]?.quantization).toBe("Q4_K_M");

    const running = await instance.lifecycle.listRunning!();
    expect(running[0]?.sizeVramBytes).toBe(2_200_000_000);

    const shown = await instance.lifecycle.inspectModel!("qwen3:4b");
    expect(shown.capabilities.functionCalling.support).toBe("supported");
    expect(shown.capabilities.reasoning.support).toBe("supported");

    // Multi-turn tool call
    const turn1 = await client.generate({
      model: "qwen3:4b",
      messages: [{ role: "user", content: [{ type: "text", text: "Weather?" }] }],
      tools: [{ name: "get_weather", description: "Weather", parameters: { type: "object" } }],
      options: { reasoning: { effort: "low" } },
    });
    expect(turn1.finishReason).toBe("tool_calls");
    expect(turn1.toolCalls[0]?.providerMetadata?.["syntheticId"]).toBe(true);

    const turn2 = await client.generate({
      model: "qwen3:4b",
      messages: [
        { role: "user", content: [{ type: "text", text: "Weather?" }] },
        turn1.message,
        {
          role: "tool",
          content: [{ type: "tool_result", response: { callId: turn1.toolCalls[0]!.id, name: "get_weather", content: "22C" } }],
        },
      ],
    });
    expect(turn2.text).toBe("It is 22C.");
    expect((turn2.rawMetadata?.["timings"] as { evalTokensPerSec?: number }).evalTokensPerSec).toBe(100);

    // /api/generate mode
    const rawGen = await client.generate({
      model: "qwen3:4b",
      messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
      options: { extensions: { mode: "generate" } },
    });
    expect(rawGen.text).toBe("Generated raw");

    // /api/embed
    const emb = await client.embed({
      model: "nomic-embed-text",
      inputs: ["one", "two"],
      dimensions: 2,
    });
    expect(emb.embeddings).toHaveLength(2);

    await instance.lifecycle.unloadModel!("qwen3:4b");
    await client.close();
  });

  it("streams NDJSON incrementally across fragmented chunks and classifies OOM/404/down errors", async () => {
    const baseUrl = await startServer((_req, rawBody, res) => {
      const parsed = JSON.parse(rawBody) as { model?: string };
      if (parsed.model === "oom") {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "model requires more system memory (12 GiB) than is available" }));
        return;
      }
      if (parsed.model === "missing") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "model 'missing' not found, try pulling it first" }));
        return;
      }
      if (parsed.model === "bad-endpoint") {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("404 page not found");
        return;
      }

      res.writeHead(200, { "content-type": "application/x-ndjson" });
      const lines = [
        JSON.stringify({ model: "qwen3:4b", message: { role: "assistant", thinking: "Think " }, done: false }),
        JSON.stringify({ model: "qwen3:4b", message: { role: "assistant", content: "Hel" }, done: false }),
        JSON.stringify({ model: "qwen3:4b", message: { role: "assistant", content: "lo!" }, done: false }),
        JSON.stringify({
          model: "qwen3:4b",
          message: { role: "assistant", content: "" },
          done: true,
          done_reason: "stop",
          prompt_eval_count: 5,
          eval_count: 3,
          total_duration: 20_000_000,
        }),
      ].join("\n") + "\n";
      res.write(lines.slice(0, 60));
      res.end(lines.slice(60));
    });

    const client = createAIClient({
      provider: "ollama",
      adapter: createOllamaAdapter({ baseUrl }),
    });

    const stream = client.stream({
      model: "qwen3:4b",
      messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
    });
    const evts: StreamEvent[] = [];
    for await (const e of stream) evts.push(e);
    const doneRes = await stream.response;
    expect(evts.some((e) => e.type === "thinking_delta" && e.delta === "Think ")).toBe(true);
    expect(doneRes.text).toBe("Hello!");
    expect(doneRes.usage?.totalTokens).toBe(8);

    await expect(
      client.generate({ model: "oom", messages: [{ role: "user", content: [{ type: "text", text: "x" }] }] }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(ResourceExhaustedError);
      expect((err as ResourceExhaustedError).retryable).toBe(false);
      return true;
    });

    await expect(
      client.generate({ model: "missing", messages: [{ role: "user", content: [{ type: "text", text: "x" }] }] }),
    ).rejects.toBeInstanceOf(LocalModelUnavailableError);

    await expect(
      client.generate({ model: "bad-endpoint", messages: [{ role: "user", content: [{ type: "text", text: "x" }] }] }),
    ).rejects.toBeInstanceOf(UnsupportedOperationError);

    await client.close();

    // Down server -> LocalServerUnavailableError
    const down = createAIClient({
      provider: "ollama",
      adapter: createOllamaAdapter({ baseUrl: "http://127.0.0.1:1" }),
    });
    await expect(
      down.generate({ model: "qwen3:4b", messages: [{ role: "user", content: [{ type: "text", text: "x" }] }] }),
    ).rejects.toBeInstanceOf(LocalServerUnavailableError);
    await down.close();
  });

  it("enforces LocalConcurrencyLimiter across Ollama streams and releases slots on early consumer break", async () => {
    let activeRequests = 0;
    let maxObservedActive = 0;

    const baseUrl = await startServer((_req, rawBody, res) => {
      activeRequests += 1;
      maxObservedActive = Math.max(maxObservedActive, activeRequests);
      const parsed = JSON.parse(rawBody) as { stream?: boolean };
      if (parsed.stream === false) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            model: "qwen3:4b",
            message: { role: "assistant", content: "Three" },
            done: true,
            done_reason: "stop",
          }),
        );
        activeRequests -= 1;
        return;
      }
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.write(JSON.stringify({ model: "qwen3:4b", message: { role: "assistant", content: "One " }, done: false }) + "\n");
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.write(JSON.stringify({ model: "qwen3:4b", message: { role: "assistant", content: "Two" }, done: true }) + "\n");
          res.end();
        }
        activeRequests -= 1;
      }, 40);
      res.on("close", () => {
        clearTimeout(timer);
        if (activeRequests > 0) activeRequests -= 1;
      });
    });

    const client = createAIClient({
      provider: "ollama",
      adapter: createOllamaAdapter({
        baseUrl,
        concurrency: { maxConcurrent: 1, maxQueueSize: 4, queueTimeoutMs: 2_000 },
      }),
    });

    // 1. Early break releases the concurrency slot immediately for the next request
    const s1 = client.stream({
      model: "qwen3:4b",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    });
    for await (const evt of s1) {
      if (evt.type === "text_delta") break;
    }

    // 2. Concurrent stream + generate serialize strictly (maxObservedActive === 1)
    const s2Promise = (async () => {
      const s2 = client.stream({
        model: "qwen3:4b",
        messages: [{ role: "user", content: [{ type: "text", text: "two" }] }],
      });
      let text = "";
      for await (const evt of s2) {
        if (evt.type === "text_delta") text += evt.delta;
      }
      return text;
    })();
    const gPromise = client.generate({
      model: "qwen3:4b",
      messages: [{ role: "user", content: [{ type: "text", text: "three" }] }],
    });

    const [s2Text] = await Promise.all([s2Promise, gPromise]);
    expect(s2Text).toBe("One Two");
    expect(maxObservedActive).toBe(1);
    await client.close();
  });
});

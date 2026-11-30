import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  CancellationError,
  ResourceExhaustedError,
  TimeoutError,
} from "../src/index.js";
import {
  LocalConcurrencyLimiter,
  createLMStudioServerClient,
  createLlamaCppServerClient,
  createSglangServerClient,
  createVllmServerClient,
} from "../src/providers/local/index.js";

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

describe("Local server extensions (llama.cpp, LM Studio, vLLM, SGLang) & LocalConcurrencyLimiter", () => {
  it("queries native health, props, tokenize/detokenize, and model metadata endpoints", async () => {
    const baseUrl = await startServer((req, _body, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === "/health") {
        res.end(JSON.stringify({ status: "ok", slots_idle: 3, slots_processing: 1 }));
      } else if (req.url === "/props") {
        res.end(JSON.stringify({ total_slots: 4, model_path: "qwen2.5-3b-q4_k_m.gguf" }));
      } else if (req.url === "/tokenize") {
        res.end(JSON.stringify({ tokens: [101, 102, 103] }));
      } else if (req.url === "/detokenize") {
        res.end(JSON.stringify({ content: "hello" }));
      } else if (req.url === "/api/v0/models") {
        res.end(
          JSON.stringify({
            data: [{ id: "qwen2.5-3b", arch: "qwen2", quantization: "Q4_K_M", state: "loaded", loaded_context_length: 8192 }],
          }),
        );
      } else if (req.url === "/version") {
        res.end(JSON.stringify({ version: "0.7.2" }));
      } else if (req.url === "/get_model_info") {
        res.end(JSON.stringify({ model_path: "meta-llama/Llama-3.2-3B" }));
      }
    });

    const llama = createLlamaCppServerClient({ baseUrl });
    expect(await llama.health()).toEqual({ healthy: true, status: "ok", slotsIdle: 3, slotsTotal: 4 });
    expect(await llama.tokenize("hello")).toEqual([101, 102, 103]);
    expect(await llama.detokenize([101, 102, 103])).toBe("hello");

    const lms = createLMStudioServerClient({ baseUrl });
    const lmsModels = await lms.listNativeModels();
    expect(lmsModels[0]).toMatchObject({
      modelId: "qwen2.5-3b",
      loaded: true,
      quantization: "Q4_K_M",
      contextLength: 8192,
    });

    const vllm = createVllmServerClient({ baseUrl });
    expect(await vllm.version()).toBe("0.7.2");
    expect(await vllm.tokenize("m", "hi")).toEqual([101, 102, 103]);

    const sglang = createSglangServerClient({ baseUrl });
    expect(await sglang.modelInfo()).toEqual({ model_path: "meta-llama/Llama-3.2-3B" });
  });

  it("enforces bounded concurrency, queue overflow, queue timeout, and cancellation", async () => {
    const limiter = new LocalConcurrencyLimiter({ maxConcurrent: 1, maxQueueSize: 1, queueTimeoutMs: 40 });
    let releaseFirst!: () => void;
    const first = limiter.run(
      () => new Promise<string>((resolve) => {
        releaseFirst = () => resolve("first");
      }),
    );

    const queuedTimeout = limiter.run(async () => "second");
    // Queue is now full (1 active + 1 queued) -> 3rd rejects immediately with ResourceExhaustedError
    await expect(limiter.run(async () => "overflow")).rejects.toBeInstanceOf(ResourceExhaustedError);
    await expect(queuedTimeout).rejects.toBeInstanceOf(TimeoutError);

    const ac = new AbortController();
    const cancelled = limiter.run(async () => "cancelled", ac.signal);
    ac.abort();
    await expect(cancelled).rejects.toBeInstanceOf(CancellationError);

    releaseFirst();
    expect(await first).toBe("first");
  });
});

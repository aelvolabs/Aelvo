import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ExplicitCredentialResolver, createAIClient } from "../src/index.js";
import { createGoogleAdapter } from "../src/providers/google/index.js";

describe("Sustained workload and memory stability for Google SSE streaming", () => {
  let server: ReturnType<typeof createServer>;
  let baseUrl: string;

  beforeAll(async () => {
    const sseFrame =
      'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"tok "}]}}]}\n\n';
    const doneFrame =
      'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"end"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":1,"candidatesTokenCount":101}}\n\n';
    const fullStream = Buffer.from(sseFrame.repeat(100) + doneFrame, "utf8");

    server = createServer((_req: IncomingMessage, res: ServerResponse) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(fullStream);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}/v1beta`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("handles 100 concurrent/repeated streams (10,100+ SSE events) and credential rotations without unbounded heap growth", async () => {
    const creds = new ExplicitCredentialResolver({
      google: { kind: "api_key", apiKey: "AIzaSySustainedTest123456789012345678901" },
    });
    const client = createAIClient({
      provider: "google",
      adapter: createGoogleAdapter(),
      baseUrl,
      trustKind: "explicit_local_http",
      allowInsecureLocalHttp: true,
      credentials: creds,
    });

    const heapBefore = process.memoryUsage().heapUsed;
    let totalEvents = 0;

    // 10 rounds of 10 concurrent streams = 100 streams * 101 SSE events = 10,100 SSE events
    for (let round = 0; round < 10; round++) {
      await creds.set("google", {
        kind: "api_key",
        apiKey: `AIzaSySustainedTest${round}2345678901234567890`,
      });
      await Promise.all(
        Array.from({ length: 10 }, async () => {
          const stream = client.stream({
            model: "gemini-2.5-flash",
            messages: [{ role: "user", content: [{ type: "text", text: "bench" }] }],
          });
          for await (const evt of stream) {
            if (evt.type === "text_delta") totalEvents++;
          }
          await stream.response;
        }),
      );
    }

    const heapAfter = process.memoryUsage().heapUsed;
    expect(totalEvents).toBe(10_100);
    // Heap growth should remain modest (< 32 MiB) across 10,100 streamed events
    expect(heapAfter - heapBefore).toBeLessThan(32 * 1024 * 1024);

    await client.close();
  });
});

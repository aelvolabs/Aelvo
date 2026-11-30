import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  ExplicitCredentialResolver,
  InvalidProtocolResponseError,
  createAIClient,
  type StreamEvent,
} from "../src/index.js";
import { createCohereAdapter } from "../src/providers/cohere/index.js";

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
  return `http://127.0.0.1:${addr.port}/v2`;
}

afterEach(async () => {
  for (const s of servers.splice(0)) {
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

describe("Cohere v2 native protocol, embeddings & rerank", () => {
  it("handles v2 chat generate, streaming tool calls + citations, embed, rerank, and models", async () => {
    const baseUrl = await startServer((req, rawBody, res) => {
      if (req.method === "GET" && req.url === "/v2/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: "command-r-plus-08-2024", context_length: 128000 }] }));
        return;
      }
      const parsed = JSON.parse(rawBody) as Record<string, unknown>;
      if (req.url === "/v2/embed") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            embeddings: { float: [[0.5, 0.5], [0.1, 0.9]] },
            meta: { billed_units: { input_tokens: 4 } },
          }),
        );
        return;
      }
      if (req.url === "/v2/rerank") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            results: [
              { index: 1, relevance_score: 0.95, document: { text: "doc2" } },
              { index: 0, relevance_score: 0.25, document: { text: "doc1" } },
            ],
          }),
        );
        return;
      }
      if (parsed["stream"] === true) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: {"type":"message-start","id":"coh_s1"}\n\n`);
        res.write(`data: {"type":"tool-plan-delta","delta":{"message":{"tool_plan":"Will search"}}}\n\n`);
        res.write(`data: {"type":"tool-call-start","index":0,"delta":{"message":{"tool_calls":{"id":"tc_c1","function":{"name":"search","arguments":""}}}}}\n\n`);
        res.write(`data: {"type":"tool-call-delta","index":0,"delta":{"message":{"tool_calls":{"function":{"arguments":"{\\"q\\":\\"x\\"}"}}}}}\n\n`);
        res.write(`data: {"type":"tool-call-end","index":0}\n\n`);
        res.write(`data: {"type":"citation-start","delta":{"message":{"citations":{"start":0,"end":4,"text":"fact"}}}}\n\n`);
        res.write(`data: {"type":"content-delta","delta":{"message":{"content":{"text":"Done"}}}}\n\n`);
        res.write(`data: {"type":"message-end","delta":{"finish_reason":"TOOL_CALL","usage":{"tokens":{"input_tokens":7,"output_tokens":9}}}}\n\n`);
        res.end();
        return;
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "coh_1",
          finish_reason: "COMPLETE",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Hello from Cohere" }],
            citations: [{ start: 0, end: 5, text: "Hello" }],
          },
          usage: { tokens: { input_tokens: 3, output_tokens: 4 } },
        }),
      );
    });

    const client = createAIClient({
      provider: "cohere",
      adapter: createCohereAdapter(),
      baseUrl,
      allowInsecureLocalHttp: true,
      trustKind: "explicit_local_http",
      credentials: new ExplicitCredentialResolver({ cohere: { kind: "api_key", apiKey: "coh-secret" } }),
    });

    const models = await client.discoverModels();
    expect(models[0]?.modelId).toBe("command-r-plus-08-2024");

    const gen = await client.generate({
      model: "command-r-plus-08-2024",
      messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
    });
    expect(gen.text).toBe("Hello from Cohere");
    expect(gen.rawMetadata?.["citations"]).toHaveLength(1);

    const stream = client.stream({
      model: "command-r-plus-08-2024",
      messages: [{ role: "user", content: [{ type: "text", text: "Search" }] }],
    });
    const evts: StreamEvent[] = [];
    for await (const e of stream) evts.push(e);
    const doneRes = await stream.response;
    expect(evts.some((e) => e.type === "thinking_delta" && e.delta === "Will search")).toBe(true);
    expect(doneRes.toolCalls[0]).toMatchObject({ id: "tc_c1", name: "search", arguments: { q: "x" } });
    expect(doneRes.rawMetadata?.["citations"]).toHaveLength(1);

    const emb = await client.embed({
      model: "embed-english-v3.0",
      inputs: ["a", "b"],
      dimensions: 2,
    });
    expect(emb.embeddings).toHaveLength(2);

    const reranked = await client.rerank({
      model: "rerank-v3.5",
      query: "q",
      documents: ["doc1", "doc2"],
      topN: 2,
      returnDocuments: true,
    });
    expect(reranked.results[0]).toEqual({ index: 1, relevanceScore: 0.95, document: "doc2" });

    // Invalid embedding dimension rejection
    await expect(
      client.embed({ model: "embed-english-v3.0", inputs: ["a", "b"], dimensions: 99 }),
    ).rejects.toBeInstanceOf(InvalidProtocolResponseError);

    await client.close();
  });
});

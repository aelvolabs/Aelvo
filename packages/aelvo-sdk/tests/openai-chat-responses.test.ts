import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  ExplicitCredentialResolver,
  InvalidProtocolResponseError,
  createAIClient,
  type StreamEvent,
} from "../src/index.js";
import { createOpenAIAdapter } from "../src/providers/openai/index.js";

const servers: Array<ReturnType<typeof createServer>> = [];

async function startHttpServer(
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

describe("OpenAI Chat Completions, Responses & Embeddings", () => {
  it("supports Chat Completions generate, developer role, max_completion_tokens, tools, structured output, embed, and models", async () => {
    const seenRequests: Array<{ path: string; headers: IncomingMessage["headers"]; body: Record<string, unknown> }> = [];

    const baseUrl = await startHttpServer((req, rawBody, res) => {
      const url = req.url ?? "";
      if (req.method === "GET" && url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "gpt-4o" }, { id: "o3-mini" }] }));
        return;
      }
      const parsed = JSON.parse(rawBody) as Record<string, unknown>;
      seenRequests.push({ path: url, headers: req.headers, body: parsed });

      if (url === "/v1/embeddings") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            model: "text-embedding-3-small",
            data: [
              { index: 0, embedding: [0.1, 0.2, 0.3] },
              { index: 1, embedding: [0.4, 0.5, 0.6] },
            ],
            usage: { prompt_tokens: 6, total_tokens: 6 },
          }),
        );
        return;
      }

      res.writeHead(200, { "content-type": "application/json", "x-request-id": "req_oai_1" });
      res.end(
        JSON.stringify({
          id: "chatcmpl_1",
          model: "gpt-4o",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: '{"ok":true}',
              },
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 4,
            total_tokens: 14,
            completion_tokens_details: { reasoning_tokens: 1 },
          },
        }),
      );
    });

    const client = createAIClient({
      provider: "openai",
      adapter: createOpenAIAdapter({ organization: "org_123", project: "proj_456" }),
      baseUrl,
      allowInsecureLocalHttp: true,
      trustKind: "explicit_local_http",
      credentials: new ExplicitCredentialResolver({ openai: { kind: "api_key", apiKey: "sk-test-oai" } }),
    });

    const models = await client.discoverModels();
    expect(models.map((m) => m.modelId)).toEqual(["gpt-4o", "o3-mini"]);

    const gen = await client.generate({
      model: "gpt-4o",
      systemInstruction: "Be concise.",
      messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      tools: [
        {
          name: "lookup",
          description: "Lookup",
          parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
          strict: true,
        },
      ],
      toolChoice: { name: "lookup" },
      options: {
        maxOutputTokens: 128,
        structuredOutput: {
          mode: "json_schema",
          schemaName: "res",
          strict: true,
          schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false },
        },
      },
    });

    expect(gen.structuredJson).toEqual({ ok: true });
    expect(gen.usage?.reasoningTokens).toBe(1);
    expect(seenRequests[0]?.headers["authorization"]).toBe("Bearer sk-test-oai");
    expect(seenRequests[0]?.headers["openai-organization"]).toBe("org_123");
    expect(seenRequests[0]?.body["max_completion_tokens"]).toBe(128);
    expect((seenRequests[0]?.body["messages"] as Array<{ role: string }>)[0]?.role).toBe("developer");

    const emb = await client.embed({
      model: "text-embedding-3-small",
      inputs: ["alpha", "beta"],
      dimensions: 3,
    });
    expect(emb.embeddings).toHaveLength(2);
    expect(emb.embeddings[1]?.values).toEqual([0.4, 0.5, 0.6]);

    await client.close();
  });

  it("reconstructs interleaved multi-tool-call deltas across fragmented SSE chunks and rejects malformed JSON", async () => {
    const baseUrl = await startHttpServer((_req, _body, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const frames = [
        `data: {"id":"c1","model":"gpt-4o","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"sum","arguments":"{\\"a\\":"}}]}}]}\n\n`,
        `data: {"id":"c1","model":"gpt-4o","choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"id":"call_b","type":"function","function":{"name":"mul","arguments":"{\\"x\\":"}}]}}]}\n\n`,
        `data: {"id":"c1","model":"gpt-4o","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"1,\\"b\\":2}"}},{"index":1,"function":{"arguments":"3}"}}]}}]}\n\n`,
        `data: {"id":"c1","model":"gpt-4o","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n`,
        `data: {"id":"c1","model":"gpt-4o","choices":[],"usage":{"prompt_tokens":8,"completion_tokens":12,"total_tokens":20}}\n\n`,
        `data: [DONE]\n\n`,
      ];
      // Fragment mid-UTF8/line to test SSE resilience
      const joined = frames.join("");
      res.write(joined.slice(0, 75));
      res.write(joined.slice(75, 220));
      res.end(joined.slice(220));
    });

    const client = createAIClient({
      provider: "openai",
      adapter: createOpenAIAdapter(),
      baseUrl,
      allowInsecureLocalHttp: true,
      trustKind: "explicit_local_http",
      credentials: new ExplicitCredentialResolver({ openai: { kind: "api_key", apiKey: "sk-test" } }),
    });

    const events: StreamEvent[] = [];
    const stream = client.stream({
      model: "gpt-4o",
      messages: [{ role: "user", content: [{ type: "text", text: "compute" }] }],
    });
    for await (const evt of stream) events.push(evt);
    const finalRes = await stream.response;

    expect(finalRes.finishReason).toBe("tool_calls");
    expect(finalRes.toolCalls).toHaveLength(2);
    expect(finalRes.toolCalls[0]).toMatchObject({ id: "call_a", name: "sum", arguments: { a: 1, b: 2 } });
    expect(finalRes.toolCalls[1]).toMatchObject({ id: "call_b", name: "mul", arguments: { x: 3 } });
    expect(events.filter((e) => e.type === "tool_call_complete")).toHaveLength(2);
    expect(finalRes.usage?.totalTokens).toBe(20);
    await client.close();

    // Malformed tool call JSON rejection
    const badUrl = await startHttpServer((_req, _body, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c_bad","function":{"name":"bad","arguments":"{not-json"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n`,
      );
    });
    const badClient = createAIClient({
      provider: "openai",
      adapter: createOpenAIAdapter(),
      baseUrl: badUrl,
      allowInsecureLocalHttp: true,
      trustKind: "explicit_local_http",
      credentials: new ExplicitCredentialResolver({ openai: { kind: "api_key", apiKey: "sk-test" } }),
    });
    const badStream = badClient.stream({
      model: "gpt-4o",
      messages: [{ role: "user", content: [{ type: "text", text: "bad" }] }],
    });
    await expect(
      (async () => {
        for await (const _ of badStream) {
          // drain
        }
      })(),
    ).rejects.toBeInstanceOf(InvalidProtocolResponseError);
    await badClient.close();
  });

  it("implements OpenAI Responses (/v1/responses) generate and semantic SSE streaming with store:false default", async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const baseUrl = await startHttpServer((req, rawBody, res) => {
      expect(req.url).toBe("/v1/responses");
      const parsed = JSON.parse(rawBody) as Record<string, unknown>;
      capturedBodies.push(parsed);

      if (parsed["stream"] === false) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "resp_1",
            model: "o4-mini",
            status: "completed",
            output: [
              { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "Thinking..." }] },
              { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "Done." }] },
            ],
            usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, output_tokens_details: { reasoning_tokens: 2 } },
          }),
        );
        return;
      }

      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: {"type":"response.created","response":{"id":"resp_stream_1"}}\n\n`);
      res.write(`data: {"type":"response.reasoning_summary_text.delta","delta":"Plan: "}\n\n`);
      res.write(`data: {"type":"response.output_text.delta","delta":"Hello"}\n\n`);
      res.write(`data: {"type":"response.output_item.added","item":{"id":"fc_1","type":"function_call","call_id":"call_r1","name":"ping"}}\n\n`);
      res.write(`data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"{\\"ok\\":true}"}\n\n`);
      res.write(`data: {"type":"response.function_call_arguments.done","item_id":"fc_1","arguments":"{\\"ok\\":true}"}\n\n`);
      res.write(
        `data: {"type":"response.completed","response":{"id":"resp_stream_1","model":"o4-mini","status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"Hello"}]},{"type":"function_call","id":"fc_1","call_id":"call_r1","name":"ping","arguments":"{\\"ok\\":true}"}],"usage":{"input_tokens":4,"output_tokens":6,"total_tokens":10}}}\n\n`,
      );
      res.end();
    });

    const client = createAIClient({
      provider: "openai",
      adapter: createOpenAIAdapter({ apiMode: "responses" }),
      baseUrl,
      allowInsecureLocalHttp: true,
      trustKind: "explicit_local_http",
      credentials: new ExplicitCredentialResolver({ openai: { kind: "api_key", apiKey: "sk-resp" } }),
    });

    const gen = await client.generate({
      model: "o4-mini",
      systemInstruction: "Sys",
      messages: [{ role: "user", content: [{ type: "text", text: "Run" }] }],
      options: { reasoning: { effort: "medium" }, extensions: { previousResponseId: "resp_prev" } },
    });

    expect(capturedBodies[0]?.["store"]).toBe(false);
    expect(capturedBodies[0]?.["previous_response_id"]).toBe("resp_prev");
    expect(gen.text).toBe("Done.");
    expect(gen.rawMetadata?.["responseId"]).toBe("resp_1");
    expect(gen.usage?.reasoningTokens).toBe(2);

    const stream = client.stream({
      model: "o4-mini",
      messages: [{ role: "user", content: [{ type: "text", text: "Stream" }] }],
    });
    const evts: StreamEvent[] = [];
    for await (const e of stream) evts.push(e);
    const doneRes = await stream.response;
    expect(evts.some((e) => e.type === "thinking_delta" && e.delta === "Plan: ")).toBe(true);
    expect(evts.some((e) => e.type === "text_delta" && e.delta === "Hello")).toBe(true);
    expect(doneRes.toolCalls[0]).toMatchObject({ id: "call_r1", name: "ping", arguments: { ok: true } });

    await client.close();
  });
});

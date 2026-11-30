import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  ExplicitCredentialResolver,
  ModelUnavailableError,
  UnsupportedCapabilityError,
  createAIClient,
  type StreamEvent,
} from "../src/index.js";
import { createAnthropicAdapter } from "../src/providers/anthropic/index.js";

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

describe("Anthropic Messages native protocol", () => {
  it("preserves thinking signatures, redacted_thinking, tool_use/tool_result order, and model discovery", async () => {
    const seenBodies: Array<Record<string, unknown>> = [];
    const seenHeaders: Array<IncomingMessage["headers"]> = [];

    const baseUrl = await startServer((req, rawBody, res) => {
      seenHeaders.push(req.headers);
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [{ id: "claude-sonnet-4-20250514", display_name: "Claude Sonnet 4" }],
          }),
        );
        return;
      }
      const parsed = JSON.parse(rawBody) as Record<string, unknown>;
      seenBodies.push(parsed);

      if (seenBodies.length === 1) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "msg_1",
            model: "claude-sonnet-4-20250514",
            stop_reason: "tool_use",
            content: [
              { type: "thinking", thinking: "Step A", signature: "sig_ant_1" },
              { type: "redacted_thinking", data: "opaque_blob_99" },
              { type: "tool_use", id: "toolu_1", name: "lookup", input: { q: "weather" } },
            ],
            usage: { input_tokens: 20, output_tokens: 15, cache_read_input_tokens: 5 },
          }),
        );
        return;
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "msg_2",
          model: "claude-sonnet-4-20250514",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Sunny." }],
          usage: { input_tokens: 30, output_tokens: 4 },
        }),
      );
    });

    const client = createAIClient({
      provider: "anthropic",
      adapter: createAnthropicAdapter(),
      baseUrl,
      allowInsecureLocalHttp: true,
      trustKind: "explicit_local_http",
      credentials: new ExplicitCredentialResolver({ anthropic: { kind: "api_key", apiKey: "sk-ant-test" } }),
    });

    const models = await client.discoverModels();
    expect(models[0]?.modelId).toBe("claude-sonnet-4-20250514");

    const turn1 = await client.generate({
      model: "claude-sonnet-4-20250514",
      systemInstruction: "Be concise.",
      messages: [{ role: "user", content: [{ type: "text", text: "Weather?" }] }],
      tools: [{ name: "lookup", description: "Lookup", parameters: { type: "object" } }],
      options: { maxOutputTokens: 4096, reasoning: { budgetTokens: 1024 } },
    });

    expect(seenHeaders[1]?.["x-api-key"]).toBe("sk-ant-test");
    expect(seenHeaders[1]?.["anthropic-version"]).toBe("2023-06-01");
    expect(turn1.finishReason).toBe("tool_calls");
    expect(turn1.message.content[0]).toEqual({ type: "thinking", text: "Step A", signature: "sig_ant_1" });
    expect(turn1.message.content[1]).toEqual({
      type: "thinking",
      text: "",
      signature: "opaque_blob_99",
      redacted: true,
    });

    // Multi-turn continuation must echo thinking signature & redacted_thinking verbatim
    const turn2 = await client.generate({
      model: "claude-sonnet-4-20250514",
      messages: [
        { role: "user", content: [{ type: "text", text: "Weather?" }] },
        turn1.message,
        {
          role: "tool",
          content: [{ type: "tool_result", response: { callId: "toolu_1", name: "lookup", content: "72F" } }],
        },
      ],
    });
    expect(turn2.text).toBe("Sunny.");

    const sentAssistantBlocks = (seenBodies[1]?.["messages"] as Array<{ content: unknown[] }>)[1]?.content;
    expect(sentAssistantBlocks?.[0]).toMatchObject({ type: "thinking", signature: "sig_ant_1" });
    expect(sentAssistantBlocks?.[1]).toEqual({ type: "redacted_thinking", data: "opaque_blob_99" });

    // Capability gating: claude-3-5-sonnet does not support extended thinking
    await expect(
      client.generate({
        model: "claude-3-5-sonnet-20241022",
        messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
        options: { reasoning: { budgetTokens: 1024 } },
      }),
    ).rejects.toBeInstanceOf(UnsupportedCapabilityError);

    await client.close();
  });

  it("streams semantic Anthropic SSE blocks without double-counting cumulative usage and handles mid-stream errors", async () => {
    const baseUrl = await startServer((_req, rawBody, res) => {
      const parsed = JSON.parse(rawBody) as { messages: Array<{ content: Array<{ text?: string }> }> };
      if (parsed.messages[0]?.content[0]?.text === "err") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n`);
        res.end();
        return;
      }

      res.writeHead(200, { "content-type": "text/event-stream" });
      const frames = [
        `data: {"type":"message_start","message":{"id":"msg_s1","model":"claude-sonnet-4-20250514","usage":{"input_tokens":12,"output_tokens":1}}}\n\n`,
        `data: {"type":"ping"}\n\n`,
        `data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n`,
        `data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Hmm"}}\n\n`,
        `data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_s"}}\n\n`,
        `data: {"type":"content_block_stop","index":0}\n\n`,
        `data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tu_1","name":"calc"}}\n\n`,
        `data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"x\\":"}}\n\n`,
        `data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"7}"}}\n\n`,
        `data: {"type":"content_block_stop","index":1}\n\n`,
        `data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":18}}\n\n`,
        `data: {"type":"message_stop"}\n\n`,
      ].join("");
      res.write(frames.slice(0, 180));
      res.end(frames.slice(180));
    });

    const client = createAIClient({
      provider: "anthropic",
      adapter: createAnthropicAdapter(),
      baseUrl,
      allowInsecureLocalHttp: true,
      trustKind: "explicit_local_http",
      credentials: new ExplicitCredentialResolver({ anthropic: { kind: "api_key", apiKey: "sk-ant" } }),
    });

    const stream = client.stream({
      model: "claude-sonnet-4-20250514",
      messages: [{ role: "user", content: [{ type: "text", text: "go" }] }],
    });
    const events: StreamEvent[] = [];
    for await (const e of stream) events.push(e);
    const finalRes = await stream.response;

    expect(events.some((e) => e.type === "thinking_delta" && e.delta === "Hmm")).toBe(true);
    expect(events.some((e) => e.type === "tool_call_complete")).toBe(true);
    expect(finalRes.usage).toEqual({ inputTokens: 12, outputTokens: 18, totalTokens: 30 });
    expect(finalRes.toolCalls[0]).toMatchObject({ id: "tu_1", name: "calc", arguments: { x: 7 } });

    const errStream = client.stream({
      model: "claude-sonnet-4-20250514",
      messages: [{ role: "user", content: [{ type: "text", text: "err" }] }],
    });
    await expect(
      (async () => {
        for await (const _ of errStream) {
          // drain
        }
      })(),
    ).rejects.toBeInstanceOf(ModelUnavailableError);

    await client.close();
  });
});

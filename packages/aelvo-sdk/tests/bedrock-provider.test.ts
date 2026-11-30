import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  ExplicitCredentialResolver,
  InvalidProtocolResponseError,
  RateLimitError,
  createAIClient,
  type StreamEvent,
} from "../src/index.js";
import {
  AwsEventStreamDecoder,
  createBedrockAdapter,
  encodeAwsEventStreamFrame,
  signAwsSigV4Request,
} from "../src/providers/bedrock/index.js";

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

describe("AWS Bedrock Converse, SigV4 signing & EventStream binary framing", () => {
  it("computes deterministic AWS SigV4 signatures with session token and double-encoded model paths", () => {
    const fixedDate = new Date("2026-11-30T12:00:00.000Z");
    const signed = signAwsSigV4Request({
      method: "POST",
      url: new URL(
        "https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude-3-5-sonnet-20241022-v2%3A0/converse",
      ),
      body: '{"messages":[]}',
      region: "us-east-1",
      service: "bedrock",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      sessionToken: "FwoGZXIvYXdzEBYaDH...",
      now: fixedDate,
    });

    expect(signed["x-amz-date"]).toBe("20261130T120000Z");
    expect(signed["x-amz-security-token"]).toBe("FwoGZXIvYXdzEBYaDH...");
    expect(signed["authorization"]).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/20261130\/us-east-1\/bedrock\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/,
    );
  });

  it("validates AWS EventStream CRC32 checksums, fragmented frames, and rejects corrupted/oversized frames", () => {
    const f1 = encodeAwsEventStreamFrame(
      { ":message-type": "event", ":event-type": "contentBlockDelta" },
      JSON.stringify({ contentBlockIndex: 0, delta: { text: "Hello " } }),
    );
    const f2 = encodeAwsEventStreamFrame(
      { ":message-type": "event", ":event-type": "contentBlockDelta" },
      JSON.stringify({ contentBlockIndex: 0, delta: { text: "Bedrock" } }),
    );
    const combined = Buffer.concat([f1, f2]);

    const decoder = new AwsEventStreamDecoder();
    const firstPart = decoder.push(combined.subarray(0, 15));
    expect(firstPart).toHaveLength(0);
    const rest = decoder.push(combined.subarray(15));
    expect(rest).toHaveLength(2);
    expect(JSON.parse(Buffer.from(rest[1]!.payload).toString("utf8"))).toEqual({
      contentBlockIndex: 0,
      delta: { text: "Bedrock" },
    });
    decoder.finish();

    // Corrupt last byte (message CRC32)
    const badMsg = Buffer.from(f1);
    badMsg[badMsg.length - 1] ^= 0xff;
    expect(() => new AwsEventStreamDecoder().push(badMsg)).toThrow(InvalidProtocolResponseError);

    // Oversized frame rejection
    expect(() => new AwsEventStreamDecoder({ maxFrameBytes: 32 }).push(f1)).toThrow(
      InvalidProtocolResponseError,
    );
  });

  it("executes Converse, ConverseStream, foundation-models discovery, and classifies EventStream exceptions", async () => {
    const seenAuthHeaders: string[] = [];
    const baseUrl = await startServer((req, rawBody, res) => {
      if (req.headers["authorization"]) seenAuthHeaders.push(String(req.headers["authorization"]));

      if (req.method === "GET" && req.url === "/foundation-models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            modelSummaries: [
              { modelId: "anthropic.claude-3-5-sonnet-20241022-v2:0", modelName: "Claude 3.5 Sonnet" },
            ],
          }),
        );
        return;
      }

      if (req.url?.endsWith("/converse")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            stopReason: "tool_use",
            output: {
              message: {
                role: "assistant",
                content: [{ toolUse: { toolUseId: "tu_b1", name: "get_time", input: { tz: "UTC" } } }],
              },
            },
            usage: { inputTokens: 11, outputTokens: 7, totalTokens: 18 },
            metrics: { latencyMs: 42 },
          }),
        );
        return;
      }

      if (req.url?.includes("throttle")) {
        res.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
        res.end(
          encodeAwsEventStreamFrame(
            { ":message-type": "exception", ":exception-type": "throttlingException" },
            JSON.stringify({ message: "Too many requests" }),
          ),
        );
        return;
      }

      // ConverseStream happy path
      res.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
      const frames = Buffer.concat([
        encodeAwsEventStreamFrame({ ":message-type": "event", ":event-type": "messageStart" }, JSON.stringify({ role: "assistant" })),
        encodeAwsEventStreamFrame({ ":message-type": "event", ":event-type": "contentBlockStart" }, JSON.stringify({ contentBlockIndex: 0, start: { toolUse: { toolUseId: "tu_s1", name: "add" } } })),
        encodeAwsEventStreamFrame({ ":message-type": "event", ":event-type": "contentBlockDelta" }, JSON.stringify({ contentBlockIndex: 0, delta: { toolUse: { input: '{"a":' } } })),
        encodeAwsEventStreamFrame({ ":message-type": "event", ":event-type": "contentBlockDelta" }, JSON.stringify({ contentBlockIndex: 0, delta: { toolUse: { input: "2}" } } })),
        encodeAwsEventStreamFrame({ ":message-type": "event", ":event-type": "contentBlockStop" }, JSON.stringify({ contentBlockIndex: 0 })),
        encodeAwsEventStreamFrame({ ":message-type": "event", ":event-type": "messageStop" }, JSON.stringify({ stopReason: "tool_use" })),
        encodeAwsEventStreamFrame({ ":message-type": "event", ":event-type": "metadata" }, JSON.stringify({ usage: { inputTokens: 5, outputTokens: 6, totalTokens: 11 }, metrics: { latencyMs: 19 } })),
      ]);
      res.write(frames.subarray(0, 80));
      res.end(frames.subarray(80));
    });

    const client = createAIClient({
      provider: "bedrock",
      adapter: createBedrockAdapter({ region: "us-east-1", baseUrl, controlBaseUrl: baseUrl }),
      baseUrl,
      allowInsecureLocalHttp: true,
      trustKind: "explicit_local_http",
      credentials: new ExplicitCredentialResolver({
        bedrock: {
          kind: "aws_sigv4",
          accessKeyId: "AKIA_TEST",
          secretAccessKey: "SECRET_TEST_DO_NOT_LEAK",
        },
      }),
    });

    const models = await client.discoverModels();
    expect(models[0]?.modelId).toBe("anthropic.claude-3-5-sonnet-20241022-v2:0");

    const conv = await client.generate({
      model: "anthropic.claude-3-5-sonnet-20241022-v2:0",
      systemInstruction: "Be brief",
      messages: [{ role: "user", content: [{ type: "text", text: "Time?" }] }],
      tools: [{ name: "get_time", description: "Get time", parameters: { type: "object" } }],
    });
    expect(conv.toolCalls[0]).toMatchObject({ id: "tu_b1", name: "get_time", arguments: { tz: "UTC" } });
    expect(conv.rawMetadata?.["metrics"]).toEqual({ latencyMs: 42 });
    expect(seenAuthHeaders.every((h) => h.startsWith("AWS4-HMAC-SHA256"))).toBe(true);

    const stream = client.stream({
      model: "anthropic.claude-3-5-sonnet-20241022-v2:0",
      messages: [{ role: "user", content: [{ type: "text", text: "Add" }] }],
    });
    const evts: StreamEvent[] = [];
    for await (const e of stream) evts.push(e);
    const doneRes = await stream.response;
    expect(doneRes.toolCalls[0]).toMatchObject({ id: "tu_s1", name: "add", arguments: { a: 2 } });
    expect(doneRes.usage?.totalTokens).toBe(11);

    const errStream = client.stream({
      model: "throttle-model",
      messages: [{ role: "user", content: [{ type: "text", text: "Throttle" }] }],
    });
    await expect(
      (async () => {
        for await (const _ of errStream) {
          // drain
        }
      })(),
    ).rejects.toBeInstanceOf(RateLimitError);

    await client.close();
  });
});

import { describe, expect, it } from "vitest";
import {
  assertCapability,
  capability,
  createCapabilities,
  createUnknownCapabilities,
  InvalidRequestError,
  UnsupportedCapabilityError,
  UnsupportedOperationError,
  createAIClient,
  type Message,
} from "../src/index.js";
import { createMockAdapter } from "../src/testing/index.js";

describe("Core contracts and capabilities", () => {
  it("preserves distinct roles, multimodal parts, tool calls, and usage", async () => {
    const messages: Message[] = [
      { role: "system", content: [{ type: "text", text: "Be concise." }] },
      {
        role: "user",
        content: [
          { type: "text", text: "Inspect image" },
          { type: "image", source: { kind: "uri", uri: "https://example.com/a.png" }, detail: "high" },
          { type: "audio", source: { kind: "base64", data: "AAAA", mimeType: "audio/pcm" }, durationMs: 250 },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "thinking", text: "Checking...", signature: "sig_1" },
          { type: "tool_call", call: { id: "call_1", name: "lookup", arguments: { q: "x" } } },
        ],
      },
      {
        role: "tool",
        content: [
          { type: "tool_result", response: { callId: "call_1", name: "lookup", content: { ok: true } } },
        ],
      },
    ];

    const client = createAIClient({
      provider: "test",
      adapter: createMockAdapter({
        id: "test",
        turns: [
          {
            response: {
              text: "Done",
              toolCalls: [{ id: "call_2", name: "finish", arguments: { ok: true } }],
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            },
          },
        ],
      }),
    });

    const resp = await client.generate({ model: "m1", messages });
    expect(resp.text).toBe("Done");
    expect(resp.toolCalls[0]?.id).toBe("call_2");
    expect(resp.usage?.totalTokens).toBe(15);
    await client.close();
  });

  it("keeps unknown capabilities distinct from unsupported and separates verification evidence", () => {
    const unknown = createUnknownCapabilities("declared");
    expect(unknown.embeddings.support).toBe("unknown");
    expect(unknown.embeddings.evidence).toBe("declared");
    expect(unknown.limits.maxContextTokens).toBeUndefined();

    // Unknown does not throw unless rejectUnknown is true
    expect(() => assertCapability(unknown, "embeddings", "p")).not.toThrow();
    expect(() => assertCapability(unknown, "embeddings", "p", { rejectUnknown: true })).toThrowError(
      UnsupportedCapabilityError,
    );

    const explicitUnsupported = createCapabilities({
      embeddings: capability("unsupported", "documented", "No embedding endpoint"),
    });
    expect(() => assertCapability(explicitUnsupported, "embeddings", "p")).toThrowError(
      UnsupportedCapabilityError,
    );
  });

  it("rejects extension fields attempting to override credentials or endpoints", async () => {
    const client = createAIClient({
      provider: "test",
      adapter: createMockAdapter({ id: "test" }),
    });

    await expect(
      client.generate({
        model: "m1",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        options: { extensions: { baseUrl: "https://evil.example" } },
      }),
    ).rejects.toThrowError(InvalidRequestError);

    await expect(
      client.generate({
        model: "m1",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        options: { extensions: { apiKey: "override-key" } },
      }),
    ).rejects.toThrowError(InvalidRequestError);

    await client.close();
  });

  it("returns explicit UnsupportedOperationError for unimplemented embed and realtime operations", async () => {
    const client = createAIClient({
      provider: "test",
      adapter: createMockAdapter({ id: "test" }),
    });

    await expect(client.embed({ model: "m1", inputs: ["hello"] })).rejects.toThrowError(
      UnsupportedOperationError,
    );
    await expect(client.connectRealtime({ model: "m1" })).rejects.toThrowError(
      UnsupportedOperationError,
    );
    await client.close();
  });
});

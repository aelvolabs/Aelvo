import { describe, expect, it } from "vitest";
import {
  InvalidConfigError,
  ProviderRegistry,
  UnknownProviderError,
  createAIClient,
} from "../src/index.js";
import { createMockAdapter } from "../src/testing/index.js";

describe("Provider registry and client lifecycle", () => {
  it("supports lazy initialization, duplicate rejection, unknown provider errors, and cleanup", async () => {
    let initCount = 0;
    let closeCount = 0;
    const registry = new ProviderRegistry();
    const factory = createMockAdapter({
      id: "alpha",
      onInit: () => {
        initCount++;
      },
      onClose: () => {
        closeCount++;
      },
    });

    registry.register({ id: "alpha", factory });
    expect(registry.isInitialized("alpha")).toBe(false);
    expect(initCount).toBe(0);

    // Duplicate registration fails
    expect(() => registry.register({ id: "alpha", factory })).toThrowError(InvalidConfigError);

    // Unknown provider fails cleanly
    await expect(registry.getInstance("nonexistent")).rejects.toThrowError(UnknownProviderError);

    // Lazy init happens once on first use
    const inst1 = await registry.getInstance("alpha");
    const inst2 = await registry.getInstance("alpha");
    expect(inst1).toBe(inst2);
    expect(initCount).toBe(1);
    expect(registry.isInitialized("alpha")).toBe(true);

    await registry.close();
    expect(closeCount).toBe(1);
  });

  it("validates provider configuration and rejects fake production defaults", async () => {
    const emptyClient = createAIClient();
    expect(emptyClient.registry.listIds()).toEqual([]);
    await expect(
      emptyClient.generate({
        provider: "openai",
        model: "gpt-4o",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    ).rejects.toThrowError(UnknownProviderError);

    await expect(
      emptyClient.generate({
        model: "gpt-4o",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    ).rejects.toThrowError(InvalidConfigError);

    await emptyClient.close();
  });

  it("streams events cleanly via createAIClient with mock adapter", async () => {
    const events: string[] = [];
    const client = createAIClient({
      provider: "test",
      adapter: createMockAdapter({
        id: "test",
        turns: [{ response: { text: "hello world" } }],
      }),
      telemetry: {
        emit(e) {
          events.push(e.type);
        },
      },
    });

    const stream = client.stream({
      model: "test-model",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    });

    const collected: string[] = [];
    for await (const evt of stream) {
      if (evt.type === "text_delta") collected.push(evt.delta);
    }
    const final = await stream.response;
    expect(collected.join("")).toBe("hello world");
    expect(final.text).toBe("hello world");
    expect(events).toContain("request_start");
    expect(events).toContain("first_event");
    expect(events).toContain("request_complete");
    await client.close();
  });
});

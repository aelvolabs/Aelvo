import { describe, expect, it } from "vitest";
import { UnsupportedCapabilityError } from "../src/index.js";
import {
  buildOpenAIChatRequestBody,
  parseOpenAIChatResponse,
} from "../src/providers/openai/index.js";
import { COMPATIBLE_PROFILES } from "../src/providers/compatible/index.js";

describe("Differential semantics: @aelvo/sdk vs Python archive adapters", () => {
  it("preserves OpenAI Chat message/tool-call parity while fixing Python silent parameter drops", () => {
    const req = {
      model: "sonar",
      messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "Hello" }] }],
      tools: [{ name: "search", description: "Search", parameters: { type: "object" } }],
    };

    // Python archive perplexity.py silently ignored `tools`; SDK-03 explicitly rejects unsupported tools
    expect(() => buildOpenAIChatRequestBody(req, COMPATIBLE_PROFILES.perplexity, false)).toThrow(
      UnsupportedCapabilityError,
    );

    // Python archive lacked reasoning_content normalization; SDK-03 normalizes it cleanly
    const parsed = parseOpenAIChatResponse({
      providerId: "deepseek",
      modelId: "deepseek-reasoner",
      data: {
        id: "ds_1",
        model: "deepseek-reasoner",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              reasoning_content: "Chain of thought",
              content: "42",
              tool_calls: [{ id: "tc_1", type: "function", function: { name: "answer", arguments: '{"v":42}' } }],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      },
    });

    expect(parsed.text).toBe("42");
    expect(parsed.message.content[0]).toEqual({ type: "thinking", text: "Chain of thought" });
    expect(parsed.toolCalls[0]).toMatchObject({ id: "tc_1", name: "answer", arguments: { v: 42 } });
    expect(parsed.finishReason).toBe("tool_calls");
  });
});

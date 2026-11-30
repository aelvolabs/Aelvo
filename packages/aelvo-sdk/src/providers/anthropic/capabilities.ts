import { capability, createCapabilities, createUnknownCapabilities } from "../../capabilities/matrix.js";
import type { ModelMetadata, ProviderCapabilities } from "../../contracts/capabilities.js";
import type { AnthropicModelWire } from "./protocol.js";

interface AnthropicModelProfile {
  readonly thinking: "supported" | "unsupported";
  readonly structuredOutputs: "supported" | "unsupported";
  readonly maxContextTokens: number;
  readonly maxOutputTokens: number;
}

const ANTHROPIC_PROFILES: ReadonlyArray<{
  readonly match: (id: string) => boolean;
  readonly profile: AnthropicModelProfile;
}> = [
  {
    match: (id) => /^claude-(?:sonnet-4|opus-4|haiku-4|3-7-sonnet)/.test(id),
    profile: {
      thinking: "supported",
      structuredOutputs: "supported",
      maxContextTokens: 200_000,
      maxOutputTokens: 64_000,
    },
  },
  {
    match: (id) => /^claude-3-5-(?:sonnet|haiku)/.test(id),
    profile: {
      thinking: "unsupported",
      structuredOutputs: "unsupported",
      maxContextTokens: 200_000,
      maxOutputTokens: 8_192,
    },
  },
  {
    match: (id) => /^claude-3-(?:opus|sonnet|haiku)/.test(id),
    profile: {
      thinking: "unsupported",
      structuredOutputs: "unsupported",
      maxContextTokens: 200_000,
      maxOutputTokens: 4_096,
    },
  },
];

export function getAnthropicCapabilities(modelId?: string): ProviderCapabilities {
  if (modelId === undefined) {
    return createCapabilities(
      {
        textGeneration: capability("supported", "documented"),
        streaming: capability("supported", "documented"),
        functionCalling: capability("supported", "documented"),
        parallelFunctionCalling: capability("supported", "documented"),
        structuredOutputs: capability("partial", "documented"),
        embeddings: capability("unsupported", "documented"),
        reasoning: capability("supported", "documented"),
        imageInput: capability("supported", "documented"),
        localInference: capability("unsupported", "documented"),
      },
      "unknown",
      "documented",
    );
  }

  const matched = ANTHROPIC_PROFILES.find((r) => r.match(modelId));
  if (matched === undefined) {
    return createUnknownCapabilities("declared", {});
  }

  return createCapabilities(
    {
      textGeneration: capability("supported", "documented"),
      streaming: capability("supported", "documented"),
      functionCalling: capability("supported", "documented"),
      parallelFunctionCalling: capability("supported", "documented"),
      structuredOutputs: capability(matched.profile.structuredOutputs, "documented"),
      embeddings: capability("unsupported", "documented"),
      reasoning: capability(matched.profile.thinking, "documented"),
      imageInput: capability("supported", "documented"),
      localInference: capability("unsupported", "documented"),
      limits: {
        maxContextTokens: matched.profile.maxContextTokens,
        maxOutputTokens: matched.profile.maxOutputTokens,
      },
    },
    "unknown",
    "documented",
  );
}

export function toAnthropicModelMetadata(
  model: AnthropicModelWire,
  endpointOrigin: string,
): ModelMetadata {
  return {
    providerId: "anthropic",
    modelId: model.id,
    ...(model.display_name === undefined ? {} : { displayName: model.display_name }),
    endpointOrigin,
    capabilities: getAnthropicCapabilities(model.id),
    rawMetadata: model as unknown as Record<string, unknown>,
  };
}

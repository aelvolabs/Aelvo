import { capability, createCapabilities, createUnknownCapabilities } from "../../capabilities/matrix.js";
import type { ModelMetadata, ProviderCapabilities } from "../../contracts/capabilities.js";
import type { OpenAIModelWire } from "./protocol.js";
import { isOpenAIRealtimeModel } from "./realtime/capabilities.js";

interface OpenAIModelProfile {
  readonly reasoning: "supported" | "unsupported";
  readonly vision: "supported" | "unsupported";
  readonly tools: "supported" | "unsupported";
  readonly structuredOutputs: "supported" | "unsupported";
  readonly embeddings: "supported" | "unsupported";
  readonly maxContextTokens?: number;
  readonly maxOutputTokens?: number;
}

const KNOWN_OPENAI_MODELS: ReadonlyMap<string, OpenAIModelProfile> = new Map([
  [
    "gpt-4o",
    {
      reasoning: "unsupported",
      vision: "supported",
      tools: "supported",
      structuredOutputs: "supported",
      embeddings: "unsupported",
      maxContextTokens: 128_000,
      maxOutputTokens: 16_384,
    },
  ],
  [
    "gpt-4o-mini",
    {
      reasoning: "unsupported",
      vision: "supported",
      tools: "supported",
      structuredOutputs: "supported",
      embeddings: "unsupported",
      maxContextTokens: 128_000,
      maxOutputTokens: 16_384,
    },
  ],
  [
    "gpt-4.1",
    {
      reasoning: "unsupported",
      vision: "supported",
      tools: "supported",
      structuredOutputs: "supported",
      embeddings: "unsupported",
      maxContextTokens: 1_047_576,
      maxOutputTokens: 32_768,
    },
  ],
  [
    "o3-mini",
    {
      reasoning: "supported",
      vision: "unsupported",
      tools: "supported",
      structuredOutputs: "supported",
      embeddings: "unsupported",
      maxContextTokens: 200_000,
      maxOutputTokens: 100_000,
    },
  ],
  [
    "o4-mini",
    {
      reasoning: "supported",
      vision: "supported",
      tools: "supported",
      structuredOutputs: "supported",
      embeddings: "unsupported",
      maxContextTokens: 200_000,
      maxOutputTokens: 100_000,
    },
  ],
  [
    "text-embedding-3-small",
    {
      reasoning: "unsupported",
      vision: "unsupported",
      tools: "unsupported",
      structuredOutputs: "unsupported",
      embeddings: "supported",
      maxContextTokens: 8_191,
    },
  ],
  [
    "text-embedding-3-large",
    {
      reasoning: "unsupported",
      vision: "unsupported",
      tools: "unsupported",
      structuredOutputs: "unsupported",
      embeddings: "supported",
      maxContextTokens: 8_191,
    },
  ],
]);

export function getOpenAICapabilities(modelId?: string): ProviderCapabilities {
  if (modelId === undefined) {
    return createCapabilities(
      {
        textGeneration: capability("supported", "documented"),
        streaming: capability("supported", "documented"),
        functionCalling: capability("supported", "documented"),
        parallelFunctionCalling: capability("supported", "documented"),
        structuredOutputs: capability("supported", "documented"),
        embeddings: capability("supported", "documented"),
        reasoning: capability("supported", "documented"),
        imageInput: capability("supported", "documented"),
        audioInput: capability("supported", "documented"),
        audioOutput: capability("supported", "documented"),
        realtimeSessions: capability("supported", "documented"),
        inputTranscription: capability("supported", "documented"),
        outputTranscription: capability("supported", "documented"),
        activityDetection: capability("supported", "documented"),
        interruption: capability("supported", "documented"),
        localInference: capability("unsupported", "documented"),
      },
      "unknown",
      "documented",
    );
  }

  if (isOpenAIRealtimeModel(modelId)) {
    return createCapabilities(
      {
        textGeneration: capability("supported", "documented"),
        streaming: capability("supported", "documented"),
        functionCalling: capability("supported", "documented"),
        parallelFunctionCalling: capability("supported", "documented"),
        structuredOutputs: capability("unsupported", "documented"),
        embeddings: capability("unsupported", "documented"),
        reasoning: capability("unsupported", "documented"),
        imageInput: capability("unsupported", "documented"),
        audioInput: capability("supported", "documented"),
        audioOutput: capability("supported", "documented"),
        realtimeSessions: capability("supported", "documented"),
        sessionResumption: capability("unsupported", "documented"),
        inputTranscription: capability("supported", "documented"),
        outputTranscription: capability("supported", "documented"),
        activityDetection: capability("supported", "documented"),
        interruption: capability("supported", "documented"),
        localInference: capability("unsupported", "documented"),
      },
      "unknown",
      "documented",
    );
  }

  const profile = KNOWN_OPENAI_MODELS.get(modelId);
  if (profile === undefined) {
    return createUnknownCapabilities("declared", {});
  }

  const isEmbed = profile.embeddings === "supported";
  return createCapabilities(
    {
      textGeneration: isEmbed ? capability("unsupported", "documented") : capability("supported", "documented"),
      streaming: isEmbed ? capability("unsupported", "documented") : capability("supported", "documented"),
      functionCalling: capability(profile.tools, "documented"),
      parallelFunctionCalling: capability(profile.tools, "documented"),
      structuredOutputs: capability(profile.structuredOutputs, "documented"),
      embeddings: capability(profile.embeddings, "documented"),
      reasoning: capability(profile.reasoning, "documented"),
      imageInput: capability(profile.vision, "documented"),
      localInference: capability("unsupported", "documented"),
      limits: {
        ...(profile.maxContextTokens === undefined ? {} : { maxContextTokens: profile.maxContextTokens }),
        ...(profile.maxOutputTokens === undefined ? {} : { maxOutputTokens: profile.maxOutputTokens }),
      },
    },
    "unknown",
    "documented",
  );
}

export function toOpenAIModelMetadata(
  model: OpenAIModelWire,
  endpointOrigin: string,
  providerId = "openai",
): ModelMetadata {
  const base = providerId === "openai" ? getOpenAICapabilities(model.id) : createUnknownCapabilities("discovered", {});
  const ctx = model.context_length ?? model.max_model_len ?? base.limits.maxContextTokens;
  return {
    providerId,
    modelId: model.id,
    displayName: model.id,
    endpointOrigin,
    capabilities: {
      ...base,
      limits: {
        ...base.limits,
        ...(ctx === undefined ? {} : { maxContextTokens: ctx }),
      },
    },
    rawMetadata: model as unknown as Record<string, unknown>,
  };
}

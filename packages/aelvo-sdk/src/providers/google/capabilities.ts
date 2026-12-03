import { capability, createCapabilities, createUnknownCapabilities } from "../../capabilities/matrix.js";
import type { ModelMetadata, ProviderCapabilities, VerificationEvidence } from "../../contracts/capabilities.js";
import { getGoogleLiveCapabilities, getGoogleLiveProfile } from "./live/capabilities.js";
import { normalizeGeminiModelId, type GeminiApiModel } from "./protocol.js";

export interface GeminiCatalogBaseline {
  readonly modelId: string;
  readonly thinking: "supported" | "unsupported";
  readonly functionCalling: "supported" | "unsupported";
  readonly structuredOutputs: "supported" | "unsupported";
  readonly searchGrounding: "supported" | "unsupported";
  readonly imageInput: "supported" | "unsupported";
  readonly audioInput: "supported" | "unsupported";
  readonly maxInputTokens?: number;
  readonly maxOutputTokens?: number;
}

const KNOWN_BASELINES: ReadonlyMap<string, GeminiCatalogBaseline> = new Map([
  [
    "gemini-2.5-flash",
    {
      modelId: "gemini-2.5-flash",
      thinking: "supported",
      functionCalling: "supported",
      structuredOutputs: "supported",
      searchGrounding: "supported",
      imageInput: "supported",
      audioInput: "supported",
      maxInputTokens: 1_048_576,
      maxOutputTokens: 65_536,
    },
  ],
  [
    "gemini-2.5-pro",
    {
      modelId: "gemini-2.5-pro",
      thinking: "supported",
      functionCalling: "supported",
      structuredOutputs: "supported",
      searchGrounding: "supported",
      imageInput: "supported",
      audioInput: "supported",
      maxInputTokens: 1_048_576,
      maxOutputTokens: 65_536,
    },
  ],
  [
    "gemini-2.0-flash",
    {
      modelId: "gemini-2.0-flash",
      thinking: "unsupported",
      functionCalling: "supported",
      structuredOutputs: "supported",
      searchGrounding: "supported",
      imageInput: "supported",
      audioInput: "supported",
      maxInputTokens: 1_048_576,
      maxOutputTokens: 8_192,
    },
  ],
  [
    "gemini-embedding-001",
    {
      modelId: "gemini-embedding-001",
      thinking: "unsupported",
      functionCalling: "unsupported",
      structuredOutputs: "unsupported",
      searchGrounding: "unsupported",
      imageInput: "unsupported",
      audioInput: "unsupported",
      maxInputTokens: 2_048,
      maxOutputTokens: 0,
    },
  ],
  [
    "text-embedding-004",
    {
      modelId: "text-embedding-004",
      thinking: "unsupported",
      functionCalling: "unsupported",
      structuredOutputs: "unsupported",
      searchGrounding: "unsupported",
      imageInput: "unsupported",
      audioInput: "unsupported",
      maxInputTokens: 2_048,
      maxOutputTokens: 0,
    },
  ],
]);

export function getGoogleCapabilities(
  modelId?: string,
  discovered?: GeminiApiModel,
): ProviderCapabilities {
  if (modelId === undefined && discovered === undefined) {
    return createCapabilities(
      {
        textGeneration: capability("supported", "documented"),
        streaming: capability("supported", "documented"),
        functionCalling: capability("supported", "documented"),
        parallelFunctionCalling: capability("supported", "documented"),
        structuredOutputs: capability("supported", "documented"),
        embeddings: capability("supported", "documented"),
        realtimeSessions: capability("supported", "documented"),
        audioInput: capability("supported", "documented"),
        audioOutput: capability("supported", "documented"),
        sessionResumption: capability("supported", "documented"),
        localInference: capability("unsupported", "documented"),
      },
      "unknown",
      "documented",
    );
  }

  const normalized = normalizeGeminiModelId(discovered?.name ?? modelId ?? "");
  const methods = discovered?.supportedGenerationMethods;
  if (
    getGoogleLiveProfile(normalized) !== undefined ||
    methods?.includes("bidiGenerateContent") === true
  ) {
    const liveCaps = getGoogleLiveCapabilities(normalized);
    if (discovered !== undefined) {
      return {
        ...liveCaps,
        realtimeSessions: capability("supported", "discovered"),
        ...(discovered.thinking === true ? { reasoning: capability("supported", "discovered") } : {}),
        limits: {
          ...(discovered.inputTokenLimit !== undefined
            ? { maxInputTokens: discovered.inputTokenLimit }
            : liveCaps.limits.maxInputTokens !== undefined
              ? { maxInputTokens: liveCaps.limits.maxInputTokens }
              : {}),
          ...(discovered.outputTokenLimit !== undefined
            ? { maxOutputTokens: discovered.outputTokenLimit }
            : liveCaps.limits.maxOutputTokens !== undefined
              ? { maxOutputTokens: liveCaps.limits.maxOutputTokens }
              : {}),
        },
      };
    }
    return liveCaps;
  }

  const baseline = KNOWN_BASELINES.get(normalized);

  const isEmbeddingModel =
    baseline?.modelId === "gemini-embedding-001" ||
    baseline?.modelId === "text-embedding-004" ||
    methods?.includes("embedContent") === true ||
    methods?.includes("batchEmbedContents") === true;
  const evidence: VerificationEvidence = discovered !== undefined ? "discovered" : baseline !== undefined ? "documented" : "declared";
  const supportsGenerate = methods === undefined ? (isEmbeddingModel ? false : undefined) : methods.includes("generateContent");
  const supportsStream = methods === undefined ? supportsGenerate : methods.includes("streamGenerateContent") || methods.includes("generateContent");

  if (baseline === undefined && discovered === undefined) {
    // Unknown model IDs keep unknown capabilities rather than deriving from model name strings
    return createUnknownCapabilities("declared", {});
  }

  const limits = {
    ...(discovered?.inputTokenLimit !== undefined
      ? { maxInputTokens: discovered.inputTokenLimit }
      : baseline?.maxInputTokens !== undefined
        ? { maxInputTokens: baseline.maxInputTokens }
        : {}),
    ...(discovered?.outputTokenLimit !== undefined
      ? { maxOutputTokens: discovered.outputTokenLimit }
      : baseline?.maxOutputTokens !== undefined
        ? { maxOutputTokens: baseline.maxOutputTokens }
        : {}),
  };

  return createCapabilities(
    {
      textGeneration:
        supportsGenerate === false
          ? capability("unsupported", evidence)
          : supportsGenerate === true
            ? capability("supported", evidence)
            : capability("unknown", evidence),
      streaming:
        supportsStream === false
          ? capability("unsupported", evidence)
          : supportsStream === true
            ? capability("supported", evidence)
            : capability("unknown", evidence),
      functionCalling: baseline ? capability(baseline.functionCalling, "documented") : capability("unknown", evidence),
      parallelFunctionCalling: baseline ? capability(baseline.functionCalling, "documented") : capability("unknown", evidence),
      structuredOutputs: baseline ? capability(baseline.structuredOutputs, "documented") : capability("unknown", evidence),
      reasoning:
        discovered?.thinking === true
          ? capability("supported", "discovered")
          : baseline
            ? capability(baseline.thinking, "documented")
            : capability("unknown", evidence),
      imageInput: baseline ? capability(baseline.imageInput, "documented") : capability("unknown", evidence),
      audioInput: baseline ? capability(baseline.audioInput, "documented") : capability("unknown", evidence),
      embeddings: isEmbeddingModel
        ? capability("supported", evidence)
        : baseline !== undefined || methods !== undefined
          ? capability("unsupported", evidence)
          : capability("unknown", evidence),
      realtimeSessions: capability("unsupported", "declared"),
      localInference: capability("unsupported", "documented"),
      limits,
    },
    "unknown",
    evidence,
  );
}

export function toGoogleModelMetadata(apiModel: GeminiApiModel, endpointOrigin: string): ModelMetadata {
  const modelId = normalizeGeminiModelId(apiModel.name);
  return {
    providerId: "google",
    modelId,
    ...(apiModel.displayName === undefined ? {} : { displayName: apiModel.displayName }),
    apiVersion: "v1beta",
    endpointOrigin,
    capabilities: getGoogleCapabilities(modelId, apiModel),
    rawMetadata: apiModel as unknown as Record<string, unknown>,
  };
}

export function supportsGoogleSearchGrounding(modelId: string): boolean {
  const normalized = normalizeGeminiModelId(modelId);
  const baseline = KNOWN_BASELINES.get(normalized);
  if (baseline !== undefined) {
    return baseline.searchGrounding === "supported";
  }
  return true; // Unknown models do not hard-block unless explicitly known unsupported
}

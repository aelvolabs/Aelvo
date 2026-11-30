import { capability, createCapabilities } from "../../capabilities/matrix.js";
import type { ProviderCapabilities } from "../../contracts/capabilities.js";
import type { CompatibleProviderProfile } from "./profiles.js";

export function getCompatibleProfileCapabilities(
  profile: CompatibleProviderProfile,
  modelId?: string,
): ProviderCapabilities {
  // Unknown model IDs preserve "unknown" for model-specific traits while exposing known profile limits
  const modelEvidence = modelId === undefined ? "documented" : "declared";
  return createCapabilities(
    {
      textGeneration: capability("supported", "documented"),
      streaming: capability("supported", "documented"),
      functionCalling: profile.supportsTools
        ? capability(modelId === undefined ? "supported" : "unknown", modelEvidence)
        : capability("unsupported", "documented"),
      parallelFunctionCalling: profile.supportsParallelToolCalls
        ? capability(modelId === undefined ? "supported" : "unknown", modelEvidence)
        : capability("unsupported", "documented"),
      structuredOutputs:
        profile.supportsJsonSchema || profile.supportsJsonObject
          ? capability(profile.supportsJsonSchema ? "supported" : "partial", "documented")
          : capability("unsupported", "documented"),
      embeddings: profile.supportsEmbeddings
        ? capability("supported", "documented")
        : capability("unsupported", "documented"),
      reasoning: profile.supportsReasoningOutput
        ? capability(modelId === undefined ? "supported" : "unknown", modelEvidence)
        : capability("unknown", modelEvidence),
      localInference: capability(profile.isLocal ? "supported" : "unsupported", "documented"),
    },
    "unknown",
    modelEvidence,
  );
}

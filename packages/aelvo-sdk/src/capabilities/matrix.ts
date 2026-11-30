import type {
  CapabilityDescriptor,
  CapabilityLimits,
  CapabilitySupport,
  ProviderCapabilities,
  VerificationEvidence,
} from "../contracts/capabilities.js";
import { UnsupportedCapabilityError } from "../errors/sdk-error.js";

export type CapabilityKey = Exclude<keyof ProviderCapabilities, "limits">;

export function capability(
  support: CapabilitySupport,
  evidence: VerificationEvidence = "declared",
  note?: string,
): CapabilityDescriptor {
  return note === undefined ? { support, evidence } : { support, evidence, note };
}

export function createUnknownCapabilities(
  evidence: VerificationEvidence = "declared",
  limits: CapabilityLimits = {},
): ProviderCapabilities {
  const unknown = capability("unknown", evidence);
  return {
    textGeneration: unknown,
    streaming: unknown,
    functionCalling: unknown,
    parallelFunctionCalling: unknown,
    structuredOutputs: unknown,
    embeddings: unknown,
    reasoning: unknown,
    imageInput: unknown,
    audioInput: unknown,
    audioOutput: unknown,
    videoInput: unknown,
    realtimeSessions: unknown,
    sessionResumption: unknown,
    inputTranscription: unknown,
    outputTranscription: unknown,
    activityDetection: unknown,
    interruption: unknown,
    contextCompression: unknown,
    localInference: unknown,
    limits,
  };
}

export function createCapabilities(
  overrides: Partial<Omit<ProviderCapabilities, "limits">> & { readonly limits?: CapabilityLimits },
  fallbackSupport: CapabilitySupport = "unknown",
  evidence: VerificationEvidence = "declared",
): ProviderCapabilities {
  const base = createUnknownCapabilities(evidence, overrides.limits ?? {});
  const fallback = capability(fallbackSupport, evidence);
  return {
    textGeneration: overrides.textGeneration ?? fallback,
    streaming: overrides.streaming ?? fallback,
    functionCalling: overrides.functionCalling ?? fallback,
    parallelFunctionCalling: overrides.parallelFunctionCalling ?? fallback,
    structuredOutputs: overrides.structuredOutputs ?? fallback,
    embeddings: overrides.embeddings ?? fallback,
    reasoning: overrides.reasoning ?? fallback,
    imageInput: overrides.imageInput ?? fallback,
    audioInput: overrides.audioInput ?? fallback,
    audioOutput: overrides.audioOutput ?? fallback,
    videoInput: overrides.videoInput ?? fallback,
    realtimeSessions: overrides.realtimeSessions ?? fallback,
    sessionResumption: overrides.sessionResumption ?? fallback,
    inputTranscription: overrides.inputTranscription ?? fallback,
    outputTranscription: overrides.outputTranscription ?? fallback,
    activityDetection: overrides.activityDetection ?? fallback,
    interruption: overrides.interruption ?? fallback,
    contextCompression: overrides.contextCompression ?? fallback,
    localInference: overrides.localInference ?? fallback,
    limits: overrides.limits ?? base.limits,
  };
}

/**
 * Throws UnsupportedCapabilityError ONLY when capability is explicitly "unsupported".
 * "unknown", "experimental", "partial", and "supported" are permitted unless strict mode is enabled.
 */
export function assertCapability(
  caps: ProviderCapabilities,
  key: CapabilityKey,
  providerId: string,
  options: { readonly rejectUnknown?: boolean } = {},
): void {
  const desc = caps[key];
  if (desc.support === "unsupported") {
    throw new UnsupportedCapabilityError(
      `Provider "${providerId}" does not support capability "${key}"`,
      {
        providerId,
        details: { capability: key, support: desc.support, evidence: desc.evidence },
      },
    );
  }
  if (options.rejectUnknown === true && desc.support === "unknown") {
    throw new UnsupportedCapabilityError(
      `Provider "${providerId}" has unknown support for capability "${key}"`,
      {
        providerId,
        details: { capability: key, support: desc.support, evidence: desc.evidence },
      },
    );
  }
}

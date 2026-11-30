export type CapabilitySupport =
  | "supported"
  | "unsupported"
  | "partial"
  | "experimental"
  | "unknown";

export type VerificationEvidence =
  | "declared"
  | "documented"
  | "discovered"
  | "tested_deterministic"
  | "verified_live";

export interface CapabilityDescriptor {
  readonly support: CapabilitySupport;
  readonly evidence: VerificationEvidence;
  readonly note?: string;
}

export interface CapabilityLimits {
  readonly maxInputTokens?: number;
  readonly maxOutputTokens?: number;
  readonly maxContextTokens?: number;
}

export interface ProviderCapabilities {
  readonly textGeneration: CapabilityDescriptor;
  readonly streaming: CapabilityDescriptor;
  readonly functionCalling: CapabilityDescriptor;
  readonly parallelFunctionCalling: CapabilityDescriptor;
  readonly structuredOutputs: CapabilityDescriptor;
  readonly embeddings: CapabilityDescriptor;
  readonly reasoning: CapabilityDescriptor;
  readonly imageInput: CapabilityDescriptor;
  readonly audioInput: CapabilityDescriptor;
  readonly audioOutput: CapabilityDescriptor;
  readonly videoInput: CapabilityDescriptor;
  readonly realtimeSessions: CapabilityDescriptor;
  readonly sessionResumption: CapabilityDescriptor;
  readonly inputTranscription: CapabilityDescriptor;
  readonly outputTranscription: CapabilityDescriptor;
  readonly activityDetection: CapabilityDescriptor;
  readonly interruption: CapabilityDescriptor;
  readonly contextCompression: CapabilityDescriptor;
  readonly localInference: CapabilityDescriptor;
  readonly limits: CapabilityLimits;
}

export interface ModelMetadata {
  readonly providerId: string;
  readonly modelId: string;
  readonly displayName?: string;
  readonly apiVersion?: string;
  readonly endpointOrigin?: string;
  readonly capabilities: ProviderCapabilities;
  readonly deprecated?: boolean;
  readonly rawMetadata?: Readonly<Record<string, unknown>>;
}

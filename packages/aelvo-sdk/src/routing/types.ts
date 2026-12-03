import type { CatalogModelEntry } from "../catalog/metadata.js";
import type { CapabilityDescriptor } from "../contracts/capabilities.js";
import type { WorkloadClass } from "../resilience/health.js";

export type RoutingOperation = "generate" | "stream" | "embed" | "rerank" | "realtime";

export type RoutingCapabilityKey =
  | "textGeneration"
  | "streaming"
  | "functionCalling"
  | "parallelFunctionCalling"
  | "structuredOutputs"
  | "embeddings"
  | "reasoning"
  | "imageInput"
  | "audioInput"
  | "audioOutput"
  | "videoInput"
  | "realtimeSessions"
  | "sessionResumption"
  | "inputTranscription"
  | "outputTranscription"
  | "activityDetection"
  | "interruption";

export type RoutingPrivacyMode =
  | "standard"
  | "local-only"
  | "specific-provider-only"
  | "approved-cloud-only"
  | "no-external-audio"
  | "no-remote-persistence"
  | "no-cache";

export interface RoutingTaskRequirements {
  readonly operation: RoutingOperation;
  readonly workload?: WorkloadClass;
  readonly requiredCapabilities?: readonly RoutingCapabilityKey[];
  readonly requiredInputModalities?: readonly ("text" | "image" | "audio" | "video")[];
  readonly requiredOutputModalities?: readonly ("text" | "audio")[];
  readonly requireNativeRealtime?: boolean;
  readonly requireTools?: boolean;
  readonly requireStructuredOutput?: boolean;
  readonly estimatedInputTokens?: number;
  readonly maxOutputTokens?: number;
  readonly maxLatencyMs?: number;
  readonly maxEstimatedCost?: number;
  readonly minQualityScore?: number;
  readonly privacy?: RoutingPrivacyMode;
  readonly localOnly?: boolean;
  readonly allowedProviders?: readonly string[];
  readonly excludedProviders?: readonly string[];
  readonly allowedRegions?: readonly string[];
  readonly allowExperimental?: boolean;
  readonly allowStaleCatalog?: boolean;
  readonly strictBudget?: boolean;
  readonly preferLocal?: boolean;
  readonly tenantScope?: string;
  readonly credentialScope?: string;
}

export interface RoutingWeights {
  readonly quality: number;
  readonly latency: number;
  readonly cost: number;
  readonly resourcePressure: number;
  readonly health: number;
}

export interface RoutingPolicyConfig {
  readonly allowCrossProviderFallback?: boolean;
  readonly allowSameProviderFallback?: boolean;
  readonly allowCloudFallbackForLocalRequests?: boolean;
  readonly maxFallbackAttempts?: number;
  readonly allowExperimental?: boolean;
  readonly weights?: Partial<RoutingWeights>;
}

export interface ExcludedCandidate {
  readonly providerId: string;
  readonly modelId: string;
  readonly stage:
    | "authorization"
    | "privacy"
    | "provider_filter"
    | "capability"
    | "context_window"
    | "resource"
    | "budget";
  readonly reason: string;
}

export interface ScoreBreakdown {
  readonly providerId: string;
  readonly modelId: string;
  readonly totalScore: number;
  readonly qualityComponent: number;
  readonly latencyComponent: number;
  readonly costComponent: number;
  readonly resourceComponent: number;
  readonly healthComponent: number;
  readonly estimatedLatencyMs?: number;
  readonly estimatedCost?: number;
  readonly sampleCount: number;
  readonly uncertain: boolean;
}

export interface RoutingDecision {
  readonly selected: CatalogModelEntry;
  readonly rankedCandidates: readonly CatalogModelEntry[];
  readonly excludedCandidates: readonly ExcludedCandidate[];
  readonly scores: readonly ScoreBreakdown[];
  readonly requirements: RoutingTaskRequirements;
  readonly decidedAtMs: number;
  readonly explanation: string;
}

export interface FallbackAttemptRecord {
  readonly attemptIndex: number;
  readonly providerId: string;
  readonly modelId: string;
  readonly succeeded: boolean;
  readonly latencyMs: number;
  readonly errorCode?: string;
  readonly reason: string;
}

export function getCapabilityDescriptor(
  entry: CatalogModelEntry,
  key: RoutingCapabilityKey,
): CapabilityDescriptor {
  return entry.capabilities[key];
}

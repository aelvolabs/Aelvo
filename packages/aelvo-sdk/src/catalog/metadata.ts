import type { ProviderCapabilities, VerificationEvidence } from "../contracts/capabilities.js";

export type MetadataProvenance = VerificationEvidence | "configured";

export interface CatalogPricingRate {
  readonly inputPerMillion: number;
  readonly outputPerMillion: number;
  readonly cachedInputPerMillion?: number;
  readonly audioInputPerMillion?: number;
  readonly audioOutputPerMillion?: number;
  readonly embeddingPerMillion?: number;
  readonly currency: string;
  readonly effectiveDate: string;
  readonly source?: string;
}

export interface CatalogLocalResourceInfo {
  readonly loaded?: boolean;
  readonly sizeBytes?: number;
  readonly sizeVramBytes?: number;
  readonly parameterSize?: string;
  readonly quantization?: string;
  readonly loadingOverheadMs?: number;
}

export interface CatalogQualityEvidence {
  readonly score: number; // Normalized [0, 1]
  readonly sampleCount: number;
  readonly source: string;
}

export interface HardwareProfile {
  readonly totalRamBytes?: number;
  readonly availableRamBytes?: number;
  readonly totalVramBytes?: number;
  readonly availableVramBytes?: number;
  readonly gpuName?: string;
}

export interface CatalogProviderEntry {
  readonly providerId: string;
  readonly displayName?: string;
  readonly protocolFamily: string;
  readonly endpointOrigin: string;
  readonly region?: string;
  readonly isLocal: boolean;
  readonly authRequired: boolean;
  readonly authAvailable?: boolean;
  readonly provenance: MetadataProvenance;
  readonly discoveredAtMs?: number;
  readonly expiresAtMs?: number;
  readonly lastSuccessAtMs?: number;
  readonly lastFailureAtMs?: number;
  readonly lastFailureCode?: string;
}

export interface CatalogModelEntry {
  readonly providerId: string;
  readonly modelId: string;
  readonly displayName?: string;
  readonly endpointOrigin: string;
  readonly region?: string;
  readonly isLocal: boolean;
  readonly capabilities: ProviderCapabilities;
  readonly provenance: MetadataProvenance;
  readonly discoveredAtMs?: number;
  readonly expiresAtMs?: number;
  readonly lastSuccessAtMs?: number;
  readonly lastFailureAtMs?: number;
  readonly lastFailureCode?: string;
  readonly pricing?: CatalogPricingRate;
  readonly localResource?: CatalogLocalResourceInfo;
  readonly qualityEvidence?: CatalogQualityEvidence;
  readonly tags?: readonly string[];
}

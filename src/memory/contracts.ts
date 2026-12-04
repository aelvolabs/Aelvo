import type { ContextPrivacy } from "../intelligence/context/units.js";
import type { MemoryItem, MemoryKind, MemorySource } from "./service.js";

export type MemoryCategory =
  | "semantic"
  | "episodic"
  | "procedural"
  | "personal"
  | "working"
  | "failure";

export type VerificationState = "unverified" | "verified" | "disputed";

export type RelationType =
  | "related_to"
  | "depends_on"
  | "prefers"
  | "uses"
  | "located_in"
  | "part_of"
  | "caused_by"
  | "contradicts"
  | "supersedes"
  | "resolved_by";

export interface MemoryMetadataRecord {
  readonly itemId: string;
  readonly category: MemoryCategory;
  readonly importance: number;
  readonly accessCount: number;
  readonly lastAccessedAt: string | null;
  readonly lastVerifiedAt: string | null;
  readonly privacy: ContextPrivacy;
  readonly expiresAt: string | null;
  readonly tenantScope: string;
  readonly workspaceScope: string;
  readonly verificationState: VerificationState;
  readonly version: number;
  readonly deletedAt: string | null;
}

export interface EnhancedMemoryRecord {
  readonly item: MemoryItem;
  readonly meta: MemoryMetadataRecord;
}

export interface EmbeddingSpec {
  readonly modelId: string;
  readonly dimensions: number;
  readonly modelVersion: string;
}

export interface KnowledgeEntity {
  readonly id: string;
  readonly name: string;
  readonly entityType: string;
  readonly aliases: readonly string[];
  readonly scope: string;
  readonly createdAt: string;
}

export interface KnowledgeRelationship {
  readonly id: string;
  readonly sourceEntityId: string;
  readonly targetEntityId: string;
  readonly relationType: RelationType;
  readonly memoryId: string | null;
  readonly confidence: number;
  readonly provenance: string;
  readonly validFrom: string;
  readonly validTo: string | null;
  readonly createdAt: string;
}

export interface ExperienceRecord {
  readonly id: string;
  readonly objectiveCategory: string;
  readonly environmentSummary: string;
  readonly planStructure: readonly string[];
  readonly tools: readonly string[];
  readonly verificationOutcome: "verified" | "failed" | "partial";
  readonly failureCategory?: string;
  readonly recoveryAction?: string;
  readonly recoverySucceeded?: boolean;
  readonly completed: boolean;
  readonly durationMs: number;
  readonly tokensUsed: number;
  readonly costUsd: number;
  readonly evidenceRef?: string;
  readonly createdAt: string;
}

export interface ProcedureRecord {
  readonly id: string;
  readonly taskCategory: string;
  readonly preconditions: readonly string[];
  readonly requiredCapabilities: readonly string[];
  readonly tools: readonly string[];
  readonly verificationRequirements: readonly string[];
  readonly recoveryStrategies: readonly string[];
  readonly attempts: number;
  readonly successes: number;
  readonly lastUsedAt: string | null;
  readonly scope: string;
  readonly createdAt: string;
}

export interface UserTrait {
  readonly key: string;
  readonly traitType: string;
  readonly value: string;
  readonly source: MemorySource;
  readonly confidence: number;
  readonly updatedAt: string;
}

export interface MemoryFormationCandidate {
  readonly kind: MemoryKind;
  readonly category: MemoryCategory;
  readonly subject?: string;
  readonly predicate?: string;
  readonly value: string;
  readonly source: MemorySource;
  readonly confidence?: number;
  readonly importance?: number;
  readonly privacy?: ContextPrivacy;
  readonly tenantScope?: string;
  readonly workspaceScope?: string;
  readonly verificationState?: VerificationState;
  readonly expiresAt?: string;
  readonly origin?: string;
}

/** Future MNEMO / neural-memory extension boundary (no neural weights in M07). */
export interface MemoryBackendBoundary {
  recordObservation(candidate: MemoryFormationCandidate): Promise<EnhancedMemoryRecord | null>;
  retrieveRelevant(query: string, options?: { limit?: number; tenantScope?: string; workspaceScope?: string }): Promise<readonly EnhancedMemoryRecord[]>;
  recordExperience(experience: Omit<ExperienceRecord, "id" | "createdAt">): Promise<ExperienceRecord>;
  consolidate(): Promise<{ merged: number; expired: number }>;
}

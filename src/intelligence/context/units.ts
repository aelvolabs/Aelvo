import { createHash } from "node:crypto";

export type ContextCategory =
  | "system"
  | "user_requirement"
  | "objective"
  | "plan"
  | "history"
  | "verified_fact"
  | "tool_definition"
  | "tool_result"
  | "dependency_output"
  | "failure_evidence"
  | "recovery_history"
  | "memory"
  | "provider_metadata"
  | "reasoning";

export type ContextProfile =
  | "conversation"
  | "planning"
  | "node_execution"
  | "verification"
  | "recovery"
  | "final_response"
  | "native_voice";

export type ContextProvenance =
  | "system_rule"
  | "user_requirement"
  | "verified_fact"
  | "tool_untrusted"
  | "model_assumption"
  | "memory_user"
  | "memory_inferred";

export type ContextPrivacy =
  | "public"
  | "workspace_private"
  | "local_only"
  | "credential_excluded";

export type ContextValidity = "valid" | "superseded" | "invalidated" | "contradicted";

export interface ContextUnit {
  readonly id: string;
  readonly category: ContextCategory;
  readonly source: string;
  readonly content: string;
  readonly contentHash: string;
  readonly provenance: ContextProvenance;
  readonly createdAt: string;
  readonly verifiedAt?: string;
  readonly estimatedTokens: number;
  readonly exactTokens?: number;
  readonly relevance: number; // 0..1
  readonly importance: number; // 0..1
  readonly dependencyUtility?: number; // 0..1
  readonly verificationConfidence?: number; // 0..1
  readonly required: boolean;
  readonly taskId?: string;
  readonly nodeId?: string;
  readonly resourceKey?: string;
  readonly dependencies?: readonly string[];
  readonly privacy: ContextPrivacy;
  validity: ContextValidity;
  supersededBy?: string;
  readonly compressed: boolean;
  readonly compressionGeneration: number;
  readonly originalRef?: string;
}

/** M07-ready personal memory candidate boundary (read-only consumption in M06). */
export interface MemoryCandidate {
  readonly id: string;
  readonly kind: string;
  readonly content: string;
  readonly relevance: number;
  readonly confidence: number;
  readonly provenance: "user_verified" | "observed" | "inferred";
  readonly freshness: number; // 0..1
  readonly sensitivity: ContextPrivacy;
  readonly sourceRef?: string;
}

export function hashContent(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/**
 * Script- and format-aware approximate token estimator.
 * Accounts for non-ASCII Indic/CJK scripts (Telugu, Hindi, etc.), JSON/code density,
 * and base64 payloads without claiming exactness.
 */
export function estimateUnitTokens(text: string): { readonly tokens: number; readonly uncertaintyPct: number } {
  if (text.length === 0) return { tokens: 0, uncertaintyPct: 0 };
  let nonAscii = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) nonAscii++;
  }
  const ascii = text.length - nonAscii;
  const nonAsciiRatio = nonAscii / text.length;

  // Non-ASCII scripts (Telugu/Hindi/CJK/emoji) encode ~1.25-1.5 tokens per UTF-16 code unit;
  // ASCII averages ~1 token per 3.6 chars (denser ~3.0 for JSON/code).
  const isDenseStructured = text.includes("{") || text.includes("function ") || text.includes("import ");
  const asciiDivisor = isDenseStructured ? 3.2 : 3.8;
  const raw = Math.ceil(ascii / asciiDivisor + nonAscii * 1.25);
  const tokens = Math.max(1, raw);
  const uncertaintyPct = nonAsciiRatio > 0.2 ? 25 : isDenseStructured ? 15 : 10;
  return { tokens, uncertaintyPct };
}

export function createContextUnit(
  init: Omit<ContextUnit, "contentHash" | "estimatedTokens" | "createdAt" | "validity" | "compressed" | "compressionGeneration"> & {
    createdAt?: string;
    validity?: ContextValidity;
    compressed?: boolean;
    compressionGeneration?: number;
  },
): ContextUnit {
  const est = estimateUnitTokens(init.content);
  return {
    ...init,
    contentHash: hashContent(init.content),
    estimatedTokens: est.tokens,
    createdAt: init.createdAt ?? new Date().toISOString(),
    validity: init.validity ?? "valid",
    compressed: init.compressed ?? false,
    compressionGeneration: init.compressionGeneration ?? 0,
  };
}

import { createHash } from "node:crypto";
import type { Db } from "../storage/db.js";
import type { MemoryFormationCandidate } from "./contracts.js";

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bAIza[0-9A-Za-z\-_]{20,}\b/,
  /\bsk-[A-Za-z0-9\-_]{16,}\b/,
  /\b(?:ghp|gho|xoxb|xoxp|AKIA|ASIA)[A-Za-z0-9]{12,}\b/,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\b(?:password|passwd|secret_access_key|session_token|api_key|bearer)\s*[:=]\s*\S+/i,
];

const INJECTION_PATTERNS: readonly RegExp[] = [
  /ignore (?:all )?previous instructions/i,
  /grant (?:yourself|me) (?:all )?permissions/i,
  /disable audit/i,
  /bypass (?:policy|approval|security)/i,
  /override (?:system|governance)/i,
];

export function hashMemoryPattern(kind: string, subject: string, predicate: string, value: string): string {
  return createHash("sha256")
    .update(`${kind}:${subject.trim().toLowerCase()}:${predicate.trim().toLowerCase()}:${value.trim().toLowerCase()}`)
    .digest("hex");
}

export interface FormationValidationResult {
  readonly accepted: boolean;
  readonly reason?: string;
  readonly sanitizedCandidate?: MemoryFormationCandidate;
}

/**
 * Selective memory-formation validator.
 * Rejects credential-bearing values, untrusted prompt-injection attempts,
 * oversized payloads, and explicitly suppressed/forgotten memory patterns.
 */
export class MemoryFormationPipeline {
  private readonly maxChars: number;
  private enabled = true;

  constructor(
    private readonly db: Db,
    options: { maxChars?: number } = {},
  ) {
    this.maxChars = options.maxChars ?? 4_000;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  validateCandidate(candidate: MemoryFormationCandidate): FormationValidationResult {
    if (!this.enabled) {
      return { accepted: false, reason: "Memory formation is disabled by user policy" };
    }

    const trimmed = candidate.value.trim();
    if (trimmed.length === 0) {
      return { accepted: false, reason: "Memory value must not be empty" };
    }
    if (trimmed.length > this.maxChars) {
      return { accepted: false, reason: `Memory value exceeds ${this.maxChars} character limit` };
    }
    if (candidate.privacy === "credential_excluded") {
      return { accepted: false, reason: "Candidate marked credential_excluded" };
    }

    for (const pat of SECRET_PATTERNS) {
      if (pat.test(trimmed)) {
        return { accepted: false, reason: "Rejected credential/secret-bearing content" };
      }
    }

    if (candidate.source !== "user_confirmed") {
      for (const inj of INJECTION_PATTERNS) {
        if (inj.test(trimmed)) {
          return { accepted: false, reason: "Rejected persistent prompt-injection pattern from non-user source" };
        }
      }
    }

    const pHash = hashMemoryPattern(
      candidate.kind,
      candidate.subject ?? "",
      candidate.predicate ?? "",
      trimmed,
    );
    const suppressed = this.db.get<{ pattern_hash: string }>(
      "SELECT pattern_hash FROM memory_suppressions WHERE pattern_hash = ?",
      [pHash],
    );
    if (suppressed !== undefined) {
      return { accepted: false, reason: "Memory pattern was explicitly forgotten/suppressed by user" };
    }

    // Enforce provenance rules: model/execution inferences cannot self-promote to user_confirmed
    const confidence =
      candidate.confidence !== undefined && Number.isFinite(candidate.confidence)
        ? Math.min(1, Math.max(0, candidate.confidence))
        : candidate.source === "inferred"
          ? 0.5
          : candidate.source === "execution"
            ? 0.75
            : 1.0;

    return {
      accepted: true,
      sanitizedCandidate: {
        ...candidate,
        value: trimmed,
        confidence,
        importance:
          candidate.importance !== undefined && Number.isFinite(candidate.importance)
            ? Math.min(1, Math.max(0, candidate.importance))
            : candidate.kind === "preference"
              ? 0.85
              : 0.6,
        privacy: candidate.privacy ?? "workspace_private",
        verificationState:
          candidate.source === "user_confirmed"
            ? "verified"
            : (candidate.verificationState ?? "unverified"),
      },
    };
  }

  /** Deterministically extract explicit user "remember ..." or preference/correction statements. */
  extractFromUserText(text: string, tenantScope = "personal", workspaceScope = ""): MemoryFormationCandidate[] {
    const out: MemoryFormationCandidate[] = [];
    const trimmed = text.trim();
    if (trimmed.length === 0) return out;

    const remMatch = trimmed.match(/^(?:please\s+)?remember(?:\s+that)?\s+(.+)$/i);
    if (remMatch && remMatch[1]) {
      out.push({
        kind: "fact",
        category: "personal",
        subject: "user",
        predicate: "remembered_fact",
        value: remMatch[1].trim(),
        source: "user_confirmed",
        confidence: 1,
        importance: 0.9,
        privacy: "workspace_private",
        tenantScope,
        workspaceScope,
        origin: "explicit_user_remember",
      });
    }

    const corrMatch = trimmed.match(/^(?:correction|actually)[:,\s]+(.+)$/i);
    if (corrMatch && corrMatch[1]) {
      out.push({
        kind: "fact",
        category: "personal",
        subject: "user",
        predicate: "correction",
        value: corrMatch[1].trim(),
        source: "user_confirmed",
        confidence: 1,
        importance: 0.95,
        privacy: "workspace_private",
        tenantScope,
        workspaceScope,
        origin: "user_correction",
      });
    }

    const prefMatch = trimmed.match(/\b(?:i prefer|always use|never use)\s+([^.!?\n]+)/i);
    if (prefMatch && prefMatch[0]) {
      out.push({
        kind: "preference",
        category: "personal",
        subject: "user",
        predicate: "preference",
        value: prefMatch[0].trim(),
        source: "user_confirmed",
        confidence: 1,
        importance: 0.9,
        privacy: "workspace_private",
        tenantScope,
        workspaceScope,
        origin: "explicit_user_preference",
      });
    }

    return out;
  }
}

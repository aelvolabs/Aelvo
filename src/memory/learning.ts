import { newId } from "../shared/ids.js";
import type { Db, SqlValue } from "../storage/db.js";
import type { ExperienceRecord, ProcedureRecord, UserTrait } from "./contracts.js";
import type { MemorySource } from "./service.js";

const SECRET_AND_PATH_PATTERNS: readonly { pattern: RegExp; replacement: string }[] = [
  { pattern: /\b(AIza[0-9A-Za-z\-_]{20,})\b/g, replacement: "[REDACTED_KEY]" },
  { pattern: /\b(sk-[A-Za-z0-9\-_]{16,})\b/g, replacement: "[REDACTED_KEY]" },
  { pattern: /\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g, replacement: "[REDACTED_TOKEN]" },
  { pattern: /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, replacement: "Bearer [REDACTED]" },
  { pattern: /[A-Za-z]:\\Users\\[^\\\s"']+/gi, replacement: "<USER_HOME>" },
  { pattern: /\/(?:Users|home)\/[^/\s"']+/g, replacement: "<USER_HOME>" },
];

export function sanitizeExperienceText(text: string): string {
  let out = text.trim();
  for (const rule of SECRET_AND_PATH_PATTERNS) {
    out = out.replace(rule.pattern, rule.replacement);
  }
  return out;
}

const NEUTRAL_FAILURE_CATEGORIES = new Set([
  "approval_rejected",
  "user_cancelled",
  "missing_infrastructure",
  "missing_credentials",
]);

export function betaSmoothedProbability(
  successes: number,
  attempts: number,
  alpha = 1,
  beta = 1,
): number {
  const s = Math.max(0, successes);
  const n = Math.max(s, attempts);
  return (s + alpha) / (n + alpha + beta);
}

export interface RecoveryHint {
  readonly recoveryAction: string;
  readonly successes: number;
  readonly attempts: number;
  readonly confidence: number;
}

export class ExperienceAndLearningEngine {
  constructor(private readonly db: Db) {}

  recordExperience(
    input: Omit<ExperienceRecord, "id" | "createdAt">,
  ): ExperienceRecord {
    const id = newId("exp");
    const createdAt = new Date().toISOString();
    const envSummary = sanitizeExperienceText(input.environmentSummary);
    const recoveryAction = input.recoveryAction
      ? sanitizeExperienceText(input.recoveryAction)
      : undefined;
    const planStructure = input.planStructure.map(sanitizeExperienceText);
    const tools = Array.from(new Set(input.tools.map((t) => t.trim()).filter(Boolean)));

    this.db.run(
      `INSERT INTO memory_experiences
       (id, objective_category, environment_summary, plan_structure_json, tools_json,
        verification_outcome, failure_category, recovery_action, recovery_succeeded,
        completed, duration_ms, tokens_used, cost_usd, evidence_ref, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.objectiveCategory.trim(),
        envSummary,
        JSON.stringify(planStructure),
        JSON.stringify(tools),
        input.verificationOutcome,
        input.failureCategory ?? null,
        recoveryAction ?? null,
        input.recoverySucceeded === undefined ? null : input.recoverySucceeded ? 1 : 0,
        input.completed ? 1 : 0,
        Math.max(0, Math.round(input.durationMs)),
        Math.max(0, Math.round(input.tokensUsed)),
        Math.max(0, input.costUsd),
        input.evidenceRef ?? null,
        createdAt,
      ],
    );

    return {
      ...input,
      id,
      environmentSummary: envSummary,
      planStructure,
      tools,
      ...(recoveryAction === undefined ? {} : { recoveryAction }),
      createdAt,
    };
  }

  listExperiences(options?: {
    readonly objectiveCategory?: string;
    readonly failureCategory?: string;
    readonly limit?: number;
  }): ExperienceRecord[] {
    const limit = Math.max(1, Math.min(200, options?.limit ?? 50));
    const clauses: string[] = [];
    const params: SqlValue[] = [];

    if (options?.objectiveCategory) {
      clauses.push("objective_category = ?");
      params.push(options.objectiveCategory);
    }
    if (options?.failureCategory) {
      clauses.push("failure_category = ?");
      params.push(options.failureCategory);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db.all<{
      id: string;
      objective_category: string;
      environment_summary: string;
      plan_structure_json: string;
      tools_json: string;
      verification_outcome: "verified" | "failed" | "partial";
      failure_category: string | null;
      recovery_action: string | null;
      recovery_succeeded: number | null;
      completed: number;
      duration_ms: number;
      tokens_used: number;
      cost_usd: number;
      evidence_ref: string | null;
      created_at: string;
    }>(
      `SELECT * FROM memory_experiences ${where} ORDER BY created_at DESC LIMIT ?`,
      [...params, limit],
    );

    return rows.map((r) => ({
      id: r.id,
      objectiveCategory: r.objective_category,
      environmentSummary: r.environment_summary,
      planStructure: JSON.parse(r.plan_structure_json) as string[],
      tools: JSON.parse(r.tools_json) as string[],
      verificationOutcome: r.verification_outcome,
      ...(r.failure_category === null ? {} : { failureCategory: r.failure_category }),
      ...(r.recovery_action === null ? {} : { recoveryAction: r.recovery_action }),
      ...(r.recovery_succeeded === null ? {} : { recoverySucceeded: r.recovery_succeeded === 1 }),
      completed: r.completed === 1,
      durationMs: r.duration_ms,
      tokensUsed: r.tokens_used,
      costUsd: r.cost_usd,
      ...(r.evidence_ref === null ? {} : { evidenceRef: r.evidence_ref }),
      createdAt: r.created_at,
    }));
  }

  extractProcedure(
    exp: ExperienceRecord,
    options?: {
      readonly scope?: string;
      readonly preconditions?: readonly string[];
      readonly requiredCapabilities?: readonly string[];
      readonly verificationRequirements?: readonly string[];
      readonly neutralFailure?: boolean;
    },
  ): ProcedureRecord | null {
    const isNeutralFailure =
      options?.neutralFailure ||
      (exp.failureCategory ? NEUTRAL_FAILURE_CATEGORIES.has(exp.failureCategory) : false);

    const scope = options?.scope?.trim() || "personal";
    const toolsKey = JSON.stringify([...exp.tools].sort());
    const existingRows = this.db.all<{
      id: string;
      task_category: string;
      preconditions_json: string;
      required_capabilities_json: string;
      tools_json: string;
      verification_reqs_json: string;
      recovery_strategies_json: string;
      attempts: number;
      successes: number;
      last_used_at: string | null;
      scope: string;
      created_at: string;
    }>(
      `SELECT * FROM memory_procedures WHERE task_category = ? AND scope = ?`,
      [exp.objectiveCategory, scope],
    );

    const matched = existingRows.find(
      (r) => JSON.stringify((JSON.parse(r.tools_json) as string[]).sort()) === toolsKey,
    );

    const now = new Date().toISOString();
    const succeeded = exp.completed && exp.verificationOutcome === "verified";

    if (matched) {
      const prevRecovery = JSON.parse(matched.recovery_strategies_json) as string[];
      const mergedRecovery =
        exp.recoveryAction && exp.recoverySucceeded
          ? Array.from(new Set([...prevRecovery, sanitizeExperienceText(exp.recoveryAction)]))
          : prevRecovery;

      const nextAttempts = isNeutralFailure ? matched.attempts : matched.attempts + 1;
      const nextSuccesses = isNeutralFailure
        ? matched.successes
        : matched.successes + (succeeded ? 1 : 0);

      this.db.run(
        `UPDATE memory_procedures
         SET recovery_strategies_json = ?, attempts = ?, successes = ?, last_used_at = ?
         WHERE id = ?`,
        [JSON.stringify(mergedRecovery), nextAttempts, nextSuccesses, now, matched.id],
      );

      return {
        id: matched.id,
        taskCategory: matched.task_category,
        preconditions: JSON.parse(matched.preconditions_json) as string[],
        requiredCapabilities: JSON.parse(matched.required_capabilities_json) as string[],
        tools: JSON.parse(matched.tools_json) as string[],
        verificationRequirements: JSON.parse(matched.verification_reqs_json) as string[],
        recoveryStrategies: mergedRecovery,
        attempts: nextAttempts,
        successes: nextSuccesses,
        lastUsedAt: now,
        scope: matched.scope,
        createdAt: matched.created_at,
      };
    }

    if (!succeeded && isNeutralFailure) {
      return null;
    }

    const id = newId("proc");
    const preconditions = (options?.preconditions ?? []).map(sanitizeExperienceText);
    const requiredCapabilities = [...(options?.requiredCapabilities ?? [])];
    const verificationRequirements = (options?.verificationRequirements ?? [
      exp.verificationOutcome === "verified" ? "verified_output" : "post_check",
    ]).map(sanitizeExperienceText);
    const recoveryStrategies =
      exp.recoveryAction && exp.recoverySucceeded
        ? [sanitizeExperienceText(exp.recoveryAction)]
        : [];
    const attempts = isNeutralFailure ? 0 : 1;
    const successes = !isNeutralFailure && succeeded ? 1 : 0;

    this.db.run(
      `INSERT INTO memory_procedures
       (id, task_category, preconditions_json, required_capabilities_json, tools_json,
        verification_reqs_json, recovery_strategies_json, attempts, successes, last_used_at, scope, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        exp.objectiveCategory,
        JSON.stringify(preconditions),
        JSON.stringify(requiredCapabilities),
        JSON.stringify(exp.tools),
        JSON.stringify(verificationRequirements),
        JSON.stringify(recoveryStrategies),
        attempts,
        successes,
        now,
        scope,
        now,
      ],
    );

    return {
      id,
      taskCategory: exp.objectiveCategory,
      preconditions,
      requiredCapabilities,
      tools: [...exp.tools],
      verificationRequirements,
      recoveryStrategies,
      attempts,
      successes,
      lastUsedAt: now,
      scope,
      createdAt: now,
    };
  }

  queryProcedures(
    taskCategory: string,
    options?: { readonly scope?: string; readonly limit?: number },
  ): Array<{ readonly procedure: ProcedureRecord; readonly smoothedSuccess: number }> {
    const limit = Math.max(1, Math.min(50, options?.limit ?? 10));
    const rows = options?.scope
      ? this.db.all<{
          id: string;
          task_category: string;
          preconditions_json: string;
          required_capabilities_json: string;
          tools_json: string;
          verification_reqs_json: string;
          recovery_strategies_json: string;
          attempts: number;
          successes: number;
          last_used_at: string | null;
          scope: string;
          created_at: string;
        }>(
          `SELECT * FROM memory_procedures WHERE task_category = ? AND (scope = ? OR scope = 'personal')`,
          [taskCategory, options.scope],
        )
      : this.db.all<{
          id: string;
          task_category: string;
          preconditions_json: string;
          required_capabilities_json: string;
          tools_json: string;
          verification_reqs_json: string;
          recovery_strategies_json: string;
          attempts: number;
          successes: number;
          last_used_at: string | null;
          scope: string;
          created_at: string;
        }>(`SELECT * FROM memory_procedures WHERE task_category = ?`, [taskCategory]);

    return rows
      .map((r) => {
        const procedure: ProcedureRecord = {
          id: r.id,
          taskCategory: r.task_category,
          preconditions: JSON.parse(r.preconditions_json) as string[],
          requiredCapabilities: JSON.parse(r.required_capabilities_json) as string[],
          tools: JSON.parse(r.tools_json) as string[],
          verificationRequirements: JSON.parse(r.verification_reqs_json) as string[],
          recoveryStrategies: JSON.parse(r.recovery_strategies_json) as string[],
          attempts: r.attempts,
          successes: r.successes,
          lastUsedAt: r.last_used_at,
          scope: r.scope,
          createdAt: r.created_at,
        };
        return {
          procedure,
          smoothedSuccess: betaSmoothedProbability(r.successes, r.attempts),
        };
      })
      .sort((a, b) => b.smoothedSuccess - a.smoothedSuccess)
      .slice(0, limit);
  }

  queryRecoveryHints(
    failureCategory: string,
    options?: { readonly limit?: number },
  ): RecoveryHint[] {
    const limit = Math.max(1, Math.min(20, options?.limit ?? 5));
    const rows = this.db.all<{
      recovery_action: string;
      recovery_succeeded: number | null;
    }>(
      `SELECT recovery_action, recovery_succeeded
       FROM memory_experiences
       WHERE failure_category = ? AND recovery_action IS NOT NULL AND recovery_action != ''`,
      [failureCategory],
    );

    const stats = new Map<string, { attempts: number; successes: number }>();
    for (const r of rows) {
      const current = stats.get(r.recovery_action) ?? { attempts: 0, successes: 0 };
      current.attempts += 1;
      if (r.recovery_succeeded === 1) current.successes += 1;
      stats.set(r.recovery_action, current);
    }

    const hints: RecoveryHint[] = [];
    for (const [recoveryAction, counts] of stats.entries()) {
      hints.push({
        recoveryAction,
        successes: counts.successes,
        attempts: counts.attempts,
        confidence: betaSmoothedProbability(counts.successes, counts.attempts),
      });
    }
    return hints.sort((a, b) => b.confidence - a.confidence).slice(0, limit);
  }
}

export class UserModelManager {
  constructor(private readonly db: Db) {}

  setTrait(input: {
    readonly key: string;
    readonly traitType: string;
    readonly value: string;
    readonly source: MemorySource;
    readonly confidence?: number;
  }): UserTrait {
    const key = input.key.trim().toLowerCase();
    const existing = this.getTrait(key);

    if (existing && existing.source === "user_confirmed" && input.source !== "user_confirmed") {
      return existing;
    }

    const now = new Date().toISOString();
    const confidence =
      input.source === "user_confirmed"
        ? Math.max(0.95, input.confidence ?? 0.98)
        : Math.max(0, Math.min(0.85, input.confidence ?? 0.65));

    this.db.run(
      `INSERT INTO memory_user_model (key, trait_type, value, source, confidence, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         trait_type = excluded.trait_type,
         value = excluded.value,
         source = excluded.source,
         confidence = excluded.confidence,
         updated_at = excluded.updated_at`,
      [key, input.traitType, input.value.trim(), input.source, confidence, now],
    );

    return {
      key,
      traitType: input.traitType,
      value: input.value.trim(),
      source: input.source,
      confidence,
      updatedAt: now,
    };
  }

  correctTrait(key: string, newValue: string, confidence = 0.99): UserTrait {
    const existing = this.getTrait(key);
    return this.setTrait({
      key,
      traitType: existing?.traitType ?? "preference",
      value: newValue,
      source: "user_confirmed",
      confidence,
    });
  }

  rejectTrait(key: string): boolean {
    const res = this.db.run(
      `DELETE FROM memory_user_model WHERE key = ?`,
      [key.trim().toLowerCase()],
    );
    return res.changes > 0;
  }

  getTrait(key: string): UserTrait | null {
    const row = this.db.get<{
      key: string;
      trait_type: string;
      value: string;
      source: MemorySource;
      confidence: number;
      updated_at: string;
    }>(`SELECT * FROM memory_user_model WHERE key = ?`, [key.trim().toLowerCase()]);
    if (!row) return null;
    return {
      key: row.key,
      traitType: row.trait_type,
      value: row.value,
      source: row.source,
      confidence: row.confidence,
      updatedAt: row.updated_at,
    };
  }

  getProfile(options?: { readonly traitType?: string }): UserTrait[] {
    const rows = options?.traitType
      ? this.db.all<{
          key: string;
          trait_type: string;
          value: string;
          source: MemorySource;
          confidence: number;
          updated_at: string;
        }>(
          `SELECT * FROM memory_user_model WHERE trait_type = ? ORDER BY confidence DESC, updated_at DESC`,
          [options.traitType],
        )
      : this.db.all<{
          key: string;
          trait_type: string;
          value: string;
          source: MemorySource;
          confidence: number;
          updated_at: string;
        }>(`SELECT * FROM memory_user_model ORDER BY confidence DESC, updated_at DESC`);

    return rows.map((row) => ({
      key: row.key,
      traitType: row.trait_type,
      value: row.value,
      source: row.source,
      confidence: row.confidence,
      updatedAt: row.updated_at,
    }));
  }
}

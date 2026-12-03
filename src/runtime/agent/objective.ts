import type { ToolDescriptor } from "../../tools/registry/types.js";

export type FactProvenance =
  | "user_requirement"
  | "inferred_assumption"
  | "model_proposal"
  | "verified_fact";

export interface ProvenancedStatement {
  readonly text: string;
  readonly provenance: FactProvenance;
}

export type PlanningMode =
  | "direct"
  | "lightweight"
  | "structured_graph"
  | "adaptive_replan";

export interface ObjectiveBudgets {
  readonly wallClockMs: number;
  readonly maxTokens: number;
  readonly maxCostUsd: number;
  readonly maxToolCalls: number;
  readonly maxRecoveryAttempts: number;
  readonly maxReplanAttempts: number;
  readonly maxConcurrent: number;
}

export interface ObjectiveSpec {
  readonly userGoal: string;
  readonly explicitRequirements: readonly ProvenancedStatement[];
  readonly constraints: readonly ProvenancedStatement[];
  readonly desiredOutputs: readonly ProvenancedStatement[];
  readonly availableTools: readonly string[];
  readonly authorizedResources: readonly string[];
  readonly successConditions: readonly ProvenancedStatement[];
  readonly budgets: ObjectiveBudgets;
  readonly requiresApprovalLikely: boolean;
  readonly uncertainties: readonly ProvenancedStatement[];
  readonly recommendedMode: PlanningMode;
}

export interface UnderstandObjectiveOptions {
  readonly tools?: readonly ToolDescriptor[];
  readonly authorizedResources?: readonly string[];
  readonly budgets?: Partial<ObjectiveBudgets>;
  readonly forceMode?: PlanningMode;
}

const DEFAULT_BUDGETS: ObjectiveBudgets = {
  wallClockMs: 120_000,
  maxTokens: 100_000,
  maxCostUsd: 1.0,
  maxToolCalls: 25,
  maxRecoveryAttempts: 3,
  maxReplanAttempts: 2,
  maxConcurrent: 4,
};

export function selectPlanningMode(
  input: string,
  options: {
    readonly stepHints: number;
    readonly hasParallelHints: boolean;
    readonly hasUncertaintyHints: boolean;
    readonly hasSideEffectHints: boolean;
    readonly forceMode?: PlanningMode;
  },
): PlanningMode {
  if (options.forceMode !== undefined) return options.forceMode;
  const trimmed = input.trim();
  if (trimmed.length === 0) return "direct";

  if (
    options.hasUncertaintyHints &&
    (options.stepHints >= 2 || options.hasSideEffectHints || /\b(fallback|otherwise|recover)\b/i.test(trimmed))
  ) {
    return "adaptive_replan";
  }
  if (options.stepHints >= 3 || options.hasParallelHints) {
    return "structured_graph";
  }
  if (options.stepHints === 2 || /\b(then|after that|followed by|step 1)\b/i.test(trimmed)) {
    return "lightweight";
  }
  return "direct";
}

/**
 * Deterministic objective understanding. Distinguishes explicit user requirements
 * from inferred assumptions and verified environmental facts without invoking an LLM.
 */
export function understandObjective(
  input: string,
  options: UnderstandObjectiveOptions = {},
): ObjectiveSpec {
  const trimmed = input.trim();
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const bulletSteps = lines.filter((l) => /^(\d+[.)]|[-*])\s+/.test(l));
  const conjunctions = trimmed.split(/\b(?:and then|then|also|additionally|meanwhile|in parallel)\b/i).length - 1;
  const stepHints = Math.max(bulletSteps.length, conjunctions + 1);

  const hasParallelHints = /\b(parallel|concurrent|simultaneously|both|multiple files|all files)\b/i.test(trimmed);
  const hasUncertaintyHints = /\b(if|otherwise|fallback|recover|verify|retry|might fail|check whether)\b/i.test(trimmed);
  const hasSideEffectHints = /\b(write|edit|modify|delete|move|create|run|execute|patch)\b/i.test(trimmed);

  const explicitRequirements: ProvenancedStatement[] = (bulletSteps.length > 0 ? bulletSteps : [trimmed]).map((s) => ({
    text: s.replace(/^(\d+[.)]|[-*])\s+/, ""),
    provenance: "user_requirement",
  }));

  const constraints: ProvenancedStatement[] = [];
  if (/\b(read[- ]?only|do not modify|without modifying)\b/i.test(trimmed)) {
    constraints.push({ text: "Do not mutate workspace files", provenance: "user_requirement" });
  }
  if (/\b(verify|confirm|check)\b/i.test(trimmed)) {
    constraints.push({ text: "Verify observable outcomes before completion", provenance: "user_requirement" });
  }

  const uncertainties: ProvenancedStatement[] = [];
  if (hasUncertaintyHints) {
    uncertainties.push({
      text: "Outcome or preconditions depend on runtime environment state",
      provenance: "inferred_assumption",
    });
  }

  const desiredOutputs: ProvenancedStatement[] = [
    { text: "Verified summary of completed objective and evidence", provenance: "inferred_assumption" },
  ];

  const successConditions: ProvenancedStatement[] = [
    { text: "All critical execution nodes verified without unrecovered blockers", provenance: "inferred_assumption" },
  ];

  const budgets: ObjectiveBudgets = {
    ...DEFAULT_BUDGETS,
    ...(options.budgets ?? {}),
  };

  const recommendedMode = selectPlanningMode(trimmed, {
    stepHints,
    hasParallelHints,
    hasUncertaintyHints,
    hasSideEffectHints,
    ...(options.forceMode === undefined ? {} : { forceMode: options.forceMode }),
  });

  return {
    userGoal: trimmed,
    explicitRequirements,
    constraints,
    desiredOutputs,
    availableTools: (options.tools ?? []).map((t) => t.name),
    authorizedResources: [...(options.authorizedResources ?? [])],
    successConditions,
    budgets,
    requiresApprovalLikely: hasSideEffectHints,
    uncertainties,
    recommendedMode,
  };
}

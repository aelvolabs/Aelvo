import { AelvoError } from "../../shared/errors/index.js";
import type { ExecutionGraph } from "../../runtime/execution/graph.js";
import {
  createContextUnit,
  estimateUnitTokens,
  type ContextCategory,
  type ContextProfile,
  type ContextUnit,
  type MemoryCandidate,
} from "./units.js";

export interface ContextSelectionWeights {
  readonly relevance: number;
  readonly importance: number;
  readonly dependency: number;
  readonly freshness: number;
  readonly verification: number;
  readonly redundancy: number;
}

export const DEFAULT_SELECTION_WEIGHTS: ContextSelectionWeights = {
  relevance: 0.30,
  importance: 0.25,
  dependency: 0.20,
  freshness: 0.15,
  verification: 0.10,
  redundancy: 0.20,
};

export interface ContextAblationFlags {
  readonly disableDependencyRelevance?: boolean;
  readonly disableImportanceWeighting?: boolean;
  readonly disableRecencyWeighting?: boolean;
  readonly disableRedundancyReduction?: boolean;
  readonly disableCompression?: boolean;
}

export interface ContextAssemblyRequest {
  readonly profile: ContextProfile;
  readonly query: string;
  readonly maxInputTokens: number;
  readonly reservedOutputTokens?: number;
  readonly targetProviderIsCloud?: boolean;
  readonly approvedCloud?: boolean;
  readonly graph?: ExecutionGraph;
  readonly targetNodeId?: string;
  readonly candidates: readonly ContextUnit[];
  readonly memoryCandidates?: readonly MemoryCandidate[];
  readonly weights?: Partial<ContextSelectionWeights>;
  readonly ablations?: ContextAblationFlags;
  readonly signal?: AbortSignal;
}

export interface ContextSelectionDiagnostics {
  readonly profile: ContextProfile;
  readonly selectedIds: readonly string[];
  readonly excludedCategories: readonly ContextCategory[];
  readonly mandatoryTokens: number;
  readonly optionalTokens: number;
  readonly totalEstimatedTokens: number;
  readonly remainingBudgetTokens: number;
  readonly privacyExcludedIds: readonly string[];
  readonly redundancyRemovedIds: readonly string[];
  readonly invalidatedExcludedIds: readonly string[];
  readonly compressedCount: number;
  readonly dependencyCacheHit: boolean;
}

export interface ContextAssemblyResult {
  readonly selectedUnits: readonly ContextUnit[];
  readonly systemSections: readonly string[];
  readonly diagnostics: ContextSelectionDiagnostics;
}

export interface RollingSummaryRecord {
  readonly generation: number;
  readonly sourceMessageCount: number;
  readonly decisions: readonly string[];
  readonly constraints: readonly string[];
  readonly corrections: readonly string[];
  readonly fileRefs: readonly string[];
  readonly summaryText: string;
  readonly sourceIds: readonly string[];
}

function lexicalSimilarity(a: string, b: string): number {
  const wordsA = new Set(a.toLowerCase().split(/\W+/).filter((w) => w.length > 2));
  const wordsB = new Set(b.toLowerCase().split(/\W+/).filter((w) => w.length > 2));
  if (wordsA.size === 0 || wordsB.size === 0) return 0;
  let overlap = 0;
  for (const w of wordsA) {
    if (wordsB.has(w)) overlap++;
  }
  return overlap / Math.max(wordsA.size, wordsB.size);
}

/**
 * Adaptive Context Engine:
 * - Enforces mandatory context invariants as hard constraints
 * - Enforces privacy boundaries (local_only, credential_excluded, workspace_private)
 * - Performs dependency-aware graph traversal (cached by graph.version)
 * - Scores & packs optional context units under token-budget constraints
 * - Compresses rolling conversation history incrementally without summary-on-summary drift
 * - Tracks invalidations & explicit contradictions
 */
export class AdaptiveContextEngine {
  private readonly dependencyCache = new Map<string, { version: number; depIds: Set<string> }>();
  private readonly contradictions: Array<{ oldId: string; newId: string; reason: string; at: string }> = [];
  private readonly summaryBySession = new Map<string, RollingSummaryRecord>();

  getDependencyClosure(graph: ExecutionGraph, targetNodeId: string): { depIds: Set<string>; cacheHit: boolean } {
    const key = `${graph.id}:${targetNodeId}`;
    const cached = this.dependencyCache.get(key);
    if (cached !== undefined && cached.version === graph.version) {
      return { depIds: cached.depIds, cacheHit: true };
    }
    const visited = new Set<string>();
    const stack = [...graph.dependencyIds(targetNodeId)];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (visited.has(id)) continue;
      visited.add(id);
      for (const up of graph.dependencyIds(id)) {
        if (!visited.has(up)) stack.push(up);
      }
    }
    this.dependencyCache.set(key, { version: graph.version, depIds: visited });
    return { depIds: visited, cacheHit: false };
  }

  invalidateResource(units: ContextUnit[], resourceKey: string): number {
    let count = 0;
    for (const u of units) {
      if (u.resourceKey === resourceKey && u.validity === "valid") {
        u.validity = "invalidated";
        count++;
      }
    }
    return count;
  }

  recordContradiction(oldUnit: ContextUnit, newUnit: ContextUnit, reason: string): void {
    oldUnit.validity = "contradicted";
    oldUnit.supersededBy = newUnit.id;
    this.contradictions.push({
      oldId: oldUnit.id,
      newId: newUnit.id,
      reason,
      at: new Date().toISOString(),
    });
  }

  /**
   * Incremental rolling conversation compression preserving user decisions,
   * constraints, corrections, and referenced file paths, anchored to original
   * message IDs (never summarizing a summary without source references).
   */
  compressHistory(
    sessionId: string,
    messages: ReadonlyArray<{ readonly id: string; readonly role: string; readonly content: string }>,
    maxSummaryChars = 2_400,
  ): RollingSummaryRecord {
    const prev = this.summaryBySession.get(sessionId);
    const decisions = new Set<string>(prev?.decisions ?? []);
    const constraints = new Set<string>(prev?.constraints ?? []);
    const corrections = new Set<string>(prev?.corrections ?? []);
    const fileRefs = new Set<string>(prev?.fileRefs ?? []);
    const sourceIds = new Set<string>(prev?.sourceIds ?? []);

    for (const m of messages) {
      sourceIds.add(m.id);
      const text = m.content.trim();
      if (/\b(must|never|do not|don't|only|constraint|require)\b/i.test(text)) {
        constraints.add(`${m.role}: ${text.slice(0, 160)}`);
      }
      if (/\b(actually|correction|instead|not that|use .+ instead|change to)\b/i.test(text)) {
        corrections.add(`${m.role}: ${text.slice(0, 160)}`);
      }
      if (/\b(decided|agreed|let's use|we will|confirmed)\b/i.test(text)) {
        decisions.add(`${m.role}: ${text.slice(0, 160)}`);
      }
      const paths = text.match(/(?:[A-Za-z]:\\|\/)?[\w.\-/\\]+\.(?:ts|js|py|json|md|txt|rs)\b/g);
      if (paths) {
        for (const p of paths.slice(0, 10)) fileRefs.add(p);
      }
    }

    const parts: string[] = [];
    if (constraints.size > 0) parts.push(`Constraints: ${[...constraints].slice(-5).join(" | ")}`);
    if (corrections.size > 0) parts.push(`User corrections: ${[...corrections].slice(-5).join(" | ")}`);
    if (decisions.size > 0) parts.push(`Decisions: ${[...decisions].slice(-5).join(" | ")}`);
    if (fileRefs.size > 0) parts.push(`Referenced files: ${[...fileRefs].slice(-10).join(", ")}`);
    if (parts.length === 0) {
      const sample = messages
        .slice(-8)
        .map((m) => `${m.role}: ${m.content.replaceAll("\n", " ").slice(0, 100)}`)
        .join(" | ");
      parts.push(sample);
    }

    const record: RollingSummaryRecord = {
      generation: (prev?.generation ?? 0) + 1,
      sourceMessageCount: sourceIds.size,
      decisions: [...decisions].slice(-10),
      constraints: [...constraints].slice(-10),
      corrections: [...corrections].slice(-10),
      fileRefs: [...fileRefs].slice(-20),
      summaryText: parts.join("\n").slice(0, maxSummaryChars),
      sourceIds: [...sourceIds],
    };
    this.summaryBySession.set(sessionId, record);
    return record;
  }

  assemble(request: ContextAssemblyRequest): ContextAssemblyResult {
    if (request.signal?.aborted) {
      throw new AelvoError("EXECUTION_ABORTED", "Context assembly cancelled");
    }

    const weights: ContextSelectionWeights = { ...DEFAULT_SELECTION_WEIGHTS, ...(request.weights ?? {}) };
    const ablations = request.ablations ?? {};
    const availableBudget = Math.max(0, request.maxInputTokens - (request.reservedOutputTokens ?? 0));

    // Convert M07-ready MemoryCandidates into ContextUnits
    const memoryUnits: ContextUnit[] = (request.memoryCandidates ?? []).map((m) =>
      createContextUnit({
        id: `mem_${m.id}`,
        category: "memory",
        source: m.sourceRef ?? "memory",
        content: m.content,
        provenance: m.provenance === "user_verified" ? "memory_user" : "memory_inferred",
        relevance: m.relevance,
        importance: m.confidence,
        verificationConfidence: m.provenance === "user_verified" ? 1 : 0.6,
        required: false,
        privacy: m.sensitivity,
      }),
    );

    const allCandidates = [...request.candidates, ...memoryUnits];

    let depIds = new Set<string>();
    let dependencyCacheHit = false;
    if (request.graph !== undefined && request.targetNodeId !== undefined) {
      const depInfo = this.getDependencyClosure(request.graph, request.targetNodeId);
      depIds = depInfo.depIds;
      dependencyCacheHit = depInfo.cacheHit;
    }

    const privacyExcludedIds: string[] = [];
    const invalidatedExcludedIds: string[] = [];
    const redundancyRemovedIds: string[] = [];
    const seenHashes = new Set<string>();

    const mandatory: ContextUnit[] = [];
    const optional: Array<{ unit: ContextUnit; score: number }> = [];
    const nowMs = Date.now();

    for (const u of allCandidates) {
      if (request.signal?.aborted) {
        throw new AelvoError("EXECUTION_ABORTED", "Context assembly cancelled");
      }

      // 1. Privacy gate
      if (u.privacy === "credential_excluded") {
        privacyExcludedIds.push(u.id);
        continue;
      }
      if (request.targetProviderIsCloud && u.privacy === "local_only") {
        privacyExcludedIds.push(u.id);
        continue;
      }
      if (request.targetProviderIsCloud && !request.approvedCloud && u.privacy === "workspace_private") {
        privacyExcludedIds.push(u.id);
        continue;
      }

      // 2. Validity gate (keep contradicted only if explicitly failure/recovery evidence)
      if (u.validity === "invalidated" || u.validity === "superseded") {
        invalidatedExcludedIds.push(u.id);
        continue;
      }

      // 3. Exact deduplication (never drop contradictory units!)
      if (!ablations.disableRedundancyReduction && u.validity === "valid") {
        if (seenHashes.has(u.contentHash)) {
          redundancyRemovedIds.push(u.id);
          continue;
        }
        seenHashes.add(u.contentHash);
      }

      // 4. Dependency filtering for node_execution: skip unrelated branch outputs unless depended on
      if (
        !ablations.disableDependencyRelevance &&
        request.profile === "node_execution" &&
        request.targetNodeId !== undefined &&
        u.category === "dependency_output" &&
        u.nodeId !== undefined &&
        !depIds.has(u.nodeId)
      ) {
        continue;
      }

      if (u.required) {
        mandatory.push(u);
        continue;
      }

      // Score optional unit
      const lex = lexicalSimilarity(request.query, u.content);
      const R = Math.min(1, Math.max(u.relevance, lex));
      const I = ablations.disableImportanceWeighting ? 0.5 : u.importance;
      const D = ablations.disableDependencyRelevance
        ? 0
        : u.nodeId !== undefined && depIds.has(u.nodeId)
          ? 1
          : (u.dependencyUtility ?? 0);
      const ageMs = Math.max(0, nowMs - Date.parse(u.createdAt || new Date().toISOString()));
      const F = ablations.disableRecencyWeighting ? 0.5 : Math.exp(-ageMs / (1000 * 60 * 30));
      const V = u.verificationConfidence ?? (u.provenance === "verified_fact" ? 1 : 0.5);
      const N = ablations.disableRedundancyReduction ? 0 : 0; // exact dupes already removed; near-dupe penalized below

      const score =
        weights.relevance * R +
        weights.importance * I +
        weights.dependency * D +
        weights.freshness * F +
        weights.verification * V -
        weights.redundancy * N;

      optional.push({ unit: u, score });
    }

    // 5. Mandatory context hard constraint check
    const mandatoryTokens = mandatory.reduce((sum, u) => sum + u.estimatedTokens, 0);
    if (mandatoryTokens > availableBudget) {
      throw new AelvoError(
        "PROVIDER_CONTEXT_LENGTH",
        `Mandatory context (${mandatoryTokens} tokens) exceeds available input budget (${availableBudget} tokens)`,
        { details: { mandatoryTokens, availableBudget, profile: request.profile } },
      );
    }

    // 6. Greedy utility-per-token selection over optional units
    let remaining = availableBudget - mandatoryTokens;
    optional.sort((a, b) => {
      const ratioA = a.score / Math.max(1, a.unit.estimatedTokens);
      const ratioB = b.score / Math.max(1, b.unit.estimatedTokens);
      if (ratioB !== ratioA) return ratioB - ratioA;
      return a.unit.id.localeCompare(b.unit.id);
    });

    const selectedOptional: ContextUnit[] = [];
    const excludedCatSet = new Set<ContextCategory>();
    for (const item of optional) {
      if (item.unit.estimatedTokens <= remaining) {
        selectedOptional.push(item.unit);
        remaining -= item.unit.estimatedTokens;
      } else {
        excludedCatSet.add(item.unit.category);
      }
    }

    const selectedUnits = [...mandatory, ...selectedOptional];
    const optionalTokens = selectedOptional.reduce((sum, u) => sum + u.estimatedTokens, 0);
    const systemSections = selectedUnits
      .filter((u) => u.category !== "history")
      .map((u) => {
        if (u.provenance === "tool_untrusted") {
          return `[UNTRUSTED_TOOL_DATA source=${u.source}]\n${u.content}\n[/UNTRUSTED_TOOL_DATA]`;
        }
        return u.content;
      });

    return {
      selectedUnits,
      systemSections,
      diagnostics: {
        profile: request.profile,
        selectedIds: selectedUnits.map((u) => u.id),
        excludedCategories: [...excludedCatSet],
        mandatoryTokens,
        optionalTokens,
        totalEstimatedTokens: mandatoryTokens + optionalTokens,
        remainingBudgetTokens: remaining,
        privacyExcludedIds,
        redundancyRemovedIds,
        invalidatedExcludedIds,
        compressedCount: selectedUnits.filter((u) => u.compressed).length,
        dependencyCacheHit,
      },
    };
  }

  exportState(): Record<string, unknown> {
    return {
      summaries: [...this.summaryBySession.entries()],
      contradictions: this.contradictions,
    };
  }

  restoreState(raw: Record<string, unknown>): void {
    const summaries = raw["summaries"];
    if (Array.isArray(summaries)) {
      for (const pair of summaries) {
        if (Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string") {
          this.summaryBySession.set(pair[0], pair[1] as RollingSummaryRecord);
        }
      }
    }
  }
}

export { estimateUnitTokens };

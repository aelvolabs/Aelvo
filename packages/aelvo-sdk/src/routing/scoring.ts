import { estimateCostFromPricing } from "../accounting/usage-budget.js";
import type { CatalogModelEntry } from "../catalog/metadata.js";
import type { ProviderHealthTracker } from "../resilience/health.js";
import type { RoutingTaskRequirements, RoutingWeights, ScoreBreakdown } from "./types.js";

export const DEFAULT_ROUTING_WEIGHTS: RoutingWeights = {
  quality: 0.35,
  latency: 0.25,
  cost: 0.2,
  resourcePressure: 0.1,
  health: 0.1,
};

function minMaxNormalize(value: number, min: number, max: number): number {
  if (!Number.isFinite(value) || !Number.isFinite(min) || !Number.isFinite(max) || max <= min) {
    return 0.5;
  }
  return Math.min(1, Math.max(0, (value - min) / (max - min)));
}

function compareScored(
  a: { readonly entry: CatalogModelEntry; readonly breakdown: ScoreBreakdown },
  b: { readonly entry: CatalogModelEntry; readonly breakdown: ScoreBreakdown },
): number {
  if (b.breakdown.totalScore !== a.breakdown.totalScore) {
    return b.breakdown.totalScore - a.breakdown.totalScore;
  }
  const pCmp = a.entry.providerId.localeCompare(b.entry.providerId);
  if (pCmp !== 0) return pCmp;
  return a.entry.modelId.localeCompare(b.entry.modelId);
}

interface RawCandidateMetric {
  readonly entry: CatalogModelEntry;
  readonly quality: number | undefined;
  readonly latency: number | undefined;
  readonly cost: number | undefined;
  readonly uncertainCost: boolean;
  readonly resourcePressure: number;
  readonly healthScore: number;
  readonly sampleCount: number;
}

function gatherRawMetrics(
  eligible: readonly CatalogModelEntry[],
  req: RoutingTaskRequirements,
  health: ProviderHealthTracker,
): {
  readonly rawMetrics: RawCandidateMetric[];
  readonly minLat: number;
  readonly maxLat: number;
  readonly minCost: number;
  readonly maxCost: number;
} {
  const estInput = req.estimatedInputTokens ?? 1_000;
  const estOutput = req.maxOutputTokens ?? 256;
  const rawMetrics: RawCandidateMetric[] = new Array(eligible.length);

  let minLat = Infinity;
  let maxLat = -Infinity;
  let minCost = Infinity;
  let maxCost = -Infinity;

  for (let i = 0; i < eligible.length; i++) {
    const entry = eligible[i]!;
    const snap = health.getSnapshot({
      providerId: entry.providerId,
      modelId: entry.modelId,
      endpointOrigin: entry.endpointOrigin,
      ...(req.credentialScope === undefined ? {} : { credentialScope: req.credentialScope }),
      ...(req.workload === undefined ? {} : { workload: req.workload }),
    });
    const rawLatency =
      snap.ewmaLatencyMs !== undefined && Number.isFinite(snap.ewmaLatencyMs)
        ? snap.ewmaLatencyMs +
          (entry.isLocal && entry.localResource?.loaded === false
            ? (entry.localResource.loadingOverheadMs ?? 1_500)
            : 0)
        : undefined;
    if (rawLatency !== undefined) {
      if (rawLatency < minLat) minLat = rawLatency;
      if (rawLatency > maxLat) maxLat = rawLatency;
    }

    const costInfo = estimateCostFromPricing(entry.pricing, {
      inputTokens: estInput,
      outputTokens: estOutput,
    });
    const cost =
      costInfo !== undefined && Number.isFinite(costInfo.cost)
        ? costInfo.cost
        : entry.isLocal
          ? 0
          : undefined;
    if (cost !== undefined) {
      if (cost < minCost) minCost = cost;
      if (cost > maxCost) maxCost = cost;
    }

    const healthScore =
      snap.state === "healthy"
        ? 1 - snap.recentErrorRate
        : snap.state === "degraded"
          ? 0.4 * (1 - snap.recentErrorRate)
          : 0.6;
    const resourcePressure = Math.min(
      1,
      (snap.ewmaQueueDelayMs !== undefined && Number.isFinite(snap.ewmaQueueDelayMs)
        ? Math.min(1, snap.ewmaQueueDelayMs / 2_000)
        : 0) + (entry.isLocal && entry.localResource?.loaded === false ? 0.35 : 0),
    );
    const quality =
      entry.qualityEvidence?.score !== undefined && Number.isFinite(entry.qualityEvidence.score)
        ? entry.qualityEvidence.score
        : undefined;

    rawMetrics[i] = {
      entry,
      quality,
      latency: rawLatency,
      cost,
      uncertainCost: costInfo === undefined,
      resourcePressure,
      healthScore,
      sampleCount: snap.sampleCount,
    };
  }

  return {
    rawMetrics,
    minLat: minLat === Infinity ? 0 : minLat,
    maxLat: maxLat === -Infinity ? 0 : maxLat,
    minCost: minCost === Infinity ? 0 : minCost,
    maxCost: maxCost === -Infinity ? 0 : maxCost,
  };
}

function buildScoreItem(
  m: RawCandidateMetric,
  w: RoutingWeights,
  minLat: number,
  maxLat: number,
  minCost: number,
  maxCost: number,
  preferLocal: boolean,
): { readonly entry: CatalogModelEntry; readonly breakdown: ScoreBreakdown } {
  const qNorm = m.quality ?? 0.5;
  const lNorm = m.latency === undefined ? 0.5 : minMaxNormalize(m.latency, minLat, maxLat);
  const cNorm = m.cost === undefined ? 0.5 : minMaxNormalize(m.cost, minCost, maxCost);
  const rNorm = m.resourcePressure;
  const hNorm = m.healthScore;

  let totalScore =
    w.quality * qNorm -
    w.latency * lNorm -
    w.cost * cNorm -
    w.resourcePressure * rNorm +
    w.health * hNorm;

  if (preferLocal && m.entry.isLocal) {
    totalScore += 0.15;
  }

  const uncertain = m.quality === undefined || m.latency === undefined || m.uncertainCost;

  return {
    entry: m.entry,
    breakdown: {
      providerId: m.entry.providerId,
      modelId: m.entry.modelId,
      totalScore: Number(totalScore.toFixed(6)),
      qualityComponent: Number((w.quality * qNorm).toFixed(6)),
      latencyComponent: Number((-w.latency * lNorm).toFixed(6)),
      costComponent: Number((-w.cost * cNorm).toFixed(6)),
      resourceComponent: Number((-w.resourcePressure * rNorm).toFixed(6)),
      healthComponent: Number((w.health * hNorm).toFixed(6)),
      ...(m.latency === undefined ? {} : { estimatedLatencyMs: m.latency }),
      ...(m.cost === undefined ? {} : { estimatedCost: m.cost }),
      sampleCount: m.sampleCount,
      uncertain,
    },
  };
}

/**
 * Multi-objective O(K log K) full-ranking scorer across eligible candidates.
 */
export function scoreEligibleCandidates(
  eligible: readonly CatalogModelEntry[],
  req: RoutingTaskRequirements,
  health: ProviderHealthTracker,
  weightsInput?: Partial<RoutingWeights>,
): {
  readonly ranked: readonly CatalogModelEntry[];
  readonly scores: readonly ScoreBreakdown[];
} {
  if (eligible.length === 0) {
    return { ranked: [], scores: [] };
  }

  const w: RoutingWeights = {
    quality: weightsInput?.quality ?? DEFAULT_ROUTING_WEIGHTS.quality,
    latency: weightsInput?.latency ?? DEFAULT_ROUTING_WEIGHTS.latency,
    cost: weightsInput?.cost ?? DEFAULT_ROUTING_WEIGHTS.cost,
    resourcePressure: weightsInput?.resourcePressure ?? DEFAULT_ROUTING_WEIGHTS.resourcePressure,
    health: weightsInput?.health ?? DEFAULT_ROUTING_WEIGHTS.health,
  };

  const { rawMetrics, minLat, maxLat, minCost, maxCost } = gatherRawMetrics(eligible, req, health);
  const preferLocal = req.preferLocal === true;
  const scored = rawMetrics.map((m) =>
    buildScoreItem(m, w, minLat, maxLat, minCost, maxCost, preferLocal),
  );
  scored.sort(compareScored);

  return {
    ranked: scored.map((s) => s.entry),
    scores: scored.map((s) => s.breakdown),
  };
}

/**
 * Single-pass O(N) top-1 selection over eligible candidates (avoids O(K log K)
 * sorting while preserving identical scores and deterministic tie-breaking).
 */
export function selectTopEligibleCandidate(
  eligible: readonly CatalogModelEntry[],
  req: RoutingTaskRequirements,
  health: ProviderHealthTracker,
  weightsInput?: Partial<RoutingWeights>,
): { readonly entry: CatalogModelEntry; readonly breakdown: ScoreBreakdown } | undefined {
  if (eligible.length === 0) return undefined;

  const w: RoutingWeights = {
    quality: weightsInput?.quality ?? DEFAULT_ROUTING_WEIGHTS.quality,
    latency: weightsInput?.latency ?? DEFAULT_ROUTING_WEIGHTS.latency,
    cost: weightsInput?.cost ?? DEFAULT_ROUTING_WEIGHTS.cost,
    resourcePressure: weightsInput?.resourcePressure ?? DEFAULT_ROUTING_WEIGHTS.resourcePressure,
    health: weightsInput?.health ?? DEFAULT_ROUTING_WEIGHTS.health,
  };

  const { rawMetrics, minLat, maxLat, minCost, maxCost } = gatherRawMetrics(eligible, req, health);
  const preferLocal = req.preferLocal === true;

  let best = buildScoreItem(rawMetrics[0]!, w, minLat, maxLat, minCost, maxCost, preferLocal);
  for (let i = 1; i < rawMetrics.length; i++) {
    const cur = buildScoreItem(rawMetrics[i]!, w, minLat, maxLat, minCost, maxCost, preferLocal);
    if (compareScored(cur, best) < 0) {
      best = cur;
    }
  }
  return best;
}

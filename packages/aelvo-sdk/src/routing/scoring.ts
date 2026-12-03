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
  if (max <= min) return 0.5;
  return Math.min(1, Math.max(0, (value - min) / (max - min)));
}

/**
 * Multi-objective scoring across eligible candidates:
 * Score(m) = wq*Q(m) - wl*L(m) - wc*C(m) - wr*R(m) + wh*H(m)
 * Missing observations receive neutral 0.5 and are flagged `uncertain: true`;
 * quality scores are never invented for unevaluated models.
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

  const estInput = req.estimatedInputTokens ?? 1_000;
  const estOutput = req.maxOutputTokens ?? 256;

  const rawMetrics = eligible.map((entry) => {
    const snap = health.getSnapshot({
      providerId: entry.providerId,
      modelId: entry.modelId,
      endpointOrigin: entry.endpointOrigin,
      ...(req.workload === undefined ? {} : { workload: req.workload }),
    });
    const latency =
      snap.ewmaLatencyMs !== undefined
        ? snap.ewmaLatencyMs +
          (entry.isLocal && entry.localResource?.loaded === false
            ? (entry.localResource.loadingOverheadMs ?? 1_500)
            : 0)
        : undefined;
    const costInfo = estimateCostFromPricing(entry.pricing, {
      inputTokens: estInput,
      outputTokens: estOutput,
    });
    const healthScore =
      snap.state === "healthy"
        ? 1 - snap.recentErrorRate
        : snap.state === "degraded"
          ? 0.4 * (1 - snap.recentErrorRate)
          : 0.6;
    const resourcePressure =
      (snap.ewmaQueueDelayMs !== undefined ? Math.min(1, snap.ewmaQueueDelayMs / 2_000) : 0) +
      (entry.isLocal && entry.localResource?.loaded === false ? 0.35 : 0);

    return {
      entry,
      quality: entry.qualityEvidence?.score,
      latency,
      cost: entry.isLocal && costInfo === undefined ? 0 : costInfo?.cost,
      resourcePressure: Math.min(1, resourcePressure),
      healthScore,
      sampleCount: snap.sampleCount,
    };
  });

  const observedLatencies = rawMetrics.map((m) => m.latency).filter((x): x is number => x !== undefined);
  const minLat = observedLatencies.length > 0 ? Math.min(...observedLatencies) : 0;
  const maxLat = observedLatencies.length > 0 ? Math.max(...observedLatencies) : 0;

  const observedCosts = rawMetrics.map((m) => m.cost).filter((x): x is number => x !== undefined);
  const minCost = observedCosts.length > 0 ? Math.min(...observedCosts) : 0;
  const maxCost = observedCosts.length > 0 ? Math.max(...observedCosts) : 0;

  const scored = rawMetrics.map((m) => {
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

    if (req.preferLocal === true && m.entry.isLocal) {
      totalScore += 0.15;
    }

    const uncertain = m.quality === undefined || m.latency === undefined || m.cost === undefined;

    const breakdown: ScoreBreakdown = {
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
    };

    return { entry: m.entry, breakdown };
  });

  scored.sort((a, b) => {
    if (b.breakdown.totalScore !== a.breakdown.totalScore) {
      return b.breakdown.totalScore - a.breakdown.totalScore;
    }
    const pCmp = a.entry.providerId.localeCompare(b.entry.providerId);
    if (pCmp !== 0) return pCmp;
    return a.entry.modelId.localeCompare(b.entry.modelId);
  });

  return {
    ranked: scored.map((s) => s.entry),
    scores: scored.map((s) => s.breakdown),
  };
}

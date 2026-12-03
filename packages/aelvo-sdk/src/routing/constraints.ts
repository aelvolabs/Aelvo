import { estimateCostFromPricing, type BudgetManager } from "../accounting/usage-budget.js";
import type { ModelCatalog } from "../catalog/catalog.js";
import type { CatalogModelEntry } from "../catalog/metadata.js";
import type { CircuitBreakerRegistry } from "../resilience/circuit-breaker.js";
import type { ProviderHealthTracker } from "../resilience/health.js";
import {
  getCapabilityDescriptor,
  type ExcludedCandidate,
  type RoutingCapabilityKey,
  type RoutingTaskRequirements,
} from "./types.js";

export interface ConstraintFilterContext {
  readonly catalog: ModelCatalog;
  readonly health: ProviderHealthTracker;
  readonly circuitBreakers: CircuitBreakerRegistry;
  readonly budget?: BudgetManager;
}

function isCapabilitySatisfied(
  entry: CatalogModelEntry,
  key: RoutingCapabilityKey,
  allowExperimental: boolean,
): { readonly ok: boolean; readonly reason?: string } {
  const desc = getCapabilityDescriptor(entry, key);
  if (desc.support === "supported") return { ok: true };
  if (desc.support === "experimental" && allowExperimental) return { ok: true };
  return {
    ok: false,
    reason: `Capability "${key}" is ${desc.support} (${desc.evidence})`,
  };
}

function collectRequiredCapabilities(req: RoutingTaskRequirements): RoutingCapabilityKey[] {
  const keys = new Set<RoutingCapabilityKey>(req.requiredCapabilities ?? []);

  if (req.operation === "generate") keys.add("textGeneration");
  if (req.operation === "stream") keys.add("streaming");
  if (req.operation === "embed") keys.add("embeddings");
  if (req.operation === "realtime" || req.requireNativeRealtime === true) {
    keys.add("realtimeSessions");
  }
  if (req.requireTools === true) keys.add("functionCalling");
  if (req.requireStructuredOutput === true) keys.add("structuredOutputs");

  for (const mod of req.requiredInputModalities ?? []) {
    if (mod === "image") keys.add("imageInput");
    if (mod === "audio") keys.add("audioInput");
    if (mod === "video") keys.add("videoInput");
  }
  for (const mod of req.requiredOutputModalities ?? []) {
    if (mod === "audio") keys.add("audioOutput");
  }

  return [...keys];
}

/**
 * Enforces strict 8-stage hard-constraint filtering BEFORE any scoring:
 * 1. Authorization
 * 2. Privacy & data residency
 * 3. Allowed/excluded providers
 * 4. Required capabilities
 * 5. Context window & output limits
 * 6. Resource availability (health, circuit breaker, local RAM/VRAM)
 * 7. Budget feasibility
 */
export function filterEligibleCandidates(
  candidates: readonly CatalogModelEntry[],
  req: RoutingTaskRequirements,
  ctx: ConstraintFilterContext,
): {
  readonly eligible: readonly CatalogModelEntry[];
  readonly excluded: readonly ExcludedCandidate[];
} {
  const eligible: CatalogModelEntry[] = [];
  const excluded: ExcludedCandidate[] = [];
  const allowExperimental = req.allowExperimental === true;
  const requiredCaps = collectRequiredCapabilities(req);
  const hardware = ctx.catalog.getHardwareProfile();

  const reject = (
    entry: CatalogModelEntry,
    stage: ExcludedCandidate["stage"],
    reason: string,
  ): void => {
    excluded.push({
      providerId: entry.providerId,
      modelId: entry.modelId,
      stage,
      reason,
    });
  };

  for (const entry of candidates) {
    if (req.allowStaleCatalog !== true && ctx.catalog.isModelExpired(entry)) {
      reject(entry, "resource", "Catalog metadata entry is expired");
      continue;
    }

    // 1. Authorization
    const providerEntry = ctx.catalog.getProvider(entry.providerId);
    if (providerEntry?.authRequired === true && providerEntry.authAvailable === false) {
      reject(entry, "authorization", "Provider requires authentication but no credential is available");
      continue;
    }
    const healthScope = {
      providerId: entry.providerId,
      modelId: entry.modelId,
      endpointOrigin: entry.endpointOrigin,
      ...(req.credentialScope === undefined ? {} : { credentialScope: req.credentialScope }),
      ...(req.workload === undefined ? {} : { workload: req.workload }),
    };
    const healthSnap = ctx.health.getSnapshot(healthScope);
    if (healthSnap.state === "auth_blocked") {
      reject(entry, "authorization", "Provider/model is authentication-blocked");
      continue;
    }

    // 2. Privacy & data residency
    const isLocalOnly = req.localOnly === true || req.privacy === "local-only";
    if (isLocalOnly && !entry.isLocal) {
      reject(entry, "privacy", "Local-only policy forbids external/cloud execution");
      continue;
    }
    const needsAudio =
      (req.requiredInputModalities?.includes("audio") ?? false) ||
      (req.requiredOutputModalities?.includes("audio") ?? false) ||
      (req.requiredCapabilities?.includes("audioInput") ?? false) ||
      (req.requiredCapabilities?.includes("audioOutput") ?? false) ||
      req.operation === "realtime";
    if (req.privacy === "no-external-audio" && !entry.isLocal && needsAudio) {
      reject(entry, "privacy", "no-external-audio policy forbids sending audio to non-local provider");
      continue;
    }
    if (
      req.privacy === "approved-cloud-only" &&
      !entry.isLocal &&
      (req.allowedProviders === undefined || !req.allowedProviders.includes(entry.providerId))
    ) {
      reject(entry, "privacy", "approved-cloud-only policy forbids unapproved cloud providers");
      continue;
    }
    if (req.privacy === "specific-provider-only" && (req.allowedProviders === undefined || req.allowedProviders.length === 0)) {
      reject(entry, "privacy", "specific-provider-only policy requires explicit allowedProviders");
      continue;
    }
    if (req.allowedRegions !== undefined && req.allowedRegions.length > 0 && !entry.isLocal) {
      if (entry.region === undefined || !req.allowedRegions.includes(entry.region)) {
        reject(
          entry,
          "privacy",
          `Region "${entry.region ?? "unknown"}" is not in allowedRegions [${req.allowedRegions.join(", ")}]`,
        );
        continue;
      }
    }

    // 3. Allowed / excluded providers
    if (req.allowedProviders !== undefined && !req.allowedProviders.includes(entry.providerId)) {
      reject(entry, "provider_filter", `Provider "${entry.providerId}" is not in allowedProviders`);
      continue;
    }
    if (req.excludedProviders !== undefined && req.excludedProviders.includes(entry.providerId)) {
      reject(entry, "provider_filter", `Provider "${entry.providerId}" is in excludedProviders`);
      continue;
    }

    // 4. Required capability compatibility
    let capFailed = false;
    for (const capKey of requiredCaps) {
      const check = isCapabilitySatisfied(entry, capKey, allowExperimental);
      if (!check.ok) {
        reject(entry, "capability", check.reason!);
        capFailed = true;
        break;
      }
    }
    if (capFailed) continue;

    if (req.minQualityScore !== undefined) {
      if (entry.qualityEvidence === undefined || entry.qualityEvidence.score < req.minQualityScore) {
        reject(
          entry,
          "capability",
          entry.qualityEvidence === undefined
            ? `Model has no quality evidence to satisfy minQualityScore=${req.minQualityScore}`
            : `Quality score ${entry.qualityEvidence.score} < minQualityScore=${req.minQualityScore}`,
        );
        continue;
      }
    }

    // 5. Context-window & output-token requirements
    const estInput = req.estimatedInputTokens ?? 0;
    const estOutput = req.maxOutputTokens ?? 0;
    const limits = entry.capabilities.limits;
    if (estInput > 0 && limits.maxInputTokens !== undefined && estInput > limits.maxInputTokens) {
      reject(
        entry,
        "context_window",
        `Estimated input ${estInput} exceeds maxInputTokens ${limits.maxInputTokens}`,
      );
      continue;
    }
    if (
      estInput + estOutput > 0 &&
      limits.maxContextTokens !== undefined &&
      estInput + estOutput > limits.maxContextTokens
    ) {
      reject(
        entry,
        "context_window",
        `Estimated total ${estInput + estOutput} exceeds maxContextTokens ${limits.maxContextTokens}`,
      );
      continue;
    }
    if (estOutput > 0 && limits.maxOutputTokens !== undefined && estOutput > limits.maxOutputTokens) {
      reject(
        entry,
        "context_window",
        `Requested maxOutputTokens ${estOutput} exceeds limit ${limits.maxOutputTokens}`,
      );
      continue;
    }

    // 6. Resource availability (circuit breaker, health, latency cap, local hardware)
    const cb = ctx.circuitBreakers.get({
      providerId: entry.providerId,
      modelId: entry.modelId,
      endpointOrigin: entry.endpointOrigin,
      ...(entry.region === undefined ? {} : { region: entry.region }),
      ...(req.tenantScope === undefined ? {} : { tenantScope: req.tenantScope }),
      ...(req.credentialScope === undefined ? {} : { credentialScope: req.credentialScope }),
    });
    if (cb.getState() === "open") {
      reject(entry, "resource", "Circuit breaker is open");
      continue;
    }
    if (
      healthSnap.state === "unavailable" ||
      healthSnap.state === "disabled" ||
      healthSnap.state === "quota_blocked" ||
      healthSnap.state === "rate_limited"
    ) {
      reject(entry, "resource", `Health state is "${healthSnap.state}"`);
      continue;
    }
    if (
      req.maxLatencyMs !== undefined &&
      healthSnap.ewmaLatencyMs !== undefined &&
      healthSnap.ewmaLatencyMs > req.maxLatencyMs
    ) {
      reject(
        entry,
        "resource",
        `Observed EWMA latency ${Math.round(healthSnap.ewmaLatencyMs)}ms exceeds maxLatencyMs=${req.maxLatencyMs}ms`,
      );
      continue;
    }
    if (entry.isLocal && hardware !== undefined && entry.localResource !== undefined) {
      const needVram = entry.localResource.sizeVramBytes;
      const availVram = hardware.availableVramBytes ?? hardware.totalVramBytes;
      const availRam = hardware.availableRamBytes ?? hardware.totalRamBytes;
      if (needVram !== undefined && availVram !== undefined && needVram > availVram) {
        // Check if total system RAM can absorb spill if sizeBytes is known, otherwise reject VRAM overflow
        const needRam = entry.localResource.sizeBytes ?? needVram;
        if (availRam === undefined || needRam > availRam) {
          reject(
            entry,
            "resource",
            `Local model requires ${needVram} bytes VRAM (avail VRAM=${availVram}, RAM=${availRam ?? "unknown"})`,
          );
          continue;
        }
      }
    }

    // 7. Budget feasibility
    const estCost = estimateCostFromPricing(entry.pricing, {
      inputTokens: estInput,
      outputTokens: estOutput,
    });
    if (req.maxEstimatedCost !== undefined) {
      if (estCost === undefined) {
        reject(entry, "budget", "Pricing unknown; cannot satisfy maxEstimatedCost constraint");
        continue;
      }
      if (estCost.cost > req.maxEstimatedCost) {
        reject(
          entry,
          "budget",
          `Estimated cost ${estCost.cost.toFixed(6)} exceeds maxEstimatedCost=${req.maxEstimatedCost}`,
        );
        continue;
      }
    }
    if (
      ctx.budget !== undefined &&
      !ctx.budget.canReserve(estCost?.cost, req.strictBudget === true, estCost?.currency)
    ) {
      reject(
        entry,
        "budget",
        estCost === undefined
          ? "Strict budget enabled and model pricing is unknown"
          : estCost.currency !== ctx.budget.currency
            ? `Model pricing currency "${estCost.currency}" mismatches budget currency "${ctx.budget.currency}"`
            : "Aggregate budget insufficient for estimated request cost",
      );
      continue;
    }

    eligible.push(entry);
  }

  return { eligible, excluded };
}

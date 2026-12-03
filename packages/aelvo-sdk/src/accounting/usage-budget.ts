import type { CatalogPricingRate } from "../catalog/metadata.js";
import type { UsageMetadata } from "../contracts/inference.js";
import { ResourceExhaustedError } from "../errors/sdk-error.js";

export type UsageProvenance = "actual" | "estimated" | "unknown";

export interface NormalizedUsageRecord {
  readonly requestId: string;
  readonly attemptId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly operation: string;
  readonly provenance: UsageProvenance;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly reasoningTokens?: number;
  readonly cachedInputTokens?: number;
  readonly audioInputUnits?: number;
  readonly audioOutputUnits?: number;
  readonly embeddingTokens?: number;
  readonly estimatedCost?: number;
  readonly actualCost?: number;
  readonly currency?: string;
  readonly settled: boolean;
  readonly succeeded: boolean;
  readonly recordedAtMs: number;
}

export interface UsageTotals {
  readonly requestCount: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly cachedInputTokens: number;
  readonly audioInputUnits: number;
  readonly audioOutputUnits: number;
  readonly embeddingTokens: number;
  readonly totalCost: number;
  readonly currency?: string;
  readonly unknownUsageCount: number;
}

/**
 * Estimates monetary cost from consumer-supplied dated pricing.
 * Returns `undefined` when pricing is unknown (unknown prices are never treated as free).
 * Note: local accounting cannot guarantee the provider's eventual bill.
 */
export function estimateCostFromPricing(
  pricing: CatalogPricingRate | undefined,
  usage: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly cachedInputTokens?: number;
    readonly audioInputUnits?: number;
    readonly audioOutputUnits?: number;
    readonly embeddingTokens?: number;
  },
): { readonly cost: number; readonly currency: string } | undefined {
  if (pricing === undefined) return undefined;
  const input = usage.inputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  const cached = usage.cachedInputTokens ?? 0;
  const nonCachedInput = Math.max(0, input - cached);

  let cost =
    (nonCachedInput / 1_000_000) * pricing.inputPerMillion +
    (output / 1_000_000) * pricing.outputPerMillion;

  if (cached > 0) {
    const cachedRate = pricing.cachedInputPerMillion ?? pricing.inputPerMillion;
    cost += (cached / 1_000_000) * cachedRate;
  }
  if ((usage.audioInputUnits ?? 0) > 0 && pricing.audioInputPerMillion !== undefined) {
    cost += ((usage.audioInputUnits ?? 0) / 1_000_000) * pricing.audioInputPerMillion;
  }
  if ((usage.audioOutputUnits ?? 0) > 0 && pricing.audioOutputPerMillion !== undefined) {
    cost += ((usage.audioOutputUnits ?? 0) / 1_000_000) * pricing.audioOutputPerMillion;
  }
  if ((usage.embeddingTokens ?? 0) > 0 && pricing.embeddingPerMillion !== undefined) {
    cost += ((usage.embeddingTokens ?? 0) / 1_000_000) * pricing.embeddingPerMillion;
  }

  return { cost, currency: pricing.currency };
}

/**
 * Deduplicates usage by `requestId` so cumulative streaming usage events and
 * retried attempts never double-count tokens or cost, while retaining usage
 * supplied on failed or incomplete requests.
 */
export class UsageLedger {
  private readonly records = new Map<string, NormalizedUsageRecord>();
  private readonly maxRecords: number;

  constructor(maxRecords = 1_000) {
    this.maxRecords = Math.max(10, maxRecords);
  }

  record(entry: NormalizedUsageRecord): void {
    if (!this.records.has(entry.requestId) && this.records.size >= this.maxRecords) {
      const oldestKey = this.records.keys().next().value;
      if (oldestKey !== undefined) this.records.delete(oldestKey);
    }
    this.records.set(entry.requestId, entry);
  }

  recordFromMetadata(params: {
    readonly requestId: string;
    readonly attemptId: string;
    readonly providerId: string;
    readonly modelId: string;
    readonly operation: string;
    readonly usage: UsageMetadata | undefined;
    readonly pricing?: CatalogPricingRate;
    readonly settled: boolean;
    readonly succeeded: boolean;
    readonly nowMs?: number;
  }): NormalizedUsageRecord {
    const u = params.usage;
    const hasActual =
      u !== undefined &&
      (u.inputTokens !== undefined || u.outputTokens !== undefined || u.totalTokens !== undefined);
    const provenance: UsageProvenance = hasActual ? "actual" : "unknown";
    const costInfo = hasActual
      ? estimateCostFromPricing(params.pricing, {
          ...(u?.inputTokens === undefined ? {} : { inputTokens: u.inputTokens }),
          ...(u?.outputTokens === undefined ? {} : { outputTokens: u.outputTokens }),
          ...(u?.cachedInputTokens === undefined ? {} : { cachedInputTokens: u.cachedInputTokens }),
        })
      : undefined;

    const rec: NormalizedUsageRecord = {
      requestId: params.requestId,
      attemptId: params.attemptId,
      providerId: params.providerId,
      modelId: params.modelId,
      operation: params.operation,
      provenance,
      ...(u?.inputTokens === undefined ? {} : { inputTokens: u.inputTokens }),
      ...(u?.outputTokens === undefined ? {} : { outputTokens: u.outputTokens }),
      ...(u?.reasoningTokens === undefined ? {} : { reasoningTokens: u.reasoningTokens }),
      ...(u?.cachedInputTokens === undefined ? {} : { cachedInputTokens: u.cachedInputTokens }),
      ...(costInfo === undefined ? {} : { actualCost: costInfo.cost, currency: costInfo.currency }),
      settled: params.settled,
      succeeded: params.succeeded,
      recordedAtMs: params.nowMs ?? Date.now(),
    };
    this.record(rec);
    return rec;
  }

  getTotals(): UsageTotals {
    let inputTokens = 0;
    let outputTokens = 0;
    let reasoningTokens = 0;
    let cachedInputTokens = 0;
    let audioInputUnits = 0;
    let audioOutputUnits = 0;
    let embeddingTokens = 0;
    let totalCost = 0;
    let currency: string | undefined;
    let unknownUsageCount = 0;

    for (const r of this.records.values()) {
      if (r.provenance === "unknown") unknownUsageCount += 1;
      inputTokens += r.inputTokens ?? 0;
      outputTokens += r.outputTokens ?? 0;
      reasoningTokens += r.reasoningTokens ?? 0;
      cachedInputTokens += r.cachedInputTokens ?? 0;
      audioInputUnits += r.audioInputUnits ?? 0;
      audioOutputUnits += r.audioOutputUnits ?? 0;
      embeddingTokens += r.embeddingTokens ?? 0;
      totalCost += r.actualCost ?? r.estimatedCost ?? 0;
      if (currency === undefined && r.currency !== undefined) currency = r.currency;
    }

    return {
      requestCount: this.records.size,
      inputTokens,
      outputTokens,
      reasoningTokens,
      cachedInputTokens,
      audioInputUnits,
      audioOutputUnits,
      embeddingTokens,
      totalCost,
      ...(currency === undefined ? {} : { currency }),
      unknownUsageCount,
    };
  }
}

export interface BudgetReservation {
  readonly reservedAmount: number;
  reconcile(actualAmount: number | undefined): void;
  release(): void;
}

/**
 * Concurrency-safe aggregate spending budget with atomic reservations and
 * actual-usage reconciliation. Never enables billing or guarantees provider bills.
 */
export class BudgetManager {
  private readonly maxTotalCost: number | undefined;
  private readonly currency: string;
  private committedCost = 0;
  private reservedCost = 0;

  constructor(options: { readonly maxTotalCost?: number; readonly currency?: string } = {}) {
    this.maxTotalCost = options.maxTotalCost;
    this.currency = options.currency ?? "USD";
  }

  getSnapshot(): {
    readonly maxTotalCost: number | undefined;
    readonly committedCost: number;
    readonly reservedCost: number;
    readonly remainingCost: number | undefined;
    readonly currency: string;
  } {
    const used = this.committedCost + this.reservedCost;
    return {
      maxTotalCost: this.maxTotalCost,
      committedCost: this.committedCost,
      reservedCost: this.reservedCost,
      remainingCost:
        this.maxTotalCost === undefined ? undefined : Math.max(0, this.maxTotalCost - used),
      currency: this.currency,
    };
  }

  canReserve(estimatedCost: number | undefined, strictBudget: boolean): boolean {
    if (this.maxTotalCost === undefined) return true;
    if (estimatedCost === undefined) {
      return !strictBudget;
    }
    return this.committedCost + this.reservedCost + estimatedCost <= this.maxTotalCost;
  }

  reserve(estimatedCost: number, providerId?: string): BudgetReservation {
    const amount = Math.max(0, estimatedCost);
    if (
      this.maxTotalCost !== undefined &&
      this.committedCost + this.reservedCost + amount > this.maxTotalCost
    ) {
      throw new ResourceExhaustedError(
        `Configured budget limit (${this.maxTotalCost} ${this.currency}) exceeded`,
        { ...(providerId === undefined ? {} : { providerId }), stage: "request", retryable: false },
      );
    }
    this.reservedCost += amount;
    let settled = false;
    return {
      reservedAmount: amount,
      reconcile: (actualAmount: number | undefined): void => {
        if (settled) return;
        settled = true;
        this.reservedCost = Math.max(0, this.reservedCost - amount);
        this.committedCost += actualAmount !== undefined && Number.isFinite(actualAmount)
          ? Math.max(0, actualAmount)
          : amount;
      },
      release: (): void => {
        if (settled) return;
        settled = true;
        this.reservedCost = Math.max(0, this.reservedCost - amount);
      },
    };
  }
}

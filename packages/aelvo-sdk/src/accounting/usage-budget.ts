import type { CatalogPricingRate } from "../catalog/metadata.js";
import type { UsageMetadata } from "../contracts/inference.js";
import { InvalidRequestError, ResourceExhaustedError } from "../errors/sdk-error.js";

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
  readonly attemptCount: number;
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

const MICRO_SCALE = 1_000_000;

function toMicros(amount: number): number {
  return Math.round(amount * MICRO_SCALE);
}

function fromMicros(micros: number): number {
  return micros / MICRO_SCALE;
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
  const input = Math.max(0, Number.isFinite(usage.inputTokens) ? (usage.inputTokens ?? 0) : 0);
  const output = Math.max(0, Number.isFinite(usage.outputTokens) ? (usage.outputTokens ?? 0) : 0);
  const cached = Math.max(0, Number.isFinite(usage.cachedInputTokens) ? (usage.cachedInputTokens ?? 0) : 0);
  const nonCachedInput = Math.max(0, input - cached);

  let cost =
    (nonCachedInput / 1_000_000) * Math.max(0, pricing.inputPerMillion) +
    (output / 1_000_000) * Math.max(0, pricing.outputPerMillion);

  if (cached > 0) {
    const cachedRate = Math.max(0, pricing.cachedInputPerMillion ?? pricing.inputPerMillion);
    cost += (cached / 1_000_000) * cachedRate;
  }
  const audioIn = Math.max(0, usage.audioInputUnits ?? 0);
  if (audioIn > 0 && pricing.audioInputPerMillion !== undefined) {
    cost += (audioIn / 1_000_000) * Math.max(0, pricing.audioInputPerMillion);
  }
  const audioOut = Math.max(0, usage.audioOutputUnits ?? 0);
  if (audioOut > 0 && pricing.audioOutputPerMillion !== undefined) {
    cost += (audioOut / 1_000_000) * Math.max(0, pricing.audioOutputPerMillion);
  }
  const embedToks = Math.max(0, usage.embeddingTokens ?? 0);
  if (embedToks > 0 && pricing.embeddingPerMillion !== undefined) {
    cost += (embedToks / 1_000_000) * Math.max(0, pricing.embeddingPerMillion);
  }

  return { cost, currency: pricing.currency };
}

/**
 * Deduplicates cumulative usage updates within the same `attemptId` while
 * accumulating across distinct billable attempts (retries/fallbacks) and
 * retaining failed/incomplete attempt usage.
 */
export class UsageLedger {
  private readonly records = new Map<string, NormalizedUsageRecord>();
  private readonly maxRecords: number;

  constructor(maxRecords = 1_000) {
    this.maxRecords = Math.max(10, maxRecords);
  }

  record(entry: NormalizedUsageRecord): void {
    const key = entry.attemptId;
    if (!this.records.has(key) && this.records.size >= this.maxRecords) {
      const oldestKey = this.records.keys().next().value;
      if (oldestKey !== undefined) this.records.delete(oldestKey);
    }
    this.records.set(key, entry);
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
    const hasBillableBreakdown =
      u !== undefined && (u.inputTokens !== undefined || u.outputTokens !== undefined);
    const hasAnyActual =
      u !== undefined && (hasBillableBreakdown || u.totalTokens !== undefined);
    const provenance: UsageProvenance = hasAnyActual ? "actual" : "unknown";
    const costInfo = hasBillableBreakdown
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
    const distinctRequests = new Set<string>();
    let inputTokens = 0;
    let outputTokens = 0;
    let reasoningTokens = 0;
    let cachedInputTokens = 0;
    let audioInputUnits = 0;
    let audioOutputUnits = 0;
    let embeddingTokens = 0;
    let totalCostMicros = 0;
    let currency: string | undefined;
    let unknownUsageCount = 0;

    for (const r of this.records.values()) {
      distinctRequests.add(r.requestId);
      if (r.provenance === "unknown") unknownUsageCount += 1;
      inputTokens += r.inputTokens ?? 0;
      outputTokens += r.outputTokens ?? 0;
      reasoningTokens += r.reasoningTokens ?? 0;
      cachedInputTokens += r.cachedInputTokens ?? 0;
      audioInputUnits += r.audioInputUnits ?? 0;
      audioOutputUnits += r.audioOutputUnits ?? 0;
      embeddingTokens += r.embeddingTokens ?? 0;
      const c = r.actualCost ?? r.estimatedCost;
      if (c !== undefined && (currency === undefined || r.currency === undefined || r.currency === currency)) {
        totalCostMicros += toMicros(c);
        if (currency === undefined && r.currency !== undefined) currency = r.currency;
      }
    }

    return {
      requestCount: distinctRequests.size,
      attemptCount: this.records.size,
      inputTokens,
      outputTokens,
      reasoningTokens,
      cachedInputTokens,
      audioInputUnits,
      audioOutputUnits,
      embeddingTokens,
      totalCost: fromMicros(totalCostMicros),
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
 * Concurrency-safe aggregate spending budget with integer micro-unit precision,
 * currency enforcement, atomic reservations, and actual-usage reconciliation.
 * Never enables billing or guarantees provider bills.
 */
export class BudgetManager {
  private readonly maxTotalMicros: number | undefined;
  readonly currency: string;
  private committedMicros = 0;
  private reservedMicros = 0;

  constructor(options: { readonly maxTotalCost?: number; readonly currency?: string } = {}) {
    if (
      options.maxTotalCost !== undefined &&
      (!Number.isFinite(options.maxTotalCost) || options.maxTotalCost < 0)
    ) {
      throw new InvalidRequestError("BudgetManager maxTotalCost must be a finite non-negative number", {
        stage: "validation",
      });
    }
    this.maxTotalMicros = options.maxTotalCost === undefined ? undefined : toMicros(options.maxTotalCost);
    this.currency = options.currency ?? "USD";
  }

  getSnapshot(): {
    readonly maxTotalCost: number | undefined;
    readonly committedCost: number;
    readonly reservedCost: number;
    readonly remainingCost: number | undefined;
    readonly currency: string;
  } {
    const usedMicros = this.committedMicros + this.reservedMicros;
    return {
      maxTotalCost: this.maxTotalMicros === undefined ? undefined : fromMicros(this.maxTotalMicros),
      committedCost: fromMicros(this.committedMicros),
      reservedCost: fromMicros(this.reservedMicros),
      remainingCost:
        this.maxTotalMicros === undefined
          ? undefined
          : fromMicros(Math.max(0, this.maxTotalMicros - usedMicros)),
      currency: this.currency,
    };
  }

  canReserve(estimatedCost: number | undefined, strictBudget: boolean, currency?: string): boolean {
    if (currency !== undefined && currency !== this.currency) {
      return false;
    }
    if (this.maxTotalMicros === undefined) return true;
    if (estimatedCost === undefined) {
      return !strictBudget;
    }
    if (!Number.isFinite(estimatedCost) || estimatedCost < 0) {
      return false;
    }
    return this.committedMicros + this.reservedMicros + toMicros(estimatedCost) <= this.maxTotalMicros;
  }

  reserve(estimatedCost: number, providerId?: string, currency?: string): BudgetReservation {
    if (currency !== undefined && currency !== this.currency) {
      throw new InvalidRequestError(
        `Budget currency mismatch: expected ${this.currency}, got ${currency}`,
        { ...(providerId === undefined ? {} : { providerId }), stage: "validation" },
      );
    }
    if (!Number.isFinite(estimatedCost) || estimatedCost < 0) {
      throw new InvalidRequestError("Budget reservation amount must be a finite non-negative number", {
        ...(providerId === undefined ? {} : { providerId }),
        stage: "validation",
      });
    }
    const amountMicros = toMicros(estimatedCost);
    if (
      this.maxTotalMicros !== undefined &&
      this.committedMicros + this.reservedMicros + amountMicros > this.maxTotalMicros
    ) {
      throw new ResourceExhaustedError(
        `Configured budget limit (${fromMicros(this.maxTotalMicros)} ${this.currency}) exceeded`,
        { ...(providerId === undefined ? {} : { providerId }), stage: "request", retryable: false },
      );
    }
    this.reservedMicros += amountMicros;
    let settled = false;
    return {
      reservedAmount: fromMicros(amountMicros),
      reconcile: (actualAmount: number | undefined): void => {
        if (settled) return;
        settled = true;
        this.reservedMicros = Math.max(0, this.reservedMicros - amountMicros);
        this.committedMicros +=
          actualAmount !== undefined && Number.isFinite(actualAmount) && actualAmount >= 0
            ? toMicros(actualAmount)
            : amountMicros;
      },
      release: (): void => {
        if (settled) return;
        settled = true;
        this.reservedMicros = Math.max(0, this.reservedMicros - amountMicros);
      },
    };
  }
}

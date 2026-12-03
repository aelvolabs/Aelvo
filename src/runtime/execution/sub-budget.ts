import type { Criticality, ExecutionGraph } from "./graph.js";

export type BudgetTier = "critical_path" | "important" | "optional";

export class BudgetEnvelope {
  readonly tier: BudgetTier;
  readonly allocated: number;
  consumed = 0;
  reserved = 0;

  constructor(tier: BudgetTier, allocated: number) {
    this.tier = tier;
    this.allocated = Math.max(0, allocated);
  }

  get remaining(): number {
    return Math.max(0, this.allocated - this.consumed - this.reserved);
  }

  get exhausted(): boolean {
    return this.remaining <= 0;
  }
}

export interface SubBudgetReservation {
  readonly tier: BudgetTier;
  readonly amount: number;
  reconcile(actualAmount?: number): void;
  release(): void;
}

/**
 * Critical-path-aware sub-budget allocator (adapted and fixed from
 * `archive/runtime_next/plan/allocator.py`).
 *
 * Fixes historical Python defects:
 * 1. Uses `Math.ceil` instead of `int()` truncation so critical-path buffers never under-allocate.
 * 2. Treats any node on the critical path (regardless of criticality) under `critical_path`.
 * 3. Supports atomic pre-dispatch reservations + reconciliation so concurrent branches cannot
 *    oversubscribe parent budgets.
 */
export class SubBudgetAllocator {
  readonly totalBudget: number;
  private readonly criticalPathIds: Set<string>;
  private readonly envelopes: Map<BudgetTier, BudgetEnvelope>;
  private readonly nodeSpecs = new Map<string, { criticality: Criticality; estimatedSteps: number }>();

  constructor(graph: ExecutionGraph, totalBudget = graph.totalBudget) {
    this.totalBudget = Math.max(1, totalBudget);
    this.criticalPathIds = new Set(graph.calculateCriticalPath());
    for (const n of graph.allNodes()) {
      this.nodeSpecs.set(n.id, {
        criticality: n.criticality,
        estimatedSteps: Math.max(1, n.estimatedSteps),
      });
    }
    this.envelopes = this.allocate(graph);
  }

  private allocate(graph: ExecutionGraph): Map<BudgetTier, BudgetEnvelope> {
    let criticalMin = 0;
    let importantMin = 0;
    let optionalMin = 0;

    for (const node of graph.allNodes()) {
      const steps = Math.max(1, node.estimatedSteps);
      if (this.criticalPathIds.has(node.id) || node.criticality === "critical") {
        criticalMin += steps;
      } else if (node.criticality === "important") {
        importantMin += steps;
      } else {
        optionalMin += steps;
      }
    }

    const criticalBudget = Math.min(Math.ceil(criticalMin * 1.2), this.totalBudget);
    let remaining = Math.max(0, this.totalBudget - criticalBudget);

    const importantBudget = Math.min(Math.ceil(importantMin * 1.1), remaining);
    remaining = Math.max(0, remaining - importantBudget);

    const optionalBudget = Math.min(optionalMin, remaining);

    return new Map<BudgetTier, BudgetEnvelope>([
      ["critical_path", new BudgetEnvelope("critical_path", criticalBudget)],
      ["important", new BudgetEnvelope("important", importantBudget)],
      ["optional", new BudgetEnvelope("optional", optionalBudget)],
    ]);
  }

  tierForNode(nodeId: string, criticality: Criticality): BudgetTier {
    if (this.criticalPathIds.has(nodeId) || criticality === "critical") {
      return "critical_path";
    }
    return criticality === "important" ? "important" : "optional";
  }

  canDispatch(nodeId: string, criticality: Criticality, estimatedSteps = 1): boolean {
    const tier = this.tierForNode(nodeId, criticality);
    const env = this.envelopes.get(tier)!;
    if (tier === "critical_path") {
      return !env.exhausted;
    }
    return !env.exhausted && Math.max(1, estimatedSteps) <= env.remaining;
  }

  reserve(nodeId: string, criticality: Criticality, estimatedSteps = 1): SubBudgetReservation | null {
    if (!this.canDispatch(nodeId, criticality, estimatedSteps)) {
      return null;
    }
    const tier = this.tierForNode(nodeId, criticality);
    const env = this.envelopes.get(tier)!;
    const amount = Math.min(Math.max(1, estimatedSteps), env.remaining);
    env.reserved += amount;

    let settled = false;
    return {
      tier,
      amount,
      reconcile: (actualAmount = amount) => {
        if (settled) return;
        settled = true;
        env.reserved = Math.max(0, env.reserved - amount);
        env.consumed += Math.max(0, actualAmount);
      },
      release: () => {
        if (settled) return;
        settled = true;
        env.reserved = Math.max(0, env.reserved - amount);
      },
    };
  }

  skipOptionalBudget(): void {
    const opt = this.envelopes.get("optional");
    if (opt) {
      opt.consumed = opt.allocated;
      opt.reserved = 0;
    }
  }

  snapshot(): Record<BudgetTier, { allocated: number; consumed: number; reserved: number; remaining: number }> {
    const cp = this.envelopes.get("critical_path")!;
    const imp = this.envelopes.get("important")!;
    const opt = this.envelopes.get("optional")!;
    return {
      critical_path: { allocated: cp.allocated, consumed: cp.consumed, reserved: cp.reserved, remaining: cp.remaining },
      important: { allocated: imp.allocated, consumed: imp.consumed, reserved: imp.reserved, remaining: imp.remaining },
      optional: { allocated: opt.allocated, consumed: opt.consumed, reserved: opt.reserved, remaining: opt.remaining },
    };
  }
}

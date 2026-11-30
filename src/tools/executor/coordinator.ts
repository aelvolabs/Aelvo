import { performance } from "node:perf_hooks";
import { resolve } from "node:path";
import { AelvoError } from "../../shared/errors/index.js";
import type { ResourceLockMode } from "../registry/types.js";

export type QueuePriority = "critical" | "high" | "normal" | "low";

const PRIORITY_WEIGHT: Record<QueuePriority, number> = {
  critical: 3,
  high: 2,
  normal: 1,
  low: 0,
};

export interface CoordinatorConfig {
  maxConcurrent?: number;
  maxConcurrentPerTool?: number;
  maxQueueDepth?: number;
  queueTimeoutMs?: number;
  agingMs?: number;
  circuitBreakerThreshold?: number;
  circuitBreakerResetMs?: number;
}

export interface AcquireRequest {
  toolName: string;
  lockMode: ResourceLockMode;
  paths: readonly string[];
  maxConcurrentForTool?: number;
  priority?: QueuePriority | number;
  queueTimeoutMs?: number;
  signal: AbortSignal;
}

export interface ExecutionLease {
  queueWaitMs: number;
  lockWaitMs: number;
  markUnsettled(quarantineResource?: boolean, reason?: string): void;
  release(): void;
}

export interface CoordinatorStats {
  activeCount: number;
  unsettledCount: number;
  queueDepth: number;
  peakActive: number;
  peakQueueDepth: number;
  totalAdmitted: number;
  contentionCount: number;
  queueTimeouts: number;
  queueRejects: number;
  openCircuits: string[];
  quarantinedPaths: string[];
}

interface ActiveLock {
  id: number;
  mode: ResourceLockMode;
  paths: string[];
}

interface Waiter {
  seq: number;
  toolName: string;
  lockMode: ResourceLockMode;
  paths: string[];
  maxConcurrentForTool: number;
  priorityWeight: number;
  enqueuedAt: number;
  signal: AbortSignal;
  timer: ReturnType<typeof setTimeout> | undefined;
  onAbort: (() => void) | undefined;
  resolve: (lease: ExecutionLease) => void;
  reject: (error: Error) => void;
  settled: boolean;
}

interface CircuitState {
  consecutiveFailures: number;
  openedAtMs: number | undefined;
}

/** Normalize paths into sorted, canonical, case-consistent lock keys. */
export function normalizeLockPaths(paths: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const raw of paths) {
    if (raw.trim().length === 0) continue;
    const normalized = resolve(raw).replaceAll("\\", "/").replace(/\/+$/, "");
    unique.add(process.platform === "win32" ? normalized.toLowerCase() : normalized);
  }
  return [...unique].sort();
}

function lockPathsOverlap(left: readonly string[], right: readonly string[]): boolean {
  for (const a of left) {
    for (const b of right) {
      if (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) {
        return true;
      }
    }
  }
  return false;
}

function locksConflict(
  modeA: ResourceLockMode,
  pathsA: readonly string[],
  modeB: ResourceLockMode,
  pathsB: readonly string[],
): boolean {
  if (modeA === "none" || modeB === "none") return false;
  if (modeA === "read" && modeB === "read") return false;
  if (pathsA.length === 0 && pathsB.length === 0) {
    return modeA === "exclusive" || modeB === "exclusive";
  }
  if (modeA === "exclusive" && (pathsA.length === 0 || pathsB.length === 0)) return true;
  if (modeB === "exclusive" && (pathsA.length === 0 || pathsB.length === 0)) return true;
  return lockPathsOverlap(pathsA, pathsB);
}

/**
 * Bounded priority queue, concurrency limiter, deadlock-free read/write resource
 * lock coordinator, and per-tool operational circuit breaker.
 */
export class ToolExecutionCoordinator {
  private readonly maxConcurrent: number;
  private readonly maxConcurrentPerTool: number;
  private readonly maxQueueDepth: number;
  private readonly defaultQueueTimeoutMs: number;
  private readonly agingMs: number;
  private readonly circuitThreshold: number;
  private readonly circuitResetMs: number;

  private seq = 0;
  private nextLockId = 0;
  private activeTotal = 0;
  private unsettledTotal = 0;
  private readonly activeByTool = new Map<string, number>();
  private readonly activeLocks = new Map<number, ActiveLock>();
  private readonly quarantined = new Map<string, { reason: string; since: string }>();
  private readonly waiters: Waiter[] = [];
  private readonly circuits = new Map<string, CircuitState>();

  private peakActive = 0;
  private peakQueueDepth = 0;
  private totalAdmitted = 0;
  private contentionCount = 0;
  private queueTimeouts = 0;
  private queueRejects = 0;

  constructor(config: CoordinatorConfig = {}) {
    this.maxConcurrent = Math.max(1, config.maxConcurrent ?? 8);
    this.maxConcurrentPerTool = Math.max(1, config.maxConcurrentPerTool ?? 4);
    this.maxQueueDepth = Math.max(1, config.maxQueueDepth ?? 64);
    this.defaultQueueTimeoutMs = Math.max(50, config.queueTimeoutMs ?? 30_000);
    this.agingMs = Math.max(5, config.agingMs ?? 150);
    this.circuitThreshold = Math.max(1, config.circuitBreakerThreshold ?? 5);
    this.circuitResetMs = Math.max(1_000, config.circuitBreakerResetMs ?? 30_000);
  }

  /** Reject immediately if a tool's operational circuit breaker is currently open. */
  assertCircuitClosed(toolName: string, nowMs = Date.now()): void {
    const state = this.circuits.get(toolName);
    if (state === undefined || state.openedAtMs === undefined) return;
    if (nowMs - state.openedAtMs < this.circuitResetMs) {
      throw new AelvoError(
        "EXECUTION_FAILED",
        `Tool '${toolName}' circuit breaker is open due to repeated transient failures`,
        { details: { tool: toolName, retryAfterMs: this.circuitResetMs - (nowMs - state.openedAtMs) } },
      );
    }
    // Half-open cooldown elapsed: allow next probe attempt cleanly.
    state.openedAtMs = undefined;
  }

  recordSuccess(toolName: string): void {
    this.circuits.delete(toolName);
  }

  /** Record a transient operational failure (never call on policy denials or bad input). */
  recordTransientFailure(toolName: string, nowMs = Date.now()): boolean {
    const state = this.circuits.get(toolName) ?? { consecutiveFailures: 0, openedAtMs: undefined };
    state.consecutiveFailures += 1;
    let tripped = false;
    if (state.consecutiveFailures >= this.circuitThreshold) {
      state.openedAtMs = nowMs;
      tripped = true;
    }
    this.circuits.set(toolName, state);
    return tripped;
  }

  resetCircuit(toolName?: string): void {
    if (toolName === undefined) {
      this.circuits.clear();
    } else {
      this.circuits.delete(toolName);
    }
  }

  /** Acquire global/tool concurrency slots and sorted canonical resource locks. */
  async acquire(request: AcquireRequest): Promise<ExecutionLease> {
    if (request.signal.aborted) {
      throw new AelvoError("EXECUTION_ABORTED", "Tool cancelled before queue admission", {
        details: { cancellationOutcome: "before_execution" },
      });
    }

    const sortedPaths = normalizeLockPaths(request.paths);
    this.assertNotQuarantined(request.lockMode, sortedPaths);
    const maxForTool = Math.max(1, request.maxConcurrentForTool ?? this.maxConcurrentPerTool);
    const priorityWeight =
      typeof request.priority === "number"
        ? request.priority
        : PRIORITY_WEIGHT[request.priority ?? "normal"];
    const enqueuedAt = performance.now();

    if (
      this.waiters.length === 0 &&
      this.canAdmit(request.toolName, maxForTool, request.lockMode, sortedPaths, Number.MAX_SAFE_INTEGER)
    ) {
      return this.grantLease(request.toolName, request.lockMode, sortedPaths, 0, 0);
    }

    if (this.waiters.length >= this.maxQueueDepth) {
      this.queueRejects += 1;
      throw new AelvoError(
        "TOOL_QUEUE_FULL",
        `Tool execution queue is full (capacity=${this.maxQueueDepth})`,
        { retryable: true, details: { tool: request.toolName, queueDepth: this.waiters.length } },
      );
    }

    this.contentionCount += 1;
    const queueTimeoutMs = Math.max(50, request.queueTimeoutMs ?? this.defaultQueueTimeoutMs);

    return new Promise<ExecutionLease>((resolvePromise, rejectPromise) => {
      const waiter: Waiter = {
        seq: (this.seq += 1),
        toolName: request.toolName,
        lockMode: request.lockMode,
        paths: sortedPaths,
        maxConcurrentForTool: maxForTool,
        priorityWeight,
        enqueuedAt,
        signal: request.signal,
        timer: undefined,
        onAbort: undefined,
        resolve: resolvePromise,
        reject: rejectPromise,
        settled: false,
      };

      const removeWaiter = (): void => {
        if (waiter.timer !== undefined) clearTimeout(waiter.timer);
        if (waiter.onAbort !== undefined) waiter.signal.removeEventListener("abort", waiter.onAbort);
        const idx = this.waiters.indexOf(waiter);
        if (idx >= 0) this.waiters.splice(idx, 1);
      };

      waiter.onAbort = (): void => {
        if (waiter.settled) return;
        waiter.settled = true;
        removeWaiter();
        waiter.reject(
          new AelvoError("EXECUTION_ABORTED", "Tool cancelled while waiting in execution queue", {
            details: { cancellationOutcome: "before_execution" },
          }),
        );
        this.drain();
      };
      waiter.signal.addEventListener("abort", waiter.onAbort, { once: true });

      waiter.timer = setTimeout(() => {
        if (waiter.settled) return;
        waiter.settled = true;
        this.queueTimeouts += 1;
        removeWaiter();
        waiter.reject(
          new AelvoError("EXECUTION_TIMEOUT", `Tool waited longer than ${queueTimeoutMs}ms in execution queue`, {
            retryable: true,
            details: { cancellationOutcome: "before_execution" },
          }),
        );
        this.drain();
      }, queueTimeoutMs);

      this.insertWaiterSorted(waiter);
      if (this.waiters.length > this.peakQueueDepth) {
        this.peakQueueDepth = this.waiters.length;
      }
    });
  }

  private effectivePriority(waiter: Waiter, nowMs: number): number {
    const agedSteps = Math.floor(Math.max(0, nowMs - waiter.enqueuedAt) / this.agingMs);
    return waiter.priorityWeight + Math.min(8, agedSteps);
  }

  private sortWaitersByEffectivePriority(nowMs = performance.now()): void {
    this.waiters.sort((a, b) => {
      const diff = this.effectivePriority(b, nowMs) - this.effectivePriority(a, nowMs);
      return diff !== 0 ? diff : a.seq - b.seq;
    });
  }

  private insertWaiterSorted(waiter: Waiter): void {
    this.waiters.push(waiter);
    this.sortWaitersByEffectivePriority(waiter.enqueuedAt);
  }

  private assertNotQuarantined(lockMode: ResourceLockMode, paths: readonly string[]): void {
    if (lockMode === "none" || this.quarantined.size === 0) return;
    if (this.quarantined.has("*global*")) {
      throw new AelvoError(
        "EXECUTION_FAILED",
        "Execution quarantined after unsettled non-cooperative operation; reconcile before retrying",
        { details: { quarantined: true } },
      );
    }
    const keys = [...this.quarantined.keys()];
    if (lockMode === "exclusive" && paths.length === 0) {
      throw new AelvoError(
        "EXECUTION_FAILED",
        "Exclusive execution blocked because resources are quarantined; reconcile first",
        { details: { quarantined: true, paths: keys } },
      );
    }
    if (paths.length > 0 && lockPathsOverlap(paths, keys)) {
      throw new AelvoError(
        "EXECUTION_FAILED",
        "Target resource is quarantined due to an unsettled uncertain operation; reconcile before continuing",
        { details: { quarantined: true, paths: keys } },
      );
    }
  }

  /** Clear quarantined resource paths only if no active unsettled lock still holds them. */
  reconcile(targetPath?: string): number {
    const targets = targetPath === undefined ? undefined : normalizeLockPaths([targetPath]);
    let cleared = 0;
    for (const key of [...this.quarantined.keys()]) {
      if (targets !== undefined && key !== "*global*" && !lockPathsOverlap(targets, [key])) {
        continue;
      }
      const stillLocked = [...this.activeLocks.values()].some((lock) =>
        key === "*global*" ? lock.mode === "exclusive" : lockPathsOverlap(lock.paths, [key]),
      );
      if (stillLocked) continue;
      this.quarantined.delete(key);
      cleared += 1;
    }
    return cleared;
  }

  private canAdmit(
    toolName: string,
    maxForTool: number,
    lockMode: ResourceLockMode,
    paths: readonly string[],
    waiterIndex: number,
  ): boolean {
    if (this.activeTotal >= this.maxConcurrent) return false;
    if ((this.activeByTool.get(toolName) ?? 0) >= maxForTool) return false;
    for (const active of this.activeLocks.values()) {
      if (locksConflict(lockMode, paths, active.mode, active.paths)) {
        return false;
      }
    }
    // Writer fairness: do not let later low/equal-priority readers jump ahead of a waiting writer on conflicting paths.
    if (lockMode === "read" && waiterIndex > 0) {
      const limit = Math.min(waiterIndex, this.waiters.length);
      for (let i = 0; i < limit; i += 1) {
        const ahead = this.waiters[i];
        if (
          ahead !== undefined &&
          !ahead.settled &&
          (ahead.lockMode === "write" || ahead.lockMode === "exclusive") &&
          locksConflict(lockMode, paths, ahead.lockMode, ahead.paths)
        ) {
          return false;
        }
      }
    }
    return true;
  }

  private grantLease(
    toolName: string,
    lockMode: ResourceLockMode,
    paths: string[],
    queueWaitMs: number,
    lockWaitMs: number,
  ): ExecutionLease {
    this.activeTotal += 1;
    if (this.activeTotal > this.peakActive) this.peakActive = this.activeTotal;
    this.totalAdmitted += 1;
    this.activeByTool.set(toolName, (this.activeByTool.get(toolName) ?? 0) + 1);

    const lockId = (this.nextLockId += 1);
    if (lockMode !== "none") {
      this.activeLocks.set(lockId, { id: lockId, mode: lockMode, paths });
    }

    let released = false;
    let markedUnsettled = false;
    return {
      queueWaitMs,
      lockWaitMs,
      markUnsettled: (quarantineResource = false, reason = "Operation remained active after caller abort/timeout") => {
        if (released) return;
        if (!markedUnsettled) {
          markedUnsettled = true;
          this.unsettledTotal += 1;
        }
        if (quarantineResource) {
          const targets = paths.length > 0 ? paths : lockMode !== "none" ? ["*global*"] : [];
          const since = new Date().toISOString();
          for (const key of targets) {
            this.quarantined.set(key, { reason, since });
          }
        }
      },
      release: () => {
        if (released) return;
        released = true;
        if (markedUnsettled) {
          this.unsettledTotal = Math.max(0, this.unsettledTotal - 1);
        }
        this.activeTotal = Math.max(0, this.activeTotal - 1);
        const currentToolCount = this.activeByTool.get(toolName) ?? 0;
        if (currentToolCount <= 1) {
          this.activeByTool.delete(toolName);
        } else {
          this.activeByTool.set(toolName, currentToolCount - 1);
        }
        this.activeLocks.delete(lockId);
        this.drain();
      },
    };
  }

  private draining = false;
  private drainPending = false;

  private drain(): void {
    if (this.draining) {
      this.drainPending = true;
      return;
    }
    this.draining = true;
    try {
      do {
        this.drainPending = false;
        this.sortWaitersByEffectivePriority(performance.now());
        let i = 0;
        while (i < this.waiters.length) {
          const waiter = this.waiters[i];
          if (waiter === undefined || waiter.settled) {
            this.waiters.splice(i, 1);
            continue;
          }
          if (waiter.signal.aborted) {
            waiter.onAbort?.();
            continue;
          }
          if (!this.canAdmit(waiter.toolName, waiter.maxConcurrentForTool, waiter.lockMode, waiter.paths, i)) {
            i += 1;
            continue;
          }
          this.waiters.splice(i, 1);
          if (waiter.timer !== undefined) clearTimeout(waiter.timer);
          if (waiter.onAbort !== undefined) waiter.signal.removeEventListener("abort", waiter.onAbort);
          waiter.settled = true;
          const waitMs = Math.max(0, Math.round(performance.now() - waiter.enqueuedAt));
          const lockWaitMs = waiter.lockMode === "none" ? 0 : waitMs;
          waiter.resolve(this.grantLease(waiter.toolName, waiter.lockMode, waiter.paths, waitMs, lockWaitMs));
        }
      } while (this.drainPending);
    } finally {
      this.draining = false;
    }
  }

  stats(): CoordinatorStats {
    const now = Date.now();
    const openCircuits: string[] = [];
    for (const [name, st] of this.circuits) {
      if (st.openedAtMs !== undefined && now - st.openedAtMs < this.circuitResetMs) {
        openCircuits.push(name);
      }
    }
    return {
      activeCount: this.activeTotal,
      unsettledCount: this.unsettledTotal,
      queueDepth: this.waiters.length,
      peakActive: this.peakActive,
      peakQueueDepth: this.peakQueueDepth,
      totalAdmitted: this.totalAdmitted,
      contentionCount: this.contentionCount,
      queueTimeouts: this.queueTimeouts,
      queueRejects: this.queueRejects,
      openCircuits,
      quarantinedPaths: [...this.quarantined.keys()],
    };
  }
}

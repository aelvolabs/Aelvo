import { monitorEventLoopDelay } from "node:perf_hooks";
import type { MemoryEngine } from "../memory/memory-engine.js";
import type { Logger } from "../observability/logger.js";
import type { AgentExecutionController } from "../runtime/agent/agent-executor.js";
import { understandObjective } from "../runtime/agent/objective.js";
import { synthesizePlanWithModel } from "../runtime/agent/plan-compiler.js";
import type { RunCoordinator } from "../runtime/coordinator/run-coordinator.js";
import type { EventBus } from "../runtime/events/bus.js";
import type { TaskRunner } from "../runtime/tasks/task-runner.js";
import type { Scheduler } from "../scheduler/index.js";
import type { PolicyService } from "../security/policies/policy.js";
import { newId } from "../shared/ids.js";
import type { ToolRegistry } from "../tools/registry/registry.js";
import type { ObjectiveOccurrence, PersistentObjective } from "./contracts.js";
import type { NotificationService } from "./notifications.js";
import type { ObjectiveManager } from "./objectives.js";
import { computeNextOccurrenceAt, resolveMissedRuns } from "./time.js";
import {
  evaluateConditionPredicate,
  type AuthorizedTriggerEvent,
  type EventTriggerEngine,
} from "./triggers.js";

export type SchedulingPolicyMode = "fifo" | "static_priority" | "deadline_aware" | "adaptive";

export interface ResourceObservation {
  readonly rssBytes: number;
  readonly heapUsedBytes: number;
  readonly eventLoopDelayMs: number;
  readonly activeForegroundRuns: number;
  readonly activeBackgroundRuns: number;
}

export interface ScoredObjective {
  readonly objective: PersistentObjective;
  readonly occurrence: ObjectiveOccurrence;
  readonly score: number;
}

export class PriorityMinHeap<T> {
  private readonly heap: Array<{ key: number; value: T }> = [];

  get size(): number {
    return this.heap.length;
  }

  peek(): { key: number; value: T } | undefined {
    return this.heap[0];
  }

  push(key: number, value: T): void {
    this.heap.push({ key, value });
    this.bubbleUp(this.heap.length - 1);
  }

  pop(): { key: number; value: T } | undefined {
    if (this.heap.length === 0) return undefined;
    const top = this.heap[0]!;
    const last = this.heap.pop()!;
    if (this.heap.length > 0) {
      this.heap[0] = last;
      this.sinkDown(0);
    }
    return top;
  }

  clear(): void {
    this.heap.length = 0;
  }

  private bubbleUp(idx: number): void {
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (this.heap[parent]!.key <= this.heap[idx]!.key) break;
      [this.heap[parent], this.heap[idx]] = [this.heap[idx]!, this.heap[parent]!];
      idx = parent;
    }
  }

  private sinkDown(idx: number): void {
    const n = this.heap.length;
    while (true) {
      let smallest = idx;
      const left = 2 * idx + 1;
      const right = 2 * idx + 2;
      if (left < n && this.heap[left]!.key < this.heap[smallest]!.key) smallest = left;
      if (right < n && this.heap[right]!.key < this.heap[smallest]!.key) smallest = right;
      if (smallest === idx) break;
      [this.heap[smallest], this.heap[idx]] = [this.heap[idx]!, this.heap[smallest]!];
      idx = smallest;
    }
  }
}

export function computeSchedulingPriority(
  obj: PersistentObjective,
  now: Date,
  pressure: number,
  mode: SchedulingPolicyMode = "adaptive",
): number {
  if (mode === "fifo") {
    return -Date.parse(obj.createdAt);
  }
  if (mode === "static_priority") {
    return obj.priority;
  }

  const userPriority = Math.max(0, Math.min(1, obj.priority / 100));
  let urgency = 0.25;
  if (obj.deadlineAt) {
    const remainingMs = Date.parse(obj.deadlineAt) - now.getTime();
    if (remainingMs <= 0) urgency = 1.0;
    else urgency = Math.max(0.1, Math.min(1, 3_600_000 / Math.max(60_000, remainingMs)));
  }

  if (mode === "deadline_aware") {
    return 0.7 * urgency + 0.3 * userPriority;
  }

  const ageHours = Math.max(0, (now.getTime() - Date.parse(obj.updatedAt)) / 3_600_000);
  const aging = Math.min(1, ageHours / 12);
  const criticality = obj.requiresApproval ? 0.5 : 0.75;
  return 0.35 * urgency + 0.30 * userPriority + 0.20 * aging + 0.15 * criticality - 0.15 * pressure;
}

export type DeterministicActionHandler = (ctx: {
  readonly objective: PersistentObjective;
  readonly occurrence: ObjectiveOccurrence;
  readonly now: Date;
}) => Promise<{ readonly handled: boolean; readonly success?: boolean; readonly detail?: string }>;

export interface AutonomousRuntimeDeps {
  readonly objectives: ObjectiveManager;
  readonly triggers: EventTriggerEngine;
  readonly notifications: NotificationService;
  readonly scheduler: Scheduler;
  readonly taskRunner: TaskRunner;
  readonly coordinator: RunCoordinator;
  readonly agent: AgentExecutionController;
  readonly registry: ToolRegistry;
  readonly policy: PolicyService;
  readonly events: EventBus;
  readonly logger: Logger;
  readonly memoryEngine?: MemoryEngine;
  readonly maxConcurrentBackground?: number;
  readonly workerId?: string;
  readonly schedulingPolicy?: SchedulingPolicyMode;
  /**
   * Optional handler for objectives whose work is deterministic (for example a
   * local reminder). It runs instead of a model-driven run. Objectives marked
   * `deterministic` fail closed when no handler is registered.
   */
  readonly deterministicAction?: DeterministicActionHandler;
}

export class AutonomousSchedulerRuntime {
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private enabled = true;
  private activeBackgroundRuns = 0;
  private readonly workerId: string;
  private readonly maxConcurrentBackground: number;
  private readonly policyMode: SchedulingPolicyMode;
  private readonly deadlineHeap = new PriorityMinHeap<string>();
  private readonly loopMonitor = monitorEventLoopDelay({ resolution: 20 });
  private conditionObservations: Record<string, number | string | boolean> = {};
  private lastConsolidationMs = 0;
  private deterministicAction: DeterministicActionHandler | undefined;

  constructor(private readonly deps: AutonomousRuntimeDeps) {
    this.workerId = deps.workerId ?? `autonomy-${process.pid}`;
    this.maxConcurrentBackground = Math.max(1, deps.maxConcurrentBackground ?? 2);
    this.policyMode = deps.schedulingPolicy ?? "adaptive";
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) this.stop();
  }

  /** Register the deterministic action executor after composition. */
  setDeterministicAction(handler: DeterministicActionHandler | undefined): void {
    this.deterministicAction = handler;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  updateConditionObservations(obs: Record<string, number | string | boolean>): void {
    this.conditionObservations = { ...this.conditionObservations, ...obs };
  }

  observeResources(): ResourceObservation {
    const mem = process.memoryUsage();
    return {
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      eventLoopDelayMs: Number((this.loopMonitor.mean / 1_000_000).toFixed(2)) || 0,
      activeForegroundRuns: this.deps.coordinator.activeRuns(),
      activeBackgroundRuns: this.activeBackgroundRuns,
    };
  }

  private resourcePressure(obs: ResourceObservation): number {
    const fgLoad = obs.activeForegroundRuns > 0 ? 0.5 : 0;
    const rssLoad = Math.min(0.5, obs.rssBytes / (1024 * 1024 * 1024));
    return Math.min(1, fgLoad + rssLoad);
  }

  start(): void {
    if (this.running || !this.enabled) return;
    this.running = true;
    try {
      this.loopMonitor.enable();
    } catch {
      // ignore if already enabled
    }
    this.scheduleNextWakeup();
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer.unref();
      this.timer = undefined;
    }
    try {
      this.loopMonitor.disable();
    } catch {
      // ignore
    }
  }

  notifyEvent(event: AuthorizedTriggerEvent): { readonly accepted: boolean; readonly reason?: string } {
    const res = this.deps.triggers.enqueueEvent(event);
    if (res.accepted && this.running) {
      this.scheduleNextWakeup(0);
    }
    return res;
  }

  scheduleNextWakeup(overrideDelayMs?: number): void {
    if (!this.running || !this.enabled) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }

    let delayMs = overrideDelayMs;
    if (delayMs === undefined) {
      this.deadlineHeap.clear();
      const scheduled = this.deps.objectives.listObjectives({
        states: ["scheduled", "eligible"],
        limit: 500,
      });
      const nowMs = Date.now();
      for (const obj of scheduled) {
        if (obj.nextRunAt) {
          this.deadlineHeap.push(Date.parse(obj.nextRunAt), obj.id);
        }
      }
      const next = this.deadlineHeap.peek();
      if (!next) {
        delayMs = 30_000;
      } else {
        delayMs = Math.max(50, Math.min(30_000, next.key - nowMs));
      }
    }

    this.timer = setTimeout(() => {
      void this.tick().finally(() => {
        if (this.running) this.scheduleNextWakeup();
      });
    }, delayMs);
    this.timer.unref();
  }

  async tick(now = new Date()): Promise<{
    readonly scheduledTasksEnqueued: number;
    readonly occurrencesExecuted: number;
    readonly skippedForForeground: number;
  }> {
    if (!this.enabled || this.deps.policy.isEmergencyStopActive()) {
      return { scheduledTasksEnqueued: 0, occurrencesExecuted: 0, skippedForForeground: 0 };
    }

    // 1. Keep existing Scheduler + TaskRunner integrated (no competing scheduler)
    const legacyEnqueued = this.deps.scheduler.tick(now);
    const obs = this.observeResources();
    const effectiveBackgroundSlots =
      obs.activeForegroundRuns > 0
        ? Math.max(0, this.maxConcurrentBackground - obs.activeForegroundRuns)
        : this.maxConcurrentBackground;

    if (effectiveBackgroundSlots === 0) {
      return {
        scheduledTasksEnqueued: legacyEnqueued.length,
        occurrencesExecuted: 0,
        skippedForForeground: 1,
      };
    }

    if (legacyEnqueued.length > 0) {
      await this.deps.taskRunner.runDue(Math.min(2, effectiveBackgroundSlots));
    }

    // 2. Drain authorized event triggers
    const eventMatches = this.deps.triggers.drainMatchingObjectives(this.deps.objectives, now.getTime());
    for (const match of eventMatches) {
      const occ = this.deps.objectives.createOccurrence(
        match.objective.id,
        now.toISOString(),
        `evt:${match.objective.id}:${match.event.eventId}`,
      );
      this.deps.notifications.notify({
        category: "event_triggered",
        objectiveId: match.objective.id,
        dedupKey: `ntf_evt_${match.objective.id}_${match.event.eventId}`,
        title: "Event Triggered Objective",
        body: `Objective "${match.objective.goal}" triggered by ${match.event.eventType}`,
        now,
      });
      if (occ.state === "queued" && match.objective.state === "scheduled") {
        this.deps.objectives.transitionObjective(
          match.objective.id,
          "eligible",
          match.objective.generation,
        );
      }
    }

    // 3. Evaluate due scheduled & conditional objectives
    const candidates = this.deps.objectives.listObjectives({
      states: ["scheduled", "eligible"],
      limit: 500,
    });

    const dueOccurrences: ObjectiveOccurrence[] = [];
    for (const obj of candidates) {
      if (obj.trigger.kind === "condition") {
        if (evaluateConditionPredicate(obj.trigger, this.conditionObservations)) {
          const occ = this.deps.objectives.createOccurrence(
            obj.id,
            now.toISOString(),
            `cond:${obj.id}:${Math.floor(now.getTime() / Math.max(1000, obj.trigger.checkIntervalMs))}`,
          );
          dueOccurrences.push(occ);
        }
        continue;
      }

      if (!obj.nextRunAt) continue;
      const schedDate = new Date(obj.nextRunAt);
      if (schedDate.getTime() > now.getTime()) continue;

      const missed = resolveMissedRuns({
        scheduledAt: schedDate,
        now,
        trigger: obj.trigger,
        timeZone: obj.timeZone,
        policy: obj.missedRunPolicy,
      });

      if (missed.requiresConfirmation) {
        this.deps.objectives.transitionObjective(obj.id, "waiting_for_approval", obj.generation, {
          nextRunAt: missed.nextRunAt ? missed.nextRunAt.toISOString() : null,
        });
        this.deps.notifications.notify({
          category: "approval_required",
          objectiveId: obj.id,
          dedupKey: `confirm_${obj.id}_${obj.nextRunAt}`,
          title: "Missed Schedule Confirmation",
          body: `Missed scheduled run for "${obj.goal}" requires confirmation.`,
          urgency: "high",
          now,
        });
        continue;
      }

      for (const rt of missed.runTimes) {
        dueOccurrences.push(
          this.deps.objectives.createOccurrence(
            obj.id,
            rt.toISOString(),
            `sched:${obj.id}:${rt.toISOString()}`,
          ),
        );
      }

      this.deps.objectives.transitionObjective(obj.id, obj.state, obj.generation, {
        nextRunAt: missed.nextRunAt ? missed.nextRunAt.toISOString() : null,
      });
    }

    // 4. Rank due occurrences by scheduling policy
    const pressure = this.resourcePressure(obs);
    const ranked: ScoredObjective[] = [];
    for (const occ of dueOccurrences) {
      const obj = this.deps.objectives.getObjective(occ.objectiveId);
      if (!obj) continue;
      ranked.push({
        objective: obj,
        occurrence: occ,
        score: computeSchedulingPriority(obj, now, pressure, this.policyMode),
      });
    }
    ranked.sort((a, b) => b.score - a.score);

    // 5. Execute up to effectiveBackgroundSlots
    let executed = 0;
    for (const item of ranked.slice(0, effectiveBackgroundSlots)) {
      const didRun = await this.executeOccurrence(item.objective, item.occurrence, now);
      if (didRun) executed += 1;
    }

    // 6. Optional bounded memory consolidation when idle & foreground-free
    if (
      this.deps.memoryEngine &&
      obs.activeForegroundRuns === 0 &&
      executed === 0 &&
      now.getTime() - this.lastConsolidationMs >= 300_000
    ) {
      this.lastConsolidationMs = now.getTime();
      await this.deps.memoryEngine.consolidate({ maxBatch: 50, now });
    }

    return {
      scheduledTasksEnqueued: legacyEnqueued.length,
      occurrencesExecuted: executed,
      skippedForForeground: 0,
    };
  }

  /**
   * Run a deterministic objective without any model call. Returns `undefined`
   * when the objective is not deterministic so the normal path continues.
   */
  private async executeDeterministic(
    obj: PersistentObjective,
    occ: ObjectiveOccurrence,
    now: Date,
  ): Promise<boolean | undefined> {
    const requiresDeterministic =
      obj.requirements.includes("deterministic") || obj.requirements.includes("no_model");
    const handler = this.deps.deterministicAction ?? this.deterministicAction;
    if (handler === undefined) {
      if (!requiresDeterministic) return undefined;
      this.deps.objectives.failOccurrence(
        occ.id,
        this.workerId,
        occ.leaseEpoch,
        "Deterministic objective executed with no handler registered",
        false,
      );
      this.deps.objectives.transitionObjective(obj.id, "blocked", obj.generation);
      this.deps.notifications.notify({
        category: "objective_blocked",
        objectiveId: obj.id,
        dedupKey: `det_missing_${occ.id}`,
        title: "Objective Blocked",
        body: `Deterministic objective "${obj.goal}" has no registered action handler.`,
        urgency: "high",
        now,
      });
      return false;
    }

    const result = await handler({ objective: obj, occurrence: occ, now });
    if (!result.handled) {
      if (!requiresDeterministic) return undefined;
      this.deps.objectives.failOccurrence(
        occ.id,
        this.workerId,
        occ.leaseEpoch,
        result.detail ?? "Deterministic action was not handled",
        false,
      );
      this.deps.objectives.transitionObjective(obj.id, "blocked", obj.generation);
      return false;
    }

    if (result.success === false) {
      this.deps.objectives.failOccurrence(
        occ.id,
        this.workerId,
        occ.leaseEpoch,
        result.detail ?? "Deterministic action failed",
        false,
      );
      this.deps.objectives.transitionObjective(obj.id, "failed", obj.generation);
      return false;
    }

    this.deps.objectives.completeOccurrence(occ.id, this.workerId, occ.leaseEpoch, {});
    const isRecurring =
      obj.trigger.kind === "interval" ||
      obj.trigger.kind === "calendar" ||
      obj.trigger.kind === "event" ||
      obj.trigger.kind === "condition";
    this.deps.objectives.transitionObjective(
      obj.id,
      isRecurring ? "scheduled" : "completed",
      obj.generation,
      isRecurring
        ? {
            nextRunAt:
              (computeNextOccurrenceAt(obj.trigger, now, obj.timeZone) ?? now).toISOString(),
          }
        : {},
    );
    return true;
  }

  private async executeOccurrence(
    obj: PersistentObjective,
    occ: ObjectiveOccurrence,
    now: Date,
  ): Promise<boolean> {
    if (this.deps.policy.isEmergencyStopActive()) return false;

    const authCheck = this.deps.objectives.validateStandingAuthorization(obj, undefined, now);
    if (!authCheck.allowed) {
      this.deps.objectives.transitionObjective(obj.id, "waiting_for_approval", obj.generation);
      this.deps.notifications.notify({
        category: "approval_required",
        objectiveId: obj.id,
        dedupKey: `auth_${obj.id}_${occ.id}`,
        title: "Authorization Required",
        body: authCheck.reason ?? `Objective "${obj.goal}" requires authorization.`,
        urgency: "high",
        now,
      });
      return false;
    }

    const budgetCheck = this.deps.objectives.hasBudgetRemaining(obj);
    if (!budgetCheck.ok) {
      this.deps.objectives.transitionObjective(obj.id, "blocked", obj.generation);
      this.deps.notifications.notify({
        category: "budget_exhausted",
        objectiveId: obj.id,
        dedupKey: `budget_${obj.id}_${obj.generation}`,
        title: "Objective Budget Exhausted",
        body: budgetCheck.reason ?? `Budget exhausted for "${obj.goal}".`,
        urgency: "high",
        now,
      });
      return false;
    }

    const claimed = this.deps.objectives.claimOccurrence(occ.id, this.workerId, 30_000, now);
    if (!claimed) return false;

    const runningObj = this.deps.objectives.transitionObjective(
      obj.id,
      "running",
      obj.generation,
    );

    const deterministic = await this.executeDeterministic(runningObj, claimed, now);
    if (deterministic !== undefined) return deterministic;

    this.activeBackgroundRuns += 1;

    try {
      const gateway = this.deps.agent.getGateway();
      let tokensUsed = 0;
      let checkpointId: string | undefined;
      let succeeded = false;
      let errorMsg: string | undefined;

      const objectiveSpec = understandObjective(runningObj.goal, {
        tools: this.deps.registry.descriptors(),
      });

      if (
        gateway &&
        gateway.name !== "unconfigured" &&
        (objectiveSpec.recommendedMode === "structured_graph" ||
          objectiveSpec.recommendedMode === "adaptive_replan")
      ) {
        const synthesized = await synthesizePlanWithModel({
          planId: newId("plan"),
          goal: runningObj.goal,
          gateway,
          registry: this.deps.registry,
          budgets: objectiveSpec.budgets,
        });
        if (synthesized.validation.valid) {
          const res = await this.deps.agent.executePlan(synthesized.plan, {
            runId: claimed.id,
            sessionId: runningObj.id,
            origin: "task",
          });
          tokensUsed = Object.values(res.subBudget).reduce((s, t) => s + t.consumed, 0);
          checkpointId = res.checkpointId;
          succeeded = res.graphResult.status === "completed";
          if (!succeeded) errorMsg = `Graph ended with status ${res.graphResult.status}`;
        }
      } else {
        const runRes = await this.deps.coordinator.run(
          { input: runningObj.goal, plan: false },
          {},
          { origin: "task", taskId: claimed.id },
        );
        succeeded = runRes.status === "completed";
        if (runRes.status === "waiting_for_approval") {
          errorMsg = "Waiting for interactive approval";
        } else if (!succeeded) {
          errorMsg = `Run ended with status ${runRes.status}`;
        }
      }

      if (succeeded) {
        this.deps.objectives.completeOccurrence(claimed.id, this.workerId, claimed.leaseEpoch, {
          tokensUsed,
          ...(checkpointId === undefined ? {} : { checkpointId }),
        });
        const nextBudget = {
          ...runningObj.budget,
          usedTokens: runningObj.budget.usedTokens + tokensUsed,
        };
        const nextStanding = runningObj.standingAuth
          ? {
              ...runningObj.standingAuth,
              executionCount: runningObj.standingAuth.executionCount + 1,
            }
          : null;
        const isRecurring =
          runningObj.trigger.kind === "interval" ||
          runningObj.trigger.kind === "calendar" ||
          runningObj.trigger.kind === "event" ||
          runningObj.trigger.kind === "condition";

        this.deps.objectives.transitionObjective(
          runningObj.id,
          isRecurring ? "scheduled" : "completed",
          runningObj.generation,
          {
            budget: nextBudget,
            standingAuth: nextStanding,
            checkpointRef: checkpointId ?? runningObj.checkpointRef,
          },
        );

        this.deps.notifications.notify({
          category: "objective_completed",
          objectiveId: runningObj.id,
          dedupKey: `done_${claimed.id}`,
          title: "Objective Completed",
          body: `Completed "${runningObj.goal}".`,
          now,
        });
      } else {
        this.deps.objectives.failOccurrence(
          claimed.id,
          this.workerId,
          claimed.leaseEpoch,
          errorMsg ?? "Objective failed",
          false,
        );
        this.deps.objectives.transitionObjective(runningObj.id, "failed", runningObj.generation);
        this.deps.notifications.notify({
          category: "objective_failed",
          objectiveId: runningObj.id,
          dedupKey: `fail_${claimed.id}`,
          title: "Objective Failed",
          body: errorMsg ?? `Failed "${runningObj.goal}".`,
          urgency: "high",
          now,
        });
      }
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.deps.objectives.failOccurrence(
        claimed.id,
        this.workerId,
        claimed.leaseEpoch,
        msg,
        true,
      );
      this.deps.objectives.transitionObjective(runningObj.id, "blocked", runningObj.generation);
      this.deps.notifications.notify({
        category: "objective_blocked",
        objectiveId: runningObj.id,
        dedupKey: `blk_${claimed.id}`,
        title: "Objective Blocked",
        body: msg,
        urgency: "high",
        now,
      });
      return false;
    } finally {
      this.activeBackgroundRuns = Math.max(0, this.activeBackgroundRuns - 1);
    }
  }
}

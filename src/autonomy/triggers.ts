import type { PersistentObjective, TriggerConfig } from "./contracts.js";
import type { ObjectiveManager } from "./objectives.js";

export interface AuthorizedTriggerEvent {
  readonly eventId: string;
  readonly eventType: string;
  readonly source: string;
  readonly timestamp?: number;
  readonly payload?: Record<string, unknown>;
}

export interface ProactiveSuggestion {
  readonly id: string;
  readonly objectiveId?: string;
  readonly kind: "deadline_warning" | "blocked_action" | "pending_approval" | "routine_reminder";
  readonly summary: string;
  readonly requiresUserAction: boolean;
}

export function evaluateConditionPredicate(
  condition: Extract<TriggerConfig, { kind: "condition" }>,
  observations: Readonly<Record<string, number | string | boolean>>,
): boolean {
  if (!(condition.metric in observations)) return false;
  const actual = observations[condition.metric]!;
  const threshold = condition.threshold;

  switch (condition.op) {
    case "eq":
      return actual === threshold;
    case "neq":
      return actual !== threshold;
    case "gt":
      return typeof actual === "number" && typeof threshold === "number" && actual > threshold;
    case "gte":
      return typeof actual === "number" && typeof threshold === "number" && actual >= threshold;
    case "lt":
      return typeof actual === "number" && typeof threshold === "number" && actual < threshold;
    case "lte":
      return typeof actual === "number" && typeof threshold === "number" && actual <= threshold;
    default:
      return false;
  }
}

export class EventTriggerEngine {
  private readonly seenEventIds = new Set<string>();
  private readonly seenOrder: string[] = [];
  private readonly lastTriggeredAt = new Map<string, number>();
  private readonly lastDebouncedAt = new Map<string, number>();
  private readonly queue: AuthorizedTriggerEvent[] = [];
  private readonly maxQueueSize: number;

  constructor(options: { readonly maxQueueSize?: number } = {}) {
    this.maxQueueSize = Math.max(8, options.maxQueueSize ?? 128);
  }

  enqueueEvent(event: AuthorizedTriggerEvent): { readonly accepted: boolean; readonly reason?: string } {
    if (this.seenEventIds.has(event.eventId)) {
      return { accepted: false, reason: "duplicate_event" };
    }
    if (this.queue.length >= this.maxQueueSize) {
      return { accepted: false, reason: "event_queue_full" };
    }
    this.seenEventIds.add(event.eventId);
    this.seenOrder.push(event.eventId);
    if (this.seenOrder.length > 2048) {
      const oldest = this.seenOrder.shift()!;
      this.seenEventIds.delete(oldest);
    }
    this.queue.push(event);
    return { accepted: true };
  }

  drainMatchingObjectives(
    objectives: ObjectiveManager,
    nowMs = Date.now(),
  ): Array<{ readonly objective: PersistentObjective; readonly event: AuthorizedTriggerEvent }> {
    const matched: Array<{ readonly objective: PersistentObjective; readonly event: AuthorizedTriggerEvent }> = [];
    const activeEventObjectives = objectives
      .listObjectives({ states: ["scheduled", "eligible"] })
      .filter((o) => o.trigger.kind === "event");

    while (this.queue.length > 0) {
      const ev = this.queue.shift()!;
      for (const obj of activeEventObjectives) {
        if (obj.trigger.kind !== "event") continue;
        if (obj.trigger.eventType !== ev.eventType) continue;
        if (obj.trigger.source && obj.trigger.source !== ev.source) continue;

        const cooldownMs = obj.trigger.cooldownMs ?? 5_000;
        const debounceMs = obj.trigger.debounceMs ?? 500;
        const lastTrig = this.lastTriggeredAt.get(obj.id) ?? 0;
        const lastDeb = this.lastDebouncedAt.get(obj.id) ?? 0;

        if (nowMs - lastTrig < cooldownMs) continue;
        if (nowMs - lastDeb < debounceMs) continue;

        this.lastTriggeredAt.set(obj.id, nowMs);
        this.lastDebouncedAt.set(obj.id, nowMs);
        matched.push({ objective: obj, event: ev });
      }
    }
    return matched;
  }

  queuedCount(): number {
    return this.queue.length;
  }
}

export class ProactiveAdvisor {
  suggest(
    objectives: ObjectiveManager,
    now = new Date(),
  ): ProactiveSuggestion[] {
    const suggestions: ProactiveSuggestion[] = [];
    const all = objectives.listObjectives({
      states: ["scheduled", "eligible", "waiting_for_approval", "blocked"],
      limit: 100,
    });

    for (const obj of all) {
      if (obj.state === "waiting_for_approval") {
        suggestions.push({
          id: `sug_app_${obj.id}`,
          objectiveId: obj.id,
          kind: "pending_approval",
          summary: `Objective "${obj.goal}" is waiting for your approval before execution.`,
          requiresUserAction: true,
        });
      } else if (obj.state === "blocked") {
        suggestions.push({
          id: `sug_blk_${obj.id}`,
          objectiveId: obj.id,
          kind: "blocked_action",
          summary: `Objective "${obj.goal}" is blocked and needs review or reconciliation.`,
          requiresUserAction: true,
        });
      } else if (obj.deadlineAt) {
        const msLeft = Date.parse(obj.deadlineAt) - now.getTime();
        if (msLeft > 0 && msLeft <= 3_600_000) {
          suggestions.push({
            id: `sug_dl_${obj.id}`,
            objectiveId: obj.id,
            kind: "deadline_warning",
            summary: `Deadline approaching within 1 hour for "${obj.goal}".`,
            requiresUserAction: false,
          });
        }
      }
    }
    return suggestions;
  }
}

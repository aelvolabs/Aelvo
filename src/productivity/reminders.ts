import { createHash } from "node:crypto";
import type { NotificationService } from "../autonomy/notifications.js";
import type { ObjectiveManager } from "../autonomy/objectives.js";
import type { ObjectiveOccurrence, PersistentObjective } from "../autonomy/contracts.js";
import { computeNextOccurrenceAt } from "../autonomy/time.js";
import { AelvoError } from "../shared/errors/index.js";
import { newId, nowIso } from "../shared/ids.js";
import type { Db } from "../storage/db.js";
import type { DailyBriefing, PersonalTask } from "./contracts.js";
import type { LocalProductivityAdapter } from "./providers.js";

/**
 * Productivity reminders and briefings are scheduled exclusively through the
 * existing M08 `ObjectiveManager` / `AutonomousSchedulerRuntime`.
 *
 * This module owns no timer. It creates one-time or recurring objectives,
 * records a binding row, and supplies a deterministic action the scheduler can
 * execute without invoking a model. A reminder can therefore never send email,
 * mutate a calendar, or run tools: its only action is to record a notification.
 */

export const REMINDER_ACTION = "productivity.notify_reminder";
export const BRIEFING_ACTION = "productivity.deliver_briefing";

const BINDING_KIND_REMINDER = "reminder";
const BINDING_KIND_BRIEFING = "briefing";
const TERMINAL_STATES = new Set(["completed", "cancelled", "failed", "expired"]);

export interface ReminderBinding {
  readonly bindingId: string;
  readonly kind: "reminder" | "briefing";
  readonly sourceId: string;
  readonly objectiveId: string;
  readonly specHash: string;
  readonly spec: Record<string, unknown>;
  readonly lastDispatchedAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ReminderSyncResult {
  readonly action: "created" | "updated" | "cancelled" | "unchanged" | "skipped";
  readonly objectiveId?: string;
  readonly reason?: string;
}

export interface DeterministicActionResult {
  readonly handled: boolean;
  readonly success?: boolean;
  readonly detail?: string;
}

export interface ProductivityReminderServiceOptions {
  readonly db: Db;
  readonly objectives: ObjectiveManager;
  readonly notifications: NotificationService;
  readonly local: LocalProductivityAdapter;
  /** Injected to avoid a circular dependency on ProductivityService. */
  readonly buildBriefing?: (accountIds: readonly string[]) => Promise<DailyBriefing | undefined>;
  readonly now?: () => Date;
}

export class ProductivityReminderService {
  private readonly now: () => Date;

  constructor(private readonly options: ProductivityReminderServiceOptions) {
    this.now = options.now ?? (() => new Date());
  }

  // ---------------------------------------------------------------- reminders

  /**
   * Create, update, or cancel the schedule for one personal task. Safe to call
   * repeatedly; unchanged reminders are not recreated.
   */
  syncTaskReminder(taskId: string, options: { readonly timeZone?: string } = {}): ReminderSyncResult {
    const task = this.options.local.getTask(taskId);
    if (task === undefined) {
      throw new AelvoError("TOOL_NOT_FOUND", `Personal task '${taskId}' not found`);
    }
    return this.syncTaskRecord(task, options);
  }

  syncTaskRecord(task: PersonalTask, options: { readonly timeZone?: string } = {}): ReminderSyncResult {
    const existing = this.findBinding(BINDING_KIND_REMINDER, task.id);
    const shouldCancel =
      task.reminderAt === undefined ||
      task.status === "completed" ||
      task.status === "cancelled";

    if (shouldCancel) {
      if (existing === undefined) return { action: "unchanged", reason: "No reminder is scheduled" };
      this.cancelBinding(existing);
      return { action: "cancelled", objectiveId: existing.objectiveId };
    }

    const reminderMs = Date.parse(task.reminderAt!);
    if (!Number.isFinite(reminderMs)) {
      throw new AelvoError("TASK_INVALID", `Reminder time for task '${task.id}' is not a valid timestamp`);
    }
    if (reminderMs <= this.now().getTime()) {
      if (existing !== undefined) this.cancelBinding(existing);
      return {
        action: "skipped",
        reason: "Reminder time is in the past; schedule a future reminder explicitly",
      };
    }

    const spec = {
      taskId: task.id,
      title: task.title,
      reminderAt: task.reminderAt,
      ...(task.dueAt === undefined ? {} : { dueAt: task.dueAt }),
      timeZone: options.timeZone ?? "UTC",
    };
    const specHash = hashSpec(spec);

    if (existing !== undefined) {
      const objective = this.options.objectives.getObjective(existing.objectiveId);
      const stillActive = objective !== null && !TERMINAL_STATES.has(objective.state);
      if (stillActive && existing.specHash === specHash) {
        return { action: "unchanged", objectiveId: existing.objectiveId };
      }
      this.cancelBinding(existing);
    }

    const objective = this.options.objectives.createObjective({
      goal: `Reminder: ${task.title}`,
      requirements: ["deterministic", "no_model", "notification_only"],
      successConditions: ["Notification recorded once"],
      initialState: "scheduled",
      priority: Math.max(1, 6 - task.priority) * 10,
      allowedActions: [REMINDER_ACTION],
      requiresApproval: false,
      trigger: { kind: "one_time", runAt: new Date(reminderMs).toISOString() },
      timeZone: options.timeZone ?? "UTC",
      missedRunPolicy: "execute_once",
      budget: {
        maxTokens: 1,
        maxCostUsd: 0.01,
        maxToolCalls: 1,
        maxDurationMs: 5_000,
        maxAttempts: 1,
        maxRecoveryAttempts: 0,
      },
      memoryRefs: [`personal_task:${task.id}`],
    });
    this.insertBinding({
      kind: BINDING_KIND_REMINDER,
      sourceId: task.id,
      objectiveId: objective.id,
      specHash,
      spec,
    });
    return {
      action: existing === undefined ? "created" : "updated",
      objectiveId: objective.id,
    };
  }

  cancelTaskReminder(taskId: string): ReminderSyncResult {
    const existing = this.findBinding(BINDING_KIND_REMINDER, taskId);
    if (existing === undefined) return { action: "unchanged", reason: "No reminder is scheduled" };
    this.cancelBinding(existing);
    return { action: "cancelled", objectiveId: existing.objectiveId };
  }

  // ---------------------------------------------------------------- briefings

  /** Schedule a daily briefing through the M08 calendar trigger. */
  scheduleBriefing(input: {
    readonly accountId?: string;
    readonly hour: number;
    readonly minute: number;
    readonly timeZone?: string;
  }): ReminderSyncResult {
    const hour = Math.trunc(input.hour);
    const minute = Math.trunc(input.minute);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
      throw new AelvoError("TASK_INVALID", "Briefing time must be a valid local hour and minute");
    }
    const accountId = input.accountId ?? "local";
    const existing = this.findBinding(BINDING_KIND_BRIEFING, accountId);
    const spec = { accountId, hour, minute, timeZone: input.timeZone ?? "UTC" };
    const specHash = hashSpec(spec);

    if (existing !== undefined) {
      const objective = this.options.objectives.getObjective(existing.objectiveId);
      if (
        objective !== null &&
        !TERMINAL_STATES.has(objective.state) &&
        existing.specHash === specHash
      ) {
        return { action: "unchanged", objectiveId: existing.objectiveId };
      }
      this.cancelBinding(existing);
    }

    const trigger = { kind: "calendar", hour, minute } as const;
    const timeZone = input.timeZone ?? "UTC";
    const nextRunAt = computeNextOccurrenceAt(trigger, this.now(), timeZone);
    const objective = this.options.objectives.createObjective({
      goal: `Daily briefing for account ${accountId}`,
      requirements: ["deterministic", "no_model"],
      initialState: "scheduled",
      priority: 20,
      allowedActions: [BRIEFING_ACTION],
      requiresApproval: false,
      trigger,
      timeZone,
      ...(nextRunAt === null ? {} : { nextRunAt: nextRunAt.toISOString() }),
      missedRunPolicy: "execute_once",
      budget: {
        maxTokens: 1,
        maxCostUsd: 0.01,
        maxToolCalls: 1,
        maxDurationMs: 15_000,
        maxAttempts: 1,
        maxRecoveryAttempts: 0,
      },
      memoryRefs: [`briefing:${accountId}`],
    });
    this.insertBinding({
      kind: BINDING_KIND_BRIEFING,
      sourceId: accountId,
      objectiveId: objective.id,
      specHash,
      spec,
    });
    return {
      action: existing === undefined ? "created" : "updated",
      objectiveId: objective.id,
    };
  }

  cancelBriefing(accountId = "local"): ReminderSyncResult {
    const existing = this.findBinding(BINDING_KIND_BRIEFING, accountId);
    if (existing === undefined) return { action: "unchanged", reason: "No briefing is scheduled" };
    this.cancelBinding(existing);
    return { action: "cancelled", objectiveId: existing.objectiveId };
  }

  listBindings(): ReminderBinding[] {
    return this.options.db
      .all<Record<string, unknown>>(
        `SELECT * FROM productivity_schedule_bindings ORDER BY created_at ASC`,
      )
      .map((row) => this.mapBinding(row));
  }

  // ------------------------------------------------------------- dispatch

  /**
   * Deterministic action invoked by `AutonomousSchedulerRuntime` after it has
   * claimed an occurrence. Never performs external mutations.
   */
  async handleAction(ctx: {
    readonly objective: PersistentObjective;
    readonly occurrence: ObjectiveOccurrence;
    readonly now: Date;
  }): Promise<DeterministicActionResult> {
    const action = ctx.objective.allowedActions.find(
      (value) => value === REMINDER_ACTION || value === BRIEFING_ACTION,
    );
    if (action === undefined) return { handled: false };

    const binding = this.findBindingByObjective(ctx.objective.id);
    if (binding === undefined) {
      return {
        handled: true,
        success: false,
        detail: "Schedule binding is missing; the objective was cancelled instead of executed",
      };
    }

    if (action === REMINDER_ACTION && binding.kind === BINDING_KIND_REMINDER) {
      const task = this.options.local.getTask(binding.sourceId);
      if (task === undefined || task.status === "completed" || task.status === "cancelled") {
        this.markDispatched(binding.bindingId, ctx.now);
        return { handled: true, success: true, detail: "Task is no longer pending" };
      }
      const due = task.dueAt === undefined ? "" : ` (due ${task.dueAt})`;
      this.options.notifications.notify({
        category: "reminder",
        objectiveId: ctx.objective.id,
        dedupKey: `reminder:${binding.objectiveId}:${binding.specHash}`,
        title: "Reminder",
        body: `${task.title}${due}`,
        urgency: "normal",
        now: ctx.now,
      });
      this.markDispatched(binding.bindingId, ctx.now);
      return { handled: true, success: true, detail: "Reminder notification recorded" };
    }

    if (action === BRIEFING_ACTION && binding.kind === BINDING_KIND_BRIEFING) {
      const accountId = String(binding.spec["accountId"] ?? "local");
      const briefing = await this.options.buildBriefing?.([accountId]);
      const summary =
        briefing?.summary ??
        "Briefing could not be generated; no external account data was retrieved.";
      this.options.notifications.notify({
        category: "briefing",
        objectiveId: ctx.objective.id,
        dedupKey: `briefing:${binding.objectiveId}:${dateKey(ctx.now)}`,
        title: "Daily briefing",
        body: summary,
        urgency: "normal",
        now: ctx.now,
      });
      this.markDispatched(binding.bindingId, ctx.now);
      return { handled: true, success: true, detail: "Briefing notification recorded" };
    }

    return {
      handled: true,
      success: false,
      detail: `Action '${action}' does not match binding kind '${binding.kind}'`,
    };
  }

  // --------------------------------------------------------------- internals

  private findBinding(kind: "reminder" | "briefing", sourceId: string): ReminderBinding | undefined {
    const row = this.options.db.get<Record<string, unknown>>(
      `SELECT * FROM productivity_schedule_bindings WHERE kind = ? AND source_id = ?`,
      [kind, sourceId],
    );
    return row === undefined ? undefined : this.mapBinding(row);
  }

  private findBindingByObjective(objectiveId: string): ReminderBinding | undefined {
    const row = this.options.db.get<Record<string, unknown>>(
      `SELECT * FROM productivity_schedule_bindings WHERE objective_id = ?`,
      [objectiveId],
    );
    return row === undefined ? undefined : this.mapBinding(row);
  }

  private insertBinding(input: {
    readonly kind: "reminder" | "briefing";
    readonly sourceId: string;
    readonly objectiveId: string;
    readonly specHash: string;
    readonly spec: Record<string, unknown>;
  }): void {
    const now = nowIso();
    this.options.db.run(
      `INSERT INTO productivity_schedule_bindings
         (binding_id, kind, source_id, objective_id, spec_hash, spec_json, last_dispatched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      [
        newId("bind"),
        input.kind,
        input.sourceId,
        input.objectiveId,
        input.specHash,
        JSON.stringify(input.spec),
        now,
        now,
      ],
    );
  }

  private markDispatched(bindingId: string, now: Date): void {
    this.options.db.run(
      `UPDATE productivity_schedule_bindings SET last_dispatched_at = ?, updated_at = ? WHERE binding_id = ?`,
      [now.toISOString(), now.toISOString(), bindingId],
    );
  }

  private cancelBinding(binding: ReminderBinding): void {
    const objective = this.options.objectives.getObjective(binding.objectiveId);
    if (objective !== null && !TERMINAL_STATES.has(objective.state)) {
      this.options.objectives.cancelObjective(objective.id);
    }
    this.options.db.run(`DELETE FROM productivity_schedule_bindings WHERE binding_id = ?`, [
      binding.bindingId,
    ]);
  }

  private mapBinding(row: Record<string, unknown>): ReminderBinding {
    return {
      bindingId: String(row["binding_id"]),
      kind: row["kind"] as "reminder" | "briefing",
      sourceId: String(row["source_id"]),
      objectiveId: String(row["objective_id"]),
      specHash: String(row["spec_hash"]),
      spec: JSON.parse(String(row["spec_json"] ?? "{}")) as Record<string, unknown>,
      ...(typeof row["last_dispatched_at"] === "string"
        ? { lastDispatchedAt: row["last_dispatched_at"] }
        : {}),
      createdAt: String(row["created_at"]),
      updatedAt: String(row["updated_at"]),
    };
  }
}

function hashSpec(spec: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify(spec), "utf8").digest("hex").slice(0, 32);
}

function dateKey(now: Date): string {
  return now.toISOString().slice(0, 10);
}

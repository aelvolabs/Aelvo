import { AelvoError } from "../shared/errors/index.js";
import { newId } from "../shared/ids.js";
import type { Db, SqlValue } from "../storage/db.js";
import type {
  MissedRunPolicy,
  ObjectiveBudget,
  ObjectiveOccurrence,
  ObjectiveState,
  PersistentObjective,
  StandingAuthorization,
  TriggerConfig,
} from "./contracts.js";

const OBJECTIVE_TRANSITIONS: Record<ObjectiveState, readonly ObjectiveState[]> = {
  draft: ["scheduled", "eligible", "paused", "cancelled"],
  scheduled: ["eligible", "queued", "running", "paused", "waiting_for_dependency", "waiting_for_approval", "blocked", "cancelled", "expired"],
  eligible: ["queued", "running", "waiting_for_approval", "waiting_for_dependency", "paused", "blocked", "cancelled", "expired"],
  queued: ["running", "eligible", "paused", "waiting_for_approval", "blocked", "cancelled", "expired"],
  running: [
    "completed",
    "partially_completed",
    "failed",
    "recovering",
    "waiting_for_approval",
    "waiting_for_dependency",
    "paused",
    "blocked",
    "scheduled",
    "cancelled",
  ],
  waiting_for_approval: ["eligible", "queued", "paused", "cancelled", "expired", "blocked"],
  waiting_for_dependency: ["eligible", "scheduled", "paused", "blocked", "cancelled", "expired"],
  paused: ["scheduled", "eligible", "cancelled"],
  recovering: ["running", "scheduled", "completed", "partially_completed", "blocked", "failed", "cancelled"],
  completed: ["scheduled", "eligible"],
  partially_completed: ["scheduled", "eligible", "recovering", "cancelled"],
  blocked: ["eligible", "scheduled", "paused", "cancelled"],
  failed: ["scheduled", "eligible", "recovering", "cancelled"],
  cancelled: [],
  expired: [],
};

interface ObjectiveRow {
  id: string;
  owner: string;
  tenant_scope: string;
  workspace_scope: string;
  goal: string;
  requirements_json: string;
  success_conditions_json: string;
  state: ObjectiveState;
  generation: number;
  priority: number;
  authorized_resources_json: string;
  allowed_actions_json: string;
  requires_approval: number;
  trigger_config_json: string;
  time_zone: string;
  missed_run_policy: MissedRunPolicy;
  deadline_at: string | null;
  next_run_at: string | null;
  budget_json: string;
  standing_auth_json: string | null;
  checkpoint_ref: string | null;
  memory_refs_json: string;
  retention_days: number;
  created_at: string;
  updated_at: string;
}

interface OccurrenceRow {
  id: string;
  objective_id: string;
  generation: number;
  scheduled_for: string;
  state: ObjectiveState;
  worker_id: string | null;
  lease_epoch: number;
  lease_expires_at: string | null;
  heartbeat_at: string | null;
  idempotency_key: string | null;
  task_id: string | null;
  checkpoint_id: string | null;
  effect_uncertain: number;
  tokens_used: number;
  cost_usd: number;
  error: string | null;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
}

function toObjective(r: ObjectiveRow): PersistentObjective {
  return {
    id: r.id,
    owner: r.owner,
    tenantScope: r.tenant_scope,
    workspaceScope: r.workspace_scope,
    goal: r.goal,
    requirements: JSON.parse(r.requirements_json) as string[],
    successConditions: JSON.parse(r.success_conditions_json) as string[],
    state: r.state,
    generation: r.generation,
    priority: r.priority,
    authorizedResources: JSON.parse(r.authorized_resources_json) as string[],
    allowedActions: JSON.parse(r.allowed_actions_json) as string[],
    requiresApproval: r.requires_approval === 1,
    trigger: JSON.parse(r.trigger_config_json) as TriggerConfig,
    timeZone: r.time_zone,
    missedRunPolicy: r.missed_run_policy,
    deadlineAt: r.deadline_at,
    nextRunAt: r.next_run_at,
    budget: JSON.parse(r.budget_json) as ObjectiveBudget,
    standingAuth: r.standing_auth_json
      ? (JSON.parse(r.standing_auth_json) as StandingAuthorization)
      : null,
    checkpointRef: r.checkpoint_ref,
    memoryRefs: JSON.parse(r.memory_refs_json) as string[],
    retentionDays: r.retention_days,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function toOccurrence(r: OccurrenceRow): ObjectiveOccurrence {
  return {
    id: r.id,
    objectiveId: r.objective_id,
    generation: r.generation,
    scheduledFor: r.scheduled_for,
    state: r.state,
    workerId: r.worker_id,
    leaseEpoch: r.lease_epoch,
    leaseExpiresAt: r.lease_expires_at,
    heartbeatAt: r.heartbeat_at,
    idempotencyKey: r.idempotency_key,
    taskId: r.task_id,
    checkpointId: r.checkpoint_id,
    effectUncertain: r.effect_uncertain === 1,
    tokensUsed: r.tokens_used,
    costUsd: r.cost_usd,
    error: r.error,
    startedAt: r.started_at,
    completedAt: r.completed_at,
    createdAt: r.created_at,
  };
}

export interface CreateObjectiveInput {
  readonly owner?: string;
  readonly tenantScope?: string;
  readonly workspaceScope?: string;
  readonly goal: string;
  readonly requirements?: readonly string[];
  readonly successConditions?: readonly string[];
  readonly initialState?: ObjectiveState;
  readonly priority?: number;
  readonly authorizedResources?: readonly string[];
  readonly allowedActions?: readonly string[];
  readonly requiresApproval?: boolean;
  readonly trigger: TriggerConfig;
  readonly timeZone?: string;
  readonly missedRunPolicy?: MissedRunPolicy;
  readonly deadlineAt?: string;
  readonly nextRunAt?: string;
  readonly budget?: Partial<ObjectiveBudget>;
  readonly standingAuth?: StandingAuthorization;
  readonly memoryRefs?: readonly string[];
  readonly retentionDays?: number;
}

export class ObjectiveManager {
  constructor(private readonly db: Db) {}

  createObjective(input: CreateObjectiveInput): PersistentObjective {
    const goal = input.goal.trim();
    if (goal.length === 0) {
      throw new AelvoError("TASK_INVALID", "Objective goal must not be empty");
    }

    const id = newId("obj");
    const now = new Date().toISOString();
    const state: ObjectiveState = input.initialState ?? "scheduled";
    const budget: ObjectiveBudget = {
      maxTokens: input.budget?.maxTokens ?? 16_000,
      maxCostUsd: input.budget?.maxCostUsd ?? 0.5,
      maxToolCalls: input.budget?.maxToolCalls ?? 24,
      maxDurationMs: input.budget?.maxDurationMs ?? 60_000,
      maxAttempts: input.budget?.maxAttempts ?? 3,
      maxRecoveryAttempts: input.budget?.maxRecoveryAttempts ?? 2,
      usedTokens: input.budget?.usedTokens ?? 0,
      usedCostUsd: input.budget?.usedCostUsd ?? 0,
      usedToolCalls: input.budget?.usedToolCalls ?? 0,
    };

    const nextRunAt =
      input.nextRunAt ??
      (input.trigger.kind === "one_time" || input.trigger.kind === "delayed"
        ? input.trigger.runAt
        : input.trigger.kind === "interval"
          ? new Date(Date.now() + Math.max(100, input.trigger.everyMs)).toISOString()
          : null);

    this.db.run(
      `INSERT INTO objectives (
         id, owner, tenant_scope, workspace_scope, goal, requirements_json, success_conditions_json,
         state, generation, priority, authorized_resources_json, allowed_actions_json, requires_approval,
         trigger_config_json, time_zone, missed_run_policy, deadline_at, next_run_at,
         budget_json, standing_auth_json, checkpoint_ref, memory_refs_json, retention_days, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
      [
        id,
        input.owner ?? "user",
        input.tenantScope ?? "personal",
        input.workspaceScope ?? "",
        goal,
        JSON.stringify(input.requirements ?? []),
        JSON.stringify(input.successConditions ?? []),
        state,
        Math.max(1, Math.min(100, input.priority ?? 50)),
        JSON.stringify(input.authorizedResources ?? []),
        JSON.stringify(input.allowedActions ?? []),
        input.requiresApproval ? 1 : 0,
        JSON.stringify(input.trigger),
        input.timeZone ?? "UTC",
        input.missedRunPolicy ?? "execute_once",
        input.deadlineAt ?? null,
        nextRunAt,
        JSON.stringify(budget),
        input.standingAuth ? JSON.stringify(input.standingAuth) : null,
        JSON.stringify(input.memoryRefs ?? []),
        Math.max(1, input.retentionDays ?? 90),
        now,
        now,
      ],
    );

    return this.requireObjective(id);
  }

  getObjective(id: string): PersistentObjective | null {
    const row = this.db.get<ObjectiveRow>(`SELECT * FROM objectives WHERE id = ?`, [id]);
    return row ? toObjective(row) : null;
  }

  requireObjective(id: string): PersistentObjective {
    const obj = this.getObjective(id);
    if (!obj) {
      throw new AelvoError("TASK_NOT_FOUND", `Objective ${id} not found`);
    }
    return obj;
  }

  listObjectives(options?: {
    readonly state?: ObjectiveState;
    readonly states?: readonly ObjectiveState[];
    readonly tenantScope?: string;
    readonly limit?: number;
  }): PersistentObjective[] {
    const clauses: string[] = [];
    const params: SqlValue[] = [];
    if (options?.state) {
      clauses.push("state = ?");
      params.push(options.state);
    }
    if (options?.states && options.states.length > 0) {
      clauses.push(`state IN (${options.states.map(() => "?").join(",")})`);
      params.push(...options.states);
    }
    if (options?.tenantScope) {
      clauses.push("tenant_scope = ?");
      params.push(options.tenantScope);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(1000, options?.limit ?? 200));
    const rows = this.db.all<ObjectiveRow>(
      `SELECT * FROM objectives ${where} ORDER BY priority DESC, created_at ASC LIMIT ?`,
      [...params, limit],
    );
    return rows.map(toObjective);
  }

  transitionObjective(
    id: string,
    toState: ObjectiveState,
    expectedGeneration: number,
    updates?: {
      readonly nextRunAt?: string | null;
      readonly checkpointRef?: string | null;
      readonly budget?: ObjectiveBudget;
      readonly standingAuth?: StandingAuthorization | null;
    },
  ): PersistentObjective {
    return this.db.transaction(() => {
      const current = this.requireObjective(id);
      if (current.generation !== expectedGeneration) {
        throw new AelvoError(
          "TASK_TRANSITION_INVALID",
          `Stale objective generation for ${id}: expected ${expectedGeneration}, actual ${current.generation}`,
        );
      }
      const allowed = OBJECTIVE_TRANSITIONS[current.state] ?? [];
      if (toState !== current.state && !allowed.includes(toState)) {
        throw new AelvoError(
          "TASK_TRANSITION_INVALID",
          `Invalid objective transition ${current.state} -> ${toState}`,
        );
      }
      const now = new Date().toISOString();
      const nextGen = current.generation + 1;
      const nextRunAt =
        updates?.nextRunAt !== undefined ? updates.nextRunAt : current.nextRunAt;
      const checkpointRef =
        updates?.checkpointRef !== undefined ? updates.checkpointRef : current.checkpointRef;
      const budget = updates?.budget ?? current.budget;
      const standingAuth =
        updates?.standingAuth !== undefined ? updates.standingAuth : current.standingAuth;

      const res = this.db.run(
        `UPDATE objectives
         SET state = ?, generation = ?, next_run_at = ?, checkpoint_ref = ?,
             budget_json = ?, standing_auth_json = ?, updated_at = ?
         WHERE id = ? AND generation = ?`,
        [
          toState,
          nextGen,
          nextRunAt,
          checkpointRef,
          JSON.stringify(budget),
          standingAuth ? JSON.stringify(standingAuth) : null,
          now,
          id,
          expectedGeneration,
        ],
      );
      if (res.changes === 0) {
        throw new AelvoError("TASK_TRANSITION_INVALID", `Concurrent update conflict on objective ${id}`);
      }
      return this.requireObjective(id);
    });
  }

  pauseObjective(id: string): PersistentObjective {
    const obj = this.requireObjective(id);
    return this.transitionObjective(id, "paused", obj.generation);
  }

  resumeObjective(id: string): PersistentObjective {
    const obj = this.requireObjective(id);
    if (obj.state !== "paused" && obj.state !== "waiting_for_approval" && obj.state !== "blocked") {
      throw new AelvoError("TASK_TRANSITION_INVALID", `Cannot resume objective in state ${obj.state}`);
    }
    return this.transitionObjective(id, "eligible", obj.generation);
  }

  cancelObjective(id: string): PersistentObjective {
    const obj = this.requireObjective(id);
    if (obj.state === "cancelled") return obj;
    return this.transitionObjective(id, "cancelled", obj.generation);
  }

  revokeStandingAuthorization(id: string): PersistentObjective {
    const obj = this.requireObjective(id);
    if (!obj.standingAuth) return obj;
    return this.transitionObjective(id, obj.state, obj.generation, {
      standingAuth: { ...obj.standingAuth, revoked: true },
    });
  }

  validateStandingAuthorization(
    obj: PersistentObjective,
    operation?: string,
    now = new Date(),
  ): { readonly allowed: boolean; readonly reason?: string } {
    if (!obj.standingAuth) {
      if (obj.requiresApproval) {
        return { allowed: false, reason: "Objective requires explicit per-run approval" };
      }
      return { allowed: true };
    }
    const auth = obj.standingAuth;
    if (auth.revoked) return { allowed: false, reason: "Standing authorization was revoked" };
    if (auth.requirePerOccurrenceConfirm) {
      return { allowed: false, reason: "Standing authorization requires per-occurrence confirmation" };
    }
    if (now.toISOString() > auth.expiresAt) {
      return { allowed: false, reason: "Standing authorization expired" };
    }
    if (auth.windowStart && now.toISOString() < auth.windowStart) {
      return { allowed: false, reason: "Outside authorized start time window" };
    }
    if (auth.windowEnd && now.toISOString() > auth.windowEnd) {
      return { allowed: false, reason: "Outside authorized end time window" };
    }
    if (auth.executionCount >= auth.maxExecutions) {
      return { allowed: false, reason: "Standing authorization maxExecutions reached" };
    }
    if (
      operation &&
      auth.permittedOperations.length > 0 &&
      !auth.permittedOperations.includes(operation) &&
      !auth.permittedOperations.includes("*")
    ) {
      return { allowed: false, reason: `Operation ${operation} not in standing authorization` };
    }
    return { allowed: true };
  }

  hasBudgetRemaining(obj: PersistentObjective): { readonly ok: boolean; readonly reason?: string } {
    const b = obj.budget;
    if (b.usedTokens >= b.maxTokens) return { ok: false, reason: "Token budget exhausted" };
    if (b.usedCostUsd >= b.maxCostUsd) return { ok: false, reason: "Cost budget exhausted" };
    if (b.usedToolCalls >= b.maxToolCalls) return { ok: false, reason: "Tool-call budget exhausted" };
    return { ok: true };
  }

  createOccurrence(
    objectiveId: string,
    scheduledFor: string,
    idempotencyKey?: string,
  ): ObjectiveOccurrence {
    return this.db.transaction(() => {
      if (idempotencyKey) {
        const existing = this.db.get<OccurrenceRow>(
          `SELECT * FROM objective_occurrences WHERE idempotency_key = ?`,
          [idempotencyKey],
        );
        if (existing) return toOccurrence(existing);
      }
      const obj = this.requireObjective(objectiveId);
      const id = newId("occ");
      const now = new Date().toISOString();
      this.db.run(
        `INSERT INTO objective_occurrences (
           id, objective_id, generation, scheduled_for, state, worker_id, lease_epoch,
           lease_expires_at, heartbeat_at, idempotency_key, task_id, checkpoint_id,
           effect_uncertain, tokens_used, cost_usd, error, started_at, completed_at, created_at
         ) VALUES (?, ?, ?, ?, 'queued', NULL, 0, NULL, NULL, ?, NULL, NULL, 0, 0, 0, NULL, NULL, NULL, ?)`,
        [id, objectiveId, obj.generation, scheduledFor, idempotencyKey ?? null, now],
      );
      return toOccurrence(
        this.db.get<OccurrenceRow>(`SELECT * FROM objective_occurrences WHERE id = ?`, [id])!,
      );
    });
  }

  claimOccurrence(
    occurrenceId: string,
    workerId: string,
    leaseMs = 30_000,
    now = new Date(),
  ): ObjectiveOccurrence | null {
    return this.db.transaction(() => {
      const row = this.db.get<OccurrenceRow>(
        `SELECT * FROM objective_occurrences WHERE id = ?`,
        [occurrenceId],
      );
      if (!row) return null;
      if (row.state !== "queued" && row.state !== "eligible" && row.state !== "scheduled") {
        return null;
      }
      const nowIso = now.toISOString();
      const leaseExpires = new Date(now.getTime() + Math.max(1000, leaseMs)).toISOString();
      const nextEpoch = row.lease_epoch + 1;
      const res = this.db.run(
        `UPDATE objective_occurrences
         SET state = 'running', worker_id = ?, lease_epoch = ?, lease_expires_at = ?,
             heartbeat_at = ?, effect_uncertain = 1, started_at = COALESCE(started_at, ?)
         WHERE id = ? AND lease_epoch = ? AND state IN ('queued','eligible','scheduled')`,
        [workerId, nextEpoch, leaseExpires, nowIso, nowIso, occurrenceId, row.lease_epoch],
      );
      if (res.changes === 0) return null;
      return toOccurrence(
        this.db.get<OccurrenceRow>(`SELECT * FROM objective_occurrences WHERE id = ?`, [occurrenceId])!,
      );
    });
  }

  heartbeatOccurrence(
    occurrenceId: string,
    workerId: string,
    leaseEpoch: number,
    leaseMs = 30_000,
    now = new Date(),
  ): boolean {
    const leaseExpires = new Date(now.getTime() + Math.max(1000, leaseMs)).toISOString();
    const res = this.db.run(
      `UPDATE objective_occurrences
       SET heartbeat_at = ?, lease_expires_at = ?
       WHERE id = ? AND worker_id = ? AND lease_epoch = ? AND state = 'running'`,
      [now.toISOString(), leaseExpires, occurrenceId, workerId, leaseEpoch],
    );
    return res.changes > 0;
  }

  completeOccurrence(
    occurrenceId: string,
    workerId: string,
    leaseEpoch: number,
    usage: { readonly tokensUsed?: number; readonly costUsd?: number; readonly checkpointId?: string } = {},
  ): ObjectiveOccurrence | null {
    return this.db.transaction(() => {
      const nowIso = new Date().toISOString();
      const res = this.db.run(
        `UPDATE objective_occurrences
         SET state = 'completed', effect_uncertain = 0, tokens_used = ?, cost_usd = ?,
             checkpoint_id = COALESCE(?, checkpoint_id), completed_at = ?
         WHERE id = ? AND worker_id = ? AND lease_epoch = ? AND state = 'running'`,
        [
          usage.tokensUsed ?? 0,
          usage.costUsd ?? 0,
          usage.checkpointId ?? null,
          nowIso,
          occurrenceId,
          workerId,
          leaseEpoch,
        ],
      );
      if (res.changes === 0) return null;
      return toOccurrence(
        this.db.get<OccurrenceRow>(`SELECT * FROM objective_occurrences WHERE id = ?`, [occurrenceId])!,
      );
    });
  }

  failOccurrence(
    occurrenceId: string,
    workerId: string,
    leaseEpoch: number,
    error: string,
    effectUncertain = false,
  ): ObjectiveOccurrence | null {
    return this.db.transaction(() => {
      const state: ObjectiveState = effectUncertain ? "blocked" : "failed";
      const res = this.db.run(
        `UPDATE objective_occurrences
         SET state = ?, error = ?, effect_uncertain = ?
         WHERE id = ? AND worker_id = ? AND lease_epoch = ? AND state = 'running'`,
        [state, error, effectUncertain ? 1 : 0, occurrenceId, workerId, leaseEpoch],
      );
      if (res.changes === 0) return null;
      return toOccurrence(
        this.db.get<OccurrenceRow>(`SELECT * FROM objective_occurrences WHERE id = ?`, [occurrenceId])!,
      );
    });
  }

  listOccurrences(objectiveId: string, limit = 50): ObjectiveOccurrence[] {
    return this.db
      .all<OccurrenceRow>(
        `SELECT * FROM objective_occurrences WHERE objective_id = ? ORDER BY created_at DESC LIMIT ?`,
        [objectiveId, limit],
      )
      .map(toOccurrence);
  }

  recoverInterruptedOccurrences(): {
    readonly blockedUncertain: number;
    readonly requeuedSafe: number;
  } {
    return this.db.transaction(() => {
      const running = this.db.all<OccurrenceRow>(
        `SELECT * FROM objective_occurrences WHERE state = 'running'`,
      );
      let blockedUncertain = 0;
      let requeuedSafe = 0;
      for (const row of running) {
        if (row.effect_uncertain === 1) {
          this.db.run(
            `UPDATE objective_occurrences SET state = 'blocked', error = 'Interrupted with uncertain side effect; requires verification' WHERE id = ?`,
            [row.id],
          );
          blockedUncertain += 1;
        } else {
          this.db.run(
            `UPDATE objective_occurrences SET state = 'queued', worker_id = NULL WHERE id = ?`,
            [row.id],
          );
          requeuedSafe += 1;
        }
      }
      return { blockedUncertain, requeuedSafe };
    });
  }
}

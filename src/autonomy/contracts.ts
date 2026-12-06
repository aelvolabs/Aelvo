export type ObjectiveState =
  | "draft"
  | "scheduled"
  | "eligible"
  | "queued"
  | "running"
  | "waiting_for_approval"
  | "waiting_for_dependency"
  | "paused"
  | "recovering"
  | "completed"
  | "partially_completed"
  | "blocked"
  | "failed"
  | "cancelled"
  | "expired";

export type MissedRunPolicy =
  | "skip"
  | "execute_once"
  | "bounded_catchup"
  | "require_confirmation";

export type TriggerConfig =
  | { readonly kind: "one_time"; readonly runAt: string }
  | { readonly kind: "delayed"; readonly delayMs: number; readonly runAt: string }
  | { readonly kind: "interval"; readonly everyMs: number; readonly maxOccurrences?: number }
  | {
      readonly kind: "calendar";
      readonly hour: number;
      readonly minute: number;
      readonly daysOfWeek?: readonly number[];
      readonly maxOccurrences?: number;
    }
  | {
      readonly kind: "event";
      readonly eventType: string;
      readonly source?: string;
      readonly debounceMs?: number;
      readonly cooldownMs?: number;
    }
  | {
      readonly kind: "condition";
      readonly metric: string;
      readonly op: "gt" | "gte" | "lt" | "lte" | "eq" | "neq";
      readonly threshold: number | string | boolean;
      readonly checkIntervalMs: number;
    };

export interface ObjectiveBudget {
  readonly maxTokens: number;
  readonly maxCostUsd: number;
  readonly maxToolCalls: number;
  readonly maxDurationMs: number;
  readonly maxAttempts: number;
  readonly maxRecoveryAttempts: number;
  readonly usedTokens: number;
  readonly usedCostUsd: number;
  readonly usedToolCalls: number;
}

export interface StandingAuthorization {
  readonly permittedOperations: readonly string[];
  readonly approvedScope: string;
  readonly allowedDestinations: readonly string[];
  readonly windowStart?: string;
  readonly windowEnd?: string;
  readonly maxExecutions: number;
  readonly executionCount: number;
  readonly expiresAt: string;
  readonly revoked: boolean;
  readonly requirePerOccurrenceConfirm: boolean;
}

export interface PersistentObjective {
  readonly id: string;
  readonly owner: string;
  readonly tenantScope: string;
  readonly workspaceScope: string;
  readonly goal: string;
  readonly requirements: readonly string[];
  readonly successConditions: readonly string[];
  readonly state: ObjectiveState;
  readonly generation: number;
  readonly priority: number;
  readonly authorizedResources: readonly string[];
  readonly allowedActions: readonly string[];
  readonly requiresApproval: boolean;
  readonly trigger: TriggerConfig;
  readonly timeZone: string;
  readonly missedRunPolicy: MissedRunPolicy;
  readonly deadlineAt: string | null;
  readonly nextRunAt: string | null;
  readonly budget: ObjectiveBudget;
  readonly standingAuth: StandingAuthorization | null;
  readonly checkpointRef: string | null;
  readonly memoryRefs: readonly string[];
  readonly retentionDays: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ObjectiveOccurrence {
  readonly id: string;
  readonly objectiveId: string;
  readonly generation: number;
  readonly scheduledFor: string;
  readonly state: ObjectiveState;
  readonly workerId: string | null;
  readonly leaseEpoch: number;
  readonly leaseExpiresAt: string | null;
  readonly heartbeatAt: string | null;
  readonly idempotencyKey: string | null;
  readonly taskId: string | null;
  readonly checkpointId: string | null;
  readonly effectUncertain: boolean;
  readonly tokensUsed: number;
  readonly costUsd: number;
  readonly error: string | null;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly createdAt: string;
}

export type NotificationCategory =
  | "objective_completed"
  | "objective_failed"
  | "approval_required"
  | "deadline_approaching"
  | "budget_exhausted"
  | "objective_blocked"
  | "event_triggered"
  | "condition_changed"
  | "reminder"
  | "briefing";

export interface NotificationRecord {
  readonly id: string;
  readonly category: NotificationCategory;
  readonly objectiveId: string | null;
  readonly dedupKey: string | null;
  readonly title: string;
  readonly body: string;
  readonly urgency: "low" | "normal" | "high" | "critical";
  readonly delivered: boolean;
  readonly acknowledged: boolean;
  readonly createdAt: string;
}

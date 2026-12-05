import type { DailyBriefing } from "./contracts.js";

export type ProductivityRecommendationKind =
  | "deadline_warning"
  | "scheduling_conflict"
  | "reply_needed"
  | "task_blocked";

export interface ProductivityRecommendation {
  readonly id: string;
  readonly dedupeKey: string;
  readonly kind: ProductivityRecommendationKind;
  readonly summary: string;
  readonly score: number;
  readonly requiresUserAction: true;
  readonly evidence: {
    readonly source: "calendar" | "email" | "task";
    readonly ids: readonly string[];
  };
}

/**
 * Derives explainable, deduplicated recommendations from an already-built
 * briefing. Recommendations never authorize or perform external actions.
 */
export function deriveProductivityRecommendations(
  briefing: DailyBriefing,
  options: { readonly nowIso?: string; readonly maxRecommendations?: number } = {},
): ProductivityRecommendation[] {
  const nowMs = options.nowIso ? Date.parse(options.nowIso) : Date.now();
  const max = Math.max(1, Math.min(20, options.maxRecommendations ?? 10));
  const recommendations: ProductivityRecommendation[] = [];

  for (const { task, score } of briefing.topTasks) {
    if (task.status !== "pending" && task.status !== "in_progress") continue;
    if (!task.dueAt) continue;
    const dueMs = Date.parse(task.dueAt);
    if (!Number.isFinite(dueMs)) continue;
    const hoursLeft = (dueMs - nowMs) / 3_600_000;
    if (hoursLeft < 0 || hoursLeft > 48) continue;
    recommendations.push({
      id: `rec_deadline_${task.id}`,
      dedupeKey: `deadline:${task.accountId}:${task.id}:${task.dueAt}`,
      kind: "deadline_warning",
      summary: `Task '${task.title}' is due ${task.dueAt}`,
      score: Number(
        (0.6 * (1 - Math.min(1, Math.max(0, hoursLeft) / 48)) + 0.4 * Math.min(1, score)).toFixed(4),
      ),
      requiresUserAction: true,
      evidence: { source: "task", ids: [task.id] },
    });
  }

  const events = [...briefing.upcomingEvents]
    .filter((event) => event.status !== "cancelled")
    .sort((a, b) => Date.parse(a.startIso) - Date.parse(b.startIso));
  for (let i = 0; i < events.length; i++) {
    for (let j = i + 1; j < events.length; j++) {
      const first = events[i]!;
      const second = events[j]!;
      const firstStart = Date.parse(first.startIso);
      const firstEnd = Date.parse(first.endIso);
      const secondStart = Date.parse(second.startIso);
      const secondEnd = Date.parse(second.endIso);
      if (![firstStart, firstEnd, secondStart, secondEnd].every(Number.isFinite)) continue;
      if (secondStart >= firstEnd) break;
      if (firstStart < secondEnd && firstEnd > secondStart) {
        const ids = [first.id, second.id].sort();
        recommendations.push({
          id: `rec_conflict_${ids.join("_")}`,
          dedupeKey: `conflict:${first.accountId}:${ids.join(":")}`,
          kind: "scheduling_conflict",
          summary: `'${first.title}' overlaps '${second.title}'`,
          score: 0.85,
          requiresUserAction: true,
          evidence: { source: "calendar", ids },
        });
      }
    }
  }

  for (const { message, score, reasons } of briefing.priorityEmails) {
    if (!reasons.includes("action_requested") && !reasons.includes("explicit_deadline")) continue;
    recommendations.push({
      id: `rec_reply_${message.accountId}_${message.id}`,
      dedupeKey: `reply:${message.accountId}:${message.threadId}:${message.id}`,
      kind: "reply_needed",
      summary: `Reply may be needed: '${message.subject}' from ${message.from}`,
      score: Number((0.5 * Math.min(1, score) + 0.35).toFixed(4)),
      requiresUserAction: true,
      evidence: { source: "email", ids: [message.id] },
    });
  }

  const taskIds = new Set(briefing.topTasks.map((entry) => entry.task.id));
  for (const { task } of briefing.topTasks) {
    if (task.status !== "pending" && task.status !== "in_progress") continue;
    const blockers = task.dependencies.filter((id) => taskIds.has(id) && id !== task.id);
    if (blockers.length === 0) continue;
    const blocked = briefing.topTasks.some(
      (entry) => blockers.includes(entry.task.id) && entry.task.status !== "completed",
    );
    if (!blocked) continue;
    recommendations.push({
      id: `rec_blocked_${task.id}`,
      dedupeKey: `blocked:${task.accountId}:${task.id}:${blockers.sort().join(",")}`,
      kind: "task_blocked",
      summary: `Task '${task.title}' depends on ${blockers.length} incomplete task(s)`,
      score: 0.55,
      requiresUserAction: true,
      evidence: { source: "task", ids: [task.id, ...blockers] },
    });
  }

  const byKey = new Map<string, ProductivityRecommendation>();
  for (const recommendation of recommendations) {
    const existing = byKey.get(recommendation.dedupeKey);
    if (!existing || recommendation.score > existing.score) {
      byKey.set(recommendation.dedupeKey, recommendation);
    }
  }
  return [...byKey.values()]
    .sort((a, b) => b.score - a.score || a.dedupeKey.localeCompare(b.dedupeKey))
    .slice(0, max);
}

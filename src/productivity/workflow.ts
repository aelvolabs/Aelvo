import { createHash, randomUUID } from "node:crypto";
import { AelvoError } from "../shared/errors/index.js";
import type { CalendarEvent, EmailThread, TimeSlotCandidate } from "./contracts.js";
import { findFeasibleSlots } from "./scheduling.js";
import type { ProductivityService } from "./service.js";

export interface ProposedMeetingWindow {
  readonly startMs: number;
  readonly endMs: number;
  readonly sourceText: string;
}

export interface MeetingRequest {
  readonly threadId: string;
  readonly accountId: string;
  readonly subject: string;
  readonly participants: readonly string[];
  readonly windows: readonly ProposedMeetingWindow[];
  readonly durationMinutes: number;
  readonly durationSource: "explicit" | "default";
  readonly ambiguous: boolean;
  readonly ambiguityReasons: readonly string[];
  readonly evidence: readonly string[];
}

const MONTHS: Readonly<Record<string, number>> = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

/**
 * Deterministic meeting-request extraction from an untrusted email thread.
 * This intentionally does not use a language model for date arithmetic; model
 * output may interpret intent only after these structured facts are extracted.
 */
export function extractMeetingRequest(
  thread: EmailThread,
  options: { readonly nowIso?: string } = {},
): MeetingRequest {
  const nowMs = options.nowIso ? Date.parse(options.nowIso) : Date.now();
  const now = new Date(nowMs);
  const text = thread.messages
    .map((m) => `${m.subject}\n${m.snippet}\n${m.bodyText ?? ""}`)
    .join("\n")
    .replace(/\s+/g, " ");
  const ambiguityReasons: string[] = [];
  const evidence: string[] = ["thread_read"];

  const participants = Array.from(
    new Set(
      thread.messages
        .flatMap((m) => [m.from, ...m.to])
        .map((address) => address.trim().toLowerCase())
        .filter((address) => address.includes("@")),
    ),
  ).sort();

  const dates: Array<{ dateMs: number; source: string }> = [];
  for (const match of text.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) {
    const dateMs = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    if (Number.isFinite(dateMs)) dates.push({ dateMs, source: match[0]! });
  }
  for (const match of text.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?\b/gi)) {
    const month = MONTHS[match[1]!.toLowerCase().slice(0, 3)];
    const day = Number(match[2]);
    if (month === undefined || day < 1 || day > 31) continue;
    let year = match[3] ? Number(match[3]) : now.getUTCFullYear();
    let dateMs = Date.UTC(year, month, day);
    if (!match[3] && dateMs < nowMs - 181 * 86_400_000) {
      year += 1;
      dateMs = Date.UTC(year, month, day);
    }
    dates.push({ dateMs, source: match[0]! });
  }
  for (const match of text.matchAll(/\b(today|tomorrow)\b/gi)) {
    const offset = match[1]!.toLowerCase() === "tomorrow" ? 86_400_000 : 0;
    const base = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    dates.push({ dateMs: base.getTime() + offset, source: match[0]! });
  }
  for (const match of text.matchAll(/\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/gi)) {
    const target = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"].indexOf(
      match[1]!.toLowerCase(),
    );
    const today = now.getUTCDay();
    let delta = (target - today + 7) % 7;
    if (delta === 0) delta = 7;
    const base = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    dates.push({ dateMs: base + delta * 86_400_000, source: match[0]! });
    ambiguityReasons.push("relative_weekday_requires_confirmation");
  }

  const times: Array<{ minutes: number; source: string }> = [];
  for (const match of text.matchAll(/\b(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/gi)) {
    const hourRaw = Number(match[1]);
    const minute = Number(match[2] ?? "0");
    if (hourRaw < 1 || hourRaw > 12 || minute > 59) continue;
    const meridiem = match[3]!.toLowerCase();
    const hour = (hourRaw % 12) + (meridiem === "pm" ? 12 : 0);
    times.push({ minutes: hour * 60 + minute, source: match[0]! });
  }
  for (const match of text.matchAll(/\b(\d{1,2}):(\d{2})\b(?!\s*(?:am|pm))/gi)) {
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (hour > 23 || minute > 59) continue;
    times.push({ minutes: hour * 60 + minute, source: match[0]! });
  }

  const uniqueDates = Array.from(new Map(dates.map((d) => [d.dateMs, d] as const)).values());
  const uniqueTimes = Array.from(new Map(times.map((t) => [t.minutes, t] as const)).values());

  const durationMatch =
    /\b(\d{1,3})\s*(?:minutes?|mins?|m)\b/i.exec(text) ??
    /\b(\d{1,2})(?:\.(\d{1,2}))?\s*(?:hours?|hrs?|h)\b/i.exec(text);
  let durationMinutes = 30;
  let durationSource: "explicit" | "default" = "default";
  if (durationMatch) {
    const first = Number(durationMatch[1]);
    const isHours = /\b(?:hours?|hrs?|h)\b/i.test(durationMatch[0]!);
    durationMinutes = isHours
      ? Math.round((first + Number(durationMatch[2] ?? "0") / 60) * 60)
      : first;
    if (durationMinutes >= 5 && durationMinutes <= 480) {
      durationSource = "explicit";
    } else {
      durationMinutes = 30;
    }
  }
  if (durationSource === "default") {
    evidence.push("default_duration_30m");
    ambiguityReasons.push("duration_not_explicit");
  }

  const windows: ProposedMeetingWindow[] = [];
  for (const date of uniqueDates) {
    for (const time of uniqueTimes) {
      const startMs = date.dateMs + time.minutes * 60_000;
      windows.push({
        startMs,
        endMs: startMs + durationMinutes * 60_000,
        sourceText: `${date.source} ${time.source}`,
      });
    }
  }
  if (windows.length === 0) {
    ambiguityReasons.push("no_explicit_meeting_time");
  }
  if (windows.length > 1) {
    ambiguityReasons.push("multiple_candidate_times");
  }
  if (durationSource === "default" && windows.length > 0) {
    // A missing duration is an assumption, not an authorization failure.
  }

  return {
    threadId: thread.id,
    accountId: thread.accountId,
    subject: thread.subject,
    participants,
    windows,
    durationMinutes,
    durationSource,
    ambiguous: ambiguityReasons.length > 0,
    ambiguityReasons,
    evidence,
  };
}

export interface MeetingWorkflowPlan {
  readonly planId: string;
  readonly planHash: string;
  readonly accountId: string;
  readonly threadId: string;
  readonly request: MeetingRequest;
  readonly slots: readonly TimeSlotCandidate[];
  readonly proposed?: {
    readonly title: string;
    readonly startIso: string;
    readonly endIso: string;
    readonly timeZone: string;
    readonly attendees: readonly string[];
  };
  readonly steps: readonly string[];
  readonly createdAt: string;
}

export interface MeetingWorkflowCommitResult {
  readonly event: CalendarEvent;
  readonly verified: boolean;
  readonly recoveredFromUncertainEffect: boolean;
  readonly evidence: readonly string[];
}

const PLAN_TTL_MS = 15 * 60_000;
const MAX_PLANS = 32;

/**
 * Prepares and commits a cross-service meeting workflow.
 *
 * Plans are bounded, account-scoped, and expire. Committing re-validates live
 * availability and the plan digest; a changed plan is rejected rather than
 * silently applied. Creation is read back to verify the external event.
 */
export class MeetingWorkflowEngine {
  private readonly plans = new Map<string, MeetingWorkflowPlan>();

  constructor(private readonly service: ProductivityService) {}

  async prepare(input: {
    readonly accountId: string;
    readonly threadId: string;
    readonly timeZone?: string;
    readonly nowIso?: string;
  }): Promise<MeetingWorkflowPlan> {
    this.prune();
    const steps: string[] = ["mail_search", "thread_read"];
    const thread = await this.service.readEmailThread(input.accountId, input.threadId);
    const request = extractMeetingRequest(thread, {
      ...(input.nowIso ? { nowIso: input.nowIso } : {}),
    });
    steps.push("meeting_request_extracted");

    if (request.windows.length === 0) {
      const plan: MeetingWorkflowPlan = {
        planId: `mplan_${randomUUID()}`,
        planHash: createHash("sha256").update(JSON.stringify({ request })).digest("hex"),
        accountId: input.accountId,
        threadId: input.threadId,
        request,
        slots: [],
        steps: [...steps, "needs_clarification"],
        createdAt: new Date().toISOString(),
      };
      this.store(plan);
      return plan;
    }

    const rangeStartMs = Math.min(...request.windows.map((w) => w.startMs));
    const rangeEndMs = Math.max(...request.windows.map((w) => w.endMs));
    const rangeStartIso = new Date(rangeStartMs).toISOString();
    const rangeEndIso = new Date(rangeEndMs).toISOString();
    const busy = await this.service.getCalendarAvailability(
      input.accountId,
      rangeStartIso,
      rangeEndIso,
    );
    steps.push("availability_checked");
    const slots = findFeasibleSlots({
      rangeStartIso,
      rangeEndIso,
      durationMinutes: request.durationMinutes,
      busyIntervals: busy,
      ...(input.timeZone ? { timeZone: input.timeZone } : {}),
      stepMinutes: 15,
      maxResults: 5,
    });
    if (slots.length === 0) {
      steps.push("no_feasible_slot");
    } else {
      steps.push("slots_ranked");
    }

    const first = slots[0];
    const proposed =
      first !== undefined && request.windows.length === 1
        ? {
            title: `Meeting: ${thread.subject}`.slice(0, 120),
            startIso: first.startIso,
            endIso: first.endIso,
            timeZone: input.timeZone ?? "UTC",
            attendees: request.participants,
          }
        : undefined;

    const planInput = {
      accountId: input.accountId,
      threadId: input.threadId,
      request,
      slots,
      ...(proposed ? { proposed } : {}),
    };
    const plan: MeetingWorkflowPlan = {
      planId: `mplan_${randomUUID()}`,
      planHash: createHash("sha256").update(JSON.stringify(planInput)).digest("hex"),
      accountId: input.accountId,
      threadId: input.threadId,
      request,
      slots,
      ...(proposed ? { proposed } : {}),
      steps: [...steps, proposed ? "event_prepared" : "ambiguous_request"],
      createdAt: new Date().toISOString(),
    };
    this.store(plan);
    return plan;
  }

  async commit(input: {
    readonly planId: string;
    readonly planHash: string;
  }): Promise<MeetingWorkflowCommitResult> {
    this.prune();
    const plan = this.plans.get(input.planId);
    if (!plan) {
      throw new AelvoError("EXECUTION_FAILED", "Meeting plan not found or expired; prepare again");
    }
    if (plan.planHash !== input.planHash) {
      throw new AelvoError("APPROVAL_DIGEST_MISMATCH", "Meeting plan changed after approval");
    }
    if (!plan.proposed) {
      throw new AelvoError("EXECUTION_FAILED", "Meeting plan has no unambiguous proposed event");
    }
    const { proposed } = plan;
    const startMs = Date.parse(proposed.startIso);
    const endMs = Date.parse(proposed.endIso);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      throw new AelvoError("EXECUTION_FAILED", "Meeting plan has invalid start/end times");
    }

    const busy = await this.service.getCalendarAvailability(
      plan.accountId,
      proposed.startIso,
      proposed.endIso,
    );
    const conflict = busy.some((interval) => startMs < interval.endMs && endMs > interval.startMs);
    if (conflict) {
      throw new AelvoError("EXECUTION_FAILED", "Calendar availability changed; prepare a new plan");
    }

    let created: CalendarEvent | undefined;
    try {
      created = await this.service.createCalendarEvent({
        accountId: plan.accountId,
        title: proposed.title,
        startIso: proposed.startIso,
        endIso: proposed.endIso,
        timeZone: proposed.timeZone,
        attendees: proposed.attendees,
      });
    } catch (error) {
      // A failed call can still have applied the external mutation. Read back
      // before reporting either success or failure; never blindly retry.
      const events = await this.service.listCalendarEvents(
        plan.accountId,
        proposed.startIso,
        proposed.endIso,
      );
      const found = events.find(
        (event) =>
          event.title === proposed.title &&
          Date.parse(event.startIso) === startMs &&
          Date.parse(event.endIso) === endMs,
      );
      if (!found) {
        throw new AelvoError(
          "EXECUTION_FAILED",
          `Meeting creation is uncertain after provider error: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      this.plans.delete(plan.planId);
      return {
        event: found,
        verified: true,
        recoveredFromUncertainEffect: true,
        evidence: ["provider_error", "read_back_confirmed_event", "no_automatic_retry"],
      };
    }

    const events = await this.service.listCalendarEvents(
      plan.accountId,
      proposed.startIso,
      proposed.endIso,
    );
    const verified = events.some((event) => event.id === created.id);
    if (!verified) {
      throw new AelvoError("VERIFICATION_FAILED", "Created calendar event was not found on read-back");
    }
    this.plans.delete(plan.planId);
    return {
      event: created,
      verified: true,
      recoveredFromUncertainEffect: false,
      evidence: ["event_created", "read_back_verified"],
    };
  }

  private store(plan: MeetingWorkflowPlan): void {
    this.plans.set(plan.planId, plan);
    while (this.plans.size > MAX_PLANS) {
      const oldest = this.plans.keys().next().value;
      if (oldest === undefined) break;
      this.plans.delete(oldest);
    }
  }

  private prune(): void {
    const cutoff = Date.now() - PLAN_TTL_MS;
    for (const [id, plan] of this.plans) {
      if (Date.parse(plan.createdAt) < cutoff) this.plans.delete(id);
    }
  }
}

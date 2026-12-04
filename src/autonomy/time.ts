import type { MissedRunPolicy, TriggerConfig } from "./contracts.js";

interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  dayOfWeek: number; // 0=Sun..6=Sat
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export function getLocalParts(date: Date, timeZone: string): LocalParts {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  });
  const parts = fmt.formatToParts(date);
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== "literal") map[p.type] = p.value;
  }
  return {
    year: Number(map["year"]),
    month: Number(map["month"]),
    day: Number(map["day"]),
    hour: Number(map["hour"]) % 24,
    minute: Number(map["minute"]),
    dayOfWeek: WEEKDAY_MAP[map["weekday"] ?? "Sun"] ?? 0,
  };
}

/**
 * Resolve a local wall-clock (year, month, day, hour, minute) in `timeZone` to a UTC Date.
 * Handles DST fall-back (picks the earlier/first occurrence) and DST spring-forward
 * (advances nonexistent local times to the next valid instant).
 */
export function resolveLocalWallClock(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date {
  const approxUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  // Probe offsets in [-14h, +14h] by refining from approxUtc
  let guess = approxUtc;
  for (let i = 0; i < 3; i++) {
    const lp = getLocalParts(new Date(guess), timeZone);
    const localAsUtc = Date.UTC(lp.year, lp.month - 1, lp.day, lp.hour, lp.minute, 0, 0);
    const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
    const diffMs = targetAsUtc - localAsUtc;
    if (diffMs === 0) break;
    guess += diffMs;
  }

  // If DST spring-forward skipped this local wall-clock time, advance past the gap
  const check = getLocalParts(new Date(guess), timeZone);
  if (check.hour !== hour || check.minute !== minute) {
    // Advance by 30-min steps up to 2h until local time catches up
    for (let m = 15; m <= 120; m += 15) {
      const cand = new Date(guess + m * 60_000);
      const lp = getLocalParts(cand, timeZone);
      if (lp.year === year && lp.month === month && lp.day === day && (lp.hour > hour || (lp.hour === hour && lp.minute >= minute))) {
        return cand;
      }
    }
  }

  // If DST fall-back created an ambiguous time, prefer the earlier UTC instant (1h earlier check)
  const oneHourEarlier = new Date(guess - 3_600_000);
  const earlierParts = getLocalParts(oneHourEarlier, timeZone);
  if (
    earlierParts.year === year &&
    earlierParts.month === month &&
    earlierParts.day === day &&
    earlierParts.hour === hour &&
    earlierParts.minute === minute
  ) {
    return oneHourEarlier;
  }

  return new Date(guess);
}

export function computeNextOccurrenceAt(
  trigger: TriggerConfig,
  after: Date,
  timeZone = "UTC",
): Date | null {
  if (trigger.kind === "one_time" || trigger.kind === "delayed") {
    const target = new Date(trigger.runAt);
    return Number.isFinite(target.getTime()) && target.getTime() > after.getTime() ? target : null;
  }

  if (trigger.kind === "interval") {
    return new Date(after.getTime() + Math.max(100, trigger.everyMs));
  }

  if (trigger.kind === "calendar") {
    const lp = getLocalParts(after, timeZone);
    for (let dayOffset = 0; dayOffset <= 14; dayOffset++) {
      const probeUtc = new Date(Date.UTC(lp.year, lp.month - 1, lp.day + dayOffset, 12, 0, 0));
      const p = getLocalParts(probeUtc, timeZone);
      if (trigger.daysOfWeek && trigger.daysOfWeek.length > 0 && !trigger.daysOfWeek.includes(p.dayOfWeek)) {
        continue;
      }
      const candidate = resolveLocalWallClock(
        p.year,
        p.month,
        p.day,
        trigger.hour,
        trigger.minute,
        timeZone,
      );
      if (candidate.getTime() > after.getTime()) {
        return candidate;
      }
    }
    return null;
  }

  return null;
}

export function resolveMissedRuns(input: {
  readonly scheduledAt: Date;
  readonly now: Date;
  readonly trigger: TriggerConfig;
  readonly timeZone: string;
  readonly policy: MissedRunPolicy;
  readonly maxCatchup?: number;
}): {
  readonly runTimes: readonly Date[];
  readonly nextRunAt: Date | null;
  readonly requiresConfirmation: boolean;
} {
  const { scheduledAt, now, trigger, timeZone, policy } = input;
  const maxCatchup = Math.max(1, Math.min(10, input.maxCatchup ?? 3));

  if (scheduledAt.getTime() > now.getTime()) {
    return { runTimes: [], nextRunAt: scheduledAt, requiresConfirmation: false };
  }

  // Collect due occurrences up to `now`, bounded to avoid infinite loops on clock jumps
  const due: Date[] = [scheduledAt];
  if (trigger.kind === "interval" || trigger.kind === "calendar") {
    let cursor = scheduledAt;
    for (let i = 0; i < 100; i++) {
      const next = computeNextOccurrenceAt(trigger, cursor, timeZone);
      if (!next || next.getTime() > now.getTime()) break;
      due.push(next);
      cursor = next;
    }
  }

  const nextFuture =
    trigger.kind === "interval" || trigger.kind === "calendar"
      ? computeNextOccurrenceAt(trigger, now, timeZone)
      : null;

  if (policy === "skip") {
    return { runTimes: [], nextRunAt: nextFuture, requiresConfirmation: false };
  }
  if (policy === "require_confirmation") {
    return { runTimes: [], nextRunAt: nextFuture, requiresConfirmation: true };
  }
  if (policy === "execute_once") {
    return {
      runTimes: [due[due.length - 1]!],
      nextRunAt: nextFuture,
      requiresConfirmation: false,
    };
  }
  // bounded_catchup
  return {
    runTimes: due.slice(-maxCatchup),
    nextRunAt: nextFuture,
    requiresConfirmation: false,
  };
}

import type { AvailabilityInterval, TimeSlotCandidate } from "./contracts.js";

/**
 * Sort and merge half-open busy intervals `[startMs, endMs)` in O(n log n) time.
 */
export function mergeBusyIntervals(intervals: readonly AvailabilityInterval[]): AvailabilityInterval[] {
  const valid = intervals
    .filter((i) => Number.isFinite(i.startMs) && Number.isFinite(i.endMs) && i.endMs > i.startMs)
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  if (valid.length === 0) return [];

  const merged: AvailabilityInterval[] = [valid[0]!];
  for (let i = 1; i < valid.length; i++) {
    const cur = valid[i]!;
    const prev = merged[merged.length - 1]!;
    if (cur.startMs <= prev.endMs) {
      merged[merged.length - 1] = { startMs: prev.startMs, endMs: Math.max(prev.endMs, cur.endMs) };
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

export function subtractBusyIntervals(
  range: AvailabilityInterval,
  busy: readonly AvailabilityInterval[],
): AvailabilityInterval[] {
  if (range.endMs <= range.startMs) return [];
  const merged = mergeBusyIntervals(busy);
  const free: AvailabilityInterval[] = [];
  let cursor = range.startMs;

  for (const b of merged) {
    if (b.endMs <= cursor) continue;
    if (b.startMs >= range.endMs) break;
    if (b.startMs > cursor) {
      free.push({ startMs: cursor, endMs: Math.min(b.startMs, range.endMs) });
    }
    cursor = Math.max(cursor, b.endMs);
  }
  if (cursor < range.endMs) {
    free.push({ startMs: cursor, endMs: range.endMs });
  }
  return free;
}

function getHourMinuteInTz(ms: number, timeZone: string): { hour: number; minute: number; weekday: number } {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour12: false,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
  const parts = fmt.formatToParts(new Date(ms));
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "0") % 24;
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? "0");
  const wdStr = parts.find((p) => p.type === "weekday")?.value ?? "Mon";
  const weekday = wdStr === "Sun" || wdStr === "Sat" ? 0 : 1;
  return { hour, minute, weekday };
}

export interface FindSlotsOptions {
  readonly rangeStartIso: string;
  readonly rangeEndIso: string;
  readonly durationMinutes: number;
  readonly busyIntervals: readonly AvailabilityInterval[];
  readonly bufferMinutes?: number;
  readonly stepMinutes?: number;
  readonly timeZone?: string;
  readonly workStartHour?: number;
  readonly workEndHour?: number;
  readonly includeWeekends?: boolean;
  readonly preferredHour?: number;
  readonly maxResults?: number;
}

export function findFeasibleSlots(options: FindSlotsOptions): TimeSlotCandidate[] {
  const startMs = Date.parse(options.rangeStartIso);
  const endMs = Date.parse(options.rangeEndIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return [];
  }
  const durationMs = Math.max(5, options.durationMinutes) * 60_000;
  const bufferMs = Math.max(0, options.bufferMinutes ?? 0) * 60_000;
  const stepMs = Math.max(5, options.stepMinutes ?? 15) * 60_000;
  const tz = options.timeZone ?? "UTC";
  const workStart = options.workStartHour ?? 9;
  const workEnd = options.workEndHour ?? 17;
  const includeWeekends = options.includeWeekends === true;
  const maxResults = Math.max(1, Math.min(20, options.maxResults ?? 5));

  const paddedBusy = options.busyIntervals.map((b) => ({
    startMs: b.startMs - bufferMs,
    endMs: b.endMs + bufferMs,
  }));
  const freeWindows = subtractBusyIntervals({ startMs, endMs }, paddedBusy);
  const totalSpanMs = Math.max(1, endMs - startMs);
  const candidates: TimeSlotCandidate[] = [];

  for (const w of freeWindows) {
    for (let s = w.startMs; s + durationMs <= w.endMs; s += stepMs) {
      const e = s + durationMs;
      const startLocal = getHourMinuteInTz(s, tz);
      const endLocal = getHourMinuteInTz(e - 1, tz);
      if (!includeWeekends && (startLocal.weekday === 0 || endLocal.weekday === 0)) {
        continue;
      }
      const startMinOfDay = startLocal.hour * 60 + startLocal.minute;
      const endMinOfDay = endLocal.hour * 60 + endLocal.minute + 1;
      if (startMinOfDay < workStart * 60 || endMinOfDay > workEnd * 60) {
        continue;
      }

      const waitingNorm = (s - startMs) / totalSpanMs;
      const gapBefore = s - w.startMs;
      const gapAfter = w.endMs - e;
      const fragmentationNorm = gapBefore > 0 && gapAfter > 0 && Math.min(gapBefore, gapAfter) < 30 * 60_000 ? 1.0 : 0.0;
      const prefPenalty =
        options.preferredHour !== undefined
          ? Math.min(1, Math.abs(startLocal.hour - options.preferredHour) / 8)
          : 0;

      const cost = Number((0.45 * waitingNorm + 0.3 * fragmentationNorm + 0.25 * prefPenalty).toFixed(4));
      const reasons: string[] = [];
      if (gapBefore === 0 || gapAfter === 0) reasons.push("minimizes_fragmentation");
      if (waitingNorm < 0.25) reasons.push("early_slot");
      if (options.preferredHour !== undefined && Math.abs(startLocal.hour - options.preferredHour) <= 1) {
        reasons.push("matches_preferred_hour");
      }

      candidates.push({
        startIso: new Date(s).toISOString(),
        endIso: new Date(e).toISOString(),
        durationMinutes: options.durationMinutes,
        cost,
        reasons,
      });
    }
  }

  return candidates.sort((a, b) => a.cost - b.cost || Date.parse(a.startIso) - Date.parse(b.startIso)).slice(0, maxResults);
}

import { z } from "zod";
import { defineTool, type AnyTool } from "../registry/types.js";

const WINDOWS_TZ_TO_IANA: Record<string, string> = {
  "India Standard Time": "Asia/Kolkata",
  "UTC": "UTC",
  "Coordinated Universal Time": "UTC",
  "Pacific Standard Time": "America/Los_Angeles",
  "Eastern Standard Time": "America/New_York",
  "Central Standard Time": "America/Chicago",
  "Mountain Standard Time": "America/Denver",
  "GMT Standard Time": "Europe/London",
  "W. Europe Standard Time": "Europe/Berlin",
  "Central European Standard Time": "Europe/Warsaw",
  "Tokyo Standard Time": "Asia/Tokyo",
  "Singapore Standard Time": "Asia/Singapore",
  "China Standard Time": "Asia/Shanghai",
  "AUS Eastern Standard Time": "Australia/Sydney",
};

function resolveTimeZone(requested?: string): string {
  const trimmed = requested?.trim();
  if (!trimmed) {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  }
  const mapped = WINDOWS_TZ_TO_IANA[trimmed] ?? trimmed;
  // Validate against Intl
  new Intl.DateTimeFormat("en-US", { timeZone: mapped }).format(new Date());
  return mapped;
}

export function formatSystemDateTime(now: Date = new Date(), requestedTimeZone?: string) {
  const timeZone = resolveTimeZone(requestedTimeZone);
  const partsFmt = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const parts: Record<string, string> = {};
  for (const p of partsFmt.formatToParts(now)) {
    if (p.type !== "literal") parts[p.type] = p.value;
  }
  const hour = parts.hour === "24" ? "00" : (parts.hour ?? "00");
  const localDate = `${parts.year}-${parts.month}-${parts.day}`;
  const localTime = `${hour}:${parts.minute}:${parts.second}`;

  const offsetFmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    timeZoneName: "longOffset",
  });
  const tzPart = offsetFmt.formatToParts(now).find((p) => p.type === "timeZoneName")?.value ?? "GMT";
  const rawOffset = tzPart.replace(/^GMT/, "");
  const utcOffset = rawOffset === "" ? "+00:00" : rawOffset;
  const localTime12h = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  }).format(now);
  const dayOfWeek = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long" }).format(now);

  return {
    utcIso: now.toISOString(),
    localIso: `${localDate}T${localTime}${utcOffset}`,
    localDate,
    localTime,
    localTime12h,
    dayOfWeek,
    timeZone,
    utcOffset,
    source: "os_runtime_intl",
  };
}

export function createDateTimeTool(): AnyTool {
  return defineTool({
    name: "get_current_datetime",
    description:
      "Get the actual current date, local time, UTC timestamp, day of week, and IANA time zone from the operating system. Optionally pass a target timeZone.",
    capability: "process.inspect",
    category: "system",
    destructive: false,
    idempotent: false,
    inputSchema: z.object({
      timeZone: z.string().optional().describe("Optional IANA or Windows time zone name (e.g. Asia/Kolkata, UTC)."),
    }),
    outputSchema: z.record(z.string(), z.unknown()),
    resource: (input) => `system:clock:${input.timeZone?.trim() || "local"}`,
    paths: () => [],
    summary: (input) => `Get current date and time (${input.timeZone?.trim() || "local"})`,
    execute: async (input) => {
      const info = formatSystemDateTime(new Date(), input.timeZone);
      return {
        data: info,
        summary: `${info.dayOfWeek}, ${info.localDate} ${info.localTime12h} (${info.timeZone}, UTC${info.utcOffset})`,
        evidence: [{ kind: "external_result", detail: { source: info.source, timeZone: info.timeZone, utcIso: info.utcIso } }],
      };
    },
  });
}

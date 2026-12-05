import { performance } from "node:perf_hooks";
import process from "node:process";
import { mergeBusyIntervals, findFeasibleSlots } from "../dist/productivity/scheduling.js";
import { resolveContact, scoreEmailPriority } from "../dist/productivity/intelligence.js";
import { extractDocumentText } from "../dist/productivity/documents.js";
import { deriveProductivityRecommendations } from "../dist/productivity/recommendations.js";

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function measure(samples, fn) {
  for (let i = 0; i < 5; i++) fn();
  const times = [];
  for (let i = 0; i < samples; i++) {
    const start = performance.now();
    fn();
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  const pick = (q) => times[Math.min(times.length - 1, Math.max(0, Math.ceil(q * times.length) - 1))];
  return {
    samples,
    p50: Number(pick(0.5).toFixed(4)),
    p95: Number(pick(0.95).toFixed(4)),
    min: Number(times[0].toFixed(4)),
    max: Number(times[times.length - 1].toFixed(4)),
  };
}

const day = 86_400_000;
const baseMs = Date.parse("2026-12-07T00:00:00Z");

const random = mulberry32(0xa3170);
const busy10k = Array.from({ length: 10_000 }, (_, i) => {
  const start = baseMs + Math.floor(random() * 7 * day);
  const duration = 5 * 60_000 + Math.floor(random() * 120) * 60_000;
  return { startMs: start, endMs: start + duration, id: i };
});

const slotBusy = Array.from({ length: 500 }, () => {
  const start = baseMs + Math.floor(random() * 7 * day);
  const duration = 15 * 60_000 + Math.floor(random() * 90) * 60_000;
  return { startMs: start, endMs: start + duration };
});

const messages = Array.from({ length: 5_000 }, (_, i) => ({
  id: `m${i}`,
  threadId: `t${i}`,
  accountId: "acct",
  from: i % 10 === 0 ? "boss@company.com" : `person${i}@example.com`,
  to: ["me@example.com"],
  subject: i % 3 === 0 ? "Please review before Friday" : "Weekly update",
  snippet: i % 5 === 0 ? "Deadline 2026-12-08" : "General information",
  receivedAt: "2026-12-07T09:00:00Z",
  unread: i % 2 === 0,
  labels: ["INBOX"],
  attachments: [],
  untrusted: true,
}));

const contacts = Array.from({ length: 2_000 }, (_, i) => ({
  id: `c${i}`,
  accountId: i % 2 === 0 ? "acct_a" : "acct_b",
  displayName: i % 5 === 0 ? "Alex Rivera" : `Person ${i}`,
  email: `person${i}@example.com`,
  aliases: [],
}));

const markdown = Buffer.from(`# Report\n\n${"The quarterly plan covers delivery, budget and staffing. ".repeat(8500)}`);

const events = Array.from({ length: 200 }, (_, i) => {
  const start = baseMs + 9 * 3_600_000 + i * 20 * 60_000;
  return {
    id: `e${i}`,
    calendarId: "primary",
    accountId: "local",
    title: `Event ${i}`,
    startIso: new Date(start).toISOString(),
    endIso: new Date(start + 30 * 60_000).toISOString(),
    timeZone: "UTC",
    attendees: [],
    status: "confirmed",
  };
});

const nowMs = baseMs + 10 * 3_600_000;
const tasks = Array.from({ length: 200 }, (_, i) => ({
  id: `t${i}`,
  accountId: "local",
  title: `Task ${i}`,
  notes: "",
  status: "pending",
  priority: 1 + (i % 5),
  importance: 1 + ((i + 2) % 5),
  dueAt: new Date(nowMs + (i % 72) * 3_600_000).toISOString(),
  effortMinutes: 30,
  dependencies: i > 0 && i % 7 === 0 ? [`t${i - 1}`] : [],
  createdAt: "2026-12-07T08:00:00Z",
  updatedAt: "2026-12-07T08:00:00Z",
}));

const briefing = {
  generatedAt: new Date(nowMs).toISOString(),
  accountIds: ["local"],
  upcomingEvents: events,
  priorityEmails: messages.slice(0, 200).map((message) => ({
    message,
    score: 0.8,
    reasons: ["action_requested", "explicit_deadline"],
  })),
  topTasks: tasks.map((task, i) => ({ task, score: 1 - i / 400 })),
  summary: "benchmark briefing",
};

const results = {
  environment: {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpu: process.env.PROCESSOR_IDENTIFIER ?? "unknown",
  },
  generated_at: new Date().toISOString(),
  workloads: {
    merge_busy_intervals_10k: {
      ...measure(50, () => mergeBusyIntervals(busy10k)),
      result_count: mergeBusyIntervals(busy10k).length,
    },
    find_feasible_slots_500_busy_7d: {
      ...measure(40, () =>
        findFeasibleSlots({
          rangeStartIso: new Date(baseMs).toISOString(),
          rangeEndIso: new Date(baseMs + 7 * day).toISOString(),
          durationMinutes: 30,
          busyIntervals: slotBusy,
          timeZone: "UTC",
          stepMinutes: 15,
          maxResults: 5,
        }),
      ),
    },
    score_email_priority_5k: {
      ...measure(20, () => {
        for (const message of messages) scoreEmailPriority(message, { importantSenders: ["boss@company.com"] });
      }),
    },
    resolve_contact_2k_100_queries: {
      ...measure(100, () => resolveContact(contacts, "Alex Rivera", "acct_a")),
    },
    extract_markdown_512k: {
      ...measure(30, () =>
        extractDocumentText({ filename: "report.md", bytes: markdown, maxOutputBytes: 64_000 }),
      ),
      input_bytes: markdown.length,
    },
    recommendations_200x3: {
      ...measure(30, () => deriveProductivityRecommendations(briefing, { nowIso: new Date(nowMs).toISOString() })),
      result_count: deriveProductivityRecommendations(briefing, { nowIso: new Date(nowMs).toISOString() }).length,
    },
  },
};

process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);

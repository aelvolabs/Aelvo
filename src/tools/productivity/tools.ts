import { z } from "zod";
import type { MemoryService } from "../../memory/service.js";
import { AelvoError } from "../../shared/errors/index.js";
import { rememberSchedulingPreference } from "../../productivity/context.js";
import { assertValidDraftHash } from "../../productivity/intelligence.js";
import { hashDraftPayload } from "../../productivity/providers.js";
import { deriveProductivityRecommendations } from "../../productivity/recommendations.js";
import type { ProductivityService } from "../../productivity/service.js";
import { defineTool, type AnyTool } from "../registry/types.js";

export interface ProductivityToolsDeps {
  readonly productivity: ProductivityService;
  readonly memory?: MemoryService;
  /** Called after a task mutation so its M08 reminder schedule can be synced. */
  readonly onTaskChanged?: (taskId: string) => void;
}

const RecordSchema = z.record(z.string(), z.unknown());

export function createProductivityTools(deps: ProductivityToolsDeps): AnyTool[] {
  const searchEmail = defineTool({
    name: "search_email",
    description: "Search email messages in a specific authorized account.",
    capability: "integration",
    category: "integration",
    destructive: false,
    idempotent: true,
    inputSchema: z.object({
      accountId: z.string().min(1),
      query: z.string().min(1),
      limit: z.number().int().min(1).max(100).optional(),
    }),
    outputSchema: RecordSchema,
    resource: (input) => `productivity:mail:${input.accountId}`,
    paths: () => [],
    summary: (input) => `Search email in ${input.accountId} for '${input.query}'`,
    execute: async (input) => {
      const messages = await deps.productivity.searchEmail(input.accountId, input.query, input.limit ?? 20);
      return {
        summary: `Found ${messages.length} email message(s) in '${input.accountId}'`,
        data: { accountId: input.accountId, count: messages.length, messages },
        evidence: [{ kind: "search_results", detail: { accountId: input.accountId, count: messages.length } }],
      };
    },
  });

  const readEmailThread = defineTool({
    name: "read_email_thread",
    description: "Read a full email thread with sanitized text content from an authorized account.",
    capability: "integration",
    category: "integration",
    destructive: false,
    idempotent: true,
    inputSchema: z.object({
      accountId: z.string().min(1),
      threadId: z.string().min(1),
    }),
    outputSchema: RecordSchema,
    resource: (input) => `productivity:mail:${input.accountId}:thread:${input.threadId}`,
    paths: () => [],
    summary: (input) => `Read email thread ${input.threadId} in ${input.accountId}`,
    execute: async (input) => {
      const thread = await deps.productivity.readEmailThread(input.accountId, input.threadId);
      return {
        summary: `Read thread '${thread.subject}' (${thread.messages.length} message(s))`,
        data: { thread },
        evidence: [{ kind: "provider_response", detail: { threadId: thread.id, messageCount: thread.messages.length } }],
      };
    },
  });

  const prepareEmailDraft = defineTool({
    name: "prepare_email_draft",
    description: "Prepare and hash an email draft locally without sending or mutating external state.",
    capability: "integration",
    category: "integration",
    destructive: false,
    idempotent: true,
    inputSchema: z.object({
      accountId: z.string().min(1),
      to: z.array(z.string().min(3)).min(1),
      subject: z.string().min(1),
      body: z.string().min(1),
      replyToThreadId: z.string().min(1).optional(),
    }),
    outputSchema: RecordSchema,
    resource: (input) => `productivity:mail:${input.accountId}:draft`,
    paths: () => [],
    summary: (input) => `Prepare email draft to ${input.to.join(", ")}`,
    execute: async (input) => {
      const draft = deps.productivity.prepareEmailDraft({
        accountId: input.accountId,
        to: input.to,
        subject: input.subject,
        body: input.body,
        ...(input.replyToThreadId ? { replyToThreadId: input.replyToThreadId } : {}),
      });
      return {
        summary: `Prepared draft for ${draft.to.join(", ")} (targetHash=${draft.targetHash.slice(0, 12)}...)`,
        data: { draft },
        evidence: [{ kind: "external_result", detail: { targetHash: draft.targetHash } }],
      };
    },
  });

  const createEmailDraft = defineTool({
    name: "create_email_draft",
    description: "Persist an email draft on the remote provider without sending it.",
    capability: "integration",
    category: "integration",
    destructive: false,
    idempotent: false,
    inputSchema: z.object({
      accountId: z.string().min(1),
      to: z.array(z.string().min(3)).min(1),
      subject: z.string().min(1),
      body: z.string().min(1),
      replyToThreadId: z.string().min(1).optional(),
    }),
    outputSchema: RecordSchema,
    resource: (input) => `productivity:mail:${input.accountId}:draft`,
    paths: () => [],
    summary: (input) => `Create remote email draft in ${input.accountId}`,
    execute: async (input) => {
      const draft = deps.productivity.prepareEmailDraft({
        accountId: input.accountId,
        to: input.to,
        subject: input.subject,
        body: input.body,
        ...(input.replyToThreadId ? { replyToThreadId: input.replyToThreadId } : {}),
      });
      const res = await deps.productivity.createEmailDraft(draft);
      return {
        summary: `Created remote draft ${res.draftId} in '${input.accountId}'`,
        data: { draftId: res.draftId, targetHash: draft.targetHash },
        evidence: [{ kind: "provider_response", detail: { draftId: res.draftId } }],
      };
    },
  });

  const sendEmail = defineTool({
    name: "send_email",
    description: "Send an email from an authorized account after verifying payloadHash and duplicate-send ledger.",
    capability: "integration",
    category: "integration",
    destructive: true,
    idempotent: false,
    inputSchema: z.object({
      accountId: z.string().min(1),
      to: z.array(z.string().min(3)).min(1),
      subject: z.string().min(1),
      body: z.string().min(1),
      targetHash: z.string().length(64),
      replyToThreadId: z.string().min(1).optional(),
    }),
    outputSchema: RecordSchema,
    resource: (input) => `productivity:mail:${input.accountId}:send`,
    paths: () => [],
    summary: (input) => `Send email to ${input.to.join(", ")} via ${input.accountId}`,
    execute: async (input) => {
      const computedHash = hashDraftPayload({
        accountId: input.accountId,
        to: input.to,
        subject: input.subject,
        body: input.body,
        ...(input.replyToThreadId ? { replyToThreadId: input.replyToThreadId } : {}),
      });
      assertValidDraftHash(input.targetHash, computedHash);
      const res = await deps.productivity.sendEmail({
        accountId: input.accountId,
        to: input.to,
        subject: input.subject,
        body: input.body,
        targetHash: computedHash,
        ...(input.replyToThreadId ? { replyToThreadId: input.replyToThreadId } : {}),
      });
      return {
        summary: `Sent email ${res.messageId} via '${input.accountId}'`,
        data: { messageId: res.messageId, targetHash: computedHash },
        evidence: [{ kind: "provider_response", detail: { messageId: res.messageId } }],
      };
    },
  });

  const listCalendarEvents = defineTool({
    name: "list_calendar_events",
    description: "List calendar events in a date range for an authorized account.",
    capability: "schedule",
    category: "integration",
    destructive: false,
    idempotent: true,
    inputSchema: z.object({
      accountId: z.string().min(1),
      startIso: z.string().min(1),
      endIso: z.string().min(1),
    }),
    outputSchema: RecordSchema,
    resource: (input) => `productivity:calendar:${input.accountId}`,
    paths: () => [],
    summary: (input) => `List calendar events for ${input.accountId}`,
    execute: async (input) => {
      const events = await deps.productivity.listCalendarEvents(input.accountId, input.startIso, input.endIso);
      return {
        summary: `Listed ${events.length} calendar event(s) for '${input.accountId}'`,
        data: { accountId: input.accountId, count: events.length, events },
        evidence: [{ kind: "search_results", detail: { count: events.length } }],
      };
    },
  });

  const getCalendarAvailability = defineTool({
    name: "get_calendar_availability",
    description: "Fetch busy availability intervals for an authorized account.",
    capability: "schedule",
    category: "integration",
    destructive: false,
    idempotent: true,
    inputSchema: z.object({
      accountId: z.string().min(1),
      startIso: z.string().min(1),
      endIso: z.string().min(1),
    }),
    outputSchema: RecordSchema,
    resource: (input) => `productivity:calendar:${input.accountId}`,
    paths: () => [],
    summary: (input) => `Get calendar availability for ${input.accountId}`,
    execute: async (input) => {
      const busyIntervals = await deps.productivity.getCalendarAvailability(
        input.accountId,
        input.startIso,
        input.endIso,
      );
      return {
        summary: `Retrieved ${busyIntervals.length} busy interval(s) for '${input.accountId}'`,
        data: { accountId: input.accountId, busyIntervals },
        evidence: [{ kind: "provider_response", detail: { intervalCount: busyIntervals.length } }],
      };
    },
  });

  const suggestMeetingSlots = defineTool({
    name: "suggest_meeting_slots",
    description: "Compute and rank feasible meeting slots respecting working hours, buffers, and timezones.",
    capability: "schedule",
    category: "integration",
    destructive: false,
    idempotent: true,
    inputSchema: z.object({
      accountId: z.string().min(1),
      startIso: z.string().min(1),
      endIso: z.string().min(1),
      durationMinutes: z.number().int().min(5).max(480),
      timeZone: z.string().min(1).optional(),
      bufferMinutes: z.number().int().min(0).max(120).optional(),
    }),
    outputSchema: RecordSchema,
    resource: (input) => `productivity:calendar:${input.accountId}`,
    paths: () => [],
    summary: (input) => `Suggest ${input.durationMinutes}m meeting slots for ${input.accountId}`,
    execute: async (input) => {
      const slots = await deps.productivity.suggestMeetingSlots({
        accountId: input.accountId,
        startIso: input.startIso,
        endIso: input.endIso,
        durationMinutes: input.durationMinutes,
        ...(input.timeZone ? { timeZone: input.timeZone } : {}),
        ...(input.bufferMinutes !== undefined ? { bufferMinutes: input.bufferMinutes } : {}),
      });
      return {
        summary: `Found ${slots.length} feasible ${input.durationMinutes}m meeting slot(s)`,
        data: { accountId: input.accountId, slots },
        evidence: [{ kind: "external_result", detail: { slotCount: slots.length } }],
      };
    },
  });

  const createCalendarEvent = defineTool({
    name: "create_calendar_event",
    description: "Create a calendar event in an authorized account with duplicate-creation protection.",
    capability: "schedule",
    category: "integration",
    destructive: true,
    idempotent: false,
    inputSchema: z.object({
      accountId: z.string().min(1),
      calendarId: z.string().min(1).optional(),
      title: z.string().min(1),
      startIso: z.string().min(1),
      endIso: z.string().min(1),
      timeZone: z.string().min(1).default("UTC"),
      attendees: z.array(z.string().min(3)).optional(),
    }),
    outputSchema: RecordSchema,
    resource: (input) => `productivity:calendar:${input.accountId}:write`,
    paths: () => [],
    summary: (input) => `Create calendar event '${input.title}' in ${input.accountId}`,
    execute: async (input) => {
      const event = await deps.productivity.createCalendarEvent({
        accountId: input.accountId,
        ...(input.calendarId ? { calendarId: input.calendarId } : {}),
        title: input.title,
        startIso: input.startIso,
        endIso: input.endIso,
        timeZone: input.timeZone,
        ...(input.attendees ? { attendees: input.attendees } : {}),
      });
      return {
        summary: `Created calendar event '${event.title}' (${event.id})`,
        data: { event },
        evidence: [{ kind: "provider_response", detail: { eventId: event.id } }],
      };
    },
  });

  const dailyBriefing = defineTool({
    name: "daily_briefing",
    description: "Generate a structured daily briefing across active accounts, upcoming calendar events, priority emails, and local tasks.",
    capability: "memory",
    category: "memory",
    destructive: false,
    idempotent: true,
    inputSchema: z.object({
      accountIds: z.array(z.string().min(1)).optional(),
      nowIso: z.string().min(1).optional(),
    }),
    outputSchema: RecordSchema,
    resource: () => "productivity:briefing",
    paths: () => [],
    summary: () => "Generate daily productivity briefing",
    execute: async (input) => {
      const briefing = await deps.productivity.generateDailyBriefing({
        ...(input.accountIds ? { accountIds: input.accountIds } : {}),
        ...(input.nowIso ? { nowIso: input.nowIso } : {}),
      });
      return {
        summary: briefing.summary,
        data: { briefing },
        evidence: [{ kind: "external_result", detail: { accountCount: briefing.accountIds.length } }],
      };
    },
  });

  const listPersonalTasks = defineTool({
    name: "list_personal_tasks",
    description: "List personal tasks and reminders stored in the local productivity database.",
    capability: "memory",
    category: "memory",
    destructive: false,
    idempotent: true,
    inputSchema: z.object({
      accountId: z.string().min(1).default("local"),
      status: z.enum(["pending", "in_progress", "completed", "cancelled"]).optional(),
    }),
    outputSchema: RecordSchema,
    resource: (input) => `productivity:tasks:${input.accountId}`,
    paths: () => [],
    summary: (input) => `List personal tasks for ${input.accountId}`,
    execute: async (input) => {
      const tasks = deps.productivity.local.listTasks(input.accountId, input.status);
      return {
        summary: `Listed ${tasks.length} personal task(s)`,
        data: { count: tasks.length, tasks },
        evidence: [{ kind: "search_results", detail: { count: tasks.length } }],
      };
    },
  });

  const createPersonalTask = defineTool({
    name: "create_personal_task",
    description: "Create a personal task or reminder with priority, importance, deadline, and dependencies.",
    capability: "memory",
    category: "memory",
    destructive: false,
    idempotent: false,
    inputSchema: z.object({
      accountId: z.string().min(1).default("local"),
      title: z.string().min(1),
      notes: z.string().optional(),
      priority: z.number().int().min(1).max(5).optional(),
      importance: z.number().int().min(1).max(5).optional(),
      dueAt: z.string().min(1).optional(),
      effortMinutes: z.number().int().min(5).optional(),
      dependencies: z.array(z.string().min(1)).optional(),
      reminderAt: z.string().min(1).optional(),
    }),
    outputSchema: RecordSchema,
    resource: (input) => `productivity:tasks:${input.accountId}`,
    paths: () => [],
    summary: (input) => `Create personal task '${input.title}'`,
    execute: async (input) => {
      const task = deps.productivity.local.createTask({
        accountId: input.accountId,
        title: input.title,
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
        ...(input.importance !== undefined ? { importance: input.importance } : {}),
        ...(input.dueAt ? { dueAt: input.dueAt } : {}),
        ...(input.effortMinutes !== undefined ? { effortMinutes: input.effortMinutes } : {}),
        ...(input.dependencies ? { dependencies: input.dependencies } : {}),
        ...(input.reminderAt ? { reminderAt: input.reminderAt } : {}),
      });
      if (task.reminderAt !== undefined) deps.onTaskChanged?.(task.id);
      return {
        summary: `Created personal task '${task.title}' (${task.id})`,
        data: { task },
        evidence: [{ kind: "rows_affected", detail: { taskId: task.id, rows: 1 } }],
      };
    },
  });

  const completePersonalTask = defineTool({
    name: "complete_personal_task",
    description: "Mark a personal task as completed.",
    capability: "memory",
    category: "memory",
    destructive: false,
    idempotent: true,
    inputSchema: z.object({
      taskId: z.string().min(1),
    }),
    outputSchema: RecordSchema,
    resource: (input) => `productivity:tasks:${input.taskId}`,
    paths: () => [],
    summary: (input) => `Complete personal task ${input.taskId}`,
    execute: async (input) => {
      const task = deps.productivity.local.completeTask(input.taskId);
      deps.onTaskChanged?.(task.id);
      return {
        summary: `Completed personal task '${task.title}' (${task.id})`,
        data: { task },
        evidence: [{ kind: "rows_affected", detail: { taskId: task.id, rows: 1 } }],
      };
    },
  });

  const searchDocuments = defineTool({
    name: "search_documents",
    description: "Search local workspace documents or cloud documents for an authorized account.",
    capability: "integration",
    category: "integration",
    destructive: false,
    idempotent: true,
    inputSchema: z.object({
      accountId: z.string().min(1).default("local"),
      query: z.string().min(1),
      limit: z.number().int().min(1).max(100).optional(),
    }),
    outputSchema: RecordSchema,
    resource: (input) => `productivity:docs:${input.accountId}`,
    paths: () => [],
    summary: (input) => `Search documents in ${input.accountId} for '${input.query}'`,
    execute: async (input) => {
      const documents = await deps.productivity.searchDocuments(input.accountId, input.query, input.limit ?? 20);
      return {
        summary: `Found ${documents.length} document(s) in '${input.accountId}'`,
        data: { accountId: input.accountId, count: documents.length, documents },
        evidence: [{ kind: "search_results", detail: { count: documents.length } }],
      };
    },
  });

  const readDocument = defineTool({
    name: "read_document",
    description: "Read a local workspace or cloud document with control-character sanitization.",
    capability: "integration",
    category: "integration",
    destructive: false,
    idempotent: true,
    inputSchema: z.object({
      accountId: z.string().min(1).default("local"),
      docId: z.string().min(1),
    }),
    outputSchema: RecordSchema,
    resource: (input) => `productivity:docs:${input.accountId}:${input.docId}`,
    paths: () => [],
    summary: (input) => `Read document ${input.docId} in ${input.accountId}`,
    execute: async (input) => {
      const res = await deps.productivity.readDocument(input.accountId, input.docId);
      return {
        summary: `Read document '${res.document.title}' (${res.content.length} chars)`,
        data: res,
        evidence: [{ kind: "provider_response", detail: { docId: res.document.id, bytes: res.content.length } }],
      };
    },
  });

  const resolveContact = defineTool({
    name: "resolve_contact",
    description: "Resolve a contact name or email strictly within a single authorized account, flagging ambiguity.",
    capability: "integration",
    category: "integration",
    destructive: false,
    idempotent: true,
    inputSchema: z.object({
      accountId: z.string().min(1),
      query: z.string().min(1),
    }),
    outputSchema: RecordSchema,
    resource: (input) => `productivity:contacts:${input.accountId}`,
    paths: () => [],
    summary: (input) => `Resolve contact '${input.query}' in ${input.accountId}`,
    execute: async (input) => {
      const res = await deps.productivity.resolveAccountContact(input.accountId, input.query);
      return {
        summary: res.ambiguous
          ? `Ambiguous contact match for '${input.query}' (${res.candidates.length} candidates)`
          : res.resolved
            ? `Resolved contact '${res.resolved.displayName}' <${res.resolved.email}>`
            : `No contact match for '${input.query}'`,
        data: res,
        evidence: [{ kind: "search_results", detail: { ambiguous: res.ambiguous, candidateCount: res.candidates.length } }],
      };
    },
  });

  const syncEmail = defineTool({
    name: "sync_email",
    description: "Run a bounded incremental inbox synchronization for an authorized account using a stored sync cursor.",
    capability: "integration",
    category: "integration",
    destructive: false,
    idempotent: true,
    inputSchema: z.object({
      accountId: z.string().min(1),
    }),
    outputSchema: RecordSchema,
    resource: (input) => `productivity:mail:${input.accountId}:sync`,
    paths: () => [],
    summary: (input) => `Synchronize inbox for ${input.accountId}`,
    execute: async (input) => {
      const result = await deps.productivity.syncEmail(input.accountId);
      return {
        summary: `Sync complete: +${result.added} message(s), -${result.deleted} deletion(s), ${result.pages} page(s)`,
        data: result,
        evidence: [{ kind: "provider_response", detail: { pages: result.pages, added: result.added } }],
      };
    },
  });

  const downloadAttachment = defineTool({
    name: "download_attachment",
    description: "Download one attachment into isolated temporary storage after size, MIME and executable-content checks. Nothing is executed.",
    capability: "integration",
    category: "integration",
    destructive: false,
    idempotent: false,
    inputSchema: z.object({
      accountId: z.string().min(1),
      messageId: z.string().min(1),
      attachmentId: z.string().min(1),
      filename: z.string().min(1).optional(),
      mimeType: z.string().min(1).optional(),
    }),
    outputSchema: RecordSchema,
    resource: (input) => `productivity:mail:${input.accountId}:attachment:${input.attachmentId}`,
    paths: () => [],
    summary: (input) => `Download attachment ${input.attachmentId}`,
    execute: async (input) => {
      const stored = await deps.productivity.downloadAttachment({
        accountId: input.accountId,
        messageId: input.messageId,
        attachmentId: input.attachmentId,
        ...(input.filename ? { filename: input.filename } : {}),
        ...(input.mimeType ? { mimeType: input.mimeType } : {}),
      });
      return {
        summary: `Stored ${stored.filename} (${stored.sizeBytes} bytes) in isolated temp storage`,
        data: stored,
        evidence: [{ kind: "file_stat", detail: { sizeBytes: stored.sizeBytes, mimeType: stored.mimeType } }],
      };
    },
  });

  const prepareMeetingFromEmail = defineTool({
    name: "prepare_meeting_from_email",
    description: "Extract meeting details from an email thread, check availability and prepare a hashed meeting plan. Does not create an event.",
    capability: "schedule",
    category: "integration",
    destructive: false,
    idempotent: true,
    inputSchema: z.object({
      accountId: z.string().min(1),
      threadId: z.string().min(1),
      timeZone: z.string().min(1).optional(),
    }),
    outputSchema: RecordSchema,
    resource: (input) => `productivity:workflow:${input.accountId}:${input.threadId}`,
    paths: () => [],
    summary: (input) => `Prepare meeting plan from thread ${input.threadId}`,
    execute: async (input) => {
      const plan = await deps.productivity.workflow.prepare({
        accountId: input.accountId,
        threadId: input.threadId,
        ...(input.timeZone ? { timeZone: input.timeZone } : {}),
      });
      return {
        summary: plan.proposed
          ? `Prepared meeting '${plan.proposed.title}' at ${plan.proposed.startIso}; commit with planHash ${plan.planHash.slice(0, 12)}...`
          : `Meeting request needs clarification (${plan.request.ambiguityReasons.join(", ")})`,
        data: plan,
        evidence: [{ kind: "external_result", detail: { planHash: plan.planHash, slots: plan.slots.length } }],
      };
    },
  });

  const commitMeetingPlan = defineTool({
    name: "commit_meeting_plan",
    description: "Commit an approved meeting plan after re-validating live availability and the plan digest, then verify the created event.",
    capability: "schedule",
    category: "integration",
    destructive: true,
    idempotent: false,
    inputSchema: z.object({
      planId: z.string().min(1),
      planHash: z.string().length(64),
    }),
    outputSchema: RecordSchema,
    resource: (input) => `productivity:workflow:${input.planId}`,
    paths: () => [],
    summary: (input) => `Commit approved meeting plan ${input.planId}`,
    execute: async (input) => {
      const result = await deps.productivity.workflow.commit({
        planId: input.planId,
        planHash: input.planHash,
      });
      return {
        summary: `Created and verified calendar event '${result.event.title}' (${result.event.id})`,
        data: result,
        evidence: [{ kind: "provider_response", detail: { eventId: result.event.id } }],
      };
    },
  });

  const productivityRecommendations = defineTool({
    name: "productivity_recommendations",
    description: "Derive explainable, deduplicated deadline, conflict, reply and blocked-task recommendations. Recommendations never execute actions.",
    capability: "memory",
    category: "memory",
    destructive: false,
    idempotent: true,
    inputSchema: z.object({
      accountIds: z.array(z.string().min(1)).optional(),
      nowIso: z.string().min(1).optional(),
      maxRecommendations: z.number().int().min(1).max(20).optional(),
    }),
    outputSchema: RecordSchema,
    resource: () => "productivity:recommendations",
    paths: () => [],
    summary: () => "Derive productivity recommendations",
    execute: async (input) => {
      const briefing = await deps.productivity.generateDailyBriefing({
        ...(input.accountIds ? { accountIds: input.accountIds } : {}),
        ...(input.nowIso ? { nowIso: input.nowIso } : {}),
      });
      const recommendations = deriveProductivityRecommendations(briefing, {
        ...(input.nowIso ? { nowIso: input.nowIso } : {}),
        ...(input.maxRecommendations !== undefined ? { maxRecommendations: input.maxRecommendations } : {}),
      });
      return {
        summary: `${recommendations.length} recommendation(s); none were executed`,
        data: { recommendations },
        evidence: [{ kind: "search_results", detail: { count: recommendations.length } }],
      };
    },
  });

  const rememberSchedulingPreferenceTool = defineTool({
    name: "remember_scheduling_preference",
    description: "Persist an explicitly user-confirmed scheduling preference (time zone, working hours, buffer) in personal memory.",
    capability: "memory",
    category: "memory",
    destructive: false,
    idempotent: true,
    inputSchema: z.object({
      accountId: z.string().min(1),
      timeZone: z.string().min(1),
      workStartHour: z.number().int().min(0).max(23),
      workEndHour: z.number().int().min(1).max(23),
      bufferMinutes: z.number().int().min(0).max(120).default(0),
    }),
    outputSchema: RecordSchema,
    resource: (input) => `productivity:preferences:${input.accountId}`,
    paths: () => [],
    summary: (input) => `Remember scheduling preference for ${input.accountId}`,
    execute: async (input) => {
      if (!deps.memory) throw new AelvoError("TOOL_UNAVAILABLE", "Memory service unavailable");
      const item = rememberSchedulingPreference(deps.memory, {
        accountId: input.accountId,
        timeZone: input.timeZone,
        workStartHour: input.workStartHour,
        workEndHour: input.workEndHour,
        bufferMinutes: input.bufferMinutes,
      });
      return {
        summary: `Remembered scheduling preference for '${input.accountId}'`,
        data: { memoryId: item.id, accountId: input.accountId },
        evidence: [{ kind: "rows_affected", detail: { rows: 1 } }],
      };
    },
  });

  return [
    searchEmail,
    readEmailThread,
    prepareEmailDraft,
    createEmailDraft,
    sendEmail,
    listCalendarEvents,
    getCalendarAvailability,
    suggestMeetingSlots,
    createCalendarEvent,
    dailyBriefing,
    listPersonalTasks,
    createPersonalTask,
    completePersonalTask,
    searchDocuments,
    readDocument,
    resolveContact,
    syncEmail,
    downloadAttachment,
    prepareMeetingFromEmail,
    commitMeetingPlan,
    productivityRecommendations,
    rememberSchedulingPreferenceTool,
  ];
}

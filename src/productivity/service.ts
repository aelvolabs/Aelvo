import { createHash } from "node:crypto";
import type { CredentialService } from "../security/credentials/service.js";
import type { PathPolicy } from "../security/paths.js";
import { AelvoError } from "../shared/errors/index.js";
import type { Db } from "../storage/db.js";
import { AccountRegistry } from "./accounts.js";
import type {
  AvailabilityInterval,
  CalendarEvent,
  ContactEntry,
  DailyBriefing,
  EmailDraft,
  EmailMessage,
  EmailThread,
  PersonalTask,
  ProductivityDocument,
  TimeSlotCandidate,
} from "./contracts.js";
import { prioritizeTasks, resolveContact, scoreEmailPriority } from "./intelligence.js";
import {
  GoogleProductivityAdapter,
  hashDraftPayload,
  LocalProductivityAdapter,
  MicrosoftGraphAdapter,
  type ProductivityAdapter,
} from "./providers.js";
import { IsolatedAttachmentStore, type StoredAttachment } from "./attachments.js";
import { findFeasibleSlots } from "./scheduling.js";
import { runEmailIncrementalSync, SyncCursorStore, type IncrementalSyncResult } from "./sync.js";
import { MeetingWorkflowEngine } from "./workflow.js";

export class ProductivityService {
  readonly accounts: AccountRegistry;
  readonly local: LocalProductivityAdapter;
  readonly syncCursors: SyncCursorStore;
  readonly attachments: IsolatedAttachmentStore;
  readonly workflow: MeetingWorkflowEngine;
  private readonly google: ProductivityAdapter;
  private readonly microsoft: ProductivityAdapter;

  constructor(
    db: Db,
    private readonly credentials: CredentialService,
    paths: PathPolicy,
    adapters?: { readonly google?: ProductivityAdapter; readonly microsoft?: ProductivityAdapter },
  ) {
    this.accounts = new AccountRegistry(db, credentials);
    this.syncCursors = new SyncCursorStore(db);
    this.attachments = new IsolatedAttachmentStore();
    this.workflow = new MeetingWorkflowEngine(this);
    this.local = new LocalProductivityAdapter(db, paths);
    this.google = adapters?.google ?? new GoogleProductivityAdapter();
    this.microsoft = adapters?.microsoft ?? new MicrosoftGraphAdapter();

    // Ensure local Tier A account exists cleanly
    if (!this.accounts.getAccount("local")) {
      this.accounts.registerAccount({
        accountId: "local",
        provider: "local",
        displayName: "Local Workspace",
        credentialRef: "local",
        capabilities: ["tasks", "documents", "briefings"],
      });
    }
  }

  private async resolveAdapterAndToken(accountId: string, requiredScope?: string): Promise<{ adapter: ProductivityAdapter; token: string }> {
    const acct = this.accounts.assertAuthorizedAccount(accountId, requiredScope);
    if (acct.provider === "local") {
      throw new AelvoError("TOOL_UNAVAILABLE", "Local account does not provide external email/calendar transport");
    }
    const token = await this.credentials.find(acct.credentialRef);
    if (!token) {
      throw new AelvoError("PROVIDER_AUTH", `Missing credential '${acct.credentialRef}' for account '${accountId}'`);
    }
    return {
      adapter: acct.provider === "google" ? this.google : this.microsoft,
      token,
    };
  }

  async searchEmail(accountId: string, query: string, limit = 20): Promise<EmailMessage[]> {
    const cached = this.accounts.getCache<EmailMessage[]>(accountId, "mail", "search", `${query}:${limit}`);
    if (cached) return cached;
    const { adapter, token } = await this.resolveAdapterAndToken(accountId);
    if (!adapter.searchEmail) throw new AelvoError("TOOL_UNAVAILABLE", "Email search unsupported by provider");
    const msgs = await adapter.searchEmail(accountId, token, query, limit);
    this.accounts.setCache(accountId, "mail", "search", `${query}:${limit}`, msgs, 30_000);
    return msgs;
  }

  /**
   * Download one attachment into isolated temporary storage after metadata and
   * content checks. Nothing is executed or persisted in the workspace.
   */
  async downloadAttachment(input: {
    readonly accountId: string;
    readonly messageId: string;
    readonly attachmentId: string;
    readonly filename?: string;
    readonly mimeType?: string;
  }): Promise<StoredAttachment> {
    const { adapter, token } = await this.resolveAdapterAndToken(input.accountId);
    if (!adapter.getAttachmentBytes) {
      throw new AelvoError("TOOL_UNAVAILABLE", "Attachment download unsupported by provider");
    }
    const fetched = await adapter.getAttachmentBytes(
      input.accountId,
      token,
      input.messageId,
      input.attachmentId,
    );
    const filename = input.filename ?? fetched.filename ?? `attachment-${input.attachmentId}`;
    return this.attachments.store({
      filename,
      bytes: fetched.bytes,
      ...(input.mimeType ?? fetched.mimeType ? { mimeType: input.mimeType ?? fetched.mimeType! } : {}),
    });
  }

  close(): void {
    this.attachments.cleanup();
  }

  async readEmailThread(accountId: string, threadId: string): Promise<EmailThread> {
    const { adapter, token } = await this.resolveAdapterAndToken(accountId);
    if (!adapter.readEmailThread) throw new AelvoError("TOOL_UNAVAILABLE", "Thread read unsupported by provider");
    return adapter.readEmailThread(accountId, token, threadId);
  }

  /**
   * Bounded incremental inbox synchronization. Messages are kept in a bounded
   * account-scoped cache snapshot, never in a persistent full-mailbox table.
   */
  async syncEmail(accountId: string): Promise<IncrementalSyncResult> {
    const acct = this.accounts.assertAuthorizedAccount(accountId);
    if (!acct.scopes.includes("gmail.readonly") && acct.provider === "google") {
      throw new AelvoError("TOOL_DENIED", `Account '${accountId}' lacks required scope 'gmail.readonly'`);
    }
    const { adapter, token } = await this.resolveAdapterAndToken(accountId);
    if (!adapter.listEmailChanges) {
      throw new AelvoError("TOOL_UNAVAILABLE", "Incremental email sync unsupported by provider");
    }
    const snapshotKey = "inbox_snapshot";
    const provider = acct.provider;
    const loadSnapshot = (): EmailMessage[] =>
      this.accounts.getCache<EmailMessage[]>(accountId, provider, "mail", snapshotKey) ?? [];
    const saveSnapshot = (messages: readonly EmailMessage[]): void => {
      const merged = new Map(loadSnapshot().map((m) => [m.id, m] as const));
      for (const m of messages) merged.set(m.id, m);
      const bounded = [...merged.values()]
        .sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt))
        .slice(0, 50);
      this.accounts.setCache(accountId, provider, "mail", snapshotKey, bounded, 300_000);
    };

    return runEmailIncrementalSync({
      accountId,
      cursorStore: this.syncCursors,
      fetchChanges: (cursor, limit) => adapter.listEmailChanges!(accountId, token, cursor, limit),
      applyMessages: (messages) => saveSnapshot(messages),
      applyDeletions: (ids) => {
        const removed = new Set(ids);
        const remaining = loadSnapshot().filter((m) => !removed.has(m.id));
        this.accounts.setCache(accountId, provider, "mail", snapshotKey, remaining, 300_000);
      },
      pageLimit: 10,
      maxPages: 5,
    });
  }

  prepareEmailDraft(input: {
    readonly accountId: string;
    readonly to: readonly string[];
    readonly subject: string;
    readonly body: string;
    readonly replyToThreadId?: string;
  }): EmailDraft {
    this.accounts.assertAuthorizedAccount(input.accountId);
    const base = {
      accountId: input.accountId,
      to: [...input.to],
      subject: input.subject,
      body: input.body,
      ...(input.replyToThreadId ? { replyToThreadId: input.replyToThreadId } : {}),
    };
    return { ...base, targetHash: hashDraftPayload(base) };
  }

  async createEmailDraft(draft: EmailDraft): Promise<{ draftId: string }> {
    const { adapter, token } = await this.resolveAdapterAndToken(draft.accountId);
    if (!adapter.createEmailDraft) throw new AelvoError("TOOL_UNAVAILABLE", "Draft creation unsupported by provider");
    return adapter.createEmailDraft(draft.accountId, token, draft);
  }

  async sendEmail(draft: EmailDraft): Promise<{ messageId: string; mutationId: string }> {
    const existing = this.accounts.findUncertainOrSucceededMutation(draft.accountId, "send_email", draft.targetHash);
    if (existing) {
      throw new AelvoError(
        "EXECUTION_FAILED",
        `Refusing duplicate send_email: prior mutation ${existing.mutationId} has certainty=${existing.certainty}`,
      );
    }
    const { adapter, token } = await this.resolveAdapterAndToken(draft.accountId);
    if (!adapter.sendEmail) throw new AelvoError("TOOL_UNAVAILABLE", "Email send unsupported by provider");

    const mut = this.accounts.recordMutation({
      accountId: draft.accountId,
      operation: "send_email",
      targetHash: draft.targetHash,
      certainty: "dispatched",
    });
    try {
      const res = await adapter.sendEmail(draft.accountId, token, draft);
      this.accounts.recordMutation({
        mutationId: mut.mutationId,
        accountId: draft.accountId,
        operation: "send_email",
        targetHash: draft.targetHash,
        certainty: "confirmed_success",
        externalId: res.messageId,
      });
      this.accounts.invalidateAccountCache(draft.accountId, "search");
      return { messageId: res.messageId, mutationId: mut.mutationId };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.accounts.recordMutation({
        mutationId: mut.mutationId,
        accountId: draft.accountId,
        operation: "send_email",
        targetHash: draft.targetHash,
        certainty: "uncertain",
        errorMessage: msg,
      });
      throw err;
    }
  }

  async listCalendarEvents(accountId: string, startIso: string, endIso: string): Promise<CalendarEvent[]> {
    const { adapter, token } = await this.resolveAdapterAndToken(accountId);
    if (!adapter.listCalendarEvents) throw new AelvoError("TOOL_UNAVAILABLE", "Calendar list unsupported by provider");
    return adapter.listCalendarEvents(accountId, token, startIso, endIso);
  }

  async getCalendarAvailability(accountId: string, startIso: string, endIso: string): Promise<AvailabilityInterval[]> {
    const { adapter, token } = await this.resolveAdapterAndToken(accountId);
    if (adapter.getCalendarAvailability) {
      return adapter.getCalendarAvailability(accountId, token, startIso, endIso);
    }
    const events = await this.listCalendarEvents(accountId, startIso, endIso);
    return events
      .filter((e) => e.status !== "cancelled")
      .map((e) => ({ startMs: Date.parse(e.startIso), endMs: Date.parse(e.endIso) }));
  }

  async suggestMeetingSlots(options: {
    readonly accountId: string;
    readonly startIso: string;
    readonly endIso: string;
    readonly durationMinutes: number;
    readonly timeZone?: string;
    readonly bufferMinutes?: number;
  }): Promise<TimeSlotCandidate[]> {
    const busy = await this.getCalendarAvailability(options.accountId, options.startIso, options.endIso);
    return findFeasibleSlots({
      rangeStartIso: options.startIso,
      rangeEndIso: options.endIso,
      durationMinutes: options.durationMinutes,
      busyIntervals: busy,
      ...(options.timeZone ? { timeZone: options.timeZone } : {}),
      ...(options.bufferMinutes !== undefined ? { bufferMinutes: options.bufferMinutes } : {}),
    });
  }

  async createCalendarEvent(input: {
    readonly accountId: string;
    readonly calendarId?: string;
    readonly title: string;
    readonly startIso: string;
    readonly endIso: string;
    readonly timeZone: string;
    readonly attendees?: readonly string[];
  }): Promise<CalendarEvent> {
    const targetHash = createHash("sha256")
      .update(JSON.stringify({ a: input.accountId, t: input.title, s: input.startIso, e: input.endIso }))
      .digest("hex");
    const existing = this.accounts.findUncertainOrSucceededMutation(input.accountId, "create_calendar_event", targetHash);
    if (existing) {
      throw new AelvoError(
        "EXECUTION_FAILED",
        `Refusing duplicate create_calendar_event: prior mutation ${existing.mutationId} has certainty=${existing.certainty}`,
      );
    }
    const { adapter, token } = await this.resolveAdapterAndToken(input.accountId);
    if (!adapter.createCalendarEvent) throw new AelvoError("TOOL_UNAVAILABLE", "Event creation unsupported by provider");
    const mut = this.accounts.recordMutation({
      accountId: input.accountId,
      operation: "create_calendar_event",
      targetHash,
      certainty: "dispatched",
    });
    try {
      const ev = await adapter.createCalendarEvent(input.accountId, token, input);
      this.accounts.recordMutation({
        mutationId: mut.mutationId,
        accountId: input.accountId,
        operation: "create_calendar_event",
        targetHash,
        certainty: "confirmed_success",
        externalId: ev.id,
      });
      return ev;
    } catch (err) {
      this.accounts.recordMutation({
        mutationId: mut.mutationId,
        accountId: input.accountId,
        operation: "create_calendar_event",
        targetHash,
        certainty: "uncertain",
        errorMessage: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  async resolveAccountContact(accountId: string, query: string): Promise<{ resolved?: ContactEntry; ambiguous: boolean; candidates: readonly { contact: ContactEntry; score: number }[] }> {
    const { adapter, token } = await this.resolveAdapterAndToken(accountId);
    if (!adapter.listContacts) throw new AelvoError("TOOL_UNAVAILABLE", "Contact lookup unsupported by provider");
    const contacts = await adapter.listContacts(accountId, token, query);
    return resolveContact(contacts, query, accountId);
  }

  async searchDocuments(accountId: string, query: string, limit = 20): Promise<ProductivityDocument[]> {
    const acct = this.accounts.assertAuthorizedAccount(accountId);
    if (acct.provider === "local") {
      return this.local.searchDocuments(query, limit);
    }
    const { adapter, token } = await this.resolveAdapterAndToken(accountId);
    if (!adapter.searchDocuments) throw new AelvoError("TOOL_UNAVAILABLE", "Document search unsupported by provider");
    return adapter.searchDocuments(accountId, token, query, limit);
  }

  async readDocument(accountId: string, docId: string): Promise<{ document: ProductivityDocument; content: string }> {
    const acct = this.accounts.assertAuthorizedAccount(accountId);
    if (acct.provider === "local") {
      return this.local.readDocument(docId);
    }
    const { adapter, token } = await this.resolveAdapterAndToken(accountId);
    if (!adapter.readDocument) throw new AelvoError("TOOL_UNAVAILABLE", "Document read unsupported by provider");
    return adapter.readDocument(accountId, token, docId);
  }

  async generateDailyBriefing(options: { readonly accountIds?: readonly string[]; readonly nowIso?: string } = {}): Promise<DailyBriefing> {
    const nowMs = options.nowIso ? Date.parse(options.nowIso) : Date.now();
    const startIso = new Date(nowMs).toISOString();
    const endIso = new Date(nowMs + 24 * 3_600_000).toISOString();
    const accounts = options.accountIds
      ? options.accountIds.map((id) => this.accounts.getAccount(id)).filter((a): a is NonNullable<typeof a> => Boolean(a && a.status === "active"))
      : this.accounts.listAccounts().filter((a) => a.status === "active");

    const upcomingEvents: CalendarEvent[] = [];
    const priorityEmails: Array<{ message: EmailMessage; score: number; reasons: readonly string[] }> = [];
    const allTasks: PersonalTask[] = [...this.local.listTasks("local")];

    for (const acct of accounts) {
      if (acct.provider === "local") continue;
      try {
        const events = await this.listCalendarEvents(acct.accountId, startIso, endIso);
        upcomingEvents.push(...events);
      } catch {
        // Non-fatal if calendar unavailable
      }
      try {
        const msgs = await this.searchEmail(acct.accountId, "is:unread", 10);
        for (const m of msgs) {
          const ranked = scoreEmailPriority(m);
          priorityEmails.push({ message: m, score: ranked.score, reasons: ranked.reasons });
        }
      } catch {
        // Non-fatal if mail unavailable
      }
    }

    priorityEmails.sort((a, b) => b.score - a.score);
    const topTasks = prioritizeTasks(allTasks, nowMs).slice(0, 10);
    const summary = `Briefing: ${upcomingEvents.length} upcoming event(s), ${priorityEmails.length} unread priority email(s), ${topTasks.length} active task(s).`;

    return {
      generatedAt: startIso,
      accountIds: accounts.map((a) => a.accountId),
      upcomingEvents,
      priorityEmails: priorityEmails.slice(0, 10),
      topTasks,
      summary,
    };
  }
}

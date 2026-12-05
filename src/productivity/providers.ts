import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { assertSafePath, type PathPolicy } from "../security/paths.js";
import { AelvoError } from "../shared/errors/index.js";
import { newId } from "../shared/ids.js";
import type { Db } from "../storage/db.js";
import type {
  AvailabilityInterval,
  CalendarEvent,
  ContactEntry,
  EmailDraft,
  EmailMessage,
  EmailThread,
  PersonalTask,
  ProductivityDocument,
} from "./contracts.js";
import { extractDocumentText, documentFormatMimeType, detectDocumentFormat } from "./documents.js";
import { SyncCursorExpiredError, type EmailChangePage } from "./sync.js";

export interface ProductivityAdapter {
  searchEmail?(accountId: string, token: string, query: string, limit: number): Promise<EmailMessage[]>;
  listEmailChanges?(accountId: string, token: string, cursor: string | undefined, limit: number): Promise<EmailChangePage>;
  readEmailThread?(accountId: string, token: string, threadId: string): Promise<EmailThread>;
  createEmailDraft?(accountId: string, token: string, draft: EmailDraft): Promise<{ draftId: string }>;
  sendEmail?(accountId: string, token: string, draft: EmailDraft): Promise<{ messageId: string }>;
  listCalendarEvents?(accountId: string, token: string, startIso: string, endIso: string): Promise<CalendarEvent[]>;
  getCalendarAvailability?(accountId: string, token: string, startIso: string, endIso: string): Promise<AvailabilityInterval[]>;
  createCalendarEvent?(
    accountId: string,
    token: string,
    event: {
      readonly calendarId?: string;
      readonly title: string;
      readonly startIso: string;
      readonly endIso: string;
      readonly timeZone: string;
      readonly attendees?: readonly string[];
    },
  ): Promise<CalendarEvent>;
  updateCalendarEvent?(
    accountId: string,
    token: string,
    eventId: string,
    patch: { readonly title?: string; readonly startIso?: string; readonly endIso?: string; readonly revision?: string },
  ): Promise<CalendarEvent>;
  searchDocuments?(accountId: string, token: string, query: string, limit: number): Promise<ProductivityDocument[]>;
  readDocument?(accountId: string, token: string, docId: string): Promise<{ document: ProductivityDocument; content: string }>;
  listContacts?(accountId: string, token: string, query: string): Promise<ContactEntry[]>;
  getAttachmentBytes?(
    accountId: string,
    token: string,
    messageId: string,
    attachmentId: string,
  ): Promise<{ bytes: Buffer; filename?: string; mimeType?: string }>;
}

export class LocalProductivityAdapter {
  constructor(
    private readonly db: Db,
    private readonly paths: PathPolicy,
  ) {}

  listTasks(accountId = "local", status?: PersonalTask["status"]): PersonalTask[] {
    const rows = status
      ? this.db.all<Record<string, unknown>>(
          `SELECT * FROM personal_tasks WHERE account_id = ? AND status = ? ORDER BY priority DESC, created_at ASC`,
          [accountId, status],
        )
      : this.db.all<Record<string, unknown>>(
          `SELECT * FROM personal_tasks WHERE account_id = ? ORDER BY priority DESC, created_at ASC`,
          [accountId],
        );
    return rows.map((r: Record<string, unknown>) => this.mapTask(r));
  }

  createTask(input: {
    readonly accountId?: string;
    readonly title: string;
    readonly notes?: string;
    readonly priority?: number;
    readonly importance?: number;
    readonly dueAt?: string;
    readonly effortMinutes?: number;
    readonly dependencies?: readonly string[];
    readonly reminderAt?: string;
  }): PersonalTask {
    const id = newId("ptask");
    const now = new Date().toISOString();
    const accountId = input.accountId ?? "local";
    this.db.run(
      `INSERT INTO personal_tasks (id, account_id, title, notes, status, priority, importance, due_at, effort_minutes, dependencies_json, reminder_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        accountId,
        input.title,
        input.notes ?? "",
        Math.max(1, Math.min(5, input.priority ?? 2)),
        Math.max(1, Math.min(5, input.importance ?? 2)),
        input.dueAt ?? null,
        Math.max(5, input.effortMinutes ?? 30),
        JSON.stringify(input.dependencies ?? []),
        input.reminderAt ?? null,
        now,
        now,
      ],
    );
    return this.getTask(id)!;
  }

  getTask(id: string): PersonalTask | undefined {
    const row = this.db.get<Record<string, unknown>>(`SELECT * FROM personal_tasks WHERE id = ?`, [id]);
    return row ? this.mapTask(row) : undefined;
  }

  completeTask(id: string): PersonalTask {
    const existing = this.getTask(id);
    if (!existing) {
      throw new AelvoError("TOOL_NOT_FOUND", `Personal task '${id}' not found`);
    }
    const now = new Date().toISOString();
    this.db.run(`UPDATE personal_tasks SET status = 'completed', updated_at = ? WHERE id = ?`, [now, id]);
    return this.getTask(id)!;
  }

  searchDocuments(query: string, limit = 20): ProductivityDocument[] {
    const q = query.trim().toLowerCase();
    const results: ProductivityDocument[] = [];
    const walk = (dir: string, depth: number) => {
      if (depth > 3 || results.length >= limit) return;
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (results.length >= limit) break;
        if (ent.name.startsWith(".") || ent.name === "node_modules" || ent.name === "dist" || ent.name === "target") {
          continue;
        }
        const full = join(dir, ent.name);
        if (ent.isDirectory()) {
          walk(full, depth + 1);
        } else if (/\.(txt|md|csv|tsv|json|pdf|docx|xlsx)$/i.test(ent.name)) {
          if (!q || ent.name.toLowerCase().includes(q)) {
            const st = statSync(full);
            const rel = relative(this.paths.workspaceRoot, full);
            const format = detectDocumentFormat(ent.name);
            results.push({
              id: rel,
              accountId: "local",
              title: ent.name,
              mimeType: documentFormatMimeType(format),
              sizeBytes: st.size,
              modifiedAt: st.mtime.toISOString(),
              source: "workspace",
              untrusted: true,
            });
          }
        }
      }
    };
    walk(this.paths.workspaceRoot, 0);
    return results;
  }

  readDocument(relPath: string): { document: ProductivityDocument; content: string } {
    const safe = assertSafePath(relPath, this.paths);
    const st = statSync(safe);
    if (st.size > 8 * 1024 * 1024) {
      throw new AelvoError("TOOL_INPUT_INVALID", "Document exceeds the 8 MiB input limit");
    }
    const format = detectDocumentFormat(safe);
    const extracted = extractDocumentText({
      filename: safe,
      bytes: readFileSync(safe),
      maxInputBytes: 8 * 1024 * 1024,
      maxOutputBytes: 64_000,
    });
    return {
      document: {
        id: relPath,
        accountId: "local",
        title: relPath,
        mimeType: documentFormatMimeType(format),
        sizeBytes: st.size,
        modifiedAt: st.mtime.toISOString(),
        source: "workspace",
        excerpt: extracted.text.slice(0, 300),
        untrusted: true,
      },
      content: extracted.text,
    };
  }

  private mapTask(r: Record<string, unknown>): PersonalTask {
    return {
      id: String(r["id"]),
      accountId: String(r["account_id"]),
      title: String(r["title"]),
      notes: String(r["notes"] ?? ""),
      status: r["status"] as PersonalTask["status"],
      priority: Number(r["priority"] ?? 2),
      importance: Number(r["importance"] ?? 2),
      ...(typeof r["due_at"] === "string" ? { dueAt: r["due_at"] } : {}),
      effortMinutes: Number(r["effort_minutes"] ?? 30),
      dependencies: JSON.parse(String(r["dependencies_json"] ?? "[]")) as string[],
      ...(typeof r["reminder_at"] === "string" ? { reminderAt: r["reminder_at"] } : {}),
      ...(typeof r["external_id"] === "string" ? { externalId: r["external_id"] } : {}),
      ...(typeof r["revision"] === "string" ? { revision: r["revision"] } : {}),
      createdAt: String(r["created_at"]),
      updatedAt: String(r["updated_at"]),
    };
  }
}

export class GoogleProductivityAdapter implements ProductivityAdapter {
  constructor(
    private readonly fetchFn: typeof fetch = fetch,
    private readonly baseUrls = {
      gmail: "https://gmail.googleapis.com/gmail/v1",
      calendar: "https://www.googleapis.com/calendar/v3",
      drive: "https://www.googleapis.com/drive/v3",
      people: "https://people.googleapis.com/v1",
    },
  ) {}

  private async requestJson<T>(url: string, token: string, init?: RequestInit): Promise<T> {
    const resp = await this.fetchFn(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(init?.headers ?? {}),
      },
    });
    if (!resp.ok) {
      throw new AelvoError("PROVIDER_UNAVAILABLE", `Google API error HTTP ${resp.status}`);
    }
    return (await resp.json()) as T;
  }

  private mapMessage(accountId: string, m: Record<string, unknown>): EmailMessage {
    const headers = (((m["payload"] as Record<string, unknown> | undefined)?.["headers"] as
      | Array<{ name?: string; value?: string }>
      | undefined) ?? []);
    const header = (name: string) =>
      headers.find((h) => h.name?.toLowerCase() === name)?.value;
    const labels = Array.isArray(m["labelIds"]) ? (m["labelIds"] as string[]) : [];
    return {
      id: String(m["id"] ?? ""),
      threadId: String(m["threadId"] ?? m["id"] ?? ""),
      accountId,
      from: String(m["from"] ?? header("from") ?? ""),
      to: Array.isArray(m["to"])
        ? (m["to"] as string[])
        : (header("to") ?? "").split(",").map((v) => v.trim()).filter(Boolean),
      subject: String(m["subject"] ?? header("subject") ?? "(no subject)"),
      snippet: String(m["snippet"] ?? ""),
      ...(typeof m["bodyText"] === "string" ? { bodyText: m["bodyText"] } : {}),
      receivedAt: String(m["receivedAt"] ?? header("date") ?? new Date().toISOString()),
      unread: m["unread"] === undefined ? labels.includes("UNREAD") : Boolean(m["unread"]),
      labels,
      attachments: [],
      untrusted: true,
    };
  }

  async searchEmail(accountId: string, token: string, query: string, limit: number): Promise<EmailMessage[]> {
    const url = `${this.baseUrls.gmail}/users/me/messages?q=${encodeURIComponent(query)}&maxResults=${Math.min(50, limit)}`;
    const list = await this.requestJson<{ messages?: Array<Record<string, unknown>> }>(url, token);
    return (list.messages ?? []).map((m) => this.mapMessage(accountId, m));
  }

  async listEmailChanges(accountId: string, token: string, cursor: string | undefined, limit: number): Promise<EmailChangePage> {
    const max = Math.min(50, Math.max(1, limit));
    if (cursor === undefined) {
      const profile = await this.requestJson<{ historyId?: string | number }>(
        `${this.baseUrls.gmail}/users/me/profile`,
        token,
      );
      const nextCursor = String(profile.historyId ?? "");
      if (!nextCursor) {
        throw new AelvoError("PROVIDER_RESPONSE_INVALID", "Gmail profile omitted historyId for initial sync");
      }
      const list = await this.requestJson<{ messages?: Array<{ id?: string }> }>(
        `${this.baseUrls.gmail}/users/me/messages?labelIds=INBOX&maxResults=${max}`,
        token,
      );
      const messages: EmailMessage[] = [];
      for (const item of list.messages ?? []) {
        if (!item.id) continue;
        const full = await this.requestJson<Record<string, unknown>>(
          `${this.baseUrls.gmail}/users/me/messages/${encodeURIComponent(item.id)}?format=metadata`,
          token,
        );
        messages.push(this.mapMessage(accountId, full));
      }
      return { messages, nextCursor, more: false };
    }
    if (!/^\d{1,20}$/.test(cursor)) {
      throw new AelvoError("PROVIDER_RESPONSE_INVALID", "Stored Gmail history cursor is malformed");
    }
    const url = `${this.baseUrls.gmail}/users/me/history?startHistoryId=${cursor}&historyTypes=messageAdded&historyTypes=messageDeleted&maxResults=${max}`;
    const resp = await this.fetchFn(url, {
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    });
    if (resp.status === 404 || resp.status === 410) {
      throw new SyncCursorExpiredError(`Gmail history cursor '${cursor}' is no longer available`);
    }
    if (!resp.ok) {
      throw new AelvoError("PROVIDER_UNAVAILABLE", `Google API error HTTP ${resp.status}`);
    }
    const data = (await resp.json()) as {
      history?: Array<{
        messagesAdded?: Array<{ message?: { id?: string } }>;
        messagesDeleted?: Array<{ message?: { id?: string } }>;
      }>;
      historyId?: string | number;
    };
    const messages: EmailMessage[] = [];
    const deletedIds: string[] = [];
    for (const record of data.history ?? []) {
      for (const added of record.messagesAdded ?? []) {
        const id = added.message?.id;
        if (!id) continue;
        const full = await this.requestJson<Record<string, unknown>>(
          `${this.baseUrls.gmail}/users/me/messages/${encodeURIComponent(id)}?format=metadata`,
          token,
        );
        messages.push(this.mapMessage(accountId, full));
      }
      for (const removed of record.messagesDeleted ?? []) {
        if (removed.message?.id) deletedIds.push(removed.message.id);
      }
    }
    return {
      messages,
      deletedIds,
      nextCursor: String(data.historyId ?? cursor),
      more: false,
    };
  }

  async readEmailThread(accountId: string, token: string, threadId: string): Promise<EmailThread> {
    const url = `${this.baseUrls.gmail}/users/me/threads/${encodeURIComponent(threadId)}`;
    const data = await this.requestJson<{ id: string; subject?: string; messages?: Array<Record<string, unknown>> }>(url, token);
    const messages: EmailMessage[] = (data.messages ?? []).map((m) => ({
      id: String(m["id"] ?? ""),
      threadId: data.id,
      accountId,
      from: String(m["from"] ?? ""),
      to: Array.isArray(m["to"]) ? (m["to"] as string[]) : [],
      subject: String(m["subject"] ?? data.subject ?? ""),
      snippet: String(m["snippet"] ?? ""),
      ...(typeof m["bodyText"] === "string" ? { bodyText: m["bodyText"] } : {}),
      receivedAt: String(m["receivedAt"] ?? new Date().toISOString()),
      unread: Boolean(m["unread"]),
      labels: [],
      attachments: [],
      untrusted: true,
    }));
    return {
      id: data.id,
      accountId,
      subject: data.subject ?? messages[0]?.subject ?? "",
      messages,
      untrusted: true,
    };
  }

  async searchDocuments(accountId: string, token: string, query: string, limit: number): Promise<ProductivityDocument[]> {
    const escaped = query.replace(/'/g, "\\'");
    const q = `name contains '${escaped}' and trashed = false`;
    const url = `${this.baseUrls.drive}/files?q=${encodeURIComponent(q)}&pageSize=${Math.min(50, Math.max(1, limit))}&fields=files(id,name,mimeType,size,modifiedTime)`;
    const res = await this.requestJson<{ files?: Array<Record<string, unknown>> }>(url, token);
    return (res.files ?? []).map((file) => ({
      id: String(file["id"] ?? ""),
      accountId,
      title: String(file["name"] ?? "(untitled)"),
      mimeType: String(file["mimeType"] ?? "application/octet-stream"),
      sizeBytes: Number(file["size"] ?? 0),
      modifiedAt: String(file["modifiedTime"] ?? new Date().toISOString()),
      source: "google_drive",
      untrusted: true,
    }));
  }

  async readDocument(accountId: string, token: string, docId: string): Promise<{ document: ProductivityDocument; content: string }> {
    const meta = await this.requestJson<Record<string, unknown>>(
      `${this.baseUrls.drive}/files/${encodeURIComponent(docId)}?fields=id,name,mimeType,size,modifiedTime`,
      token,
    );
    const resp = await this.fetchFn(`${this.baseUrls.drive}/files/${encodeURIComponent(docId)}?alt=media`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!resp.ok) {
      throw new AelvoError("PROVIDER_UNAVAILABLE", `Google Drive download error HTTP ${resp.status}`);
    }
    const bytes = Buffer.from(await resp.arrayBuffer());
    const name = String(meta["name"] ?? docId);
    const mimeType = String(meta["mimeType"] ?? "application/octet-stream");
    const extracted = extractDocumentText({ filename: name, mimeType, bytes });
    return {
      document: {
        id: String(meta["id"] ?? docId),
        accountId,
        title: name,
        mimeType,
        sizeBytes: Number(meta["size"] ?? bytes.length),
        modifiedAt: String(meta["modifiedTime"] ?? new Date().toISOString()),
        source: "google_drive",
        excerpt: extracted.text.slice(0, 300),
        untrusted: true,
      },
      content: extracted.text,
    };
  }

  async createEmailDraft(_accountId: string, token: string, draft: EmailDraft): Promise<{ draftId: string }> {
    const rawMime = Buffer.from(
      `To: ${draft.to.join(", ")}\r\nSubject: ${draft.subject}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${draft.body}`,
      "utf8",
    ).toString("base64url");
    const res = await this.requestJson<{ id: string }>(`${this.baseUrls.gmail}/users/me/drafts`, token, {
      method: "POST",
      body: JSON.stringify({ message: { raw: rawMime, ...(draft.replyToThreadId ? { threadId: draft.replyToThreadId } : {}) } }),
    });
    return { draftId: res.id };
  }

  async sendEmail(_accountId: string, token: string, draft: EmailDraft): Promise<{ messageId: string }> {
    const rawMime = Buffer.from(
      `To: ${draft.to.join(", ")}\r\nSubject: ${draft.subject}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${draft.body}`,
      "utf8",
    ).toString("base64url");
    const res = await this.requestJson<{ id: string }>(`${this.baseUrls.gmail}/users/me/messages/send`, token, {
      method: "POST",
      body: JSON.stringify({ raw: rawMime, ...(draft.replyToThreadId ? { threadId: draft.replyToThreadId } : {}) }),
    });
    return { messageId: res.id };
  }

  async listCalendarEvents(accountId: string, token: string, startIso: string, endIso: string): Promise<CalendarEvent[]> {
    const url = `${this.baseUrls.calendar}/calendars/primary/events?timeMin=${encodeURIComponent(startIso)}&timeMax=${encodeURIComponent(endIso)}&singleEvents=true`;
    const res = await this.requestJson<{ items?: Array<Record<string, unknown>> }>(url, token);
    return (res.items ?? []).map((ev) => {
      const start = (ev["start"] as Record<string, unknown> | undefined) ?? {};
      const end = (ev["end"] as Record<string, unknown> | undefined) ?? {};
      return {
        id: String(ev["id"] ?? ""),
        calendarId: "primary",
        accountId,
        title: String(ev["summary"] ?? "(untitled)"),
        startIso: String(start["dateTime"] ?? start["date"] ?? startIso),
        endIso: String(end["dateTime"] ?? end["date"] ?? endIso),
        timeZone: String(start["timeZone"] ?? "UTC"),
        attendees: Array.isArray(ev["attendees"])
          ? (ev["attendees"] as Array<{ email?: string }>).map((a) => String(a.email ?? "")).filter(Boolean)
          : [],
        status: (ev["status"] as CalendarEvent["status"]) ?? "confirmed",
        ...(typeof ev["etag"] === "string" ? { revision: ev["etag"] } : {}),
      };
    });
  }

  async getCalendarAvailability(_accountId: string, token: string, startIso: string, endIso: string): Promise<AvailabilityInterval[]> {
    const res = await this.requestJson<{ calendars?: Record<string, { busy?: Array<{ start: string; end: string }> }> }>(
      `${this.baseUrls.calendar}/freeBusy`,
      token,
      {
        method: "POST",
        body: JSON.stringify({ timeMin: startIso, timeMax: endIso, items: [{ id: "primary" }] }),
      },
    );
    const busy = res.calendars?.["primary"]?.busy ?? [];
    return busy.map((b) => ({ startMs: Date.parse(b.start), endMs: Date.parse(b.end) }));
  }

  async createCalendarEvent(
    accountId: string,
    token: string,
    event: { readonly calendarId?: string; readonly title: string; readonly startIso: string; readonly endIso: string; readonly timeZone: string; readonly attendees?: readonly string[] },
  ): Promise<CalendarEvent> {
    const calId = event.calendarId ?? "primary";
    const res = await this.requestJson<Record<string, unknown>>(
      `${this.baseUrls.calendar}/calendars/${encodeURIComponent(calId)}/events`,
      token,
      {
        method: "POST",
        body: JSON.stringify({
          summary: event.title,
          start: { dateTime: event.startIso, timeZone: event.timeZone },
          end: { dateTime: event.endIso, timeZone: event.timeZone },
          ...(event.attendees ? { attendees: event.attendees.map((email) => ({ email })) } : {}),
        }),
      },
    );
    return {
      id: String(res["id"] ?? newId("gev")),
      calendarId: calId,
      accountId,
      title: event.title,
      startIso: event.startIso,
      endIso: event.endIso,
      timeZone: event.timeZone,
      attendees: [...(event.attendees ?? [])],
      status: "confirmed",
      ...(typeof res["etag"] === "string" ? { revision: res["etag"] } : {}),
    };
  }

  async getAttachmentBytes(
    _accountId: string,
    token: string,
    messageId: string,
    attachmentId: string,
  ): Promise<{ bytes: Buffer; mimeType?: string }> {
    const url = `${this.baseUrls.gmail}/users/me/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`;
    const data = await this.requestJson<{ data?: string; size?: number }>(url, token);
    const encoded = data.data ?? "";
    if (!encoded) {
      throw new AelvoError("PROVIDER_RESPONSE_INVALID", "Gmail attachment response omitted data");
    }
    return { bytes: Buffer.from(encoded, "base64url") };
  }

  async listContacts(accountId: string, token: string, query: string): Promise<ContactEntry[]> {
    const url = `${this.baseUrls.people}/people:searchContacts?query=${encodeURIComponent(query)}&readMask=names,emailAddresses`;
    const res = await this.requestJson<{ results?: Array<{ person?: Record<string, unknown> }> }>(url, token);
    return (res.results ?? []).map((r, i) => {
      const p = r.person ?? {};
      const names = (p["names"] as Array<{ displayName?: string }> | undefined) ?? [];
      const emails = (p["emailAddresses"] as Array<{ value?: string }> | undefined) ?? [];
      return {
        id: String(p["resourceName"] ?? `gcontact:${i}`),
        accountId,
        displayName: String(names[0]?.displayName ?? emails[0]?.value ?? "Contact"),
        email: String(emails[0]?.value ?? ""),
        aliases: [],
      };
    });
  }
}

export class MicrosoftGraphAdapter implements ProductivityAdapter {
  constructor(
    private readonly fetchFn: typeof fetch = fetch,
    private readonly baseUrl = "https://graph.microsoft.com/v1.0",
  ) {}

  private async requestJson<T>(url: string, token: string, init?: RequestInit): Promise<T> {
    const resp = await this.fetchFn(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(init?.headers ?? {}),
      },
    });
    if (!resp.ok) {
      throw new AelvoError("PROVIDER_UNAVAILABLE", `Microsoft Graph API error HTTP ${resp.status}`);
    }
    return (await resp.json()) as T;
  }

  async searchEmail(accountId: string, token: string, query: string, limit: number): Promise<EmailMessage[]> {
    const url = `${this.baseUrl}/me/messages?$search=${encodeURIComponent(`"${query}"`)}&$top=${Math.min(50, limit)}`;
    const res = await this.requestJson<{ value?: Array<Record<string, unknown>> }>(url, token);
    return (res.value ?? []).map((m) => ({
      id: String(m["id"] ?? ""),
      threadId: String(m["conversationId"] ?? m["id"] ?? ""),
      accountId,
      from: String(((m["from"] as Record<string, unknown> | undefined)?.["emailAddress"] as Record<string, unknown> | undefined)?.["address"] ?? ""),
      to: [],
      subject: String(m["subject"] ?? "(no subject)"),
      snippet: String(m["bodyPreview"] ?? ""),
      receivedAt: String(m["receivedDateTime"] ?? new Date().toISOString()),
      unread: m["isRead"] === false,
      labels: [],
      attachments: [],
      untrusted: true,
    }));
  }

  private mapMessage(accountId: string, m: Record<string, unknown>): EmailMessage {
    const from = ((m["from"] as Record<string, unknown> | undefined)?.["emailAddress"] as Record<string, unknown> | undefined)?.["address"];
    return {
      id: String(m["id"] ?? ""),
      threadId: String(m["conversationId"] ?? m["id"] ?? ""),
      accountId,
      from: String(from ?? ""),
      to: Array.isArray(m["toRecipients"])
        ? (m["toRecipients"] as Array<{ emailAddress?: { address?: string } }>)
            .map((r) => String(r.emailAddress?.address ?? ""))
            .filter(Boolean)
        : [],
      subject: String(m["subject"] ?? "(no subject)"),
      snippet: String(m["bodyPreview"] ?? ""),
      receivedAt: String(m["receivedDateTime"] ?? new Date().toISOString()),
      unread: m["isRead"] === false,
      labels: [],
      attachments: [],
      untrusted: true,
    };
  }

  async listEmailChanges(accountId: string, token: string, cursor: string | undefined, limit: number): Promise<EmailChangePage> {
    const max = Math.min(50, Math.max(1, limit));
    const startUrl = cursor ?? `${this.baseUrl}/me/mailFolders('Inbox')/messages/delta?$top=${max}`;
    if (cursor !== undefined) {
      let parsed: URL;
      try {
        parsed = new URL(cursor);
      } catch {
        throw new AelvoError("PROVIDER_RESPONSE_INVALID", "Stored Microsoft Graph delta cursor is not a URL");
      }
      if (parsed.origin !== new URL(this.baseUrl).origin) {
        throw new AelvoError("PROVIDER_RESPONSE_INVALID", "Graph delta cursor origin mismatch");
      }
    }
    const resp = await this.fetchFn(startUrl, {
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    });
    if (resp.status === 410) {
      throw new SyncCursorExpiredError("Microsoft Graph delta cursor expired");
    }
    if (!resp.ok) {
      throw new AelvoError("PROVIDER_UNAVAILABLE", `Microsoft Graph API error HTTP ${resp.status}`);
    }
    const data = (await resp.json()) as {
      value?: Array<Record<string, unknown>>;
      "@odata.deltaLink"?: string;
      "@odata.nextLink"?: string;
    };
    const messages: EmailMessage[] = [];
    const deletedIds: string[] = [];
    for (const item of data.value ?? []) {
      if (item["@removed"] !== undefined) {
        if (typeof item["id"] === "string") deletedIds.push(item["id"]);
        continue;
      }
      if (typeof item["id"] !== "string") continue;
      messages.push(this.mapMessage(accountId, item));
    }
    const deltaLink = data["@odata.deltaLink"];
    const nextLink = data["@odata.nextLink"];
    const nextCursor = deltaLink ?? nextLink ?? cursor;
    if (nextCursor === undefined) {
      throw new AelvoError("PROVIDER_RESPONSE_INVALID", "Microsoft Graph delta response omitted delta/next link");
    }
    if (deltaLink !== undefined && new URL(deltaLink).origin !== new URL(this.baseUrl).origin) {
      throw new AelvoError("PROVIDER_RESPONSE_INVALID", "Microsoft Graph delta link origin mismatch");
    }
    return { messages, deletedIds, nextCursor, more: nextLink !== undefined };
  }

  async searchDocuments(accountId: string, token: string, query: string, limit: number): Promise<ProductivityDocument[]> {
    const url = `${this.baseUrl}/me/drive/root/search(q='${encodeURIComponent(query).replace(/'/g, "''")}')?$top=${Math.min(50, Math.max(1, limit))}&$select=id,name,size,lastModifiedDateTime,file`;
    const res = await this.requestJson<{ value?: Array<Record<string, unknown>> }>(url, token);
    return (res.value ?? []).map((file) => ({
      id: String(file["id"] ?? ""),
      accountId,
      title: String(file["name"] ?? "(untitled)"),
      mimeType: String((file["file"] as Record<string, unknown> | undefined)?.["mimeType"] ?? "application/octet-stream"),
      sizeBytes: Number(file["size"] ?? 0),
      modifiedAt: String(file["lastModifiedDateTime"] ?? new Date().toISOString()),
      source: "onedrive",
      untrusted: true,
    }));
  }

  async readDocument(accountId: string, token: string, docId: string): Promise<{ document: ProductivityDocument; content: string }> {
    const meta = await this.requestJson<Record<string, unknown>>(
      `${this.baseUrl}/me/drive/items/${encodeURIComponent(docId)}?$select=id,name,size,lastModifiedDateTime,file`,
      token,
    );
    const resp = await this.fetchFn(`${this.baseUrl}/me/drive/items/${encodeURIComponent(docId)}/content`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!resp.ok) {
      throw new AelvoError("PROVIDER_UNAVAILABLE", `Microsoft Graph download error HTTP ${resp.status}`);
    }
    const bytes = Buffer.from(await resp.arrayBuffer());
    const name = String(meta["name"] ?? docId);
    const mimeType = String((meta["file"] as Record<string, unknown> | undefined)?.["mimeType"] ?? "application/octet-stream");
    const extracted = extractDocumentText({ filename: name, mimeType, bytes });
    return {
      document: {
        id: String(meta["id"] ?? docId),
        accountId,
        title: name,
        mimeType,
        sizeBytes: Number(meta["size"] ?? bytes.length),
        modifiedAt: String(meta["lastModifiedDateTime"] ?? new Date().toISOString()),
        source: "onedrive",
        excerpt: extracted.text.slice(0, 300),
        untrusted: true,
      },
      content: extracted.text,
    };
  }

  async listCalendarEvents(accountId: string, token: string, startIso: string, endIso: string): Promise<CalendarEvent[]> {
    const url = `${this.baseUrl}/me/calendarView?startDateTime=${encodeURIComponent(startIso)}&endDateTime=${encodeURIComponent(endIso)}`;
    const res = await this.requestJson<{ value?: Array<Record<string, unknown>> }>(url, token);
    return (res.value ?? []).map((ev) => ({
      id: String(ev["id"] ?? ""),
      calendarId: "primary",
      accountId,
      title: String(ev["subject"] ?? "(untitled)"),
      startIso: String((ev["start"] as Record<string, unknown> | undefined)?.["dateTime"] ?? startIso),
      endIso: String((ev["end"] as Record<string, unknown> | undefined)?.["dateTime"] ?? endIso),
      timeZone: String((ev["start"] as Record<string, unknown> | undefined)?.["timeZone"] ?? "UTC"),
      attendees: [],
      status: ev["isCancelled"] === true ? "cancelled" : "confirmed",
      ...(typeof ev["@odata.etag"] === "string" ? { revision: ev["@odata.etag"] } : {}),
    }));
  }

  async getAttachmentBytes(
    _accountId: string,
    token: string,
    messageId: string,
    attachmentId: string,
  ): Promise<{ bytes: Buffer; filename?: string; mimeType?: string }> {
    const url = `${this.baseUrl}/me/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}/$value`;
    const resp = await this.fetchFn(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!resp.ok) {
      throw new AelvoError("PROVIDER_UNAVAILABLE", `Microsoft Graph API error HTTP ${resp.status}`);
    }
    const disposition = resp.headers.get("content-disposition") ?? "";
    const filename = /filename="?([^";]+)"?/i.exec(disposition)?.[1];
    const contentType = resp.headers.get("content-type") ?? undefined;
    return {
      bytes: Buffer.from(await resp.arrayBuffer()),
      ...(filename ? { filename } : {}),
      ...(contentType ? { mimeType: contentType.split(";")[0]!.trim() } : {}),
    };
  }

  async listContacts(accountId: string, token: string, query: string): Promise<ContactEntry[]> {
    const url = `${this.baseUrl}/me/contacts?$search=${encodeURIComponent(`"${query}"`)}`;
    const res = await this.requestJson<{ value?: Array<Record<string, unknown>> }>(url, token);
    return (res.value ?? []).map((c) => {
      const emails = (c["emailAddresses"] as Array<{ address?: string }> | undefined) ?? [];
      return {
        id: String(c["id"] ?? ""),
        accountId,
        displayName: String(c["displayName"] ?? ""),
        email: String(emails[0]?.address ?? ""),
        aliases: [],
      };
    });
  }
}

export function hashDraftPayload(draft: Omit<EmailDraft, "targetHash">): string {
  return createHash("sha256")
    .update(JSON.stringify({ accountId: draft.accountId, to: [...draft.to].sort(), subject: draft.subject, body: draft.body }))
    .digest("hex");
}

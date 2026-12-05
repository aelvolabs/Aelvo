export type ProductivityProviderKind = "local" | "google" | "microsoft" | "mcp";

export type AccountStatus = "active" | "expired" | "revoked" | "error";

export interface ProductivityAccount {
  readonly accountId: string;
  readonly provider: ProductivityProviderKind;
  readonly displayName: string;
  readonly tenantId: string;
  readonly workspaceScope: string;
  readonly credentialRef: string;
  readonly scopes: readonly string[];
  readonly capabilities: readonly string[];
  readonly status: AccountStatus;
  readonly tokenExpiresAt?: string;
  readonly lastVerifiedAt?: string;
  readonly configVersion: number;
  readonly revokedAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface EmailAttachmentMeta {
  readonly id: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

export interface EmailMessage {
  readonly id: string;
  readonly threadId: string;
  readonly accountId: string;
  readonly from: string;
  readonly to: readonly string[];
  readonly subject: string;
  readonly snippet: string;
  readonly bodyText?: string;
  readonly receivedAt: string;
  readonly unread: boolean;
  readonly labels: readonly string[];
  readonly attachments: readonly EmailAttachmentMeta[];
  readonly untrusted: true;
}

export interface EmailThread {
  readonly id: string;
  readonly accountId: string;
  readonly subject: string;
  readonly messages: readonly EmailMessage[];
  readonly untrusted: true;
}

export interface EmailDraft {
  readonly draftId?: string;
  readonly accountId: string;
  readonly to: readonly string[];
  readonly subject: string;
  readonly body: string;
  readonly replyToThreadId?: string;
  readonly targetHash: string;
}

export interface AvailabilityInterval {
  readonly startMs: number;
  readonly endMs: number;
}

export interface CalendarEvent {
  readonly id: string;
  readonly calendarId: string;
  readonly accountId: string;
  readonly title: string;
  readonly startIso: string;
  readonly endIso: string;
  readonly timeZone: string;
  readonly organizer?: string;
  readonly attendees: readonly string[];
  readonly status: "confirmed" | "tentative" | "cancelled";
  readonly revision?: string;
  readonly isAllDay?: boolean;
  readonly recurrenceRule?: string;
}

export interface TimeSlotCandidate {
  readonly startIso: string;
  readonly endIso: string;
  readonly durationMinutes: number;
  readonly cost: number;
  readonly reasons: readonly string[];
}

export interface PersonalTask {
  readonly id: string;
  readonly accountId: string;
  readonly title: string;
  readonly notes: string;
  readonly status: "pending" | "in_progress" | "completed" | "cancelled";
  readonly priority: number;
  readonly importance: number;
  readonly dueAt?: string;
  readonly effortMinutes: number;
  readonly dependencies: readonly string[];
  readonly reminderAt?: string;
  readonly externalId?: string;
  readonly revision?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ProductivityDocument {
  readonly id: string;
  readonly accountId: string;
  readonly title: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly modifiedAt: string;
  readonly revision?: string;
  readonly source: "workspace" | "google_drive" | "onedrive" | "mcp";
  readonly excerpt?: string;
  readonly untrusted: true;
}

export interface ContactEntry {
  readonly id: string;
  readonly accountId: string;
  readonly displayName: string;
  readonly email: string;
  readonly organization?: string;
  readonly aliases: readonly string[];
}

export type ExternalMutationCertainty =
  | "not_dispatched"
  | "dispatched"
  | "confirmed_success"
  | "confirmed_failed"
  | "partial"
  | "uncertain"
  | "cancelled_local"
  | "cancelled_remote";

export interface ExternalMutationRecord {
  readonly mutationId: string;
  readonly accountId: string;
  readonly operation: string;
  readonly targetHash: string;
  readonly certainty: ExternalMutationCertainty;
  readonly externalId?: string;
  readonly errorMessage?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface DailyBriefing {
  readonly generatedAt: string;
  readonly accountIds: readonly string[];
  readonly upcomingEvents: readonly CalendarEvent[];
  readonly priorityEmails: readonly { readonly message: EmailMessage; readonly score: number; readonly reasons: readonly string[] }[];
  readonly topTasks: readonly { readonly task: PersonalTask; readonly score: number }[];
  readonly summary: string;
}

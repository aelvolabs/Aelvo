import { basename } from "node:path";
import { AelvoError } from "../shared/errors/index.js";
import type { ContactEntry, EmailAttachmentMeta, EmailMessage, PersonalTask } from "./contracts.js";

const DANGEROUS_ATTACHMENT_EXTS = new Set([
  ".exe",
  ".bat",
  ".cmd",
  ".ps1",
  ".psm1",
  ".vbs",
  ".js",
  ".jse",
  ".msi",
  ".scr",
  ".hta",
  ".com",
  ".dll",
]);

export function validateAttachment(meta: EmailAttachmentMeta, maxBytes = 10 * 1024 * 1024): { safe: boolean; reason?: string } {
  if (!meta.filename || meta.filename.includes("..") || meta.filename.includes("/") || meta.filename.includes("\\")) {
    return { safe: false, reason: "Invalid or traversal attachment filename" };
  }
  const cleanName = basename(meta.filename).toLowerCase();
  for (const ext of DANGEROUS_ATTACHMENT_EXTS) {
    if (cleanName.endsWith(ext)) {
      return { safe: false, reason: `Blocked executable/script attachment extension '${ext}'` };
    }
  }
  if (meta.sizeBytes > maxBytes) {
    return { safe: false, reason: `Attachment exceeds maximum allowed size (${maxBytes} bytes)` };
  }
  return { safe: true };
}

export function scoreEmailPriority(
  msg: EmailMessage,
  options: { readonly queryKeywords?: readonly string[]; readonly importantSenders?: readonly string[] } = {},
): { score: number; reasons: string[] } {
  const text = `${msg.subject} ${msg.snippet} ${msg.bodyText ?? ""}`.toLowerCase();
  const reasons: string[] = [];

  // Deadline evidence (explicit date/deadline phrasing, not bare "urgent" hype)
  const hasExplicitDeadline =
    /\b(by|before|due)\s+(monday|tuesday|wednesday|thursday|friday|tomorrow|today|\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2})/i.test(
      text,
    );
  const deadlineScore = hasExplicitDeadline ? 1.0 : 0.0;
  if (hasExplicitDeadline) reasons.push("explicit_deadline");

  // Actionability (questions or direct action requests)
  const hasQuestionOrRequest =
    text.includes("?") || /\b(please review|could you|can you|confirm|approve|schedule|send)\b/i.test(text);
  const actionScore = hasQuestionOrRequest ? 1.0 : 0.0;
  if (hasQuestionOrRequest) reasons.push("action_requested");

  // Query relevance
  const kws = (options.queryKeywords ?? []).map((k) => k.toLowerCase()).filter(Boolean);
  const kwHits = kws.filter((k) => text.includes(k)).length;
  const relevanceScore = kws.length > 0 ? kwHits / kws.length : msg.unread ? 0.5 : 0.2;
  if (kwHits > 0) reasons.push("matches_topic");

  // Sender importance
  const important = (options.importantSenders ?? []).map((s) => s.toLowerCase());
  const senderScore = important.some((s) => msg.from.toLowerCase().includes(s)) ? 1.0 : 0.0;
  if (senderScore > 0) reasons.push("important_sender");

  const score = Number((0.35 * deadlineScore + 0.3 * actionScore + 0.2 * relevanceScore + 0.15 * senderScore).toFixed(4));
  return { score, reasons };
}

export function resolveContact(
  contacts: readonly ContactEntry[],
  query: string,
  accountId: string,
): { resolved?: ContactEntry; ambiguous: boolean; candidates: readonly { contact: ContactEntry; score: number }[] } {
  const q = query.trim().toLowerCase();
  if (!q) return { ambiguous: false, candidates: [] };

  // Enforce strict account isolation: never match contacts from another accountId
  const scoped = contacts.filter((c) => c.accountId === accountId);
  const scored = scoped
    .map((contact) => {
      const email = contact.email.toLowerCase();
      const name = contact.displayName.toLowerCase();
      let score = 0;
      if (email === q || name === q) score = 1.0;
      else if ((contact.aliases ?? []).some((a) => a.toLowerCase() === q)) score = 0.92;
      else if (name.startsWith(q) || email.startsWith(q)) score = 0.78;
      else if (name.includes(q) || email.includes(q)) score = 0.6;
      return { contact, score };
    })
    .filter((x) => x.score >= 0.5)
    .sort((a, b) => b.score - a.score);

  if (scored.length === 0) return { ambiguous: false, candidates: [] };
  const top = scored[0]!;
  const second = scored[1];
  if (second && top.score < 0.95 && top.score - second.score < 0.15) {
    return { ambiguous: true, candidates: scored.slice(0, 5) };
  }
  return { resolved: top.contact, ambiguous: false, candidates: scored.slice(0, 5) };
}

export function prioritizeTasks(tasks: readonly PersonalTask[], nowMs = Date.now()): Array<{ task: PersonalTask; score: number }> {
  const blockedByCount = new Map<string, number>();
  for (const t of tasks) {
    if (t.status === "completed" || t.status === "cancelled") continue;
    for (const dep of t.dependencies) {
      blockedByCount.set(dep, (blockedByCount.get(dep) ?? 0) + 1);
    }
  }

  return tasks
    .filter((t) => t.status !== "completed" && t.status !== "cancelled")
    .map((task) => {
      const impNorm = (task.importance - 1) / 4;
      const prioNorm = (task.priority - 1) / 4;
      let urgencyNorm = 0;
      if (task.dueAt) {
        const hoursLeft = (Date.parse(task.dueAt) - nowMs) / 3_600_000;
        urgencyNorm = hoursLeft <= 0 ? 1.0 : Math.max(0, Math.min(1, 1 - hoursLeft / 168));
      }
      const depBoost = Math.min(1, (blockedByCount.get(task.id) ?? 0) * 0.5);
      // Importance (0.35) + explicit priority (0.25) + deadline urgency (0.25) + unblocks-others (0.15)
      const score = Number((0.35 * impNorm + 0.25 * prioNorm + 0.25 * urgencyNorm + 0.15 * depBoost).toFixed(4));
      return { task, score };
    })
    .sort((a, b) => b.score - a.score);
}

export function sanitizeDocumentText(raw: string, maxBytes = 64_000): { text: string; truncated: boolean } {
  const cleaned = raw
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
  const buf = Buffer.from(cleaned, "utf8");
  if (buf.byteLength <= maxBytes) {
    return { text: cleaned, truncated: false };
  }
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}

export function assertValidDraftHash(draftHash: string, expectedHash: string): void {
  if (draftHash !== expectedHash) {
    throw new AelvoError("APPROVAL_DIGEST_MISMATCH", "Email draft changed after approval; re-approval required");
  }
}

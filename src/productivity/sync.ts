import { AelvoError } from "../shared/errors/index.js";
import type { Db } from "../storage/db.js";
import type { EmailMessage } from "./contracts.js";

/** Signals that a persisted cursor is no longer accepted by the provider. */
export class SyncCursorExpiredError extends AelvoError {
  constructor(message = "Provider rejected the stored sync cursor") {
    super("EXECUTION_FAILED", message);
    this.name = "SyncCursorExpiredError";
  }
}

export interface SyncCursorRecord {
  readonly accountId: string;
  readonly resourceType: string;
  readonly cursor: string;
  readonly updatedAt: string;
}

export class SyncCursorStore {
  constructor(private readonly db: Db) {}

  get(accountId: string, resourceType: string): SyncCursorRecord | undefined {
    const row = this.db.get<{ cursor: string; updated_at: string }>(
      `SELECT cursor, updated_at FROM productivity_sync_cursors WHERE account_id = ? AND resource_type = ?`,
      [accountId, resourceType],
    );
    return row
      ? { accountId, resourceType, cursor: row.cursor, updatedAt: row.updated_at }
      : undefined;
  }

  set(accountId: string, resourceType: string, cursor: string): void {
    if (!cursor.trim()) {
      throw new AelvoError("TASK_INVALID", "Sync cursor must not be empty");
    }
    this.db.run(
      `INSERT INTO productivity_sync_cursors (account_id, resource_type, cursor, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(account_id, resource_type) DO UPDATE SET
         cursor = excluded.cursor, updated_at = excluded.updated_at`,
      [accountId, resourceType, cursor, new Date().toISOString()],
    );
  }

  clear(accountId: string, resourceType?: string): void {
    if (resourceType) {
      this.db.run(
        `DELETE FROM productivity_sync_cursors WHERE account_id = ? AND resource_type = ?`,
        [accountId, resourceType],
      );
    } else {
      this.db.run(`DELETE FROM productivity_sync_cursors WHERE account_id = ?`, [accountId]);
    }
  }
}

export interface EmailChangePage {
  readonly messages: readonly EmailMessage[];
  readonly nextCursor: string;
  readonly deletedIds?: readonly string[];
  readonly more?: boolean;
}

export interface IncrementalSyncResult {
  readonly accountId: string;
  readonly added: number;
  readonly deleted: number;
  readonly pages: number;
  readonly fullResync: boolean;
  readonly cursor?: string;
}

export interface RunEmailSyncOptions {
  readonly accountId: string;
  readonly resourceType?: string;
  readonly cursorStore: SyncCursorStore;
  /** Fetch one page of changes; `undefined` cursor requests a full initial page. */
  fetchChanges(cursor: string | undefined, limit: number): Promise<EmailChangePage>;
  /** Persist newly discovered messages. Must be idempotent by message id. */
  applyMessages(messages: readonly EmailMessage[]): void | Promise<void>;
  /** Reconcile provider-reported deletions. */
  applyDeletions?(ids: readonly string[]): void | Promise<void>;
  readonly pageLimit?: number;
  readonly maxPages?: number;
}

/**
 * Bounded incremental email synchronization.
 *
 * - No stored cursor: performs a full initial page and stores the returned cursor.
 * - Expired/rejected cursor: clears it, then restarts once from a full page
 *   (never blindly retries the rejected cursor).
 * - Pages are bounded; the cursor advances only after each page is applied, so a
 *   crash cannot skip changes that were never persisted.
 */
export async function runEmailIncrementalSync(options: RunEmailSyncOptions): Promise<IncrementalSyncResult> {
  const resourceType = options.resourceType ?? "mail";
  const pageLimit = Math.max(1, Math.min(50, options.pageLimit ?? 10));
  const maxPages = Math.max(1, Math.min(20, options.maxPages ?? 5));
  const seen = new Set<string>();
  const deletions = new Set<string>();
  let added = 0;
  let pages = 0;
  let fullResync = false;
  let cursor = options.cursorStore.get(options.accountId, resourceType)?.cursor;

  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt === 1 && cursor !== undefined) {
      // The provider rejected the cursor on the first pass; restart cleanly.
      options.cursorStore.clear(options.accountId, resourceType);
      cursor = undefined;
      fullResync = true;
      seen.clear();
      deletions.clear();
      added = 0;
      pages = 0;
    }
    try {
      for (;;) {
        pages++;
        const page = await options.fetchChanges(cursor, pageLimit);
        for (const message of page.messages) {
          if (seen.has(message.id)) continue;
          seen.add(message.id);
          await options.applyMessages([message]);
          added++;
        }
        for (const id of page.deletedIds ?? []) {
          deletions.add(id);
        }
        cursor = page.nextCursor;
        options.cursorStore.set(options.accountId, resourceType, page.nextCursor);
        if (page.more !== true || pages >= maxPages) break;
      }
      if (deletions.size > 0) {
        await options.applyDeletions?.([...deletions]);
      }
      return {
        accountId: options.accountId,
        added,
        deleted: deletions.size,
        pages,
        fullResync,
        ...(cursor !== undefined ? { cursor } : {}),
      };
    } catch (error) {
      if (!(error instanceof SyncCursorExpiredError)) throw error;
      if (attempt === 1 || cursor === undefined) {
        options.cursorStore.clear(options.accountId, resourceType);
        throw error;
      }
    }
  }
  throw new AelvoError("EXECUTION_FAILED", "Incremental sync failed after cursor restart");
}

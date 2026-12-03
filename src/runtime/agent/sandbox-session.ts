import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createHash } from "node:crypto";

export interface PreImageSnapshot {
  readonly path: string;
  readonly existedBefore: boolean;
  readonly preHash: string | null;
  readonly preContent: Buffer | null;
  readonly currentExpectedHash: string | null;
}

export interface RollbackResult {
  readonly restored: readonly string[];
  readonly deleted: readonly string[];
  readonly conflicts: readonly string[];
}

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

/**
 * Controlled workspace file-snapshot & rollback session.
 * Fixes the historical Python `PersistentSandboxSession` bug by capturing
 * true pre-first-mutation file images *before* any write/edit/delete occurs,
 * and detects concurrent external edits before rolling back.
 */
export class PersistentSandboxSession {
  readonly sessionId: string;
  private readonly preImages = new Map<string, PreImageSnapshot>();
  private readonly maxBytes: number;
  private retainedBytes = 0;

  constructor(sessionId: string, maxBytes = 10 * 1024 * 1024) {
    this.sessionId = sessionId;
    this.maxBytes = maxBytes;
  }

  /** Capture true pre-mutation state before the first write/edit/delete on `filePath`. */
  capturePreMutation(filePath: string): void {
    const abs = resolve(filePath);
    if (this.preImages.has(abs)) return; // Already captured original pre-session image

    if (!existsSync(abs)) {
      this.preImages.set(abs, {
        path: abs,
        existedBefore: false,
        preHash: null,
        preContent: null,
        currentExpectedHash: null,
      });
      return;
    }

    const buf = readFileSync(abs);
    if (this.retainedBytes + buf.byteLength > this.maxBytes) {
      throw new Error(`Sandbox snapshot budget (${this.maxBytes} bytes) exceeded`);
    }
    this.retainedBytes += buf.byteLength;
    const h = sha256(buf);
    this.preImages.set(abs, {
      path: abs,
      existedBefore: true,
      preHash: h,
      preContent: buf,
      currentExpectedHash: h,
    });
  }

  /** Record the post-mutation hash so rollback can detect external user edits. */
  recordPostMutation(filePath: string): void {
    const abs = resolve(filePath);
    const prev = this.preImages.get(abs);
    if (!prev) return;
    const nextHash = existsSync(abs) ? sha256(readFileSync(abs)) : null;
    this.preImages.set(abs, { ...prev, currentExpectedHash: nextHash });
  }

  /**
   * Roll back tracked workspace mutations to their pre-session state.
   * Refuses to overwrite files modified externally since the tracked mutation.
   */
  rollbackAll(): RollbackResult {
    const restored: string[] = [];
    const deleted: string[] = [];
    const conflicts: string[] = [];

    for (const snap of this.preImages.values()) {
      const existsNow = existsSync(snap.path);
      const nowHash = existsNow ? sha256(readFileSync(snap.path)) : null;
      if (snap.currentExpectedHash !== null && nowHash !== snap.currentExpectedHash) {
        conflicts.push(snap.path);
        continue;
      }

      if (!snap.existedBefore) {
        if (existsNow) {
          rmSync(snap.path, { force: true });
          deleted.push(snap.path);
        }
      } else if (snap.preContent !== null) {
        mkdirSync(dirname(snap.path), { recursive: true });
        writeFileSync(snap.path, snap.preContent);
        restored.push(snap.path);
      }
    }

    return { restored, deleted, conflicts };
  }

  trackedFiles(): readonly string[] {
    return [...this.preImages.keys()];
  }
}

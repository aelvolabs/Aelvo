import { resolve } from "node:path";

/**
 * Async path-set mutual exclusion (adapted from `archive/runtime_next/engine/file_mutex.py`).
 * Prevents concurrent nodes from mutating overlapping canonical paths even when
 * no explicit DAG dependency exists between them.
 */
export class FileMutex {
  private readonly locked = new Set<string>();
  private readonly waiters: Array<() => void> = [];

  private normalizePaths(paths: readonly string[]): string[] {
    const out: string[] = [];
    for (const p of paths) {
      if (p.trim().length === 0) continue;
      const norm = resolve(p).toLowerCase();
      if (!out.includes(norm)) out.push(norm);
    }
    return out;
  }

  hasConflict(paths: readonly string[]): boolean {
    return this.normalizePaths(paths).some((p) => this.locked.has(p));
  }

  async acquire(paths: readonly string[], signal?: AbortSignal): Promise<() => void> {
    const normalized = this.normalizePaths(paths);
    if (normalized.length === 0) {
      return () => {};
    }

    while (normalized.some((p) => this.locked.has(p))) {
      if (signal?.aborted) {
        throw new Error("FileMutex acquire aborted");
      }
      await new Promise<void>((res, rej) => {
        const onWake = () => {
          signal?.removeEventListener("abort", onAbort);
          res();
        };
        const onAbort = () => {
          const idx = this.waiters.indexOf(onWake);
          if (idx >= 0) this.waiters.splice(idx, 1);
          rej(new Error("FileMutex acquire aborted"));
        };
        this.waiters.push(onWake);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }

    for (const p of normalized) {
      this.locked.add(p);
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const p of normalized) {
        this.locked.delete(p);
      }
      const queued = this.waiters.splice(0, this.waiters.length);
      for (const wake of queued) {
        wake();
      }
    };
  }

  snapshot(): readonly string[] {
    return [...this.locked];
  }
}

import { hashContent } from "./units.js";

export interface StoredToolResult {
  readonly handle: string;
  readonly toolName: string;
  readonly resourceKey?: string;
  readonly contentHash: string;
  readonly fullText: string;
  readonly summaryText: string;
  readonly storedAt: string;
  readonly bytes: number;
  superseded: boolean;
}

export interface FormattedToolPayload {
  readonly handle: string;
  readonly text: string;
  readonly truncated: boolean;
  readonly deduplicated: boolean;
}

/**
 * Retains full tool outputs outside immediate model context, deduplicates
 * exact repeated payloads, tracks resource superseding/invalidations, and
 * supports targeted rehydration by handle.
 */
export class ToolResultContextStore {
  private readonly byHandle = new Map<string, StoredToolResult>();
  private readonly byHash = new Map<string, string>();
  private readonly latestByResource = new Map<string, string>();
  private readonly maxEntries: number;
  private readonly excerptChars: number;
  private rehydrationCount = 0;

  constructor(options: { maxEntries?: number; excerptChars?: number } = {}) {
    this.maxEntries = Math.max(16, options.maxEntries ?? 256);
    this.excerptChars = Math.max(256, options.excerptChars ?? 1_600);
  }

  get rehydrations(): number {
    return this.rehydrationCount;
  }

  record(params: {
    readonly toolName: string;
    readonly resourceKey?: string;
    readonly data: unknown;
    readonly summary?: string;
  }): FormattedToolPayload {
    const fullText =
      typeof params.data === "string"
        ? params.data
        : JSON.stringify(params.data ?? null);
    const contentHash = hashContent(`${params.toolName}:${fullText}`);

    // Lossless exact deduplication
    const existingHandle = this.byHash.get(contentHash);
    if (existingHandle !== undefined) {
      const existing = this.byHandle.get(existingHandle)!;
      if (fullText.length > this.excerptChars) {
        return {
          handle: existingHandle,
          text: `[Untrusted tool output cached as ${existingHandle} (${existing.bytes} bytes); identical to earlier ${params.toolName} result. Summary: ${existing.summaryText}]`,
          truncated: true,
          deduplicated: true,
        };
      }
      return { handle: existingHandle, text: fullText, truncated: false, deduplicated: true };
    }

    // Supersede earlier observation on the same resource without deleting history
    if (params.resourceKey !== undefined) {
      const prevHandle = this.latestByResource.get(params.resourceKey);
      if (prevHandle !== undefined) {
        const prev = this.byHandle.get(prevHandle);
        if (prev) prev.superseded = true;
      }
    }

    const handle = `res_${contentHash}`;
    const truncated = fullText.length > this.excerptChars;
    const excerpt = truncated
      ? `${fullText.slice(0, Math.floor(this.excerptChars * 0.65))}\n...[TRUNCATED ${fullText.length - this.excerptChars} chars; full content retained under handle ${handle}]...\n${fullText.slice(-Math.floor(this.excerptChars * 0.35))}`
      : fullText;

    const entry: StoredToolResult = {
      handle,
      toolName: params.toolName,
      ...(params.resourceKey === undefined ? {} : { resourceKey: params.resourceKey }),
      contentHash,
      fullText,
      summaryText: params.summary ?? excerpt.slice(0, 240),
      storedAt: new Date().toISOString(),
      bytes: Buffer.byteLength(fullText, "utf8"),
      superseded: false,
    };

    if (this.byHandle.size >= this.maxEntries) {
      const oldestKey = this.byHandle.keys().next().value;
      if (oldestKey !== undefined) {
        const oldest = this.byHandle.get(oldestKey);
        this.byHandle.delete(oldestKey);
        if (oldest) this.byHash.delete(oldest.contentHash);
      }
    }

    this.byHandle.set(handle, entry);
    this.byHash.set(contentHash, handle);
    if (params.resourceKey !== undefined) {
      this.latestByResource.set(params.resourceKey, handle);
    }

    return { handle, text: excerpt, truncated, deduplicated: false };
  }

  rehydrate(handle: string): StoredToolResult | undefined {
    const entry = this.byHandle.get(handle);
    if (entry !== undefined) {
      this.rehydrationCount += 1;
    }
    return entry;
  }

  invalidateResource(resourceKey: string): number {
    let count = 0;
    for (const entry of this.byHandle.values()) {
      if (entry.resourceKey === resourceKey && !entry.superseded) {
        entry.superseded = true;
        count += 1;
      }
    }
    return count;
  }

  listHandles(): readonly StoredToolResult[] {
    return [...this.byHandle.values()];
  }
}

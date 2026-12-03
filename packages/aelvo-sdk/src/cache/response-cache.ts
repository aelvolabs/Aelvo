import { createHash } from "node:crypto";
import type { InferenceRequest, InferenceResponse } from "../contracts/inference.js";
import { CancellationError } from "../errors/sdk-error.js";

export type PrivacyPolicyMode = "standard" | "local-only" | "no-cache" | "no-remote-persistence";

export interface CacheKeyContext {
  readonly providerId: string;
  readonly endpointOrigin: string;
  readonly endpointBasePath?: string;
  readonly region?: string;
  readonly project?: string;
  readonly deployment?: string;
  readonly apiVersion?: string;
  readonly modelId: string;
  readonly modelVersion?: string;
  readonly tenantScope?: string;
  readonly credentialScope?: string;
  readonly privacy?: PrivacyPolicyMode;
}

export interface ResponseCacheOptions {
  readonly enabled?: boolean;
  readonly maxEntries?: number;
  readonly maxBytes?: number;
  readonly ttlMs?: number;
  readonly allowNonZeroTemperature?: boolean;
  readonly now?: () => number;
}

interface CacheEntry {
  readonly key: string;
  readonly response: InferenceResponse;
  readonly bytes: number;
  readonly expiresAtMs: number;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (value instanceof Uint8Array) {
    return `"u8:${Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64")}"`;
  }
  if (value instanceof Date) {
    return `"date:${value.toISOString()}"`;
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableJson(v)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`)
    .join(",")}}`;
}

function cloneResponse(response: InferenceResponse): InferenceResponse {
  return structuredClone(response);
}

/**
 * Checks whether a request is eligible for exact-match response caching.
 * Rejects tool-bearing requests, private/no-cache requests, grounding requests,
 * audio/video inputs, and non-zero or NaN temperature (unless explicitly opted in).
 */
export function isCacheEligibleRequest(
  request: InferenceRequest,
  context: CacheKeyContext,
  options: { readonly allowNonZeroTemperature?: boolean } = {},
): boolean {
  if (context.privacy === "no-cache" || context.privacy === "no-remote-persistence") {
    return false;
  }
  if (request.tools !== undefined && request.tools.length > 0) {
    return false;
  }
  if (request.options?.extensions?.["googleSearch"] !== undefined) {
    return false;
  }
  const temp = request.options?.temperature;
  if (temp !== undefined) {
    if (!Number.isFinite(temp)) return false;
    if (temp > 0 && options.allowNonZeroTemperature !== true) {
      return false;
    }
  }
  for (const msg of request.messages) {
    for (const part of msg.content) {
      if (
        part.type === "audio" ||
        part.type === "video" ||
        part.type === "tool_call" ||
        part.type === "tool_result"
      ) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Computes an opaque SHA-256 cache key isolating tenant, credential, provider,
 * endpoint, basePath, region, project, deployment, apiVersion, model, modelVersion,
 * privacy policy, and canonical request fields. Never exposes raw prompt text.
 */
export function buildResponseCacheKey(
  request: InferenceRequest,
  context: CacheKeyContext,
): string {
  const payload = {
    providerId: context.providerId,
    endpointOrigin: context.endpointOrigin,
    endpointBasePath: context.endpointBasePath ?? "",
    region: context.region ?? "",
    project: context.project ?? "",
    deployment: context.deployment ?? "",
    apiVersion: context.apiVersion ?? "",
    modelId: context.modelId,
    modelVersion: context.modelVersion ?? "",
    tenantScope: context.tenantScope ?? "default",
    credentialScope: context.credentialScope ?? "default",
    privacy: context.privacy ?? "standard",
    systemInstruction: request.systemInstruction ?? "",
    messages: request.messages,
    options: {
      temperature: request.options?.temperature,
      topP: request.options?.topP,
      topK: request.options?.topK,
      maxOutputTokens: request.options?.maxOutputTokens,
      stopSequences: request.options?.stopSequences,
      seed: request.options?.seed,
      structuredOutput: request.options?.structuredOutput,
      reasoning: request.options?.reasoning,
      extensions: request.options?.extensions,
    },
  };
  return createHash("sha256").update(stableJson(payload)).digest("hex");
}

/**
 * Bounded TTL + capacity + byte-size exact-response cache. Disabled by default.
 * Deep-clones entries to prevent cross-caller mutation and never marks cached
 * responses as fresh remote inference.
 */
export class ResponseCache {
  readonly enabled: boolean;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly ttlMs: number;
  private readonly allowNonZeroTemperature: boolean;
  private readonly now: () => number;
  private readonly entries = new Map<string, CacheEntry>();
  private totalBytes = 0;

  constructor(options: ResponseCacheOptions = {}) {
    this.enabled = options.enabled ?? false;
    this.maxEntries = Math.max(1, options.maxEntries ?? 256);
    this.maxBytes = Math.max(1024, options.maxBytes ?? 16 * 1024 * 1024);
    this.ttlMs = Math.max(100, options.ttlMs ?? 5 * 60_000);
    this.allowNonZeroTemperature = options.allowNonZeroTemperature ?? false;
    this.now = options.now ?? (() => Date.now());
  }

  get(
    request: InferenceRequest,
    context: CacheKeyContext,
  ): { readonly hit: boolean; readonly key?: string; readonly response?: InferenceResponse } {
    if (
      !this.enabled ||
      !isCacheEligibleRequest(request, context, {
        allowNonZeroTemperature: this.allowNonZeroTemperature,
      })
    ) {
      return { hit: false };
    }
    const key = buildResponseCacheKey(request, context);
    const entry = this.entries.get(key);
    if (entry === undefined) {
      return { hit: false, key };
    }
    if (this.now() >= entry.expiresAtMs) {
      this.entries.delete(key);
      this.totalBytes -= entry.bytes;
      return { hit: false, key };
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    const cloned = cloneResponse(entry.response);
    return {
      hit: true,
      key,
      response: {
        ...cloned,
        rawMetadata: {
          ...cloned.rawMetadata,
          cached: true,
          cacheKeyPrefix: key.slice(0, 12),
        },
      },
    };
  }

  set(
    request: InferenceRequest,
    context: CacheKeyContext,
    response: InferenceResponse,
  ): void {
    if (
      !this.enabled ||
      !isCacheEligibleRequest(request, context, {
        allowNonZeroTemperature: this.allowNonZeroTemperature,
      })
    ) {
      return;
    }
    const cloned = cloneResponse(response);
    const bytes = Buffer.byteLength(JSON.stringify(cloned), "utf8");
    if (bytes > this.maxBytes) return;

    const key = buildResponseCacheKey(request, context);
    const prev = this.entries.get(key);
    if (prev !== undefined) {
      this.entries.delete(key);
      this.totalBytes -= prev.bytes;
    }

    while (
      this.entries.size >= this.maxEntries ||
      this.totalBytes + bytes > this.maxBytes
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest !== undefined) this.totalBytes -= oldest.bytes;
    }

    this.entries.set(key, {
      key,
      response: cloned,
      bytes,
      expiresAtMs: this.now() + this.ttlMs,
    });
    this.totalBytes += bytes;
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  get size(): number {
    return this.entries.size;
  }

  get currentBytes(): number {
    return this.totalBytes;
  }
}

interface InFlightGroup<T> {
  readonly controller: AbortController;
  readonly promise: Promise<T>;
  waiterCount: number;
  aborted: boolean;
}

/**
 * Coalesces identical eligible in-flight requests while isolating per-consumer
 * cancellation: cancelling one consumer rejects only that consumer's promise
 * without aborting the shared execution unless every consumer cancels.
 */
export class RequestCoalescer {
  private readonly inFlight = new Map<string, InFlightGroup<unknown>>();

  async execute<T>(
    key: string,
    fn: (sharedSignal: AbortSignal) => Promise<T>,
    consumerSignal?: AbortSignal,
  ): Promise<T> {
    if (consumerSignal?.aborted) {
      throw new CancellationError("Coalesced request cancelled before joining", { stage: "request" });
    }

    let group = this.inFlight.get(key) as InFlightGroup<T> | undefined;
    if (group === undefined || group.aborted) {
      const controller = new AbortController();
      const newGroup: InFlightGroup<T> = {
        controller,
        promise: Promise.resolve(undefined as T),
        waiterCount: 0,
        aborted: false,
      };
      const promise = fn(controller.signal).finally(() => {
        if (this.inFlight.get(key) === newGroup) {
          this.inFlight.delete(key);
        }
      });
      void promise.catch(() => undefined);
      group = { ...newGroup, promise };
      // Keep reference identity consistent between inFlight map and finally check
      (group as { promise: Promise<T> }).promise = promise;
      this.inFlight.set(key, group);
      // Re-attach finally using exact `group` reference
      void promise.finally(() => {
        if (this.inFlight.get(key) === group) {
          this.inFlight.delete(key);
        }
      });
    }

    group.waiterCount += 1;

    return await new Promise<T>((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        if (consumerSignal !== undefined && onAbort !== undefined) {
          consumerSignal.removeEventListener("abort", onAbort);
        }
      };

      const onAbort =
        consumerSignal === undefined
          ? undefined
          : (): void => {
              if (settled) return;
              settled = true;
              group!.waiterCount -= 1;
              if (group!.waiterCount <= 0) {
                group!.aborted = true;
                if (this.inFlight.get(key) === group) {
                  this.inFlight.delete(key);
                }
                group!.controller.abort(consumerSignal.reason);
              }
              cleanup();
              reject(new CancellationError("Coalesced request consumer cancelled", { stage: "request" }));
            };

      if (consumerSignal !== undefined && onAbort !== undefined) {
        if (consumerSignal.aborted) {
          onAbort();
          return;
        }
        consumerSignal.addEventListener("abort", onAbort, { once: true });
      }

      group!.promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          group!.waiterCount -= 1;
          cleanup();
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          group!.waiterCount -= 1;
          cleanup();
          reject(err);
        },
      );
    });
  }

  get activeGroups(): number {
    return this.inFlight.size;
  }
}

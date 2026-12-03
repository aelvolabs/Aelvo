import { createHash } from "node:crypto";
import type { InferenceRequest, InferenceResponse } from "../contracts/inference.js";
import { CancellationError } from "../errors/sdk-error.js";

export type PrivacyPolicyMode = "standard" | "local-only" | "no-cache" | "no-remote-persistence";

export interface CacheKeyContext {
  readonly providerId: string;
  readonly endpointOrigin: string;
  readonly modelId: string;
  readonly modelVersion?: string;
  readonly tenantScope?: string;
  readonly credentialScope?: string;
  readonly privacy?: PrivacyPolicyMode;
}

export interface ResponseCacheOptions {
  readonly enabled?: boolean;
  readonly maxEntries?: number;
  readonly ttlMs?: number;
  readonly allowNonZeroTemperature?: boolean;
  readonly now?: () => number;
}

interface CacheEntry {
  readonly key: string;
  readonly response: InferenceResponse;
  readonly expiresAtMs: number;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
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

/**
 * Checks whether a request is eligible for exact-match response caching.
 * Rejects tool-bearing requests, private/no-cache requests, grounding requests,
 * audio/video inputs, and non-zero temperature (unless explicitly opted in).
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
  if (temp !== undefined && temp > 0 && options.allowNonZeroTemperature !== true) {
    return false;
  }
  for (const msg of request.messages) {
    for (const part of msg.content) {
      if (part.type === "audio" || part.type === "tool_call" || part.type === "tool_result") {
        return false;
      }
    }
  }
  return true;
}

/**
 * Computes an opaque SHA-256 cache key isolating provider, endpoint, model,
 * modelVersion, tenant/credential scope, privacy policy, and canonical request fields.
 * Never exposes raw prompt text in the returned key.
 */
export function buildResponseCacheKey(
  request: InferenceRequest,
  context: CacheKeyContext,
): string {
  const payload = {
    providerId: context.providerId,
    endpointOrigin: context.endpointOrigin,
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
 * Bounded TTL + capacity exact-response cache. Disabled by default.
 * Never marks cached responses as fresh remote inference.
 */
export class ResponseCache {
  readonly enabled: boolean;
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly allowNonZeroTemperature: boolean;
  private readonly now: () => number;
  private readonly entries = new Map<string, CacheEntry>();

  constructor(options: ResponseCacheOptions = {}) {
    this.enabled = options.enabled ?? false;
    this.maxEntries = Math.max(1, options.maxEntries ?? 256);
    this.ttlMs = Math.max(100, options.ttlMs ?? 5 * 60_000);
    this.allowNonZeroTemperature = options.allowNonZeroTemperature ?? false;
    this.now = options.now ?? (() => Date.now());
  }

  get(
    request: InferenceRequest,
    context: CacheKeyContext,
  ): { readonly hit: boolean; readonly key?: string; readonly response?: InferenceResponse } {
    if (!this.enabled || !isCacheEligibleRequest(request, context, { allowNonZeroTemperature: this.allowNonZeroTemperature })) {
      return { hit: false };
    }
    const key = buildResponseCacheKey(request, context);
    const entry = this.entries.get(key);
    if (entry === undefined) {
      return { hit: false, key };
    }
    if (this.now() >= entry.expiresAtMs) {
      this.entries.delete(key);
      return { hit: false, key };
    }
    // Refresh LRU order
    this.entries.delete(key);
    this.entries.set(key, entry);
    return {
      hit: true,
      key,
      response: {
        ...entry.response,
        rawMetadata: {
          ...entry.response.rawMetadata,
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
    if (!this.enabled || !isCacheEligibleRequest(request, context, { allowNonZeroTemperature: this.allowNonZeroTemperature })) {
      return;
    }
    const key = buildResponseCacheKey(request, context);
    if (!this.entries.has(key) && this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, {
      key,
      response,
      expiresAtMs: this.now() + this.ttlMs,
    });
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

interface InFlightGroup<T> {
  readonly controller: AbortController;
  readonly promise: Promise<T>;
  waiterCount: number;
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
    if (group === undefined) {
      const controller = new AbortController();
      const promise = fn(controller.signal).finally(() => {
        this.inFlight.delete(key);
      });
      void promise.catch(() => undefined);
      group = { controller, promise, waiterCount: 0 };
      this.inFlight.set(key, group);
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
                group!.controller.abort(consumerSignal.reason);
              }
              cleanup();
              reject(new CancellationError("Coalesced request consumer cancelled", { stage: "request" }));
            };

      if (consumerSignal !== undefined && onAbort !== undefined) {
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

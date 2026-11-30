import { performance } from "node:perf_hooks";
import { AelvoError } from "../../shared/errors/index.js";
import { canonicalJson, sha256 } from "../../shared/canonical.js";
import { classifyIpAddress } from "./address-policy.js";
import { resolveAndValidateDestination } from "./resolver.js";
import { detectConfiguredProxyEnv, NodePinnedTransport } from "./transport.js";
import { validateNetworkUrl } from "./url-policy.js";
import type {
  DnsResolver,
  HttpResponseData,
  NetworkMethod,
  NetworkPolicyRules,
  NetworkTransport,
  RedirectHop,
  ValidatedUrl,
} from "./types.js";

const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_DECOMPRESSED_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_HEADER_BYTES = 64 * 1024;
const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_PER_ORIGIN = 2;
const DEFAULT_MAX_CACHE_ENTRIES = 64;
const DEFAULT_MAX_CACHE_TTL_MS = 30_000;

const ALLOWED_TEXT_OR_WEB_MIMES = new Set([
  "text/html",
  "application/xhtml+xml",
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
  "application/ld+json",
  "application/xml",
  "text/xml",
  "application/rss+xml",
  "application/atom+xml",
]);

const FORBIDDEN_OUTBOUND_HEADERS = /^(authorization|proxy-authorization|cookie|x-goog-api-key|x-api-key|api-key)$/i;

export interface NetworkClientOptions {
  resolver?: DnsResolver;
  transport?: NetworkTransport;
  defaultRules?: NetworkPolicyRules;
  maxConcurrentPerOrigin?: number;
  maxCacheEntries?: number;
  defaultCacheTtlMs?: number;
  allowProxyEnvBypass?: false;
  authorizeDestination?: (url: ValidatedUrl, hopIndex: number) => void;
}

export interface NetworkFetchRequest {
  url: string;
  method?: NetworkMethod;
  headers?: Record<string, string>;
  rules?: NetworkPolicyRules;
  signal: AbortSignal;
  timeoutMs?: number;
  bypassCache?: boolean;
  /** Authorization scope/session/policyEpoch passed in for cache isolation & revalidation. */
  cacheContext?: {
    scope: string;
    sessionId: string;
    policyEpoch: number;
  };
  allowedMimeTypes?: readonly string[];
  allowAnyMimeForHead?: boolean;
  authorizeDestination?: (url: ValidatedUrl, hopIndex: number) => void;
}

interface HttpCacheEntry {
  policyEpoch: number;
  scope: string;
  sessionId: string;
  expiresAtMs: number;
  response: HttpResponseData;
}

export function isMimeAllowed(mime: string, allowed: readonly string[] | undefined): boolean {
  if (allowed !== undefined) {
    return allowed.includes(mime);
  }
  return ALLOWED_TEXT_OR_WEB_MIMES.has(mime) || mime.startsWith("text/");
}

function parseCacheControl(header: string | undefined): { cacheable: boolean; maxAgeMs?: number } {
  if (header === undefined || header.trim().length === 0) return { cacheable: true };
  const lower = header.toLowerCase();
  if (lower.includes("no-store") || lower.includes("no-cache") || lower.includes("private")) {
    return { cacheable: false };
  }
  const match = /\bmax-age=(\d+)\b/.exec(lower);
  if (match !== null) {
    const secs = Number(match[1]);
    if (!Number.isFinite(secs) || secs <= 0) return { cacheable: false };
    return { cacheable: true, maxAgeMs: secs * 1_000 };
  }
  return { cacheable: true };
}

function parseRetryAfterMs(header: string | undefined): number | undefined {
  if (header === undefined || header.trim().length === 0) return undefined;
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(10_000, seconds * 1_000);
  }
  const targetMs = Date.parse(header);
  if (Number.isFinite(targetMs)) {
    return Math.min(10_000, Math.max(0, targetMs - Date.now()));
  }
  return undefined;
}

/**
 * Authoritative outbound HTTP/HTTPS client for AELVO web tools.
 *
 * Security & resource invariants:
 *   - Supports strictly GET and HEAD.
 *   - Re-validates URL syntax, SSRF DNS/IP rules, protocol downgrade rules,
 *     loop limits, and caller policy authorization on every redirect hop.
 *   - Uses `NodePinnedTransport` (custom single-IP DNS lookup + peer IP verify).
 *   - Ignores unvalidated environment proxy variables cleanly.
 *   - Enforces per-origin concurrency caps and Cache-Control/session/epoch isolation.
 */
export class GovernedHttpClient {
  private readonly resolver: DnsResolver | undefined;
  private readonly transport: NetworkTransport;
  private readonly defaultRules: NetworkPolicyRules;
  private readonly maxPerOrigin: number;
  private readonly maxCacheEntries: number;
  private readonly defaultCacheTtlMs: number;
  private readonly activeByOrigin = new Map<string, number>();
  private readonly originWaiters = new Map<string, Array<() => void>>();
  private readonly cache = new Map<string, HttpCacheEntry>();
  private readonly activeControllers = new Set<AbortController>();

  constructor(options: NetworkClientOptions = {}) {
    this.resolver = options.resolver;
    this.defaultRules = options.defaultRules ?? {};
    this.transport =
      options.transport ??
      new NodePinnedTransport({
        allowTestTargets: this.defaultRules.allowTestTargets === true,
      });
    this.maxPerOrigin = Math.max(1, options.maxConcurrentPerOrigin ?? DEFAULT_MAX_PER_ORIGIN);
    this.maxCacheEntries = Math.max(8, options.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES);
    this.defaultCacheTtlMs = Math.max(1_000, options.defaultCacheTtlMs ?? DEFAULT_MAX_CACHE_TTL_MS);
  }

  /** Detect whether process environment defines proxies (never used directly by pinned transport). */
  configuredProxyVariables(): string[] {
    return detectConfiguredProxyEnv();
  }

  invalidateCache(): number {
    const count = this.cache.size;
    this.cache.clear();
    return count;
  }

  cacheSize(): number {
    return this.cache.size;
  }

  abortAll(reason = "Network operations aborted"): number {
    let count = 0;
    for (const controller of this.activeControllers) {
      if (!controller.signal.aborted) {
        controller.abort(new AelvoError("EXECUTION_ABORTED", reason));
        count += 1;
      }
    }
    return count;
  }

  private sanitizeHeaders(customHeaders: Record<string, string> | undefined, url: ValidatedUrl): Record<string, string> {
    const safe: Record<string, string> = {
      "user-agent": "AELVO-WebIntelligence/3.0 (+local-governed)",
      accept: "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5",
      "accept-encoding": "gzip, deflate, br",
      host: url.port === (url.protocol === "https:" ? 443 : 80) ? url.hostname : `${url.hostname}:${url.port}`,
    };
    if (customHeaders === undefined) return safe;
    for (const [k, v] of Object.entries(customHeaders)) {
      const trimmedKey = k.trim();
      if (trimmedKey.length === 0) continue;
      if (FORBIDDEN_OUTBOUND_HEADERS.test(trimmedKey)) {
        throw new AelvoError("TOOL_DENIED", `Outbound sensitive header "${trimmedKey}" is prohibited`);
      }
      if (/[\r\n]/.test(trimmedKey) || /[\r\n]/.test(v)) {
        throw new AelvoError("TOOL_INPUT_INVALID", "Header values cannot contain CRLF control characters");
      }
      safe[trimmedKey.toLowerCase()] = v;
    }
    return safe;
  }

  private async acquireOriginSlot(origin: string, signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) {
      throw new AelvoError("EXECUTION_ABORTED", "Network request cancelled while awaiting origin slot");
    }
    const active = this.activeByOrigin.get(origin) ?? 0;
    if (active < this.maxPerOrigin) {
      this.activeByOrigin.set(origin, active + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        this.releaseOriginSlot(origin);
      };
    }

    await new Promise<void>((resolve, reject) => {
      const queue = this.originWaiters.get(origin) ?? [];
      const wakeup = (): void => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = (): void => {
        const list = this.originWaiters.get(origin);
        if (list !== undefined) {
          const idx = list.indexOf(wakeup);
          if (idx >= 0) list.splice(idx, 1);
          if (list.length === 0) this.originWaiters.delete(origin);
        }
        reject(new AelvoError("EXECUTION_ABORTED", "Cancelled waiting for origin concurrency slot"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      queue.push(wakeup);
      this.originWaiters.set(origin, queue);
    });

    this.activeByOrigin.set(origin, (this.activeByOrigin.get(origin) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.releaseOriginSlot(origin);
    };
  }

  private releaseOriginSlot(origin: string): void {
    const active = this.activeByOrigin.get(origin) ?? 0;
    if (active <= 1) {
      this.activeByOrigin.delete(origin);
    } else {
      this.activeByOrigin.set(origin, active - 1);
    }
    const queue = this.originWaiters.get(origin);
    if (queue !== undefined && queue.length > 0) {
      const next = queue.shift();
      if (queue.length === 0) this.originWaiters.delete(origin);
      next?.();
    }
  }

  async fetch(request: NetworkFetchRequest): Promise<HttpResponseData> {
    const method: NetworkMethod = request.method ?? "GET";
    if (method !== "GET" && method !== "HEAD") {
      throw new AelvoError("TOOL_DENIED", `HTTP method "${method}" is not permitted; only GET and HEAD are allowed`);
    }

    const rules: NetworkPolicyRules = { ...this.defaultRules, ...request.rules };
    const initialUrl = validateNetworkUrl(request.url, rules);
    request.authorizeDestination?.(initialUrl, 0);

    const cacheKey =
      request.bypassCache !== true && request.cacheContext !== undefined
        ? sha256(
            canonicalJson({
              url: initialUrl.normalizedUrl,
              method,
              scope: request.cacheContext.scope,
              sessionId: request.cacheContext.sessionId,
              policyEpoch: request.cacheContext.policyEpoch,
              allowPlainHttp: rules.allowPlainHttp === true,
              allowedMimeTypes: request.allowedMimeTypes ?? null,
            }),
          )
        : undefined;

    if (cacheKey !== undefined && request.cacheContext !== undefined) {
      const cached = this.cache.get(cacheKey);
      if (cached !== undefined) {
        if (
          cached.expiresAtMs > Date.now() &&
          cached.policyEpoch === request.cacheContext.policyEpoch &&
          cached.scope === request.cacheContext.scope &&
          cached.sessionId === request.cacheContext.sessionId
        ) {
          this.cache.delete(cacheKey);
          this.cache.set(cacheKey, cached);
          return {
            ...cached.response,
            bodyBuffer: Buffer.from(cached.response.bodyBuffer),
            cached: true,
          };
        }
        this.cache.delete(cacheKey);
      }
    }

    const totalStart = performance.now();
    const overallDeadlineMs = Math.max(200, request.timeoutMs ?? rules.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const deadlineAt = totalStart + overallDeadlineMs;
    const maxRedirects = Math.max(0, Math.min(10, rules.maxRedirects ?? DEFAULT_MAX_REDIRECTS));
    const maxHeaderBytes = rules.maxHeaderBytes ?? DEFAULT_MAX_HEADER_BYTES;
    const maxResponseBytes = rules.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    const maxDecompressedBytes = rules.maxDecompressedBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES;
    const connectTimeoutMs = rules.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;

    const requestController = new AbortController();
    const forwardAbort = (): void => {
      if (!requestController.signal.aborted) {
        requestController.abort(request.signal.reason);
      }
    };
    if (request.signal.aborted) {
      forwardAbort();
    } else {
      request.signal.addEventListener("abort", forwardAbort, { once: true });
    }
    this.activeControllers.add(requestController);

    try {
      let currentUrl = initialUrl;
      const visited = new Set<string>([initialUrl.normalizedUrl]);
      const redirectChain: RedirectHop[] = [];
      let dnsMsTotal = 0;

      for (let hop = 0; hop <= maxRedirects; hop += 1) {
        const remainingMs = Math.max(50, Math.round(deadlineAt - performance.now()));
        if (performance.now() >= deadlineAt) {
          throw new AelvoError("EXECUTION_TIMEOUT", `Network operation exceeded ${overallDeadlineMs}ms deadline`);
        }

        const dnsResult = await resolveAndValidateDestination(currentUrl.hostname, {
          ...(this.resolver === undefined ? {} : { resolver: this.resolver }),
          ...(rules.allowTestTargets === true ? { allowTestTargets: true } : {}),
          timeoutMs: Math.min(connectTimeoutMs, remainingMs),
          signal: requestController.signal,
        });
        dnsMsTotal += dnsResult.durationMs;

        const pinnedAddress = dnsResult.addresses[0]!;
        const reqHeaders = this.sanitizeHeaders(
          hop === 0 ? request.headers : undefined, // Strip any custom headers across redirects
          currentUrl,
        );

        const releaseSlot = await this.acquireOriginSlot(currentUrl.origin, requestController.signal);
        let resp;
        try {
          resp = await this.executeWithTransientRetry(
            () =>
              this.transport.execute({
                url: currentUrl,
                method,
                pinnedAddress,
                headers: reqHeaders,
                connectTimeoutMs: Math.min(connectTimeoutMs, remainingMs),
                timeoutMs: Math.max(50, Math.round(deadlineAt - performance.now())),
                maxHeaderBytes,
                maxResponseBytes,
                maxDecompressedBytes,
                signal: requestController.signal,
              }),
            requestController.signal,
          );
        } finally {
          releaseSlot();
        }

        const peerCheck = classifyIpAddress(resp.connectedIp);
        if (rules.allowTestTargets !== true && (!peerCheck.allowed || peerCheck.canonicalIp !== pinnedAddress.classification.canonicalIp)) {
          throw new AelvoError(
            "TOOL_DENIED",
            `Transport connected peer IP "${resp.connectedIp}" violates pinned SSRF policy (expected "${pinnedAddress.address}")`,
          );
        }

      if (resp.statusCode >= 300 && resp.statusCode < 400) {
        if (hop >= maxRedirects) {
          throw new AelvoError("EXECUTION_FAILED", `Exceeded maximum redirect limit (${maxRedirects})`);
        }
        const location = resp.headers["location"];
        if (location === undefined || location.trim().length === 0) {
          throw new AelvoError("EXECUTION_FAILED", `Redirect response (${resp.statusCode}) omitted Location header`);
        }

        let resolvedTarget: string;
        try {
          resolvedTarget = new URL(location, currentUrl.normalizedUrl).href;
        } catch {
          throw new AelvoError("TOOL_INPUT_INVALID", `Malformed redirect Location: "${location}"`);
        }

        const nextUrl = validateNetworkUrl(resolvedTarget, rules);
        if (currentUrl.protocol === "https:" && nextUrl.protocol === "http:") {
          throw new AelvoError(
            "TOOL_DENIED",
            `HTTPS-to-HTTP redirect downgrade refused (${currentUrl.normalizedUrl} -> ${nextUrl.normalizedUrl})`,
          );
        }
        if (visited.has(nextUrl.normalizedUrl)) {
          throw new AelvoError("EXECUTION_FAILED", `Redirect loop detected at ${nextUrl.normalizedUrl}`);
        }
        request.authorizeDestination?.(nextUrl, hop + 1);

        visited.add(nextUrl.normalizedUrl);
        redirectChain.push({
          from: currentUrl.normalizedUrl,
          to: nextUrl.normalizedUrl,
          statusCode: resp.statusCode,
        });
        currentUrl = nextUrl;
        continue;
      }

      if (method !== "HEAD" && !isMimeAllowed(resp.contentType, request.allowedMimeTypes)) {
        throw new AelvoError(
          "TOOL_DENIED",
          `Unsupported response MIME type "${resp.contentType}"`,
        );
      }
      if (method === "HEAD" && request.allowAnyMimeForHead !== true && !isMimeAllowed(resp.contentType, request.allowedMimeTypes)) {
        // Metadata inspection permits reporting arbitrary contentType explicitly; fetch/read tools keep allowAnyMimeForHead=false.
      }

      const result: HttpResponseData = {
        statusCode: resp.statusCode,
        statusMessage: resp.statusMessage,
        headers: resp.headers,
        requestedUrl: initialUrl.normalizedUrl,
        finalUrl: currentUrl.normalizedUrl,
        redirectChain,
        connectedIp: resp.connectedIp,
        connectedFamily: resp.connectedFamily,
        contentType: resp.contentType,
        bodyBuffer: resp.bodyBuffer,
        wireBytes: resp.wireBytes,
        decompressedBytes: resp.decompressedBytes,
        truncated: resp.truncated,
        retrievedAt: new Date().toISOString(),
        timings: {
          dnsMs: Number(dnsMsTotal.toFixed(3)),
          ttfbMs: resp.ttfbMs,
          totalMs: Number((performance.now() - totalStart).toFixed(3)),
        },
        cached: false,
      };

      if (cacheKey !== undefined && request.cacheContext !== undefined && resp.statusCode >= 200 && resp.statusCode < 300) {
        const cc = parseCacheControl(resp.headers["cache-control"]);
        if (cc.cacheable) {
          const ttlMs = Math.min(this.defaultCacheTtlMs, cc.maxAgeMs ?? this.defaultCacheTtlMs);
          if (this.cache.has(cacheKey)) this.cache.delete(cacheKey);
          else if (this.cache.size >= this.maxCacheEntries) {
            const oldest = this.cache.keys().next().value;
            if (oldest !== undefined) this.cache.delete(oldest);
          }
          this.cache.set(cacheKey, {
            policyEpoch: request.cacheContext.policyEpoch,
            scope: request.cacheContext.scope,
            sessionId: request.cacheContext.sessionId,
            expiresAtMs: Date.now() + ttlMs,
            response: { ...result, bodyBuffer: Buffer.from(result.bodyBuffer) },
          });
        }
      }

      return result;
    }

      throw new AelvoError("EXECUTION_FAILED", `Exceeded maximum redirect limit (${maxRedirects})`);
    } finally {
      request.signal.removeEventListener("abort", forwardAbort);
      this.activeControllers.delete(requestController);
    }
  }

  private async executeWithTransientRetry<T extends { statusCode: number; headers: Record<string, string> }>(
    op: () => Promise<T>,
    signal: AbortSignal,
  ): Promise<T> {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (signal.aborted) throw new AelvoError("EXECUTION_ABORTED", "Network request cancelled");
      try {
        const res = await op();
        if (attempt === 0 && (res.statusCode === 429 || res.statusCode === 502 || res.statusCode === 503)) {
          const waitMs = parseRetryAfterMs(res.headers["retry-after"]) ?? 150;
          await abortableSleep(waitMs, signal);
          continue;
        }
        return res;
      } catch (err) {
        lastErr = err;
        const retryable = err instanceof AelvoError && err.retryable && err.code !== "TOOL_DENIED";
        if (!retryable || attempt === 1) throw err;
        await abortableSleep(150, signal);
      }
    }
    throw lastErr;
  }
}

async function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new AelvoError("EXECUTION_ABORTED", "Network sleep cancelled");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new AelvoError("EXECUTION_ABORTED", "Network wait cancelled"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

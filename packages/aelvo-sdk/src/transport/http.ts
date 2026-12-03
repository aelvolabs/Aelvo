import type { TelemetrySink } from "../contracts/telemetry.js";
import {
  AelvoSdkError,
  CancellationError,
  ConnectionError,
  ResponseSizeError,
  TimeoutError,
  classifyHttpFailure,
} from "../errors/sdk-error.js";
import { redactSecrets } from "../errors/redaction.js";
import { composeSignals } from "../core/cancellation.js";
import type { NormalizedEndpoint } from "./endpoint.js";
import { resolveEndpointPath } from "./endpoint.js";

export interface HttpRequestOptions {
  readonly providerId: string;
  readonly endpoint: NormalizedEndpoint;
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly query?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: unknown;
  readonly timeoutMs?: number;
  readonly bodyTimeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly signal?: AbortSignal;
  readonly extraSecrets?: readonly string[];
  readonly telemetry?: TelemetrySink;
}

export interface HttpResponseHead {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly requestId?: string;
}

export interface HttpJsonResponse<T = unknown> extends HttpResponseHead {
  readonly data: T;
  readonly bytesRead: number;
}

export interface HttpStreamResponse extends HttpResponseHead {
  readonly stream: AsyncIterable<Uint8Array>;
  close(): Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024; // 16 MiB post-decompression

export function normalizeHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

export function extractRequestId(headers: Readonly<Record<string, string>>): string | undefined {
  return (
    headers["x-request-id"] ??
    headers["request-id"] ??
    headers["x-goog-request-id"] ??
    headers["anthropic-request-id"] ??
    headers["cf-ray"]
  );
}

export function parseRetryAfterHeader(value: string | undefined): number | undefined {
  if (value === undefined || value.trim().length === 0) return undefined;
  const numeric = Number(value.trim());
  if (Number.isFinite(numeric) && numeric >= 0) {
    return Math.round(numeric * 1000);
  }
  const dateMs = Date.parse(value);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return undefined;
}

async function readBoundedBytes(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  providerId: string,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (body === null) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      if (signal.aborted) {
        await reader.cancel(signal.reason).catch(() => undefined);
        throw signal.reason instanceof Error
          ? signal.reason
          : new CancellationError("Request aborted during body read", { providerId });
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (value !== undefined) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel("Response size limit exceeded").catch(() => undefined);
          throw new ResponseSizeError(
            `Response body exceeded limit of ${maxBytes} decompressed bytes`,
            { providerId, stage: "response", details: { maxBytes, bytesReceived: total } },
          );
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * Shared Node.js 24+ fetch/Undici HTTP transport.
 *
 * Notes on transport semantics:
 * - Uses `redirect: "manual"` to guarantee credentials are never forwarded on
 *   redirects (especially cross-origin or HTTPS->HTTP).
 * - Node's `fetch` automatically decompresses gzip/deflate/br response bodies;
 *   `maxResponseBytes` is strictly enforced on the delivered decompressed byte stream.
 * - `fetch` does not expose underlying Undici pool internals or compressed wire byte counts.
 */
export class HttpTransport {
  private readonly defaultTimeoutMs: number;
  private readonly defaultMaxResponseBytes: number;
  private readonly fetchImpl: typeof fetch;

  constructor(
    options: {
      readonly defaultTimeoutMs?: number;
      readonly defaultMaxResponseBytes?: number;
      readonly fetchImpl?: typeof fetch;
    } = {},
  ) {
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.defaultMaxResponseBytes = options.defaultMaxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  async requestJson<T = unknown>(options: HttpRequestOptions): Promise<HttpJsonResponse<T>> {
    const startMs = performance.now();
    const maxBytes = options.maxResponseBytes ?? this.defaultMaxResponseBytes;
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const composed = composeSignals({
      ...(options.signal === undefined ? {} : { callerSignal: options.signal }),
      timeoutMs,
      providerId: options.providerId,
    });

    try {
      const response = await this.executeFetch(options, composed.signal, startMs);
      const headers = normalizeHeaders(response.headers);
      const requestId = extractRequestId(headers);

      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        throw new ConnectionError(
          `HTTP redirect (${response.status}) rejected to prevent credential leakage`,
          {
            providerId: options.providerId,
            httpStatus: response.status,
            ...(requestId === undefined ? {} : { requestId }),
            stage: "connect",
            retryable: false,
          },
        );
      }

      const effectiveMaxBytes = response.ok ? maxBytes : Math.min(maxBytes, 1024 * 1024);
      const rawBytes = await readBoundedBytes(response.body, effectiveMaxBytes, options.providerId, composed.signal);
      const text = new TextDecoder("utf-8").decode(rawBytes);

      if (!response.ok) {
        const retryAfterMs = parseRetryAfterHeader(headers["retry-after"]);
        throw classifyHttpFailure({
          providerId: options.providerId,
          status: response.status,
          message: text || `HTTP ${response.status}`,
          ...(requestId === undefined ? {} : { requestId }),
          ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
          ...(options.extraSecrets === undefined ? {} : { extraSecrets: options.extraSecrets }),
        });
      }

      let data: T;
      try {
        data = text.length === 0 ? ({} as T) : (JSON.parse(text) as T);
      } catch (cause) {
        throw classifyHttpFailure({
          providerId: options.providerId,
          status: 502,
          message: `Invalid JSON response body: ${cause instanceof Error ? cause.message : String(cause)}`,
          ...(requestId === undefined ? {} : { requestId }),
          stage: "response",
          ...(options.extraSecrets === undefined ? {} : { extraSecrets: options.extraSecrets }),
        });
      }

      return {
        status: response.status,
        headers,
        ...(requestId === undefined ? {} : { requestId }),
        data,
        bytesRead: rawBytes.byteLength,
      };
    } catch (err) {
      throw this.normalizeThrownError(err, options, composed.timedOut());
    } finally {
      composed.dispose();
    }
  }

  async requestStream(options: HttpRequestOptions): Promise<HttpStreamResponse> {
    const startMs = performance.now();
    const maxBytes = options.maxResponseBytes ?? this.defaultMaxResponseBytes;
    const timeoutMs = options.bodyTimeoutMs ?? options.timeoutMs ?? this.defaultTimeoutMs;
    const composed = composeSignals({
      ...(options.signal === undefined ? {} : { callerSignal: options.signal }),
      timeoutMs,
      providerId: options.providerId,
    });

    let response: Response;
    try {
      response = await this.executeFetch(options, composed.signal, startMs);
    } catch (err) {
      composed.dispose();
      throw this.normalizeThrownError(err, options, composed.timedOut());
    }

    const headers = normalizeHeaders(response.headers);
    const requestId = extractRequestId(headers);

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      composed.dispose();
      throw new ConnectionError(
        `HTTP redirect (${response.status}) rejected to prevent credential leakage`,
        {
          providerId: options.providerId,
          httpStatus: response.status,
          ...(requestId === undefined ? {} : { requestId }),
          stage: "connect",
          retryable: false,
        },
      );
    }

    if (!response.ok) {
      try {
        const errBytes = await readBoundedBytes(response.body, Math.min(maxBytes, 1024 * 1024), options.providerId, composed.signal);
        const errText = new TextDecoder("utf-8").decode(errBytes);
        const retryAfterMs = parseRetryAfterHeader(headers["retry-after"]);
        throw classifyHttpFailure({
          providerId: options.providerId,
          status: response.status,
          message: errText || `HTTP ${response.status}`,
          ...(requestId === undefined ? {} : { requestId }),
          ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
          ...(options.extraSecrets === undefined ? {} : { extraSecrets: options.extraSecrets }),
        });
      } finally {
        composed.dispose();
      }
    }

    const body = response.body;
    let closed = false;
    let totalBytes = 0;
    let activeReader: ReadableStreamDefaultReader<Uint8Array> | undefined;

    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      composed.dispose();
      if (activeReader !== undefined) {
        await activeReader.cancel().catch(() => undefined);
      } else if (body !== null && !body.locked) {
        await body.cancel().catch(() => undefined);
      }
    };

    const normalizeThrown = (err: unknown): never => {
      throw this.normalizeThrownError(err, options, composed.timedOut());
    };

    const stream: AsyncIterable<Uint8Array> = {
      async *[Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
        if (body === null) {
          await close();
          return;
        }
        const reader = body.getReader();
        activeReader = reader;
        try {
          while (true) {
            if (composed.signal.aborted) {
              normalizeThrown(composed.signal.reason);
            }
            const { done, value } = await reader.read();
            if (done) break;
            if (value !== undefined) {
              totalBytes += value.byteLength;
              if (totalBytes > maxBytes) {
                throw new ResponseSizeError(
                  `Streaming response exceeded limit of ${maxBytes} decompressed bytes`,
                  {
                    providerId: options.providerId,
                    stage: "stream_parse",
                    details: { maxBytes, bytesReceived: totalBytes },
                  },
                );
              }
              yield value;
            }
          }
        } catch (err) {
          normalizeThrown(err);
        } finally {
          activeReader = undefined;
          await reader.cancel().catch(() => undefined);
          reader.releaseLock();
          await close();
        }
      },
    };

    return {
      status: response.status,
      headers,
      ...(requestId === undefined ? {} : { requestId }),
      stream,
      close,
    };
  }

  private async executeFetch(
    options: HttpRequestOptions,
    signal: AbortSignal,
    startMs: number,
  ): Promise<Response> {
    const url = resolveEndpointPath(options.endpoint, options.path);
    if (options.query !== undefined) {
      for (const [k, v] of Object.entries(options.query)) {
        url.searchParams.set(k, v);
      }
    }

    const reqHeaders = new Headers(options.headers);
    let bodyPayload: string | undefined;
    if (options.body !== undefined) {
      if (!reqHeaders.has("content-type")) {
        reqHeaders.set("content-type", "application/json");
      }
      bodyPayload = JSON.stringify(options.body);
    }

    const response = await this.fetchImpl(url, {
      method: options.method,
      headers: reqHeaders,
      ...(bodyPayload === undefined ? {} : { body: bodyPayload }),
      redirect: "manual",
      signal,
    });

    const headers = normalizeHeaders(response.headers);
    const requestId = extractRequestId(headers);
    options.telemetry?.emit({
      type: "response_headers",
      providerId: options.providerId,
      status: response.status,
      ttfbMs: Math.round(performance.now() - startMs),
      ...(requestId === undefined ? {} : { requestId }),
    });

    return response;
  }

  private normalizeThrownError(
    err: unknown,
    options: HttpRequestOptions,
    timedOut: boolean,
  ): AelvoSdkError {
    if (err instanceof AelvoSdkError) return err;
    if (options.signal?.reason instanceof AelvoSdkError) return options.signal.reason;
    if (timedOut) {
      return new TimeoutError(`Request to provider "${options.providerId}" timed out`, {
        providerId: options.providerId,
        stage: "request",
        cause: err,
        ...(options.extraSecrets === undefined ? {} : { extraSecrets: options.extraSecrets }),
      });
    }
    if (options.signal?.aborted === true) {
      return new CancellationError("Request cancelled by caller", {
        providerId: options.providerId,
        stage: "cancellation",
        cause: err,
        ...(options.extraSecrets === undefined ? {} : { extraSecrets: options.extraSecrets }),
      });
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    return new ConnectionError(redactSecrets(rawMsg, options.extraSecrets), {
      providerId: options.providerId,
      stage: "connect",
      cause: err,
      ...(options.extraSecrets === undefined ? {} : { extraSecrets: options.extraSecrets }),
    });
  }
}

import { inspect } from "node:util";
import type { RealtimeConnectionState } from "../contracts/realtime.js";
import {
  CancellationError,
  InvalidConfigError,
  InvalidProtocolResponseError,
  ConnectionError,
  ResourceExhaustedError,
  TimeoutError,
} from "../errors/sdk-error.js";
import { redactSecrets } from "../errors/redaction.js";
import { BoundedAsyncQueue } from "../streaming/bounded-queue.js";
import type {
  RealtimeConnection,
  RealtimeConnectOptions,
  RealtimePayload,
  RealtimeTransport,
  RealtimeTransportFrame,
} from "./realtime.js";

export const DEFAULT_WS_CONNECT_TIMEOUT_MS = 15_000;
export const DEFAULT_WS_MAX_INBOUND_BYTES = 4 * 1024 * 1024;
export const DEFAULT_WS_MAX_SEND_QUEUE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_WS_MAX_EVENT_QUEUE_ITEMS = 1024;

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]";
}

function redactUrlSecrets(url: URL, extraSecrets: readonly string[] = []): string {
  const safe = new URL(url.toString());
  for (const param of ["key", "access_token", "token", "api_key"]) {
    if (safe.searchParams.has(param)) {
      safe.searchParams.set(param, "[REDACTED]");
    }
  }
  return redactSecrets(safe.toString(), extraSecrets);
}

function payloadByteLength(payload: RealtimePayload): number {
  return typeof payload === "string" ? Buffer.byteLength(payload, "utf8") : payload.byteLength;
}

async function normalizeMessageData(
  raw: unknown,
  maxBytes: number,
): Promise<{ readonly type: "text"; readonly data: string } | { readonly type: "binary"; readonly data: Uint8Array }> {
  if (typeof raw === "string") {
    const byteLen = Buffer.byteLength(raw, "utf8");
    if (byteLen > maxBytes) {
      throw new InvalidProtocolResponseError(
        `Inbound WebSocket text frame (${byteLen} bytes) exceeds maxInboundMessageBytes (${maxBytes})`,
        { stage: "stream_parse", details: { byteLen, maxBytes } },
      );
    }
    return { type: "text", data: raw };
  }
  if (raw instanceof ArrayBuffer) {
    if (raw.byteLength > maxBytes) {
      throw new InvalidProtocolResponseError(
        `Inbound WebSocket binary frame (${raw.byteLength} bytes) exceeds maxInboundMessageBytes (${maxBytes})`,
        { stage: "stream_parse", details: { byteLen: raw.byteLength, maxBytes } },
      );
    }
    return { type: "binary", data: new Uint8Array(raw) };
  }
  if (ArrayBuffer.isView(raw)) {
    if (raw.byteLength > maxBytes) {
      throw new InvalidProtocolResponseError(
        `Inbound WebSocket binary frame (${raw.byteLength} bytes) exceeds maxInboundMessageBytes (${maxBytes})`,
        { stage: "stream_parse", details: { byteLen: raw.byteLength, maxBytes } },
      );
    }
    return {
      type: "binary",
      data: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
    };
  }
  if (typeof Blob !== "undefined" && raw instanceof Blob) {
    if (raw.size > maxBytes) {
      throw new InvalidProtocolResponseError(
        `Inbound WebSocket Blob frame (${raw.size} bytes) exceeds maxInboundMessageBytes (${maxBytes})`,
        { stage: "stream_parse", details: { byteLen: raw.size, maxBytes } },
      );
    }
    const buf = new Uint8Array(await raw.arrayBuffer());
    return { type: "binary", data: buf };
  }
  throw new InvalidProtocolResponseError("Unsupported WebSocket frame payload type", {
    stage: "stream_parse",
  });
}

export interface WebSocketTransportOptions {
  readonly allowInsecureLocalWs?: boolean;
  readonly defaultConnectTimeoutMs?: number;
  readonly defaultMaxInboundMessageBytes?: number;
  readonly defaultMaxSendQueueBytes?: number;
  readonly defaultMaxEventQueueItems?: number;
}

class NodeWebSocketConnection implements RealtimeConnection {
  private currentState: RealtimeConnectionState = "connected";
  private readonly socket: WebSocket;
  private readonly queue: BoundedAsyncQueue<RealtimeTransportFrame>;
  private readonly maxInboundBytes: number;
  private readonly maxSendQueueBytes: number;
  private readonly extraSecrets: readonly string[];
  private readonly cleanups: Array<() => void> = [];
  private closed = false;

  constructor(params: {
    readonly socket: WebSocket;
    readonly maxInboundBytes: number;
    readonly maxSendQueueBytes: number;
    readonly maxEventQueueItems: number;
    readonly extraSecrets: readonly string[];
    readonly signal?: AbortSignal;
  }) {
    this.socket = params.socket;
    this.maxInboundBytes = params.maxInboundBytes;
    this.maxSendQueueBytes = params.maxSendQueueBytes;
    this.extraSecrets = params.extraSecrets;
    this.queue = new BoundedAsyncQueue<RealtimeTransportFrame>(params.maxEventQueueItems, () => {
      this.cleanup();
    });

    const onMessage = (event: MessageEvent): void => {
      if (this.closed) return;
      void normalizeMessageData(event.data, this.maxInboundBytes)
        .then((frame) => {
          if (this.closed) return;
          try {
            this.queue.push(frame);
          } catch (err) {
            const error = err instanceof Error ? err : new Error(String(err));
            this.queue.push({ type: "error", error });
            void this.close(1008, "Inbound queue overflow");
          }
        })
        .catch((err: unknown) => {
          if (this.closed) return;
          const error =
            err instanceof Error
              ? err
              : new InvalidProtocolResponseError(redactSecrets(String(err), this.extraSecrets), {
                  stage: "stream_parse",
                });
          try {
            this.queue.push({ type: "error", error });
          } catch {
            // Queue already full or ended
          }
          void this.close(1009, "Message too big");
        });
    };

    const onError = (event: Event): void => {
      if (this.closed) return;
      const errObj = (event as unknown as { error?: unknown; message?: string }).error;
      const msg =
        errObj instanceof Error
          ? errObj.message
          : (event as unknown as { message?: string }).message ?? "WebSocket transport error";
      const safeMsg = redactSecrets(msg, this.extraSecrets);
      try {
        this.queue.push({
          type: "error",
          error: new ConnectionError(safeMsg, { stage: "connect", retryable: true, cause: errObj }),
        });
      } catch {
        // Queue full or ended
      }
    };

    const onClose = (event: CloseEvent): void => {
      if (this.closed) return;
      this.closed = true;
      this.currentState = "closed";
      const safeReason = redactSecrets(event.reason || "", this.extraSecrets);
      try {
        this.queue.push({ type: "close", code: event.code, reason: safeReason });
      } catch {
        // Queue full or ended
      }
      this.queue.end();
      this.cleanup();
    };

    this.socket.addEventListener("message", onMessage);
    this.socket.addEventListener("error", onError);
    this.socket.addEventListener("close", onClose);
    this.cleanups.push(() => {
      this.socket.removeEventListener("message", onMessage);
      this.socket.removeEventListener("error", onError);
      this.socket.removeEventListener("close", onClose);
    });

    if (params.signal !== undefined) {
      if (params.signal.aborted) {
        void this.close(1000, "Aborted");
      } else {
        const onAbort = (): void => {
          void this.close(1000, "Aborted");
        };
        params.signal.addEventListener("abort", onAbort, { once: true });
        this.cleanups.push(() => params.signal?.removeEventListener("abort", onAbort));
      }
    }
  }

  get state(): RealtimeConnectionState {
    return this.currentState;
  }

  get bufferedBytes(): number {
    return this.socket.bufferedAmount;
  }

  async send(payload: RealtimePayload): Promise<void> {
    if (this.closed || this.socket.readyState !== WebSocket.OPEN) {
      throw new ConnectionError("WebSocket connection is not open", {
        stage: "request",
        retryable: true,
      });
    }
    const byteLen = payloadByteLength(payload);
    if (this.socket.bufferedAmount + byteLen > this.maxSendQueueBytes) {
      throw new ResourceExhaustedError(
        `WebSocket send buffer (${this.socket.bufferedAmount + byteLen} bytes) exceeds maxSendQueueBytes (${this.maxSendQueueBytes})`,
        {
          stage: "request",
          retryable: false,
          details: { bufferedAmount: this.socket.bufferedAmount, payloadBytes: byteLen },
        },
      );
    }
    try {
      this.socket.send(payload);
    } catch (err) {
      throw new ConnectionError(
        `WebSocket send failed: ${redactSecrets(err instanceof Error ? err.message : String(err), this.extraSecrets)}`,
        { stage: "request", retryable: true, cause: err },
      );
    }
  }

  async close(code = 1000, reason = "Normal closure"): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.currentState = "closing";
    try {
      if (
        this.socket.readyState === WebSocket.OPEN ||
        this.socket.readyState === WebSocket.CONNECTING
      ) {
        this.socket.close(code, reason.slice(0, 120));
      }
    } catch {
      // Idempotent close
    }
    this.currentState = "closed";
    this.queue.end();
    this.cleanup();
  }

  events(): AsyncIterable<RealtimeTransportFrame> {
    return this.queue;
  }

  [inspect.custom](): string {
    return `NodeWebSocketConnection(state=${this.currentState}, bufferedBytes=${this.bufferedBytes})`;
  }

  private cleanup(): void {
    for (const fn of this.cleanups.splice(0)) {
      try {
        fn();
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}

export class WebSocketRealtimeTransport implements RealtimeTransport {
  private readonly options: WebSocketTransportOptions;

  constructor(options: WebSocketTransportOptions = {}) {
    this.options = options;
  }

  async connect(options: RealtimeConnectOptions): Promise<RealtimeConnection> {
    const scheme = options.url.protocol.toLowerCase();
    const isLocal = isLoopbackHost(options.url.hostname);
    if (scheme !== "wss:") {
      if (scheme === "ws:" && isLocal && this.options.allowInsecureLocalWs !== false) {
        // Loopback ws:// allowed for local servers and deterministic tests
      } else {
        throw new InvalidConfigError(
          `Insecure or unsupported WebSocket scheme "${options.url.protocol}" for ${redactUrlSecrets(options.url, options.extraSecrets)}`,
          { stage: "connect" },
        );
      }
    }

    if (typeof globalThis.WebSocket !== "function") {
      throw new InvalidConfigError("Global WebSocket API is unavailable in this Node.js runtime", {
        stage: "connect",
      });
    }

    if (options.signal?.aborted) {
      throw new CancellationError("WebSocket connection aborted before dial", { stage: "connect" });
    }

    const connectTimeoutMs = options.connectTimeoutMs ?? this.options.defaultConnectTimeoutMs ?? DEFAULT_WS_CONNECT_TIMEOUT_MS;
    const maxInboundBytes =
      options.maxInboundMessageBytes ??
      this.options.defaultMaxInboundMessageBytes ??
      DEFAULT_WS_MAX_INBOUND_BYTES;
    const maxSendQueueBytes =
      options.maxSendQueueBytes ??
      this.options.defaultMaxSendQueueBytes ??
      DEFAULT_WS_MAX_SEND_QUEUE_BYTES;
    const maxEventQueueItems =
      options.maxEventQueueItems ??
      this.options.defaultMaxEventQueueItems ??
      DEFAULT_WS_MAX_EVENT_QUEUE_ITEMS;
    const extraSecrets = options.extraSecrets ?? [];

    const wsInit: { protocols?: string[]; headers?: Readonly<Record<string, string>> } = {};
    if (options.protocols !== undefined && options.protocols.length > 0) {
      wsInit.protocols = [...options.protocols];
    }
    if (options.headers !== undefined && Object.keys(options.headers).length > 0) {
      wsInit.headers = options.headers;
    }

    const socket =
      Object.keys(wsInit).length > 0
        ? new globalThis.WebSocket(
            options.url.toString(),
            wsInit as unknown as string | string[],
          )
        : new globalThis.WebSocket(options.url.toString());
    socket.binaryType = "arraybuffer";

    return await new Promise<RealtimeConnection>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanupListeners = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        socket.removeEventListener("open", onOpen);
        socket.removeEventListener("error", onError);
        socket.removeEventListener("close", onClose);
        options.signal?.removeEventListener("abort", onAbort);
      };

      const fail = (err: Error): void => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        try {
          socket.close(1000, "Connection failed");
        } catch {
          // Ignore close errors during failed dial
        }
        reject(err);
      };

      const onOpen = (): void => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        resolve(
          new NodeWebSocketConnection({
            socket,
            maxInboundBytes,
            maxSendQueueBytes,
            maxEventQueueItems,
            extraSecrets,
            ...(options.signal === undefined ? {} : { signal: options.signal }),
          }),
        );
      };

      const onError = (event: Event): void => {
        const rawMsg =
          (event as unknown as { error?: Error; message?: string }).error?.message ??
          (event as unknown as { message?: string }).message ??
          `WebSocket connection failed for ${redactUrlSecrets(options.url, extraSecrets)}`;
        fail(
          new ConnectionError(redactSecrets(rawMsg, extraSecrets), {
            stage: "connect",
            retryable: true,
          }),
        );
      };

      const onClose = (event: CloseEvent): void => {
        const safeReason = redactSecrets(event.reason || "", extraSecrets);
        fail(
          new ConnectionError(
            `WebSocket closed before open (code=${event.code}${safeReason ? `, reason=${safeReason}` : ""})`,
            {
              stage: "connect",
              retryable: event.code !== 1008 && event.code !== 1007,
              details: { code: event.code, reason: safeReason },
            },
          ),
        );
      };

      const onAbort = (): void => {
        fail(new CancellationError("WebSocket connection cancelled by caller", { stage: "connect" }));
      };

      if (connectTimeoutMs > 0 && Number.isFinite(connectTimeoutMs)) {
        timer = setTimeout(() => {
          fail(
            new TimeoutError(`WebSocket connection timed out after ${connectTimeoutMs}ms`, {
              stage: "connect",
              retryable: true,
            }),
          );
        }, connectTimeoutMs);
      }

      socket.addEventListener("open", onOpen);
      socket.addEventListener("error", onError);
      socket.addEventListener("close", onClose);
      options.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

export function createWebSocketTransport(
  options: WebSocketTransportOptions = {},
): WebSocketRealtimeTransport {
  return new WebSocketRealtimeTransport(options);
}

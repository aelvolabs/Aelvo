import { inspect } from "node:util";
import type WsWebSocket from "ws";
import type { RealtimeConnectionState } from "../contracts/realtime.js";
import {
  CancellationError,
  ConnectionError,
  InvalidConfigError,
  InvalidProtocolResponseError,
  ResourceExhaustedError,
  TimeoutError,
} from "../errors/sdk-error.js";
import { redactSecrets } from "../errors/redaction.js";
import { BoundedAsyncQueue } from "../streaming/bounded-queue.js";
import { isLoopbackHostname } from "./endpoint.js";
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
export const DEFAULT_WS_MAX_SEND_QUEUE_ITEMS = 512;
export const DEFAULT_WS_MAX_EVENT_QUEUE_ITEMS = 1024;

function redactUrlSecrets(url: URL, extraSecrets: readonly string[] = []): string {
  const safe = new URL(url.toString());
  if (safe.username) safe.username = "[REDACTED]";
  if (safe.password) safe.password = "[REDACTED]";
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

function truncateUtf8Bytes(str: string, maxBytes: number): string {
  if (Buffer.byteLength(str, "utf8") <= maxBytes) return str;
  let out = "";
  let used = 0;
  for (const ch of str) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (used + chBytes > maxBytes) break;
    out += ch;
    used += chBytes;
  }
  return out;
}

function normalizeWsMessage(
  data: Buffer | ArrayBuffer | Buffer[],
  isBinary: boolean,
  maxInboundBytes: number,
): RealtimeTransportFrame {
  let buf: Buffer;
  if (Buffer.isBuffer(data)) {
    buf = data;
  } else if (Array.isArray(data)) {
    buf = Buffer.concat(data);
  } else {
    buf = Buffer.from(data);
  }

  if (buf.byteLength > maxInboundBytes) {
    throw new InvalidProtocolResponseError(
      `WebSocket message (${buf.byteLength} bytes) exceeds maxInboundMessageBytes (${maxInboundBytes})`,
      { stage: "stream_parse", details: { bytes: buf.byteLength, maxInboundBytes } },
    );
  }

  if (!isBinary) {
    return { type: "text", data: buf.toString("utf8") };
  }
  return {
    type: "binary",
    data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
  };
}

class NodeWebSocketConnection implements RealtimeConnection {
  private readonly socket: WsWebSocket;
  private readonly maxInboundBytes: number;
  private readonly maxSendQueueBytes: number;
  private readonly maxSendQueueItems: number;
  private readonly extraSecrets: readonly string[];
  private readonly queue: BoundedAsyncQueue<RealtimeTransportFrame>;
  private readonly cleanups: Array<() => void> = [];
  private currentState: RealtimeConnectionState = "connected";
  private closed = false;
  private pendingSendItems = 0;
  private closeCode: number | undefined;
  private closeReason: string | undefined;

  constructor(params: {
    readonly socket: WsWebSocket;
    readonly maxInboundBytes: number;
    readonly maxSendQueueBytes: number;
    readonly maxSendQueueItems: number;
    readonly maxEventQueueItems: number;
    readonly extraSecrets: readonly string[];
    readonly signal?: AbortSignal;
  }) {
    this.socket = params.socket;
    this.maxInboundBytes = params.maxInboundBytes;
    this.maxSendQueueBytes = params.maxSendQueueBytes;
    this.maxSendQueueItems = params.maxSendQueueItems;
    this.extraSecrets = params.extraSecrets;
    this.queue = new BoundedAsyncQueue<RealtimeTransportFrame>(params.maxEventQueueItems, () => {
      void this.close(1000, "Consumer closed");
    });

    const onMessage = (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean): void => {
      if (this.closed) return;
      let frame: RealtimeTransportFrame;
      try {
        frame = normalizeWsMessage(data, isBinary, this.maxInboundBytes);
      } catch (err) {
        const error =
          err instanceof Error
            ? err
            : new InvalidProtocolResponseError(redactSecrets(String(err), this.extraSecrets), {
                stage: "stream_parse",
                extraSecrets: this.extraSecrets,
              });
        this.queue.end(error);
        void this.close(1009, "Message too big");
        return;
      }

      try {
        this.queue.push(frame);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        this.queue.end(error);
        void this.close(1008, "Inbound queue overflow");
      }
    };

    const onError = (err: Error): void => {
      if (this.closed) return;
      const rawMsg = err.message || "WebSocket transport error";
      const safeMsg = redactSecrets(rawMsg, this.extraSecrets);
      const mappedError = /max payload size exceeded/i.test(rawMsg)
        ? new InvalidProtocolResponseError(
            `WebSocket message exceeds maxInboundMessageBytes (${this.maxInboundBytes})`,
            { stage: "stream_parse", details: { maxInboundBytes: this.maxInboundBytes }, cause: err, extraSecrets: this.extraSecrets },
          )
        : new ConnectionError(safeMsg, {
            stage: "connect",
            retryable: true,
            cause: err,
            extraSecrets: this.extraSecrets,
          });
      try {
        this.queue.push({ type: "error", error: mappedError });
      } catch {
        // Queue full or ended
      }
      if (mappedError instanceof InvalidProtocolResponseError) {
        void this.close(1009, "Message too big");
      }
    };

    const onClose = (code: number, reasonBuf: Buffer): void => {
      if (this.closed) return;
      this.closed = true;
      this.currentState = "closed";
      const safeReason = redactSecrets(reasonBuf.toString("utf8"), this.extraSecrets);
      this.closeCode = code;
      this.closeReason = safeReason;
      try {
        this.queue.push({ type: "close", code, reason: safeReason });
      } catch {
        // Queue full or ended
      }
      this.queue.end();
      this.cleanup();
    };

    this.socket.on("message", onMessage);
    this.socket.on("error", onError);
    this.socket.on("close", onClose);
    this.cleanups.push(() => {
      this.socket.off("message", onMessage);
      this.socket.off("error", onError);
      this.socket.off("close", onClose);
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
    if (this.closed || this.socket.readyState !== 1 /* OPEN */) {
      if (this.closeCode === undefined && this.socket.readyState === 2 /* CLOSING */) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            this.socket.off("close", onCloseOnce);
            resolve();
          }, 50);
          const onCloseOnce = (): void => {
            clearTimeout(timer);
            resolve();
          };
          this.socket.once("close", onCloseOnce);
        });
      }
      throw new ConnectionError(
        this.closeCode !== undefined
          ? `WebSocket connection closed (${this.closeCode}${this.closeReason ? `: ${this.closeReason}` : ""})`
          : "WebSocket connection is not open",
        {
          stage: "request",
          retryable: this.closeCode !== 1008 && this.closeCode !== 1007,
          ...(this.closeCode === undefined
            ? {}
            : { details: { code: this.closeCode, ...(this.closeReason ? { reason: this.closeReason } : {}) } }),
        },
      );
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
    if (this.pendingSendItems >= this.maxSendQueueItems) {
      throw new ResourceExhaustedError(
        `WebSocket pending send items (${this.pendingSendItems}) exceeds maxSendQueueItems (${this.maxSendQueueItems})`,
        {
          stage: "request",
          retryable: false,
          details: { pendingSendItems: this.pendingSendItems, maxSendQueueItems: this.maxSendQueueItems },
        },
      );
    }

    this.pendingSendItems += 1;
    try {
      await new Promise<void>((resolve, reject) => {
        this.socket.send(payload, (err) => {
          if (err !== undefined && err !== null) {
            reject(
              new ConnectionError(
                `WebSocket send failed: ${redactSecrets(err.message, this.extraSecrets)}`,
                { stage: "request", retryable: true, cause: err, extraSecrets: this.extraSecrets },
              ),
            );
          } else {
            resolve();
          }
        });
      });
    } finally {
      this.pendingSendItems = Math.max(0, this.pendingSendItems - 1);
    }
  }

  async close(code = 1000, reason = "Normal closure"): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.currentState = "closing";
    try {
      if (this.socket.readyState === 0 /* CONNECTING */ || this.socket.readyState === 1 /* OPEN */) {
        this.socket.close(code, truncateUtf8Bytes(reason, 123));
      }
    } catch {
      try {
        this.socket.terminate();
      } catch {
        // Ignore
      }
    }
    this.currentState = "closed";
    this.queue.end();
    this.cleanup();
  }

  events(): AsyncIterable<RealtimeTransportFrame> {
    return this.queue;
  }

  private cleanup(): void {
    for (const fn of this.cleanups.splice(0)) {
      fn();
    }
  }

  [inspect.custom](): string {
    return `NodeWebSocketConnection(state=${this.currentState})`;
  }
}

export interface WebSocketTransportOptions {
  readonly allowInsecureLocalWs?: boolean;
  readonly defaultConnectTimeoutMs?: number;
  readonly defaultMaxInboundMessageBytes?: number;
  readonly defaultMaxSendQueueBytes?: number;
  readonly defaultMaxSendQueueItems?: number;
  readonly defaultMaxEventQueueItems?: number;
}

/**
 * Node WebSocket transport backed by `ws` with transport-level `maxPayload`
 * frame enforcement, `perMessageDeflate: false` compression-bomb protection,
 * redirect rejection (`followRedirects: false`), bounded send/event queues,
 * and URL/error secret redaction.
 */
export class WebSocketRealtimeTransport implements RealtimeTransport {
  private readonly options: WebSocketTransportOptions;

  constructor(options: WebSocketTransportOptions = {}) {
    this.options = options;
  }

  async connect(options: RealtimeConnectOptions): Promise<RealtimeConnection> {
    if (options.url.username || options.url.password) {
      throw new InvalidConfigError("WebSocket URL must not contain embedded credentials", {
        stage: "connect",
      });
    }

    const scheme = options.url.protocol.toLowerCase();
    const isLocal = isLoopbackHostname(options.url.hostname);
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

    if (options.signal?.aborted) {
      throw new CancellationError("WebSocket connection aborted before dial", { stage: "connect" });
    }

    const connectTimeoutMs =
      options.connectTimeoutMs ?? this.options.defaultConnectTimeoutMs ?? DEFAULT_WS_CONNECT_TIMEOUT_MS;
    const maxInboundBytes =
      options.maxInboundMessageBytes ??
      this.options.defaultMaxInboundMessageBytes ??
      DEFAULT_WS_MAX_INBOUND_BYTES;
    const maxSendQueueBytes =
      options.maxSendQueueBytes ??
      this.options.defaultMaxSendQueueBytes ??
      DEFAULT_WS_MAX_SEND_QUEUE_BYTES;
    const maxSendQueueItems =
      options.maxSendQueueItems ??
      this.options.defaultMaxSendQueueItems ??
      DEFAULT_WS_MAX_SEND_QUEUE_ITEMS;
    const maxEventQueueItems =
      options.maxEventQueueItems ??
      this.options.defaultMaxEventQueueItems ??
      DEFAULT_WS_MAX_EVENT_QUEUE_ITEMS;
    const extraSecrets = options.extraSecrets ?? [];

    const { default: WsWebSocketCtor } = await import("ws");

    const wsOptions = {
      maxPayload: maxInboundBytes,
      perMessageDeflate: false,
      followRedirects: false,
      ...(connectTimeoutMs > 0 && Number.isFinite(connectTimeoutMs)
        ? { handshakeTimeout: connectTimeoutMs }
        : {}),
      ...(options.headers !== undefined && Object.keys(options.headers).length > 0
        ? { headers: options.headers }
        : {}),
    };

    const socket =
      options.protocols !== undefined && options.protocols.length > 0
        ? new WsWebSocketCtor(options.url.toString(), [...options.protocols], wsOptions)
        : new WsWebSocketCtor(options.url.toString(), wsOptions);

    return await new Promise<RealtimeConnection>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanupListeners = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        socket.off("open", onOpen);
        socket.off("error", onError);
        socket.off("close", onClose);
        options.signal?.removeEventListener("abort", onAbort);
      };

      const fail = (err: Error): void => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        try {
          socket.terminate();
        } catch {
          // Ignore terminate errors during failed dial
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
            maxSendQueueItems,
            maxEventQueueItems,
            extraSecrets,
            ...(options.signal === undefined ? {} : { signal: options.signal }),
          }),
        );
      };

      const onError = (err: Error): void => {
        const rawMsg =
          err.message ||
          `WebSocket connection failed for ${redactUrlSecrets(options.url, extraSecrets)}`;
        if (/timed out/i.test(rawMsg)) {
          fail(
            new TimeoutError(redactSecrets(rawMsg, extraSecrets), {
              stage: "connect",
              retryable: true,
              cause: err,
              extraSecrets,
            }),
          );
          return;
        }
        fail(
          new ConnectionError(redactSecrets(rawMsg, extraSecrets), {
            stage: "connect",
            retryable: true,
            cause: err,
            extraSecrets,
          }),
        );
      };

      const onClose = (code: number, reasonBuf: Buffer): void => {
        const safeReason = redactSecrets(reasonBuf.toString("utf8"), extraSecrets);
        fail(
          new ConnectionError(
            `WebSocket closed before open (code=${code}${safeReason ? `, reason=${safeReason}` : ""})`,
            {
              stage: "connect",
              retryable: code !== 1008 && code !== 1007,
              details: { code, reason: safeReason },
              extraSecrets,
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

      socket.on("open", onOpen);
      socket.on("error", onError);
      socket.on("close", onClose);
      options.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

export function createWebSocketTransport(
  options: WebSocketTransportOptions = {},
): WebSocketRealtimeTransport {
  return new WebSocketRealtimeTransport(options);
}

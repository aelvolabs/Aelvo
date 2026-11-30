import type { RealtimeConnectionState } from "../contracts/realtime.js";

export type RealtimePayload = string | Uint8Array;

export interface RealtimeConnectOptions {
  readonly url: URL;
  readonly headers?: Readonly<Record<string, string>>;
  readonly protocols?: readonly string[];
  readonly connectTimeoutMs?: number;
  readonly maxInboundMessageBytes?: number;
  readonly maxSendQueueBytes?: number;
  readonly maxSendQueueItems?: number;
  readonly maxEventQueueItems?: number;
  readonly extraSecrets?: readonly string[];
  readonly signal?: AbortSignal;
}

export interface RealtimeConnection {
  readonly state: RealtimeConnectionState;
  readonly bufferedBytes: number;
  send(payload: RealtimePayload): Promise<void>;
  close(code?: number, reason?: string): Promise<void>;
  events(): AsyncIterable<RealtimeTransportFrame>;
}

export type RealtimeTransportFrame =
  | { readonly type: "open" }
  | { readonly type: "text"; readonly data: string }
  | { readonly type: "binary"; readonly data: Uint8Array }
  | { readonly type: "close"; readonly code: number; readonly reason: string }
  | { readonly type: "error"; readonly error: Error };

/**
 * Reusable WebSocket transport boundary for real-time multimodal providers.
 * Note: Node 24's global `WebSocket` follows the WHATWG WebSocket API and does
 * not accept custom HTTP upgrade headers in standard constructor options; providers
 * requiring custom upgrade headers in Node should supply a `ws`-backed adapter
 * implementing this interface during SDK-08.
 */
export interface RealtimeTransport {
  connect(options: RealtimeConnectOptions): Promise<RealtimeConnection>;
}

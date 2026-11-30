import type { ReasoningConfig } from "./inference.js";
import type { ToolCall, ToolDefinition } from "./messages.js";

export type RealtimeConnectionState =
  | "idle"
  | "connecting"
  | "ready"
  | "closing"
  | "closed"
  | "error";

export interface RealtimeSessionConfig {
  readonly provider?: string;
  readonly model: string;
  readonly systemInstruction?: string;
  readonly responseModalities?: readonly ("TEXT" | "AUDIO")[];
  readonly tools?: readonly ToolDefinition[];
  readonly reasoning?: ReasoningConfig;
  readonly sessionResumption?: boolean;
  readonly signal?: AbortSignal;
  readonly maxSendQueueItems?: number;
  readonly maxEventQueueItems?: number;
}

export type RealtimeInboundEvent =
  | { readonly type: "ready"; readonly sessionId?: string }
  | { readonly type: "text_delta"; readonly delta: string }
  | { readonly type: "audio_chunk"; readonly data: Uint8Array; readonly mimeType: string }
  | { readonly type: "tool_calls"; readonly calls: readonly ToolCall[] }
  | { readonly type: "tool_call_cancellation"; readonly callIds: readonly string[] }
  | { readonly type: "turn_complete" }
  | { readonly type: "interrupted" }
  | { readonly type: "resumption_update"; readonly handle: string }
  | { readonly type: "go_away"; readonly timeLeftMs?: number }
  | { readonly type: "closed"; readonly code?: number; readonly reason?: string }
  | { readonly type: "error"; readonly error: Error };

export interface RealtimeSessionBoundary extends AsyncIterable<RealtimeInboundEvent> {
  readonly state: RealtimeConnectionState;
  sendText(text: string, turnComplete?: boolean): Promise<void>;
  sendAudio(chunk: Uint8Array, mimeType: string): Promise<void>;
  close(reason?: string): Promise<void>;
}

import type { ReasoningConfig, UsageMetadata } from "./inference.js";
import type { ToolCall, ToolDefinition } from "./messages.js";

export type RealtimeConnectionState =
  | "idle"
  | "connecting"
  | "setting_up"
  | "connected"
  | "reconnecting"
  | "closing"
  | "closed"
  | "failed";

export type RealtimeActivityState =
  | "listening"
  | "user_speaking"
  | "model_thinking"
  | "model_responding"
  | "tool_pending"
  | "interrupted";

export type RealtimeAudioCodec = "pcm16" | "g711_ulaw" | "g711_alaw";

export interface RealtimeAudioFormat {
  readonly mimeType: string;
  readonly codec?: RealtimeAudioCodec;
  readonly sampleRate: number;
  readonly channels: number;
  readonly bitsPerSample: number;
  readonly bytesPerSample?: number;
}

export interface RealtimeAudioChunk {
  readonly data: Uint8Array;
  readonly mimeType?: string;
  readonly streamId?: string;
  readonly sequence?: number;
}

export interface RealtimeSpeechConfig {
  readonly voiceName?: string;
  readonly languageCode?: string;
  readonly inputAudioMimeType?: string;
  readonly outputAudioMimeType?: string;
  readonly speed?: number;
}

export interface RealtimeTranscriptionConfig {
  readonly input?: boolean;
  readonly output?: boolean;
  readonly model?: string;
  readonly inputLanguageCodes?: readonly string[];
  readonly outputLanguageCodes?: readonly string[];
}

export type RealtimeActivitySensitivity = "low" | "high" | "unspecified";

export interface RealtimeVadConfig {
  readonly mode?: "automatic" | "manual";
  readonly type?: "server_vad" | "semantic_vad";
  readonly threshold?: number;
  readonly eagerness?: "low" | "medium" | "high" | "auto";
  readonly startOfSpeechSensitivity?: RealtimeActivitySensitivity;
  readonly endOfSpeechSensitivity?: RealtimeActivitySensitivity;
  readonly prefixPaddingMs?: number;
  readonly silenceDurationMs?: number;
  readonly activityHandling?: "interrupt" | "no_interrupt";
  readonly createResponse?: boolean;
  readonly interruptResponse?: boolean;
}

export interface RealtimeCompressionConfig {
  readonly triggerTokens?: number;
  readonly targetTokens?: number;
}

export interface RealtimeRecoveryConfig {
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly maxTotalDurationMs?: number;
  readonly allowReplacementSession?: boolean;
}

export interface RealtimeToolResponse {
  readonly id: string;
  readonly name: string;
  readonly response: Readonly<Record<string, unknown>>;
  readonly isError?: boolean;
}

export interface RealtimeInterruptionResult {
  readonly generationId: string;
  readonly providerNotified: boolean;
  readonly clearedOutputChunks: number;
  readonly remoteStatus: "unknown" | "provider_confirmed";
}

export type RealtimeSessionContinuity =
  | "original"
  | "resumed"
  | "replacement"
  | "reconstructed";

export interface RealtimeSessionConfig {
  readonly provider?: string;
  readonly model: string;
  readonly systemInstruction?: string;
  readonly responseModalities?: readonly ("TEXT" | "AUDIO" | "text" | "audio")[];
  readonly tools?: readonly ToolDefinition[];
  readonly temperature?: number;
  readonly topP?: number;
  readonly topK?: number;
  readonly maxOutputTokens?: number;
  readonly seed?: number;
  readonly reasoning?: ReasoningConfig;
  readonly speech?: RealtimeSpeechConfig;
  readonly transcription?: RealtimeTranscriptionConfig;
  readonly vad?: RealtimeVadConfig;
  readonly contextCompression?: RealtimeCompressionConfig;
  readonly sessionResumption?: boolean;
  readonly recovery?: RealtimeRecoveryConfig;
  readonly connectTimeoutMs?: number;
  readonly setupTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly maxSendQueueItems?: number;
  readonly maxSendQueueBytes?: number;
  readonly maxEventQueueItems?: number;
  readonly maxInboundMessageBytes?: number;
  readonly maxAudioBufferBytes?: number;
  readonly audioOverflowPolicy?: "reject" | "drop_oldest";
  readonly extensions?: Readonly<Record<string, unknown>>;
}

export type RealtimeInboundEvent =
  | {
      readonly type: "open";
      readonly connectionGeneration: number;
      readonly resumed: boolean;
      readonly continuity: RealtimeSessionContinuity;
    }
  | {
      readonly type: "ready";
      readonly sessionId?: string;
      readonly connectionGeneration: number;
      readonly resumed: boolean;
      readonly continuity: RealtimeSessionContinuity;
    }
  | {
      readonly type: "state_changed";
      readonly connectionState: RealtimeConnectionState;
      readonly activityState: RealtimeActivityState;
      readonly connectionGeneration: number;
    }
  | {
      readonly type: "text_delta";
      readonly delta: string;
      readonly generationId: string;
      readonly thought?: boolean;
    }
  | {
      readonly type: "audio_chunk";
      readonly data: Uint8Array;
      readonly mimeType: string;
      readonly format: RealtimeAudioFormat;
      readonly generationId: string;
      readonly itemId?: string;
      readonly contentIndex?: number;
      readonly durationMs?: number;
    }
  | {
      readonly type: "vad_speech_started";
      readonly audioStartMs?: number;
      readonly itemId?: string;
    }
  | {
      readonly type: "vad_speech_stopped";
      readonly audioEndMs?: number;
      readonly itemId?: string;
    }
  | {
      readonly type: "input_audio_committed";
      readonly itemId?: string;
      readonly previousItemId?: string;
    }
  | {
      readonly type: "response_created";
      readonly responseId: string;
      readonly generationId: string;
    }
  | {
      readonly type: "response_done";
      readonly responseId?: string;
      readonly status: "completed" | "incomplete" | "failed" | "cancelled";
      readonly generationId: string;
      readonly reason?: string;
    }
  | {
      readonly type: "conversation_item_created";
      readonly itemId: string;
      readonly role?: string;
      readonly itemType?: string;
    }
  | {
      readonly type: "conversation_item_truncated";
      readonly itemId: string;
      readonly contentIndex: number;
      readonly audioEndMs: number;
    }
  | {
      readonly type: "conversation_item_deleted";
      readonly itemId: string;
    }
  | {
      readonly type: "audio_dropped";
      readonly droppedChunks: number;
      readonly droppedBytes: number;
    }
  | {
      readonly type: "input_transcription";
      readonly text: string;
      readonly final: boolean;
      readonly generationId: string;
    }
  | {
      readonly type: "output_transcription";
      readonly text: string;
      readonly final: boolean;
      readonly generationId: string;
    }
  | {
      readonly type: "tool_calls";
      readonly calls: readonly ToolCall[];
      readonly generationId: string;
    }
  | {
      readonly type: "tool_call_cancellation";
      readonly callIds: readonly string[];
    }
  | {
      readonly type: "interrupted";
      readonly generationId: string;
      readonly providerNotified: boolean;
      readonly clearedOutputChunks: number;
    }
  | {
      readonly type: "turn_complete";
      readonly generationId: string;
      readonly reason?: string;
    }
  | {
      readonly type: "generation_complete";
      readonly generationId: string;
    }
  | {
      readonly type: "usage";
      readonly usage: UsageMetadata;
    }
  | {
      readonly type: "resumption_update";
      readonly resumable: boolean;
      readonly hasHandle: boolean;
    }
  | {
      readonly type: "go_away";
      readonly timeLeftMs?: number;
    }
  | {
      readonly type: "reconnecting";
      readonly attempt: number;
      readonly delayMs: number;
      readonly reason: string;
    }
  | {
      readonly type: "reconnected";
      readonly resumed: boolean;
      readonly continuity: RealtimeSessionContinuity;
      readonly connectionGeneration: number;
    }
  | {
      readonly type: "closed";
      readonly code?: number;
      readonly reason?: string;
      readonly expected: boolean;
    }
  | {
      readonly type: "error";
      readonly error: Error;
      readonly fatal: boolean;
    };

export interface RealtimeSessionBoundary extends AsyncIterable<RealtimeInboundEvent> {
  readonly sessionId: string;
  readonly state: RealtimeConnectionState;
  readonly activityState: RealtimeActivityState;
  readonly generationId: string;
  readonly connectionGeneration: number;
  events(): AsyncIterable<RealtimeInboundEvent>;
  sendText(text: string, turnComplete?: boolean): Promise<void>;
  sendRealtimeText(text: string): Promise<void>;
  sendAudio(chunk: Uint8Array | RealtimeAudioChunk, mimeType?: string): Promise<void>;
  sendActivityStart(): Promise<void>;
  sendActivityEnd(): Promise<void>;
  sendAudioStreamEnd(): Promise<void>;
  sendToolResponses(responses: readonly RealtimeToolResponse[]): Promise<void>;
  interrupt(): Promise<RealtimeInterruptionResult>;
  cancelResponse?(responseId?: string): Promise<void>;
  truncateAudio?(itemId: string, contentIndex: number, audioEndMs: number): Promise<void>;
  deleteItem?(itemId: string): Promise<void>;
  updateSession?(patch: Partial<RealtimeSessionConfig>): Promise<void>;
  recordAudioPlayback?(durationMs: number): void;
  getPlayedAudioMs?(): number;
  close(reason?: string): Promise<void>;
  toJSON(): Record<string, unknown>;
}

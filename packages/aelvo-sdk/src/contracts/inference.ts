import type { Message, ToolCall, ToolDefinition } from "./messages.js";

export type ModelIdentifier =
  | string
  | {
      readonly providerId?: string;
      readonly modelId: string;
    };

export interface StructuredOutputConfig {
  readonly mode: "json_object" | "json_schema";
  readonly schema?: Readonly<Record<string, unknown>>;
  readonly schemaName?: string;
  readonly strict?: boolean;
}

export interface ReasoningConfig {
  readonly enabled?: boolean;
  readonly budgetTokens?: number;
  readonly effort?: "minimal" | "low" | "medium" | "high";
  readonly includeThoughts?: boolean;
}

/**
 * Controlled extension bag for provider-specific options.
 * Security-sensitive fields (credentials, endpoint overrides, headers) are
 * explicitly forbidden and rejected during request validation.
 */
export type ProviderExtensions = Readonly<Record<string, unknown>>;

export interface InferenceOptions {
  readonly temperature?: number;
  readonly topP?: number;
  readonly topK?: number;
  readonly maxOutputTokens?: number;
  readonly stopSequences?: readonly string[];
  readonly seed?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly structuredOutput?: StructuredOutputConfig;
  readonly reasoning?: ReasoningConfig;
  readonly extensions?: ProviderExtensions;
}

export interface InferenceRequest {
  readonly provider?: string;
  readonly model: ModelIdentifier;
  readonly messages: readonly Message[];
  readonly systemInstruction?: string;
  readonly tools?: readonly ToolDefinition[];
  readonly toolChoice?: "auto" | "none" | "required" | { readonly name: string };
  readonly options?: InferenceOptions;
}

export interface UsageMetadata {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly reasoningTokens?: number;
  readonly cachedInputTokens?: number;
  readonly cacheCreationTokens?: number;
}

export type FinishReason =
  | "stop"
  | "length"
  | "tool_calls"
  | "content_filter"
  | "cancelled"
  | "error"
  | "unknown";

export interface InferenceResponse {
  readonly providerId: string;
  readonly modelId: string;
  readonly requestId?: string;
  readonly message: Message;
  readonly text: string;
  readonly toolCalls: readonly ToolCall[];
  readonly structuredJson?: unknown;
  readonly finishReason: FinishReason;
  readonly usage?: UsageMetadata;
  readonly rawMetadata?: Readonly<Record<string, unknown>>;
}

export type StreamEvent =
  | { readonly type: "start"; readonly providerId: string; readonly modelId: string; readonly requestId?: string }
  | { readonly type: "text_delta"; readonly delta: string }
  | { readonly type: "thinking_delta"; readonly delta: string }
  | { readonly type: "tool_call_delta"; readonly index: number; readonly id?: string; readonly name?: string; readonly argumentsDelta: string }
  | { readonly type: "tool_call_complete"; readonly index: number; readonly call: ToolCall }
  | { readonly type: "usage"; readonly usage: UsageMetadata }
  | { readonly type: "metadata"; readonly data: Readonly<Record<string, unknown>> }
  | { readonly type: "done"; readonly finishReason: FinishReason; readonly response: InferenceResponse }
  | { readonly type: "error"; readonly error: Error };

export interface InferenceStream extends AsyncIterable<StreamEvent> {
  readonly response: Promise<InferenceResponse>;
  abort(reason?: string): void;
}

export interface EmbeddingRequest {
  readonly provider?: string;
  readonly model: ModelIdentifier;
  readonly inputs: readonly string[];
  readonly dimensions?: number;
  readonly taskType?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly extensions?: Readonly<Record<string, unknown>>;
}

export interface EmbeddingVector {
  readonly index: number;
  readonly values: readonly number[];
}

export interface EmbeddingResponse {
  readonly providerId: string;
  readonly modelId: string;
  readonly embeddings: readonly EmbeddingVector[];
  readonly usage?: UsageMetadata;
}

export interface RerankRequest {
  readonly provider?: string;
  readonly model: ModelIdentifier;
  readonly query: string;
  readonly documents: readonly string[];
  readonly topN?: number;
  readonly returnDocuments?: boolean;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface RerankResult {
  readonly index: number;
  readonly relevanceScore: number;
  readonly document?: string;
}

export interface RerankResponse {
  readonly providerId: string;
  readonly modelId: string;
  readonly results: readonly RerankResult[];
  readonly usage?: UsageMetadata;
}

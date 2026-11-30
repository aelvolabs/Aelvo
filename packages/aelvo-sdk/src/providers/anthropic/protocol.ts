import type { FinishReason, UsageMetadata } from "../../contracts/inference.js";
import type { FailureStage } from "../../contracts/telemetry.js";
import {
  AelvoSdkError,
  AuthenticationError,
  AuthorizationError,
  BillingError,
  ContentFilterError,
  ContextLengthError,
  InvalidProtocolResponseError,
  InvalidRequestError,
  ModelUnavailableError,
  RateLimitError,
  TimeoutError,
  UnsupportedModelError,
  classifyHttpFailure,
  unwrapNestedErrorInfo,
} from "../../errors/sdk-error.js";

export const ANTHROPIC_DEFAULT_BASE_URL = "https://api.anthropic.com/v1";
export const ANTHROPIC_DEFAULT_VERSION = "2023-06-01";

export type AnthropicContentBlock =
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "image";
      readonly source:
        | { readonly type: "base64"; readonly media_type: string; readonly data: string }
        | { readonly type: "url"; readonly url: string };
    }
  | { readonly type: "thinking"; readonly thinking: string; readonly signature?: string }
  | { readonly type: "redacted_thinking"; readonly data: string }
  | {
      readonly type: "tool_use";
      readonly id: string;
      readonly name: string;
      readonly input: Record<string, unknown>;
    }
  | {
      readonly type: "tool_result";
      readonly tool_use_id: string;
      readonly content: string | ReadonlyArray<Record<string, unknown>>;
      readonly is_error?: boolean;
    };

export interface AnthropicMessageWire {
  readonly role: "user" | "assistant";
  readonly content: string | readonly AnthropicContentBlock[];
}

export interface AnthropicUsageWire {
  readonly input_tokens?: number;
  readonly output_tokens?: number;
  readonly cache_creation_input_tokens?: number;
  readonly cache_read_input_tokens?: number;
}

export interface AnthropicMessagesResponse {
  readonly id?: string;
  readonly type?: string;
  readonly role?: "assistant";
  readonly model?: string;
  readonly content?: readonly AnthropicContentBlock[];
  readonly stop_reason?: string | null;
  readonly stop_sequence?: string | null;
  readonly usage?: AnthropicUsageWire;
  readonly error?: { readonly type?: string; readonly message?: string };
}

export interface AnthropicModelWire {
  readonly id: string;
  readonly display_name?: string;
  readonly created_at?: string;
  readonly type?: string;
}

export interface AnthropicModelsListResponse {
  readonly data?: readonly AnthropicModelWire[];
  readonly has_more?: boolean;
  readonly last_id?: string;
}

export function mapAnthropicStopReason(raw: string | null | undefined): FinishReason {
  switch (raw) {
    case "end_turn":
    case "stop_sequence":
      return "stop";
    case "max_tokens":
      return "length";
    case "tool_use":
      return "tool_calls";
    case "refusal":
      return "content_filter";
    case null:
    case undefined:
      return "unknown";
    default:
      return "unknown";
  }
}

export function mapAnthropicUsage(raw: AnthropicUsageWire | undefined): UsageMetadata | undefined {
  if (raw === undefined) return undefined;
  const input = raw.input_tokens;
  const output = raw.output_tokens;
  return {
    ...(input === undefined ? {} : { inputTokens: input }),
    ...(output === undefined ? {} : { outputTokens: output }),
    ...(input !== undefined && output !== undefined ? { totalTokens: input + output } : {}),
    ...(raw.cache_read_input_tokens === undefined
      ? {}
      : { cachedInputTokens: raw.cache_read_input_tokens }),
    ...(raw.cache_creation_input_tokens === undefined
      ? {}
      : { cacheCreationTokens: raw.cache_creation_input_tokens }),
  };
}

export function normalizeAnthropicApiError(params: {
  readonly status: number;
  readonly rawBody: string;
  readonly requestId?: string;
  readonly retryAfterMs?: number;
  readonly stage?: FailureStage;
  readonly extraSecrets?: readonly string[];
}): AelvoSdkError {
  const stage: FailureStage = params.stage ?? "response";
  let parsed: { error?: { type?: string; message?: string } } | undefined;
  try {
    if (params.rawBody.trim().startsWith("{")) {
      parsed = JSON.parse(params.rawBody) as { error?: { type?: string; message?: string } };
    }
  } catch {
    // Non-JSON
  }

  const errType = parsed?.error?.type;
  const message = parsed?.error?.message ?? (params.rawBody || `Anthropic API HTTP ${params.status}`);
  const combined = `${message} ${errType ?? ""}`.toLowerCase();

  const base = {
    providerId: "anthropic",
    httpStatus: params.status,
    ...(errType === undefined ? {} : { providerErrorCode: errType }),
    ...(params.requestId === undefined ? {} : { requestId: params.requestId }),
    ...(params.retryAfterMs === undefined ? {} : { retryAfterMs: params.retryAfterMs }),
    stage,
    ...(params.extraSecrets === undefined ? {} : { extraSecrets: params.extraSecrets }),
  };

  if (/credit balance|billing/.test(combined) || params.status === 402) {
    return new BillingError(message, base);
  }
  if (errType === "authentication_error" || params.status === 401) {
    return new AuthenticationError(message, base);
  }
  if (errType === "permission_error" || params.status === 403) {
    return new AuthorizationError(message, base);
  }
  if (errType === "rate_limit_error" || params.status === 429) {
    return new RateLimitError(message, { ...base, retryable: true });
  }
  if (errType === "not_found_error" || params.status === 404) {
    return new UnsupportedModelError(message, base);
  }
  if (/prompt is too long|too many tokens|context/.test(combined)) {
    return new ContextLengthError(message, base);
  }
  if (/refusal|safety|content_filter/.test(combined)) {
    return new ContentFilterError(message, base);
  }
  if (params.status === 408 || params.status === 504) {
    return new TimeoutError(message, { ...base, retryable: true });
  }
  if (errType === "overloaded_error" || params.status === 529 || params.status >= 500) {
    return new ModelUnavailableError(message, { ...base, retryable: true });
  }
  if (errType === "invalid_request_error" || params.status === 400) {
    return new InvalidRequestError(message, base);
  }

  return classifyHttpFailure({
    providerId: "anthropic",
    status: params.status,
    message,
    ...(errType === undefined ? {} : { providerErrorCode: errType }),
    ...(params.requestId === undefined ? {} : { requestId: params.requestId }),
    ...(params.retryAfterMs === undefined ? {} : { retryAfterMs: params.retryAfterMs }),
    stage,
    ...(params.extraSecrets === undefined ? {} : { extraSecrets: params.extraSecrets }),
  });
}

export function normalizeThrownAnthropicError(
  err: unknown,
  extraSecrets?: readonly string[],
): AelvoSdkError {
  if (err instanceof AelvoSdkError) {
    if (err.httpStatus !== undefined) {
      return normalizeAnthropicApiError({
        status: err.httpStatus,
        rawBody: err.message,
        ...(err.requestId === undefined ? {} : { requestId: err.requestId }),
        ...(err.retryAfterMs === undefined ? {} : { retryAfterMs: err.retryAfterMs }),
        stage: err.stage,
        ...(extraSecrets === undefined ? {} : { extraSecrets }),
      });
    }
    return err;
  }
  const info = unwrapNestedErrorInfo(err);
  if (info.status !== undefined) {
    return normalizeAnthropicApiError({
      status: info.status,
      rawBody: info.message,
      ...(extraSecrets === undefined ? {} : { extraSecrets }),
    });
  }
  return new InvalidProtocolResponseError(info.message, {
    providerId: "anthropic",
    stage: "response",
    cause: err,
    ...(extraSecrets === undefined ? {} : { extraSecrets }),
  });
}

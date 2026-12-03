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
  LocalModelUnavailableError,
  LocalServerUnavailableError,
  ModelUnavailableError,
  QuotaExhaustedError,
  RateLimitError,
  ResourceExhaustedError,
  TimeoutError,
  UnsupportedModelError,
  UnsupportedOperationError,
  classifyHttpFailure,
  unwrapNestedErrorInfo,
} from "../../errors/sdk-error.js";

export const OPENAI_DEFAULT_BASE_URL = "https://api.openai.com/v1";

export interface OpenAIUsageWire {
  readonly prompt_tokens?: number;
  readonly completion_tokens?: number;
  readonly total_tokens?: number;
  readonly prompt_tokens_details?: {
    readonly cached_tokens?: number;
  };
  readonly completion_tokens_details?: {
    readonly reasoning_tokens?: number;
  };
}

export interface OpenAIChatToolCallWire {
  readonly id?: string;
  readonly index?: number;
  readonly type?: "function";
  readonly function?: {
    readonly name?: string;
    readonly arguments?: string;
  };
}

export interface OpenAIChatMessageWire {
  readonly role: "system" | "developer" | "user" | "assistant" | "tool";
  readonly content?: string | ReadonlyArray<Record<string, unknown>> | null;
  readonly name?: string;
  readonly tool_call_id?: string;
  readonly tool_calls?: readonly OpenAIChatToolCallWire[];
  readonly reasoning_content?: string | null;
  readonly reasoning?: string | null;
}

export interface OpenAIChatChoiceWire {
  readonly index: number;
  readonly message?: OpenAIChatMessageWire;
  readonly delta?: Partial<OpenAIChatMessageWire>;
  readonly finish_reason?: string | null;
}

export interface OpenAIChatCompletionResponse {
  readonly id?: string;
  readonly model?: string;
  readonly choices?: readonly OpenAIChatChoiceWire[];
  readonly usage?: OpenAIUsageWire;
  readonly citations?: readonly unknown[];
  readonly search_results?: readonly unknown[];
  readonly error?: OpenAIErrorBody["error"];
}

export interface OpenAIModelWire {
  readonly id: string;
  readonly object?: string;
  readonly created?: number;
  readonly owned_by?: string;
  readonly context_length?: number;
  readonly max_model_len?: number;
}

export interface OpenAIModelsListResponse {
  readonly data?: readonly OpenAIModelWire[];
}

export interface OpenAIEmbeddingsResponse {
  readonly model?: string;
  readonly data?: ReadonlyArray<{
    readonly index: number;
    readonly embedding: readonly number[];
  }>;
  readonly usage?: OpenAIUsageWire;
}

export interface OpenAIErrorBody {
  readonly error?: {
    readonly message?: string;
    readonly type?: string;
    readonly param?: string | null;
    readonly code?: string | null;
  };
  readonly message?: string;
}

export function mapOpenAIFinishReason(raw: string | null | undefined): FinishReason {
  switch (raw) {
    case "stop":
      return "stop";
    case "length":
    case "max_tokens":
      return "length";
    case "tool_calls":
    case "function_call":
      return "tool_calls";
    case "content_filter":
      return "content_filter";
    case null:
    case undefined:
      return "unknown";
    default:
      return "unknown";
  }
}

export function mapOpenAIUsage(raw: OpenAIUsageWire | undefined): UsageMetadata | undefined {
  if (raw === undefined) return undefined;
  return {
    ...(raw.prompt_tokens === undefined ? {} : { inputTokens: raw.prompt_tokens }),
    ...(raw.completion_tokens === undefined ? {} : { outputTokens: raw.completion_tokens }),
    ...(raw.total_tokens === undefined ? {} : { totalTokens: raw.total_tokens }),
    ...(raw.completion_tokens_details?.reasoning_tokens === undefined
      ? {}
      : { reasoningTokens: raw.completion_tokens_details.reasoning_tokens }),
    ...(raw.prompt_tokens_details?.cached_tokens === undefined
      ? {}
      : { cachedInputTokens: raw.prompt_tokens_details.cached_tokens }),
  };
}

export function normalizeOpenAIApiError(params: {
  readonly providerId: string;
  readonly status: number;
  readonly rawBody: string;
  readonly requestId?: string;
  readonly retryAfterMs?: number;
  readonly stage?: FailureStage;
  readonly isLocal?: boolean;
  readonly extraSecrets?: readonly string[];
}): AelvoSdkError {
  const stage: FailureStage = params.stage ?? "response";
  let parsed: OpenAIErrorBody | undefined;
  try {
    if (params.rawBody.trim().startsWith("{")) {
      parsed = JSON.parse(params.rawBody) as OpenAIErrorBody;
    }
  } catch {
    // Non-JSON body
  }

  const message =
    parsed?.error?.message ??
    parsed?.message ??
    (params.rawBody || `${params.providerId} API HTTP ${params.status}`);
  const errCode = parsed?.error?.code ?? parsed?.error?.type ?? undefined;
  const combined = `${message} ${errCode ?? ""}`.toLowerCase();

  const base = {
    providerId: params.providerId,
    httpStatus: params.status,
    ...(errCode === undefined ? {} : { providerErrorCode: String(errCode) }),
    ...(params.requestId === undefined ? {} : { requestId: params.requestId }),
    ...(params.retryAfterMs === undefined ? {} : { retryAfterMs: params.retryAfterMs }),
    stage,
    ...(params.extraSecrets === undefined ? {} : { extraSecrets: params.extraSecrets }),
  };

  if (/billing|account.*disabled|payment_required|credit/.test(combined) || params.status === 402) {
    return new BillingError(message, base);
  }
  if (/insufficient_quota|quota_exceeded|exceeded your current quota/.test(combined)) {
    return new QuotaExhaustedError(message, base);
  }
  if (
    /invalid_api_key|incorrect api key|authentication|unauthorized/.test(combined) ||
    params.status === 401
  ) {
    return new AuthenticationError(message, base);
  }
  if (params.status === 403 || /permission|forbidden/.test(combined)) {
    return new AuthorizationError(message, base);
  }
  if (
    params.status === 429 ||
    /rate_limit|too many requests|requests per min|tokens per min/.test(combined)
  ) {
    return new RateLimitError(message, { ...base, retryable: true });
  }
  if (/context_length_exceeded|maximum context length|too many tokens/.test(combined)) {
    return new ContextLengthError(message, base);
  }
  if (/content_filter|content_policy|safety/.test(combined)) {
    return new ContentFilterError(message, base);
  }
  if (/out of memory|cuda out of memory|requires more system memory|oom/i.test(combined)) {
    return new ResourceExhaustedError(message, { ...base, retryable: false });
  }
  if (params.status === 404) {
    if (params.isLocal && /404 page not found|unknown route|cannot post/i.test(combined)) {
      return new UnsupportedOperationError(message, base);
    }
    return params.isLocal
      ? new LocalModelUnavailableError(message, base)
      : new UnsupportedModelError(message, base);
  }
  if (/model_not_found|does not exist/.test(combined)) {
    return params.isLocal
      ? new LocalModelUnavailableError(message, base)
      : new UnsupportedModelError(message, base);
  }
  if (params.status === 408 || params.status === 504) {
    return new TimeoutError(message, { ...base, retryable: true });
  }
  if (params.status >= 500) {
    return new ModelUnavailableError(message, { ...base, retryable: true });
  }
  if (params.status === 400 || params.status === 422) {
    return new InvalidRequestError(message, base);
  }

  return classifyHttpFailure({
    providerId: params.providerId,
    status: params.status,
    message,
    ...(errCode === undefined ? {} : { providerErrorCode: String(errCode) }),
    ...(params.requestId === undefined ? {} : { requestId: params.requestId }),
    ...(params.retryAfterMs === undefined ? {} : { retryAfterMs: params.retryAfterMs }),
    stage,
    ...(params.extraSecrets === undefined ? {} : { extraSecrets: params.extraSecrets }),
  });
}

export function normalizeThrownOpenAIError(params: {
  readonly providerId: string;
  readonly error: unknown;
  readonly isLocal?: boolean;
  readonly extraSecrets?: readonly string[];
}): AelvoSdkError {
  if (params.error instanceof AelvoSdkError) {
    if (params.error.httpStatus !== undefined) {
      return normalizeOpenAIApiError({
        providerId: params.providerId,
        status: params.error.httpStatus,
        rawBody: params.error.message,
        ...(params.error.requestId === undefined ? {} : { requestId: params.error.requestId }),
        ...(params.error.retryAfterMs === undefined ? {} : { retryAfterMs: params.error.retryAfterMs }),
        stage: params.error.stage,
        ...(params.isLocal === undefined ? {} : { isLocal: params.isLocal }),
        ...(params.extraSecrets === undefined ? {} : { extraSecrets: params.extraSecrets }),
      });
    }
    if (params.isLocal && params.error.code === "CONNECTION_ERROR") {
      return new LocalServerUnavailableError(params.error.message, {
        providerId: params.providerId,
        stage: params.error.stage,
        retryable: params.error.retryable,
        cause: params.error,
        ...(params.extraSecrets === undefined ? {} : { extraSecrets: params.extraSecrets }),
      });
    }
    return params.error;
  }
  const info = unwrapNestedErrorInfo(params.error);
  if (info.status !== undefined) {
    return normalizeOpenAIApiError({
      providerId: params.providerId,
      status: info.status,
      rawBody: info.message,
      ...(params.isLocal === undefined ? {} : { isLocal: params.isLocal }),
      ...(params.extraSecrets === undefined ? {} : { extraSecrets: params.extraSecrets }),
    });
  }
  return new InvalidProtocolResponseError(info.message, {
    providerId: params.providerId,
    stage: "response",
    cause: params.error,
    ...(params.extraSecrets === undefined ? {} : { extraSecrets: params.extraSecrets }),
  });
}

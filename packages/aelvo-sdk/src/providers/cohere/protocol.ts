import { capability, createCapabilities, createUnknownCapabilities } from "../../capabilities/matrix.js";
import type { ModelMetadata, ProviderCapabilities } from "../../contracts/capabilities.js";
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

export const COHERE_DEFAULT_BASE_URL = "https://api.cohere.com/v2";

export interface CohereToolCallWire {
  readonly id?: string;
  readonly type?: "function";
  readonly function?: {
    readonly name?: string;
    readonly arguments?: string;
  };
}

export interface CohereCitationWire {
  readonly start?: number;
  readonly end?: number;
  readonly text?: string;
  readonly sources?: readonly Record<string, unknown>[];
}

export interface CohereUsageWire {
  readonly billed_units?: { readonly input_tokens?: number; readonly output_tokens?: number };
  readonly tokens?: { readonly input_tokens?: number; readonly output_tokens?: number };
}

export interface CohereChatResponseWire {
  readonly id?: string;
  readonly finish_reason?: string;
  readonly message?: {
    readonly role?: string;
    readonly tool_plan?: string;
    readonly tool_calls?: readonly CohereToolCallWire[];
    readonly content?: ReadonlyArray<{ readonly type?: string; readonly text?: string }>;
    readonly citations?: readonly CohereCitationWire[];
  };
  readonly usage?: CohereUsageWire;
}

export interface CohereEmbedResponseWire {
  readonly id?: string;
  readonly embeddings?: {
    readonly float?: ReadonlyArray<readonly number[]>;
  };
  readonly meta?: { readonly billed_units?: { readonly input_tokens?: number } };
}

export interface CohereRerankResponseWire {
  readonly id?: string;
  readonly results?: ReadonlyArray<{
    readonly index: number;
    readonly relevance_score: number;
    readonly document?: { readonly text?: string };
  }>;
  readonly meta?: { readonly billed_units?: { readonly search_units?: number } };
}

export interface CohereModelWire {
  readonly name: string;
  readonly endpoints?: readonly string[];
  readonly context_length?: number;
}

export function mapCohereFinishReason(raw: string | undefined): FinishReason {
  switch (raw) {
    case "COMPLETE":
    case "STOP_SEQUENCE":
      return "stop";
    case "MAX_TOKENS":
      return "length";
    case "TOOL_CALL":
      return "tool_calls";
    case "ERROR":
      return "error";
    case "ERROR_TOXIC":
      return "content_filter";
    default:
      return "unknown";
  }
}

export function mapCohereUsage(raw: CohereUsageWire | undefined): UsageMetadata | undefined {
  if (raw === undefined) return undefined;
  const src = raw.tokens ?? raw.billed_units;
  if (src === undefined) return undefined;
  const input = src.input_tokens;
  const output = src.output_tokens;
  return {
    ...(input === undefined ? {} : { inputTokens: input }),
    ...(output === undefined ? {} : { outputTokens: output }),
    ...(input !== undefined && output !== undefined ? { totalTokens: input + output } : {}),
  };
}

export function getCohereCapabilities(modelId?: string): ProviderCapabilities {
  if (modelId === undefined) {
    return createCapabilities(
      {
        textGeneration: capability("supported", "documented"),
        streaming: capability("supported", "documented"),
        functionCalling: capability("supported", "documented"),
        parallelFunctionCalling: capability("supported", "documented"),
        structuredOutputs: capability("supported", "documented"),
        embeddings: capability("supported", "documented"),
        reasoning: capability("partial", "documented"),
        localInference: capability("unsupported", "documented"),
      },
      "unknown",
      "documented",
    );
  }
  if (modelId.startsWith("embed-")) {
    return createCapabilities(
      {
        textGeneration: capability("unsupported", "documented"),
        streaming: capability("unsupported", "documented"),
        functionCalling: capability("unsupported", "documented"),
        structuredOutputs: capability("unsupported", "documented"),
        embeddings: capability("supported", "documented"),
        localInference: capability("unsupported", "documented"),
      },
      "unknown",
      "documented",
    );
  }
  if (modelId.startsWith("rerank-")) {
    return createCapabilities(
      {
        textGeneration: capability("unsupported", "documented"),
        streaming: capability("unsupported", "documented"),
        functionCalling: capability("unsupported", "documented"),
        structuredOutputs: capability("unsupported", "documented"),
        embeddings: capability("unsupported", "documented"),
        localInference: capability("unsupported", "documented"),
      },
      "unknown",
      "documented",
    );
  }
  if (modelId.startsWith("command-")) {
    return createCapabilities(
      {
        textGeneration: capability("supported", "documented"),
        streaming: capability("supported", "documented"),
        functionCalling: capability("supported", "documented"),
        parallelFunctionCalling: capability("supported", "documented"),
        structuredOutputs: capability("supported", "documented"),
        embeddings: capability("unsupported", "documented"),
        reasoning: capability(modelId.includes("reasoning") ? "supported" : "unknown", "documented"),
        localInference: capability("unsupported", "documented"),
        limits: { maxContextTokens: 128_000, maxOutputTokens: 4_096 },
      },
      "unknown",
      "documented",
    );
  }
  return createUnknownCapabilities("declared", {});
}

export function toCohereModelMetadata(model: CohereModelWire, endpointOrigin: string): ModelMetadata {
  const base = getCohereCapabilities(model.name);
  return {
    providerId: "cohere",
    modelId: model.name,
    displayName: model.name,
    endpointOrigin,
    capabilities: {
      ...base,
      limits: {
        ...base.limits,
        ...(model.context_length === undefined ? {} : { maxContextTokens: model.context_length }),
      },
    },
    rawMetadata: model as unknown as Record<string, unknown>,
  };
}

export function normalizeCohereApiError(params: {
  readonly status: number;
  readonly rawBody: string;
  readonly requestId?: string;
  readonly retryAfterMs?: number;
  readonly stage?: FailureStage;
  readonly extraSecrets?: readonly string[];
}): AelvoSdkError {
  const stage: FailureStage = params.stage ?? "response";
  let parsed: { message?: string } | undefined;
  try {
    if (params.rawBody.trim().startsWith("{")) {
      parsed = JSON.parse(params.rawBody) as { message?: string };
    }
  } catch {
    // Non-JSON
  }
  const message = parsed?.message ?? (params.rawBody || `Cohere API HTTP ${params.status}`);
  const combined = message.toLowerCase();

  const base = {
    providerId: "cohere",
    httpStatus: params.status,
    ...(params.requestId === undefined ? {} : { requestId: params.requestId }),
    ...(params.retryAfterMs === undefined ? {} : { retryAfterMs: params.retryAfterMs }),
    stage,
    ...(params.extraSecrets === undefined ? {} : { extraSecrets: params.extraSecrets }),
  };

  if (/billing|payment|credit/.test(combined) || params.status === 402) return new BillingError(message, base);
  if (params.status === 401 || /invalid api token|unauthenticated/.test(combined)) {
    return new AuthenticationError(message, base);
  }
  if (params.status === 403) return new AuthorizationError(message, base);
  if (params.status === 429) return new RateLimitError(message, { ...base, retryable: true });
  if (params.status === 404 || /model.*not found/.test(combined)) return new UnsupportedModelError(message, base);
  if (/too many tokens|context/.test(combined)) return new ContextLengthError(message, base);
  if (/toxic|safety|blocked/.test(combined)) return new ContentFilterError(message, base);
  if (params.status === 408 || params.status === 504) return new TimeoutError(message, { ...base, retryable: true });
  if (params.status >= 500) return new ModelUnavailableError(message, { ...base, retryable: true });
  if (params.status === 400 || params.status === 422) return new InvalidRequestError(message, base);

  return classifyHttpFailure({
    providerId: "cohere",
    status: params.status,
    message,
    ...(params.requestId === undefined ? {} : { requestId: params.requestId }),
    ...(params.retryAfterMs === undefined ? {} : { retryAfterMs: params.retryAfterMs }),
    stage,
    ...(params.extraSecrets === undefined ? {} : { extraSecrets: params.extraSecrets }),
  });
}

export function normalizeThrownCohereError(
  err: unknown,
  extraSecrets?: readonly string[],
): AelvoSdkError {
  if (err instanceof AelvoSdkError) {
    if (err.httpStatus !== undefined) {
      return normalizeCohereApiError({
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
    return normalizeCohereApiError({
      status: info.status,
      rawBody: info.message,
      ...(extraSecrets === undefined ? {} : { extraSecrets }),
    });
  }
  return new InvalidProtocolResponseError(info.message, {
    providerId: "cohere",
    stage: "response",
    cause: err,
    ...(extraSecrets === undefined ? {} : { extraSecrets }),
  });
}

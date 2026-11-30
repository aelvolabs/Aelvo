import { capability, createCapabilities, createUnknownCapabilities } from "../../capabilities/matrix.js";
import type { ModelMetadata, ProviderCapabilities } from "../../contracts/capabilities.js";
import type { FinishReason, UsageMetadata } from "../../contracts/inference.js";
import type { FailureStage } from "../../contracts/telemetry.js";
import {
  AelvoSdkError,
  ContextLengthError,
  InvalidProtocolResponseError,
  InvalidRequestError,
  LocalModelUnavailableError,
  LocalServerUnavailableError,
  ModelUnavailableError,
  ResourceExhaustedError,
  TimeoutError,
  UnsupportedOperationError,
  classifyHttpFailure,
  unwrapNestedErrorInfo,
} from "../../errors/sdk-error.js";
import type { LocalTimingMetadata } from "../local/types.js";

export const OLLAMA_DEFAULT_BASE_URL = "http://localhost:11434";

export interface OllamaToolCallWire {
  readonly id?: string;
  readonly function?: {
    readonly index?: number;
    readonly name?: string;
    readonly arguments?: Record<string, unknown> | string;
  };
}

export interface OllamaMessageWire {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content: string;
  readonly thinking?: string;
  readonly images?: readonly string[];
  readonly tool_calls?: readonly OllamaToolCallWire[];
  readonly tool_name?: string;
}

export interface OllamaChatResponseWire {
  readonly model?: string;
  readonly created_at?: string;
  readonly message?: {
    readonly role?: string;
    readonly content?: string;
    readonly thinking?: string;
    readonly tool_calls?: readonly OllamaToolCallWire[];
  };
  readonly response?: string;
  readonly thinking?: string;
  readonly done?: boolean;
  readonly done_reason?: string;
  readonly total_duration?: number;
  readonly load_duration?: number;
  readonly prompt_eval_count?: number;
  readonly prompt_eval_duration?: number;
  readonly eval_count?: number;
  readonly eval_duration?: number;
  readonly error?: string;
}

export interface OllamaTagModelWire {
  readonly name: string;
  readonly model?: string;
  readonly size?: number;
  readonly digest?: string;
  readonly details?: {
    readonly family?: string;
    readonly families?: readonly string[];
    readonly parameter_size?: string;
    readonly quantization_level?: string;
  };
}

export interface OllamaPsModelWire {
  readonly name: string;
  readonly model?: string;
  readonly size?: number;
  readonly size_vram?: number;
  readonly context_length?: number;
  readonly expires_at?: string;
}

export interface OllamaShowResponseWire {
  readonly capabilities?: readonly string[];
  readonly details?: {
    readonly family?: string;
    readonly parameter_size?: string;
    readonly quantization_level?: string;
  };
  readonly model_info?: Readonly<Record<string, unknown>>;
  readonly thinking?: { readonly values?: readonly unknown[]; readonly default?: unknown };
}

export interface OllamaEmbedResponseWire {
  readonly model?: string;
  readonly embeddings?: ReadonlyArray<readonly number[]>;
  readonly prompt_eval_count?: number;
  readonly total_duration?: number;
  readonly load_duration?: number;
}

export function nsToMs(ns: number | undefined): number | undefined {
  if (ns === undefined || !Number.isFinite(ns) || ns < 0) return undefined;
  return Number((ns / 1_000_000).toFixed(3));
}

export function computeOllamaTimings(wire: OllamaChatResponseWire): LocalTimingMetadata | undefined {
  const loadMs = nsToMs(wire.load_duration);
  const promptMs = nsToMs(wire.prompt_eval_duration);
  const evalMs = nsToMs(wire.eval_duration);
  const totalMs = nsToMs(wire.total_duration);
  const promptTps =
    wire.prompt_eval_count !== undefined && wire.prompt_eval_duration && wire.prompt_eval_duration > 0
      ? Number(((wire.prompt_eval_count / wire.prompt_eval_duration) * 1e9).toFixed(2))
      : undefined;
  const evalTps =
    wire.eval_count !== undefined && wire.eval_duration && wire.eval_duration > 0
      ? Number(((wire.eval_count / wire.eval_duration) * 1e9).toFixed(2))
      : undefined;

  if (
    loadMs === undefined &&
    promptMs === undefined &&
    evalMs === undefined &&
    totalMs === undefined &&
    wire.prompt_eval_count === undefined &&
    wire.eval_count === undefined
  ) {
    return undefined;
  }

  return {
    ...(loadMs === undefined ? {} : { loadDurationMs: loadMs }),
    ...(wire.prompt_eval_count === undefined ? {} : { promptEvalCount: wire.prompt_eval_count }),
    ...(promptMs === undefined ? {} : { promptEvalDurationMs: promptMs }),
    ...(wire.eval_count === undefined ? {} : { evalCount: wire.eval_count }),
    ...(evalMs === undefined ? {} : { evalDurationMs: evalMs }),
    ...(totalMs === undefined ? {} : { totalDurationMs: totalMs }),
    ...(promptTps === undefined ? {} : { promptTokensPerSec: promptTps }),
    ...(evalTps === undefined ? {} : { evalTokensPerSec: evalTps }),
  };
}

export function mapOllamaUsage(wire: OllamaChatResponseWire): UsageMetadata | undefined {
  const input = wire.prompt_eval_count;
  const output = wire.eval_count;
  if (input === undefined && output === undefined) return undefined;
  return {
    ...(input === undefined ? {} : { inputTokens: input }),
    ...(output === undefined ? {} : { outputTokens: output }),
    ...(input !== undefined && output !== undefined ? { totalTokens: input + output } : {}),
  };
}

export function mapOllamaFinishReason(doneReason: string | undefined, toolCallsCount: number): FinishReason {
  if (toolCallsCount > 0 || doneReason === "tool_calls") return "tool_calls";
  if (doneReason === "length") return "length";
  if (doneReason === "stop" || doneReason === "load" || doneReason === "unload") return "stop";
  return "stop";
}

export function getOllamaCapabilities(modelId?: string, show?: OllamaShowResponseWire): ProviderCapabilities {
  if (modelId === undefined && show === undefined) {
    return createCapabilities(
      {
        textGeneration: capability("supported", "documented"),
        streaming: capability("supported", "documented"),
        functionCalling: capability("partial", "documented", "Model-dependent in Ollama"),
        parallelFunctionCalling: capability("partial", "documented"),
        structuredOutputs: capability("supported", "documented"),
        embeddings: capability("supported", "documented"),
        reasoning: capability("partial", "documented", "Supported on thinking-capable models"),
        imageInput: capability("partial", "documented", "Supported on vision-capable models"),
        localInference: capability("supported", "documented"),
      },
      "unknown",
      "documented",
    );
  }

  if (show !== undefined) {
    const caps = new Set(show.capabilities ?? []);
    const hasTools = caps.has("tools");
    const hasVision = caps.has("vision");
    const hasThinking = caps.has("thinking") || show.thinking !== undefined;
    const isEmbed = caps.has("embedding");
    return createCapabilities(
      {
        textGeneration: isEmbed ? capability("unsupported", "discovered") : capability("supported", "discovered"),
        streaming: isEmbed ? capability("unsupported", "discovered") : capability("supported", "discovered"),
        functionCalling: capability(hasTools ? "supported" : "unknown", "discovered"),
        structuredOutputs: capability("supported", "documented"),
        embeddings: capability(isEmbed ? "supported" : "unknown", "discovered"),
        reasoning: capability(hasThinking ? "supported" : "unknown", "discovered"),
        imageInput: capability(hasVision ? "supported" : "unknown", "discovered"),
        localInference: capability("supported", "discovered"),
      },
      "unknown",
      "discovered",
    );
  }

  return createUnknownCapabilities("declared", {});
}

export function toOllamaModelMetadata(model: OllamaTagModelWire, endpointOrigin: string): ModelMetadata {
  return {
    providerId: "ollama",
    modelId: model.name,
    displayName: model.name,
    endpointOrigin,
    capabilities: createCapabilities(
      {
        textGeneration: capability("supported", "discovered"),
        streaming: capability("supported", "discovered"),
        structuredOutputs: capability("supported", "documented"),
        localInference: capability("supported", "discovered"),
      },
      "unknown",
      "discovered",
    ),
    rawMetadata: model as unknown as Record<string, unknown>,
  };
}

export function normalizeOllamaApiError(params: {
  readonly status: number;
  readonly rawBody: string;
  readonly requestId?: string;
  readonly stage?: FailureStage;
}): AelvoSdkError {
  const stage: FailureStage = params.stage ?? "response";
  let parsed: { error?: string } | undefined;
  try {
    if (params.rawBody.trim().startsWith("{")) {
      parsed = JSON.parse(params.rawBody) as { error?: string };
    }
  } catch {
    // Non-JSON
  }
  const message = parsed?.error ?? (params.rawBody || `Ollama API HTTP ${params.status}`);
  const combined = message.toLowerCase();

  const base = {
    providerId: "ollama",
    httpStatus: params.status,
    ...(params.requestId === undefined ? {} : { requestId: params.requestId }),
    stage,
  };

  if (/out of memory|requires more system memory|cuda.*memory|vram|oom/.test(combined)) {
    return new ResourceExhaustedError(message, { ...base, retryable: false });
  }
  if (params.status === 404) {
    if (/not found/.test(combined) && /model|pull/.test(combined)) {
      return new LocalModelUnavailableError(message, base);
    }
    if (/404 page not found/.test(combined)) {
      return new UnsupportedOperationError(message, base);
    }
    return new LocalModelUnavailableError(message, base);
  }
  if (/context|too many tokens/.test(combined)) return new ContextLengthError(message, base);
  if (params.status === 408 || params.status === 504) return new TimeoutError(message, { ...base, retryable: true });
  if (params.status >= 500) return new ModelUnavailableError(message, { ...base, retryable: true });
  if (params.status === 400) return new InvalidRequestError(message, base);

  return classifyHttpFailure({
    providerId: "ollama",
    status: params.status,
    message,
    ...(params.requestId === undefined ? {} : { requestId: params.requestId }),
    stage,
  });
}

export function normalizeThrownOllamaError(err: unknown): AelvoSdkError {
  if (err instanceof AelvoSdkError) {
    if (err.httpStatus !== undefined && err.stage !== "stream_parse") {
      return normalizeOllamaApiError({
        status: err.httpStatus,
        rawBody: err.message,
        ...(err.requestId === undefined ? {} : { requestId: err.requestId }),
        stage: err.stage,
      });
    }
    if (err.code === "CONNECTION_ERROR") {
      return new LocalServerUnavailableError(err.message, {
        providerId: "ollama",
        stage: err.stage,
        retryable: err.retryable,
        cause: err,
      });
    }
    return err;
  }
  const info = unwrapNestedErrorInfo(err);
  if (info.status !== undefined) {
    return normalizeOllamaApiError({ status: info.status, rawBody: info.message });
  }
  return new InvalidProtocolResponseError(info.message, {
    providerId: "ollama",
    stage: "response",
    cause: err,
  });
}

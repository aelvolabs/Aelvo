import { capability, createCapabilities, createUnknownCapabilities } from "../../capabilities/matrix.js";
import type { ModelMetadata, ProviderCapabilities } from "../../contracts/capabilities.js";
import type { FinishReason, InferenceRequest, InferenceResponse, UsageMetadata } from "../../contracts/inference.js";
import type { MessagePart, ToolCall } from "../../contracts/messages.js";
import type { FailureStage } from "../../contracts/telemetry.js";
import {
  AelvoSdkError,
  AuthenticationError,
  AuthorizationError,
  ContentFilterError,
  ContextLengthError,
  InvalidProtocolResponseError,
  InvalidRequestError,
  ModelUnavailableError,
  RateLimitError,
  TimeoutError,
  UnsupportedCapabilityError,
  UnsupportedModelError,
  classifyHttpFailure,
  unwrapNestedErrorInfo,
} from "../../errors/sdk-error.js";

export function bedrockRuntimeBaseUrl(region: string): string {
  return `https://bedrock-runtime.${region}.amazonaws.com`;
}

export function bedrockControlBaseUrl(region: string): string {
  return `https://bedrock.${region}.amazonaws.com`;
}

export interface BedrockFoundationModelWire {
  readonly modelId: string;
  readonly modelName?: string;
  readonly providerName?: string;
  readonly responseStreamingSupported?: boolean;
  readonly inputModalities?: readonly string[];
  readonly outputModalities?: readonly string[];
}

export interface BedrockConverseResponseWire {
  readonly output?: {
    readonly message?: {
      readonly role?: string;
      readonly content?: ReadonlyArray<Record<string, unknown>>;
    };
  };
  readonly stopReason?: string;
  readonly usage?: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly totalTokens?: number;
  };
  readonly metrics?: { readonly latencyMs?: number };
}

export function mapBedrockStopReason(raw: string | undefined): FinishReason {
  switch (raw) {
    case "end_turn":
    case "stop_sequence":
      return "stop";
    case "max_tokens":
      return "length";
    case "tool_use":
      return "tool_calls";
    case "guardrail_intervened":
    case "content_filtered":
      return "content_filter";
    default:
      return "unknown";
  }
}

export function mapBedrockUsage(
  raw: { inputTokens?: number; outputTokens?: number; totalTokens?: number } | undefined,
): UsageMetadata | undefined {
  if (raw === undefined) return undefined;
  return {
    ...(raw.inputTokens === undefined ? {} : { inputTokens: raw.inputTokens }),
    ...(raw.outputTokens === undefined ? {} : { outputTokens: raw.outputTokens }),
    ...(raw.totalTokens === undefined ? {} : { totalTokens: raw.totalTokens }),
  };
}

export function getBedrockCapabilities(modelId?: string): ProviderCapabilities {
  if (modelId === undefined) {
    return createCapabilities(
      {
        textGeneration: capability("supported", "documented"),
        streaming: capability("supported", "documented"),
        functionCalling: capability("supported", "documented"),
        parallelFunctionCalling: capability("supported", "documented"),
        imageInput: capability("supported", "documented"),
        localInference: capability("unsupported", "documented"),
      },
      "unknown",
      "documented",
    );
  }
  const lower = modelId.toLowerCase();
  if (lower.includes("anthropic.claude")) {
    return createCapabilities(
      {
        textGeneration: capability("supported", "documented"),
        streaming: capability("supported", "documented"),
        functionCalling: capability("supported", "documented"),
        parallelFunctionCalling: capability("supported", "documented"),
        imageInput: capability("supported", "documented"),
        reasoning: capability(lower.includes("3-7") || lower.includes("claude-sonnet-4") || lower.includes("claude-opus-4") ? "supported" : "unknown", "documented"),
        localInference: capability("unsupported", "documented"),
      },
      "unknown",
      "documented",
    );
  }
  if (lower.includes("amazon.nova") || lower.includes("mistral.") || lower.includes("meta.llama")) {
    return createCapabilities(
      {
        textGeneration: capability("supported", "documented"),
        streaming: capability("supported", "documented"),
        functionCalling: capability(lower.includes("llama3-1") || lower.includes("llama3-2") || lower.includes("llama3-3") || lower.includes("nova") || lower.includes("mistral-large") ? "supported" : "unknown", "documented"),
        localInference: capability("unsupported", "documented"),
      },
      "unknown",
      "documented",
    );
  }
  return createUnknownCapabilities("declared", {});
}

export function toBedrockModelMetadata(
  model: BedrockFoundationModelWire,
  endpointOrigin: string,
): ModelMetadata {
  const base = getBedrockCapabilities(model.modelId);
  return {
    providerId: "bedrock",
    modelId: model.modelId,
    ...(model.modelName === undefined ? {} : { displayName: model.modelName }),
    endpointOrigin,
    capabilities: {
      ...base,
      ...(model.responseStreamingSupported === undefined
        ? {}
        : {
            streaming: capability(
              model.responseStreamingSupported ? "supported" : "unsupported",
              "discovered",
            ),
          }),
    },
    rawMetadata: model as unknown as Record<string, unknown>,
  };
}

export function buildBedrockConverseRequestBody(
  request: InferenceRequest,
): { readonly modelId: string; readonly body: Record<string, unknown> } {
  const modelId = typeof request.model === "string" ? request.model : request.model.modelId;
  const sysBlocks: Array<{ text: string }> = [];
  if (request.systemInstruction !== undefined && request.systemInstruction.trim().length > 0) {
    sysBlocks.push({ text: request.systemInstruction });
  }

  const messages: Array<{ role: "user" | "assistant"; content: Array<Record<string, unknown>> }> = [];

  for (const msg of request.messages) {
    if (msg.role === "system") {
      const txt = msg.content.filter((p) => p.type === "text").map((p) => (p.type === "text" ? p.text : "")).join("\n");
      if (txt.length > 0) sysBlocks.push({ text: txt });
      continue;
    }

    if (msg.role === "user" || msg.role === "tool") {
      const blocks: Array<Record<string, unknown>> = [];
      for (const p of msg.content) {
        if (p.type === "text") {
          blocks.push({ text: p.text });
        } else if (p.type === "image") {
          if (p.source.kind !== "bytes" && p.source.kind !== "base64") {
            throw new InvalidRequestError(
              `Bedrock Converse requires inline bytes/base64 images, got "${p.source.kind}"`,
              { providerId: "bedrock", stage: "validation" },
            );
          }
          const mime = p.source.mimeType.toLowerCase();
          const format = mime.includes("png") ? "png" : mime.includes("webp") ? "webp" : mime.includes("gif") ? "gif" : "jpeg";
          const bytes =
            p.source.kind === "bytes"
              ? Buffer.from(p.source.data).toString("base64")
              : p.source.data;
          blocks.push({ image: { format, source: { bytes } } });
        } else if (p.type === "tool_result") {
          const raw = p.response.content;
          const content =
            typeof raw === "string" ? [{ text: raw }] : [{ json: raw }];
          blocks.push({
            toolResult: {
              toolUseId: p.response.callId,
              content,
              status: p.response.isError ? "error" : "success",
            },
          });
        } else {
          throw new InvalidRequestError(
            `Unsupported part type "${p.type}" in Bedrock Converse user message`,
            { providerId: "bedrock", stage: "validation" },
          );
        }
      }
      const prev = messages[messages.length - 1];
      if (prev !== undefined && prev.role === "user" && Array.isArray(prev.content)) {
        (prev.content as Array<Record<string, unknown>>).push(...blocks);
      } else {
        messages.push({ role: "user", content: blocks });
      }
      continue;
    }

    if (msg.role === "assistant") {
      const blocks: Array<Record<string, unknown>> = [];
      for (const p of msg.content) {
        if (p.type === "text" && p.text.length > 0) {
          blocks.push({ text: p.text });
        } else if (p.type === "thinking" && p.text.length > 0) {
          blocks.push({
            reasoningContent: {
              reasoningText: {
                text: p.text,
                ...(p.signature === undefined ? {} : { signature: p.signature }),
              },
            },
          });
        } else if (p.type === "tool_call") {
          blocks.push({
            toolUse: {
              toolUseId: p.call.id,
              name: p.call.name,
              input: p.call.arguments,
            },
          });
        }
      }
      messages.push({ role: "assistant", content: blocks });
    }
  }

  const body: Record<string, unknown> = { messages };
  if (sysBlocks.length > 0) body["system"] = sysBlocks;

  const opts = request.options;
  const infCfg: Record<string, unknown> = {};
  if (opts?.maxOutputTokens !== undefined) infCfg["maxTokens"] = opts.maxOutputTokens;
  if (opts?.temperature !== undefined) infCfg["temperature"] = opts.temperature;
  if (opts?.topP !== undefined) infCfg["topP"] = opts.topP;
  if (opts?.stopSequences !== undefined && opts.stopSequences.length > 0) {
    infCfg["stopSequences"] = [...opts.stopSequences];
  }
  if (Object.keys(infCfg).length > 0) body["inferenceConfig"] = infCfg;

  if (request.tools !== undefined && request.tools.length > 0) {
    const toolConfig: Record<string, unknown> = {
      tools: request.tools.map((t) => ({
        toolSpec: {
          name: t.name,
          description: t.description,
          inputSchema: { json: t.parameters },
        },
      })),
    };
    if (request.toolChoice !== undefined) {
      if (request.toolChoice === "auto") toolConfig["toolChoice"] = { auto: {} };
      else if (request.toolChoice === "required") toolConfig["toolChoice"] = { any: {} };
      else if (request.toolChoice === "none") {
        throw new UnsupportedCapabilityError("Bedrock Converse does not support toolChoice='none'", {
          providerId: "bedrock",
          details: { capability: "toolChoice" },
        });
      } else {
        toolConfig["toolChoice"] = { tool: { name: request.toolChoice.name } };
      }
    }
    body["toolConfig"] = toolConfig;
  }

  if (
    opts?.extensions?.["additionalModelRequestFields"] !== undefined &&
    typeof opts.extensions["additionalModelRequestFields"] === "object"
  ) {
    body["additionalModelRequestFields"] = opts.extensions["additionalModelRequestFields"];
  }

  return { modelId, body };
}

export function parseBedrockConverseResponse(params: {
  readonly data: BedrockConverseResponseWire;
  readonly modelId: string;
  readonly requestId?: string;
}): InferenceResponse {
  const { data } = params;
  const stopReason = mapBedrockStopReason(data.stopReason);
  if (stopReason === "content_filter") {
    throw new ContentFilterError(`Bedrock Converse blocked output (${data.stopReason})`, {
      providerId: "bedrock",
      stage: "response",
    });
  }

  const parts: MessagePart[] = [];
  const toolCalls: ToolCall[] = [];
  let text = "";

  for (const block of data.output?.message?.content ?? []) {
    if (typeof block["text"] === "string") {
      text += block["text"];
      parts.push({ type: "text", text: block["text"] });
    } else if (block["reasoningContent"] !== undefined && typeof block["reasoningContent"] === "object") {
      const rt = (block["reasoningContent"] as { reasoningText?: { text?: string; signature?: string } })
        .reasoningText;
      if (rt?.text !== undefined) {
        parts.push({
          type: "thinking",
          text: rt.text,
          ...(rt.signature === undefined ? {} : { signature: rt.signature }),
        });
      }
    } else if (block["toolUse"] !== undefined && typeof block["toolUse"] === "object") {
      const tu = block["toolUse"] as {
        toolUseId?: string;
        name?: string;
        input?: Record<string, unknown>;
      };
      const call: ToolCall = {
        id: tu.toolUseId ?? `bedrock_call_${toolCalls.length + 1}`,
        name: tu.name ?? "",
        arguments: tu.input ?? {},
      };
      toolCalls.push(call);
      parts.push({ type: "tool_call", call });
    }
  }

  const usage = mapBedrockUsage(data.usage);
  return {
    providerId: "bedrock",
    modelId: params.modelId,
    ...(params.requestId === undefined ? {} : { requestId: params.requestId }),
    message: { role: "assistant", content: parts },
    text,
    toolCalls,
    finishReason: stopReason,
    ...(usage === undefined ? {} : { usage }),
    ...(data.metrics === undefined ? {} : { rawMetadata: { metrics: data.metrics } }),
  };
}

export function normalizeBedrockApiError(params: {
  readonly status: number;
  readonly rawBody: string;
  readonly exceptionType?: string;
  readonly requestId?: string;
  readonly retryAfterMs?: number;
  readonly stage?: FailureStage;
  readonly extraSecrets?: readonly string[];
}): AelvoSdkError {
  const stage: FailureStage = params.stage ?? "response";
  let parsed: { message?: string; Message?: string } | undefined;
  try {
    if (params.rawBody.trim().startsWith("{")) {
      parsed = JSON.parse(params.rawBody) as { message?: string; Message?: string };
    }
  } catch {
    // Non-JSON
  }
  const message =
    parsed?.message ?? parsed?.Message ?? (params.rawBody || `Bedrock HTTP ${params.status}`);
  const combined = `${message} ${params.exceptionType ?? ""}`.toLowerCase();

  const base = {
    providerId: "bedrock",
    httpStatus: params.status,
    ...(params.exceptionType === undefined ? {} : { providerErrorCode: params.exceptionType }),
    ...(params.requestId === undefined ? {} : { requestId: params.requestId }),
    ...(params.retryAfterMs === undefined ? {} : { retryAfterMs: params.retryAfterMs }),
    stage,
    ...(params.extraSecrets === undefined ? {} : { extraSecrets: params.extraSecrets }),
  };

  if (
    params.status === 401 ||
    /unrecognizedclient|invalidSignature|expiredtoken|signaturedoesnotmatch/i.test(combined)
  ) {
    return new AuthenticationError(message, base);
  }
  if (params.status === 403 || /accessdenied/i.test(combined)) {
    return new AuthorizationError(message, base);
  }
  if (params.status === 429 || /throttling/i.test(combined)) {
    return new RateLimitError(message, { ...base, retryable: true });
  }
  if (params.status === 404 || /resourcenotfound/i.test(combined)) {
    return new UnsupportedModelError(message, base);
  }
  if (/too many tokens|context|input is too long/i.test(combined)) {
    return new ContextLengthError(message, base);
  }
  if (params.status === 408 || params.status === 504) {
    return new TimeoutError(message, { ...base, retryable: true });
  }
  if (params.status >= 500 || /serviceunavailable|internalserver|modelnotready/i.test(combined)) {
    return new ModelUnavailableError(message, { ...base, retryable: true });
  }
  if (params.status === 400 || /validationexception/i.test(combined)) {
    return new InvalidRequestError(message, base);
  }

  return classifyHttpFailure({
    providerId: "bedrock",
    status: params.status,
    message,
    ...(params.exceptionType === undefined ? {} : { providerErrorCode: params.exceptionType }),
    ...(params.requestId === undefined ? {} : { requestId: params.requestId }),
    ...(params.retryAfterMs === undefined ? {} : { retryAfterMs: params.retryAfterMs }),
    stage,
    ...(params.extraSecrets === undefined ? {} : { extraSecrets: params.extraSecrets }),
  });
}

export function normalizeThrownBedrockError(
  err: unknown,
  extraSecrets?: readonly string[],
): AelvoSdkError {
  if (err instanceof AelvoSdkError) {
    if (err.httpStatus !== undefined && err.providerErrorCode === undefined && err.stage !== "stream_parse") {
      return normalizeBedrockApiError({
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
    return normalizeBedrockApiError({
      status: info.status,
      rawBody: info.message,
      ...(extraSecrets === undefined ? {} : { extraSecrets }),
    });
  }
  return new InvalidProtocolResponseError(info.message, {
    providerId: "bedrock",
    stage: "response",
    cause: err,
    ...(extraSecrets === undefined ? {} : { extraSecrets }),
  });
}

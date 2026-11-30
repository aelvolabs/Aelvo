import type { ModelMetadata } from "../../../contracts/capabilities.js";
import type {
  InferenceRequest,
  InferenceResponse,
} from "../../../contracts/inference.js";
import type { MessagePart, ToolCall } from "../../../contracts/messages.js";
import type { TelemetrySink } from "../../../contracts/telemetry.js";
import {
  ContentFilterError,
  InvalidProtocolResponseError,
  InvalidRequestError,
  UnsupportedCapabilityError,
} from "../../../errors/sdk-error.js";
import type { NormalizedEndpoint } from "../../../transport/endpoint.js";
import type { HttpTransport } from "../../../transport/http.js";
import { toOpenAIModelMetadata } from "../capabilities.js";
import {
  mapOpenAIFinishReason,
  mapOpenAIUsage,
  normalizeThrownOpenAIError,
  type OpenAIChatCompletionResponse,
  type OpenAIModelsListResponse,
} from "../protocol.js";
import { translateMessagesToOpenAIChat } from "./messages.js";

export interface OpenAIChatProfileConfig {
  readonly providerId: string;
  readonly supportsDeveloperRole: boolean;
  readonly supportsMaxCompletionTokens: boolean;
  readonly supportsTools: boolean;
  readonly supportsToolChoice: boolean;
  readonly supportsParallelToolCalls: boolean;
  readonly supportsJsonSchema: boolean;
  readonly supportsJsonObject: boolean;
  readonly supportsStreamIncludeUsage: boolean;
  readonly supportsReasoningEffort: boolean;
  readonly supportsImageDetail: boolean;
  readonly preserveReasoningContent: boolean;
  readonly supportsModelsDiscovery: boolean;
  readonly isLocal: boolean;
}

export type OpenAIStructuredValidator = (value: unknown) => {
  readonly valid: boolean;
  readonly reason?: string;
};

export function buildOpenAIChatRequestBody(
  request: InferenceRequest,
  profile: OpenAIChatProfileConfig,
  stream: boolean,
): { readonly modelId: string; readonly body: Record<string, unknown> } {
  const modelId = typeof request.model === "string" ? request.model : request.model.modelId;
  const messages = translateMessagesToOpenAIChat(request.messages, request.systemInstruction, {
    providerId: profile.providerId,
    supportsDeveloperRole: profile.supportsDeveloperRole,
    supportsImageDetail: profile.supportsImageDetail,
    preserveReasoningContent: profile.preserveReasoningContent,
  });

  const body: Record<string, unknown> = {
    model: modelId,
    messages,
    stream,
  };

  if (stream && profile.supportsStreamIncludeUsage) {
    body["stream_options"] = { include_usage: true };
  }

  const opts = request.options;
  if (opts?.temperature !== undefined) body["temperature"] = opts.temperature;
  if (opts?.topP !== undefined) body["top_p"] = opts.topP;
  if (opts?.seed !== undefined) body["seed"] = opts.seed;
  if (opts?.stopSequences !== undefined && opts.stopSequences.length > 0) {
    body["stop"] = [...opts.stopSequences];
  }
  if (opts?.maxOutputTokens !== undefined) {
    if (profile.supportsMaxCompletionTokens) {
      body["max_completion_tokens"] = opts.maxOutputTokens;
    } else {
      body["max_tokens"] = opts.maxOutputTokens;
    }
  }

  if (request.tools !== undefined && request.tools.length > 0) {
    if (!profile.supportsTools) {
      throw new UnsupportedCapabilityError(
        `Provider "${profile.providerId}" does not support Chat Completions function calling`,
        { providerId: profile.providerId, details: { capability: "functionCalling" } },
      );
    }
    body["tools"] = request.tools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
        ...(t.strict === undefined ? {} : { strict: t.strict }),
      },
    }));
  }

  if (request.toolChoice !== undefined) {
    if (!profile.supportsToolChoice) {
      throw new UnsupportedCapabilityError(
        `Provider "${profile.providerId}" does not support toolChoice`,
        { providerId: profile.providerId, details: { capability: "toolChoice" } },
      );
    }
    if (typeof request.toolChoice === "string") {
      body["tool_choice"] = request.toolChoice;
    } else {
      body["tool_choice"] = {
        type: "function",
        function: { name: request.toolChoice.name },
      };
    }
  }

  const ext = opts?.extensions ?? {};
  if (ext["parallelToolCalls"] !== undefined) {
    if (!profile.supportsParallelToolCalls) {
      throw new UnsupportedCapabilityError(
        `Provider "${profile.providerId}" does not support parallelToolCalls`,
        { providerId: profile.providerId, details: { capability: "parallelFunctionCalling" } },
      );
    }
    body["parallel_tool_calls"] = Boolean(ext["parallelToolCalls"]);
  }

  if (opts?.reasoning?.effort !== undefined) {
    if (!profile.supportsReasoningEffort) {
      throw new UnsupportedCapabilityError(
        `Provider "${profile.providerId}" does not support reasoning.effort`,
        { providerId: profile.providerId, details: { capability: "reasoning" } },
      );
    }
    body["reasoning_effort"] = opts.reasoning.effort;
  }

  if (opts?.structuredOutput !== undefined) {
    const so = opts.structuredOutput;
    if (so.mode === "json_schema") {
      if (!profile.supportsJsonSchema) {
        throw new UnsupportedCapabilityError(
          `Provider "${profile.providerId}" does not support strict json_schema structured output`,
          { providerId: profile.providerId, details: { capability: "structuredOutputs", mode: "json_schema" } },
        );
      }
      if (so.schema === undefined) {
        throw new InvalidRequestError("structuredOutput.schema is required for json_schema mode", {
          providerId: profile.providerId,
          stage: "validation",
        });
      }
      body["response_format"] = {
        type: "json_schema",
        json_schema: {
          name: so.schemaName ?? "response_schema",
          strict: so.strict ?? true,
          schema: so.schema,
        },
      };
    } else {
      if (!profile.supportsJsonObject) {
        throw new UnsupportedCapabilityError(
          `Provider "${profile.providerId}" does not support json_object mode`,
          { providerId: profile.providerId, details: { capability: "structuredOutputs", mode: "json_object" } },
        );
      }
      body["response_format"] = { type: "json_object" };
    }
  }

  return { modelId, body };
}

export function parseOpenAIChatResponse(params: {
  readonly data: OpenAIChatCompletionResponse;
  readonly providerId: string;
  readonly modelId: string;
  readonly requestId?: string;
  readonly structuredValidator?: OpenAIStructuredValidator;
  readonly structuredMode?: "json_object" | "json_schema";
}): InferenceResponse {
  const { data, providerId } = params;
  const choice = data.choices?.[0];
  if (choice === undefined || choice.message === undefined) {
    throw new InvalidProtocolResponseError(
      `${providerId} response contained no choices[0].message`,
      { providerId, stage: "response" },
    );
  }

  const finishReason = mapOpenAIFinishReason(choice.finish_reason);
  if (finishReason === "content_filter") {
    throw new ContentFilterError(`${providerId} blocked response via content_filter`, {
      providerId,
      stage: "response",
    });
  }

  const msg = choice.message;
  const text = typeof msg.content === "string" ? msg.content : "";
  const reasoning =
    typeof msg.reasoning_content === "string"
      ? msg.reasoning_content
      : typeof msg.reasoning === "string"
        ? msg.reasoning
        : undefined;

  const toolCalls: ToolCall[] = [];
  let syntheticCounter = 0;
  for (const tc of msg.tool_calls ?? []) {
    const name = tc.function?.name;
    if (typeof name !== "string" || name.trim().length === 0) {
      throw new InvalidProtocolResponseError(`${providerId} tool_call missing function.name`, {
        providerId,
        stage: "response",
      });
    }
    const rawArgs = tc.function?.arguments ?? "{}";
    let parsedArgs: unknown;
    try {
      parsedArgs = JSON.parse(rawArgs.trim().length === 0 ? "{}" : rawArgs);
    } catch (cause) {
      throw new InvalidProtocolResponseError(
        `${providerId} tool_call "${name}" returned malformed JSON arguments`,
        { providerId, stage: "response", cause },
      );
    }
    if (parsedArgs === null || typeof parsedArgs !== "object" || Array.isArray(parsedArgs)) {
      throw new InvalidProtocolResponseError(
        `${providerId} tool_call "${name}" arguments must decode to an object`,
        { providerId, stage: "response" },
      );
    }
    toolCalls.push({
      id: typeof tc.id === "string" && tc.id.length > 0 ? tc.id : `call_${++syntheticCounter}`,
      name,
      arguments: parsedArgs as Record<string, unknown>,
      rawArguments: rawArgs,
    });
  }

  let structuredJson: unknown;
  if (params.structuredMode !== undefined) {
    try {
      structuredJson = JSON.parse(text);
    } catch (cause) {
      throw new InvalidProtocolResponseError(
        `${providerId} structured output is not valid JSON`,
        { providerId, stage: "response", cause },
      );
    }
    if (params.structuredValidator !== undefined) {
      const check = params.structuredValidator(structuredJson);
      if (!check.valid) {
        throw new InvalidProtocolResponseError(
          `${providerId} structured output failed schema validation: ${check.reason ?? "invalid"}`,
          { providerId, stage: "response" },
        );
      }
    }
  }

  const parts: MessagePart[] = [];
  if (reasoning !== undefined && reasoning.length > 0) {
    parts.push({ type: "thinking", text: reasoning });
  }
  if (text.length > 0) {
    parts.push({ type: "text", text });
  }
  for (const call of toolCalls) {
    parts.push({ type: "tool_call", call });
  }

  const usage = mapOpenAIUsage(data.usage);
  const resolvedReqId = params.requestId ?? data.id;
  const rawMeta: Record<string, unknown> = {};
  if (Array.isArray(data.citations) && data.citations.length > 0) rawMeta["citations"] = data.citations;
  if (Array.isArray(data.search_results) && data.search_results.length > 0) {
    rawMeta["search_results"] = data.search_results;
  }

  return {
    providerId,
    modelId: data.model ?? params.modelId,
    ...(resolvedReqId === undefined ? {} : { requestId: resolvedReqId }),
    message: {
      role: "assistant",
      content: parts,
      ...(reasoning !== undefined && reasoning.length > 0
        ? { metadata: { reasoning_content: reasoning } }
        : {}),
    },
    text,
    toolCalls,
    ...(structuredJson === undefined ? {} : { structuredJson }),
    finishReason,
    ...(usage === undefined ? {} : { usage }),
    ...(Object.keys(rawMeta).length === 0 ? {} : { rawMetadata: rawMeta }),
  };
}

export async function executeOpenAIChatGenerate(params: {
  readonly request: InferenceRequest;
  readonly profile: OpenAIChatProfileConfig;
  readonly endpoint: NormalizedEndpoint;
  readonly http: HttpTransport;
  readonly path: string;
  readonly query?: Readonly<Record<string, string>>;
  readonly resolveHeaders: () => Promise<{
    readonly headers: Readonly<Record<string, string>>;
    readonly secrets: readonly string[];
  }>;
  readonly structuredValidator?: OpenAIStructuredValidator;
  readonly telemetry?: TelemetrySink;
}): Promise<InferenceResponse> {
  const { modelId, body } = buildOpenAIChatRequestBody(params.request, params.profile, false);
  const { headers, secrets } = await params.resolveHeaders();
  try {
    const res = await params.http.requestJson<OpenAIChatCompletionResponse>({
      providerId: params.profile.providerId,
      endpoint: params.endpoint,
      method: "POST",
      path: params.path,
      ...(params.query === undefined ? {} : { query: params.query }),
      headers,
      body,
      ...(params.request.options?.timeoutMs === undefined
        ? {}
        : { timeoutMs: params.request.options.timeoutMs }),
      ...(params.request.options?.signal === undefined ? {} : { signal: params.request.options.signal }),
      extraSecrets: secrets,
      ...(params.telemetry === undefined ? {} : { telemetry: params.telemetry }),
    });
    return parseOpenAIChatResponse({
      data: res.data,
      providerId: params.profile.providerId,
      modelId,
      ...(res.requestId === undefined ? {} : { requestId: res.requestId }),
      ...(params.structuredValidator === undefined ? {} : { structuredValidator: params.structuredValidator }),
      ...(params.request.options?.structuredOutput?.mode === undefined
        ? {}
        : { structuredMode: params.request.options.structuredOutput.mode }),
    });
  } catch (err) {
    throw normalizeThrownOpenAIError({
      providerId: params.profile.providerId,
      error: err,
      isLocal: params.profile.isLocal,
      extraSecrets: secrets,
    });
  }
}

export async function discoverOpenAIModels(params: {
  readonly providerId: string;
  readonly endpoint: NormalizedEndpoint;
  readonly http: HttpTransport;
  readonly path?: string;
  readonly query?: Readonly<Record<string, string>>;
  readonly isLocal?: boolean;
  readonly resolveHeaders: () => Promise<{
    readonly headers: Readonly<Record<string, string>>;
    readonly secrets: readonly string[];
  }>;
  readonly telemetry?: TelemetrySink;
}): Promise<readonly ModelMetadata[]> {
  const { headers, secrets } = await params.resolveHeaders();
  try {
    const res = await params.http.requestJson<OpenAIModelsListResponse>({
      providerId: params.providerId,
      endpoint: params.endpoint,
      method: "GET",
      path: params.path ?? "/models",
      ...(params.query === undefined ? {} : { query: params.query }),
      headers,
      extraSecrets: secrets,
      ...(params.telemetry === undefined ? {} : { telemetry: params.telemetry }),
    });
    return (res.data.data ?? []).map((m) =>
      toOpenAIModelMetadata(m, params.endpoint.origin, params.providerId),
    );
  } catch (err) {
    throw normalizeThrownOpenAIError({
      providerId: params.providerId,
      error: err,
      ...(params.isLocal === undefined ? {} : { isLocal: params.isLocal }),
      extraSecrets: secrets,
    });
  }
}

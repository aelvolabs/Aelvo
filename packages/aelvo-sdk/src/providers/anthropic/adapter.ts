import { assertValidCredential, extractCredentialSecrets } from "../../auth/credentials.js";
import type { ModelMetadata, ProviderCapabilities } from "../../contracts/capabilities.js";
import type {
  InferenceRequest,
  InferenceResponse,
  InferenceStream,
} from "../../contracts/inference.js";
import type { MessagePart, ToolCall } from "../../contracts/messages.js";
import {
  ContentFilterError,
  InvalidConfigError,
  InvalidProtocolResponseError,
  InvalidRequestError,
  UnsupportedCapabilityError,
} from "../../errors/sdk-error.js";
import { validateTrustedEndpoint } from "../../transport/endpoint.js";
import type {
  ProviderAdapterContext,
  ProviderAdapterFactory,
  ProviderAdapterInstance,
} from "../adapter.js";
import { getAnthropicCapabilities, toAnthropicModelMetadata } from "./capabilities.js";
import { translateMessagesToAnthropic } from "./messages.js";
import {
  ANTHROPIC_DEFAULT_BASE_URL,
  ANTHROPIC_DEFAULT_VERSION,
  mapAnthropicStopReason,
  mapAnthropicUsage,
  normalizeThrownAnthropicError,
  type AnthropicMessagesResponse,
  type AnthropicModelsListResponse,
} from "./protocol.js";
import { streamAnthropicMessages } from "./streaming.js";

export type AnthropicStructuredValidator = (value: unknown) => {
  readonly valid: boolean;
  readonly reason?: string;
};

export interface AnthropicAdapterOptions {
  readonly baseUrl?: string;
  readonly apiVersion?: string;
  readonly defaultMaxTokens?: number;
  readonly structuredValidator?: AnthropicStructuredValidator;
}

function buildAnthropicRequestBody(
  request: InferenceRequest,
  defaultMaxTokens: number,
  stream: boolean,
): { readonly modelId: string; readonly body: Record<string, unknown> } {
  const modelId = typeof request.model === "string" ? request.model : request.model.modelId;
  const caps = getAnthropicCapabilities(modelId);
  const { system, messages } = translateMessagesToAnthropic(
    request.messages,
    request.systemInstruction,
  );
  if (messages.length === 0) {
    throw new InvalidRequestError("Anthropic Messages requires at least one non-system message", {
      providerId: "anthropic",
      stage: "validation",
    });
  }

  const opts = request.options;
  const maxTokens = opts?.maxOutputTokens ?? defaultMaxTokens;
  const body: Record<string, unknown> = {
    model: modelId,
    max_tokens: maxTokens,
    messages,
    stream,
  };
  if (system !== undefined) body["system"] = system;
  if (opts?.temperature !== undefined) body["temperature"] = opts.temperature;
  if (opts?.topP !== undefined) body["top_p"] = opts.topP;
  if (opts?.topK !== undefined) body["top_k"] = opts.topK;
  if (opts?.stopSequences !== undefined && opts.stopSequences.length > 0) {
    body["stop_sequences"] = [...opts.stopSequences];
  }

  if (opts?.reasoning !== undefined && opts.reasoning.enabled !== false) {
    if (caps.reasoning.support === "unsupported") {
      throw new UnsupportedCapabilityError(
        `Anthropic model "${modelId}" does not support extended thinking`,
        { providerId: "anthropic", details: { modelId, capability: "reasoning" } },
      );
    }
    const budget = opts.reasoning.budgetTokens ?? Math.min(2048, Math.max(1024, Math.floor(maxTokens / 2)));
    if (budget < 1024 || budget >= maxTokens) {
      throw new InvalidRequestError(
        `Anthropic thinking.budget_tokens (${budget}) must be >= 1024 and < max_tokens (${maxTokens})`,
        { providerId: "anthropic", stage: "validation" },
      );
    }
    body["thinking"] = { type: "enabled", budget_tokens: budget };
  }

  if (request.tools !== undefined && request.tools.length > 0) {
    body["tools"] = request.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
    }));
  }

  if (request.toolChoice !== undefined) {
    if (request.toolChoice === "auto") body["tool_choice"] = { type: "auto" };
    else if (request.toolChoice === "none") body["tool_choice"] = { type: "none" };
    else if (request.toolChoice === "required") body["tool_choice"] = { type: "any" };
    else body["tool_choice"] = { type: "tool", name: request.toolChoice.name };
  }

  if (opts?.structuredOutput !== undefined) {
    if (caps.structuredOutputs.support === "unsupported") {
      throw new UnsupportedCapabilityError(
        `Anthropic model "${modelId}" does not support native structured output format`,
        { providerId: "anthropic", details: { modelId, capability: "structuredOutputs" } },
      );
    }
    if (opts.structuredOutput.mode === "json_schema" && opts.structuredOutput.schema !== undefined) {
      body["output_config"] = {
        format: {
          type: "json_schema",
          schema: opts.structuredOutput.schema,
        },
      };
    }
  }

  return { modelId, body };
}

function parseAnthropicResponse(params: {
  readonly data: AnthropicMessagesResponse;
  readonly modelId: string;
  readonly requestId?: string;
  readonly structuredValidator?: AnthropicStructuredValidator;
  readonly structuredMode?: "json_object" | "json_schema";
}): InferenceResponse {
  const { data } = params;
  const finishReason = mapAnthropicStopReason(data.stop_reason);
  if (finishReason === "content_filter") {
    throw new ContentFilterError("Anthropic refused response", {
      providerId: "anthropic",
      stage: "response",
    });
  }

  const parts: MessagePart[] = [];
  const toolCalls: ToolCall[] = [];
  let text = "";

  for (const block of data.content ?? []) {
    if (block.type === "thinking") {
      parts.push({
        type: "thinking",
        text: block.thinking,
        ...(block.signature === undefined ? {} : { signature: block.signature }),
      });
    } else if (block.type === "redacted_thinking") {
      parts.push({
        type: "thinking",
        text: "",
        signature: block.data,
        redacted: true,
      });
    } else if (block.type === "text") {
      text += block.text;
      parts.push({ type: "text", text: block.text });
    } else if (block.type === "tool_use") {
      const call: ToolCall = {
        id: block.id,
        name: block.name,
        arguments: block.input,
      };
      toolCalls.push(call);
      parts.push({ type: "tool_call", call });
    }
  }

  let structuredJson: unknown;
  if (params.structuredMode !== undefined) {
    try {
      structuredJson = JSON.parse(text);
    } catch (cause) {
      throw new InvalidProtocolResponseError("Anthropic structured output is not valid JSON", {
        providerId: "anthropic",
        stage: "response",
        cause,
      });
    }
    if (params.structuredValidator !== undefined) {
      const check = params.structuredValidator(structuredJson);
      if (!check.valid) {
        throw new InvalidProtocolResponseError(
          `Anthropic structured output failed validation: ${check.reason ?? "invalid"}`,
          { providerId: "anthropic", stage: "response" },
        );
      }
    }
  }

  const usage = mapAnthropicUsage(data.usage);
  const reqId = params.requestId ?? data.id;

  return {
    providerId: "anthropic",
    modelId: data.model ?? params.modelId,
    ...(reqId === undefined ? {} : { requestId: reqId }),
    message: { role: "assistant", content: parts },
    text,
    toolCalls,
    ...(structuredJson === undefined ? {} : { structuredJson }),
    finishReason,
    ...(usage === undefined ? {} : { usage }),
  };
}

export function createAnthropicAdapter(
  options: AnthropicAdapterOptions = {},
): ProviderAdapterFactory {
  const apiVersion = options.apiVersion ?? ANTHROPIC_DEFAULT_VERSION;
  const defaultMaxTokens = options.defaultMaxTokens ?? 4096;

  return {
    id: "anthropic",
    displayName: "Anthropic (Native Messages API)",
    requireAuth: true,
    async create(context: ProviderAdapterContext): Promise<ProviderAdapterInstance> {
      const endpoint =
        context.endpoint ??
        (await validateTrustedEndpoint(
          { baseUrl: options.baseUrl ?? ANTHROPIC_DEFAULT_BASE_URL, trustKind: "cloud_https" },
          context.providerId,
        ));

      const resolveHeaders = async (
        operation: "generate" | "stream" | "discover_models",
      ): Promise<{
        readonly headers: Readonly<Record<string, string>>;
        readonly secrets: readonly string[];
      }> => {
        const rawCred = await context.credentials?.resolve({
          providerId: context.providerId,
          endpointOrigin: endpoint.origin,
          operation,
          forceRefresh: false,
        });
        const valid = assertValidCredential(rawCred, context.providerId, true);
        const secrets = extractCredentialSecrets(valid);
        const headers: Record<string, string> = {
          "anthropic-version": apiVersion,
        };
        if (valid.kind === "api_key") {
          headers["x-api-key"] = valid.apiKey;
          return { headers, secrets };
        }
        if (valid.kind === "bearer_token") {
          headers["authorization"] = `Bearer ${valid.token}`;
          return { headers, secrets };
        }
        if (valid.kind === "custom_headers") {
          Object.assign(headers, valid.headers);
          return { headers, secrets };
        }
        throw new InvalidConfigError(
          `Unsupported credential kind "${valid.kind}" for Anthropic adapter`,
          { providerId: context.providerId },
        );
      };

      return {
        providerId: context.providerId,

        capabilities(modelId?: string): ProviderCapabilities {
          return getAnthropicCapabilities(modelId);
        },

        async generate(request: InferenceRequest): Promise<InferenceResponse> {
          const { modelId, body } = buildAnthropicRequestBody(request, defaultMaxTokens, false);
          const { headers, secrets } = await resolveHeaders("generate");
          try {
            const res = await context.http.requestJson<AnthropicMessagesResponse>({
              providerId: context.providerId,
              endpoint,
              method: "POST",
              path: "/messages",
              headers,
              body,
              ...(request.options?.timeoutMs === undefined
                ? {}
                : { timeoutMs: request.options.timeoutMs }),
              ...(request.options?.signal === undefined ? {} : { signal: request.options.signal }),
              extraSecrets: secrets,
              ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
            });
            return parseAnthropicResponse({
              data: res.data,
              modelId,
              ...(res.requestId === undefined ? {} : { requestId: res.requestId }),
              ...(options.structuredValidator === undefined
                ? {}
                : { structuredValidator: options.structuredValidator }),
              ...(request.options?.structuredOutput?.mode === undefined
                ? {}
                : { structuredMode: request.options.structuredOutput.mode }),
            });
          } catch (err) {
            throw normalizeThrownAnthropicError(err, secrets);
          }
        },

        stream(request: InferenceRequest): InferenceStream {
          const { modelId, body } = buildAnthropicRequestBody(request, defaultMaxTokens, true);
          return streamAnthropicMessages({
            modelId,
            body,
            endpoint,
            http: context.http,
            resolveHeaders: () => resolveHeaders("stream"),
            ...(request.options?.signal === undefined ? {} : { signal: request.options.signal }),
            ...(request.options?.timeoutMs === undefined ? {} : { timeoutMs: request.options.timeoutMs }),
            ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
          });
        },

        async discoverModels(): Promise<readonly ModelMetadata[]> {
          const { headers, secrets } = await resolveHeaders("discover_models");
          try {
            const res = await context.http.requestJson<AnthropicModelsListResponse>({
              providerId: context.providerId,
              endpoint,
              method: "GET",
              path: "/models",
              headers,
              extraSecrets: secrets,
              ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
            });
            return (res.data.data ?? []).map((m) => toAnthropicModelMetadata(m, endpoint.origin));
          } catch (err) {
            throw normalizeThrownAnthropicError(err, secrets);
          }
        },
      };
    },
  };
}

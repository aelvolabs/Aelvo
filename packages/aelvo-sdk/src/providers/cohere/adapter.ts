import { assertValidCredential, extractCredentialSecrets } from "../../auth/credentials.js";
import type { ModelMetadata, ProviderCapabilities } from "../../contracts/capabilities.js";
import type {
  EmbeddingRequest,
  EmbeddingResponse,
  InferenceRequest,
  InferenceResponse,
  InferenceStream,
  RerankRequest,
  RerankResponse,
} from "../../contracts/inference.js";
import type { MessagePart, ToolCall } from "../../contracts/messages.js";
import {
  ContentFilterError,
  InvalidConfigError,
  InvalidProtocolResponseError,
  InvalidRequestError,
} from "../../errors/sdk-error.js";
import { validateTrustedEndpoint } from "../../transport/endpoint.js";
import type {
  ProviderAdapterContext,
  ProviderAdapterFactory,
  ProviderAdapterInstance,
} from "../adapter.js";
import { executeCohereEmbeddings, executeCohereRerank } from "./embeddings.js";
import {
  COHERE_DEFAULT_BASE_URL,
  getCohereCapabilities,
  mapCohereFinishReason,
  mapCohereUsage,
  normalizeThrownCohereError,
  toCohereModelMetadata,
  type CohereChatResponseWire,
  type CohereModelWire,
} from "./protocol.js";
import { streamCohereChat } from "./streaming.js";

export type CohereStructuredValidator = (value: unknown) => {
  readonly valid: boolean;
  readonly reason?: string;
};

export interface CohereAdapterOptions {
  readonly baseUrl?: string;
  readonly structuredValidator?: CohereStructuredValidator;
}

function buildCohereChatRequestBody(
  request: InferenceRequest,
  stream: boolean,
): { readonly modelId: string; readonly body: Record<string, unknown> } {
  const modelId = typeof request.model === "string" ? request.model : request.model.modelId;
  const messages: Array<Record<string, unknown>> = [];

  if (request.systemInstruction !== undefined && request.systemInstruction.trim().length > 0) {
    messages.push({ role: "system", content: request.systemInstruction });
  }

  for (const msg of request.messages) {
    if (msg.role === "system") {
      const txt = msg.content.filter((p) => p.type === "text").map((p) => (p.type === "text" ? p.text : "")).join("\n");
      if (txt.length > 0) messages.push({ role: "system", content: txt });
    } else if (msg.role === "user") {
      const txt = msg.content.map((p) => {
        if (p.type === "text") return p.text;
        throw new InvalidRequestError(`Unsupported part type "${p.type}" in Cohere user message`, {
          providerId: "cohere",
          stage: "validation",
        });
      }).join("");
      messages.push({ role: "user", content: txt });
    } else if (msg.role === "assistant") {
      const txt = msg.content.filter((p) => p.type === "text").map((p) => (p.type === "text" ? p.text : "")).join("");
      const plan = msg.content.filter((p) => p.type === "thinking").map((p) => (p.type === "thinking" ? p.text : "")).join("");
      const toolCalls = msg.content
        .filter((p) => p.type === "tool_call")
        .map((p) => {
          if (p.type !== "tool_call") return null;
          return {
            id: p.call.id,
            type: "function",
            function: {
              name: p.call.name,
              arguments: p.call.rawArguments ?? JSON.stringify(p.call.arguments),
            },
          };
        })
        .filter(Boolean);
      messages.push({
        role: "assistant",
        ...(txt.length > 0 ? { content: txt } : {}),
        ...(plan.length > 0 ? { tool_plan: plan } : {}),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
    } else if (msg.role === "tool") {
      for (const p of msg.content) {
        if (p.type !== "tool_result") continue;
        const raw = p.response.content;
        messages.push({
          role: "tool",
          tool_call_id: p.response.callId,
          content: typeof raw === "string" ? raw : JSON.stringify(raw),
        });
      }
    }
  }

  const body: Record<string, unknown> = {
    model: modelId,
    messages,
    stream,
  };

  const opts = request.options;
  if (opts?.temperature !== undefined) body["temperature"] = opts.temperature;
  if (opts?.topP !== undefined) body["p"] = opts.topP;
  if (opts?.topK !== undefined) body["k"] = opts.topK;
  if (opts?.maxOutputTokens !== undefined) body["max_tokens"] = opts.maxOutputTokens;
  if (opts?.seed !== undefined) body["seed"] = opts.seed;
  if (opts?.stopSequences !== undefined && opts.stopSequences.length > 0) {
    body["stop_sequences"] = [...opts.stopSequences];
  }
  if (Array.isArray(opts?.extensions?.["documents"])) {
    body["documents"] = opts.extensions["documents"];
  }

  if (request.tools !== undefined && request.tools.length > 0) {
    body["tools"] = request.tools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
  }

  if (opts?.structuredOutput !== undefined) {
    if (opts.structuredOutput.mode === "json_schema" && opts.structuredOutput.schema !== undefined) {
      body["response_format"] = {
        type: "json_object",
        schema: opts.structuredOutput.schema,
      };
    } else {
      body["response_format"] = { type: "json_object" };
    }
  }

  return { modelId, body };
}

function parseCohereChatResponse(params: {
  readonly data: CohereChatResponseWire;
  readonly modelId: string;
  readonly requestId?: string;
  readonly structuredValidator?: CohereStructuredValidator;
  readonly structuredMode?: "json_object" | "json_schema";
}): InferenceResponse {
  const { data } = params;
  const finishReason = mapCohereFinishReason(data.finish_reason);
  if (finishReason === "content_filter") {
    throw new ContentFilterError("Cohere blocked response", {
      providerId: "cohere",
      stage: "response",
    });
  }

  const msg = data.message;
  const parts: MessagePart[] = [];
  if (typeof msg?.tool_plan === "string" && msg.tool_plan.length > 0) {
    parts.push({ type: "thinking", text: msg.tool_plan });
  }
  let text = "";
  for (const c of msg?.content ?? []) {
    if (typeof c.text === "string" && c.text.length > 0) {
      text += c.text;
      parts.push({ type: "text", text: c.text });
    }
  }

  const toolCalls: ToolCall[] = [];
  for (const tc of msg?.tool_calls ?? []) {
    const name = tc.function?.name ?? "";
    const rawArgs = tc.function?.arguments ?? "{}";
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawArgs.trim().length === 0 ? "{}" : rawArgs);
    } catch (cause) {
      throw new InvalidProtocolResponseError(
        `Cohere tool_call "${name}" returned malformed JSON arguments`,
        { providerId: "cohere", stage: "response", cause },
      );
    }
    const call: ToolCall = {
      id: tc.id ?? `cohere_call_${toolCalls.length + 1}`,
      name,
      arguments: parsed as Record<string, unknown>,
      rawArguments: rawArgs,
    };
    toolCalls.push(call);
    parts.push({ type: "tool_call", call });
  }

  let structuredJson: unknown;
  if (params.structuredMode !== undefined) {
    try {
      structuredJson = JSON.parse(text);
    } catch (cause) {
      throw new InvalidProtocolResponseError("Cohere structured output is not valid JSON", {
        providerId: "cohere",
        stage: "response",
        cause,
      });
    }
    if (params.structuredValidator !== undefined) {
      const check = params.structuredValidator(structuredJson);
      if (!check.valid) {
        throw new InvalidProtocolResponseError(
          `Cohere structured output failed validation: ${check.reason ?? "invalid"}`,
          { providerId: "cohere", stage: "response" },
        );
      }
    }
  }

  const usage = mapCohereUsage(data.usage);
  const reqId = params.requestId ?? data.id;
  const citations = msg?.citations;

  return {
    providerId: "cohere",
    modelId: params.modelId,
    ...(reqId === undefined ? {} : { requestId: reqId }),
    message: { role: "assistant", content: parts },
    text,
    toolCalls,
    ...(structuredJson === undefined ? {} : { structuredJson }),
    finishReason,
    ...(usage === undefined ? {} : { usage }),
    ...(citations !== undefined && citations.length > 0 ? { rawMetadata: { citations } } : {}),
  };
}

export function createCohereAdapter(options: CohereAdapterOptions = {}): ProviderAdapterFactory {
  return {
    id: "cohere",
    displayName: "Cohere (Native v2 API)",
    requireAuth: true,
    async create(context: ProviderAdapterContext): Promise<ProviderAdapterInstance> {
      const endpoint =
        context.endpoint ??
        (await validateTrustedEndpoint(
          { baseUrl: options.baseUrl ?? COHERE_DEFAULT_BASE_URL, trustKind: "cloud_https" },
          context.providerId,
        ));

      const resolveHeaders = async (
        operation: "generate" | "stream" | "embed" | "rerank" | "discover_models",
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
        if (valid.kind === "api_key") {
          return { headers: { authorization: `Bearer ${valid.apiKey}` }, secrets };
        }
        if (valid.kind === "bearer_token") {
          return { headers: { authorization: `Bearer ${valid.token}` }, secrets };
        }
        if (valid.kind === "custom_headers") {
          return { headers: valid.headers, secrets };
        }
        throw new InvalidConfigError(
          `Unsupported credential kind "${valid.kind}" for Cohere adapter`,
          { providerId: context.providerId },
        );
      };

      return {
        providerId: context.providerId,

        capabilities(modelId?: string): ProviderCapabilities {
          return getCohereCapabilities(modelId);
        },

        async generate(request: InferenceRequest): Promise<InferenceResponse> {
          const { modelId, body } = buildCohereChatRequestBody(request, false);
          const { headers, secrets } = await resolveHeaders("generate");
          try {
            const res = await context.http.requestJson<CohereChatResponseWire>({
              providerId: context.providerId,
              endpoint,
              method: "POST",
              path: "/chat",
              headers,
              body,
              ...(request.options?.timeoutMs === undefined
                ? {}
                : { timeoutMs: request.options.timeoutMs }),
              ...(request.options?.signal === undefined ? {} : { signal: request.options.signal }),
              extraSecrets: secrets,
              ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
            });
            return parseCohereChatResponse({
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
            throw normalizeThrownCohereError(err, secrets);
          }
        },

        stream(request: InferenceRequest): InferenceStream {
          const { modelId, body } = buildCohereChatRequestBody(request, true);
          return streamCohereChat({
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

        async embed(request: EmbeddingRequest): Promise<EmbeddingResponse> {
          return await executeCohereEmbeddings({
            request,
            endpoint,
            http: context.http,
            resolveHeaders: () => resolveHeaders("embed"),
            ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
          });
        },

        async rerank(request: RerankRequest): Promise<RerankResponse> {
          return await executeCohereRerank({
            request,
            endpoint,
            http: context.http,
            resolveHeaders: () => resolveHeaders("rerank"),
            ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
          });
        },

        async discoverModels(): Promise<readonly ModelMetadata[]> {
          const { headers, secrets } = await resolveHeaders("discover_models");
          try {
            const res = await context.http.requestJson<{ models?: readonly CohereModelWire[] }>({
              providerId: context.providerId,
              endpoint,
              method: "GET",
              path: "/models",
              headers,
              extraSecrets: secrets,
              ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
            });
            return (res.data.models ?? []).map((m) => toCohereModelMetadata(m, endpoint.origin));
          } catch (err) {
            throw normalizeThrownCohereError(err, secrets);
          }
        },
      };
    },
  };
}

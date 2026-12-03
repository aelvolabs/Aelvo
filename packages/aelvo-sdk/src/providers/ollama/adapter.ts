import type { ModelMetadata, ProviderCapabilities } from "../../contracts/capabilities.js";
import type {
  EmbeddingRequest,
  EmbeddingResponse,
  EmbeddingVector,
  InferenceRequest,
  InferenceResponse,
  InferenceStream,
} from "../../contracts/inference.js";
import type { MessagePart, ToolCall } from "../../contracts/messages.js";
import { InvalidProtocolResponseError, InvalidRequestError } from "../../errors/sdk-error.js";
import { isLoopbackHostname, validateTrustedEndpoint, type NormalizedEndpoint } from "../../transport/endpoint.js";
import { HttpTransport } from "../../transport/http.js";
import type {
  ProviderAdapterContext,
  ProviderAdapterFactory,
  ProviderAdapterInstance,
} from "../adapter.js";
import { getSharedLocalConcurrencyLimiter, type LocalConcurrencyOptions } from "../local/limiter.js";
import type {
  LocalLifecycleOperations,
  LocalModelInfo,
  LocalRunningModel,
  LocalServerHealth,
} from "../local/types.js";
import {
  OLLAMA_DEFAULT_BASE_URL,
  computeOllamaTimings,
  getOllamaCapabilities,
  mapOllamaFinishReason,
  mapOllamaUsage,
  normalizeThrownOllamaError,
  toOllamaModelMetadata,
  type OllamaChatResponseWire,
  type OllamaEmbedResponseWire,
  type OllamaMessageWire,
  type OllamaPsModelWire,
  type OllamaShowResponseWire,
  type OllamaTagModelWire,
} from "./protocol.js";
import { streamOllamaNative } from "./streaming.js";

export type OllamaStructuredValidator = (value: unknown) => {
  readonly valid: boolean;
  readonly reason?: string;
};

export interface OllamaAdapterOptions {
  readonly baseUrl?: string;
  readonly keepAlive?: string | number;
  readonly concurrency?: LocalConcurrencyOptions;
  readonly allowInsecureLocalHttp?: boolean;
  readonly allowPlainHttpForPrivateLan?: boolean;
  readonly trustKind?: "cloud_https" | "explicit_local_http" | "explicit_trusted_http";
  readonly structuredValidator?: OllamaStructuredValidator;
}

export interface OllamaProviderInstance extends ProviderAdapterInstance {
  readonly lifecycle: LocalLifecycleOperations;
}

function buildOllamaRequestBody(
  request: InferenceRequest,
  defaultKeepAlive: string | number | undefined,
  stream: boolean,
): {
  readonly modelId: string;
  readonly path: "/api/chat" | "/api/generate";
  readonly body: Record<string, unknown>;
} {
  const modelId = typeof request.model === "string" ? request.model : request.model.modelId;
  const ext = request.options?.extensions ?? {};
  const isGenerateMode = ext["mode"] === "generate";

  const opts: Record<string, unknown> = {};
  if (request.options?.temperature !== undefined) opts["temperature"] = request.options.temperature;
  if (request.options?.topP !== undefined) opts["top_p"] = request.options.topP;
  if (request.options?.topK !== undefined) opts["top_k"] = request.options.topK;
  if (request.options?.maxOutputTokens !== undefined) opts["num_predict"] = request.options.maxOutputTokens;
  if (request.options?.seed !== undefined) opts["seed"] = request.options.seed;
  if (request.options?.stopSequences !== undefined && request.options.stopSequences.length > 0) {
    opts["stop"] = [...request.options.stopSequences];
  }
  if (typeof ext["numCtx"] === "number") opts["num_ctx"] = ext["numCtx"];

  const keepAlive =
    ext["keepAlive"] !== undefined ? ext["keepAlive"] : defaultKeepAlive;

  const body: Record<string, unknown> = {
    model: modelId,
    stream,
    ...(Object.keys(opts).length === 0 ? {} : { options: opts }),
    ...(keepAlive === undefined ? {} : { keep_alive: keepAlive }),
  };

  if (request.options?.reasoning !== undefined) {
    if (request.options.reasoning.effort !== undefined) {
      body["think"] = request.options.reasoning.effort;
    } else if (request.options.reasoning.enabled !== undefined) {
      body["think"] = request.options.reasoning.enabled;
    } else {
      body["think"] = true;
    }
  }

  if (request.options?.structuredOutput !== undefined) {
    const so = request.options.structuredOutput;
    body["format"] = so.mode === "json_schema" && so.schema !== undefined ? so.schema : "json";
  }

  if (isGenerateMode) {
    const userText = request.messages
      .flatMap((m) => m.content)
      .filter((p) => p.type === "text")
      .map((p) => (p.type === "text" ? p.text : ""))
      .join("\n");
    body["prompt"] = userText;
    if (request.systemInstruction !== undefined) body["system"] = request.systemInstruction;
    return { modelId, path: "/api/generate", body };
  }

  const messages: OllamaMessageWire[] = [];
  if (request.systemInstruction !== undefined && request.systemInstruction.trim().length > 0) {
    messages.push({ role: "system", content: request.systemInstruction });
  }

  for (const msg of request.messages) {
    if (msg.role === "system") {
      const txt = msg.content.filter((p) => p.type === "text").map((p) => (p.type === "text" ? p.text : "")).join("\n");
      if (txt.length > 0) messages.push({ role: "system", content: txt });
    } else if (msg.role === "user") {
      const textParts: string[] = [];
      const images: string[] = [];
      for (const p of msg.content) {
        if (p.type === "text") textParts.push(p.text);
        else if (p.type === "image") {
          if (p.source.kind === "bytes") images.push(Buffer.from(p.source.data).toString("base64"));
          else if (p.source.kind === "base64") images.push(p.source.data);
          else {
            throw new InvalidRequestError(
              `Ollama native images require bytes or base64, got "${p.source.kind}"`,
              { providerId: "ollama", stage: "validation" },
            );
          }
        } else {
          throw new InvalidRequestError(
            `Unsupported part type "${p.type}" in Ollama user message`,
            { providerId: "ollama", stage: "validation" },
          );
        }
      }
      messages.push({
        role: "user",
        content: textParts.join(""),
        ...(images.length === 0 ? {} : { images }),
      });
    } else if (msg.role === "assistant") {
      const txt = msg.content.filter((p) => p.type === "text").map((p) => (p.type === "text" ? p.text : "")).join("");
      const thinking = msg.content.filter((p) => p.type === "thinking").map((p) => (p.type === "thinking" ? p.text : "")).join("");
      const toolCalls = msg.content
        .filter((p) => p.type === "tool_call")
        .map((p) => {
          if (p.type !== "tool_call") return null;
          return {
            ...(p.call.providerMetadata?.["syntheticId"] === true ? {} : { id: p.call.id }),
            function: { name: p.call.name, arguments: p.call.arguments },
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);
      messages.push({
        role: "assistant",
        content: txt,
        ...(thinking.length === 0 ? {} : { thinking }),
        ...(toolCalls.length === 0 ? {} : { tool_calls: toolCalls }),
      });
    } else if (msg.role === "tool") {
      for (const p of msg.content) {
        if (p.type !== "tool_result") continue;
        const raw = p.response.content;
        messages.push({
          role: "tool",
          tool_name: p.response.name,
          content: typeof raw === "string" ? raw : JSON.stringify(raw),
        });
      }
    }
  }

  body["messages"] = messages;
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

  return { modelId, path: "/api/chat", body };
}

function parseOllamaResponse(params: {
  readonly data: OllamaChatResponseWire;
  readonly modelId: string;
  readonly requestId?: string;
  readonly structuredValidator?: OllamaStructuredValidator;
  readonly structuredMode?: "json_object" | "json_schema";
}): InferenceResponse {
  const { data } = params;
  const text = data.message?.content ?? data.response ?? "";
  const thinking = data.message?.thinking ?? data.thinking ?? "";

  const toolCalls: ToolCall[] = [];
  let syntheticCounter = 0;
  for (const tc of data.message?.tool_calls ?? []) {
    const name = tc.function?.name ?? "";
    const rawArgs = tc.function?.arguments ?? {};
    const parsedArgs =
      typeof rawArgs === "string"
        ? (JSON.parse(rawArgs.trim().length === 0 ? "{}" : rawArgs) as Record<string, unknown>)
        : rawArgs;
    const hasRealId = typeof tc.id === "string" && tc.id.length > 0;
    toolCalls.push({
      id: hasRealId ? (tc.id as string) : `ollama_call_${++syntheticCounter}`,
      name,
      arguments: parsedArgs,
      ...(hasRealId ? {} : { providerMetadata: { syntheticId: true } }),
    });
  }

  let structuredJson: unknown;
  if (params.structuredMode !== undefined) {
    try {
      structuredJson = JSON.parse(text);
    } catch (cause) {
      throw new InvalidProtocolResponseError("Ollama structured output is not valid JSON", {
        providerId: "ollama",
        stage: "response",
        cause,
      });
    }
    if (params.structuredValidator !== undefined) {
      const check = params.structuredValidator(structuredJson);
      if (!check.valid) {
        throw new InvalidProtocolResponseError(
          `Ollama structured output failed validation: ${check.reason ?? "invalid"}`,
          { providerId: "ollama", stage: "response" },
        );
      }
    }
  }

  const parts: MessagePart[] = [];
  if (thinking.length > 0) parts.push({ type: "thinking", text: thinking });
  if (text.length > 0) parts.push({ type: "text", text });
  for (const c of toolCalls) parts.push({ type: "tool_call", call: c });

  const usage = mapOllamaUsage(data);
  const timings = computeOllamaTimings(data);
  const finishReason = mapOllamaFinishReason(data.done_reason, toolCalls.length);

  return {
    providerId: "ollama",
    modelId: data.model ?? params.modelId,
    ...(params.requestId === undefined ? {} : { requestId: params.requestId }),
    message: { role: "assistant", content: parts },
    text,
    toolCalls,
    ...(structuredJson === undefined ? {} : { structuredJson }),
    finishReason,
    ...(usage === undefined ? {} : { usage }),
    ...(timings === undefined ? {} : { rawMetadata: { timings } }),
  };
}

export function createOllamaAdapter(options: OllamaAdapterOptions = {}): ProviderAdapterFactory {
  return {
    id: "ollama",
    displayName: "Ollama (Native Local API)",
    requireAuth: false,
    async create(context: ProviderAdapterContext): Promise<OllamaProviderInstance> {
      const rawUrl = options.baseUrl ?? OLLAMA_DEFAULT_BASE_URL;
      const endpoint: NormalizedEndpoint =
        context.endpoint ??
        (await (async () => {
          const parsed = new URL(rawUrl);
          const isLoopback = parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname);
          return await validateTrustedEndpoint(
            {
              baseUrl: rawUrl,
              ...(options.trustKind !== undefined
                ? { trustKind: options.trustKind }
                : isLoopback
                  ? { trustKind: "explicit_local_http", allowInsecureLocalHttp: true }
                  : { trustKind: "cloud_https" }),
              ...(options.allowInsecureLocalHttp === undefined
                ? {}
                : { allowInsecureLocalHttp: options.allowInsecureLocalHttp }),
              ...(options.allowPlainHttpForPrivateLan === undefined
                ? {}
                : { allowPlainHttpForPrivateLan: options.allowPlainHttpForPrivateLan }),
            },
            context.providerId,
          );
        })());

      const limiter = getSharedLocalConcurrencyLimiter(endpoint.origin, options.concurrency);
      const http: HttpTransport = context.http;

      const lifecycle: LocalLifecycleOperations = {
        async health(): Promise<LocalServerHealth> {
          try {
            const res = await http.requestJson<{ version?: string }>({
              providerId: context.providerId,
              endpoint,
              method: "GET",
              path: "/api/version",
            });
            return {
              healthy: true,
              status: "ok",
              ...(res.data.version === undefined ? {} : { version: res.data.version }),
            };
          } catch (err) {
            throw normalizeThrownOllamaError(err);
          }
        },

        async listInstalled(): Promise<readonly LocalModelInfo[]> {
          try {
            const res = await http.requestJson<{ models?: readonly OllamaTagModelWire[] }>({
              providerId: context.providerId,
              endpoint,
              method: "GET",
              path: "/api/tags",
            });
            return (res.data.models ?? []).map((m) => ({
              providerId: context.providerId,
              endpointOrigin: endpoint.origin,
              modelId: m.name,
              ...(m.details?.family === undefined ? {} : { family: m.details.family }),
              installed: true,
              loaded: false,
              ...(m.size === undefined ? {} : { sizeBytes: m.size }),
              ...(m.details?.parameter_size === undefined
                ? {}
                : { parameterSize: m.details.parameter_size }),
              ...(m.details?.quantization_level === undefined
                ? {}
                : { quantization: m.details.quantization_level }),
              capabilities: getOllamaCapabilities(m.name),
              evidence: "discovered",
              rawMetadata: m as unknown as Record<string, unknown>,
            }));
          } catch (err) {
            throw normalizeThrownOllamaError(err);
          }
        },

        async listRunning(): Promise<readonly LocalRunningModel[]> {
          try {
            const res = await http.requestJson<{ models?: readonly OllamaPsModelWire[] }>({
              providerId: context.providerId,
              endpoint,
              method: "GET",
              path: "/api/ps",
            });
            return (res.data.models ?? []).map((m) => ({
              modelId: m.name,
              ...(m.size === undefined ? {} : { sizeBytes: m.size }),
              ...(m.size_vram === undefined ? {} : { sizeVramBytes: m.size_vram }),
              ...(m.context_length === undefined ? {} : { contextLength: m.context_length }),
              ...(m.expires_at === undefined ? {} : { expiresAt: m.expires_at }),
            }));
          } catch (err) {
            throw normalizeThrownOllamaError(err);
          }
        },

        async inspectModel(modelId: string): Promise<LocalModelInfo> {
          try {
            const res = await http.requestJson<OllamaShowResponseWire>({
              providerId: context.providerId,
              endpoint,
              method: "POST",
              path: "/api/show",
              body: { model: modelId },
            });
            return {
              providerId: context.providerId,
              endpointOrigin: endpoint.origin,
              modelId,
              ...(res.data.details?.family === undefined ? {} : { family: res.data.details.family }),
              installed: true,
              loaded: false,
              ...(res.data.details?.parameter_size === undefined
                ? {}
                : { parameterSize: res.data.details.parameter_size }),
              ...(res.data.details?.quantization_level === undefined
                ? {}
                : { quantization: res.data.details.quantization_level }),
              capabilities: getOllamaCapabilities(modelId, res.data),
              evidence: "discovered",
              rawMetadata: res.data as unknown as Record<string, unknown>,
            };
          } catch (err) {
            throw normalizeThrownOllamaError(err);
          }
        },

        async loadModel(modelId: string, loadOpts?: { readonly keepAlive?: string | number }): Promise<void> {
          try {
            await http.requestJson({
              providerId: context.providerId,
              endpoint,
              method: "POST",
              path: "/api/generate",
              body: {
                model: modelId,
                ...(loadOpts?.keepAlive === undefined ? {} : { keep_alive: loadOpts.keepAlive }),
              },
            });
          } catch (err) {
            throw normalizeThrownOllamaError(err);
          }
        },

        async unloadModel(modelId: string): Promise<void> {
          try {
            await http.requestJson({
              providerId: context.providerId,
              endpoint,
              method: "POST",
              path: "/api/generate",
              body: { model: modelId, keep_alive: 0 },
            });
          } catch (err) {
            throw normalizeThrownOllamaError(err);
          }
        },
      };

      return {
        providerId: context.providerId,
        lifecycle,

        capabilities(modelId?: string): ProviderCapabilities {
          return getOllamaCapabilities(modelId);
        },

        async generate(request: InferenceRequest): Promise<InferenceResponse> {
          const { modelId, path, body } = buildOllamaRequestBody(request, options.keepAlive, false);
          return await limiter.run(
            async () => {
              try {
                const res = await http.requestJson<OllamaChatResponseWire>({
                  providerId: context.providerId,
                  endpoint,
                  method: "POST",
                  path,
                  body,
                  ...(request.options?.timeoutMs === undefined
                    ? {}
                    : { timeoutMs: request.options.timeoutMs }),
                  ...(request.options?.signal === undefined
                    ? {}
                    : { signal: request.options.signal }),
                  ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
                });
                return parseOllamaResponse({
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
                throw normalizeThrownOllamaError(err);
              }
            },
            request.options?.signal,
            context.providerId,
          );
        },

        stream(request: InferenceRequest): InferenceStream {
          const { modelId, path, body } = buildOllamaRequestBody(request, options.keepAlive, true);
          return limiter.wrapStream(
            () =>
              streamOllamaNative({
                modelId,
                path,
                body,
                endpoint,
                http,
                ...(request.options?.signal === undefined ? {} : { signal: request.options.signal }),
                ...(request.options?.timeoutMs === undefined
                  ? {}
                  : { timeoutMs: request.options.timeoutMs }),
                ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
              }),
            request.options?.signal,
            context.providerId,
          );
        },

        async embed(request: EmbeddingRequest): Promise<EmbeddingResponse> {
          if (request.inputs.length === 0) {
            throw new InvalidRequestError("EmbeddingRequest.inputs must contain at least one string", {
              providerId: context.providerId,
              stage: "validation",
            });
          }
          const modelId =
            typeof request.model === "string" ? request.model : request.model.modelId;

          return await limiter.run(
            async () => {
              try {
                const res = await http.requestJson<OllamaEmbedResponseWire>({
                  providerId: context.providerId,
                  endpoint,
                  method: "POST",
                  path: "/api/embed",
                  body: {
                    model: modelId,
                    input: request.inputs.length === 1 ? request.inputs[0] : [...request.inputs],
                    ...(request.dimensions === undefined ? {} : { dimensions: request.dimensions }),
                  },
                  ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
                  ...(request.signal === undefined ? {} : { signal: request.signal }),
                  ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
                });

                const rawVecs = res.data.embeddings;
                if (!Array.isArray(rawVecs) || rawVecs.length !== request.inputs.length) {
                  throw new InvalidProtocolResponseError(
                    `Ollama /api/embed returned ${Array.isArray(rawVecs) ? rawVecs.length : 0} vectors for ${request.inputs.length} inputs`,
                    { providerId: context.providerId, stage: "response" },
                  );
                }

                const embeddings: EmbeddingVector[] = rawVecs.map((vec, index) => {
                  if (!Array.isArray(vec) || vec.length === 0) {
                    throw new InvalidProtocolResponseError(`Ollama embedding vector ${index} is empty`, {
                      providerId: context.providerId,
                      stage: "response",
                    });
                  }
                  for (const v of vec) {
                    if (typeof v !== "number" || !Number.isFinite(v)) {
                      throw new InvalidProtocolResponseError(
                        `Ollama embedding vector ${index} contains non-finite number`,
                        { providerId: context.providerId, stage: "response" },
                      );
                    }
                  }
                  if (request.dimensions !== undefined && vec.length !== request.dimensions) {
                    throw new InvalidProtocolResponseError(
                      `Ollama returned ${vec.length} dimensions, expected ${request.dimensions}`,
                      { providerId: context.providerId, stage: "response" },
                    );
                  }
                  return { index, values: vec };
                });

                return {
                  providerId: context.providerId,
                  modelId: res.data.model ?? modelId,
                  embeddings,
                  ...(res.data.prompt_eval_count === undefined
                    ? {}
                    : { usage: { inputTokens: res.data.prompt_eval_count } }),
                };
              } catch (err) {
                throw normalizeThrownOllamaError(err);
              }
            },
            request.signal,
            context.providerId,
          );
        },

        async discoverModels(): Promise<readonly ModelMetadata[]> {
          try {
            const res = await http.requestJson<{ models?: readonly OllamaTagModelWire[] }>({
              providerId: context.providerId,
              endpoint,
              method: "GET",
              path: "/api/tags",
              ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
            });
            return (res.data.models ?? []).map((m) => toOllamaModelMetadata(m, endpoint.origin));
          } catch (err) {
            throw normalizeThrownOllamaError(err);
          }
        },
      };
    },
  };
}

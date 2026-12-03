import type { AIClient } from "@aelvo/sdk";
import type {
  InferenceRequest,
  InferenceResponse,
  ModelMetadata,
  Message,
  MessagePart,
  ToolDefinition,
} from "@aelvo/sdk/contracts";
import { AelvoSdkError } from "@aelvo/sdk/errors";
import { AelvoError } from "../../shared/errors/index.js";
import type { Logger } from "../../observability/logger.js";
import type { RuntimeMetrics } from "../../observability/metrics.js";
import {
  getCatalogModelMetadata,
  mergeRuntimeModelMetadata,
  normalizeGoogleModelId,
} from "../providers/google/models.js";
import { parseAndValidateStructuredOutput, resolveJsonSchema } from "../providers/google/schema.js";
import type {
  ProviderCapabilities,
  ProviderFunctionCall,
  ProviderGateway,
  ProviderGroundingMetadata,
  ProviderMessage,
  ProviderModelMetadata,
  ProviderPart,
  ProviderProbeResult,
  ProviderRequest,
  ProviderResponse,
  ProviderStreamEvent,
  ProviderStructuredOutputRequest,
  ProviderStructuredResult,
  ProviderThinkingLevel,
  ProviderUsage,
} from "../providers/types.js";

function mapThinkingEffort(level: ProviderThinkingLevel | undefined): "minimal" | "low" | "medium" | "high" | undefined {
  if (level === undefined) return undefined;
  return level.toLowerCase() as "minimal" | "low" | "medium" | "high";
}

function toSdkPart(part: ProviderPart): MessagePart {
  switch (part.kind) {
    case "text":
      return part.thought
        ? { type: "thinking", text: part.text }
        : { type: "text", text: part.text };
    case "inline_data": {
      if (part.mimeType.startsWith("image/")) {
        return { type: "image", source: { kind: "base64", data: part.data, mimeType: part.mimeType } };
      }
      if (part.mimeType.startsWith("audio/")) {
        return { type: "audio", source: { kind: "base64", data: part.data, mimeType: part.mimeType } };
      }
      if (part.mimeType.startsWith("video/")) {
        return { type: "video", source: { kind: "base64", data: part.data, mimeType: part.mimeType } };
      }
      return {
        type: "file",
        source: { kind: "base64", data: part.data, mimeType: part.mimeType },
        ...(part.displayName === undefined ? {} : { filename: part.displayName }),
      };
    }
    case "file_data": {
      if (part.mimeType.startsWith("image/")) {
        return { type: "image", source: { kind: "uri", uri: part.fileUri, mimeType: part.mimeType } };
      }
      if (part.mimeType.startsWith("audio/")) {
        return { type: "audio", source: { kind: "uri", uri: part.fileUri, mimeType: part.mimeType } };
      }
      if (part.mimeType.startsWith("video/")) {
        return { type: "video", source: { kind: "uri", uri: part.fileUri, mimeType: part.mimeType } };
      }
      return {
        type: "file",
        source: { kind: "uri", uri: part.fileUri, mimeType: part.mimeType },
        ...(part.displayName === undefined ? {} : { filename: part.displayName }),
      };
    }
    case "function_call":
      return {
        type: "tool_call",
        call: {
          id: part.id,
          name: part.name,
          arguments: part.args,
          ...(part.thoughtSignature === undefined
            ? {}
            : { providerMetadata: { thoughtSignature: part.thoughtSignature } }),
        },
      };
    case "function_response":
      return {
        type: "tool_result",
        response: {
          callId: part.id,
          name: part.name,
          content: part.response,
        },
      };
  }
}

function toSdkMessages(messages: readonly ProviderMessage[]): Message[] {
  const out: Message[] = [];
  for (const msg of messages) {
    const hasOnlyToolResults =
      msg.role === "user" && msg.parts.length > 0 && msg.parts.every((p) => p.kind === "function_response");
    out.push({
      role: msg.role === "model" ? "assistant" : hasOnlyToolResults ? "tool" : "user",
      content: msg.parts.map(toSdkPart),
    });
  }
  return out;
}

function toSdkTools(tools: ProviderRequest["tools"]): ToolDefinition[] | undefined {
  if (tools.length === 0) return undefined;
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: resolveJsonSchema(t.parameters),
  }));
}

function toSdkToolChoice(
  choice: ProviderRequest["toolChoice"],
  allowedTools: readonly string[] | undefined,
): InferenceRequest["toolChoice"] {
  if (allowedTools !== undefined && allowedTools.length === 1) {
    return { name: allowedTools[0]! };
  }
  if (choice === "any" || choice === "validated") return "required";
  if (choice === "none") return "none";
  if (choice === "auto") return "auto";
  return undefined;
}

function mapSdkUsage(usage: InferenceResponse["usage"]): ProviderUsage {
  return {
    inputTokens: usage?.inputTokens ?? 0,
    outputTokens: usage?.outputTokens ?? 0,
    ...(usage?.totalTokens === undefined ? {} : { totalTokens: usage.totalTokens }),
    ...(usage?.cachedInputTokens === undefined ? {} : { cachedInputTokens: usage.cachedInputTokens }),
    ...(usage?.reasoningTokens === undefined ? {} : { thoughtsTokens: usage.reasoningTokens }),
  };
}

function mapGroundingMetadata(rawMetadata: InferenceResponse["rawMetadata"]): ProviderGroundingMetadata | undefined {
  if (!rawMetadata) return undefined;
  const raw = rawMetadata["groundingMetadata"] as
    | {
        webSearchQueries?: string[];
        groundingChunks?: Array<{ web?: { uri?: string; title?: string; domain?: string } }>;
        groundingSupports?: Array<{ segment?: { text?: string }; groundingChunkIndices?: number[]; confidenceScores?: number[] }>;
      }
    | undefined;
  if (!raw) return undefined;
  const chunks = (raw.groundingChunks ?? [])
    .map((c) => c.web)
    .filter((w): w is { uri: string; title?: string; domain?: string } => Boolean(w?.uri))
    .map((w) => ({
      uri: w.uri,
      ...(w.title === undefined ? {} : { title: w.title }),
      ...(w.domain === undefined ? {} : { domain: w.domain }),
    }));
  const supports = (raw.groundingSupports ?? []).map((s) => ({
    ...(s.segment?.text === undefined ? {} : { segmentText: s.segment.text }),
    chunkIndices: s.groundingChunkIndices ?? [],
    ...(s.confidenceScores === undefined ? {} : { confidenceScores: s.confidenceScores }),
  }));
  if (chunks.length === 0 && supports.length === 0 && (raw.webSearchQueries?.length ?? 0) === 0) {
    return undefined;
  }
  return {
    ...(raw.webSearchQueries === undefined ? {} : { webSearchQueries: raw.webSearchQueries }),
    chunks,
    ...(supports.length > 0 ? { supports } : {}),
  };
}

function mapSdkResponse(res: InferenceResponse): ProviderResponse {
  const functionCalls: ProviderFunctionCall[] = res.toolCalls.map((tc) => ({
    id: tc.id,
    name: tc.name,
    args: tc.arguments,
    ...(typeof tc.providerMetadata?.["thoughtSignature"] === "string"
      ? { thoughtSignature: tc.providerMetadata["thoughtSignature"] }
      : {}),
  }));
  const reasoning = res.message.content
    .filter((p): p is { type: "thinking"; text: string } => p.type === "thinking")
    .map((p) => p.text)
    .join("");
  const grounding = mapGroundingMetadata(res.rawMetadata);
  return {
    text: res.text,
    functionCalls,
    usage: mapSdkUsage(res.usage),
    finishReason: res.finishReason,
    ...(reasoning.length > 0 ? { reasoning } : {}),
    ...(res.requestId === undefined ? {} : { responseId: res.requestId }),
    ...(res.structuredJson === undefined ? {} : { parsedStructured: res.structuredJson }),
    ...(grounding === undefined ? {} : { grounding }),
  };
}

export function classifySdkError(error: unknown): AelvoError {
  if (error instanceof AelvoError) return error;
  if (error instanceof AelvoSdkError) {
    switch (error.code) {
      case "AUTHENTICATION_ERROR":
      case "AUTHORIZATION_ERROR":
        return new AelvoError("PROVIDER_AUTH", error.message, { cause: error });
      case "RATE_LIMITED":
        return new AelvoError("PROVIDER_RATE_LIMIT", error.message, { cause: error });
      case "QUOTA_EXHAUSTED":
      case "BILLING_ERROR":
        return new AelvoError("PROVIDER_QUOTA_EXCEEDED", error.message, { cause: error });
      case "CANCELLED":
        return new AelvoError("PROVIDER_ABORTED", error.message, { cause: error });
      case "TIMEOUT":
        return new AelvoError("PROVIDER_TIMEOUT", error.message, { cause: error });
      case "CONTEXT_LENGTH_EXCEEDED":
        return new AelvoError("PROVIDER_CONTEXT_LENGTH", error.message, { cause: error });
      case "INVALID_REQUEST":
      case "INVALID_CONFIG":
        return new AelvoError("PROVIDER_INVALID_REQUEST", error.message, { cause: error });
      case "UNSUPPORTED_CAPABILITY":
      case "UNSUPPORTED_OPERATION":
      case "UNSUPPORTED_MODEL":
        return new AelvoError("PROVIDER_MODEL_UNSUPPORTED", error.message, { cause: error });
      case "CONTENT_FILTERED":
        return new AelvoError("PROVIDER_CONTENT_BLOCKED", error.message, { cause: error });
      case "INVALID_PROTOCOL_RESPONSE":
        return new AelvoError("PROVIDER_RESPONSE_INVALID", error.message, { cause: error });
      default:
        return new AelvoError("PROVIDER_UNAVAILABLE", error.message, { cause: error });
    }
  }
  const msg = error instanceof Error ? error.message : String(error);
  return new AelvoError("PROVIDER_UNAVAILABLE", msg, { cause: error });
}

export interface SdkProviderGatewayOptions {
  readonly client: AIClient;
  readonly providerId: string;
  readonly model: string;
  readonly defaultTimeoutMs?: number;
  readonly logger?: Logger;
  readonly metrics?: RuntimeMetrics;
}

/**
 * Application-facing `ProviderGateway` backed by `@aelvo/sdk`.
 * Preserves all AELVO `ProviderRequest` / `ProviderResponse` / `ProviderStreamEvent`
 * semantics, structured-output validation + repair, grounding metadata, and
 * `AelvoError` classification without duplicating SDK transport/protocol logic.
 */
export class SdkProviderGateway implements ProviderGateway {
  readonly name: string;
  readonly model: string;
  private cachedRuntimeMetadata: ModelMetadata | undefined;

  constructor(private readonly options: SdkProviderGatewayOptions) {
    this.name = options.providerId;
    this.model =
      options.providerId === "google" ? normalizeGoogleModelId(options.model) : options.model;
  }

  capabilities(): ProviderCapabilities {
    if (this.name === "google") {
      const merged = getCatalogModelMetadata(this.model);
      return {
        streaming: merged.details.streaming === true,
        functionCalling: merged.details.functionCalling === true,
        nativeAudio: merged.details.nativeAudio === true,
        liveSession: merged.details.liveSession === true,
        structuredOutput: merged.details.structuredOutput,
        multimodalInput: merged.details.multimodalInput,
        thinking: merged.details.thinking,
        searchGrounding: merged.details.searchGrounding ?? true,
        ...(merged.inputTokenLimit === undefined ? {} : { inputTokenLimit: merged.inputTokenLimit }),
        ...(merged.outputTokenLimit === undefined ? {} : { outputTokenLimit: merged.outputTokenLimit }),
        knownModel: merged.knownModel,
        source: merged.source,
        details: merged.details,
      };
    }

    return {
      streaming: true,
      functionCalling: true,
      nativeAudio: false,
      liveSession: false,
      structuredOutput: true,
      multimodalInput: "unknown",
      thinking: "unknown",
      knownModel: this.cachedRuntimeMetadata !== undefined,
      source: this.cachedRuntimeMetadata !== undefined ? "runtime" : "unknown",
    };
  }

  async generate(request: ProviderRequest): Promise<ProviderResponse> {
    const sdkRequest = this.toSdkRequest(request);
    try {
      const res = await this.options.client.generate(sdkRequest);
      this.options.metrics?.record("provider.requests", 1);
      return mapSdkResponse(res);
    } catch (error) {
      this.options.metrics?.record("provider.errors", 1);
      throw classifySdkError(error);
    }
  }

  async generateStructured<T>(request: ProviderRequest): Promise<ProviderStructuredResult<T>> {
    const structured = request.structuredOutput as ProviderStructuredOutputRequest<T> | undefined;
    if (structured === undefined) {
      throw new AelvoError("TASK_INVALID", "generateStructured requires request.structuredOutput");
    }
    const maxRepairs = Math.min(Math.max(structured.maxRepairAttempts ?? 1, 0), 2);
    let currentReq: ProviderRequest = request;
    let lastError = "Invalid structured output";

    for (let attempt = 0; attempt <= maxRepairs; attempt++) {
      const response = await this.generate(currentReq);
      try {
        const data = parseAndValidateStructuredOutput<T>(response.text, structured);
        return {
          data,
          response: { ...response, parsedStructured: data },
          repaired: attempt > 0,
        };
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
      if (attempt < maxRepairs) {
        currentReq = {
          ...request,
          messages: [
            ...request.messages,
            { role: "model", parts: [{ kind: "text", text: response.text }] },
            {
              role: "user",
              parts: [
                {
                  kind: "text",
                  text: `Your previous JSON response failed validation (${lastError}). Return ONLY valid JSON matching the required schema.`,
                },
              ],
            },
          ],
        };
      }
    }

    throw new AelvoError("PROVIDER_RESPONSE_INVALID", `Structured output validation failed: ${lastError}`);
  }

  async *stream(request: ProviderRequest): AsyncIterable<ProviderStreamEvent> {
    const sdkRequest = this.toSdkRequest(request);
    try {
      const stream = this.options.client.stream(sdkRequest);
      this.options.metrics?.record("provider.requests", 1);
      for await (const evt of stream) {
        if (evt.type === "text_delta") {
          yield { type: "text", text: evt.delta };
        } else if (evt.type === "thinking_delta") {
          yield { type: "reasoning", text: evt.delta };
        } else if (evt.type === "tool_call_complete") {
          yield {
            type: "function_call",
            call: {
              id: evt.call.id,
              name: evt.call.name,
              args: evt.call.arguments,
              ...(typeof evt.call.providerMetadata?.["thoughtSignature"] === "string"
                ? { thoughtSignature: evt.call.providerMetadata["thoughtSignature"] }
                : {}),
            },
          };
        } else if (evt.type === "usage") {
          yield { type: "usage", usage: mapSdkUsage(evt.usage) };
        } else if (evt.type === "done") {
          yield { type: "done", response: mapSdkResponse(evt.response) };
        }
      }
    } catch (error) {
      this.options.metrics?.record("provider.errors", 1);
      throw classifySdkError(error);
    }
  }

  async listModels(limit?: number): Promise<ProviderModelMetadata[]> {
    try {
      const models = await this.options.client.discoverModels(this.name);
      const mapped = models.map((m) => this.toAppModelMetadata(m));
      return limit !== undefined && limit > 0 ? mapped.slice(0, limit) : mapped;
    } catch (error) {
      throw classifySdkError(error);
    }
  }

  async getModelInfo(targetModel = this.model): Promise<ProviderModelMetadata> {
    const models = await this.listModels();
    const normalized = this.name === "google" ? normalizeGoogleModelId(targetModel) : targetModel;
    const found = models.find((m) => m.model === normalized || m.model === targetModel);
    if (found) return found;
    if (this.name === "google") return getCatalogModelMetadata(normalized);
    return {
      model: targetModel,
      source: "unknown",
      knownModel: false,
      details: {
        streaming: true,
        functionCalling: true,
        structuredOutput: "unknown",
        multimodalInput: "unknown",
        nativeAudio: false,
        liveSession: false,
        thinking: "unknown",
      },
    };
  }

  async probe(): Promise<ProviderProbeResult> {
    try {
      const metadata = await this.getModelInfo(this.model);
      return {
        ok: true,
        model: this.model,
        detail: `${this.name}/${this.model} reachable via @aelvo/sdk`,
        capabilities: this.capabilities(),
        metadata,
      };
    } catch (error) {
      const aelvoErr = classifySdkError(error);
      return {
        ok: false,
        model: this.model,
        detail: aelvoErr.message,
        capabilities: this.capabilities(),
      };
    }
  }

  private toAppModelMetadata(m: ModelMetadata): ProviderModelMetadata {
    const inputLimit = m.capabilities.limits.maxInputTokens ?? m.capabilities.limits.maxContextTokens;
    const outputLimit = m.capabilities.limits.maxOutputTokens;
    const rawDesc = typeof m.rawMetadata?.["description"] === "string" ? m.rawMetadata["description"] : undefined;
    if (this.name === "google") {
      return mergeRuntimeModelMetadata(m.modelId, {
        name: `models/${m.modelId}`,
        ...(m.displayName === undefined ? {} : { displayName: m.displayName }),
        ...(rawDesc === undefined ? {} : { description: rawDesc }),
        ...(inputLimit === undefined ? {} : { inputTokenLimit: inputLimit }),
        ...(outputLimit === undefined ? {} : { outputTokenLimit: outputLimit }),
      });
    }
    return {
      model: m.modelId,
      ...(m.displayName === undefined ? {} : { displayName: m.displayName }),
      ...(rawDesc === undefined ? {} : { description: rawDesc }),
      ...(inputLimit === undefined ? {} : { inputTokenLimit: inputLimit }),
      ...(outputLimit === undefined ? {} : { outputTokenLimit: outputLimit }),
      source: "runtime",
      knownModel: true,
      details: {
        streaming: m.capabilities.streaming.support === "supported",
        functionCalling: m.capabilities.functionCalling.support === "supported",
        structuredOutput: m.capabilities.structuredOutputs.support === "supported" ? true : "unknown",
        multimodalInput: m.capabilities.imageInput.support === "supported" ? true : "unknown",
        nativeAudio: m.capabilities.audioOutput.support === "supported",
        liveSession: m.capabilities.realtimeSessions.support === "supported",
        thinking: m.capabilities.reasoning.support === "supported" ? true : "unknown",
      },
    };
  }

  private toSdkRequest(request: ProviderRequest): InferenceRequest {
    const tools = toSdkTools(request.tools);
    const toolChoice = toSdkToolChoice(request.toolChoice, request.allowedTools);
    const reasoningEffort = mapThinkingEffort(request.thinking?.level);
    const extensions: Record<string, unknown> = {};
    if (request.googleSearch) {
      extensions["googleSearch"] = true;
    }

    return {
      provider: this.name,
      model: this.model,
      messages: toSdkMessages(request.messages),
      ...(request.system.trim().length > 0 ? { systemInstruction: request.system } : {}),
      ...(tools === undefined ? {} : { tools }),
      ...(toolChoice === undefined ? {} : { toolChoice }),
      options: {
        ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
        ...(request.topP === undefined ? {} : { topP: request.topP }),
        ...(request.topK === undefined ? {} : { topK: request.topK }),
        ...(request.maxOutputTokens === undefined ? {} : { maxOutputTokens: request.maxOutputTokens }),
        ...(request.stopSequences === undefined ? {} : { stopSequences: request.stopSequences }),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
        timeoutMs: request.timeoutMs ?? this.options.defaultTimeoutMs ?? 60_000,
        ...(request.structuredOutput === undefined
          ? {}
          : {
              structuredOutput: {
                mode: request.structuredOutput.jsonSchema !== undefined ? "json_schema" : "json_object",
                ...(request.structuredOutput.jsonSchema === undefined
                  ? {}
                  : { schema: request.structuredOutput.jsonSchema }),
                ...(request.structuredOutput.schemaName === undefined
                  ? {}
                  : { schemaName: request.structuredOutput.schemaName }),
                strict: true,
              },
            }),
        ...(request.thinking === undefined
          ? {}
          : {
              reasoning: {
                enabled: true,
                ...(request.thinking.budgetTokens === undefined
                  ? {}
                  : { budgetTokens: request.thinking.budgetTokens }),
                ...(reasoningEffort === undefined ? {} : { effort: reasoningEffort }),
                ...(request.thinking.includeThoughts === undefined
                  ? {}
                  : { includeThoughts: request.thinking.includeThoughts }),
              },
            }),
        ...(Object.keys(extensions).length > 0 ? { extensions } : {}),
      },
    };
  }
}

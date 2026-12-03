import type {
  FinishReason,
  InferenceRequest,
  InferenceResponse,
  InferenceStream,
  StreamEvent,
  UsageMetadata,
} from "../../../contracts/inference.js";
import type { Message, MessagePart, ToolCall } from "../../../contracts/messages.js";
import type { TelemetrySink } from "../../../contracts/telemetry.js";
import {
  AelvoSdkError,
  ContentFilterError,
  InvalidProtocolResponseError,
  InvalidRequestError,
} from "../../../errors/sdk-error.js";
import { SseDecoder } from "../../../streaming/sse.js";
import type { NormalizedEndpoint } from "../../../transport/endpoint.js";
import type { HttpTransport } from "../../../transport/http.js";
import type { OpenAIStructuredValidator } from "../chat/client.js";
import { normalizeOpenAIApiError, normalizeThrownOpenAIError } from "../protocol.js";

export interface OpenAIResponsesUsageWire {
  readonly input_tokens?: number;
  readonly output_tokens?: number;
  readonly total_tokens?: number;
  readonly input_tokens_details?: { readonly cached_tokens?: number };
  readonly output_tokens_details?: { readonly reasoning_tokens?: number };
}

export interface OpenAIResponsesOutputItem {
  readonly id?: string;
  readonly type: string;
  readonly role?: string;
  readonly status?: string;
  readonly content?: ReadonlyArray<{
    readonly type: string;
    readonly text?: string;
    readonly refusal?: string;
  }>;
  readonly summary?: ReadonlyArray<{ readonly type?: string; readonly text?: string }>;
  readonly call_id?: string;
  readonly name?: string;
  readonly arguments?: string;
}

export interface OpenAIResponsesWire {
  readonly id?: string;
  readonly model?: string;
  readonly status?: "completed" | "failed" | "in_progress" | "incomplete" | "cancelled";
  readonly incomplete_details?: { readonly reason?: string };
  readonly error?: { readonly code?: string; readonly message?: string };
  readonly output?: readonly OpenAIResponsesOutputItem[];
  readonly usage?: OpenAIResponsesUsageWire;
}

function mapResponsesUsage(raw: OpenAIResponsesUsageWire | undefined): UsageMetadata | undefined {
  if (raw === undefined) return undefined;
  return {
    ...(raw.input_tokens === undefined ? {} : { inputTokens: raw.input_tokens }),
    ...(raw.output_tokens === undefined ? {} : { outputTokens: raw.output_tokens }),
    ...(raw.total_tokens === undefined ? {} : { totalTokens: raw.total_tokens }),
    ...(raw.output_tokens_details?.reasoning_tokens === undefined
      ? {}
      : { reasoningTokens: raw.output_tokens_details.reasoning_tokens }),
    ...(raw.input_tokens_details?.cached_tokens === undefined
      ? {}
      : { cachedInputTokens: raw.input_tokens_details.cached_tokens }),
  };
}

function mapResponsesFinishReason(wire: OpenAIResponsesWire, toolCallsCount: number): FinishReason {
  if (wire.status === "incomplete") {
    if (wire.incomplete_details?.reason === "max_output_tokens") return "length";
    if (wire.incomplete_details?.reason === "content_filter") return "content_filter";
    return "unknown";
  }
  if (wire.status === "cancelled") return "cancelled";
  if (wire.status === "failed") return "error";
  if (toolCallsCount > 0) return "tool_calls";
  if (wire.status === "completed") return "stop";
  return "unknown";
}

function translateMessagesToResponsesInput(
  messages: readonly Message[],
  systemInstruction: string | undefined,
): { readonly instructions?: string; readonly input: Array<Record<string, unknown>> } {
  const sysParts: string[] = [];
  if (systemInstruction !== undefined && systemInstruction.trim().length > 0) {
    sysParts.push(systemInstruction);
  }
  const input: Array<Record<string, unknown>> = [];

  for (const msg of messages) {
    if (msg.role === "system") {
      const txt = msg.content.filter((p) => p.type === "text").map((p) => (p.type === "text" ? p.text : "")).join("\n");
      if (txt.length > 0) sysParts.push(txt);
      continue;
    }

    if (msg.role === "user") {
      const content = msg.content.map((part) => {
        if (part.type === "text") return { type: "input_text", text: part.text };
        if (part.type === "image" && part.source.kind === "uri") {
          return { type: "input_image", image_url: part.source.uri };
        }
        if (part.type === "image" && part.source.kind === "base64") {
          return { type: "input_image", image_url: `data:${part.source.mimeType};base64,${part.source.data}` };
        }
        if (part.type === "image" && part.source.kind === "bytes") {
          return {
            type: "input_image",
            image_url: `data:${part.source.mimeType};base64,${Buffer.from(part.source.data).toString("base64")}`,
          };
        }
        throw new InvalidRequestError(`Unsupported user part type "${part.type}" in OpenAI Responses`, {
          providerId: "openai",
          stage: "validation",
        });
      });
      input.push({ type: "message", role: "user", content });
      continue;
    }

    if (msg.role === "assistant") {
      const text = msg.content.filter((p) => p.type === "text").map((p) => (p.type === "text" ? p.text : "")).join("");
      if (text.length > 0) {
        input.push({
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text }],
        });
      }
      for (const part of msg.content) {
        if (part.type === "tool_call") {
          input.push({
            type: "function_call",
            call_id: part.call.id,
            name: part.call.name,
            arguments: part.call.rawArguments ?? JSON.stringify(part.call.arguments),
          });
        }
      }
      continue;
    }

    if (msg.role === "tool") {
      for (const part of msg.content) {
        if (part.type !== "tool_result") continue;
        const raw = part.response.content;
        input.push({
          type: "function_call_output",
          call_id: part.response.callId,
          output: typeof raw === "string" ? raw : JSON.stringify(raw),
        });
      }
    }
  }

  const instructions = sysParts.length > 0 ? sysParts.join("\n\n") : undefined;
  return {
    ...(instructions === undefined ? {} : { instructions }),
    input,
  };
}

export function buildOpenAIResponsesRequestBody(
  request: InferenceRequest,
  stream: boolean,
): { readonly modelId: string; readonly body: Record<string, unknown> } {
  const modelId = typeof request.model === "string" ? request.model : request.model.modelId;
  const { instructions, input } = translateMessagesToResponsesInput(
    request.messages,
    request.systemInstruction,
  );
  const ext = request.options?.extensions ?? {};

  // Privacy-safe default: never enable remote response persistence silently
  const store = ext["store"] === true;

  const body: Record<string, unknown> = {
    model: modelId,
    input,
    stream,
    store,
  };
  if (instructions !== undefined) body["instructions"] = instructions;
  if (typeof ext["previousResponseId"] === "string") {
    body["previous_response_id"] = ext["previousResponseId"];
  }

  const opts = request.options;
  if (opts?.temperature !== undefined) body["temperature"] = opts.temperature;
  if (opts?.topP !== undefined) body["top_p"] = opts.topP;
  if (opts?.maxOutputTokens !== undefined) body["max_output_tokens"] = opts.maxOutputTokens;
  if (opts?.reasoning?.effort !== undefined) {
    body["reasoning"] = { effort: opts.reasoning.effort };
  }

  if (request.tools !== undefined && request.tools.length > 0) {
    body["tools"] = request.tools.map((t) => ({
      type: "function",
      name: t.name,
      description: t.description,
      parameters: t.parameters,
      ...(t.strict === undefined ? {} : { strict: t.strict }),
    }));
  }

  if (request.toolChoice !== undefined) {
    body["tool_choice"] =
      typeof request.toolChoice === "string"
        ? request.toolChoice
        : { type: "function", name: request.toolChoice.name };
  }

  if (opts?.structuredOutput !== undefined) {
    const so = opts.structuredOutput;
    if (so.mode === "json_schema") {
      if (so.schema === undefined) {
        throw new InvalidRequestError("structuredOutput.schema is required for json_schema mode", {
          providerId: "openai",
          stage: "validation",
        });
      }
      body["text"] = {
        format: {
          type: "json_schema",
          name: so.schemaName ?? "response_schema",
          strict: so.strict ?? true,
          schema: so.schema,
        },
      };
    } else {
      body["text"] = { format: { type: "json_object" } };
    }
  }

  return { modelId, body };
}

export function parseOpenAIResponsesResponse(params: {
  readonly data: OpenAIResponsesWire;
  readonly modelId: string;
  readonly requestId?: string;
  readonly structuredValidator?: OpenAIStructuredValidator;
  readonly structuredMode?: "json_object" | "json_schema";
}): InferenceResponse {
  const { data } = params;
  if (data.status === "failed" || data.error !== undefined) {
    throw normalizeOpenAIApiError({
      providerId: "openai",
      status: 502,
      rawBody: JSON.stringify({ error: data.error ?? { message: "OpenAI Responses request failed" } }),
      ...(params.requestId === undefined ? {} : { requestId: params.requestId }),
      stage: "response",
    });
  }
  if (data.status === "incomplete" && data.incomplete_details?.reason === "content_filter") {
    throw new ContentFilterError("OpenAI Responses output blocked by content filter", {
      providerId: "openai",
      ...(params.requestId === undefined ? {} : { requestId: params.requestId }),
      stage: "response",
    });
  }

  const parts: MessagePart[] = [];
  const toolCalls: ToolCall[] = [];
  let text = "";

  for (const item of data.output ?? []) {
    if (item.type === "reasoning") {
      const summary = (item.summary ?? []).map((s) => s.text ?? "").join("");
      if (summary.length > 0) parts.push({ type: "thinking", text: summary });
    } else if (item.type === "message") {
      for (const c of item.content ?? []) {
        if (c.type === "output_text" && typeof c.text === "string" && c.text.length > 0) {
          text += c.text;
          parts.push({ type: "text", text: c.text });
        } else if (c.type === "refusal" && typeof c.refusal === "string" && c.refusal.length > 0) {
          text += c.refusal;
          parts.push({ type: "text", text: c.refusal });
        }
      }
    } else if (item.type === "function_call") {
      const name = item.name ?? "";
      const rawArgs = item.arguments ?? "{}";
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawArgs.trim().length === 0 ? "{}" : rawArgs);
      } catch (cause) {
        throw new InvalidProtocolResponseError(
          `OpenAI Responses function_call "${name}" returned malformed JSON arguments`,
          { providerId: "openai", stage: "response", cause },
        );
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new InvalidProtocolResponseError(
          `OpenAI Responses function_call "${name}" arguments must be a JSON object`,
          { providerId: "openai", stage: "response" },
        );
      }
      const call: ToolCall = {
        id: item.call_id ?? item.id ?? `resp_call_${toolCalls.length + 1}`,
        name,
        arguments: parsed as Record<string, unknown>,
        rawArguments: rawArgs,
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
      throw new InvalidProtocolResponseError("OpenAI Responses structured output is not valid JSON", {
        providerId: "openai",
        stage: "response",
        cause,
      });
    }
    if (params.structuredValidator !== undefined) {
      const check = params.structuredValidator(structuredJson);
      if (!check.valid) {
        throw new InvalidProtocolResponseError(
          `OpenAI Responses structured output failed validation: ${check.reason ?? "invalid"}`,
          { providerId: "openai", stage: "response" },
        );
      }
    }
  }

  const finishReason = mapResponsesFinishReason(data, toolCalls.length);
  const usage = mapResponsesUsage(data.usage);
  const reqId = params.requestId ?? data.id;

  return {
    providerId: "openai",
    modelId: data.model ?? params.modelId,
    ...(reqId === undefined ? {} : { requestId: reqId }),
    message: { role: "assistant", content: parts },
    text,
    toolCalls,
    ...(structuredJson === undefined ? {} : { structuredJson }),
    finishReason,
    ...(usage === undefined ? {} : { usage }),
    rawMetadata: {
      api: "responses",
      ...(data.id === undefined ? {} : { responseId: data.id }),
      ...(data.status === undefined ? {} : { status: data.status }),
    },
  };
}

export async function executeOpenAIResponsesGenerate(params: {
  readonly request: InferenceRequest;
  readonly endpoint: NormalizedEndpoint;
  readonly http: HttpTransport;
  readonly resolveHeaders: () => Promise<{
    readonly headers: Readonly<Record<string, string>>;
    readonly secrets: readonly string[];
  }>;
  readonly structuredValidator?: OpenAIStructuredValidator;
  readonly telemetry?: TelemetrySink;
}): Promise<InferenceResponse> {
  const { modelId, body } = buildOpenAIResponsesRequestBody(params.request, false);
  const { headers, secrets } = await params.resolveHeaders();
  try {
    const res = await params.http.requestJson<OpenAIResponsesWire>({
      providerId: "openai",
      endpoint: params.endpoint,
      method: "POST",
      path: "/responses",
      headers,
      body,
      ...(params.request.options?.timeoutMs === undefined
        ? {}
        : { timeoutMs: params.request.options.timeoutMs }),
      ...(params.request.options?.signal === undefined ? {} : { signal: params.request.options.signal }),
      extraSecrets: secrets,
      ...(params.telemetry === undefined ? {} : { telemetry: params.telemetry }),
    });
    return parseOpenAIResponsesResponse({
      data: res.data,
      modelId,
      ...(res.requestId === undefined ? {} : { requestId: res.requestId }),
      ...(params.structuredValidator === undefined ? {} : { structuredValidator: params.structuredValidator }),
      ...(params.request.options?.structuredOutput?.mode === undefined
        ? {}
        : { structuredMode: params.request.options.structuredOutput.mode }),
    });
  } catch (err) {
    throw normalizeThrownOpenAIError({ providerId: "openai", error: err, extraSecrets: secrets });
  }
}

export function streamOpenAIResponsesGenerate(params: {
  readonly request: InferenceRequest;
  readonly endpoint: NormalizedEndpoint;
  readonly http: HttpTransport;
  readonly resolveHeaders: () => Promise<{
    readonly headers: Readonly<Record<string, string>>;
    readonly secrets: readonly string[];
  }>;
  readonly telemetry?: TelemetrySink;
}): InferenceStream {
  const { modelId, body } = buildOpenAIResponsesRequestBody(params.request, true);
  const localAbort = new AbortController();
  const callerSignal = params.request.options?.signal;

  let resolveResponse!: (res: InferenceResponse) => void;
  let rejectResponse!: (err?: unknown) => void;
  const responsePromise = new Promise<InferenceResponse>((res, rej) => {
    resolveResponse = res;
    rejectResponse = rej;
  });
  void responsePromise.catch(() => undefined);

  const combinedAbort = new AbortController();
  const onCallerAbort = (): void => combinedAbort.abort(callerSignal?.reason);
  if (callerSignal?.aborted) combinedAbort.abort(callerSignal.reason);
  else callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  localAbort.signal.addEventListener("abort", () => combinedAbort.abort(localAbort.signal.reason), {
    once: true,
  });

  let settled = false;
  const genFn = async function* (): AsyncGenerator<StreamEvent> {
    let secrets: readonly string[] = [];
    let streamHandle: Awaited<ReturnType<HttpTransport["requestStream"]>> | undefined;
    try {
      const resolved = await params.resolveHeaders();
      secrets = resolved.secrets;

      streamHandle = await params.http.requestStream({
        providerId: "openai",
        endpoint: params.endpoint,
        method: "POST",
        path: "/responses",
        headers: resolved.headers,
        body,
        ...(params.request.options?.timeoutMs === undefined
          ? {}
          : { bodyTimeoutMs: params.request.options.timeoutMs }),
        signal: combinedAbort.signal,
        extraSecrets: secrets,
        ...(params.telemetry === undefined ? {} : { telemetry: params.telemetry }),
      });

      const sse = new SseDecoder({ providerId: "openai", strictIncompleteTail: false });
      const itemCalls = new Map<
        string,
        { index: number; callId: string; name: string; args: string; completed: boolean }
      >();
      let nextCallIndex = 0;
      let text = "";
      let thinking = "";
      let responseId = streamHandle.requestId;
      let finalWire: OpenAIResponsesWire | undefined;

      yield {
        type: "start",
        providerId: "openai",
        modelId,
        ...(responseId === undefined ? {} : { requestId: responseId }),
      };

      const processFrame = function* (rawData: string): Generator<StreamEvent> {
        const trimmed = rawData.trim();
        if (trimmed.length === 0 || trimmed === "[DONE]") return;
        let evt: Record<string, unknown>;
        try {
          evt = JSON.parse(trimmed) as Record<string, unknown>;
        } catch (cause) {
          throw new InvalidProtocolResponseError("Invalid JSON in OpenAI Responses SSE event", {
            providerId: "openai",
            stage: "stream_parse",
            cause,
          });
        }

        const type = String(evt["type"] ?? "");
        if (type === "error" || type === "response.failed") {
          const errObj = (evt["error"] ?? (evt["response"] as Record<string, unknown> | undefined)?.["error"]) as
            | { message?: string; code?: string }
            | undefined;
          throw normalizeOpenAIApiError({
            providerId: "openai",
            status: 502,
            rawBody: JSON.stringify({ error: errObj ?? { message: "OpenAI Responses stream failed" } }),
            ...(responseId === undefined ? {} : { requestId: responseId }),
            stage: "stream_parse",
            extraSecrets: secrets,
          });
        }

        if (type === "response.created") {
          const r = evt["response"] as OpenAIResponsesWire | undefined;
          if (r?.id !== undefined) responseId = r.id;
        } else if (type === "response.output_text.delta") {
          const delta = typeof evt["delta"] === "string" ? evt["delta"] : "";
          if (delta.length > 0) {
            text += delta;
            yield { type: "text_delta", delta };
          }
        } else if (
          type === "response.reasoning_summary_text.delta" ||
          type === "response.reasoning_text.delta"
        ) {
          const delta = typeof evt["delta"] === "string" ? evt["delta"] : "";
          if (delta.length > 0) {
            thinking += delta;
            yield { type: "thinking_delta", delta };
          }
        } else if (type === "response.output_item.added") {
          const item = evt["item"] as OpenAIResponsesOutputItem | undefined;
          if (item?.type === "function_call" && item.id !== undefined) {
            const idx = nextCallIndex++;
            const callId = item.call_id ?? item.id;
            itemCalls.set(item.id, {
              index: idx,
              callId,
              name: item.name ?? "",
              args: "",
              completed: false,
            });
            yield {
              type: "tool_call_delta",
              index: idx,
              id: callId,
              ...(item.name === undefined ? {} : { name: item.name }),
              argumentsDelta: "",
            };
          }
        } else if (type === "response.function_call_arguments.delta") {
          const itemId = typeof evt["item_id"] === "string" ? evt["item_id"] : "";
          const delta = typeof evt["delta"] === "string" ? evt["delta"] : "";
          let entry = itemCalls.get(itemId);
          if (entry === undefined) {
            entry = { index: nextCallIndex++, callId: itemId, name: "", args: "", completed: false };
            itemCalls.set(itemId, entry);
          }
          if (Buffer.byteLength(entry.args, "utf8") + Buffer.byteLength(delta, "utf8") > 1_048_576) {
            throw new InvalidProtocolResponseError(
              `OpenAI Responses streamed tool_call "${entry.name || entry.callId}" arguments exceeded 1048576 bytes`,
              { providerId: "openai", stage: "stream_parse" },
            );
          }
          entry.args += delta;
          yield {
            type: "tool_call_delta",
            index: entry.index,
            id: entry.callId,
            ...(entry.name ? { name: entry.name } : {}),
            argumentsDelta: delta,
          };
        } else if (type === "response.function_call_arguments.done" || type === "response.output_item.done") {
          const item = evt["item"] as OpenAIResponsesOutputItem | undefined;
          const itemId =
            typeof evt["item_id"] === "string" ? evt["item_id"] : (item?.id ?? "");
          const entry = itemCalls.get(itemId);
          if (entry !== undefined && !entry.completed) {
            if (item?.name !== undefined && entry.name.length === 0) entry.name = item.name;
            if (typeof evt["arguments"] === "string" && entry.args.length === 0) {
              entry.args = evt["arguments"];
            } else if (item?.arguments !== undefined && entry.args.length === 0) {
              entry.args = item.arguments;
            }
            const rawArgs = entry.args.trim().length === 0 ? "{}" : entry.args;
            let parsedArgs: unknown;
            try {
              parsedArgs = JSON.parse(rawArgs);
            } catch (cause) {
              throw new InvalidProtocolResponseError(
                `OpenAI Responses streamed tool_call "${entry.name}" produced malformed JSON`,
                { providerId: "openai", stage: "stream_parse", cause },
              );
            }
            if (typeof parsedArgs !== "object" || parsedArgs === null || Array.isArray(parsedArgs)) {
              throw new InvalidProtocolResponseError(
                `OpenAI Responses streamed tool_call "${entry.name}" arguments must be a JSON object`,
                { providerId: "openai", stage: "stream_parse" },
              );
            }
            entry.completed = true;
            yield {
              type: "tool_call_complete",
              index: entry.index,
              call: {
                id: entry.callId,
                name: entry.name,
                arguments: parsedArgs as Record<string, unknown>,
                rawArguments: rawArgs,
              },
            };
          }
        } else if (type === "response.completed" || type === "response.incomplete" || type === "response.cancelled") {
          finalWire = (evt["response"] as OpenAIResponsesWire | undefined) ?? (type === "response.cancelled" ? { status: "cancelled" } : undefined);
          const usage = mapResponsesUsage(finalWire?.usage);
          if (usage !== undefined) yield { type: "usage", usage };
        }
      };

      for await (const chunk of streamHandle.stream) {
        for (const frame of sse.push(chunk)) {
          yield* processFrame(frame.data);
        }
      }
      for (const frame of sse.finish()) {
        yield* processFrame(frame.data);
      }

      if (finalWire === undefined) {
        throw new InvalidProtocolResponseError(
          "OpenAI Responses stream terminated before completion event",
          {
            providerId: "openai",
            ...(responseId === undefined ? {} : { requestId: responseId }),
            stage: "stream_parse",
          },
        );
      }

      const finalResponse = parseOpenAIResponsesResponse({
        data: finalWire,
        modelId,
        ...(responseId === undefined ? {} : { requestId: responseId }),
      });

      settled = true;
      resolveResponse(finalResponse);
      yield { type: "done", finishReason: finalResponse.finishReason, response: finalResponse };
    } catch (err) {
      const normalized = normalizeThrownOpenAIError({
        providerId: "openai",
        error: err,
        extraSecrets: secrets,
      });
      if (!settled) {
        settled = true;
        rejectResponse(normalized);
      }
      if (normalized instanceof AelvoSdkError) yield { type: "error", error: normalized };
      throw normalized;
    } finally {
      callerSignal?.removeEventListener("abort", onCallerAbort);
      await streamHandle?.close().catch(() => undefined);
    }
  };

  const gen = genFn();
  return {
    response: responsePromise,
    abort: (reason?: string) => localAbort.abort(reason ?? "Stream aborted by caller"),
    [Symbol.asyncIterator]: () => gen,
  };
}

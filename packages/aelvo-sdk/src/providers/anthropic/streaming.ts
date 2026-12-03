import type {
  FinishReason,
  InferenceResponse,
  InferenceStream,
  StreamEvent,
  UsageMetadata,
} from "../../contracts/inference.js";
import type { MessagePart, ToolCall } from "../../contracts/messages.js";
import type { TelemetrySink } from "../../contracts/telemetry.js";
import {
  AelvoSdkError,
  ContentFilterError,
  InvalidProtocolResponseError,
} from "../../errors/sdk-error.js";
import { SseDecoder } from "../../streaming/sse.js";
import type { NormalizedEndpoint } from "../../transport/endpoint.js";
import type { HttpTransport } from "../../transport/http.js";
import {
  mapAnthropicStopReason,
  normalizeAnthropicApiError,
  normalizeThrownAnthropicError,
} from "./protocol.js";

const MAX_TOOL_INPUT_BYTES = 1024 * 1024;

interface ActiveBlock {
  readonly index: number;
  readonly type: "text" | "thinking" | "redacted_thinking" | "tool_use";
  text: string;
  signature: string;
  redactedData: string;
  toolId: string;
  toolName: string;
  toolJson: string;
  toolJsonBytes: number;
  completed: boolean;
}

export function streamAnthropicMessages(params: {
  readonly modelId: string;
  readonly body: Record<string, unknown>;
  readonly endpoint: NormalizedEndpoint;
  readonly http: HttpTransport;
  readonly resolveHeaders: () => Promise<{
    readonly headers: Readonly<Record<string, string>>;
    readonly secrets: readonly string[];
  }>;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly telemetry?: TelemetrySink;
}): InferenceStream {
  const localAbort = new AbortController();
  const callerSignal = params.signal;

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
        providerId: "anthropic",
        endpoint: params.endpoint,
        method: "POST",
        path: "/messages",
        headers: resolved.headers,
        body: params.body,
        ...(params.timeoutMs === undefined ? {} : { bodyTimeoutMs: params.timeoutMs }),
        signal: combinedAbort.signal,
        extraSecrets: secrets,
        ...(params.telemetry === undefined ? {} : { telemetry: params.telemetry }),
      });

      const sse = new SseDecoder({ providerId: "anthropic", strictIncompleteTail: false });
      const blocks = new Map<number, ActiveBlock>();
      const orderedBlocks: ActiveBlock[] = [];
      let resolvedModel = params.modelId;
      let requestId = streamHandle.requestId;
      let inputTokens = 0;
      let outputTokens = 0;
      let cacheRead = 0;
      let cacheCreation = 0;
      let finishReason: FinishReason = "unknown";
      let sawMessageStop = false;

      yield {
        type: "start",
        providerId: "anthropic",
        modelId: params.modelId,
        ...(requestId === undefined ? {} : { requestId }),
      };

      const processFrame = function* (rawData: string): Generator<StreamEvent> {
        const trimmed = rawData.trim();
        if (trimmed.length === 0) return;

        let evt: Record<string, unknown>;
        try {
          evt = JSON.parse(trimmed) as Record<string, unknown>;
        } catch (cause) {
          throw new InvalidProtocolResponseError("Invalid JSON in Anthropic SSE frame", {
            providerId: "anthropic",
            stage: "stream_parse",
            cause,
          });
        }

        const evtType = String(evt["type"] ?? "");
        if (evtType === "ping") return;

        if (evtType === "error") {
          throw normalizeAnthropicApiError({
            status: 502,
            rawBody: trimmed,
            ...(requestId === undefined ? {} : { requestId }),
            stage: "stream_parse",
            extraSecrets: secrets,
          });
        }

        if (evtType === "message_start") {
          const msg = evt["message"] as
            | {
                id?: string;
                model?: string;
                usage?: {
                  input_tokens?: number;
                  output_tokens?: number;
                  cache_read_input_tokens?: number;
                  cache_creation_input_tokens?: number;
                };
              }
            | undefined;
          if (msg?.id !== undefined) requestId = msg.id;
          if (msg?.model !== undefined) resolvedModel = msg.model;
          if (msg?.usage !== undefined) {
            inputTokens = msg.usage.input_tokens ?? inputTokens;
            outputTokens = msg.usage.output_tokens ?? outputTokens;
            cacheRead = msg.usage.cache_read_input_tokens ?? cacheRead;
            cacheCreation = msg.usage.cache_creation_input_tokens ?? cacheCreation;
          }
          return;
        }

        if (evtType === "content_block_start") {
          const index = Number(evt["index"] ?? 0);
          const cb = evt["content_block"] as Record<string, unknown> | undefined;
          const bType = String(cb?.["type"] ?? "text") as ActiveBlock["type"];
          const block: ActiveBlock = {
            index,
            type: bType,
            text: typeof cb?.["text"] === "string" ? cb["text"] : typeof cb?.["thinking"] === "string" ? cb["thinking"] : "",
            signature: typeof cb?.["signature"] === "string" ? cb["signature"] : "",
            redactedData: typeof cb?.["data"] === "string" ? cb["data"] : "",
            toolId: typeof cb?.["id"] === "string" ? cb["id"] : "",
            toolName: typeof cb?.["name"] === "string" ? cb["name"] : "",
            toolJson: "",
            toolJsonBytes: 0,
            completed: false,
          };
          blocks.set(index, block);
          orderedBlocks.push(block);
          if (bType === "tool_use") {
            yield {
              type: "tool_call_delta",
              index,
              id: block.toolId,
              name: block.toolName,
              argumentsDelta: "",
            };
          }
          return;
        }

        if (evtType === "content_block_delta") {
          const index = Number(evt["index"] ?? 0);
          const block = blocks.get(index);
          const delta = evt["delta"] as Record<string, unknown> | undefined;
          if (block === undefined || delta === undefined) return;
          const dType = String(delta["type"] ?? "");
          if (dType === "text_delta" && typeof delta["text"] === "string") {
            block.text += delta["text"];
            yield { type: "text_delta", delta: delta["text"] };
          } else if (dType === "thinking_delta" && typeof delta["thinking"] === "string") {
            block.text += delta["thinking"];
            yield { type: "thinking_delta", delta: delta["thinking"] };
          } else if (dType === "signature_delta" && typeof delta["signature"] === "string") {
            block.signature += delta["signature"];
          } else if (dType === "input_json_delta" && typeof delta["partial_json"] === "string") {
            const frag = delta["partial_json"];
            const bytes = Buffer.byteLength(frag, "utf8");
            if (block.toolJsonBytes + bytes > MAX_TOOL_INPUT_BYTES) {
              throw new InvalidProtocolResponseError(
                `Anthropic tool_use "${block.toolName}" exceeded ${MAX_TOOL_INPUT_BYTES} bytes`,
                { providerId: "anthropic", stage: "stream_parse" },
              );
            }
            block.toolJson += frag;
            block.toolJsonBytes += bytes;
            yield {
              type: "tool_call_delta",
              index,
              id: block.toolId,
              name: block.toolName,
              argumentsDelta: frag,
            };
          }
          return;
        }

        if (evtType === "content_block_stop") {
          const index = Number(evt["index"] ?? 0);
          const block = blocks.get(index);
          if (block === undefined || block.completed) return;
          block.completed = true;
          if (block.type === "tool_use") {
            const raw = block.toolJson.trim().length === 0 ? "{}" : block.toolJson;
            let parsed: unknown;
            try {
              parsed = JSON.parse(raw);
            } catch (cause) {
              throw new InvalidProtocolResponseError(
                `Anthropic tool_use "${block.toolName}" produced malformed JSON input`,
                { providerId: "anthropic", stage: "stream_parse", cause },
              );
            }
            if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
              throw new InvalidProtocolResponseError(
                `Anthropic tool_use "${block.toolName}" input must decode to a JSON object`,
                { providerId: "anthropic", stage: "stream_parse" },
              );
            }
            yield {
              type: "tool_call_complete",
              index,
              call: {
                id: block.toolId,
                name: block.toolName,
                arguments: parsed as Record<string, unknown>,
                rawArguments: raw,
              },
            };
          }
          return;
        }

        if (evtType === "message_delta") {
          const delta = evt["delta"] as { stop_reason?: string } | undefined;
          if (delta?.stop_reason !== undefined) {
            const mapped = mapAnthropicStopReason(delta.stop_reason);
            if (mapped === "content_filter") {
              throw new ContentFilterError("Anthropic stream refused response", {
                providerId: "anthropic",
                stage: "stream_parse",
              });
            }
            finishReason = mapped;
          }
          const usage = evt["usage"] as { output_tokens?: number } | undefined;
          if (usage?.output_tokens !== undefined) {
            // Anthropic message_delta.usage.output_tokens is cumulative
            outputTokens = usage.output_tokens;
          }
          return;
        }

        if (evtType === "message_stop") {
          sawMessageStop = true;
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

      if (!sawMessageStop) {
        throw new InvalidProtocolResponseError(
          "Anthropic SSE stream ended abruptly before message_stop",
          { providerId: "anthropic", stage: "stream_parse" },
        );
      }

      const parts: MessagePart[] = [];
      const toolCalls: ToolCall[] = [];
      let fullText = "";

      for (const block of orderedBlocks) {
        if (block.type === "thinking") {
          parts.push({
            type: "thinking",
            text: block.text,
            ...(block.signature.length === 0 ? {} : { signature: block.signature }),
          });
        } else if (block.type === "redacted_thinking") {
          parts.push({
            type: "thinking",
            text: "",
            signature: block.redactedData,
            redacted: true,
          });
        } else if (block.type === "text") {
          fullText += block.text;
          parts.push({ type: "text", text: block.text });
        } else if (block.type === "tool_use") {
          const raw = block.toolJson.trim().length === 0 ? "{}" : block.toolJson;
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw);
          } catch (cause) {
            throw new InvalidProtocolResponseError(
              `Anthropic streamed tool_use "${block.toolName}" produced malformed JSON`,
              { providerId: "anthropic", stage: "stream_parse", cause },
            );
          }
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            throw new InvalidProtocolResponseError(
              `Anthropic streamed tool_use "${block.toolName}" input must be a JSON object`,
              { providerId: "anthropic", stage: "stream_parse" },
            );
          }
          const call: ToolCall = {
            id: block.toolId,
            name: block.toolName,
            arguments: parsed as Record<string, unknown>,
            rawArguments: raw,
          };
          toolCalls.push(call);
          parts.push({ type: "tool_call", call });
        }
      }

      const usage: UsageMetadata = {
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
        ...(cacheRead > 0 ? { cachedInputTokens: cacheRead } : {}),
        ...(cacheCreation > 0 ? { cacheCreationTokens: cacheCreation } : {}),
      };
      yield { type: "usage", usage };

      const response: InferenceResponse = {
        providerId: "anthropic",
        modelId: resolvedModel,
        ...(requestId === undefined ? {} : { requestId }),
        message: { role: "assistant", content: parts },
        text: fullText,
        toolCalls,
        finishReason: finishReason === "unknown" ? (toolCalls.length > 0 ? "tool_calls" : "stop") : finishReason,
        usage,
      };

      settled = true;
      resolveResponse(response);
      yield { type: "done", finishReason: response.finishReason, response };
    } catch (err) {
      const normalized = normalizeThrownAnthropicError(err, secrets);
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

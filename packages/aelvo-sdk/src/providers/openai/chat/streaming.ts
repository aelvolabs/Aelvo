import type {
  FinishReason,
  InferenceResponse,
  InferenceStream,
  StreamEvent,
  UsageMetadata,
} from "../../../contracts/inference.js";
import type { MessagePart, ToolCall } from "../../../contracts/messages.js";
import type { TelemetrySink } from "../../../contracts/telemetry.js";
import {
  AelvoSdkError,
  ContentFilterError,
  InvalidProtocolResponseError,
} from "../../../errors/sdk-error.js";
import { SseDecoder } from "../../../streaming/sse.js";
import type { NormalizedEndpoint } from "../../../transport/endpoint.js";
import type { HttpTransport } from "../../../transport/http.js";
import {
  mapOpenAIFinishReason,
  mapOpenAIUsage,
  normalizeOpenAIApiError,
  normalizeThrownOpenAIError,
  type OpenAIChatCompletionResponse,
} from "../protocol.js";

const DEFAULT_MAX_TOOL_ARGUMENTS_BYTES = 1024 * 1024; // 1 MiB per tool call

interface ToolCallAccumulator {
  id: string;
  name: string;
  argsBuffer: string;
  argsBytes: number;
  emittedComplete: boolean;
}

interface CandidateAccumulator {
  text: string;
  thinking: string;
  finishReason: FinishReason;
  readonly toolCalls: Map<number, ToolCallAccumulator>;
}

function parseCompletedToolCall(
  acc: ToolCallAccumulator,
  providerId: string,
): ToolCall {
  if (acc.name.trim().length === 0) {
    throw new InvalidProtocolResponseError(
      `Streamed tool call "${acc.id}" completed without a function name`,
      { providerId, stage: "stream_parse" },
    );
  }
  const rawArgs = acc.argsBuffer.trim().length === 0 ? "{}" : acc.argsBuffer;
  let parsedArgs: unknown;
  try {
    parsedArgs = JSON.parse(rawArgs);
  } catch (cause) {
    throw new InvalidProtocolResponseError(
      `Streamed tool call "${acc.name}" produced malformed JSON arguments`,
      { providerId, stage: "stream_parse", cause },
    );
  }
  if (parsedArgs === null || typeof parsedArgs !== "object" || Array.isArray(parsedArgs)) {
    throw new InvalidProtocolResponseError(
      `Streamed tool call "${acc.name}" arguments must decode to a JSON object`,
      { providerId, stage: "stream_parse" },
    );
  }
  return {
    id: acc.id,
    name: acc.name,
    arguments: parsedArgs as Record<string, unknown>,
    rawArguments: rawArgs,
  };
}

export function streamOpenAIChatCompletion(params: {
  readonly providerId: string;
  readonly modelId: string;
  readonly path: string;
  readonly query?: Readonly<Record<string, string>>;
  readonly body: Record<string, unknown>;
  readonly endpoint: NormalizedEndpoint;
  readonly http: HttpTransport;
  readonly resolveHeaders: () => Promise<{
    readonly headers: Readonly<Record<string, string>>;
    readonly secrets: readonly string[];
  }>;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly isLocal?: boolean;
  readonly maxToolArgumentsBytes?: number;
  readonly telemetry?: TelemetrySink;
}): InferenceStream {
  const localAbort = new AbortController();
  const callerSignal = params.signal;
  const maxArgBytes = params.maxToolArgumentsBytes ?? DEFAULT_MAX_TOOL_ARGUMENTS_BYTES;

  let resolveResponse!: (res: InferenceResponse) => void;
  let rejectResponse!: (err?: unknown) => void;
  const responsePromise = new Promise<InferenceResponse>((res, rej) => {
    resolveResponse = res;
    rejectResponse = rej;
  });
  void responsePromise.catch(() => undefined);

  const combinedAbort = new AbortController();
  const onCallerAbort = (): void => combinedAbort.abort(callerSignal?.reason);
  if (callerSignal?.aborted) {
    combinedAbort.abort(callerSignal.reason);
  } else {
    callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  }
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
        providerId: params.providerId,
        endpoint: params.endpoint,
        method: "POST",
        path: params.path,
        ...(params.query === undefined ? {} : { query: params.query }),
        headers: resolved.headers,
        body: params.body,
        ...(params.timeoutMs === undefined ? {} : { bodyTimeoutMs: params.timeoutMs }),
        signal: combinedAbort.signal,
        extraSecrets: secrets,
        ...(params.telemetry === undefined ? {} : { telemetry: params.telemetry }),
      });

      const sse = new SseDecoder({ providerId: params.providerId, strictIncompleteTail: false });
      const candidates = new Map<number, CandidateAccumulator>();
      const getCandidate = (idx: number): CandidateAccumulator => {
        let cand = candidates.get(idx);
        if (cand === undefined) {
          cand = { text: "", thinking: "", finishReason: "unknown", toolCalls: new Map() };
          candidates.set(idx, cand);
        }
        return cand;
      };

      let resolvedModel = params.modelId;
      let requestId = streamHandle.requestId;
      let latestUsage: UsageMetadata | undefined;
      let citations: readonly unknown[] | undefined;
      let sawDoneMarker = false;
      let syntheticCallCounter = 0;

      yield {
        type: "start",
        providerId: params.providerId,
        modelId: params.modelId,
        ...(requestId === undefined ? {} : { requestId }),
      };

      const processPayload = function* (rawData: string): Generator<StreamEvent> {
        const trimmed = rawData.trim();
        if (trimmed.length === 0) return;
        if (trimmed === "[DONE]") {
          sawDoneMarker = true;
          return;
        }

        let chunk: OpenAIChatCompletionResponse;
        try {
          chunk = JSON.parse(trimmed) as OpenAIChatCompletionResponse;
        } catch (cause) {
          throw new InvalidProtocolResponseError(
            `Invalid JSON in ${params.providerId} SSE chunk: ${cause instanceof Error ? cause.message : String(cause)}`,
            { providerId: params.providerId, stage: "stream_parse", cause },
          );
        }

        if (chunk.error !== undefined) {
          throw normalizeOpenAIApiError({
            providerId: params.providerId,
            status: 502,
            rawBody: trimmed,
            ...(requestId === undefined ? {} : { requestId }),
            stage: "stream_parse",
            ...(params.isLocal === undefined ? {} : { isLocal: params.isLocal }),
            extraSecrets: secrets,
          });
        }

        if (chunk.model !== undefined) resolvedModel = chunk.model;
        if (chunk.id !== undefined && requestId === undefined) requestId = chunk.id;
        if (Array.isArray(chunk.citations) && chunk.citations.length > 0) {
          citations = chunk.citations;
          yield { type: "metadata", data: { citations: chunk.citations } };
        }

        for (const choice of chunk.choices ?? []) {
          const cand = getCandidate(choice.index ?? 0);
          const delta = choice.delta;

          if (delta !== undefined) {
            const reasoningDelta =
              typeof delta.reasoning_content === "string"
                ? delta.reasoning_content
                : typeof delta.reasoning === "string"
                  ? delta.reasoning
                  : undefined;
            if (reasoningDelta !== undefined && reasoningDelta.length > 0) {
              cand.thinking += reasoningDelta;
              if ((choice.index ?? 0) === 0) {
                yield { type: "thinking_delta", delta: reasoningDelta };
              }
            }

            if (typeof delta.content === "string" && delta.content.length > 0) {
              cand.text += delta.content;
              if ((choice.index ?? 0) === 0) {
                yield { type: "text_delta", delta: delta.content };
              }
            }

            for (const tc of delta.tool_calls ?? []) {
              const tcIndex =
                typeof tc.index === "number"
                  ? tc.index
                  : typeof tc.id === "string" && tc.id.length > 0
                    ? (() => {
                        for (const [k, existing] of cand.toolCalls.entries()) {
                          if (existing.id === tc.id) return k;
                        }
                        return cand.toolCalls.size;
                      })()
                    : cand.toolCalls.size > 0
                      ? cand.toolCalls.size - 1
                      : 0;
              let acc = cand.toolCalls.get(tcIndex);
              if (acc === undefined) {
                acc = {
                  id:
                    typeof tc.id === "string" && tc.id.length > 0
                      ? tc.id
                      : `call_${++syntheticCallCounter}`,
                  name: tc.function?.name ?? "",
                  argsBuffer: "",
                  argsBytes: 0,
                  emittedComplete: false,
                };
                cand.toolCalls.set(tcIndex, acc);
              } else {
                if (typeof tc.id === "string" && tc.id.length > 0) acc.id = tc.id;
                if (typeof tc.function?.name === "string" && tc.function.name.length > 0) {
                  acc.name = acc.name ? acc.name : tc.function.name;
                }
              }

              const argDelta = tc.function?.arguments ?? "";
              if (argDelta.length > 0) {
                const bytes = Buffer.byteLength(argDelta, "utf8");
                if (acc.argsBytes + bytes > maxArgBytes) {
                  throw new InvalidProtocolResponseError(
                    `Tool call "${acc.name || acc.id}" arguments exceeded ${maxArgBytes} bytes`,
                    { providerId: params.providerId, stage: "stream_parse" },
                  );
                }
                acc.argsBuffer += argDelta;
                acc.argsBytes += bytes;
              }

              if ((choice.index ?? 0) === 0 && (tc.id || tc.function?.name || argDelta)) {
                yield {
                  type: "tool_call_delta",
                  index: tcIndex,
                  id: acc.id,
                  ...(acc.name ? { name: acc.name } : {}),
                  argumentsDelta: argDelta,
                };
              }
            }
          }

          if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
            const mapped = mapOpenAIFinishReason(choice.finish_reason);
            if (mapped === "content_filter") {
              throw new ContentFilterError(
                `${params.providerId} stream blocked by content filter`,
                { providerId: params.providerId, stage: "stream_parse" },
              );
            }
            cand.finishReason = mapped;
            if ((choice.index ?? 0) === 0) {
              for (const [tcIndex, acc] of [...cand.toolCalls.entries()].sort((a, b) => a[0] - b[0])) {
                if (!acc.emittedComplete) {
                  acc.emittedComplete = true;
                  const completed = parseCompletedToolCall(acc, params.providerId);
                  yield { type: "tool_call_complete", index: tcIndex, call: completed };
                }
              }
            }
          }
        }

        const usage = mapOpenAIUsage(chunk.usage);
        if (usage !== undefined) {
          latestUsage = usage;
          yield { type: "usage", usage };
        }
      };

      for await (const chunk of streamHandle.stream) {
        for (const frame of sse.push(chunk)) {
          yield* processPayload(frame.data);
        }
      }
      for (const frame of sse.finish()) {
        yield* processPayload(frame.data);
      }

      const primary = getCandidate(0);
      if (!sawDoneMarker && primary.finishReason === "unknown") {
        throw new InvalidProtocolResponseError(
          `${params.providerId} stream ended abruptly before completion`,
          { providerId: params.providerId, stage: "stream_parse" },
        );
      }

      const completedCalls: ToolCall[] = [];
      for (const [tcIndex, acc] of [...primary.toolCalls.entries()].sort((a, b) => a[0] - b[0])) {
        const call = parseCompletedToolCall(acc, params.providerId);
        completedCalls.push(call);
        if (!acc.emittedComplete) {
          acc.emittedComplete = true;
          yield { type: "tool_call_complete", index: tcIndex, call };
        }
      }

      const parts: MessagePart[] = [];
      if (primary.thinking.length > 0) parts.push({ type: "thinking", text: primary.thinking });
      if (primary.text.length > 0) parts.push({ type: "text", text: primary.text });
      for (const call of completedCalls) parts.push({ type: "tool_call", call });

      const response: InferenceResponse = {
        providerId: params.providerId,
        modelId: resolvedModel,
        ...(requestId === undefined ? {} : { requestId }),
        message: {
          role: "assistant",
          content: parts,
          ...(primary.thinking.length > 0
            ? { metadata: { reasoning_content: primary.thinking } }
            : {}),
        },
        text: primary.text,
        toolCalls: completedCalls,
        finishReason: primary.finishReason,
        ...(latestUsage === undefined ? {} : { usage: latestUsage }),
        ...(citations === undefined ? {} : { rawMetadata: { citations } }),
      };

      settled = true;
      resolveResponse(response);
      yield { type: "done", finishReason: primary.finishReason, response };
    } catch (err) {
      const normalized = normalizeThrownOpenAIError({
        providerId: params.providerId,
        error: err,
        ...(params.isLocal === undefined ? {} : { isLocal: params.isLocal }),
        extraSecrets: secrets,
      });
      if (!settled) {
        settled = true;
        rejectResponse(normalized);
      }
      if (normalized instanceof AelvoSdkError) {
        yield { type: "error", error: normalized };
      }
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

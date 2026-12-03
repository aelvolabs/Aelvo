import type {
  InferenceResponse,
  InferenceStream,
  StreamEvent,
  UsageMetadata,
} from "../../contracts/inference.js";
import type { MessagePart, ToolCall } from "../../contracts/messages.js";
import type { TelemetrySink } from "../../contracts/telemetry.js";
import { AelvoSdkError, InvalidProtocolResponseError } from "../../errors/sdk-error.js";
import { NdjsonDecoder } from "../../streaming/ndjson.js";
import type { NormalizedEndpoint } from "../../transport/endpoint.js";
import type { HttpTransport } from "../../transport/http.js";
import type { LocalTimingMetadata } from "../local/types.js";
import {
  computeOllamaTimings,
  mapOllamaFinishReason,
  mapOllamaUsage,
  normalizeOllamaApiError,
  normalizeThrownOllamaError,
  type OllamaChatResponseWire,
} from "./protocol.js";

export function streamOllamaNative(params: {
  readonly modelId: string;
  readonly path: "/api/chat" | "/api/generate";
  readonly body: Record<string, unknown>;
  readonly endpoint: NormalizedEndpoint;
  readonly http: HttpTransport;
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
    let streamHandle: Awaited<ReturnType<HttpTransport["requestStream"]>> | undefined;
    try {
      streamHandle = await params.http.requestStream({
        providerId: "ollama",
        endpoint: params.endpoint,
        method: "POST",
        path: params.path,
        headers: {},
        body: params.body,
        ...(params.timeoutMs === undefined ? {} : { bodyTimeoutMs: params.timeoutMs }),
        signal: combinedAbort.signal,
        ...(params.telemetry === undefined ? {} : { telemetry: params.telemetry }),
      });

      const ndjson = new NdjsonDecoder<OllamaChatResponseWire>({ providerId: "ollama" });
      let text = "";
      let thinking = "";
      const toolCalls: ToolCall[] = [];
      let resolvedModel = params.modelId;
      let latestUsage: UsageMetadata | undefined;
      let latestTimings: LocalTimingMetadata | undefined;
      let doneReason: string | undefined;
      let sawDone = false;
      let syntheticCounter = 0;

      yield {
        type: "start",
        providerId: "ollama",
        modelId: params.modelId,
        ...(streamHandle.requestId === undefined ? {} : { requestId: streamHandle.requestId }),
      };

      const processLine = function* (chunk: OllamaChatResponseWire): Generator<StreamEvent> {
        if (typeof chunk.error === "string" && chunk.error.length > 0) {
          throw normalizeOllamaApiError({
            status: /not found/i.test(chunk.error) ? 404 : 500,
            rawBody: JSON.stringify({ error: chunk.error }),
            stage: "stream_parse",
          });
        }

        if (chunk.model !== undefined) resolvedModel = chunk.model;

        const thinkDelta = chunk.message?.thinking ?? chunk.thinking;
        if (typeof thinkDelta === "string" && thinkDelta.length > 0) {
          thinking += thinkDelta;
          yield { type: "thinking_delta", delta: thinkDelta };
        }

        const contentDelta = chunk.message?.content ?? chunk.response;
        if (typeof contentDelta === "string" && contentDelta.length > 0) {
          text += contentDelta;
          yield { type: "text_delta", delta: contentDelta };
        }

        for (const tc of chunk.message?.tool_calls ?? []) {
          const name = tc.function?.name ?? "";
          const rawArgs = tc.function?.arguments ?? {};
          const parsedArgs =
            typeof rawArgs === "string"
              ? (JSON.parse(rawArgs.trim().length === 0 ? "{}" : rawArgs) as Record<string, unknown>)
              : rawArgs;
          const idx = tc.function?.index ?? toolCalls.length;
          const hasRealId = typeof tc.id === "string" && tc.id.length > 0;
          const id = hasRealId ? (tc.id as string) : `ollama_call_${++syntheticCounter}`;
          const call: ToolCall = {
            id,
            name,
            arguments: parsedArgs,
            ...(hasRealId ? {} : { providerMetadata: { syntheticId: true } }),
          };
          toolCalls.push(call);
          const argsStr = JSON.stringify(parsedArgs);
          yield { type: "tool_call_delta", index: idx, id, name, argumentsDelta: argsStr };
          yield { type: "tool_call_complete", index: idx, call };
        }

        if (chunk.done === true) {
          sawDone = true;
          doneReason = chunk.done_reason;
          latestUsage = mapOllamaUsage(chunk);
          if (latestUsage !== undefined) yield { type: "usage", usage: latestUsage };
          latestTimings = computeOllamaTimings(chunk);
          if (latestTimings !== undefined) yield { type: "metadata", data: { timings: latestTimings } };
        }
      };

      for await (const bytes of streamHandle.stream) {
        for (const record of ndjson.push(bytes)) {
          yield* processLine(record);
        }
      }
      for (const record of ndjson.finish()) {
        yield* processLine(record);
      }

      if (!sawDone) {
        throw new InvalidProtocolResponseError(
          "Ollama NDJSON stream ended before done:true",
          { providerId: "ollama", stage: "stream_parse" },
        );
      }

      const parts: MessagePart[] = [];
      if (thinking.length > 0) parts.push({ type: "thinking", text: thinking });
      if (text.length > 0) parts.push({ type: "text", text });
      for (const c of toolCalls) parts.push({ type: "tool_call", call: c });

      const finishReason = mapOllamaFinishReason(doneReason, toolCalls.length);
      const response: InferenceResponse = {
        providerId: "ollama",
        modelId: resolvedModel,
        ...(streamHandle.requestId === undefined ? {} : { requestId: streamHandle.requestId }),
        message: { role: "assistant", content: parts },
        text,
        toolCalls,
        finishReason,
        ...(latestUsage === undefined ? {} : { usage: latestUsage }),
        ...(latestTimings === undefined ? {} : { rawMetadata: { timings: latestTimings } }),
      };

      settled = true;
      resolveResponse(response);
      yield { type: "done", finishReason, response };
    } catch (err) {
      const normalized = normalizeThrownOllamaError(err);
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

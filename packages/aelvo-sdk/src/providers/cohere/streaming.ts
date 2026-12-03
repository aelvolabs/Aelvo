import type {
  FinishReason,
  InferenceResponse,
  InferenceStream,
  StreamEvent,
  UsageMetadata,
} from "../../contracts/inference.js";
import type { MessagePart, ToolCall } from "../../contracts/messages.js";
import type { TelemetrySink } from "../../contracts/telemetry.js";
import { AelvoSdkError, ContentFilterError, InvalidProtocolResponseError } from "../../errors/sdk-error.js";
import { SseDecoder } from "../../streaming/sse.js";
import type { NormalizedEndpoint } from "../../transport/endpoint.js";
import type { HttpTransport } from "../../transport/http.js";
import {
  mapCohereFinishReason,
  mapCohereUsage,
  normalizeCohereApiError,
  normalizeThrownCohereError,
  type CohereCitationWire,
  type CohereUsageWire,
} from "./protocol.js";

const MAX_COHERE_TOOL_ARGS_BYTES = 1024 * 1024;

interface CohereToolAcc {
  readonly index: number;
  id: string;
  name: string;
  args: string;
  bytes: number;
  completed: boolean;
}

export function streamCohereChat(params: {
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
        providerId: "cohere",
        endpoint: params.endpoint,
        method: "POST",
        path: "/chat",
        headers: resolved.headers,
        body: params.body,
        ...(params.timeoutMs === undefined ? {} : { bodyTimeoutMs: params.timeoutMs }),
        signal: combinedAbort.signal,
        extraSecrets: secrets,
        ...(params.telemetry === undefined ? {} : { telemetry: params.telemetry }),
      });

      const sse = new SseDecoder({ providerId: "cohere", strictIncompleteTail: false });
      const toolCallsMap = new Map<number, CohereToolAcc>();
      const citations: CohereCitationWire[] = [];
      let requestId = streamHandle.requestId;
      let text = "";
      let toolPlan = "";
      let finishReason: FinishReason = "unknown";
      let latestUsage: UsageMetadata | undefined;
      let sawMessageEnd = false;

      yield {
        type: "start",
        providerId: "cohere",
        modelId: params.modelId,
        ...(requestId === undefined ? {} : { requestId }),
      };

      const processFrame = function* (rawData: string): Generator<StreamEvent> {
        const trimmed = rawData.trim();
        if (trimmed.length === 0 || trimmed === "[DONE]") return;
        let evt: Record<string, unknown>;
        try {
          evt = JSON.parse(trimmed) as Record<string, unknown>;
        } catch (cause) {
          throw new InvalidProtocolResponseError("Invalid JSON in Cohere SSE frame", {
            providerId: "cohere",
            stage: "stream_parse",
            cause,
          });
        }

        const type = String(evt["type"] ?? "");
        if (type === "error") {
          throw normalizeCohereApiError({
            status: 502,
            rawBody: trimmed,
            ...(requestId === undefined ? {} : { requestId }),
            stage: "stream_parse",
            extraSecrets: secrets,
          });
        }

        if (type === "message-start") {
          if (typeof evt["id"] === "string") requestId = evt["id"];
          return;
        }

        const delta = evt["delta"] as Record<string, unknown> | undefined;
        const msg = delta?.["message"] as Record<string, unknown> | undefined;

        if (type === "content-delta") {
          const content = msg?.["content"] as { text?: string } | undefined;
          if (typeof content?.text === "string" && content.text.length > 0) {
            text += content.text;
            yield { type: "text_delta", delta: content.text };
          }
          return;
        }

        if (type === "tool-plan-delta") {
          const plan = typeof msg?.["tool_plan"] === "string" ? msg["tool_plan"] : "";
          if (plan.length > 0) {
            toolPlan += plan;
            yield { type: "thinking_delta", delta: plan };
          }
          return;
        }

        if (type === "tool-call-start") {
          const idx = Number(evt["index"] ?? 0);
          const tc = msg?.["tool_calls"] as
            | { id?: string; function?: { name?: string; arguments?: string } }
            | undefined;
          const acc: CohereToolAcc = {
            index: idx,
            id: tc?.id ?? `cohere_call_${idx}`,
            name: tc?.function?.name ?? "",
            args: tc?.function?.arguments ?? "",
            bytes: Buffer.byteLength(tc?.function?.arguments ?? "", "utf8"),
            completed: false,
          };
          toolCallsMap.set(idx, acc);
          yield {
            type: "tool_call_delta",
            index: idx,
            id: acc.id,
            ...(acc.name ? { name: acc.name } : {}),
            argumentsDelta: acc.args,
          };
          return;
        }

        if (type === "tool-call-delta") {
          const idx = Number(evt["index"] ?? 0);
          const acc = toolCallsMap.get(idx);
          const tc = msg?.["tool_calls"] as
            | { function?: { arguments?: string }; parameters?: string }
            | undefined;
          const frag = tc?.function?.arguments ?? tc?.parameters ?? "";
          if (acc !== undefined && frag.length > 0) {
            const b = Buffer.byteLength(frag, "utf8");
            if (acc.bytes + b > MAX_COHERE_TOOL_ARGS_BYTES) {
              throw new InvalidProtocolResponseError(
                `Cohere tool call "${acc.name}" exceeded ${MAX_COHERE_TOOL_ARGS_BYTES} bytes`,
                { providerId: "cohere", stage: "stream_parse" },
              );
            }
            acc.args += frag;
            acc.bytes += b;
            yield {
              type: "tool_call_delta",
              index: idx,
              id: acc.id,
              ...(acc.name ? { name: acc.name } : {}),
              argumentsDelta: frag,
            };
          }
          return;
        }

        if (type === "tool-call-end") {
          const idx = Number(evt["index"] ?? 0);
          const acc = toolCallsMap.get(idx);
          if (acc !== undefined && !acc.completed) {
            const raw = acc.args.trim().length === 0 ? "{}" : acc.args;
            let parsed: unknown;
            try {
              parsed = JSON.parse(raw);
            } catch (cause) {
              throw new InvalidProtocolResponseError(
                `Cohere tool call "${acc.name}" produced malformed JSON`,
                { providerId: "cohere", stage: "stream_parse", cause },
              );
            }
            acc.completed = true;
            yield {
              type: "tool_call_complete",
              index: idx,
              call: {
                id: acc.id,
                name: acc.name,
                arguments: parsed as Record<string, unknown>,
                rawArguments: raw,
              },
            };
          }
          return;
        }

        if (type === "citation-start") {
          const cit = msg?.["citations"] as CohereCitationWire | undefined;
          if (cit !== undefined) {
            citations.push(cit);
            yield { type: "metadata", data: { citation: cit } };
          }
          return;
        }

        if (type === "message-end") {
          sawMessageEnd = true;
          const fr = delta?.["finish_reason"];
          if (typeof fr === "string") {
            finishReason = mapCohereFinishReason(fr);
            if (finishReason === "content_filter") {
              throw new ContentFilterError("Cohere stream blocked due to toxic/unsafe content", {
                providerId: "cohere",
                ...(requestId === undefined ? {} : { requestId }),
                stage: "stream_parse",
              });
            }
          }
          const usage = mapCohereUsage(delta?.["usage"] as CohereUsageWire | undefined);
          if (usage !== undefined) {
            latestUsage = usage;
            yield { type: "usage", usage };
          }
        }
      };

      for await (const chunk of streamHandle.stream) {
        for (const frame of sse.push(chunk)) yield* processFrame(frame.data);
      }
      for (const frame of sse.finish()) yield* processFrame(frame.data);

      if (!sawMessageEnd) {
        throw new InvalidProtocolResponseError("Cohere SSE stream ended abruptly before message-end", {
          providerId: "cohere",
          stage: "stream_parse",
        });
      }

      const completedCalls: ToolCall[] = [];
      for (const acc of [...toolCallsMap.values()].sort((a, b) => a.index - b.index)) {
        const raw = acc.args.trim().length === 0 ? "{}" : acc.args;
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch (cause) {
          throw new InvalidProtocolResponseError(
            `Cohere streamed tool call "${acc.name}" produced malformed JSON`,
            { providerId: "cohere", stage: "stream_parse", cause },
          );
        }
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          throw new InvalidProtocolResponseError(
            `Cohere streamed tool call "${acc.name}" arguments must be a JSON object`,
            { providerId: "cohere", stage: "stream_parse" },
          );
        }
        completedCalls.push({
          id: acc.id,
          name: acc.name,
          arguments: parsed as Record<string, unknown>,
          rawArguments: raw,
        });
      }

      const parts: MessagePart[] = [];
      if (toolPlan.length > 0) parts.push({ type: "thinking", text: toolPlan });
      if (text.length > 0) parts.push({ type: "text", text });
      for (const c of completedCalls) parts.push({ type: "tool_call", call: c });

      const finalFinish =
        finishReason === "unknown" ? (completedCalls.length > 0 ? "tool_calls" : "stop") : finishReason;

      const response: InferenceResponse = {
        providerId: "cohere",
        modelId: params.modelId,
        ...(requestId === undefined ? {} : { requestId }),
        message: { role: "assistant", content: parts },
        text,
        toolCalls: completedCalls,
        finishReason: finalFinish,
        ...(latestUsage === undefined ? {} : { usage: latestUsage }),
        ...(citations.length === 0 ? {} : { rawMetadata: { citations } }),
      };

      settled = true;
      resolveResponse(response);
      yield { type: "done", finishReason: finalFinish, response };
    } catch (err) {
      const normalized = normalizeThrownCohereError(err, secrets);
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

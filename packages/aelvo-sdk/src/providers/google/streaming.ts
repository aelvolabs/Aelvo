import type {
  FinishReason,
  InferenceRequest,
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
import { normalizeGoogleApiError } from "./errors.js";
import {
  buildGeminiRequestBody,
  extractPartsFromCandidate,
  mapGeminiFinishReason,
  mapGeminiUsage,
} from "./generation.js";
import { extractGoogleGroundingMetadata, type NormalizedGroundingMetadata } from "./grounding.js";
import type { GeminiErrorPayload, GeminiGenerateContentResponse } from "./protocol.js";

export function streamGeminiGenerateContent(params: {
  readonly providerId?: string;
  readonly path?: string;
  readonly request: InferenceRequest;
  readonly endpoint: NormalizedEndpoint;
  readonly http: HttpTransport;
  readonly resolveHeaders: () => Promise<{
    readonly headers: Readonly<Record<string, string>>;
    readonly secrets: readonly string[];
  }>;
  readonly telemetry?: TelemetrySink;
}): InferenceStream {
  const providerId = params.providerId ?? "google";
  const { modelId, body } = buildGeminiRequestBody(params.request);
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
  if (callerSignal?.aborted) {
    combinedAbort.abort(callerSignal.reason);
  } else {
    callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  }
  localAbort.signal.addEventListener("abort", () => combinedAbort.abort(localAbort.signal.reason), {
    once: true,
  });

  let settled = false;
  const streamGen = async function* (): AsyncGenerator<StreamEvent> {
    let streamHandle: Awaited<ReturnType<HttpTransport["requestStream"]>> | undefined;
    try {
      const { headers, secrets } = await params.resolveHeaders();
      try {
        streamHandle = await params.http.requestStream({
          providerId,
          endpoint: params.endpoint,
          method: "POST",
          path: params.path ?? `/models/${encodeURIComponent(modelId)}:streamGenerateContent`,
          query: { alt: "sse" },
          headers,
          body,
          ...(params.request.options?.timeoutMs === undefined
            ? {}
            : { bodyTimeoutMs: params.request.options.timeoutMs }),
          signal: combinedAbort.signal,
          extraSecrets: secrets,
          ...(params.telemetry === undefined ? {} : { telemetry: params.telemetry }),
        });
      } catch (err) {
        if (err instanceof AelvoSdkError && err.httpStatus !== undefined) {
          throw normalizeGoogleApiError({
            status: err.httpStatus,
            rawBody: err.message,
            ...(err.requestId === undefined ? {} : { requestId: err.requestId }),
            ...(err.retryAfterMs === undefined ? {} : { retryAfterMs: err.retryAfterMs }),
            stage: err.stage,
            extraSecrets: secrets,
          });
        }
        throw err;
      }

      const sse = new SseDecoder({ providerId, strictIncompleteTail: false });
      const syntheticCounter = { value: 0 };
      const allParts: MessagePart[] = [];
      const allToolCalls: ToolCall[] = [];
      let fullText = "";
      let latestUsage: UsageMetadata | undefined;
      let latestFinish = "unknown" as FinishReason;
      let latestGrounding: NormalizedGroundingMetadata | undefined;
      let resolvedModel = modelId;
      let requestId = streamHandle.requestId;

      yield {
        type: "start",
        providerId,
        modelId,
        ...(requestId === undefined ? {} : { requestId }),
      };

      const processSsePayload = function* (rawData: string): Generator<StreamEvent> {
        if (rawData.trim().length === 0) return;
        let parsed: GeminiGenerateContentResponse & GeminiErrorPayload;
        try {
          parsed = JSON.parse(rawData) as GeminiGenerateContentResponse & GeminiErrorPayload;
        } catch (cause) {
          throw new InvalidProtocolResponseError(
            `Invalid JSON in Gemini SSE frame: ${cause instanceof Error ? cause.message : String(cause)}`,
            { providerId, stage: "stream_parse", cause },
          );
        }

        if (parsed.error !== undefined) {
          throw normalizeGoogleApiError({
            status: parsed.error.code ?? 502,
            rawBody: rawData,
            ...(requestId === undefined ? {} : { requestId }),
            stage: "stream_parse",
            extraSecrets: secrets,
          });
        }

        if (parsed.modelVersion !== undefined) resolvedModel = parsed.modelVersion;
        if (parsed.responseId !== undefined && requestId === undefined) requestId = parsed.responseId;

        if (parsed.promptFeedback?.blockReason !== undefined) {
          throw new ContentFilterError(
            parsed.promptFeedback.blockReasonMessage ??
              `Gemini prompt blocked: ${parsed.promptFeedback.blockReason}`,
            { providerId, stage: "stream_parse" },
          );
        }

        const candidate =
          parsed.candidates?.find((c) => c.index === undefined || c.index === 0) ??
          (parsed.candidates !== undefined && parsed.candidates.length === 1 && parsed.candidates[0]?.index === undefined
            ? parsed.candidates[0]
            : undefined);
        if (candidate !== undefined) {
          const mappedFinish = mapGeminiFinishReason(candidate.finishReason);
          if (mappedFinish === "content_filter") {
            throw new ContentFilterError(
              candidate.finishMessage ?? `Gemini stream blocked (${candidate.finishReason})`,
              { providerId, stage: "stream_parse" },
            );
          }
          if (mappedFinish !== "unknown") latestFinish = mappedFinish;

          const extracted = extractPartsFromCandidate(candidate, syntheticCounter);
          for (const part of extracted.parts) {
            allParts.push(part);
            if (part.type === "text") {
              fullText += part.text;
              yield { type: "text_delta", delta: part.text };
            } else if (part.type === "thinking") {
              yield { type: "thinking_delta", delta: part.text };
            } else if (part.type === "tool_call") {
              const idx = allToolCalls.length;
              allToolCalls.push(part.call);
              yield { type: "tool_call_complete", index: idx, call: part.call };
            }
          }

          const g = extractGoogleGroundingMetadata(candidate.groundingMetadata);
          if (g !== undefined) {
            latestGrounding = g;
            yield { type: "metadata", data: { grounding: g } };
          }
        }

        const usage = mapGeminiUsage(parsed.usageMetadata);
        if (usage !== undefined) {
          latestUsage = usage;
          yield { type: "usage", usage };
        }
      };

      for await (const chunk of streamHandle.stream) {
        const events = sse.push(chunk);
        for (const evt of events) {
          yield* processSsePayload(evt.data);
        }
      }
      for (const evt of sse.finish()) {
        yield* processSsePayload(evt.data);
      }

      if (allParts.length === 0 && fullText.length === 0 && allToolCalls.length === 0) {
        throw new InvalidProtocolResponseError("Gemini SSE stream completed with zero usable parts", {
          providerId,
          ...(requestId === undefined ? {} : { requestId }),
          stage: "stream_parse",
        });
      }

      const finalFinish: FinishReason =
        allToolCalls.length > 0 && latestFinish === "stop"
          ? "tool_calls"
          : latestFinish === "unknown"
            ? "stop"
            : latestFinish;

      const finalResponse: InferenceResponse = {
        providerId,
        modelId: resolvedModel,
        ...(requestId === undefined ? {} : { requestId }),
        message: { role: "assistant", content: allParts },
        text: fullText,
        toolCalls: allToolCalls,
        finishReason: finalFinish,
        ...(latestUsage === undefined ? {} : { usage: latestUsage }),
        ...(latestGrounding === undefined ? {} : { rawMetadata: { grounding: latestGrounding } }),
      };

      settled = true;
      resolveResponse(finalResponse);
      yield { type: "done", finishReason: finalFinish, response: finalResponse };
    } catch (err) {
      if (!settled) {
        settled = true;
        rejectResponse(err);
      }
      throw err;
    } finally {
      callerSignal?.removeEventListener("abort", onCallerAbort);
      await streamHandle?.close().catch(() => undefined);
    }
  };

  const gen = streamGen();
  return {
    response: responsePromise,
    abort: (reason?: string) => {
      localAbort.abort(reason ?? "Gemini stream aborted");
    },
    [Symbol.asyncIterator]: () => gen,
  };
}

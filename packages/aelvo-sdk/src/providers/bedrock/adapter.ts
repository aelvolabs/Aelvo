import { assertValidCredential, extractCredentialSecrets } from "../../auth/credentials.js";
import type { ModelMetadata, ProviderCapabilities } from "../../contracts/capabilities.js";
import type {
  FinishReason,
  InferenceRequest,
  InferenceResponse,
  InferenceStream,
  StreamEvent,
  UsageMetadata,
} from "../../contracts/inference.js";
import type { MessagePart, ToolCall } from "../../contracts/messages.js";
import {
  AelvoSdkError,
  ContentFilterError,
  InvalidConfigError,
  InvalidProtocolResponseError,
} from "../../errors/sdk-error.js";
import { resolveEndpointPath, validateTrustedEndpoint, type NormalizedEndpoint } from "../../transport/endpoint.js";
import type { HttpTransport } from "../../transport/http.js";
import type {
  ProviderAdapterContext,
  ProviderAdapterFactory,
  ProviderAdapterInstance,
} from "../adapter.js";
import { AwsEventStreamDecoder } from "./event-stream.js";
import {
  bedrockControlBaseUrl,
  bedrockRuntimeBaseUrl,
  buildBedrockConverseRequestBody,
  getBedrockCapabilities,
  mapBedrockStopReason,
  mapBedrockUsage,
  normalizeBedrockApiError,
  normalizeThrownBedrockError,
  parseBedrockConverseResponse,
  toBedrockModelMetadata,
  type BedrockConverseResponseWire,
  type BedrockFoundationModelWire,
} from "./protocol.js";
import { signAwsSigV4Request } from "./signing.js";

export interface BedrockAdapterOptions {
  readonly region: string;
  readonly baseUrl?: string;
  readonly controlBaseUrl?: string;
}

export function createBedrockAdapter(options: BedrockAdapterOptions): ProviderAdapterFactory {
  if (!options.region || options.region.trim().length === 0) {
    throw new InvalidConfigError("Bedrock adapter requires an explicit AWS region", {
      providerId: "bedrock",
    });
  }
  const region = options.region.trim();

  return {
    id: "bedrock",
    displayName: "AWS Bedrock (Converse & ConverseStream)",
    requireAuth: true,
    async create(context: ProviderAdapterContext): Promise<ProviderAdapterInstance> {
      const runtimeEndpoint =
        context.endpoint ??
        (await validateTrustedEndpoint(
          { baseUrl: options.baseUrl ?? bedrockRuntimeBaseUrl(region), trustKind: "cloud_https" },
          context.providerId,
        ));

      const resolveSignedHeaders = async (params: {
        readonly endpoint: NormalizedEndpoint;
        readonly service: "bedrock";
        readonly method: string;
        readonly path: string;
        readonly body?: string;
        readonly operation: "generate" | "stream" | "discover_models";
      }): Promise<{
        readonly headers: Readonly<Record<string, string>>;
        readonly secrets: readonly string[];
      }> => {
        const rawCred = await context.credentials?.resolve({
          providerId: context.providerId,
          endpointOrigin: params.endpoint.origin,
          operation: params.operation,
          forceRefresh: false,
        });
        const valid = assertValidCredential(rawCred, context.providerId, true);
        const secrets = extractCredentialSecrets(valid);
        const url = resolveEndpointPath(params.endpoint, params.path);

        if (valid.kind === "aws_sigv4") {
          const signed = signAwsSigV4Request({
            method: params.method,
            url,
            ...(params.body === undefined ? {} : { body: params.body }),
            region,
            service: params.service,
            accessKeyId: valid.accessKeyId,
            secretAccessKey: valid.secretAccessKey,
            ...(valid.sessionToken === undefined ? {} : { sessionToken: valid.sessionToken }),
          });
          return { headers: signed, secrets };
        }
        if (valid.kind === "signed_request") {
          const signed = await valid.sign({
            method: params.method,
            url: url.toString(),
            headers: {},
            ...(params.body === undefined ? {} : { body: params.body }),
          });
          return { headers: signed, secrets };
        }
        if (valid.kind === "bearer_token") {
          return { headers: { authorization: `Bearer ${valid.token}` }, secrets };
        }
        throw new InvalidConfigError(
          `Unsupported credential kind "${valid.kind}" for AWS Bedrock adapter (expected aws_sigv4 or signed_request)`,
          { providerId: context.providerId },
        );
      };

      return {
        providerId: context.providerId,

        capabilities(modelId?: string): ProviderCapabilities {
          return getBedrockCapabilities(modelId);
        },

        async generate(request: InferenceRequest): Promise<InferenceResponse> {
          const { modelId, body } = buildBedrockConverseRequestBody(request);
          const path = `/model/${encodeURIComponent(modelId)}/converse`;
          const bodyJson = JSON.stringify(body);
          const { headers, secrets } = await resolveSignedHeaders({
            endpoint: runtimeEndpoint,
            service: "bedrock",
            method: "POST",
            path,
            body: bodyJson,
            operation: "generate",
          });
          try {
            const res = await context.http.requestJson<BedrockConverseResponseWire>({
              providerId: context.providerId,
              endpoint: runtimeEndpoint,
              method: "POST",
              path,
              headers,
              body,
              ...(request.options?.timeoutMs === undefined
                ? {}
                : { timeoutMs: request.options.timeoutMs }),
              ...(request.options?.signal === undefined ? {} : { signal: request.options.signal }),
              extraSecrets: secrets,
              ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
            });
            return parseBedrockConverseResponse({
              data: res.data,
              modelId,
              ...(res.requestId === undefined ? {} : { requestId: res.requestId }),
            });
          } catch (err) {
            throw normalizeThrownBedrockError(err, secrets);
          }
        },

        stream(request: InferenceRequest): InferenceStream {
          const { modelId, body } = buildBedrockConverseRequestBody(request);
          const path = `/model/${encodeURIComponent(modelId)}/converse-stream`;
          const bodyJson = JSON.stringify(body);
          const localAbort = new AbortController();
          const callerSignal = request.options?.signal;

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
          localAbort.signal.addEventListener(
            "abort",
            () => combinedAbort.abort(localAbort.signal.reason),
            { once: true },
          );

          let settled = false;
          const genFn = async function* (): AsyncGenerator<StreamEvent> {
            let secrets: readonly string[] = [];
            let streamHandle: Awaited<ReturnType<HttpTransport["requestStream"]>> | undefined;
            try {
              const signed = await resolveSignedHeaders({
                endpoint: runtimeEndpoint,
                service: "bedrock",
                method: "POST",
                path,
                body: bodyJson,
                operation: "stream",
              });
              secrets = signed.secrets;

              streamHandle = await context.http.requestStream({
                providerId: context.providerId,
                endpoint: runtimeEndpoint,
                method: "POST",
                path,
                headers: signed.headers,
                body,
                ...(request.options?.timeoutMs === undefined
                  ? {}
                  : { bodyTimeoutMs: request.options.timeoutMs }),
                signal: combinedAbort.signal,
                extraSecrets: secrets,
                ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
              });

              const decoder = new AwsEventStreamDecoder({ providerId: context.providerId });
              const blockState = new Map<
                number,
                { type: "text" | "thinking" | "tool_use"; text: string; signature?: string; redacted?: boolean; id: string; name: string; json: string; jsonBytes: number }
              >();
              let finishReason: FinishReason = "unknown";
              let sawMessageStop = false;
              let latestUsage: UsageMetadata | undefined;
              let metricsLatencyMs: number | undefined;
              const requestId = streamHandle.requestId;

              yield {
                type: "start",
                providerId: context.providerId,
                modelId,
                ...(requestId === undefined ? {} : { requestId }),
              };

              const handleMessage = function* (
                headers: Readonly<Record<string, unknown>>,
                payload: Uint8Array,
              ): Generator<StreamEvent> {
                const msgType = String(headers[":message-type"] ?? "event");
                const eventType = String(headers[":event-type"] ?? "");
                const rawJson = Buffer.from(payload).toString("utf8");

                if (msgType === "exception" || msgType === "error") {
                  const excType = String(headers[":exception-type"] ?? eventType);
                  throw normalizeBedrockApiError({
                    status: 502,
                    rawBody: rawJson,
                    exceptionType: excType,
                    ...(requestId === undefined ? {} : { requestId }),
                    stage: "stream_parse",
                    extraSecrets: secrets,
                  });
                }

                if (rawJson.trim().length === 0) return;
                const data = JSON.parse(rawJson) as Record<string, unknown>;

                if (eventType === "contentBlockStart") {
                  const idx = Number(data["contentBlockIndex"] ?? 0);
                  const start = data["start"] as { toolUse?: { toolUseId?: string; name?: string } } | undefined;
                  if (start?.toolUse !== undefined) {
                    const id = start.toolUse.toolUseId ?? `bedrock_call_${idx}`;
                    const name = start.toolUse.name ?? "";
                    blockState.set(idx, { type: "tool_use", text: "", id, name, json: "", jsonBytes: 0 });
                    yield { type: "tool_call_delta", index: idx, id, name, argumentsDelta: "" };
                  } else {
                    blockState.set(idx, { type: "text", text: "", id: "", name: "", json: "", jsonBytes: 0 });
                  }
                } else if (eventType === "contentBlockDelta") {
                  const idx = Number(data["contentBlockIndex"] ?? 0);
                  let st = blockState.get(idx);
                  if (st === undefined) {
                    st = { type: "text", text: "", id: "", name: "", json: "", jsonBytes: 0 };
                    blockState.set(idx, st);
                  }
                  const delta = data["delta"] as Record<string, unknown> | undefined;
                  if (typeof delta?.["text"] === "string") {
                    st.text += delta["text"];
                    yield { type: "text_delta", delta: delta["text"] };
                  } else if (delta?.["reasoningContent"] !== undefined) {
                    const rc = delta["reasoningContent"] as {
                      text?: string;
                      signature?: string;
                      redactedContent?: string;
                    };
                    st.type = "thinking";
                    if (typeof rc.signature === "string" && rc.signature.length > 0) {
                      st.signature = rc.signature;
                    }
                    if (typeof rc.redactedContent === "string" && rc.redactedContent.length > 0) {
                      st.signature = rc.redactedContent;
                      st.redacted = true;
                    }
                    if (typeof rc.text === "string" && rc.text.length > 0) {
                      st.text += rc.text;
                      yield { type: "thinking_delta", delta: rc.text };
                    }
                  } else if (delta?.["toolUse"] !== undefined) {
                    const tu = delta["toolUse"] as { input?: string };
                    const frag = tu.input ?? "";
                    const fragBytes = Buffer.byteLength(frag, "utf8");
                    if (st.jsonBytes + fragBytes > 1_048_576) {
                      throw new InvalidProtocolResponseError(
                        `Bedrock toolUse "${st.name}" arguments exceeded 1048576 bytes`,
                        { providerId: context.providerId, stage: "stream_parse" },
                      );
                    }
                    st.json += frag;
                    st.jsonBytes += fragBytes;
                    yield {
                      type: "tool_call_delta",
                      index: idx,
                      id: st.id,
                      name: st.name,
                      argumentsDelta: frag,
                    };
                  }
                } else if (eventType === "contentBlockStop") {
                  const idx = Number(data["contentBlockIndex"] ?? 0);
                  const st = blockState.get(idx);
                  if (st?.type === "tool_use") {
                    const raw = st.json.trim().length === 0 ? "{}" : st.json;
                    let parsed: unknown;
                    try {
                      parsed = JSON.parse(raw);
                    } catch (cause) {
                      throw new InvalidProtocolResponseError(
                        `Bedrock toolUse "${st.name}" produced malformed JSON input`,
                        { providerId: context.providerId, stage: "stream_parse", cause },
                      );
                    }
                    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
                      throw new InvalidProtocolResponseError(
                        `Bedrock toolUse "${st.name}" input must be a JSON object`,
                        { providerId: context.providerId, stage: "stream_parse" },
                      );
                    }
                    yield {
                      type: "tool_call_complete",
                      index: idx,
                      call: {
                        id: st.id,
                        name: st.name,
                        arguments: parsed as Record<string, unknown>,
                        rawArguments: raw,
                      },
                    };
                  }
                } else if (eventType === "messageStop") {
                  sawMessageStop = true;
                  const sr = typeof data["stopReason"] === "string" ? data["stopReason"] : undefined;
                  const mapped = mapBedrockStopReason(sr);
                  if (mapped === "content_filter") {
                    throw new ContentFilterError(`Bedrock ConverseStream blocked output (${sr})`, {
                      providerId: context.providerId,
                      stage: "stream_parse",
                    });
                  }
                  finishReason = mapped;
                } else if (eventType === "metadata") {
                  const u = mapBedrockUsage(
                    data["usage"] as { inputTokens?: number; outputTokens?: number; totalTokens?: number } | undefined,
                  );
                  if (u !== undefined) {
                    latestUsage = u;
                    yield { type: "usage", usage: u };
                  }
                  const m = data["metrics"] as { latencyMs?: number } | undefined;
                  if (m?.latencyMs !== undefined) {
                    metricsLatencyMs = m.latencyMs;
                    yield { type: "metadata", data: { metrics: m } };
                  }
                }
              };

              for await (const chunk of streamHandle.stream) {
                for (const msg of decoder.push(chunk)) {
                  yield* handleMessage(msg.headers, msg.payload);
                }
              }
              decoder.finish();

              if (!sawMessageStop) {
                throw new InvalidProtocolResponseError(
                  "Bedrock ConverseStream ended abruptly before messageStop",
                  { providerId: context.providerId, stage: "stream_parse" },
                );
              }

              const parts: MessagePart[] = [];
              const toolCalls: ToolCall[] = [];
              let fullText = "";

              for (const [, st] of [...blockState.entries()].sort((a, b) => a[0] - b[0])) {
                if (st.type === "thinking" && (st.text.length > 0 || st.signature !== undefined)) {
                  parts.push({
                    type: "thinking",
                    text: st.text,
                    ...(st.signature === undefined ? {} : { signature: st.signature }),
                    ...(st.redacted === true ? { redacted: true } : {}),
                  });
                } else if (st.type === "text" && st.text.length > 0) {
                  fullText += st.text;
                  parts.push({ type: "text", text: st.text });
                } else if (st.type === "tool_use") {
                  const raw = st.json.trim().length === 0 ? "{}" : st.json;
                  let parsed: unknown;
                  try {
                    parsed = JSON.parse(raw);
                  } catch (cause) {
                    throw new InvalidProtocolResponseError(
                      `Bedrock toolUse "${st.name}" produced malformed JSON input`,
                      { providerId: context.providerId, stage: "stream_parse", cause },
                    );
                  }
                  const call: ToolCall = {
                    id: st.id,
                    name: st.name,
                    arguments: parsed as Record<string, unknown>,
                    rawArguments: raw,
                  };
                  toolCalls.push(call);
                  parts.push({ type: "tool_call", call });
                }
              }

              const finalFinish =
                finishReason === "unknown"
                  ? toolCalls.length > 0
                    ? "tool_calls"
                    : "stop"
                  : finishReason;

              const response: InferenceResponse = {
                providerId: context.providerId,
                modelId,
                ...(requestId === undefined ? {} : { requestId }),
                message: { role: "assistant", content: parts },
                text: fullText,
                toolCalls,
                finishReason: finalFinish,
                ...(latestUsage === undefined ? {} : { usage: latestUsage }),
                ...(metricsLatencyMs === undefined
                  ? {}
                  : { rawMetadata: { metrics: { latencyMs: metricsLatencyMs } } }),
              };

              settled = true;
              resolveResponse(response);
              yield { type: "done", finishReason: finalFinish, response };
            } catch (err) {
              const normalized = normalizeThrownBedrockError(err, secrets);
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
        },

        async discoverModels(): Promise<readonly ModelMetadata[]> {
          const controlUrl = options.controlBaseUrl ?? bedrockControlBaseUrl(region);
          const controlEndpoint =
            options.controlBaseUrl !== undefined || options.baseUrl === undefined
              ? await validateTrustedEndpoint(
                  {
                    baseUrl: controlUrl,
                    trustKind: runtimeEndpoint.trustKind,
                    ...(runtimeEndpoint.trustKind === "explicit_local_http"
                      ? { allowInsecureLocalHttp: true }
                      : {}),
                  },
                  context.providerId,
                )
              : runtimeEndpoint;

          const { headers, secrets } = await resolveSignedHeaders({
            endpoint: controlEndpoint,
            service: "bedrock",
            method: "GET",
            path: "/foundation-models",
            operation: "discover_models",
          });
          try {
            const res = await context.http.requestJson<{
              modelSummaries?: readonly BedrockFoundationModelWire[];
            }>({
              providerId: context.providerId,
              endpoint: controlEndpoint,
              method: "GET",
              path: "/foundation-models",
              headers,
              extraSecrets: secrets,
              ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
            });
            return (res.data.modelSummaries ?? []).map((m) =>
              toBedrockModelMetadata(m, controlEndpoint.origin),
            );
          } catch (err) {
            throw normalizeThrownBedrockError(err, secrets);
          }
        },
      };
    },
  };
}

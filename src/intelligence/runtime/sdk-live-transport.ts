import type { LiveServerMessage, Modality, Part } from "@google/genai";
import type { AIClient } from "@aelvo/sdk";
import type {
  RealtimeInboundEvent,
  RealtimeSessionBoundary,
  RealtimeSessionConfig,
  ToolDefinition,
} from "@aelvo/sdk/contracts";
import type {
  LiveTransport,
  LiveTransportConnectRequest,
  LiveTransportConnection,
} from "../providers/google/live/transport.js";

function toSdkModalities(modalities: readonly Modality[] | undefined): ("TEXT" | "AUDIO")[] | undefined {
  if (!modalities || modalities.length === 0) return undefined;
  return modalities
    .map((m) => String(m).toUpperCase())
    .filter((m): m is "TEXT" | "AUDIO" => m === "TEXT" || m === "AUDIO");
}

function toRealtimeTools(config: LiveTransportConnectRequest["config"]): ToolDefinition[] | undefined {
  const decls =
    config.tools?.flatMap((t) =>
      "functionDeclarations" in t && Array.isArray(t.functionDeclarations) ? t.functionDeclarations : [],
    ) ?? [];
  if (decls.length === 0) return undefined;
  return decls
    .filter((d): d is NonNullable<typeof d> & { name: string } => typeof d.name === "string")
    .map((d) => ({
      name: d.name,
      description: d.description ?? d.name,
      parameters: (d.parametersJsonSchema ?? d.parameters ?? { type: "object", properties: {} }) as Record<string, unknown>,
    }));
}

function extractSystemText(config: LiveTransportConnectRequest["config"]): string | undefined {
  const si = config.systemInstruction;
  if (typeof si === "string") return si;
  if (si && typeof si === "object" && "parts" in si && Array.isArray(si.parts)) {
    const joined = si.parts
      .map((p) => (p && typeof p === "object" && "text" in p && typeof p.text === "string" ? p.text : ""))
      .filter(Boolean)
      .join("\n");
    return joined.length > 0 ? joined : undefined;
  }
  return undefined;
}

function toLiveServerMessage(evt: RealtimeInboundEvent): LiveServerMessage | undefined {
  switch (evt.type) {
    case "ready":
      return { setupComplete: { sessionId: evt.sessionId } } as unknown as LiveServerMessage;
    case "text_delta":
      return {
        serverContent: {
          modelTurn: {
            parts: [{ text: evt.delta, ...(evt.thought ? { thought: true } : {}) } as Part],
          },
        },
      } as unknown as LiveServerMessage;
    case "audio_chunk":
      return {
        serverContent: {
          modelTurn: {
            parts: [
              {
                inlineData: {
                  mimeType: evt.mimeType,
                  data: Buffer.from(evt.data).toString("base64"),
                },
              } as Part,
            ],
          },
        },
      } as unknown as LiveServerMessage;
    case "input_transcription":
      return {
        serverContent: {
          inputTranscription: { text: evt.text, finished: evt.final },
        },
      } as unknown as LiveServerMessage;
    case "output_transcription":
      return {
        serverContent: {
          outputTranscription: { text: evt.text, finished: evt.final },
        },
      } as unknown as LiveServerMessage;
    case "tool_calls":
      return {
        toolCall: {
          functionCalls: evt.calls.map((c) => ({
            id: c.id,
            name: c.name,
            args: c.arguments,
            ...(typeof c.providerMetadata?.["thoughtSignature"] === "string"
              ? { thoughtSignature: c.providerMetadata["thoughtSignature"] }
              : {}),
          })),
        },
      } as unknown as LiveServerMessage;
    case "tool_call_cancellation":
      return { toolCallCancellation: { ids: [...evt.callIds] } } as unknown as LiveServerMessage;
    case "interrupted":
      return { serverContent: { interrupted: true } } as unknown as LiveServerMessage;
    case "turn_complete":
    case "response_done":
      return {
        serverContent: {
          turnComplete: true,
          generationComplete: true,
        },
      } as unknown as LiveServerMessage;
    case "usage":
      return {
        usageMetadata: {
          ...(evt.usage.inputTokens === undefined ? {} : { promptTokenCount: evt.usage.inputTokens }),
          ...(evt.usage.outputTokens === undefined ? {} : { responseTokenCount: evt.usage.outputTokens }),
          ...(evt.usage.totalTokens === undefined ? {} : { totalTokenCount: evt.usage.totalTokens }),
        },
      } as unknown as LiveServerMessage;
    case "resumption_update":
      return {
        sessionResumptionUpdate: {
          resumable: evt.resumable,
        },
      } as unknown as LiveServerMessage;
    case "go_away":
      return {
        goAway: {
          ...(evt.timeLeftMs === undefined ? {} : { timeLeft: `${Math.ceil(evt.timeLeftMs / 1000)}s` }),
        },
      } as unknown as LiveServerMessage;
    default:
      return undefined;
  }
}

/**
 * `LiveTransport` implementation backed by `@aelvo/sdk`'s `connectRealtime()`,
 * preserving AELVO's `LiveSessionManager`, `GoogleLiveSession`,
 * `LiveToolDispatcher`, governance, approvals, and generation fencing.
 */
export class SdkLiveTransport implements LiveTransport {
  constructor(
    private readonly getClient: () => AIClient,
    private readonly providerId = "google",
  ) {}

  async connect(request: LiveTransportConnectRequest): Promise<LiveTransportConnection> {
    const modalities = toSdkModalities(request.config.responseModalities);
    const tools = toRealtimeTools(request.config);
    const systemInstruction = extractSystemText(request.config);
    const voiceName = request.config.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName;
    const compression = request.config.contextWindowCompression?.slidingWindow;
    const resumption = request.config.sessionResumption;

    const sdkConfig: RealtimeSessionConfig = {
      provider: this.providerId,
      model: request.model,
      ...(modalities === undefined ? {} : { responseModalities: modalities }),
      ...(systemInstruction === undefined ? {} : { systemInstruction }),
      ...(tools === undefined ? {} : { tools }),
      ...(voiceName === undefined ? {} : { speech: { voiceName } }),
      ...(request.config.temperature === undefined ? {} : { temperature: request.config.temperature }),
      ...(request.config.maxOutputTokens === undefined ? {} : { maxOutputTokens: request.config.maxOutputTokens }),
      ...(resumption !== undefined ? { sessionResumption: true } : {}),
      ...(compression !== undefined
        ? {
            contextCompression: {
              ...(compression.targetTokens === undefined ? {} : { targetTokens: Number(compression.targetTokens) }),
            },
          }
        : {}),
      ...(request.config.inputAudioTranscription || request.config.outputAudioTranscription
        ? {
            transcription: {
              input: Boolean(request.config.inputAudioTranscription),
              output: Boolean(request.config.outputAudioTranscription),
            },
          }
        : {}),
    };

    const session: RealtimeSessionBoundary = await this.getClient().connectRealtime(sdkConfig);
    request.callbacks.onOpen?.();

    let closed = false;
    void (async () => {
      try {
        for await (const evt of session.events()) {
          if (closed) break;
          if (evt.type === "error") {
            request.callbacks.onError(evt.error);
            continue;
          }
          if (evt.type === "closed") {
            if (!closed) {
              closed = true;
              request.callbacks.onClose?.(evt.code, evt.reason);
            }
            break;
          }
          const mapped = toLiveServerMessage(evt);
          if (mapped !== undefined) {
            request.callbacks.onMessage(mapped);
          }
        }
      } catch (error) {
        if (!closed) {
          request.callbacks.onError(error instanceof Error ? error : new Error(String(error)));
        }
      }
    })();

    return {
      sendClientContent(params): void {
        if (closed) return;
        const turns = Array.isArray(params.turns) ? params.turns : params.turns ? [params.turns] : [];
        const parts: unknown[] = [];
        for (const t of turns) {
          if (typeof t === "string") {
            parts.push(t);
          } else if (t && typeof t === "object" && "parts" in t && Array.isArray(t.parts)) {
            parts.push(...t.parts);
          } else {
            parts.push(t);
          }
        }
        const text = parts
          .map((p) =>
            typeof p === "string"
              ? p
              : p && typeof p === "object" && "text" in p && typeof (p as { text?: unknown }).text === "string"
                ? (p as { text: string }).text
                : "",
          )
          .filter(Boolean)
          .join("\n");
        if (text.length > 0) {
          void session.sendText(text, params.turnComplete ?? true).catch((err) => {
            request.callbacks.onError(err instanceof Error ? err : new Error(String(err)));
          });
        }
      },
      sendRealtimeInput(params): void {
        if (closed) return;
        if (params.audio?.data) {
          const buf = Buffer.from(params.audio.data, "base64");
          void session
            .sendAudio(new Uint8Array(buf), params.audio.mimeType ?? "audio/pcm;rate=16000")
            .catch((err) => request.callbacks.onError(err instanceof Error ? err : new Error(String(err))));
        }
        if (params.media && !Array.isArray(params.media) && params.media.data) {
          const buf = Buffer.from(params.media.data, "base64");
          void session
            .sendAudio(new Uint8Array(buf), params.media.mimeType ?? "audio/pcm;rate=16000")
            .catch((err) => request.callbacks.onError(err instanceof Error ? err : new Error(String(err))));
        }
        if (params.text) {
          void session
            .sendRealtimeText(params.text)
            .catch((err) => request.callbacks.onError(err instanceof Error ? err : new Error(String(err))));
        }
        if (params.activityStart !== undefined) {
          void session.sendActivityStart().catch(() => {});
        }
        if (params.activityEnd !== undefined) {
          void session.sendActivityEnd().catch(() => {});
        }
        if (params.audioStreamEnd) {
          void session.sendAudioStreamEnd().catch(() => {});
        }
      },
      sendToolResponse(params): void {
        if (closed) return;
        const rawResponses = Array.isArray(params.functionResponses)
          ? params.functionResponses
          : params.functionResponses
            ? [params.functionResponses]
            : [];
        const list = rawResponses.map((fr) => ({
          id: fr.id ?? "",
          name: fr.name ?? "",
          response: (fr.response ?? {}) as Record<string, unknown>,
        }));
        void session.sendToolResponses(list).catch((err) => {
          request.callbacks.onError(err instanceof Error ? err : new Error(String(err)));
        });
      },
      interrupt(): void {
        if (closed) return;
        void session.interrupt().catch(() => {});
      },
      close(): void {
        if (closed) return;
        closed = true;
        void session.close().catch(() => {});
      },
    };
  }
}

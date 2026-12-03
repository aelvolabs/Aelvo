import type {
  RealtimeInboundEvent,
  RealtimeSessionConfig,
  RealtimeToolResponse,
} from "../../../contracts/realtime.js";
import type { ToolCall } from "../../../contracts/messages.js";
import { InvalidProtocolResponseError } from "../../../errors/sdk-error.js";
import {
  audioFormatForOutput,
  decodePcmBase64,
  encodePcmBase64,
  parseProtobufDurationMs,
} from "../../../realtime/media.js";
import type { RealtimeDecodedMessage } from "../../../realtime/session.js";
import { normalizeGoogleApiError } from "../errors.js";
import { normalizeGeminiModelId, type GeminiErrorPayload, type GeminiPart } from "../protocol.js";
import { toGeminiFunctionDeclarations } from "../schema.js";

export const GEMINI_LIVE_DEFAULT_WS_ORIGIN = "wss://generativelanguage.googleapis.com";

export interface GeminiLiveServerMessage {
  readonly setupComplete?: { readonly sessionId?: string };
  readonly serverContent?: {
    readonly modelTurn?: { readonly parts?: readonly GeminiPart[] };
    readonly inputTranscription?: { readonly text?: string; readonly finished?: boolean };
    readonly outputTranscription?: { readonly text?: string; readonly finished?: boolean };
    readonly interrupted?: boolean;
    readonly generationComplete?: boolean;
    readonly turnComplete?: boolean;
    readonly turnCompleteReason?: string;
  };
  readonly toolCall?: {
    readonly functionCalls?: ReadonlyArray<{
      readonly id?: string;
      readonly name?: string;
      readonly args?: Record<string, unknown>;
    }>;
  };
  readonly toolCallCancellation?: {
    readonly ids?: readonly string[];
  };
  readonly usageMetadata?: {
    readonly promptTokenCount?: number;
    readonly responseTokenCount?: number;
    readonly candidatesTokenCount?: number;
    readonly totalTokenCount?: number;
    readonly cachedContentTokenCount?: number;
    readonly thoughtsTokenCount?: number;
  };
  readonly goAway?: {
    readonly timeLeft?: string;
  };
  readonly sessionResumptionUpdate?: {
    readonly resumable?: boolean;
    readonly newHandle?: string;
  };
  readonly error?: GeminiErrorPayload["error"];
}

export function buildGeminiLiveWsUrl(params: {
  readonly baseUrl?: string;
  readonly apiVersion?: "v1beta" | "v1alpha";
  readonly apiKey?: string;
}): URL {
  const isEphemeral = params.apiKey?.startsWith("auth_tokens/") ?? false;
  const apiVersion = params.apiVersion ?? (isEphemeral ? "v1alpha" : "v1beta");
  const method = isEphemeral ? "BidiGenerateContentConstrained" : "BidiGenerateContent";
  const keyParam = isEphemeral ? "access_token" : "key";

  const base = params.baseUrl ?? GEMINI_LIVE_DEFAULT_WS_ORIGIN;
  const parsed = new URL(base);
  if (parsed.protocol === "https:") parsed.protocol = "wss:";
  else if (parsed.protocol === "http:") parsed.protocol = "ws:";

  const basePath = parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = `${basePath}/ws/google.ai.generativelanguage.${apiVersion}.GenerativeService.${method}`;
  if (params.apiKey !== undefined) {
    parsed.searchParams.set(keyParam, params.apiKey);
  }
  return parsed;
}

function mapThinkingLevel(
  effort: "minimal" | "low" | "medium" | "high" | undefined,
): "MINIMAL" | "LOW" | "MEDIUM" | "HIGH" | undefined {
  switch (effort) {
    case undefined:
      return undefined;
    case "minimal":
      return "MINIMAL";
    case "low":
      return "LOW";
    case "medium":
      return "MEDIUM";
    case "high":
      return "HIGH";
  }
}

function mapSensitivity(
  value: "low" | "high" | "unspecified" | undefined,
  kind: "start" | "end",
): string | undefined {
  if (value === undefined) return undefined;
  const prefix = kind === "start" ? "START_SENSITIVITY_" : "END_SENSITIVITY_";
  if (value === "low") return `${prefix}LOW`;
  if (value === "high") return `${prefix}HIGH`;
  return `${prefix}UNSPECIFIED`;
}

export function buildGeminiLiveSetupMessage(
  config: RealtimeSessionConfig,
  resumptionHandle?: string,
): Record<string, unknown> {
  const modelId = normalizeGeminiModelId(config.model);
  const modalities = (config.responseModalities ?? ["AUDIO"]).map((m) => m.toUpperCase());

  const generationConfig: Record<string, unknown> = {
    responseModalities: modalities,
  };
  if (config.temperature !== undefined) generationConfig["temperature"] = config.temperature;
  if (config.topP !== undefined) generationConfig["topP"] = config.topP;
  if (config.topK !== undefined) generationConfig["topK"] = config.topK;
  if (config.maxOutputTokens !== undefined) generationConfig["maxOutputTokens"] = config.maxOutputTokens;
  if (config.seed !== undefined) generationConfig["seed"] = config.seed;

  if (config.speech !== undefined) {
    generationConfig["speechConfig"] = {
      ...(config.speech.languageCode === undefined ? {} : { languageCode: config.speech.languageCode }),
      ...(config.speech.voiceName === undefined
        ? {}
        : { voiceConfig: { prebuiltVoiceConfig: { voiceName: config.speech.voiceName } } }),
    };
  }

  if (config.reasoning !== undefined) {
    const level = mapThinkingLevel(config.reasoning.effort);
    const tc: Record<string, unknown> = {
      ...(config.reasoning.budgetTokens === undefined ? {} : { thinkingBudget: config.reasoning.budgetTokens }),
      ...(level === undefined ? {} : { thinkingLevel: level }),
      ...(config.reasoning.includeThoughts === undefined
        ? {}
        : { includeThoughts: config.reasoning.includeThoughts }),
    };
    if (Object.keys(tc).length > 0) {
      generationConfig["thinkingConfig"] = tc;
    }
  }

  const setup: Record<string, unknown> = {
    model: `models/${modelId}`,
    generationConfig,
  };

  if (config.systemInstruction !== undefined && config.systemInstruction.trim().length > 0) {
    setup["systemInstruction"] = {
      role: "user",
      parts: [{ text: config.systemInstruction }],
    };
  }

  if (config.tools !== undefined && config.tools.length > 0) {
    setup["tools"] = [{ functionDeclarations: toGeminiFunctionDeclarations(config.tools) }];
  }

  if (config.transcription?.input === true) {
    setup["inputAudioTranscription"] = {
      ...(config.transcription.inputLanguageCodes === undefined
        ? {}
        : { languageCodes: [...config.transcription.inputLanguageCodes] }),
    };
  }

  if (config.transcription?.output === true) {
    setup["outputAudioTranscription"] = {
      ...(config.transcription.outputLanguageCodes === undefined
        ? {}
        : { languageCodes: [...config.transcription.outputLanguageCodes] }),
    };
  }

  if (config.sessionResumption === true) {
    setup["sessionResumption"] = resumptionHandle === undefined ? {} : { handle: resumptionHandle };
  }

  if (config.contextCompression !== undefined) {
    const { triggerTokens, targetTokens } = config.contextCompression;
    setup["contextWindowCompression"] = {
      ...(triggerTokens === undefined ? {} : { triggerTokens: String(triggerTokens) }),
      slidingWindow: {
        ...(targetTokens === undefined ? {} : { targetTokens: String(targetTokens) }),
      },
    };
  }

  if (config.vad !== undefined) {
    const aad: Record<string, unknown> = {
      disabled: config.vad.mode === "manual",
    };
    const startSens = mapSensitivity(config.vad.startOfSpeechSensitivity, "start");
    const endSens = mapSensitivity(config.vad.endOfSpeechSensitivity, "end");
    if (startSens !== undefined) aad["startOfSpeechSensitivity"] = startSens;
    if (endSens !== undefined) aad["endOfSpeechSensitivity"] = endSens;
    if (config.vad.prefixPaddingMs !== undefined) aad["prefixPaddingMs"] = config.vad.prefixPaddingMs;
    if (config.vad.silenceDurationMs !== undefined) aad["silenceDurationMs"] = config.vad.silenceDurationMs;

    setup["realtimeInputConfig"] = {
      automaticActivityDetection: aad,
      ...(config.vad.activityHandling === undefined
        ? {}
        : {
            activityHandling:
              config.vad.activityHandling === "no_interrupt"
                ? "NO_INTERRUPTION"
                : "START_OF_ACTIVITY_INTERRUPTS",
          }),
    };
  }

  return { setup };
}

export function encodeGeminiClientText(text: string, turnComplete: boolean): string {
  return JSON.stringify({
    clientContent: {
      turns: [{ role: "user", parts: [{ text }] }],
      turnComplete,
    },
  });
}

export function encodeGeminiRealtimeText(text: string): string {
  return JSON.stringify({
    realtimeInput: { text },
  });
}

export function encodeGeminiRealtimeAudio(chunk: Uint8Array, mimeType: string): string {
  return JSON.stringify({
    realtimeInput: {
      audio: {
        mimeType,
        data: encodePcmBase64(chunk),
      },
    },
  });
}

export function encodeGeminiActivityStart(): string {
  return JSON.stringify({ realtimeInput: { activityStart: {} } });
}

export function encodeGeminiActivityEnd(): string {
  return JSON.stringify({ realtimeInput: { activityEnd: {} } });
}

export function encodeGeminiAudioStreamEnd(): string {
  return JSON.stringify({ realtimeInput: { audioStreamEnd: true } });
}

export function encodeGeminiToolResponses(responses: readonly RealtimeToolResponse[]): string {
  return JSON.stringify({
    toolResponse: {
      functionResponses: responses.map((r) => ({
        id: r.id,
        name: r.name,
        response: r.response,
      })),
    },
  });
}

function normalizeToolCall(
  raw: {
    readonly id?: unknown;
    readonly name?: unknown;
    readonly args?: unknown;
  },
  thoughtSignature: string | undefined,
  syntheticCounter: { value: number },
): ToolCall {
  if (typeof raw.name !== "string" || raw.name.trim().length === 0) {
    throw new InvalidProtocolResponseError("Gemini Live functionCall has no name", {
      providerId: "google",
      stage: "stream_parse",
    });
  }
  if (
    raw.args !== undefined &&
    (raw.args === null || typeof raw.args !== "object" || Array.isArray(raw.args))
  ) {
    throw new InvalidProtocolResponseError(
      `Gemini Live functionCall "${raw.name}" has non-object arguments`,
      { providerId: "google", stage: "stream_parse" },
    );
  }
  const hasRealId = typeof raw.id === "string" && raw.id.length > 0;
  const id = hasRealId ? (raw.id as string) : `live_call_${++syntheticCounter.value}`;
  const providerMetadata: Record<string, unknown> = {};
  if (!hasRealId) providerMetadata["syntheticId"] = true;
  if (thoughtSignature !== undefined) providerMetadata["thoughtSignature"] = thoughtSignature;

  return {
    id,
    name: raw.name,
    arguments: (raw.args as Record<string, unknown> | undefined) ?? {},
    ...(Object.keys(providerMetadata).length === 0 ? {} : { providerMetadata }),
  };
}

/**
 * Normalizes a Gemini Live server message without mutually exclusive branches,
 * preserving every meaningful field present on the message.
 */
export function normalizeGeminiLiveServerMessage(
  rawText: string,
  context: { readonly generationId: string },
  extraSecrets: readonly string[] = [],
): RealtimeDecodedMessage {
  let msg: GeminiLiveServerMessage;
  try {
    msg = JSON.parse(rawText) as GeminiLiveServerMessage;
  } catch (cause) {
    throw new InvalidProtocolResponseError(
      `Invalid JSON in Gemini Live server frame: ${cause instanceof Error ? cause.message : String(cause)}`,
      { providerId: "google", stage: "stream_parse", cause },
    );
  }

  if (msg === null || typeof msg !== "object") {
    throw new InvalidProtocolResponseError("Gemini Live server frame is not a JSON object", {
      providerId: "google",
      stage: "stream_parse",
    });
  }

  if (msg.error !== undefined) {
    throw normalizeGoogleApiError({
      status: msg.error.code ?? 502,
      rawBody: rawText,
      stage: "stream_parse",
      extraSecrets,
    });
  }

  const events: RealtimeInboundEvent[] = [];
  const calls: ToolCall[] = [];
  const syntheticCounter = { value: 0 };

  if (msg.setupComplete !== undefined) {
    events.push({
      type: "ready",
      ...(msg.setupComplete.sessionId === undefined ? {} : { sessionId: msg.setupComplete.sessionId }),
      connectionGeneration: 0,
      resumed: false,
      continuity: "original",
    });
  }

  const content = msg.serverContent;
  if (content !== undefined) {
    const parts = content.modelTurn?.parts ?? [];
    for (const part of parts) {
      const partRecord = part as GeminiPart & {
        readonly executableCode?: unknown;
        readonly codeExecutionResult?: unknown;
      };
      if (partRecord.executableCode !== undefined || partRecord.codeExecutionResult !== undefined) {
        throw new InvalidProtocolResponseError(
          "Gemini Live returned executable code output, which is unsupported",
          { providerId: "google", stage: "stream_parse" },
        );
      }
      if (typeof part.text === "string" && part.text.length > 0) {
        events.push({
          type: "text_delta",
          delta: part.text,
          generationId: context.generationId,
          ...(part.thought === true ? { thought: true } : {}),
        });
      }
      if (part.inlineData !== undefined) {
        const mime = part.inlineData.mimeType ?? "audio/pcm;rate=24000";
        if (!/^audio\//i.test(mime)) {
          throw new InvalidProtocolResponseError(
            `Unsupported Gemini Live output media MIME type "${mime}"`,
            { providerId: "google", stage: "stream_parse" },
          );
        }
        const format = audioFormatForOutput(mime, "google");
        const data = decodePcmBase64(part.inlineData.data, "google");
        events.push({
          type: "audio_chunk",
          data,
          mimeType: format.mimeType,
          format,
          generationId: context.generationId,
        });
      }
      if (part.functionCall !== undefined) {
        calls.push(normalizeToolCall(part.functionCall, part.thoughtSignature, syntheticCounter));
      }
    }

    if (content.inputTranscription !== undefined) {
      const text = content.inputTranscription.text ?? "";
      if (text.length > 0 || content.inputTranscription.finished === true) {
        events.push({
          type: "input_transcription",
          text,
          final: content.inputTranscription.finished === true,
          generationId: context.generationId,
        });
      }
    }

    if (content.outputTranscription !== undefined) {
      const text = content.outputTranscription.text ?? "";
      if (text.length > 0 || content.outputTranscription.finished === true) {
        events.push({
          type: "output_transcription",
          text,
          final: content.outputTranscription.finished === true,
          generationId: context.generationId,
        });
      }
    }

    if (content.interrupted === true) {
      events.push({
        type: "interrupted",
        generationId: context.generationId,
        providerNotified: true,
        clearedOutputChunks: 0,
      });
    }

    if (content.generationComplete === true) {
      events.push({
        type: "generation_complete",
        generationId: context.generationId,
      });
    }

    if (content.turnComplete === true) {
      events.push({
        type: "turn_complete",
        generationId: context.generationId,
        ...(content.turnCompleteReason === undefined ? {} : { reason: String(content.turnCompleteReason) }),
      });
    }
  }

  for (const fc of msg.toolCall?.functionCalls ?? []) {
    calls.push(normalizeToolCall(fc, undefined, syntheticCounter));
  }

  if (calls.length > 0) {
    const seen = new Set<string>();
    const unique = calls.filter((c) => {
      const key = `${c.id}\0${c.name}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    events.push({
      type: "tool_calls",
      calls: unique,
      generationId: context.generationId,
    });
  }

  const cancelledIds = msg.toolCallCancellation?.ids?.filter(
    (id): id is string => typeof id === "string" && id.length > 0,
  );
  if (cancelledIds !== undefined && cancelledIds.length > 0) {
    events.push({
      type: "tool_call_cancellation",
      callIds: [...new Set(cancelledIds)],
    });
  }

  if (msg.usageMetadata !== undefined) {
    const u = msg.usageMetadata;
    const out = u.responseTokenCount ?? u.candidatesTokenCount;
    events.push({
      type: "usage",
      usage: {
        ...(u.promptTokenCount === undefined ? {} : { inputTokens: u.promptTokenCount }),
        ...(out === undefined ? {} : { outputTokens: out }),
        ...(u.totalTokenCount === undefined ? {} : { totalTokens: u.totalTokenCount }),
        ...(u.thoughtsTokenCount === undefined ? {} : { reasoningTokens: u.thoughtsTokenCount }),
        ...(u.cachedContentTokenCount === undefined ? {} : { cachedInputTokens: u.cachedContentTokenCount }),
      },
    });
  }

  if (msg.goAway !== undefined) {
    const timeLeftMs = parseProtobufDurationMs(msg.goAway.timeLeft);
    events.push({
      type: "go_away",
      ...(timeLeftMs === undefined ? {} : { timeLeftMs }),
    });
  }

  let privateResumptionHandle: string | undefined;
  if (msg.sessionResumptionUpdate !== undefined) {
    const resumable = msg.sessionResumptionUpdate.resumable === true;
    const handle = msg.sessionResumptionUpdate.newHandle;
    const hasHandle = typeof handle === "string" && handle.length > 0 && handle.length <= 16_384;
    if (resumable && hasHandle) {
      privateResumptionHandle = handle;
    }
    events.push({
      type: "resumption_update",
      resumable,
      hasHandle,
    });
  }

  return {
    events,
    ...(privateResumptionHandle === undefined ? {} : { privateResumptionHandle }),
  };
}

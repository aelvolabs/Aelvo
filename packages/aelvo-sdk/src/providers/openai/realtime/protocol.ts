import type {
  RealtimeAudioFormat,
  RealtimeInboundEvent,
  RealtimeSessionConfig,
  RealtimeToolResponse,
} from "../../../contracts/realtime.js";
import type { UsageMetadata } from "../../../contracts/inference.js";
import type { ToolCall } from "../../../contracts/messages.js";
import {
  AelvoSdkError,
  AuthenticationError,
  ConnectionError,
  InvalidConfigError,
  InvalidProtocolResponseError,
  InvalidRequestError,
  RateLimitError,
  ResourceExhaustedError,
} from "../../../errors/sdk-error.js";
import { isLoopbackHostname } from "../../../transport/endpoint.js";
import {
  computeOpenAIAudioDurationMs,
  decodeOpenAIRealtimeAudioBase64,
  encodeOpenAIRealtimeAudioBase64,
  formatFromOpenAIWire,
  toOpenAIBetaAudioFormat,
  toOpenAIGaAudioFormat,
} from "./audio.js";

export const OPENAI_REALTIME_DEFAULT_WS_ORIGIN = "wss://api.openai.com";
export const OPENAI_REALTIME_DEFAULT_WS_PATH = "/v1/realtime";
export const MAX_REALTIME_TOOL_ARGUMENTS_BYTES = 1_048_576;

export type OpenAIRealtimeProtocolVersion = "ga" | "beta";

export interface OpenAIRealtimeProtocolState {
  readyEmitted: boolean;
  outputAudioFormat: RealtimeAudioFormat;
  readonly pendingToolArgs: Map<string, { name?: string; callId: string; chunks: string[]; totalBytes: number }>;
  readonly emittedToolCallIds: Set<string>;
}

export function createOpenAIRealtimeProtocolState(initialOutputMime?: string): OpenAIRealtimeProtocolState {
  return {
    readyEmitted: false,
    outputAudioFormat: formatFromOpenAIWire(
      initialOutputMime !== undefined ? toOpenAIGaAudioFormat(initialOutputMime) : undefined,
    ),
    pendingToolArgs: new Map(),
    emittedToolCallIds: new Set(),
  };
}

export function buildOpenAIRealtimeWsUrl(params: {
  readonly baseUrl?: string;
  readonly path?: string;
  readonly model: string;
  readonly allowInsecureLocalWs?: boolean;
  readonly providerId?: string;
}): URL {
  const providerId = params.providerId ?? "openai";
  const rawBase = params.baseUrl ?? OPENAI_REALTIME_DEFAULT_WS_ORIGIN;
  let url: URL;
  try {
    url = new URL(rawBase);
  } catch (cause) {
    throw new InvalidConfigError(`Invalid OpenAI Realtime WebSocket URL "${rawBase}"`, {
      providerId,
      cause,
    });
  }

  if (url.protocol === "https:") {
    url.protocol = "wss:";
  } else if (url.protocol === "http:") {
    url.protocol = "ws:";
  }

  const isLocal = isLoopbackHostname(url.hostname) || params.allowInsecureLocalWs === true;
  if (url.protocol === "ws:" && !isLocal) {
    throw new InvalidConfigError("OpenAI Realtime WebSocket requires wss:// for non-local endpoints", {
      providerId,
    });
  }
  if (url.protocol !== "wss:" && url.protocol !== "ws:") {
    throw new InvalidConfigError(`Unsupported WebSocket protocol "${url.protocol}"`, { providerId });
  }

  const customPath = params.path ?? (url.pathname === "/" || url.pathname.length === 0 ? OPENAI_REALTIME_DEFAULT_WS_PATH : url.pathname);
  url.pathname = customPath;
  url.searchParams.set("model", params.model);
  return url;
}

function buildTurnDetection(config: RealtimeSessionConfig): Record<string, unknown> | null | undefined {
  const vad = config.vad;
  if (vad === undefined) return undefined;
  if (vad.mode === "manual") return null;

  const vadType = vad.type ?? "server_vad";
  if (vadType === "semantic_vad") {
    return {
      type: "semantic_vad",
      ...(vad.eagerness === undefined ? {} : { eagerness: vad.eagerness }),
      ...(vad.createResponse === undefined ? {} : { create_response: vad.createResponse }),
      ...(vad.interruptResponse === undefined ? {} : { interrupt_response: vad.interruptResponse }),
    };
  }
  return {
    type: "server_vad",
    ...(vad.threshold === undefined ? {} : { threshold: vad.threshold }),
    ...(vad.prefixPaddingMs === undefined ? {} : { prefix_padding_ms: vad.prefixPaddingMs }),
    ...(vad.silenceDurationMs === undefined ? {} : { silence_duration_ms: vad.silenceDurationMs }),
    ...(vad.createResponse === undefined ? {} : { create_response: vad.createResponse }),
    ...(vad.interruptResponse === undefined ? {} : { interrupt_response: vad.interruptResponse }),
  };
}

function buildTools(config: RealtimeSessionConfig): readonly Record<string, unknown>[] | undefined {
  if (config.tools === undefined || config.tools.length === 0) return undefined;
  return config.tools.map((tool) => ({
    type: "function",
    name: tool.name,
    ...(tool.description === undefined ? {} : { description: tool.description }),
    ...(tool.parameters === undefined ? {} : { parameters: tool.parameters }),
  }));
}

export function buildOpenAIRealtimeSessionUpdate(
  config: Partial<RealtimeSessionConfig>,
  protocolVersion: OpenAIRealtimeProtocolVersion = "ga",
  providerId = "openai",
): Record<string, unknown> {
  const modalities = config.responseModalities?.map((m) => m.toLowerCase());
  const turnDetection = buildTurnDetection(config as RealtimeSessionConfig);
  const tools = buildTools(config as RealtimeSessionConfig);

  if (protocolVersion === "beta") {
    const session: Record<string, unknown> = {};
    if (modalities !== undefined) session["modalities"] = modalities;
    if (config.systemInstruction !== undefined) session["instructions"] = config.systemInstruction;
    if (config.speech?.voiceName !== undefined) session["voice"] = config.speech.voiceName;
    if (config.speech?.inputAudioMimeType !== undefined) {
      session["input_audio_format"] = toOpenAIBetaAudioFormat(config.speech.inputAudioMimeType, providerId);
    }
    if (config.speech?.outputAudioMimeType !== undefined) {
      session["output_audio_format"] = toOpenAIBetaAudioFormat(config.speech.outputAudioMimeType, providerId);
    }
    if (config.transcription?.input === true) {
      session["input_audio_transcription"] = {
        model: config.transcription.model ?? "gpt-4o-transcribe",
        ...(config.transcription.inputLanguageCodes?.[0] === undefined
          ? {}
          : { language: config.transcription.inputLanguageCodes[0] }),
      };
    } else if (config.transcription?.input === false) {
      session["input_audio_transcription"] = null;
    }
    if (turnDetection !== undefined) session["turn_detection"] = turnDetection;
    if (tools !== undefined) session["tools"] = tools;
    if (config.temperature !== undefined) session["temperature"] = config.temperature;
    if (config.maxOutputTokens !== undefined) session["max_response_output_tokens"] = config.maxOutputTokens;
    return { type: "session.update", session };
  }

  // GA wire protocol
  const audioInput: Record<string, unknown> = {};
  if (config.speech?.inputAudioMimeType !== undefined) {
    audioInput["format"] = toOpenAIGaAudioFormat(config.speech.inputAudioMimeType, providerId);
  }
  if (turnDetection !== undefined) {
    audioInput["turn_detection"] = turnDetection;
  }
  if (config.transcription?.input === true) {
    audioInput["transcription"] = {
      model: config.transcription.model ?? "gpt-4o-transcribe",
      ...(config.transcription.inputLanguageCodes?.[0] === undefined
        ? {}
        : { language: config.transcription.inputLanguageCodes[0] }),
    };
  } else if (config.transcription?.input === false) {
    audioInput["transcription"] = null;
  }

  const audioOutput: Record<string, unknown> = {};
  if (config.speech?.outputAudioMimeType !== undefined) {
    audioOutput["format"] = toOpenAIGaAudioFormat(config.speech.outputAudioMimeType, providerId);
  }
  if (config.speech?.voiceName !== undefined) {
    audioOutput["voice"] = config.speech.voiceName;
  }
  if (config.speech?.speed !== undefined) {
    audioOutput["speed"] = config.speech.speed;
  }

  const session: Record<string, unknown> = { type: "realtime" };
  if (modalities !== undefined) session["output_modalities"] = modalities;
  if (config.systemInstruction !== undefined) session["instructions"] = config.systemInstruction;
  if (Object.keys(audioInput).length > 0 || Object.keys(audioOutput).length > 0) {
    session["audio"] = {
      ...(Object.keys(audioInput).length > 0 ? { input: audioInput } : {}),
      ...(Object.keys(audioOutput).length > 0 ? { output: audioOutput } : {}),
    };
  }
  if (tools !== undefined) session["tools"] = tools;
  if (config.temperature !== undefined) session["temperature"] = config.temperature;
  if (config.maxOutputTokens !== undefined) session["max_output_tokens"] = config.maxOutputTokens;

  return { type: "session.update", session };
}

export function encodeOpenAIRealtimeText(text: string, turnComplete: boolean): string | readonly string[] {
  const itemEvent = JSON.stringify({
    type: "conversation.item.create",
    item: {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text }],
    },
  });
  if (!turnComplete) return itemEvent;
  return [itemEvent, JSON.stringify({ type: "response.create" })];
}

export function encodeOpenAIRealtimeAudioAppend(data: Uint8Array): string {
  return JSON.stringify({
    type: "input_audio_buffer.append",
    audio: encodeOpenAIRealtimeAudioBase64(data),
  });
}

export function encodeOpenAIRealtimeAudioCommit(): string {
  return JSON.stringify({ type: "input_audio_buffer.commit" });
}

export function encodeOpenAIRealtimeAudioClear(): string {
  return JSON.stringify({ type: "input_audio_buffer.clear" });
}

export function encodeOpenAIRealtimeResponseCreate(): string {
  return JSON.stringify({ type: "response.create" });
}

export function encodeOpenAIRealtimeResponseCancel(responseId?: string): string {
  return JSON.stringify({
    type: "response.cancel",
    ...(responseId === undefined ? {} : { response_id: responseId }),
  });
}

export function encodeOpenAIRealtimeTruncateAudio(
  itemId: string,
  contentIndex: number,
  audioEndMs: number,
): string {
  return JSON.stringify({
    type: "conversation.item.truncate",
    item_id: itemId,
    content_index: contentIndex,
    audio_end_ms: audioEndMs,
  });
}

export function encodeOpenAIRealtimeDeleteItem(itemId: string): string {
  return JSON.stringify({
    type: "conversation.item.delete",
    item_id: itemId,
  });
}

export function encodeOpenAIRealtimeToolResponses(
  responses: readonly RealtimeToolResponse[],
): readonly string[] {
  const frames = responses.map((r) =>
    JSON.stringify({
      type: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: r.id,
        output: JSON.stringify(r.response),
      },
    }),
  );
  frames.push(JSON.stringify({ type: "response.create" }));
  return frames;
}

function classifyOpenAIRealtimeWireError(
  rawError: Record<string, unknown> | undefined,
  providerId: string,
): { readonly error: AelvoSdkError; readonly fatal: boolean } {
  const message =
    typeof rawError?.["message"] === "string"
      ? rawError["message"]
      : "OpenAI Realtime protocol error";
  const code = typeof rawError?.["code"] === "string" ? rawError["code"] : undefined;
  const type = typeof rawError?.["type"] === "string" ? rawError["type"] : undefined;

  if (
    code === "invalid_api_key" ||
    code === "authentication_error" ||
    type === "authentication_error"
  ) {
    return {
      error: new AuthenticationError(message, { providerId, stage: "connect" }),
      fatal: true,
    };
  }
  if (code === "rate_limit_exceeded" || type === "rate_limit_exceeded") {
    return {
      error: new RateLimitError(message, { providerId, stage: "stream_parse", retryable: true }),
      fatal: false,
    };
  }
  if (code === "session_expired") {
    return {
      error: new ConnectionError(message, { providerId, stage: "stream_parse", retryable: true }),
      fatal: true,
    };
  }
  if (type === "invalid_request_error") {
    return {
      error: new InvalidRequestError(message, {
        providerId,
        stage: "stream_parse",
        ...(code === undefined ? {} : { details: { code } }),
      }),
      fatal: false,
    };
  }
  return {
    error: new InvalidProtocolResponseError(message, {
      providerId,
      stage: "stream_parse",
      retryable: true,
      ...(code === undefined ? {} : { details: { code, type } }),
    }),
    fatal: false,
  };
}

function parseUsage(rawUsage: unknown): UsageMetadata | undefined {
  if (typeof rawUsage !== "object" || rawUsage === null) return undefined;
  const u = rawUsage as Record<string, unknown>;
  const inputTokens = typeof u["input_tokens"] === "number" ? u["input_tokens"] : undefined;
  const outputTokens = typeof u["output_tokens"] === "number" ? u["output_tokens"] : undefined;
  const totalTokens = typeof u["total_tokens"] === "number" ? u["total_tokens"] : undefined;
  const inputDetails = u["input_token_details"] as Record<string, unknown> | undefined;
  const cachedTokens =
    typeof inputDetails?.["cached_tokens"] === "number" ? inputDetails["cached_tokens"] : undefined;
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) {
    return undefined;
  }
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(totalTokens === undefined ? {} : { totalTokens }),
    ...(cachedTokens === undefined ? {} : { cachedInputTokens: cachedTokens }),
  };
}

function parseFunctionCallArguments(
  rawArgs: string,
  callId: string,
  name: string,
  providerId: string,
): ToolCall {
  let parsed: unknown;
  try {
    parsed = rawArgs.trim().length === 0 ? {} : JSON.parse(rawArgs);
  } catch (cause) {
    throw new InvalidProtocolResponseError(
      `OpenAI Realtime tool call "${name}" (${callId}) returned malformed JSON arguments`,
      { providerId, stage: "stream_parse", cause },
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new InvalidProtocolResponseError(
      `OpenAI Realtime tool call "${name}" (${callId}) arguments must be a JSON object`,
      { providerId, stage: "stream_parse" },
    );
  }
  return {
    id: callId,
    name,
    arguments: parsed as Readonly<Record<string, unknown>>,
  };
}

export function normalizeOpenAIRealtimeServerMessage(
  raw: unknown,
  context: {
    readonly generationId: string;
    readonly providerId?: string;
    readonly state: OpenAIRealtimeProtocolState;
  },
): readonly RealtimeInboundEvent[] {
  const providerId = context.providerId ?? "openai";
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new InvalidProtocolResponseError("OpenAI Realtime server frame must be a JSON object", {
      providerId,
      stage: "stream_parse",
    });
  }

  const msg = raw as Record<string, unknown>;
  const eventType = msg["type"];
  if (typeof eventType !== "string" || eventType.length === 0) {
    throw new InvalidProtocolResponseError("OpenAI Realtime server frame missing string type", {
      providerId,
      stage: "stream_parse",
    });
  }

  const events: RealtimeInboundEvent[] = [];

  switch (eventType) {
    case "session.created":
    case "session.updated": {
      const sessionObj = msg["session"] as Record<string, unknown> | undefined;
      const audioObj = sessionObj?.["audio"] as Record<string, unknown> | undefined;
      const audioOutput = audioObj?.["output"] as Record<string, unknown> | undefined;
      const wireFormat = audioOutput?.["format"] ?? sessionObj?.["output_audio_format"];
      if (wireFormat !== undefined) {
        context.state.outputAudioFormat = formatFromOpenAIWire(wireFormat);
      }
      if (!context.state.readyEmitted) {
        context.state.readyEmitted = true;
        const sessionId = typeof sessionObj?.["id"] === "string" ? sessionObj["id"] : undefined;
        events.push({
          type: "ready",
          ...(sessionId === undefined ? {} : { sessionId }),
          connectionGeneration: 0,
          resumed: false,
          continuity: "original",
        });
      }
      return events;
    }

    case "response.created": {
      const resp = msg["response"] as Record<string, unknown> | undefined;
      const responseId = typeof resp?.["id"] === "string" ? resp["id"] : "unknown";
      events.push({
        type: "response_created",
        responseId,
        generationId: context.generationId,
      });
      return events;
    }

    case "response.output_audio.delta":
    case "response.audio.delta": {
      const delta = typeof msg["delta"] === "string" ? msg["delta"] : undefined;
      const data = decodeOpenAIRealtimeAudioBase64(delta, providerId);
      const format = context.state.outputAudioFormat;
      const itemId = typeof msg["item_id"] === "string" ? msg["item_id"] : undefined;
      const contentIndex = typeof msg["content_index"] === "number" ? msg["content_index"] : undefined;
      events.push({
        type: "audio_chunk",
        data,
        mimeType: format.mimeType,
        format,
        generationId: context.generationId,
        durationMs: computeOpenAIAudioDurationMs(data.byteLength, format),
        ...(itemId === undefined ? {} : { itemId }),
        ...(contentIndex === undefined ? {} : { contentIndex }),
      });
      return events;
    }

    case "response.output_audio_transcript.delta":
    case "response.audio_transcript.delta": {
      const text = typeof msg["delta"] === "string" ? msg["delta"] : "";
      if (text.length > 0) {
        events.push({
          type: "output_transcription",
          text,
          final: false,
          generationId: context.generationId,
        });
      }
      return events;
    }

    case "response.output_audio_transcript.done":
    case "response.audio_transcript.done": {
      const text = typeof msg["transcript"] === "string" ? msg["transcript"] : "";
      events.push({
        type: "output_transcription",
        text,
        final: true,
        generationId: context.generationId,
      });
      return events;
    }

    case "response.output_text.delta":
    case "response.text.delta": {
      const delta = typeof msg["delta"] === "string" ? msg["delta"] : "";
      if (delta.length > 0) {
        events.push({
          type: "text_delta",
          delta,
          generationId: context.generationId,
        });
      }
      return events;
    }

    case "conversation.item.input_audio_transcription.delta": {
      const text = typeof msg["delta"] === "string" ? msg["delta"] : "";
      if (text.length > 0) {
        events.push({
          type: "input_transcription",
          text,
          final: false,
          generationId: context.generationId,
        });
      }
      return events;
    }

    case "conversation.item.input_audio_transcription.completed": {
      const text = typeof msg["transcript"] === "string" ? msg["transcript"] : "";
      events.push({
        type: "input_transcription",
        text,
        final: true,
        generationId: context.generationId,
      });
      return events;
    }

    case "input_audio_buffer.speech_started": {
      const audioStartMs = typeof msg["audio_start_ms"] === "number" ? msg["audio_start_ms"] : undefined;
      const itemId = typeof msg["item_id"] === "string" ? msg["item_id"] : undefined;
      events.push({
        type: "vad_speech_started",
        ...(audioStartMs === undefined ? {} : { audioStartMs }),
        ...(itemId === undefined ? {} : { itemId }),
      });
      return events;
    }

    case "input_audio_buffer.speech_stopped": {
      const audioEndMs = typeof msg["audio_end_ms"] === "number" ? msg["audio_end_ms"] : undefined;
      const itemId = typeof msg["item_id"] === "string" ? msg["item_id"] : undefined;
      events.push({
        type: "vad_speech_stopped",
        ...(audioEndMs === undefined ? {} : { audioEndMs }),
        ...(itemId === undefined ? {} : { itemId }),
      });
      return events;
    }

    case "input_audio_buffer.committed": {
      const itemId = typeof msg["item_id"] === "string" ? msg["item_id"] : undefined;
      const previousItemId = typeof msg["previous_item_id"] === "string" ? msg["previous_item_id"] : undefined;
      events.push({
        type: "input_audio_committed",
        ...(itemId === undefined ? {} : { itemId }),
        ...(previousItemId === undefined ? {} : { previousItemId }),
      });
      return events;
    }

    case "conversation.item.added":
    case "conversation.item.created": {
      const item = msg["item"] as Record<string, unknown> | undefined;
      const itemId = typeof item?.["id"] === "string" ? item["id"] : "unknown";
      const role = typeof item?.["role"] === "string" ? item["role"] : undefined;
      const itemType = typeof item?.["type"] === "string" ? item["type"] : undefined;
      events.push({
        type: "conversation_item_created",
        itemId,
        ...(role === undefined ? {} : { role }),
        ...(itemType === undefined ? {} : { itemType }),
      });
      return events;
    }

    case "conversation.item.truncated": {
      const itemId = typeof msg["item_id"] === "string" ? msg["item_id"] : "";
      const contentIndex = typeof msg["content_index"] === "number" ? msg["content_index"] : 0;
      const audioEndMs = typeof msg["audio_end_ms"] === "number" ? msg["audio_end_ms"] : 0;
      events.push({
        type: "conversation_item_truncated",
        itemId,
        contentIndex,
        audioEndMs,
      });
      return events;
    }

    case "conversation.item.deleted": {
      const itemId = typeof msg["item_id"] === "string" ? msg["item_id"] : "";
      events.push({
        type: "conversation_item_deleted",
        itemId,
      });
      return events;
    }

    case "response.output_item.added": {
      const item = msg["item"] as Record<string, unknown> | undefined;
      if (item?.["type"] === "function_call" && typeof item["call_id"] === "string") {
        const callId = item["call_id"];
        const name = typeof item["name"] === "string" ? item["name"] : undefined;
        context.state.pendingToolArgs.set(callId, {
          ...(name === undefined ? {} : { name }),
          callId,
          chunks: [],
          totalBytes: 0,
        });
      }
      return events;
    }

    case "response.function_call_arguments.delta": {
      const callId = typeof msg["call_id"] === "string" ? msg["call_id"] : undefined;
      const delta = typeof msg["delta"] === "string" ? msg["delta"] : "";
      if (callId !== undefined && delta.length > 0) {
        let entry = context.state.pendingToolArgs.get(callId);
        if (entry === undefined) {
          entry = { callId, chunks: [], totalBytes: 0 };
          context.state.pendingToolArgs.set(callId, entry);
        }
        entry.totalBytes += Buffer.byteLength(delta, "utf8");
        if (entry.totalBytes > MAX_REALTIME_TOOL_ARGUMENTS_BYTES) {
          context.state.pendingToolArgs.delete(callId);
          throw new ResourceExhaustedError(
            `OpenAI Realtime tool call "${callId}" arguments exceeded ${MAX_REALTIME_TOOL_ARGUMENTS_BYTES} bytes`,
            { providerId, stage: "stream_parse" },
          );
        }
        entry.chunks.push(delta);
      }
      return events;
    }

    case "response.function_call_arguments.done": {
      const callId = typeof msg["call_id"] === "string" ? msg["call_id"] : undefined;
      const pending = callId !== undefined ? context.state.pendingToolArgs.get(callId) : undefined;
      if (callId !== undefined) context.state.pendingToolArgs.delete(callId);
      const name =
        typeof msg["name"] === "string"
          ? msg["name"]
          : (pending?.name ?? "");
      const rawArgs =
        typeof msg["arguments"] === "string"
          ? msg["arguments"]
          : (pending?.chunks.join("") ?? "");
      if (callId !== undefined && name.length > 0) {
        context.state.emittedToolCallIds.add(callId);
        const call = parseFunctionCallArguments(rawArgs, callId, name, providerId);
        events.push({
          type: "tool_calls",
          calls: [call],
          generationId: context.generationId,
        });
      }
      return events;
    }

    case "response.output_item.done": {
      const item = msg["item"] as Record<string, unknown> | undefined;
      if (item?.["type"] === "function_call" && typeof item["call_id"] === "string") {
        const callId = item["call_id"];
        if (context.state.emittedToolCallIds.has(callId)) {
          context.state.emittedToolCallIds.delete(callId);
          return events;
        }
        const pending = context.state.pendingToolArgs.get(callId);
        context.state.pendingToolArgs.delete(callId);
        const name = typeof item["name"] === "string" ? item["name"] : (pending?.name ?? "");
        const rawArgs =
          typeof item["arguments"] === "string"
            ? item["arguments"]
            : (pending?.chunks.join("") ?? "");
        if (name.length > 0) {
          const call = parseFunctionCallArguments(rawArgs, callId, name, providerId);
          events.push({
            type: "tool_calls",
            calls: [call],
            generationId: context.generationId,
          });
        }
      }
      return events;
    }

    case "response.done": {
      context.state.pendingToolArgs.clear();
      context.state.emittedToolCallIds.clear();
      const resp = msg["response"] as Record<string, unknown> | undefined;
      const responseId = typeof resp?.["id"] === "string" ? resp["id"] : undefined;
      const rawStatus = typeof resp?.["status"] === "string" ? resp["status"] : "completed";
      const status =
        rawStatus === "incomplete" || rawStatus === "failed" || rawStatus === "cancelled"
          ? rawStatus
          : "completed";
      const usage = parseUsage(resp?.["usage"]);
      if (usage !== undefined) {
        events.push({ type: "usage", usage });
      }
      const statusDetails = resp?.["status_details"] as Record<string, unknown> | undefined;
      const reason =
        typeof statusDetails?.["reason"] === "string"
          ? statusDetails["reason"]
          : typeof (statusDetails?.["error"] as Record<string, unknown> | undefined)?.["message"] === "string"
            ? ((statusDetails?.["error"] as Record<string, unknown>)["message"] as string)
            : undefined;
      if (status === "cancelled") {
        events.push({
          type: "interrupted",
          generationId: context.generationId,
          providerNotified: true,
          clearedOutputChunks: 0,
        });
      }
      events.push({
        type: "response_done",
        ...(responseId === undefined ? {} : { responseId }),
        status,
        generationId: context.generationId,
        ...(reason === undefined ? {} : { reason }),
      });
      return events;
    }

    case "error": {
      const classified = classifyOpenAIRealtimeWireError(
        msg["error"] as Record<string, unknown> | undefined,
        providerId,
      );
      events.push({
        type: "error",
        error: classified.error,
        fatal: classified.fatal,
      });
      return events;
    }

    default:
      return events;
  }
}

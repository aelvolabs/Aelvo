import type { RealtimeAudioCodec, RealtimeAudioFormat } from "../../../contracts/realtime.js";
import { InvalidRequestError } from "../../../errors/sdk-error.js";
import {
  computeAudioDurationMs,
  decodePcmBase64,
  encodePcmBase64,
  parseAudioMime,
  validateAudioChunk,
} from "../../../realtime/media.js";

export const OPENAI_REALTIME_DEFAULT_AUDIO_MIME = "audio/pcm;rate=24000";
export const OPENAI_REALTIME_PCM_SAMPLE_RATE = 24_000;

export type OpenAIRealtimeGaAudioFormat =
  | { readonly type: "audio/pcm"; readonly rate: 24000 }
  | { readonly type: "audio/pcmu" }
  | { readonly type: "audio/pcma" };

export type OpenAIRealtimeBetaAudioFormat = "pcm16" | "g711_ulaw" | "g711_alaw";

export function parseOpenAIRealtimeAudioFormat(
  mimeType: string | undefined,
  providerId = "openai",
): RealtimeAudioFormat {
  const parsed = parseAudioMime(
    mimeType ?? OPENAI_REALTIME_DEFAULT_AUDIO_MIME,
    OPENAI_REALTIME_PCM_SAMPLE_RATE,
    providerId,
  );
  if (parsed.codec === "pcm16" && parsed.sampleRate !== OPENAI_REALTIME_PCM_SAMPLE_RATE) {
    throw new InvalidRequestError(
      `OpenAI Realtime PCM16 audio requires 24000 Hz sample rate, got ${parsed.sampleRate} Hz`,
      { providerId, stage: "validation" },
    );
  }
  if ((parsed.codec === "g711_ulaw" || parsed.codec === "g711_alaw") && parsed.sampleRate !== 8_000) {
    throw new InvalidRequestError(
      `OpenAI Realtime ${parsed.codec} requires 8000 Hz sample rate, got ${parsed.sampleRate} Hz`,
      { providerId, stage: "validation" },
    );
  }
  return {
    mimeType: parsed.mimeType,
    codec: parsed.codec,
    sampleRate: parsed.sampleRate,
    channels: parsed.channels,
    bitsPerSample: parsed.bitsPerSample,
    bytesPerSample: parsed.bytesPerSample,
  };
}

export function toOpenAIGaAudioFormat(
  mimeType: string | undefined,
  providerId = "openai",
): OpenAIRealtimeGaAudioFormat {
  const fmt = parseOpenAIRealtimeAudioFormat(mimeType, providerId);
  if (fmt.codec === "g711_ulaw") return { type: "audio/pcmu" };
  if (fmt.codec === "g711_alaw") return { type: "audio/pcma" };
  return { type: "audio/pcm", rate: 24000 };
}

export function toOpenAIBetaAudioFormat(
  mimeType: string | undefined,
  providerId = "openai",
): OpenAIRealtimeBetaAudioFormat {
  const fmt = parseOpenAIRealtimeAudioFormat(mimeType, providerId);
  return fmt.codec ?? "pcm16";
}

export function formatFromOpenAIWire(rawFormat: unknown): RealtimeAudioFormat {
  if (typeof rawFormat === "string") {
    if (rawFormat === "g711_ulaw") return parseOpenAIRealtimeAudioFormat("audio/pcmu");
    if (rawFormat === "g711_alaw") return parseOpenAIRealtimeAudioFormat("audio/pcma");
    return parseOpenAIRealtimeAudioFormat(OPENAI_REALTIME_DEFAULT_AUDIO_MIME);
  }
  if (typeof rawFormat === "object" && rawFormat !== null) {
    const obj = rawFormat as { type?: unknown; rate?: unknown };
    if (obj.type === "audio/pcmu") return parseOpenAIRealtimeAudioFormat("audio/pcmu");
    if (obj.type === "audio/pcma") return parseOpenAIRealtimeAudioFormat("audio/pcma");
    if (obj.type === "audio/pcm") {
      const rate = typeof obj.rate === "number" ? obj.rate : OPENAI_REALTIME_PCM_SAMPLE_RATE;
      return {
        mimeType: `audio/pcm;rate=${rate}`,
        codec: "pcm16",
        sampleRate: rate,
        channels: 1,
        bitsPerSample: 16,
        bytesPerSample: 2,
      };
    }
  }
  return parseOpenAIRealtimeAudioFormat(OPENAI_REALTIME_DEFAULT_AUDIO_MIME);
}

export function validateOpenAIRealtimeAudioChunk(
  data: Uint8Array,
  mimeType: string | undefined,
  providerId = "openai",
): RealtimeAudioFormat {
  const format = parseOpenAIRealtimeAudioFormat(mimeType, providerId);
  validateAudioChunk(data, format.mimeType, "OpenAI Realtime audio chunk", providerId);
  return format;
}

export {
  computeAudioDurationMs as computeOpenAIAudioDurationMs,
  decodePcmBase64 as decodeOpenAIRealtimeAudioBase64,
  encodePcmBase64 as encodeOpenAIRealtimeAudioBase64,
};

export type { RealtimeAudioCodec };

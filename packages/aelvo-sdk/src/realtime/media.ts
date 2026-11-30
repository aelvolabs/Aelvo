import type { RealtimeAudioFormat } from "../contracts/realtime.js";
import { InvalidRequestError, InvalidProtocolResponseError, ResourceExhaustedError } from "../errors/sdk-error.js";

export const DEFAULT_INPUT_AUDIO_MIME = "audio/pcm;rate=16000";
export const DEFAULT_OUTPUT_AUDIO_MIME = "audio/pcm;rate=24000";
export const DEFAULT_INPUT_SAMPLE_RATE = 16_000;
export const DEFAULT_OUTPUT_SAMPLE_RATE = 24_000;
export const DEFAULT_AUDIO_CHANNELS = 1;
export const DEFAULT_AUDIO_BITS_PER_SAMPLE = 16;
export const MAX_AUDIO_CHUNK_BYTES = 320_000;
export const DEFAULT_MAX_AUDIO_BUFFER_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_AUDIO_BUFFER_ITEMS = 256;

const PCM_MIME_RE = /^audio\/pcm(?:;\s*rate=(\d{4,6}))?$/i;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export interface ParsedPcmMime {
  readonly sampleRate: number;
  readonly channels: number;
  readonly mimeType: string;
}

export function parsePcmMime(
  mimeType: string | undefined,
  fallbackSampleRate = DEFAULT_INPUT_SAMPLE_RATE,
  providerId?: string,
): ParsedPcmMime {
  if (mimeType === undefined || mimeType.trim().length === 0) {
    return {
      sampleRate: fallbackSampleRate,
      channels: DEFAULT_AUDIO_CHANNELS,
      mimeType: `audio/pcm;rate=${fallbackSampleRate}`,
    };
  }
  const normalized = mimeType.trim();
  const match = PCM_MIME_RE.exec(normalized);
  if (match === null) {
    throw new InvalidRequestError(
      `Unsupported realtime audio MIME type "${normalized}"; expected audio/pcm;rate=<hz>`,
      { ...(providerId === undefined ? {} : { providerId }), stage: "validation" },
    );
  }
  const sampleRate = match[1] === undefined ? fallbackSampleRate : Number(match[1]);
  if (!Number.isInteger(sampleRate) || sampleRate < 8_000 || sampleRate > 96_000) {
    throw new InvalidRequestError(`Unsupported realtime audio sample rate ${String(sampleRate)}`, {
      ...(providerId === undefined ? {} : { providerId }),
      stage: "validation",
    });
  }
  return {
    sampleRate,
    channels: DEFAULT_AUDIO_CHANNELS,
    mimeType: `audio/pcm;rate=${sampleRate}`,
  };
}

export function audioFormatForInput(mimeType?: string, providerId?: string): RealtimeAudioFormat {
  const parsed = parsePcmMime(mimeType, DEFAULT_INPUT_SAMPLE_RATE, providerId);
  return {
    mimeType: parsed.mimeType,
    sampleRate: parsed.sampleRate,
    channels: parsed.channels,
    bitsPerSample: DEFAULT_AUDIO_BITS_PER_SAMPLE,
  };
}

export function audioFormatForOutput(mimeType?: string, providerId?: string): RealtimeAudioFormat {
  const parsed = parsePcmMime(mimeType, DEFAULT_OUTPUT_SAMPLE_RATE, providerId);
  return {
    mimeType: parsed.mimeType,
    sampleRate: parsed.sampleRate,
    channels: parsed.channels,
    bitsPerSample: DEFAULT_AUDIO_BITS_PER_SAMPLE,
  };
}

export function validatePcmChunk(data: Uint8Array, label = "Realtime audio chunk", providerId?: string): void {
  if (data.byteLength === 0) {
    throw new InvalidRequestError(`${label} is empty`, {
      ...(providerId === undefined ? {} : { providerId }),
      stage: "validation",
    });
  }
  if (data.byteLength % 2 !== 0) {
    throw new InvalidRequestError(`${label} is not whole 16-bit PCM samples`, {
      ...(providerId === undefined ? {} : { providerId }),
      stage: "validation",
      details: { bytes: data.byteLength },
    });
  }
  if (data.byteLength > MAX_AUDIO_CHUNK_BYTES) {
    throw new InvalidRequestError(
      `${label} exceeds bounded maximum of ${MAX_AUDIO_CHUNK_BYTES} bytes`,
      {
        ...(providerId === undefined ? {} : { providerId }),
        stage: "validation",
        details: { bytes: data.byteLength, maxBytes: MAX_AUDIO_CHUNK_BYTES },
      },
    );
  }
}

export function encodePcmBase64(data: Uint8Array): string {
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64");
}

export function decodePcmBase64(data: string | undefined, providerId?: string): Uint8Array {
  if (data === undefined) {
    throw new InvalidProtocolResponseError("Realtime audio event has no data", {
      ...(providerId === undefined ? {} : { providerId }),
      stage: "stream_parse",
    });
  }
  const compact = data.replace(/\s+/g, "");
  if (compact.length === 0 || !BASE64_RE.test(compact) || compact.length % 4 !== 0) {
    throw new InvalidProtocolResponseError("Realtime audio payload is not valid base64", {
      ...(providerId === undefined ? {} : { providerId }),
      stage: "stream_parse",
    });
  }
  const decoded = Buffer.from(compact, "base64");
  if (decoded.length === 0 || decoded.toString("base64") !== compact) {
    throw new InvalidProtocolResponseError("Realtime audio payload is not canonical base64", {
      ...(providerId === undefined ? {} : { providerId }),
      stage: "stream_parse",
    });
  }
  return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
}

export function parseProtobufDurationMs(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const match = /^(-?\d+(?:\.\d+)?)s$/.exec(value.trim());
  if (match?.[1] === undefined) return undefined;
  const seconds = Number(match[1]);
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.round(seconds * 1_000);
}

export interface BufferedAudioEntry {
  readonly data: Uint8Array;
  readonly mimeType: string;
  readonly generationId: string;
}

/**
 * Generation-fenced, byte-and-count bounded audio buffer for output or capture framing.
 * Ensures stale audio from interrupted generations cannot leak into newer generations.
 */
export class BoundedAudioBuffer {
  private readonly entries: BufferedAudioEntry[] = [];
  private totalBytes = 0;
  private dropped = 0;
  private activeGenerationId: string;
  private readonly maxBytes: number;
  private readonly maxItems: number;
  private readonly overflowPolicy: "reject" | "drop_oldest";

  constructor(options: {
    readonly initialGenerationId: string;
    readonly maxBytes?: number;
    readonly maxItems?: number;
    readonly overflowPolicy?: "reject" | "drop_oldest";
  }) {
    this.activeGenerationId = options.initialGenerationId;
    this.maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_MAX_AUDIO_BUFFER_BYTES);
    this.maxItems = Math.max(1, options.maxItems ?? DEFAULT_MAX_AUDIO_BUFFER_ITEMS);
    this.overflowPolicy = options.overflowPolicy ?? "reject";
  }

  get generationId(): string {
    return this.activeGenerationId;
  }

  get bufferedBytes(): number {
    return this.totalBytes;
  }

  get length(): number {
    return this.entries.length;
  }

  get droppedCount(): number {
    return this.dropped;
  }

  /** Returns false if the chunk belongs to a stale generation and was rejected. */
  push(entry: BufferedAudioEntry): boolean {
    if (entry.generationId !== this.activeGenerationId) {
      return false;
    }
    const bytes = entry.data.byteLength;
    if (bytes > this.maxBytes) {
      throw new ResourceExhaustedError(
        `Audio chunk (${bytes} bytes) exceeds buffer capacity (${this.maxBytes} bytes)`,
        { stage: "stream_parse", details: { bytes, maxBytes: this.maxBytes } },
      );
    }

    while (this.entries.length >= this.maxItems || this.totalBytes + bytes > this.maxBytes) {
      if (this.overflowPolicy === "reject") {
        throw new ResourceExhaustedError(
          `Audio buffer exceeded limit (${this.entries.length}/${this.maxItems} items, ${this.totalBytes + bytes}/${this.maxBytes} bytes)`,
          { stage: "stream_parse", details: { maxBytes: this.maxBytes, maxItems: this.maxItems } },
        );
      }
      const evicted = this.entries.shift();
      if (evicted === undefined) break;
      this.totalBytes -= evicted.data.byteLength;
      this.dropped += 1;
    }

    this.entries.push(entry);
    this.totalBytes += bytes;
    return true;
  }

  shift(): BufferedAudioEntry | undefined {
    const entry = this.entries.shift();
    if (entry !== undefined) {
      this.totalBytes -= entry.data.byteLength;
    }
    return entry;
  }

  /** Advance generation and discard all obsolete chunks. Returns number of cleared chunks. */
  advanceGeneration(nextGenerationId: string): number {
    this.activeGenerationId = nextGenerationId;
    const cleared = this.entries.length;
    this.entries.splice(0);
    this.totalBytes = 0;
    return cleared;
  }

  clear(): number {
    const cleared = this.entries.length;
    this.entries.splice(0);
    this.totalBytes = 0;
    return cleared;
  }
}

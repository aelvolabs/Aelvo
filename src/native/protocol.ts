import { z } from "zod";
import { AelvoError } from "../shared/errors/index.js";

export const NATIVE_PROTOCOL_VERSION = 1;
export const MAX_IPC_MESSAGE_BYTES = 2 * 1024 * 1024;
export const MAX_BINARY_FRAME_BYTES = 1024 * 1024;

export type NativeWorkerState =
  | "not_started"
  | "starting"
  | "handshaking"
  | "ready"
  | "degraded"
  | "stopping"
  | "stopped"
  | "failed";

export const NativeRequestSchema = z.object({
  protocolVersion: z.literal(NATIVE_PROTOCOL_VERSION),
  kind: z.literal("request"),
  requestId: z.string().min(1),
  generation: z.number().int().min(1),
  operation: z.string().min(1),
  deadlineMs: z.number().int().min(50).max(300_000),
  payload: z.record(z.string(), z.unknown()),
});
export type NativeRequest = z.infer<typeof NativeRequestSchema>;

export const NativeResponseSchema = z.object({
  protocolVersion: z.literal(NATIVE_PROTOCOL_VERSION),
  kind: z.literal("response"),
  requestId: z.string().min(1),
  generation: z.number().int().min(1),
  ok: z.boolean(),
  payload: z.record(z.string(), z.unknown()).optional(),
  error: z
    .object({
      code: z.string(),
      message: z.string(),
    })
    .optional(),
});
export type NativeResponse = z.infer<typeof NativeResponseSchema>;

export const NativeCancelSchema = z.object({
  protocolVersion: z.literal(NATIVE_PROTOCOL_VERSION),
  kind: z.literal("cancel"),
  requestId: z.string().min(1),
  generation: z.number().int().min(1),
});
export type NativeCancel = z.infer<typeof NativeCancelSchema>;

export const NativeEventSchema = z.object({
  protocolVersion: z.literal(NATIVE_PROTOCOL_VERSION),
  kind: z.literal("event"),
  generation: z.number().int().min(1),
  event: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
});
export type NativeEvent = z.infer<typeof NativeEventSchema>;

export interface PlatformCapabilityMatrix {
  readonly os: NodeJS.Platform;
  readonly arch: string;
  readonly protocolVersion: number;
  readonly workerVersion: string;
  readonly workerState: NativeWorkerState;
  readonly sandboxVerified: boolean;
  readonly nativeWorkerVerified: boolean;
  readonly supportedOperations: readonly string[];
  readonly unsupportedOperations: readonly string[];
  readonly limitations: readonly string[];
}

export interface NativeResourceSnapshot {
  readonly source: "native_worker" | "node_os_observation";
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly cpuCount: number;
  readonly totalMemoryBytes: number;
  readonly freeMemoryBytes: number;
  readonly processRssBytes: number;
  readonly uptimeSeconds: number;
  readonly observedAt: string;
}

export const MEDIA_FRAME_MAGIC = Buffer.from("ALVM", "ascii");
export const MEDIA_FRAME_HEADER_BYTES = 24;

export type MediaFrameType = 1 | 2 | 3 | 4; // 1=pcm_16k_mono, 2=pcm_24k_mono, 3=opus, 4=image

export interface MediaFrame {
  readonly version: number;
  readonly mediaType: MediaFrameType;
  readonly endOfStream: boolean;
  readonly cancelled: boolean;
  readonly streamId: number;
  readonly sequence: number;
  readonly timestampMs: number;
  readonly payload: Buffer;
}

export function encodeMediaFrame(input: {
  readonly mediaType: MediaFrameType;
  readonly streamId: number;
  readonly sequence: number;
  readonly timestampMs: number;
  readonly payload: Buffer;
  readonly endOfStream?: boolean;
  readonly cancelled?: boolean;
}): Buffer {
  if (input.payload.byteLength > MAX_BINARY_FRAME_BYTES) {
    throw new AelvoError(
      "TOOL_INPUT_INVALID",
      `Media frame payload (${input.payload.byteLength} bytes) exceeds max ${MAX_BINARY_FRAME_BYTES} bytes`,
    );
  }
  const buf = Buffer.allocUnsafe(MEDIA_FRAME_HEADER_BYTES + input.payload.byteLength);
  MEDIA_FRAME_MAGIC.copy(buf, 0);
  buf[4] = NATIVE_PROTOCOL_VERSION;
  buf[5] = input.mediaType;
  buf[6] = (input.endOfStream ? 0x01 : 0) | (input.cancelled ? 0x02 : 0);
  buf[7] = 0;
  buf.writeUInt32BE(input.streamId >>> 0, 8);
  buf.writeUInt32BE(input.sequence >>> 0, 12);
  buf.writeUInt32BE(input.timestampMs >>> 0, 16);
  buf.writeUInt32BE(input.payload.byteLength >>> 0, 20);
  input.payload.copy(buf, MEDIA_FRAME_HEADER_BYTES);
  return buf;
}

/**
 * Streaming binary frame decoder that validates header magic, version, and
 * payloadLength BEFORE allocating or buffering unbounded payloads.
 */
export class MediaFrameDecoder {
  private chunks: Buffer[] = [];
  private bufferedBytes = 0;

  push(chunk: Buffer): MediaFrame[] {
    if (this.bufferedBytes + chunk.byteLength > MAX_BINARY_FRAME_BYTES * 2) {
      this.reset();
      throw new AelvoError("TOOL_INPUT_INVALID", "Media decoder buffer limit exceeded");
    }
    this.chunks.push(chunk);
    this.bufferedBytes += chunk.byteLength;

    const frames: MediaFrame[] = [];
    let buffer = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks);

    while (buffer.byteLength >= MEDIA_FRAME_HEADER_BYTES) {
      if (!buffer.subarray(0, 4).equals(MEDIA_FRAME_MAGIC)) {
        this.reset();
        throw new AelvoError("TOOL_INPUT_INVALID", "Invalid binary media frame magic");
      }
      const version = buffer[4]!;
      if (version !== NATIVE_PROTOCOL_VERSION) {
        this.reset();
        throw new AelvoError("TOOL_INPUT_INVALID", `Unsupported binary media frame version ${version}`);
      }
      const payloadLength = buffer.readUInt32BE(20);
      if (payloadLength > MAX_BINARY_FRAME_BYTES) {
        this.reset();
        throw new AelvoError(
          "TOOL_INPUT_INVALID",
          `Binary media frame length (${payloadLength}) exceeds max ${MAX_BINARY_FRAME_BYTES}`,
        );
      }

      const totalLength = MEDIA_FRAME_HEADER_BYTES + payloadLength;
      if (buffer.byteLength < totalLength) break;

      const flags = buffer[6]!;
      frames.push({
        version,
        mediaType: buffer[5]! as MediaFrameType,
        endOfStream: (flags & 0x01) !== 0,
        cancelled: (flags & 0x02) !== 0,
        streamId: buffer.readUInt32BE(8),
        sequence: buffer.readUInt32BE(12),
        timestampMs: buffer.readUInt32BE(16),
        payload: Buffer.from(buffer.subarray(MEDIA_FRAME_HEADER_BYTES, totalLength)),
      });
      buffer = buffer.subarray(totalLength);
    }

    this.chunks = buffer.byteLength > 0 ? [Buffer.from(buffer)] : [];
    this.bufferedBytes = buffer.byteLength;
    return frames;
  }

  reset(): void {
    this.chunks = [];
    this.bufferedBytes = 0;
  }
}

import { crc32 } from "node:zlib";
import { InvalidProtocolResponseError } from "../../errors/sdk-error.js";

export const DEFAULT_MAX_EVENTSTREAM_FRAME_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_EVENTSTREAM_BUFFER_BYTES = 8 * 1024 * 1024;

export interface AwsEventStreamMessage {
  readonly headers: Readonly<Record<string, string | number | boolean | Uint8Array>>;
  readonly payload: Uint8Array;
}

function decodeHeaders(buf: Uint8Array, providerId: string): Record<string, string | number | boolean | Uint8Array> {
  const headers: Record<string, string | number | boolean | Uint8Array> = {};
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let offset = 0;

  while (offset < buf.byteLength) {
    const nameLen = buf[offset]!;
    offset += 1;
    if (offset + nameLen + 1 > buf.byteLength) {
      throw new InvalidProtocolResponseError("Truncated AWS EventStream header name", {
        providerId,
        stage: "stream_parse",
      });
    }
    const name = Buffer.from(buf.buffer, buf.byteOffset + offset, nameLen).toString("utf8");
    offset += nameLen;

    const valType = buf[offset]!;
    offset += 1;

    const requireRemaining = (needed: number): void => {
      if (offset + needed > buf.byteLength) {
        throw new InvalidProtocolResponseError("Truncated AWS EventStream header value", {
          providerId,
          stage: "stream_parse",
        });
      }
    };

    switch (valType) {
      case 0: // bool true
        headers[name] = true;
        break;
      case 1: // bool false
        headers[name] = false;
        break;
      case 2: // byte
        requireRemaining(1);
        headers[name] = view.getInt8(offset);
        offset += 1;
        break;
      case 3: // short
        requireRemaining(2);
        headers[name] = view.getInt16(offset, false);
        offset += 2;
        break;
      case 4: // int
        requireRemaining(4);
        headers[name] = view.getInt32(offset, false);
        offset += 4;
        break;
      case 5: // long (8 bytes)
        requireRemaining(8);
        headers[name] = Number(view.getBigInt64(offset, false));
        offset += 8;
        break;
      case 6: { // bytes
        requireRemaining(2);
        const len = view.getUint16(offset, false);
        offset += 2;
        requireRemaining(len);
        headers[name] = buf.slice(offset, offset + len);
        offset += len;
        break;
      }
      case 7: { // string
        requireRemaining(2);
        const len = view.getUint16(offset, false);
        offset += 2;
        requireRemaining(len);
        headers[name] = Buffer.from(buf.buffer, buf.byteOffset + offset, len).toString("utf8");
        offset += len;
        break;
      }
      case 8: // timestamp (8 bytes)
        requireRemaining(8);
        headers[name] = Number(view.getBigInt64(offset, false));
        offset += 8;
        break;
      case 9: // uuid (16 bytes)
        requireRemaining(16);
        headers[name] = buf.slice(offset, offset + 16);
        offset += 16;
        break;
      default:
        throw new InvalidProtocolResponseError(`Unknown AWS EventStream header type ${valType}`, {
          providerId,
          stage: "stream_parse",
        });
    }
  }
  return headers;
}

/**
 * Bounded incremental decoder for AWS binary `application/vnd.amazon.eventstream`
 * framing with strict Prelude CRC32 and Message CRC32 verification.
 */
export class AwsEventStreamDecoder {
  private buffer: Buffer = Buffer.alloc(0);
  private readonly maxFrameBytes: number;
  private readonly maxBufferBytes: number;
  private readonly providerId: string;

  constructor(options: {
    readonly providerId?: string;
    readonly maxFrameBytes?: number;
    readonly maxBufferBytes?: number;
  } = {}) {
    this.providerId = options.providerId ?? "bedrock";
    this.maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_EVENTSTREAM_FRAME_BYTES;
    this.maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_EVENTSTREAM_BUFFER_BYTES;
  }

  push(chunk: Uint8Array): AwsEventStreamMessage[] {
    if (chunk.byteLength === 0) return [];
    if (this.buffer.byteLength + chunk.byteLength > this.maxBufferBytes) {
      throw new InvalidProtocolResponseError(
        `AWS EventStream buffer exceeded ${this.maxBufferBytes} bytes`,
        { providerId: this.providerId, stage: "stream_parse" },
      );
    }
    this.buffer =
      this.buffer.byteLength === 0
        ? Buffer.from(chunk)
        : Buffer.concat([this.buffer, Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)]);

    const messages: AwsEventStreamMessage[] = [];
    while (this.buffer.byteLength >= 12) {
      const totalLen = this.buffer.readUInt32BE(0);
      const headersLen = this.buffer.readUInt32BE(4);
      const preludeCrc = this.buffer.readUInt32BE(8);

      if (totalLen < 16 || totalLen > this.maxFrameBytes) {
        throw new InvalidProtocolResponseError(
          `AWS EventStream frame length ${totalLen} out of bounds [16, ${this.maxFrameBytes}]`,
          { providerId: this.providerId, stage: "stream_parse" },
        );
      }
      if (headersLen > totalLen - 16) {
        throw new InvalidProtocolResponseError(
          `AWS EventStream headers length ${headersLen} exceeds frame bounds`,
          { providerId: this.providerId, stage: "stream_parse" },
        );
      }

      const computedPreludeCrc = crc32(this.buffer.subarray(0, 8)) >>> 0;
      if (computedPreludeCrc !== preludeCrc) {
        throw new InvalidProtocolResponseError(
          `AWS EventStream prelude CRC32 mismatch (expected ${preludeCrc}, got ${computedPreludeCrc})`,
          { providerId: this.providerId, stage: "stream_parse" },
        );
      }

      if (this.buffer.byteLength < totalLen) break;

      const frame = this.buffer.subarray(0, totalLen);
      const msgCrc = frame.readUInt32BE(totalLen - 4);
      const computedMsgCrc = crc32(frame.subarray(0, totalLen - 4)) >>> 0;
      if (computedMsgCrc !== msgCrc) {
        throw new InvalidProtocolResponseError(
          `AWS EventStream message CRC32 mismatch (expected ${msgCrc}, got ${computedMsgCrc})`,
          { providerId: this.providerId, stage: "stream_parse" },
        );
      }

      const headersBuf = frame.subarray(12, 12 + headersLen);
      const payloadBuf = frame.subarray(12 + headersLen, totalLen - 4);
      messages.push({
        headers: decodeHeaders(headersBuf, this.providerId),
        payload: new Uint8Array(payloadBuf),
      });

      this.buffer = this.buffer.subarray(totalLen);
    }

    return messages;
  }

  finish(): void {
    if (this.buffer.byteLength > 0) {
      throw new InvalidProtocolResponseError(
        `AWS EventStream ended with ${this.buffer.byteLength} trailing incomplete bytes`,
        { providerId: this.providerId, stage: "stream_parse" },
      );
    }
  }
}

/** Encodes a string-header AWS EventStream frame (primarily for deterministic testing). */
export function encodeAwsEventStreamFrame(
  headers: Readonly<Record<string, string>>,
  payload: Uint8Array | string,
): Uint8Array {
  const payloadBytes = typeof payload === "string" ? Buffer.from(payload, "utf8") : Buffer.from(payload);
  const headerChunks: Buffer[] = [];
  for (const [k, v] of Object.entries(headers)) {
    const kb = Buffer.from(k, "utf8");
    const vb = Buffer.from(v, "utf8");
    const h = Buffer.alloc(1 + kb.byteLength + 1 + 2 + vb.byteLength);
    h.writeUInt8(kb.byteLength, 0);
    kb.copy(h, 1);
    h.writeUInt8(7, 1 + kb.byteLength); // string
    h.writeUInt16BE(vb.byteLength, 2 + kb.byteLength);
    vb.copy(h, 4 + kb.byteLength);
    headerChunks.push(h);
  }
  const headersBuf = Buffer.concat(headerChunks);
  const totalLen = 12 + headersBuf.byteLength + payloadBytes.byteLength + 4;
  const frame = Buffer.alloc(totalLen);
  frame.writeUInt32BE(totalLen, 0);
  frame.writeUInt32BE(headersBuf.byteLength, 4);
  frame.writeUInt32BE(crc32(frame.subarray(0, 8)) >>> 0, 8);
  headersBuf.copy(frame, 12);
  payloadBytes.copy(frame, 12 + headersBuf.byteLength);
  frame.writeUInt32BE(crc32(frame.subarray(0, totalLen - 4)) >>> 0, totalLen - 4);
  return frame;
}

import { InvalidProtocolResponseError } from "../errors/sdk-error.js";

export interface NdjsonDecoderOptions {
  readonly providerId?: string;
  readonly maxRecordBytes?: number;
  readonly allowIncompleteTail?: boolean;
}

const DEFAULT_MAX_RECORD_BYTES = 4 * 1024 * 1024; // 4 MiB

/**
 * Incremental newline-delimited JSON decoder with stateful UTF-8 decoding,
 * BOM stripping, CRLF support, and bounded record buffers.
 */
export class NdjsonDecoder<T = unknown> {
  private readonly utf8 = new TextDecoder("utf-8", { fatal: false });
  private readonly providerId: string | undefined;
  private readonly maxRecordBytes: number;
  private readonly allowIncompleteTail: boolean;

  private lineBuffer = "";
  private lineBytes = 0;
  private sawFirstChar = false;

  constructor(options: NdjsonDecoderOptions = {}) {
    this.providerId = options.providerId;
    this.maxRecordBytes = options.maxRecordBytes ?? DEFAULT_MAX_RECORD_BYTES;
    this.allowIncompleteTail = options.allowIncompleteTail ?? false;
  }

  push(chunk: Uint8Array): T[] {
    if (chunk.byteLength === 0) return [];
    const text = this.utf8.decode(chunk, { stream: true });
    return this.consumeText(text);
  }

  finish(): T[] {
    const tail = this.utf8.decode();
    const out = tail.length > 0 ? this.consumeText(tail) : [];
    const remaining = this.lineBuffer.trim();
    this.lineBuffer = "";
    this.lineBytes = 0;

    if (remaining.length > 0) {
      if (this.allowIncompleteTail) {
        return out;
      }
      out.push(this.parseRecord(remaining));
    }
    return out;
  }

  private appendSegment(segment: string): void {
    if (segment.length === 0) return;
    this.lineBytes += Buffer.byteLength(segment, "utf8");
    if (this.lineBytes > this.maxRecordBytes) {
      throw new InvalidProtocolResponseError(
        `NDJSON record exceeded ${this.maxRecordBytes} bytes`,
        {
          ...(this.providerId === undefined ? {} : { providerId: this.providerId }),
          stage: "stream_parse",
        },
      );
    }
    this.lineBuffer = this.lineBuffer.length === 0 ? segment : this.lineBuffer + segment;
  }

  private consumeText(text: string): T[] {
    const out: T[] = [];
    let i = 0;
    if (!this.sawFirstChar && text.length > 0) {
      this.sawFirstChar = true;
      if (text.charCodeAt(0) === 0xfeff) {
        i = 1;
      }
    }

    while (i < text.length) {
      const nl = text.indexOf("\n", i);
      if (nl === -1) {
        this.appendSegment(text.slice(i));
        break;
      }

      const segment = text.slice(i, nl);
      let rawLine: string;
      if (this.lineBuffer.length === 0) {
        if (segment.length > 0) {
          const segBytes = Buffer.byteLength(segment, "utf8");
          if (segBytes > this.maxRecordBytes) {
            throw new InvalidProtocolResponseError(
              `NDJSON record exceeded ${this.maxRecordBytes} bytes`,
              {
                ...(this.providerId === undefined ? {} : { providerId: this.providerId }),
                stage: "stream_parse",
              },
            );
          }
        }
        rawLine = segment;
      } else {
        this.appendSegment(segment);
        rawLine = this.lineBuffer;
        this.lineBuffer = "";
        this.lineBytes = 0;
      }

      const recordText = rawLine.replace(/\r$/, "").trim();
      if (recordText.length > 0) {
        out.push(this.parseRecord(recordText));
      }
      i = nl + 1;
    }

    return out;
  }

  private parseRecord(raw: string): T {
    try {
      return JSON.parse(raw) as T;
    } catch (cause) {
      throw new InvalidProtocolResponseError(
        `Invalid NDJSON record: ${cause instanceof Error ? cause.message : String(cause)}`,
        {
          ...(this.providerId === undefined ? {} : { providerId: this.providerId }),
          stage: "stream_parse",
          cause,
        },
      );
    }
  }
}

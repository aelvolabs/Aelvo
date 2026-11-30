import { InvalidProtocolResponseError } from "../errors/sdk-error.js";

export interface SseEvent {
  readonly event: string;
  readonly data: string;
  readonly id?: string;
  readonly retryMs?: number;
}

export interface SseDecoderOptions {
  readonly providerId?: string;
  readonly maxLineBytes?: number;
  readonly maxEventBytes?: number;
  readonly strictIncompleteTail?: boolean;
}

const DEFAULT_MAX_LINE_BYTES = 1024 * 1024; // 1 MiB
const DEFAULT_MAX_EVENT_BYTES = 8 * 1024 * 1024; // 8 MiB

/**
 * Incremental WHATWG Server-Sent Events parser with stateful UTF-8 decoding,
 * BOM stripping, LF/CRLF/CR handling, multi-line `data:` concatenation, and
 * bounded line/event buffers.
 */
export class SseDecoder {
  private readonly utf8 = new TextDecoder("utf-8", { fatal: false });
  private readonly providerId: string | undefined;
  private readonly maxLineBytes: number;
  private readonly maxEventBytes: number;
  private readonly strictIncompleteTail: boolean;

  private lineBuffer = "";
  private lineBytes = 0;
  private sawFirstChar = false;
  private skipNextLf = false;

  private eventType = "";
  private dataLines: string[] = [];
  private dataBytes = 0;
  private lastEventId: string | undefined;
  private retryMs: number | undefined;
  private hasPendingField = false;

  constructor(options: SseDecoderOptions = {}) {
    this.providerId = options.providerId;
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    this.maxEventBytes = options.maxEventBytes ?? DEFAULT_MAX_EVENT_BYTES;
    this.strictIncompleteTail = options.strictIncompleteTail ?? false;
  }

  push(chunk: Uint8Array): SseEvent[] {
    if (chunk.byteLength === 0) return [];
    const text = this.utf8.decode(chunk, { stream: true });
    return this.consumeText(text);
  }

  finish(): SseEvent[] {
    const tail = this.utf8.decode();
    const events = tail.length > 0 ? this.consumeText(tail) : [];

    if (this.lineBuffer.length > 0) {
      if (this.strictIncompleteTail) {
        throw new InvalidProtocolResponseError("SSE stream ended with an incomplete line", {
          ...(this.providerId === undefined ? {} : { providerId: this.providerId }),
          stage: "stream_parse",
        });
      }
      this.processLine(this.lineBuffer);
      this.lineBuffer = "";
      this.lineBytes = 0;
    }

    const flushed = this.dispatchEvent();
    if (flushed !== undefined) events.push(flushed);
    return events;
  }

  private consumeText(text: string): SseEvent[] {
    const events: SseEvent[] = [];
    let i = 0;

    if (!this.sawFirstChar && text.length > 0) {
      this.sawFirstChar = true;
      if (text.charCodeAt(0) === 0xfeff) {
        i = 1;
      }
    }

    while (i < text.length) {
      const ch = text[i]!;
      if (this.skipNextLf) {
        this.skipNextLf = false;
        if (ch === "\n") {
          i++;
          continue;
        }
      }

      if (ch === "\r" || ch === "\n") {
        if (ch === "\r") this.skipNextLf = true;
        const line = this.lineBuffer;
        this.lineBuffer = "";
        this.lineBytes = 0;
        const evt = this.processLine(line);
        if (evt !== undefined) events.push(evt);
        i++;
        continue;
      }

      this.lineBytes += Buffer.byteLength(ch, "utf8");
      if (this.lineBytes > this.maxLineBytes) {
        throw new InvalidProtocolResponseError(
          `SSE line exceeded ${this.maxLineBytes} bytes`,
          {
            ...(this.providerId === undefined ? {} : { providerId: this.providerId }),
            stage: "stream_parse",
          },
        );
      }
      this.lineBuffer += ch;
      i++;
    }

    return events;
  }

  private processLine(line: string): SseEvent | undefined {
    if (line.length === 0) {
      return this.dispatchEvent();
    }
    if (line.startsWith(":")) {
      return undefined;
    }

    const colonIdx = line.indexOf(":");
    let field: string;
    let value: string;
    if (colonIdx === -1) {
      field = line;
      value = "";
    } else {
      field = line.slice(0, colonIdx);
      value = line.slice(colonIdx + 1);
      if (value.startsWith(" ")) value = value.slice(1);
    }

    switch (field) {
      case "event":
        this.eventType = value;
        this.hasPendingField = true;
        break;
      case "data":
        this.dataBytes += Buffer.byteLength(value, "utf8") + 1;
        if (this.dataBytes > this.maxEventBytes) {
          throw new InvalidProtocolResponseError(
            `SSE event payload exceeded ${this.maxEventBytes} bytes`,
            {
              ...(this.providerId === undefined ? {} : { providerId: this.providerId }),
              stage: "stream_parse",
            },
          );
        }
        this.dataLines.push(value);
        this.hasPendingField = true;
        break;
      case "id":
        if (!value.includes("\0")) {
          this.lastEventId = value;
          this.hasPendingField = true;
        }
        break;
      case "retry":
        if (/^\d+$/.test(value)) {
          this.retryMs = Number(value);
          this.hasPendingField = true;
        }
        break;
      default:
        break;
    }

    return undefined;
  }

  private dispatchEvent(): SseEvent | undefined {
    if (!this.hasPendingField) return undefined;
    const data = this.dataLines.join("\n");
    const eventName = this.eventType || "message";
    const id = this.lastEventId;
    const retryMs = this.retryMs;

    this.eventType = "";
    this.dataLines = [];
    this.dataBytes = 0;
    this.retryMs = undefined;
    this.hasPendingField = false;

    if (data.length === 0 && eventName === "message" && id === undefined && retryMs === undefined) {
      return undefined;
    }

    return {
      event: eventName,
      data,
      ...(id === undefined ? {} : { id }),
      ...(retryMs === undefined ? {} : { retryMs }),
    };
  }
}

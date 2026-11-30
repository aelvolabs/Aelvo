import { describe, expect, it } from "vitest";
import {
  BoundedAsyncQueue,
  InvalidProtocolResponseError,
  NdjsonDecoder,
  ResourceExhaustedError,
  SseDecoder,
} from "../src/index.js";

function splitIntoChunks(bytes: Uint8Array, sizes: readonly number[]): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  let offset = 0;
  let i = 0;
  while (offset < bytes.byteLength) {
    const size = sizes[i % sizes.length] ?? 1;
    chunks.push(bytes.subarray(offset, Math.min(bytes.byteLength, offset + size)));
    offset += size;
    i++;
  }
  return chunks;
}

describe("SSE & NDJSON incremental streaming engines", () => {
  it("parses SSE identically across every single-byte and arbitrary chunk split including split UTF-8", () => {
    const fixture =
      "\uFEFF" +
      ": keep-alive comment\r\n" +
      "event: content_block_delta\r\n" +
      "id: evt_1\r\n" +
      "retry: 1500\r\n" +
      "data: line1 🚀 日本語\r\n" +
      "data: line2\r\n\r\n" +
      "data: [DONE]\n\r" +
      "event: ping\rdata: ok\r\r";

    const bytes = new TextEncoder().encode(fixture);

    // Exhaustive 1-byte split (splits every 4-byte emoji and 3-byte CJK char mid-sequence)
    const dec1 = new SseDecoder();
    const events1 = [];
    for (let i = 0; i < bytes.byteLength; i++) {
      events1.push(...dec1.push(bytes.subarray(i, i + 1)));
    }
    events1.push(...dec1.finish());

    // Variable chunk split
    const decVar = new SseDecoder();
    const eventsVar = [];
    for (const chunk of splitIntoChunks(bytes, [1, 2, 3, 5, 7, 11])) {
      eventsVar.push(...decVar.push(chunk));
    }
    eventsVar.push(...decVar.finish());

    expect(events1).toEqual(eventsVar);
    expect(events1).toEqual([
      {
        event: "content_block_delta",
        id: "evt_1",
        retryMs: 1500,
        data: "line1 🚀 日本語\nline2",
      },
      {
        event: "message",
        id: "evt_1",
        data: "[DONE]",
      },
      {
        event: "ping",
        id: "evt_1",
        data: "ok",
      },
    ]);
  });

  it("enforces bounded SSE line & event sizes and strict incomplete tail policy", () => {
    const oversizedLine = new Uint8Array(new TextEncoder().encode(`data: ${"a".repeat(200)}\n\n`));
    const dec = new SseDecoder({ maxLineBytes: 64 });
    expect(() => dec.push(oversizedLine)).toThrowError(InvalidProtocolResponseError);

    const decEvent = new SseDecoder({ maxEventBytes: 64 });
    expect(() =>
      decEvent.push(new TextEncoder().encode("data: 1234567890123456789012345678901234567890\ndata: 123456789012345678901234567890\n\n")),
    ).toThrowError(InvalidProtocolResponseError);

    const strictTail = new SseDecoder({ strictIncompleteTail: true });
    strictTail.push(new TextEncoder().encode("data: partial"));
    expect(() => strictTail.finish()).toThrowError(InvalidProtocolResponseError);
  });

  it("parses NDJSON incrementally across split UTF-8 chunks and rejects malformed or oversized records", () => {
    const ndjson = '\uFEFF{"text":"hello 🌍"}\r\n\n{"text":"世界","done":true}\n';
    const bytes = new TextEncoder().encode(ndjson);

    const dec = new NdjsonDecoder<{ text: string; done?: boolean }>();
    const out: Array<{ text: string; done?: boolean }> = [];
    for (let i = 0; i < bytes.byteLength; i++) {
      out.push(...dec.push(bytes.subarray(i, i + 1)));
    }
    out.push(...dec.finish());

    expect(out).toEqual([
      { text: "hello 🌍" },
      { text: "世界", done: true },
    ]);

    const bad = new NdjsonDecoder();
    expect(() => bad.push(new TextEncoder().encode('{"broken":\n'))).toThrowError(
      InvalidProtocolResponseError,
    );

    const big = new NdjsonDecoder({ maxRecordBytes: 32 });
    expect(() => big.push(new TextEncoder().encode(`{"k":"${"x".repeat(64)}"}\n`))).toThrowError(
      InvalidProtocolResponseError,
    );

    const incomplete = new NdjsonDecoder({ allowIncompleteTail: false });
    incomplete.push(new TextEncoder().encode('{"partial":1'));
    expect(() => incomplete.finish()).toThrowError(InvalidProtocolResponseError);
  });

  it("enforces bounded memory behavior on BoundedAsyncQueue", async () => {
    const queue = new BoundedAsyncQueue<number>(2);
    queue.push(1);
    queue.push(2);
    expect(() => queue.push(3)).toThrowError(ResourceExhaustedError);
    queue.end();
  });
});

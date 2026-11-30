import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import {
  BoundedAudioBuffer,
  CancellationError,
  InvalidConfigError,
  InvalidRequestError,
  ResourceExhaustedError,
  TimeoutError,
  WebSocketRealtimeTransport,
  audioFormatForInput,
  audioFormatForOutput,
  decodePcmBase64,
  encodePcmBase64,
  validatePcmChunk,
} from "../src/index.js";

const servers: WebSocketServer[] = [];

async function startWsServer(): Promise<{ wss: WebSocketServer; url: string }> {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  servers.push(wss);
  await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
  const addr = wss.address();
  if (!addr || typeof addr === "string") throw new Error("Expected numeric port");
  return { wss, url: `ws://127.0.0.1:${addr.port}` };
}

afterEach(async () => {
  for (const s of servers.splice(0)) {
    for (const c of s.clients) c.terminate();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

describe("WebSocketRealtimeTransport & BoundedAudioBuffer", () => {
  it("connects to loopback ws://, exchanges text/binary frames, and closes cleanly", async () => {
    const { wss, url } = await startWsServer();
    wss.on("connection", (ws) => {
      ws.on("message", (data, isBinary) => {
        if (isBinary) {
          ws.send(data, { binary: true });
        } else {
          ws.send(`echo:${data.toString()}`);
        }
      });
    });

    const transport = new WebSocketRealtimeTransport();
    const conn = await transport.connect({ url: new URL(url) });
    expect(conn.state).toBe("connected");

    await conn.send("hello");
    await conn.send(new Uint8Array([1, 2, 3, 4]));

    const received: string[] = [];
    for await (const frame of conn.events()) {
      if (frame.type === "text") received.push(frame.data);
      if (frame.type === "binary") received.push(`bin:${frame.data.byteLength}`);
      if (received.length === 2) break;
    }
    expect(received).toEqual(["echo:hello", "bin:4"]);
    await conn.close();
    expect(conn.state).toBe("closed");
  });

  it("rejects non-loopback ws:// and redacts secret query params in errors", async () => {
    const transport = new WebSocketRealtimeTransport();
    await expect(
      transport.connect({
        url: new URL("ws://example.com/live?key=super-secret-key-999"),
        extraSecrets: ["super-secret-key-999"],
      }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(InvalidConfigError);
      expect((err as Error).message).not.toContain("super-secret-key-999");
      return true;
    });
  });

  it("enforces connectTimeoutMs and AbortSignal cancellation", async () => {
    const transport = new WebSocketRealtimeTransport();
    const ac = new AbortController();
    ac.abort();
    await expect(
      transport.connect({ url: new URL("ws://127.0.0.1:1"), signal: ac.signal }),
    ).rejects.toBeInstanceOf(CancellationError);

    // Unreachable/non-listening or slow connect timeout
    await expect(
      transport.connect({
        url: new URL("wss://192.0.2.1:443/ws"),
        connectTimeoutMs: 40,
      }),
    ).rejects.toBeInstanceOf(TimeoutError);
  });

  it("rejects oversized inbound frames and enforces maxSendQueueBytes", async () => {
    const { wss, url } = await startWsServer();
    wss.on("connection", (ws) => {
      ws.send("x".repeat(512));
    });

    const transport = new WebSocketRealtimeTransport();
    const conn = await transport.connect({
      url: new URL(url),
      maxInboundMessageBytes: 128,
      maxSendQueueBytes: 64,
    });

    const frames: string[] = [];
    for await (const frame of conn.events()) {
      frames.push(frame.type);
      if (frame.type === "error") {
        expect(frame.error.message).toContain("maxInboundMessageBytes");
        break;
      }
    }
    expect(frames).toContain("error");
    await conn.close();

    // Test maxSendQueueBytes rejection
    const { wss: wss2, url: url2 } = await startWsServer();
    wss2.on("connection", () => {});
    const conn2 = await transport.connect({ url: new URL(url2), maxSendQueueBytes: 16 });
    await expect(conn2.send("a".repeat(32))).rejects.toBeInstanceOf(ResourceExhaustedError);
    await conn2.close();
  });

  it("validates PCM audio formats and enforces BoundedAudioBuffer generation fencing", () => {
    expect(audioFormatForInput("audio/pcm;rate=16000")).toEqual({
      mimeType: "audio/pcm;rate=16000",
      sampleRate: 16_000,
      channels: 1,
      bitsPerSample: 16,
    });
    expect(audioFormatForOutput(undefined).sampleRate).toBe(24_000);
    expect(() => audioFormatForInput("audio/mp3")).toThrow(InvalidRequestError);
    expect(() => validatePcmChunk(new Uint8Array([1, 2, 3]))).toThrow(InvalidRequestError);
    expect(() => validatePcmChunk(new Uint8Array(0))).toThrow(InvalidRequestError);

    const pcm = new Uint8Array([10, 20, 30, 40]);
    expect(decodePcmBase64(encodePcmBase64(pcm))).toEqual(pcm);

    const buf = new BoundedAudioBuffer({
      initialGenerationId: "gen_1",
      maxBytes: 2048,
      maxItems: 2,
      overflowPolicy: "drop_oldest",
    });
    expect(buf.push({ data: pcm, mimeType: "audio/pcm;rate=24000", generationId: "gen_1" })).toBe(true);
    expect(buf.push({ data: pcm, mimeType: "audio/pcm;rate=24000", generationId: "gen_stale" })).toBe(false);
    expect(buf.push({ data: pcm, mimeType: "audio/pcm;rate=24000", generationId: "gen_1" })).toBe(true);
    expect(buf.push({ data: pcm, mimeType: "audio/pcm;rate=24000", generationId: "gen_1" })).toBe(true);
    expect(buf.droppedCount).toBe(1);
    expect(buf.length).toBe(2);

    const cleared = buf.advanceGeneration("gen_2");
    expect(cleared).toBe(2);
    expect(buf.bufferedBytes).toBe(0);
  });
});

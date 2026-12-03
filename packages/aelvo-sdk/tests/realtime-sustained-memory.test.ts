import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { ExplicitCredentialResolver, createAIClient } from "../src/index.js";
import { createOpenAIAdapter } from "../src/providers/openai/index.js";

const servers: WebSocketServer[] = [];

async function startSustainedMockServer(): Promise<{ wss: WebSocketServer; url: string }> {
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

describe("Sustained multi-provider real-time workload & memory stability", () => {
  it("processes 20 OpenAI Realtime sessions x 200 audio frames (4,000 frames) with interruptions and bounded heap growth", async () => {
    const { wss, url } = await startSustainedMockServer();
    const outChunk = Buffer.alloc(480, 7).toString("base64");

    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (msg["type"] === "session.update") {
          ws.send(
            JSON.stringify({
              type: "session.created",
              session: { id: "sustained", audio: { output: { format: { type: "audio/pcm", rate: 24000 } } } },
            }),
          );
          return;
        }
        if (msg["type"] === "input_audio_buffer.append") {
          ws.send(
            JSON.stringify({
              type: "response.output_audio.delta",
              delta: outChunk,
            }),
          );
        }
      });
    });

    const client = createAIClient({
      provider: "openai",
      adapter: createOpenAIAdapter({ realtimeBaseUrl: url }),
      credentials: new ExplicitCredentialResolver({
        openai: { kind: "api_key", apiKey: "sk-sustained" },
      }),
    });

    const baselineHeap = process.memoryUsage().heapUsed;
    let totalReceivedChunks = 0;

    for (let s = 0; s < 20; s += 1) {
      const session = await client.connectRealtime({
        model: "gpt-realtime",
        maxEventQueueItems: 512,
        maxAudioBufferBytes: 128 * 1024,
        audioOverflowPolicy: "drop_oldest",
      });

      const consumer = (async () => {
        let count = 0;
        for await (const evt of session) {
          if (evt.type === "audio_chunk") {
            count += 1;
            totalReceivedChunks += 1;
            if (count === 100) {
              await session.interrupt();
            }
            if (count >= 195) {
              await session.close();
              break;
            }
          }
        }
      })();

      const inputFrame = new Uint8Array(480);
      for (let f = 0; f < 200; f += 1) {
        await session.sendAudio(inputFrame, "audio/pcm;rate=24000");
      }
      await Promise.race([
        consumer,
        new Promise<void>((resolve) => setTimeout(resolve, 250)),
      ]);
      await session.close();
    }

    if (typeof globalThis.gc === "function") {
      globalThis.gc();
    }
    const finalHeap = process.memoryUsage().heapUsed;
    const deltaMb = (finalHeap - baselineHeap) / (1024 * 1024);

    expect(totalReceivedChunks).toBeGreaterThanOrEqual(3_800);
    expect(deltaMb).toBeLessThan(80);
  });
});

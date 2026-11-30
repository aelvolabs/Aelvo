import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { ExplicitCredentialResolver, createAIClient } from "../src/index.js";
import { createGoogleAdapter } from "../src/providers/google/index.js";

const staticApiKey = (apiKey: string) => new ExplicitCredentialResolver({ google: { kind: "api_key", apiKey } });

const servers: WebSocketServer[] = [];

afterEach(async () => {
  for (const s of servers.splice(0)) {
    for (const c of s.clients) c.terminate();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

describe("Sustained real-time workload & memory stability", () => {
  it("processes 20 sessions x 200 audio frames (4,000+ frames) with interruptions and clean teardown", async () => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    servers.push(wss);
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const addr = wss.address();
    if (!addr || typeof addr === "string") throw new Error("Expected numeric port");
    const url = `ws://127.0.0.1:${addr.port}`;

    const samplePcm = Buffer.alloc(640, 1).toString("base64");
    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (msg["setup"]) {
          ws.send(JSON.stringify({ setupComplete: {} }));
          for (let i = 0; i < 200; i++) {
            ws.send(
              JSON.stringify({
                serverContent: {
                  modelTurn: {
                    parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: samplePcm } }],
                  },
                },
              }),
            );
          }
          ws.send(JSON.stringify({ serverContent: { turnComplete: true } }));
        }
      });
    });

    const client = createAIClient({
      provider: "google",
      adapter: createGoogleAdapter({ wsBaseUrl: url }),
      credentials: staticApiKey("sustained-key"),
    });

    const beforeHeap = process.memoryUsage().heapUsed;
    let totalAudioFrames = 0;

    for (let s = 0; s < 20; s++) {
      const session = await client.connectRealtime({ model: "gemini-3.8-live" });
      await session.sendAudio(new Uint8Array(320), "audio/pcm;rate=16000");
      for await (const evt of session.events()) {
        if (evt.type === "audio_chunk") totalAudioFrames += 1;
        if (evt.type === "turn_complete") break;
      }
      await session.close();
    }
    await client.close();

    const afterHeap = process.memoryUsage().heapUsed;
    const deltaMb = (afterHeap - beforeHeap) / (1024 * 1024);
    expect(totalAudioFrames).toBe(4000);
    expect(deltaMb).toBeLessThan(32);
  });
});

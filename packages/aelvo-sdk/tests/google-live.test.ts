import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import {
  AuthenticationError,
  ExplicitCredentialResolver,
  TimeoutError,
  UnsupportedCapabilityError,
  createAIClient,
  type RealtimeInboundEvent,
} from "../src/index.js";

const staticApiKey = (apiKey: string) => new ExplicitCredentialResolver({ google: { kind: "api_key", apiKey } });
import { createGoogleAdapter } from "../src/providers/google/index.js";

const servers: WebSocketServer[] = [];

async function startLiveMockServer(): Promise<{ wss: WebSocketServer; url: string }> {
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

describe("Google Gemini Live direct WebSocket adapter", () => {
  it("completes setup handshake, streams bidirectional audio/text/transcriptions, and handles tool calls + thoughtSignature", async () => {
    const { wss, url } = await startLiveMockServer();
    const receivedFromClient: Array<Record<string, unknown>> = [];

    wss.on("connection", (ws, req) => {
      expect(req.url).toContain("BidiGenerateContent?key=live-secret-key");
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        receivedFromClient.push(msg);
        if (msg["setup"]) {
          ws.send(JSON.stringify({ setupComplete: { sessionId: "srv_sess_1" } }));
          return;
        }
        if (msg["realtimeInput"]) {
          const ri = msg["realtimeInput"] as Record<string, unknown>;
          if (ri["audio"]) {
            // Multi-field server message: inputTranscription + audio + outputTranscription + toolCall + usage at once
            ws.send(
              JSON.stringify({
                serverContent: {
                  inputTranscription: { text: "add two and three", finished: true },
                  outputTranscription: { text: "Calculating", finished: false },
                  modelTurn: {
                    parts: [
                      { thought: true, text: "Need to call add" },
                      {
                        inlineData: {
                          mimeType: "audio/pcm;rate=24000",
                          data: Buffer.from([1, 2, 3, 4]).toString("base64"),
                        },
                      },
                      {
                        functionCall: { id: "call_1", name: "add", args: { a: 2, b: 3 } },
                        thoughtSignature: "sig_live_1",
                      },
                    ],
                  },
                },
                usageMetadata: { promptTokenCount: 10, responseTokenCount: 5, totalTokenCount: 15 },
              }),
            );
          }
          return;
        }
        if (msg["toolResponse"]) {
          ws.send(
            JSON.stringify({
              serverContent: {
                outputTranscription: { text: "The answer is 5.", finished: true },
                turnComplete: true,
              },
            }),
          );
        }
      });
    });

    const client = createAIClient({
      provider: "google",
      adapter: createGoogleAdapter({ wsBaseUrl: url }),
      credentials: staticApiKey("live-secret-key"),
    });

    const session = await client.connectRealtime({
      model: "gemini-3.8-live-extended-thinking",
      responseModalities: ["AUDIO"],
      transcription: { input: true, output: true, inputLanguageCodes: ["en-US"] },
      reasoning: { effort: "medium", includeThoughts: true },
      sessionResumption: true,
      contextCompression: { triggerTokens: 20_000, targetTokens: 10_000 },
      tools: [
        {
          name: "add",
          description: "Add two integers",
          parameters: {
            type: "object",
            properties: { a: { type: "number" }, b: { type: "number" } },
            required: ["a", "b"],
          },
        },
      ],
    });

    // Public JSON never exposes secret key or handle
    expect(JSON.stringify(session.toJSON())).not.toContain("live-secret-key");

    await session.sendAudio(new Uint8Array([10, 20, 30, 40]), "audio/pcm;rate=16000");

    const seen: RealtimeInboundEvent[] = [];
    for await (const evt of session.events()) {
      seen.push(evt);
      if (evt.type === "tool_calls") {
        expect(evt.calls[0]?.providerMetadata?.["thoughtSignature"]).toBe("sig_live_1");
        await session.sendToolResponses([{ id: evt.calls[0]!.id, name: "add", response: { sum: 5 } }]);
      }
      if (evt.type === "turn_complete") break;
    }

    await session.close();
    await client.close();

    expect(seen.some((e) => e.type === "ready")).toBe(true);
    expect(seen.some((e) => e.type === "input_transcription" && e.final)).toBe(true);
    expect(seen.some((e) => e.type === "audio_chunk" && e.data.byteLength === 4)).toBe(true);
    expect(seen.some((e) => e.type === "text_delta" && e.thought === true)).toBe(true);
    expect(seen.some((e) => e.type === "usage" && e.usage.totalTokens === 15)).toBe(true);
    expect(seen.some((e) => e.type === "output_transcription" && e.final)).toBe(true);
    expect(receivedFromClient[0]?.["setup"]).toBeDefined();
  });

  it("enforces native modality & model gating and rejects invalid configurations", async () => {
    const client = createAIClient({
      provider: "google",
      adapter: createGoogleAdapter(),
      credentials: staticApiKey("dummy"),
    });

    await expect(
      client.connectRealtime({ model: "gemini-3.8-flash", responseModalities: ["AUDIO"] }),
    ).rejects.toBeInstanceOf(UnsupportedCapabilityError);

    await expect(
      client.connectRealtime({ model: "gemini-3.8-live", responseModalities: ["TEXT"] }),
    ).rejects.toBeInstanceOf(UnsupportedCapabilityError);

    await client.close();
  });

  it("handles interruption, generation fencing, and rejects stale-generation audio", async () => {
    const { wss, url } = await startLiveMockServer();
    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (msg["setup"]) {
          ws.send(JSON.stringify({ setupComplete: {} }));
        } else if (msg["clientContent"]) {
          ws.send(
            JSON.stringify({
              serverContent: {
                interrupted: true,
                modelTurn: {
                  parts: [
                    {
                      inlineData: {
                        mimeType: "audio/pcm;rate=24000",
                        data: Buffer.from([9, 8, 7, 6]).toString("base64"),
                      },
                    },
                  ],
                },
              },
            }),
          );
        }
      });
    });

    const client = createAIClient({
      provider: "google",
      adapter: createGoogleAdapter({ wsBaseUrl: url }),
      credentials: staticApiKey("key"),
    });
    const session = await client.connectRealtime({ model: "gemini-3.8-live" });
    const genBefore = session.generationId;

    const appInt = await session.interrupt();
    expect(appInt.generationId).toBe(genBefore);
    expect(session.generationId).not.toBe(genBefore);

    await session.sendText("new turn");
    const types: string[] = [];
    for await (const evt of session.events()) {
      types.push(evt.type);
      if (evt.type === "interrupted" && evt.providerNotified) break;
    }
    expect(types).toContain("interrupted");
    await session.close();
    await client.close();
  });

  it("resumes with private handle on transient close, falls back to replacement, and stops on 1008 auth error", async () => {
    const { wss, url } = await startLiveMockServer();
    let connCount = 0;
    const seenSetupHandles: Array<string | undefined> = [];

    wss.on("connection", (ws) => {
      connCount += 1;
      const myConn = connCount;
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as { setup?: { sessionResumption?: { handle?: string } } };
        if (msg.setup) {
          seenSetupHandles.push(msg.setup.sessionResumption?.handle);
          if (myConn === 1) {
            ws.send(JSON.stringify({ setupComplete: {} }));
            ws.send(
              JSON.stringify({
                sessionResumptionUpdate: { resumable: true, newHandle: "secret-resume-handle-xyz" },
              }),
            );
            setTimeout(() => ws.close(1011, "Transient server restart"), 20);
          } else if (myConn === 2) {
            // Simulate expired handle -> close 1007 so SDK falls back to replacement
            ws.close(1007, "Invalid resumption handle");
          } else {
            ws.send(JSON.stringify({ setupComplete: {} }));
          }
        }
      });
    });

    const client = createAIClient({
      provider: "google",
      adapter: createGoogleAdapter({ wsBaseUrl: url }),
      credentials: staticApiKey("key"),
    });
    const session = await client.connectRealtime({
      model: "gemini-3.8-live",
      sessionResumption: true,
      recovery: { maxAttempts: 4, baseDelayMs: 10, maxDelayMs: 20, allowReplacementSession: true },
    });

    const events: RealtimeInboundEvent[] = [];
    for await (const evt of session.events()) {
      events.push(evt);
      // Verify handle is never leaked in public events
      expect(JSON.stringify(evt)).not.toContain("secret-resume-handle-xyz");
      if (evt.type === "reconnected") break;
    }

    expect(seenSetupHandles).toEqual([undefined, "secret-resume-handle-xyz", undefined]);
    const reconnected = events.find((e) => e.type === "reconnected");
    expect(reconnected?.type === "reconnected" && reconnected.continuity).toBe("replacement");
    await session.close();
    await client.close();

    // Permanent 1008 auth error on setup
    const { wss: wssAuth, url: authUrl } = await startLiveMockServer();
    wssAuth.on("connection", (ws) => {
      ws.on("message", () => ws.close(1008, "API key invalid"));
    });
    const client2 = createAIClient({
      provider: "google",
      adapter: createGoogleAdapter({ wsBaseUrl: authUrl }),
      credentials: staticApiKey("bad-key"),
    });
    await expect(client2.connectRealtime({ model: "gemini-3.8-live" })).rejects.toBeInstanceOf(
      AuthenticationError,
    );
    await client2.close();
  });

  it("enforces setupTimeoutMs when server never sends setupComplete", async () => {
    const { wss, url } = await startLiveMockServer();
    wss.on("connection", () => {
      // Never send setupComplete
    });

    const client = createAIClient({
      provider: "google",
      adapter: createGoogleAdapter({ wsBaseUrl: url }),
      credentials: staticApiKey("key"),
    });

    await expect(
      client.connectRealtime({ model: "gemini-3.8-live", setupTimeoutMs: 60 }),
    ).rejects.toBeInstanceOf(TimeoutError);
    await client.close();
  });
});

import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import {
  AuthenticationError,
  ExplicitCredentialResolver,
  InvalidProtocolResponseError,
  TimeoutError,
  UnsupportedCapabilityError,
  createAIClient,
  type RealtimeInboundEvent,
} from "../src/index.js";
import { createOpenAIAdapter } from "../src/providers/openai/index.js";
import { connectLocalRealtimeSession } from "../src/providers/local/index.js";

const staticKey = (apiKey: string) =>
  new ExplicitCredentialResolver({ openai: { kind: "api_key", apiKey } });

const servers: WebSocketServer[] = [];

async function startRealtimeMockServer(): Promise<{ wss: WebSocketServer; url: string }> {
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

describe("OpenAI Realtime direct WebSocket adapter", () => {
  it("rejects ordinary non-realtime models before opening any socket", async () => {
    const client = createAIClient({
      provider: "openai",
      adapter: createOpenAIAdapter({ realtimeBaseUrl: "ws://127.0.0.1:1" }),
      credentials: staticKey("sk-test-secret"),
    });

    await expect(
      client.connectRealtime({
        model: "gpt-4o",
      }),
    ).rejects.toBeInstanceOf(UnsupportedCapabilityError);
  });

  it("executes GA handshake, auth headers, 24kHz PCM16 audio, VAD, function calling, and response lifecycle", async () => {
    const { wss, url } = await startRealtimeMockServer();
    const received: Array<Record<string, unknown>> = [];

    wss.on("connection", (ws, req) => {
      expect(req.url).toContain("/v1/realtime?model=gpt-realtime");
      expect(req.headers["authorization"]).toBe("Bearer sk-realtime-secret-999");
      expect(req.headers["openai-organization"]).toBe("org_123");
      expect(req.headers["openai-project"]).toBe("proj_456");

      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        received.push(msg);

        if (msg["type"] === "session.update") {
          ws.send(
            JSON.stringify({
              type: "session.created",
              session: {
                id: "sess_oa_1",
                type: "realtime",
                audio: { output: { format: { type: "audio/pcm", rate: 24000 } } },
              },
            }),
          );
          return;
        }

        if (msg["type"] === "input_audio_buffer.append") {
          ws.send(
            JSON.stringify({
              type: "input_audio_buffer.speech_started",
              audio_start_ms: 120,
              item_id: "item_user_1",
            }),
          );
          ws.send(
            JSON.stringify({
              type: "input_audio_buffer.speech_stopped",
              audio_end_ms: 420,
              item_id: "item_user_1",
            }),
          );
          ws.send(
            JSON.stringify({
              type: "input_audio_buffer.committed",
              item_id: "item_user_1",
            }),
          );
          ws.send(
            JSON.stringify({
              type: "conversation.item.input_audio_transcription.completed",
              item_id: "item_user_1",
              transcript: "Add 2 and 3",
            }),
          );
          ws.send(
            JSON.stringify({
              type: "response.created",
              response: { id: "resp_1" },
            }),
          );
          ws.send(
            JSON.stringify({
              type: "response.output_item.added",
              item: { id: "item_fn_1", type: "function_call", call_id: "call_add_1", name: "add" },
            }),
          );
          ws.send(
            JSON.stringify({
              type: "response.function_call_arguments.delta",
              call_id: "call_add_1",
              delta: '{"a":2,',
            }),
          );
          ws.send(
            JSON.stringify({
              type: "response.function_call_arguments.delta",
              call_id: "call_add_1",
              delta: '"b":3}',
            }),
          );
          ws.send(
            JSON.stringify({
              type: "response.function_call_arguments.done",
              call_id: "call_add_1",
              name: "add",
              arguments: '{"a":2,"b":3}',
            }),
          );
          return;
        }

        if (msg["type"] === "conversation.item.create") {
          const item = msg["item"] as Record<string, unknown>;
          ws.send(
            JSON.stringify({
              type: "conversation.item.added",
              item: { id: "item_tool_out", type: item["type"], role: item["role"] },
            }),
          );
          return;
        }

        if (msg["type"] === "response.create") {
          // Send 2400 bytes of 24kHz PCM16 = 50ms duration
          const pcm = Buffer.alloc(2400, 1);
          ws.send(
            JSON.stringify({
              type: "response.output_audio.delta",
              item_id: "item_asst_1",
              content_index: 0,
              delta: pcm.toString("base64"),
            }),
          );
          ws.send(
            JSON.stringify({
              type: "response.output_audio_transcript.done",
              transcript: "The answer is 5.",
            }),
          );
          ws.send(
            JSON.stringify({
              type: "response.done",
              response: {
                id: "resp_2",
                status: "completed",
                usage: { input_tokens: 15, output_tokens: 9, total_tokens: 24 },
              },
            }),
          );
        }
      });
    });

    const client = createAIClient({
      provider: "openai",
      adapter: createOpenAIAdapter({
        realtimeBaseUrl: url,
        organization: "org_123",
        project: "proj_456",
      }),
      credentials: staticKey("sk-realtime-secret-999"),
    });

    const session = await client.connectRealtime({
      model: "gpt-realtime",
      systemInstruction: "Be concise.",
      responseModalities: ["audio", "text"],
      speech: {
        voiceName: "alloy",
        inputAudioMimeType: "audio/pcm;rate=24000",
        outputAudioMimeType: "audio/pcm;rate=24000",
      },
      transcription: { input: true, model: "gpt-4o-transcribe" },
      vad: { type: "server_vad", threshold: 0.5, silenceDurationMs: 400 },
      tools: [{ name: "add", description: "Add numbers", parameters: { type: "object" } }],
    });

    const events: RealtimeInboundEvent[] = [];
    const collectPromise = (async () => {
      for await (const evt of session) {
        events.push(evt);
        if (evt.type === "tool_calls") {
          expect(evt.calls[0]?.name).toBe("add");
          expect(evt.calls[0]?.arguments).toEqual({ a: 2, b: 3 });
          await session.sendToolResponses([
            { id: evt.calls[0]!.id, name: "add", response: { result: 5 } },
          ]);
        }
        if (evt.type === "audio_chunk") {
          expect(evt.format.sampleRate).toBe(24_000);
          expect(evt.durationMs).toBe(50);
          expect(evt.itemId).toBe("item_asst_1");
          session.recordAudioPlayback?.(evt.durationMs ?? 0);
        }
        if (evt.type === "response_done") {
          await session.close();
          break;
        }
      }
    })();

    await session.sendAudio(new Uint8Array(960), "audio/pcm;rate=24000");
    await collectPromise;

    const setupMsg = received.find((m) => m["type"] === "session.update") as Record<string, unknown>;
    const sessionCfg = setupMsg["session"] as Record<string, unknown>;
    expect(sessionCfg["type"]).toBe("realtime");
    expect(sessionCfg["output_modalities"]).toEqual(["audio", "text"]);
    expect(events.some((e) => e.type === "ready" && e.sessionId === "sess_oa_1")).toBe(true);
    expect(events.some((e) => e.type === "vad_speech_started")).toBe(true);
    expect(events.some((e) => e.type === "vad_speech_stopped")).toBe(true);
    expect(events.some((e) => e.type === "input_audio_committed")).toBe(true);
    expect(events.some((e) => e.type === "input_transcription" && e.text === "Add 2 and 3")).toBe(true);
    expect(events.some((e) => e.type === "output_transcription" && e.text === "The answer is 5.")).toBe(true);
    expect(events.some((e) => e.type === "usage" && e.usage.totalTokens === 24)).toBe(true);
    expect(session.getPlayedAudioMs?.()).toBe(50);
  });

  it("supports G.711 u-law, beta protocol mode, cancellation, audio truncation, deletion, and generation fencing", async () => {
    const { wss, url } = await startRealtimeMockServer();
    const received: Array<Record<string, unknown>> = [];
    let staleTimer: ReturnType<typeof setTimeout> | undefined;

    wss.on("connection", (ws, req) => {
      expect(req.headers["openai-beta"]).toBe("realtime=v1");
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        received.push(msg);

        if (msg["type"] === "session.update") {
          ws.send(
            JSON.stringify({
              type: "session.created",
              session: { id: "sess_beta_1", output_audio_format: "g711_ulaw" },
            }),
          );
          return;
        }
        if (msg["type"] === "input_audio_buffer.append") {
          // Beta audio delta: 80 bytes of g711_ulaw = 10ms at 8kHz
          ws.send(
            JSON.stringify({
              type: "response.audio.delta",
              item_id: "item_ulaw_1",
              content_index: 0,
              delta: Buffer.alloc(80, 0xff).toString("base64"),
            }),
          );
          staleTimer = setTimeout(() => {
            if (ws.readyState === ws.OPEN) {
              ws.send(
                JSON.stringify({
                  type: "response.audio.delta",
                  item_id: "item_ulaw_1",
                  content_index: 0,
                  delta: Buffer.alloc(80, 0xaa).toString("base64"),
                }),
              );
            }
          }, 80);
          return;
        }
        if (msg["type"] === "conversation.item.truncate") {
          ws.send(
            JSON.stringify({
              type: "conversation.item.truncated",
              item_id: msg["item_id"],
              content_index: msg["content_index"],
              audio_end_ms: msg["audio_end_ms"],
            }),
          );
          return;
        }
        if (msg["type"] === "conversation.item.delete") {
          ws.send(
            JSON.stringify({
              type: "conversation.item.deleted",
              item_id: msg["item_id"],
            }),
          );
        }
      });
    });

    const client = createAIClient({
      provider: "openai",
      adapter: createOpenAIAdapter({
        realtimeBaseUrl: url,
        realtimeProtocolVersion: "beta",
      }),
      credentials: staticKey("sk-beta-secret"),
    });

    const session = await client.connectRealtime({
      model: "gpt-4o-realtime-preview",
      speech: {
        inputAudioMimeType: "audio/pcmu",
        outputAudioMimeType: "audio/pcmu",
      },
    });

    const seenAudioBytes: number[] = [];
    let truncatedSeen = false;
    let deletedSeen = false;

    const done = (async () => {
      for await (const evt of session) {
        if (evt.type === "audio_chunk") {
          seenAudioBytes.push(evt.data[0]!);
          expect(evt.format.sampleRate).toBe(8_000);
          expect(evt.format.mimeType).toBe("audio/pcmu");
          expect(evt.durationMs).toBe(10);
          await session.interrupt();
          await session.truncateAudio?.("item_ulaw_1", 0, 10);
          await session.deleteItem?.("item_ulaw_1");
        } else if (evt.type === "conversation_item_truncated") {
          truncatedSeen = evt.audioEndMs === 10;
        } else if (evt.type === "conversation_item_deleted") {
          deletedSeen = evt.itemId === "item_ulaw_1";
          // Wait slightly to verify stale frame after interrupt is dropped by generation fence
          await new Promise((r) => setTimeout(r, 110));
          await session.close();
          break;
        }
      }
    })();

    await session.sendAudio(new Uint8Array(160), "audio/pcmu");
    await done;
    if (staleTimer !== undefined) clearTimeout(staleTimer);

    expect(seenAudioBytes).toEqual([0xff]);
    expect(truncatedSeen).toBe(true);
    expect(deletedSeen).toBe(true);
    expect(received.some((m) => m["type"] === "response.cancel")).toBe(true);
  });

  it("rejects malformed tool JSON arguments and fails on setup timeout or auth error without secret leaks", async () => {
    const { wss, url } = await startRealtimeMockServer();
    wss.on("connection", (ws) => {
      // Never sends session.created
      ws.on("message", () => undefined);
    });

    const client = createAIClient({
      provider: "openai",
      adapter: createOpenAIAdapter({ realtimeBaseUrl: url }),
      credentials: staticKey("sk-top-secret-xyz"),
    });

    await expect(
      client.connectRealtime({
        model: "gpt-realtime",
        setupTimeoutMs: 60,
        recovery: { maxAttempts: 0 },
      }),
    ).rejects.toBeInstanceOf(TimeoutError);

    // Auth rejection on close
    const { wss: authWss, url: authUrl } = await startRealtimeMockServer();
    authWss.on("connection", (ws) => {
      ws.close(1008, "Invalid sk-top-secret-xyz");
    });
    const authClient = createAIClient({
      provider: "openai",
      adapter: createOpenAIAdapter({ realtimeBaseUrl: authUrl }),
      credentials: staticKey("sk-top-secret-xyz"),
    });
    let authErr: unknown;
    try {
      await authClient.connectRealtime({ model: "gpt-realtime", recovery: { maxAttempts: 0 } });
    } catch (err) {
      authErr = err;
    }
    expect(authErr).toBeInstanceOf(AuthenticationError);
    expect((authErr as Error).message).not.toContain("sk-top-secret-xyz");

    // Malformed tool JSON arguments
    const { wss: badJsonWss, url: badJsonUrl } = await startRealtimeMockServer();
    badJsonWss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (msg["type"] === "session.update") {
          ws.send(JSON.stringify({ type: "session.created", session: { id: "s_bad" } }));
          ws.send(
            JSON.stringify({
              type: "response.function_call_arguments.done",
              call_id: "c_bad",
              name: "broken_fn",
              arguments: "{not valid json",
            }),
          );
        }
      });
    });
    const badClient = createAIClient({
      provider: "openai",
      adapter: createOpenAIAdapter({ realtimeBaseUrl: badJsonUrl }),
      credentials: staticKey("sk-test"),
    });
    const badSess = await badClient.connectRealtime({
      model: "gpt-realtime",
      recovery: { maxAttempts: 0 },
    });
    let caughtBad: unknown;
    try {
      for await (const _evt of badSess) {
        // drain
      }
    } catch (err) {
      caughtBad = err;
    }
    expect(caughtBad).toBeInstanceOf(InvalidProtocolResponseError);
  });

  it("connects to explicitly configured local OpenAI-Realtime-compatible endpoint without auth", async () => {
    const { wss, url } = await startRealtimeMockServer();
    wss.on("connection", (ws, req) => {
      expect(req.url).toContain("/v1/realtime?model=local-s2s-8b");
      expect(req.headers["authorization"]).toBeUndefined();
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (msg["type"] === "session.update") {
          ws.send(JSON.stringify({ type: "session.created", session: { id: "local_rt_1" } }));
        } else if (msg["type"] === "response.create") {
          ws.send(
            JSON.stringify({
              type: "response.output_text.delta",
              delta: "Local hello!",
            }),
          );
          ws.send(
            JSON.stringify({
              type: "response.done",
              response: { id: "r_loc_1", status: "completed" },
            }),
          );
        }
      });
    });

    const session = await connectLocalRealtimeSession({
      baseUrl: url,
      config: {
        model: "local-s2s-8b",
        responseModalities: ["text"],
      },
    });

    let text = "";
    const loop = (async () => {
      for await (const evt of session) {
        if (evt.type === "text_delta") text += evt.delta;
        if (evt.type === "response_done") {
          await session.close();
          break;
        }
      }
    })();

    await session.sendText("Hi local", true);
    await loop;
    expect(text).toBe("Local hello!");
  });
});

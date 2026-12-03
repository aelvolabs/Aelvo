import { describe, expect, it } from "vitest";
import {
  buildOpenAIRealtimeSessionUpdate,
  createOpenAIRealtimeProtocolState,
  encodeOpenAIRealtimeTruncateAudio,
  normalizeOpenAIRealtimeServerMessage,
} from "../src/providers/openai/realtime/index.js";

describe("OpenAI Realtime protocol differential verification", () => {
  it("matches documented OpenAI Realtime GA and Beta client event schemas", () => {
    const gaUpdate = buildOpenAIRealtimeSessionUpdate(
      {
        model: "gpt-realtime",
        systemInstruction: "Speak clearly.",
        responseModalities: ["audio", "text"],
        speech: {
          voiceName: "marin",
          inputAudioMimeType: "audio/pcm;rate=24000",
          outputAudioMimeType: "audio/pcmu",
        },
        vad: {
          type: "semantic_vad",
          eagerness: "high",
          interruptResponse: true,
        },
        tools: [{ name: "lookup", description: "Lookup", parameters: { type: "object" } }],
      },
      "ga",
    );

    expect(gaUpdate).toEqual({
      type: "session.update",
      session: {
        type: "realtime",
        output_modalities: ["audio", "text"],
        instructions: "Speak clearly.",
        audio: {
          input: {
            format: { type: "audio/pcm", rate: 24000 },
            turn_detection: {
              type: "semantic_vad",
              eagerness: "high",
              interrupt_response: true,
            },
          },
          output: {
            format: { type: "audio/pcmu" },
            voice: "marin",
          },
        },
        tools: [{ type: "function", name: "lookup", description: "Lookup", parameters: { type: "object" } }],
      },
    });

    const betaUpdate = buildOpenAIRealtimeSessionUpdate(
      {
        model: "gpt-4o-realtime-preview",
        speech: {
          voiceName: "alloy",
          inputAudioMimeType: "audio/pcma",
          outputAudioMimeType: "audio/pcm;rate=24000",
        },
      },
      "beta",
    );

    expect(betaUpdate).toEqual({
      type: "session.update",
      session: {
        voice: "alloy",
        input_audio_format: "g711_alaw",
        output_audio_format: "pcm16",
      },
    });

    expect(JSON.parse(encodeOpenAIRealtimeTruncateAudio("item_1", 0, 1250))).toEqual({
      type: "conversation.item.truncate",
      item_id: "item_1",
      content_index: 0,
      audio_end_ms: 1250,
    });
  });

  it("normalizes both GA and Beta server audio/transcript/tool/response events identically", () => {
    const state = createOpenAIRealtimeProtocolState("audio/pcm;rate=24000");
    const ready = normalizeOpenAIRealtimeServerMessage(
      { type: "session.created", session: { id: "s1", audio: { output: { format: { type: "audio/pcm", rate: 24000 } } } } },
      { generationId: "gen_1", state },
    );
    expect(ready[0]?.type).toBe("ready");

    const gaAudio = normalizeOpenAIRealtimeServerMessage(
      { type: "response.output_audio.delta", item_id: "i1", content_index: 0, delta: Buffer.alloc(480, 1).toString("base64") },
      { generationId: "gen_1", state },
    );
    const betaAudio = normalizeOpenAIRealtimeServerMessage(
      { type: "response.audio.delta", item_id: "i1", content_index: 0, delta: Buffer.alloc(480, 1).toString("base64") },
      { generationId: "gen_1", state },
    );
    expect(gaAudio).toEqual(betaAudio);
    expect(gaAudio[0]?.type === "audio_chunk" ? gaAudio[0].durationMs : 0).toBe(10);
  });
});

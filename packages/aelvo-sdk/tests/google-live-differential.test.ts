import { describe, expect, it } from "vitest";
import { normalizeLiveMessage } from "../../../src/intelligence/providers/google/live/protocol.js";
import { encodeLiveAudio, decodeLiveAudio } from "../../../src/intelligence/providers/google/live/audio.js";
import {
  decodePcmBase64,
  encodePcmBase64,
} from "../src/index.js";
import { normalizeGeminiLiveServerMessage } from "../src/providers/google/index.js";

describe("Differential parity: @aelvo/sdk Gemini Live vs AELVO Google Live protocol", () => {
  it("matches audio PCM base64 encoding/decoding and multi-field server message normalization", () => {
    const pcm = new Uint8Array([0, 1, 255, 127, 42, 0, 128, 200]);
    expect(encodePcmBase64(pcm)).toBe(encodeLiveAudio(pcm));
    expect(Buffer.from(decodePcmBase64(encodePcmBase64(pcm)))).toEqual(decodeLiveAudio(encodeLiveAudio(pcm)));

    const serverMsg = {
      setupComplete: { sessionId: "s_diff_1" },
      serverContent: {
        modelTurn: {
          parts: [
            { text: "Hello", thought: true },
            { inlineData: { mimeType: "audio/pcm;rate=24000", data: encodePcmBase64(pcm) } },
            { functionCall: { id: "fn_1", name: "lookup", args: { q: "test" } }, thoughtSignature: "sig_d" },
          ],
        },
        inputTranscription: { text: "hi", finished: true },
        outputTranscription: { text: "hello", finished: true },
        generationComplete: true,
        turnComplete: true,
      },
      toolCallCancellation: { ids: ["fn_old"] },
      usageMetadata: { promptTokenCount: 12, responseTokenCount: 8, totalTokenCount: 20, thoughtsTokenCount: 3 },
      goAway: { timeLeft: "4.5s" },
      sessionResumptionUpdate: { resumable: true, newHandle: "h_123" },
    };

    const legacyEvents = normalizeLiveMessage(serverMsg as never, { generationId: "gen_1" });
    const sdkDecoded = normalizeGeminiLiveServerMessage(JSON.stringify(serverMsg), { generationId: "gen_1" });

    expect(sdkDecoded.privateResumptionHandle).toBe("h_123");
    // Both must preserve all fields without mutually exclusive truncation
    expect(legacyEvents.map((e) => e.type)).toEqual([
      "setup_complete",
      "text",
      "audio",
      "input_transcription",
      "output_transcription",
      "generation_complete",
      "turn_complete",
      "function_call",
      "function_call_cancellation",
      "usage",
      "connection_expiring",
      "resumption_update",
    ]);
    expect(sdkDecoded.events.map((e) => e.type)).toEqual([
      "ready",
      "text_delta",
      "audio_chunk",
      "input_transcription",
      "output_transcription",
      "generation_complete",
      "turn_complete",
      "tool_calls",
      "tool_call_cancellation",
      "usage",
      "go_away",
      "resumption_update",
    ]);

    const goAway = sdkDecoded.events.find((e) => e.type === "go_away");
    expect(goAway?.type === "go_away" && goAway.timeLeftMs).toBe(4500);
  });
});

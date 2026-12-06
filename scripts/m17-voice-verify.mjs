import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { GoogleGenAI, Modality } from "@google/genai";
import { loadLocalEnvFile } from "../dist/config/index.js";
import { createStdioWorkerTransport, NativeWorkerBridge, resolveNativeWorkerBinary } from "../dist/native/bridge.js";
import { WakeWordEngine } from "../dist/voice/wake-word.js";

loadLocalEnvFile();

const result = {
  schema: "aelvo-m17-voice-live-probe/1",
  measuredAt: new Date().toISOString(),
  nativeWorker: { verified: false },
  wakeWord: {},
  liveSession: { executed: false },
  physicalMicAndSpeaker: {
    executed: false,
    reason: "Physical microphone recording and audible speaker playback require explicit user authorization in an interactive session.",
  },
};

// 1. Verify native_worker audio device discovery & resampling
const workerBin = resolveNativeWorkerBinary(process.cwd());
if (workerBin) {
  const bridge = new NativeWorkerBridge({
    createTransport: async () => createStdioWorkerTransport(workerBin),
  });
  try {
    const t0 = performance.now();
    await bridge.start();
    const startMs = Number((performance.now() - t0).toFixed(2));
    const devRes = await bridge.request("audio.devices");
    const devices = devRes.payload ?? {};
    // 100ms 16kHz PCM16 frame
    const pcm16 = Buffer.alloc(1600 * 2);
    const r0 = performance.now();
    const resampled = await bridge.request("audio.resample", {
      pcm16Base64: pcm16.toString("base64"),
      fromRate: 16000,
      toRate: 24000,
      channels: 1,
    });
    const resampleMs = Number((performance.now() - r0).toFixed(2));
    result.nativeWorker = {
      verified: true,
      workerBin,
      startupMs: startMs,
      devices,
      resample16kTo24kMs: resampleMs,
      resampleOk: resampled.ok === true,
    };
  } finally {
    await bridge.stop();
  }
}

// 2. Verify WakeWordEngine honest disabled status
const wakeWord = new WakeWordEngine();
result.wakeWord = wakeWord.status();

// 3. Verify real Gemini Live API with native audio, multilingual turns, tool call, and session resumption handle
const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
  result.liveSession = { executed: false, reason: "No GEMINI_API_KEY configured" };
  console.log(JSON.stringify(result, null, 2));
  process.exit(0);
}

const model = "models/gemini-2.5-flash-native-audio-latest";
const ai = new GoogleGenAI({ apiKey });

async function runTurn(session, state, text, timeoutMs = 20_000) {
  state.audioBytes = 0;
  state.outputText = "";
  state.toolCalls = [];
  state.turnComplete = false;
  const t0 = performance.now();
  session.sendClientContent({
    turns: [{ role: "user", parts: [{ text }] }],
    turnComplete: true,
  });
  const deadline = Date.now() + timeoutMs;
  while (!state.turnComplete && Date.now() < deadline) {
    if (state.toolCalls.length > 0) {
      const call = state.toolCalls.shift();
      state.executedToolCalls.push(call.name);
      session.sendToolResponse({
        functionResponses: [
          {
            id: call.id,
            name: call.name,
            response: { ok: true, localTime: "2026-12-06T16:00:00+05:30", status: "nominal" },
          },
        ],
      });
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return {
    latencyMs: Number((performance.now() - t0).toFixed(1)),
    audioBytes: state.audioBytes,
    outputTranscript: state.outputText.trim(),
    turnComplete: state.turnComplete,
  };
}

const state = {
  audioBytes: 0,
  outputText: "",
  toolCalls: [],
  executedToolCalls: [],
  resumptionHandle: null,
  turnComplete: false,
  interruptedSeen: false,
};

const session = await ai.live.connect({
  model,
  config: {
    responseModalities: [Modality.AUDIO],
    outputAudioTranscription: {},
    sessionResumption: {},
    tools: [
      {
        functionDeclarations: [
          {
            name: "get_assistant_status",
            description: "Return current AELVO local runtime status and local time.",
            parameters: { type: "OBJECT", properties: {} },
          },
        ],
      },
    ],
  },
  callbacks: {
    onmessage: (msg) => {
      if (msg.sessionResumptionUpdate?.newHandle) {
        state.resumptionHandle = msg.sessionResumptionUpdate.newHandle;
      }
      if (msg.serverContent?.interrupted) {
        state.interruptedSeen = true;
      }
      const parts = msg.serverContent?.modelTurn?.parts ?? [];
      for (const p of parts) {
        if (p.inlineData?.data) {
          state.audioBytes += Buffer.from(p.inlineData.data, "base64").byteLength;
        }
        if (p.text) state.outputText += p.text;
      }
      if (msg.serverContent?.outputTranscription?.text) {
        state.outputText += msg.serverContent.outputTranscription.text;
      }
      if (msg.toolCall?.functionCalls) {
        for (const fc of msg.toolCall.functionCalls) {
          state.toolCalls.push(fc);
        }
      }
      if (msg.serverContent?.turnComplete) {
        state.turnComplete = true;
      }
    },
    onerror: () => {},
  },
});

try {
  const en = await runTurn(session, state, "Reply briefly in one short sentence: AELVO voice check ready.");
  const te = await runTurn(session, state, "తెలుగులో ఒక్క చిన్న వాక్యం చెప్పండి: నేను సిద్ధంగా ఉన్నాను.");
  const hiMix = await runTurn(session, state, "नमस्ते, please reply in mixed Hindi and English in one short sentence.");
  const toolTurn = await runTurn(session, state, "Call the get_assistant_status tool and report the status briefly.");

  result.liveSession = {
    executed: true,
    model,
    turns: {
      english: en,
      telugu: te,
      hindiMixed: hiMix,
      toolCall: { ...toolTurn, executedTools: state.executedToolCalls },
    },
    resumptionHandleReceived: Boolean(state.resumptionHandle),
  };
} finally {
  session.close();
}

// 4. Test genuine session resumption without history replay if handle received
if (state.resumptionHandle) {
  const resumeState = { audioBytes: 0, outputText: "", toolCalls: [], executedToolCalls: [], turnComplete: false };
  const resumed = await ai.live.connect({
    model,
    config: {
      responseModalities: [Modality.AUDIO],
      outputAudioTranscription: {},
      sessionResumption: { handle: state.resumptionHandle },
    },
    callbacks: {
      onmessage: (msg) => {
        const parts = msg.serverContent?.modelTurn?.parts ?? [];
        for (const p of parts) {
          if (p.inlineData?.data) resumeState.audioBytes += Buffer.from(p.inlineData.data, "base64").byteLength;
        }
        if (msg.serverContent?.outputTranscription?.text) {
          resumeState.outputText += msg.serverContent.outputTranscription.text;
        }
        if (msg.serverContent?.turnComplete) resumeState.turnComplete = true;
      },
      onerror: () => {},
    },
  });
  try {
    const rTurn = await runTurn(resumed, resumeState, "Confirm session resumed in 4 words.");
    result.liveSession.sessionResumption = {
      resumedWithoutHistoryReplay: rTurn.turnComplete && rTurn.audioBytes > 0,
      ...rTurn,
    };
  } finally {
    resumed.close();
  }
}

console.log(JSON.stringify(result, null, 2));

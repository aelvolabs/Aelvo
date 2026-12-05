import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AelvoApplication } from "../../src/app.js";
import type { LiveTransport, LiveTransportConnectRequest } from "../../src/intelligence/providers/google/live/transport.js";
import { resolveNativeWorkerBinary } from "../../src/native/bridge.js";
import { BoundedPreRollBuffer, WakeWordEngine } from "../../src/voice/wake-word.js";
import { testConfig } from "./helpers.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFakeLiveTransport() {
  const interruptedCalls: number[] = [];
  const audioSent: Buffer[] = [];
  const toolResponses: unknown[] = [];
  let activeCallbacks: LiveTransportConnectRequest["callbacks"] | undefined;

  const transport: LiveTransport = {
    async connect(req) {
      activeCallbacks = req.callbacks;
      queueMicrotask(() => {
        req.callbacks.onOpen?.();
        req.callbacks.onMessage({ setupComplete: {} });
      });
      return {
        sendClientContent() {},
        sendRealtimeInput(params) {
          if (params.media?.data) {
            audioSent.push(Buffer.from(params.media.data, "base64"));
          }
        },
        sendToolResponse(params) {
          toolResponses.push(params.functionResponses);
        },
        interrupt() {
          interruptedCalls.push(Date.now());
        },
        close() {
          activeCallbacks?.onClose?.(1000, "closed");
        },
      };
    },
  };

  return {
    transport,
    interruptedCalls,
    audioSent,
    toolResponses,
    emitServerAudio(pcm24k: Buffer) {
      activeCallbacks?.onMessage({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: pcm24k.toString("base64") } }],
          },
        },
      });
    },
    emitTurnComplete() {
      activeCallbacks?.onMessage({ serverContent: { turnComplete: true } });
    },
    emitToolCall(id: string, name: string, args: Record<string, unknown>) {
      activeCallbacks?.onMessage({
        toolCall: { functionCalls: [{ id, name, args }] },
      });
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("M12C — Local WakeWordEngine & BoundedPreRollBuffer", () => {
  it("enforces bounded pre-roll, honest model availability, echo suppression, and permission revocation", () => {
    const preRoll = new BoundedPreRollBuffer(100, 16_000); // 100ms = 1600 samples = 3200 bytes
    preRoll.push(Buffer.alloc(2000, 1));
    preRoll.push(Buffer.alloc(2000, 2));
    expect(preRoll.byteLength()).toBe(3200);

    // Default unconfigured wake-word must report modelVerified=false
    const defaultWw = new WakeWordEngine({ enabled: true });
    const st0 = defaultWw.startStandby();
    expect(st0.modelConfigured).toBe(false);
    expect(st0.modelVerified).toBe(false);
    expect(st0.standbyActive).toBe(false);

    // Injected test scorer verifies threshold, echo suppression, and revocation
    let score = 0.72;
    const ww = new WakeWordEngine(
      { enabled: true, backend: "injected_test", sensitivity: 0.65, preRollMs: 200 },
      () => score,
    );
    expect(ww.startStandby().standbyActive).toBe(true);

    // Suppressed during assistant playback unless high confidence
    expect(ww.processStandbyFrame(Buffer.alloc(640), { assistantSpeaking: true })).toBeUndefined();
    expect(ww.status().falseTriggersSuppressed).toBe(1);

    // Triggers when not echoing
    score = 0.85;
    const hit = ww.processStandbyFrame(Buffer.alloc(640), { assistantSpeaking: false });
    expect(hit?.phrase).toBe("Hey AELVO");
    expect(hit?.preRollPcm16.byteLength).toBe(1280);

    // Permission revocation stops standby and clears pre-roll
    ww.revokePermission();
    expect(ww.status().enabled).toBe(false);
    expect(ww.status().standbyActive).toBe(false);
    expect(ww.status().preRollSamples).toBe(0);
  });
});

describe("M12D/E/F — VoiceSessionController, Interruption, Privacy & Governance", () => {
  it("enforces activation, duplicate start, privacy revocation, and emergency stop boundaries", async () => {
    const root = makeTempDir("aelvo-m12-boundaries-");
    const fake = createFakeLiveTransport();
    const app = await AelvoApplication.create({
      config: {
        ...testConfig(root, join(root, ".aelvo")),
        apiKey: "AIzaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        liveModel: "gemini-2.5-flash-native-audio-preview-12-2025",
      },
      liveTransport: fake.transport,
    });

    try {
      const snap0 = app.voice.snapshot();
      expect(snap0.state).toBe("disabled");
      expect(snap0.privacy.persistRawAudio).toBe(false);

      await app.voice.start({
        mode: "manual",
        model: "gemini-2.5-flash-native-audio-preview-12-2025",
        enableNativeAudio: false,
      });
      expect(app.voice.getState()).toBe("listening");

      // Duplicate activation must fail cleanly
      await expect(
        app.voice.start({
          mode: "manual",
          model: "gemini-2.5-flash-native-audio-preview-12-2025",
          enableNativeAudio: false,
        }),
      ).rejects.toThrow(/already active/i);

      // Revoking audioTransmissionAllowed blocks sendAudioChunk
      await app.voice.updatePrivacyPolicy({ audioTransmissionAllowed: false });
      expect(() => app.voice.sendAudioChunk(Buffer.alloc(640))).toThrow(/disabled by privacy policy/i);

      // Emergency stop terminates active voice session and blocks restart
      await app.activateEmergencyStop("user", "test emergency");
      await new Promise((r) => setTimeout(r, 20));
      expect(app.voice.getState()).toBe("disabled");
      await expect(
        app.voice.start({
          mode: "manual",
          model: "gemini-2.5-flash-native-audio-preview-12-2025",
          enableNativeAudio: false,
        }),
      ).rejects.toThrow(/Emergency stop/i);
    } finally {
      app.close();
    }
  });

  it("wires interruption, stale-generation rejection, and governed tool approval through app.voice", async () => {
    const root = makeTempDir("aelvo-m12-gov-");
    const fake = createFakeLiveTransport();
    const app = await AelvoApplication.create({
      config: {
        ...testConfig(root, join(root, ".aelvo")),
        apiKey: "AIzaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        liveModel: "gemini-2.5-flash-native-audio-preview-12-2025",
        autonomy: "supervised" as const,
        tools: {
          timeoutMs: 5_000,
          maxOutputBytes: 64_000,
          allowProcessExec: true,
          allowNetwork: false,
        },
      },
      liveTransport: fake.transport,
    });

    try {
      await app.voice.start({
        mode: "continuous",
        model: "gemini-2.5-flash-native-audio-preview-12-2025",
        enableNativeAudio: false,
      });
      expect(app.voice.getState()).toBe("listening");

      // Assistant emits audio -> transitions to assistant_speaking
      fake.emitServerAudio(Buffer.alloc(960, 1));
      await new Promise((r) => setTimeout(r, 25));
      expect(app.voice.getState()).toBe("assistant_speaking");

      // Barge-in interrupt notifies Live transport and resets state to listening
      const genBefore = app.audio.getPlaybackGeneration();
      const res = await app.voice.interrupt("barge_in");
      expect(res.playbackGeneration).toBe(genBefore + 1);
      expect(fake.interruptedCalls.length).toBe(1);
      expect(app.voice.getState()).toBe("listening");

      // Stale-generation playback audio is rejected by NativeAudioController
      expect(app.audio.submitPlaybackAudio(Buffer.alloc(640), genBefore)).toBe(false);

      // Trigger governed write_file tool from Live session -> awaiting_approval -> app.resolveApproval
      fake.emitToolCall("call-m12-1", "execute_process", {
        executable: "git",
        args: ["--version"],
      });
      const deadline = Date.now() + 2000;
      while (app.voice.getState() !== "awaiting_approval" && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(app.voice.getState()).toBe("awaiting_approval");
      const approvalId = app.voice.snapshot().pendingApprovalId!;
      expect(approvalId).toBeTruthy();

      await app.resolveApproval(approvalId, true, "user");
      const respDeadline = Date.now() + 2500;
      while (fake.toolResponses.length === 0 && Date.now() < respDeadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      if (fake.toolResponses.length === 0) {
        throw new Error(`No toolResponses; voice=${JSON.stringify(app.voice.snapshot())}`);
      }
      expect(fake.toolResponses.length).toBeGreaterThanOrEqual(1);

      fake.emitTurnComplete();
      await new Promise((r) => setTimeout(r, 25));
      expect(app.voice.getState()).toBe("listening");
    } finally {
      await app.voice.stop("test_done");
      app.close();
    }
  });

  const workerBin = resolveNativeWorkerBinary(process.cwd());
  it.runIf(Boolean(workerBin))(
    "sustains 100 voice turn/interruption cycles with real compiled native_worker and bounded memory",
    async () => {
      const root = makeTempDir("aelvo-m12-sustained-");
      const fake = createFakeLiveTransport();
      const app = await AelvoApplication.create({
        config: {
        ...testConfig(root, join(root, ".aelvo")),
        apiKey: "AIzaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        liveModel: "gemini-2.5-flash-native-audio-preview-12-2025",
      },
        liveTransport: fake.transport,
      });

      try {
        await app.native.start();
        await app.voice.start({
        mode: "continuous",
        model: "gemini-2.5-flash-native-audio-preview-12-2025",
        enableNativeAudio: false,
      });

        const pcmChunk24k = Buffer.alloc(960); // 20ms @ 24kHz
        const heapBefore = process.memoryUsage().heapUsed;
        for (let i = 0; i < 100; i++) {
          const gen = app.audio.getPlaybackGeneration();
          app.audio.submitPlaybackAudio(pcmChunk24k, gen);
          await app.voice.interrupt(`cycle_${i}`);
        }
        const status = await app.audio.getPlaybackStatus();
        const heapAfter = process.memoryUsage().heapUsed;
        const heapDeltaMb = (heapAfter - heapBefore) / (1024 * 1024);

        expect(status?.overruns ?? 0).toBe(0);
        expect(heapDeltaMb).toBeLessThan(30);
      } finally {
        await app.voice.stop("sustained_done");
        app.close();
      }
    },
  );
});

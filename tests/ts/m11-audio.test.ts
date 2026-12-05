import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { NativeAudioController } from "../../src/native/audio-controller.js";
import {
  createStdioWorkerTransport,
  NativeWorkerBridge,
  resolveNativeWorkerBinary,
} from "../../src/native/bridge.js";
import { encodeMediaFrame } from "../../src/native/protocol.js";
import { PolicyService } from "../../src/security/policies/policy.js";
import { SandboxBridge } from "../../src/security/sandbox/index.js";

const WORKER_BIN = resolveNativeWorkerBinary(process.cwd());

describe.runIf(Boolean(WORKER_BIN))("M10/M11 Real Compiled Rust native_worker Interop & Audio Pipeline", () => {
  it("completes real Rust worker handshake, system.resources, audio.devices, audio.resample, audio.vad_process, ALVM binary round-trip, and shutdown", async () => {
    const sandbox = new SandboxBridge(process.cwd());
    const policy = new PolicyService({
      paths: { workspaceRoot: process.cwd(), protectedPaths: [] },
      autonomy: "balanced",
      allowProcessExec: false,
      allowNetwork: false,
    });

    const bridge = new NativeWorkerBridge({
      sandbox,
      policy,
      createTransport: async () => createStdioWorkerTransport(WORKER_BIN!),
    });

    const tStart = performance.now();
    await bridge.start();
    const startupAndHandshakeMs = performance.now() - tStart;
    expect(bridge.getState()).toBe("ready");
    expect(startupAndHandshakeMs).toBeLessThan(3_000);

    // 1. Real native system.resources (Win32 GlobalMemoryStatusEx + K32GetProcessMemoryInfo)
    const resSnap = await bridge.request("system.resources");
    expect(resSnap.ok).toBe(true);
    expect(Number(resSnap.payload?.["cpuCount"])).toBeGreaterThanOrEqual(1);
    expect(Number(resSnap.payload?.["totalMemoryBytes"])).toBeGreaterThan(0);
    expect(Number(resSnap.payload?.["workerRssBytes"])).toBeGreaterThan(0);

    // 2. Real cpal WASAPI audio device enumeration
    const devs = await bridge.request("audio.devices");
    expect(devs.ok).toBe(true);
    expect(typeof devs.payload?.["host"]).toBe("string");
    expect(Array.isArray(devs.payload?.["inputs"])).toBe(true);
    expect(Array.isArray(devs.payload?.["outputs"])).toBe(true);

    // 3. Real PCM16 48kHz stereo -> 16kHz mono resampling in Rust
    const sine48k: number[] = [];
    for (let i = 0; i < 480; i++) {
      const s = Math.round(Math.sin((2 * Math.PI * 440 * i) / 48_000) * 10_000);
      sine48k.push(s, s);
    }
    const resampled = await bridge.request("audio.resample", {
      inRate: 48_000,
      inChannels: 2,
      outRate: 16_000,
      outChannels: 1,
      samples: sine48k,
    });
    expect(resampled.ok).toBe(true);
    expect((resampled.payload?.["samples"] as number[]).length).toBe(160);

    // 4. Real EnergyVad hysteresis over Rust IPC
    const quiet = new Array<number>(320).fill(5);
    const loud = new Array<number>(320).fill(3_500);
    const v1 = await bridge.request("audio.vad_process", { samples: quiet });
    expect(v1.payload?.["event"]).toBe("silence");
    await bridge.request("audio.vad_process", { samples: loud });
    const v3 = await bridge.request("audio.vad_process", { samples: loud });
    expect(v3.payload?.["event"]).toBe("speechStart");

    // 5. Real wire-level ALVM binary frame round-trip over private stdio
    const receivedFrames: Array<{ streamId: number; sequence: number; payload: Buffer }> = [];
    const unsub = bridge.onBinaryFrame((frame) => {
      receivedFrames.push(frame);
    });
    const pcmPayload = Buffer.alloc(640, 0x55);
    const frameBuf = encodeMediaFrame({
      mediaType: 1,
      streamId: 9999,
      sequence: 7,
      timestampMs: 500,
      payload: pcmPayload,
      endOfStream: true,
    });
    bridge.sendBinaryFrame(frameBuf);
    for (let i = 0; i < 30 && receivedFrames.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    unsub();
    expect(receivedFrames.length).toBe(1);
    expect(receivedFrames[0]!.streamId).toBe(9999);
    expect(receivedFrames[0]!.sequence).toBe(7);
    expect(receivedFrames[0]!.payload.equals(pcmPayload)).toBe(true);

    // 6. NativeAudioController generation-fenced playback & interruption flush
    const audioCtrl = new NativeAudioController(bridge);
    const gen1 = audioCtrl.getPlaybackGeneration();
    expect(audioCtrl.submitPlaybackAudio(Buffer.alloc(960, 0x11), gen1)).toBe(true);
    const gen2 = await audioCtrl.interruptPlayback();
    expect(gen2.playbackGeneration).toBe(gen1 + 1);
    // Late frames from interrupted gen1 are rejected
    expect(audioCtrl.submitPlaybackAudio(Buffer.alloc(960, 0x22), gen1)).toBe(false);
    expect(audioCtrl.submitPlaybackAudio(Buffer.alloc(960, 0x33), gen2.playbackGeneration)).toBe(true);

    // 7. Graceful shutdown
    const shut = await bridge.request("worker.shutdown");
    expect(shut.ok).toBe(true);
    await bridge.stop();
    expect(bridge.getState()).toBe("stopped");
  });
});

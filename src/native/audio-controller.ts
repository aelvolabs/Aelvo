import type { LiveSessionHandle } from "../intelligence/providers/types.js";
import type { NativeWorkerBridge } from "./bridge.js";
import { encodeMediaFrame } from "./protocol.js";

export interface PlaybackStatusSnapshot {
  readonly generation: number;
  readonly deviceRate: number;
  readonly deviceChannels: number;
  readonly playedMs: number;
  readonly framesQueued24k: number;
  readonly framesConsumedDevice: number;
  readonly overruns: number;
  readonly underruns: number;
  readonly callbackLockMisses: number;
}

export interface CaptureVadEvent {
  readonly kind: "speech_start" | "speech_end";
  readonly rms: number;
  readonly likelyEcho: boolean;
}

/**
 * Coordinates physical/native audio streams between `NativeWorkerBridge` (Rust cpal)
 * and `@aelvo/sdk` / `LiveSessionManager` real-time sessions with generation-fenced
 * interruption flushing, real playback-position tracking, and strict privacy
 * (no raw audio persistence).
 */
export class NativeAudioController {
  private playbackGeneration = 1;
  private streamId = 1;
  private sequence = 0;
  private captureActive = false;
  private playbackActive = false;
  private muted = false;
  private unsubBinary: (() => void) | undefined;
  private unsubEvents: (() => void) | undefined;
  private unsubExit: (() => void) | undefined;

  constructor(private readonly bridge: NativeWorkerBridge) {}

  getPlaybackGeneration(): number {
    return this.playbackGeneration;
  }

  isCaptureActive(): boolean {
    return this.captureActive;
  }

  isPlaybackActive(): boolean {
    return this.playbackActive;
  }

  isMuted(): boolean {
    return this.muted;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
  }

  async listDevices() {
    if (this.bridge.getState() !== "ready") {
      await this.bridge.start();
    }
    return this.bridge.request("audio.devices");
  }

  async startCapture(
    session: LiveSessionHandle,
    options: {
      readonly deviceName?: string;
      readonly onVad?: (ev: CaptureVadEvent) => void;
      readonly onAudioSent?: (bytes: number) => void;
      readonly onWorkerExit?: (code: number | null) => void;
    } = {},
  ): Promise<{ sampleRate?: number; channels?: number }> {
    if (this.bridge.getState() !== "ready") {
      await this.bridge.start();
    }
    this.unsubBinary?.();
    this.unsubEvents?.();
    this.unsubExit?.();

    this.unsubBinary = this.bridge.onBinaryFrame((frame) => {
      if (!this.captureActive || this.muted || frame.mediaType !== 1 || frame.cancelled) return;
      options.onAudioSent?.(frame.payload.byteLength);
      try {
        session.sendAudio({
          data: frame.payload,
          mimeType: "audio/pcm;rate=16000",
          streamId: String(frame.streamId),
          sequence: frame.sequence,
        });
      } catch {
        // Session closed or closing; stop capture on next lifecycle tick
      }
    });

    this.unsubEvents = this.bridge.onEvent((ev) => {
      if (!this.captureActive) return;
      if (ev.event === "vad.speech_start" || ev.event === "vad.speech_end") {
        options.onVad?.({
          kind: ev.event === "vad.speech_start" ? "speech_start" : "speech_end",
          rms: Number(ev.payload["rms"] ?? 0),
          likelyEcho: Boolean(ev.payload["likelyEcho"]),
        });
      }
    });

    this.unsubExit = this.bridge.onExit((code) => {
      this.captureActive = false;
      this.playbackActive = false;
      options.onWorkerExit?.(code);
    });

    const resp = await this.bridge.request("audio.capture_start", {
      ...(options.deviceName ? { deviceName: options.deviceName } : {}),
    });
    this.captureActive = true;
    const sampleRate = typeof resp.payload?.["sampleRate"] === "number" ? resp.payload["sampleRate"] : undefined;
    const channels = typeof resp.payload?.["channels"] === "number" ? resp.payload["channels"] : undefined;
    return {
      ...(sampleRate !== undefined ? { sampleRate } : {}),
      ...(channels !== undefined ? { channels } : {}),
    };
  }

  async stopCapture(): Promise<void> {
    this.captureActive = false;
    this.unsubBinary?.();
    this.unsubBinary = undefined;
    this.unsubEvents?.();
    this.unsubEvents = undefined;
    this.unsubExit?.();
    this.unsubExit = undefined;
    if (this.bridge.getState() === "ready") {
      await this.bridge.request("audio.capture_stop").catch(() => {});
    }
  }

  async startPlayback(options: { readonly deviceName?: string } = {}): Promise<{
    sampleRate?: number;
    channels?: number;
  }> {
    if (this.bridge.getState() !== "ready") {
      await this.bridge.start();
    }
    const resp = await this.bridge.request("audio.playback_start", {
      ...(options.deviceName ? { deviceName: options.deviceName } : {}),
    });
    this.playbackActive = true;
    const sampleRate = typeof resp.payload?.["sampleRate"] === "number" ? resp.payload["sampleRate"] : undefined;
    const channels = typeof resp.payload?.["channels"] === "number" ? resp.payload["channels"] : undefined;
    return {
      ...(sampleRate !== undefined ? { sampleRate } : {}),
      ...(channels !== undefined ? { channels } : {}),
    };
  }

  async stopPlayback(): Promise<void> {
    this.playbackActive = false;
    if (this.bridge.getState() === "ready") {
      await this.bridge.request("audio.playback_stop").catch(() => {});
    }
  }

  submitPlaybackAudio(pcm24k: Buffer, generation: number): boolean {
    if (generation !== this.playbackGeneration) {
      return false;
    }
    if (this.bridge.getState() !== "ready") {
      return false;
    }
    const frame = encodeMediaFrame({
      mediaType: 2,
      streamId: this.streamId,
      sequence: this.sequence++,
      timestampMs: Date.now() & 0x7fffffff,
      payload: pcm24k,
    });
    this.bridge.sendBinaryFrame(frame);
    return true;
  }

  async getPlaybackStatus(): Promise<PlaybackStatusSnapshot | undefined> {
    if (this.bridge.getState() !== "ready") return undefined;
    const resp = await this.bridge.request("audio.playback_status").catch(() => undefined);
    if (!resp?.ok || !resp.payload) return undefined;
    const p = resp.payload;
    return {
      generation: Number(p["generation"] ?? this.playbackGeneration),
      deviceRate: Number(p["deviceRate"] ?? 24000),
      deviceChannels: Number(p["deviceChannels"] ?? 1),
      playedMs: Number(p["playedMs"] ?? 0),
      framesQueued24k: Number(p["framesQueued24k"] ?? 0),
      framesConsumedDevice: Number(p["framesConsumedDevice"] ?? 0),
      overruns: Number(p["overruns"] ?? 0),
      underruns: Number(p["underruns"] ?? 0),
      callbackLockMisses: Number(p["callbackLockMisses"] ?? 0),
    };
  }

  async interruptPlayback(): Promise<{ playbackGeneration: number; playedMs: number }> {
    this.playbackGeneration += 1;
    let playedMs = 0;
    if (this.bridge.getState() === "ready") {
      const resp = await this.bridge.request("audio.playback_flush").catch(() => undefined);
      if (resp?.ok && resp.payload) {
        playedMs = Number(resp.payload["playedMs"] ?? 0);
      }
    }
    return { playbackGeneration: this.playbackGeneration, playedMs };
  }

  async stopAll(): Promise<void> {
    this.playbackGeneration += 1;
    await this.stopCapture();
    await this.stopPlayback();
  }
}

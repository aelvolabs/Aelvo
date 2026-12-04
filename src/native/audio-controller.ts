import type { LiveSessionHandle } from "../intelligence/providers/types.js";
import type { NativeWorkerBridge } from "./bridge.js";
import { encodeMediaFrame } from "./protocol.js";

/**
 * Coordinates physical/native audio streams between `NativeWorkerBridge` (Rust cpal)
 * and `@aelvo/sdk` / `LiveSessionManager` real-time sessions with generation-fenced
 * interruption flushing and strict privacy (no raw audio persistence).
 */
export class NativeAudioController {
  private playbackGeneration = 1;
  private streamId = 1;
  private sequence = 0;
  private captureActive = false;
  private unsubBinary: (() => void) | undefined;

  constructor(private readonly bridge: NativeWorkerBridge) {}

  getPlaybackGeneration(): number {
    return this.playbackGeneration;
  }

  isCaptureActive(): boolean {
    return this.captureActive;
  }

  async listDevices() {
    if (this.bridge.getState() !== "ready") {
      await this.bridge.start();
    }
    return this.bridge.request("audio.devices");
  }

  async startCapture(
    session: LiveSessionHandle,
    options: { readonly deviceName?: string } = {},
  ): Promise<void> {
    if (this.bridge.getState() !== "ready") {
      await this.bridge.start();
    }
    this.unsubBinary?.();
    this.unsubBinary = this.bridge.onBinaryFrame((frame) => {
      if (!this.captureActive || frame.mediaType !== 1 || frame.cancelled) return;
      void session.sendAudio({
        data: frame.payload,
        mimeType: "audio/pcm;rate=16000",
        streamId: String(frame.streamId),
        sequence: frame.sequence,
      });
    });

    const res = await this.bridge.request("audio.capture_start", {
      ...(options.deviceName ? { deviceName: options.deviceName } : {}),
    });
    if (!res.ok) {
      this.unsubBinary?.();
      this.unsubBinary = undefined;
      throw new Error(res.error?.message ?? "Failed to start native capture");
    }
    this.captureActive = true;
  }

  async stopCapture(): Promise<void> {
    this.captureActive = false;
    this.unsubBinary?.();
    this.unsubBinary = undefined;
    if (this.bridge.getState() === "ready") {
      await this.bridge.request("audio.capture_stop").catch(() => undefined);
    }
  }

  async startPlayback(options: { readonly deviceName?: string } = {}): Promise<void> {
    if (this.bridge.getState() !== "ready") {
      await this.bridge.start();
    }
    const res = await this.bridge.request("audio.playback_start", {
      ...(options.deviceName ? { deviceName: options.deviceName } : {}),
    });
    if (!res.ok) {
      throw new Error(res.error?.message ?? "Failed to start native playback");
    }
  }

  /**
   * Forward provider PCM24k audio to the Rust playback ring buffer only if
   * `generation` matches the active non-interrupted playback generation.
   */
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
      timestampMs: Date.now() >>> 0,
      payload: pcm24k,
    });
    this.bridge.sendBinaryFrame(frame);
    return true;
  }

  /**
   * Interruption handler: advance playbackGeneration immediately so late frames
   * from the interrupted provider response are dropped, and flush Rust's ring buffer.
   */
  async interruptPlayback(): Promise<number> {
    this.playbackGeneration += 1;
    if (this.bridge.getState() === "ready") {
      await this.bridge.request("audio.playback_flush").catch(() => undefined);
    }
    return this.playbackGeneration;
  }

  async stopAll(): Promise<void> {
    await this.stopCapture();
    if (this.bridge.getState() === "ready") {
      await this.bridge.request("audio.playback_stop").catch(() => undefined);
    }
  }
}

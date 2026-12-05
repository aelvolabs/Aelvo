import { existsSync } from "node:fs";

export type WakeWordBackendKind = "none" | "external_onnx" | "injected_test";

export interface WakeWordConfig {
  readonly enabled: boolean;
  readonly phrase: string;
  readonly backend: WakeWordBackendKind;
  readonly modelPath?: string;
  readonly sensitivity: number;
  readonly preRollMs: number;
  readonly listeningTimeoutMs: number;
}

export interface WakeWordStatus {
  readonly enabled: boolean;
  readonly standbyActive: boolean;
  readonly phrase: string;
  readonly backend: WakeWordBackendKind;
  readonly modelConfigured: boolean;
  readonly modelVerified: boolean;
  readonly reason: string;
  readonly preRollSamples: number;
  readonly detections: number;
  readonly falseTriggersSuppressed: number;
}

export interface WakeWordDetection {
  readonly phrase: string;
  readonly confidence: number;
  readonly detectedAt: string;
  readonly preRollPcm16: Buffer;
}

/**
 * Bounded local PCM16 16kHz pre-roll ring buffer for wake-word standby.
 * Retains only the configured pre-roll window in memory; zero disk persistence
 * and zero cloud transmission prior to authorized activation.
 */
export class BoundedPreRollBuffer {
  private readonly capacityBytes: number;
  private chunks: Buffer[] = [];
  private totalBytes = 0;

  constructor(preRollMs = 1500, sampleRate = 16_000) {
    const samples = Math.max(160, Math.round((preRollMs / 1000) * sampleRate));
    this.capacityBytes = samples * 2;
  }

  push(pcm16: Buffer): void {
    if (pcm16.byteLength === 0) return;
    if (pcm16.byteLength >= this.capacityBytes) {
      this.chunks = [Buffer.from(pcm16.subarray(pcm16.byteLength - this.capacityBytes))];
      this.totalBytes = this.capacityBytes;
      return;
    }
    this.chunks.push(Buffer.from(pcm16));
    this.totalBytes += pcm16.byteLength;
    while (this.totalBytes > this.capacityBytes && this.chunks.length > 0) {
      const overflow = this.totalBytes - this.capacityBytes;
      const head = this.chunks[0]!;
      if (head.byteLength <= overflow) {
        this.chunks.shift();
        this.totalBytes -= head.byteLength;
      } else {
        this.chunks[0] = head.subarray(overflow);
        this.totalBytes -= overflow;
      }
    }
  }

  snapshot(): Buffer {
    if (this.chunks.length === 0) return Buffer.alloc(0);
    return Buffer.concat(this.chunks, this.totalBytes);
  }

  byteLength(): number {
    return this.totalBytes;
  }

  clear(): void {
    this.chunks = [];
    this.totalBytes = 0;
  }
}

export type ExternalWakeWordScorer = (pcm16: Buffer, phrase: string) => number;

/**
 * Local wake-word standby coordinator.
 *
 * Honest capability boundary:
 * - Never pretends an energy or string matcher is a neural wake-word model.
 * - Requires an explicit opt-in (`enabled: true`) and a verified model or
 *   injected scorer; otherwise reports `modelConfigured: false` and keeps
 *   manual activation / push-to-talk fully operational.
 */
export class WakeWordEngine {
  private config: WakeWordConfig;
  private readonly preRoll: BoundedPreRollBuffer;
  private standbyActive = false;
  private detections = 0;
  private falseTriggersSuppressed = 0;
  private readonly externalScorer: ExternalWakeWordScorer | undefined;

  constructor(
    config: Partial<WakeWordConfig> = {},
    externalScorer?: ExternalWakeWordScorer,
  ) {
    this.config = {
      enabled: config.enabled ?? false,
      phrase: config.phrase ?? "Hey AELVO",
      backend: config.backend ?? "none",
      ...(config.modelPath !== undefined ? { modelPath: config.modelPath } : {}),
      sensitivity: Math.max(0.1, Math.min(0.99, config.sensitivity ?? 0.65)),
      preRollMs: Math.max(200, Math.min(3000, config.preRollMs ?? 1500)),
      listeningTimeoutMs: Math.max(2000, Math.min(120_000, config.listeningTimeoutMs ?? 15_000)),
    };
    this.preRoll = new BoundedPreRollBuffer(this.config.preRollMs);
    this.externalScorer = externalScorer;
  }

  isModelAvailable(): { configured: boolean; verified: boolean; reason: string } {
    if (this.config.backend === "external_onnx") {
      if (this.config.modelPath && existsSync(this.config.modelPath)) {
        return {
          configured: true,
          verified: Boolean(this.externalScorer),
          reason: this.externalScorer
            ? `External ONNX wake-word model loaded (${this.config.modelPath})`
            : `Model file present at ${this.config.modelPath} but no ONNX runtime scorer bound`,
        };
      }
      return {
        configured: false,
        verified: false,
        reason: "External ONNX wake-word model file not found on disk; manual activation active",
      };
    }
    if (this.config.backend === "injected_test" && this.externalScorer) {
      return {
        configured: true,
        verified: true,
        reason: "Injected deterministic wake-word scorer active (test mode)",
      };
    }
    return {
      configured: false,
      verified: false,
      reason: "No verified local wake-word neural model configured; manual activation & push-to-talk active",
    };
  }

  startStandby(): WakeWordStatus {
    if (!this.config.enabled) {
      this.standbyActive = false;
      return this.status();
    }
    const avail = this.isModelAvailable();
    this.standbyActive = avail.verified;
    return this.status();
  }

  stopStandby(): void {
    this.standbyActive = false;
    this.preRoll.clear();
  }

  revokePermission(): void {
    this.config = { ...this.config, enabled: false };
    this.stopStandby();
  }

  setEnabled(enabled: boolean): WakeWordStatus {
    this.config = { ...this.config, enabled };
    if (!enabled) {
      this.stopStandby();
      return this.status();
    }
    return this.startStandby();
  }

  /**
   * Process a 16kHz mono PCM16 standby frame locally.
   * Returns a detection only when standby is active, a verified scorer is bound,
   * and score >= sensitivity (and assistant is not currently playing back echo).
   */
  processStandbyFrame(
    pcm16: Buffer,
    options: { readonly assistantSpeaking?: boolean } = {},
  ): WakeWordDetection | undefined {
    if (!this.standbyActive || !this.config.enabled) return undefined;
    this.preRoll.push(pcm16);

    if (!this.externalScorer) return undefined;
    const confidence = this.externalScorer(pcm16, this.config.phrase);
    if (confidence < this.config.sensitivity) return undefined;

    if (options.assistantSpeaking && confidence < Math.min(0.95, this.config.sensitivity + 0.15)) {
      this.falseTriggersSuppressed += 1;
      return undefined;
    }

    this.detections += 1;
    const preRollPcm16 = this.preRoll.snapshot();
    this.preRoll.clear();
    return {
      phrase: this.config.phrase,
      confidence,
      detectedAt: new Date().toISOString(),
      preRollPcm16,
    };
  }

  status(): WakeWordStatus {
    const avail = this.isModelAvailable();
    return {
      enabled: this.config.enabled,
      standbyActive: this.standbyActive,
      phrase: this.config.phrase,
      backend: this.config.backend,
      modelConfigured: avail.configured,
      modelVerified: avail.verified,
      reason: avail.reason,
      preRollSamples: Math.floor(this.preRoll.byteLength() / 2),
      detections: this.detections,
      falseTriggersSuppressed: this.falseTriggersSuppressed,
    };
  }
}

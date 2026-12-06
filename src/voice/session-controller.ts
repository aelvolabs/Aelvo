import type { EventBus } from "../runtime/events/bus.js";
import type { LiveSessionManager } from "../intelligence/providers/google/live/session.js";
import type {
  LiveSessionConfig,
  LiveSessionEvent,
  LiveSessionHandle,
} from "../intelligence/providers/types.js";
import type { CaptureVadEvent, NativeAudioController } from "../native/audio-controller.js";
import type { PolicyService } from "../security/policies/policy.js";
import { AelvoError } from "../shared/errors/index.js";
import { newId } from "../shared/ids.js";
import { WakeWordEngine, type WakeWordConfig, type WakeWordStatus } from "./wake-word.js";

export type VoiceSessionState =
  | "disabled"
  | "standby"
  | "wake_word_detected"
  | "connecting"
  | "listening"
  | "user_speaking"
  | "processing"
  | "assistant_speaking"
  | "tool_executing"
  | "awaiting_approval"
  | "interrupted"
  | "reconnecting"
  | "closing"
  | "failed";

export type VoiceActivationMode = "manual" | "push_to_talk" | "wake_word" | "continuous";

export interface VoicePrivacyPolicy {
  readonly microphoneAllowed: boolean;
  readonly wakeWordStandbyAllowed: boolean;
  readonly audioTransmissionAllowed: boolean;
  readonly persistRawAudio: boolean;
  readonly persistTranscriptions: boolean;
  readonly memoryFormationAllowed: boolean;
}

export interface VoiceLatencyMetrics {
  readonly activationStartMs?: number;
  readonly audioStreamReadyMs?: number;
  readonly providerConnectMs?: number;
  readonly firstUserAudioMs?: number;
  readonly firstProviderAudioMs?: number;
  readonly lastInterruptionMs?: number;
  readonly lastPlayedMsOnInterrupt?: number;
}

export interface VoiceStateSnapshot {
  readonly sessionId?: string;
  readonly generation: number;
  readonly state: VoiceSessionState;
  readonly activationMode: VoiceActivationMode;
  readonly muted: boolean;
  readonly model?: string;
  readonly inputDeviceName?: string;
  readonly outputDeviceName?: string;
  readonly inputTranscript: string;
  readonly outputTranscript: string;
  readonly activeToolName?: string;
  readonly pendingApprovalId?: string;
  readonly lastError?: string;
  readonly privacy: VoicePrivacyPolicy;
  readonly wakeWord: WakeWordStatus;
  readonly latency: VoiceLatencyMetrics;
  readonly updatedAt: string;
}

export interface StartVoiceSessionOptions {
  readonly mode?: VoiceActivationMode;
  readonly model?: string;
  readonly voiceName?: string;
  readonly inputDeviceName?: string;
  readonly outputDeviceName?: string;
  readonly inputLanguageCodes?: string[];
  readonly systemInstruction?: string;
  readonly enableNativeAudio?: boolean;
}

const VALID_TRANSITIONS: Record<VoiceSessionState, ReadonlySet<VoiceSessionState>> = {
  disabled: new Set(["standby", "connecting", "closing"]),
  standby: new Set(["disabled", "wake_word_detected", "connecting", "closing", "failed"]),
  wake_word_detected: new Set(["connecting", "standby", "disabled", "closing", "failed"]),
  connecting: new Set(["listening", "reconnecting", "closing", "failed", "disabled"]),
  listening: new Set([
    "user_speaking",
    "processing",
    "assistant_speaking",
    "tool_executing",
    "awaiting_approval",
    "interrupted",
    "reconnecting",
    "closing",
    "failed",
    "disabled",
  ]),
  user_speaking: new Set([
    "listening",
    "processing",
    "assistant_speaking",
    "tool_executing",
    "interrupted",
    "reconnecting",
    "closing",
    "failed",
  ]),
  processing: new Set([
    "assistant_speaking",
    "tool_executing",
    "awaiting_approval",
    "listening",
    "interrupted",
    "reconnecting",
    "closing",
    "failed",
  ]),
  assistant_speaking: new Set([
    "listening",
    "user_speaking",
    "tool_executing",
    "awaiting_approval",
    "interrupted",
    "reconnecting",
    "closing",
    "failed",
  ]),
  tool_executing: new Set([
    "awaiting_approval",
    "processing",
    "assistant_speaking",
    "listening",
    "interrupted",
    "reconnecting",
    "closing",
    "failed",
  ]),
  awaiting_approval: new Set([
    "tool_executing",
    "processing",
    "assistant_speaking",
    "listening",
    "interrupted",
    "reconnecting",
    "closing",
    "failed",
  ]),
  interrupted: new Set(["listening", "user_speaking", "processing", "reconnecting", "closing", "failed"]),
  reconnecting: new Set(["listening", "closing", "failed", "disabled"]),
  closing: new Set(["disabled", "standby"]),
  failed: new Set(["disabled", "standby", "connecting", "closing"]),
};

export class VoiceSessionController {
  private state: VoiceSessionState = "disabled";
  private activationMode: VoiceActivationMode = "manual";
  private generation = 0;
  private liveSession: LiveSessionHandle | undefined;
  private pumpAbort: AbortController | undefined;
  private defaultModelOverride: string | undefined;
  private model: string | undefined;
  private inputDeviceName: string | undefined;
  private outputDeviceName: string | undefined;
  private inputTranscript = "";
  private outputTranscript = "";
  private activeToolName: string | undefined;
  private pendingApprovalId: string | undefined;
  private lastError: string | undefined;
  private latency: VoiceLatencyMetrics = {};
  private activationEpochMs = 0;
  private firstUserAudioRecorded = false;
  private firstProviderAudioRecorded = false;
  private manualSequence = 0;

  private privacy: VoicePrivacyPolicy = {
    microphoneAllowed: true,
    wakeWordStandbyAllowed: false,
    audioTransmissionAllowed: true,
    persistRawAudio: false,
    persistTranscriptions: true,
    memoryFormationAllowed: true,
  };

  readonly wakeWord: WakeWordEngine;
  private readonly listeners = new Set<(snapshot: VoiceStateSnapshot) => void>();

  constructor(
    private readonly deps: {
      readonly live: LiveSessionManager;
      readonly audio: NativeAudioController;
      readonly policy?: PolicyService;
      readonly events?: EventBus;
      readonly defaultModel?: string;
      readonly wakeWordConfig?: Partial<WakeWordConfig>;
    },
  ) {
    this.wakeWord = new WakeWordEngine(deps.wakeWordConfig);
  }

  onStateChange(listener: (snapshot: VoiceStateSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getState(): VoiceSessionState {
    return this.state;
  }

  getActiveLiveSession(): LiveSessionHandle | undefined {
    return this.liveSession;
  }

  getPrivacyPolicy(): VoicePrivacyPolicy {
    return { ...this.privacy };
  }

  async updatePrivacyPolicy(patch: Partial<VoicePrivacyPolicy>): Promise<VoicePrivacyPolicy> {
    this.privacy = {
      ...this.privacy,
      ...patch,
      persistRawAudio: patch.persistRawAudio === true ? true : false,
    };

    if (!this.privacy.microphoneAllowed || !this.privacy.audioTransmissionAllowed) {
      await this.deps.audio.stopCapture();
      this.wakeWord.revokePermission();
      if (this.state === "standby" || this.state === "wake_word_detected") {
        this.transition("disabled");
      } else if (this.liveSession && !this.privacy.microphoneAllowed) {
        await this.stop("Microphone permission revoked");
      }
    } else if (!this.privacy.wakeWordStandbyAllowed) {
      this.wakeWord.setEnabled(false);
      if (this.state === "standby") {
        this.transition("disabled");
      }
    }

    this.emitSnapshot();
    return this.getPrivacyPolicy();
  }

  async setWakeWordEnabled(enabled: boolean): Promise<WakeWordStatus> {
    if (enabled && (!this.privacy.microphoneAllowed || !this.privacy.wakeWordStandbyAllowed)) {
      this.privacy = { ...this.privacy, wakeWordStandbyAllowed: true };
    }
    const st = this.wakeWord.setEnabled(enabled);
    if (enabled && st.standbyActive && this.state === "disabled") {
      this.activationMode = "wake_word";
      this.transition("standby");
    } else if (!enabled && this.state === "standby") {
      this.transition("disabled");
    }
    this.emitSnapshot();
    return st;
  }

  setDefaultModel(model: string | undefined): void {
    this.defaultModelOverride = model;
    if (!this.liveSession) {
      this.model = model;
      this.emitSnapshot();
    }
  }

  getDefaultModel(): string | undefined {
    return this.defaultModelOverride ?? this.deps.defaultModel;
  }

  setMuted(muted: boolean): void {
    this.deps.audio.setMuted(muted);
    this.emitSnapshot();
  }

  async start(options: StartVoiceSessionOptions = {}): Promise<VoiceStateSnapshot> {
    if (this.deps.policy?.isEmergencyStopActive()) {
      throw new AelvoError("EMERGENCY_STOP", "Emergency stop is active; voice activation blocked");
    }
    if (!this.privacy.microphoneAllowed && options.enableNativeAudio !== false) {
      throw new AelvoError("TOOL_DENIED", "Microphone permission is disabled by voice privacy policy");
    }
    if (this.liveSession) {
      throw new AelvoError("LIVE_SESSION_STATE_INVALID", "Voice session is already active");
    }

    this.generation += 1;
    const myGen = this.generation;
    this.activationEpochMs = performance.now();
    this.firstUserAudioRecorded = false;
    this.firstProviderAudioRecorded = false;
    this.manualSequence = 0;
    this.latency = { activationStartMs: 0 };
    this.activationMode = options.mode ?? "manual";
    this.model = options.model ?? this.defaultModelOverride ?? this.deps.defaultModel;
    if (!this.model) {
      throw new AelvoError(
        "PROVIDER_UNAVAILABLE",
        "No native Live voice model is configured. Select a Live model in Voice or Settings → Intelligence.",
      );
    }
    this.inputDeviceName = options.inputDeviceName;
    this.outputDeviceName = options.outputDeviceName;
    this.inputTranscript = "";
    this.outputTranscript = "";
    this.activeToolName = undefined;
    this.pendingApprovalId = undefined;
    this.lastError = undefined;

    this.transition("connecting");

    const liveConfig: LiveSessionConfig = {
      ...(this.model ? { model: this.model } : {}),
      responseModalities: ["AUDIO"],
      ...(options.voiceName ? { voiceName: options.voiceName } : {}),
      ...(options.systemInstruction ? { systemInstruction: options.systemInstruction } : {}),
      inputAudioTranscription: true,
      outputAudioTranscription: true,
      ...(options.inputLanguageCodes ? { inputLanguageCodes: options.inputLanguageCodes } : {}),
      sessionResumption: true,
      automaticActivityDetection: true,
      activityHandling: "interrupt",
      contextWindowCompression: { targetTokens: 8000 },
    };

    try {
      const session = await this.deps.live.createLiveSession(liveConfig);
      if (myGen !== this.generation) {
        session.close();
        return this.snapshot();
      }
      this.liveSession = session;
      this.latency = {
        ...this.latency,
        providerConnectMs: Number((performance.now() - this.activationEpochMs).toFixed(2)),
      };

      const useNativeAudio = options.enableNativeAudio !== false;
      if (useNativeAudio) {
        try {
          await this.deps.audio.startPlayback(
            this.outputDeviceName ? { deviceName: this.outputDeviceName } : {},
          );
          await this.deps.audio.startCapture(session, {
            ...(this.inputDeviceName ? { deviceName: this.inputDeviceName } : {}),
            onVad: (vad: CaptureVadEvent) => {
              if (myGen !== this.generation) return;
              if (vad.kind === "speech_start") {
                if (this.state === "assistant_speaking") {
                  if (!vad.likelyEcho) {
                    void this.interrupt("user_barge_in");
                  }
                } else if (this.state === "listening" || this.state === "interrupted") {
                  this.transition("user_speaking");
                }
              } else if (vad.kind === "speech_end" && this.state === "user_speaking") {
                this.transition("processing");
                this.armProcessingFallback(myGen);
              }
            },
            onAudioSent: () => {
              if (!this.firstUserAudioRecorded) {
                this.firstUserAudioRecorded = true;
                this.latency = {
                  ...this.latency,
                  firstUserAudioMs: Number((performance.now() - this.activationEpochMs).toFixed(2)),
                };
              }
            },
            onWorkerExit: (code: number | null) => {
              if (myGen !== this.generation) return;
              this.lastError = `Native audio worker exited (code=${String(code)})`;
              void this.stop("Native audio worker exited");
            },
          });
          this.latency = {
            ...this.latency,
            audioStreamReadyMs: Number((performance.now() - this.activationEpochMs).toFixed(2)),
          };
        } catch (audioErr) {
          session.close();
          this.liveSession = undefined;
          throw audioErr;
        }
      }

      this.transition("listening");
      this.startEventPump(session, myGen);
      return this.snapshot();
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.transition("failed");
      throw err;
    }
  }

  sendText(text: string): void {
    if (!this.liveSession) {
      throw new AelvoError("LIVE_SESSION_CLOSED", "No active voice session");
    }
    this.transition("processing");
    this.liveSession.sendText(text);
  }

  sendAudioChunk(pcm16k: Buffer): void {
    if (!this.liveSession) {
      throw new AelvoError("LIVE_SESSION_CLOSED", "No active voice session");
    }
    if (!this.privacy.audioTransmissionAllowed) {
      throw new AelvoError("TOOL_DENIED", "Audio transmission is disabled by privacy policy");
    }
    if (!this.firstUserAudioRecorded) {
      this.firstUserAudioRecorded = true;
      this.latency = {
        ...this.latency,
        firstUserAudioMs: Number((performance.now() - this.activationEpochMs).toFixed(2)),
      };
    }
    if (this.state === "listening" || this.state === "interrupted") {
      this.transition("user_speaking");
    }
    this.liveSession.sendAudio({
      data: pcm16k,
      mimeType: "audio/pcm;rate=16000",
      streamId: `voice-${this.generation}`,
      sequence: this.manualSequence++,
    });
  }

  async interrupt(reason = "explicit"): Promise<{ playbackGeneration: number; playedMs: number }> {
    const t0 = performance.now();
    const { playbackGeneration, playedMs } = await this.deps.audio.interruptPlayback();
    if (this.liveSession) {
      try {
        this.liveSession.interrupt();
      } catch {
        // Session already closed
      }
    }
    this.latency = {
      ...this.latency,
      lastInterruptionMs: Number((performance.now() - t0).toFixed(2)),
      lastPlayedMsOnInterrupt: playedMs,
    };
    if (this.state !== "disabled" && this.state !== "closing" && this.state !== "failed") {
      this.transition("interrupted");
      this.transition("listening");
    }
    this.deps.events?.publish({
      type: "system.notice",
      level: "info",
      message: `[voice:interrupted] reason=${reason} playedMs=${playedMs} gen=${playbackGeneration}`,
    });
    return { playbackGeneration, playedMs };
  }

  async stop(reason = "explicit_stop"): Promise<VoiceStateSnapshot> {
    this.generation += 1;
    if (this.state !== "disabled" && this.state !== "closing") {
      this.transition("closing");
    }
    this.pumpAbort?.abort();
    this.pumpAbort = undefined;
    await this.deps.audio.stopAll();
    if (this.liveSession) {
      try {
        this.liveSession.close();
      } catch {
        // ignore
      }
      this.liveSession = undefined;
    }
    this.activeToolName = undefined;
    this.pendingApprovalId = undefined;
    this.transition(this.wakeWord.status().standbyActive ? "standby" : "disabled");
    this.deps.events?.publish({
      type: "system.notice",
      level: "info",
      message: `[voice:stopped] reason=${reason}`,
    });
    return this.snapshot();
  }

  async emergencyStop(): Promise<void> {
    this.wakeWord.revokePermission();
    await this.stop("emergency_stop");
  }

  snapshot(): VoiceStateSnapshot {
    const model = this.model ?? this.liveSession?.model;
    return {
      ...(this.liveSession?.sessionId ? { sessionId: this.liveSession.sessionId } : {}),
      generation: this.generation,
      state: this.state,
      activationMode: this.activationMode,
      muted: this.deps.audio.isMuted(),
      ...(model ? { model } : {}),
      ...(this.inputDeviceName ? { inputDeviceName: this.inputDeviceName } : {}),
      ...(this.outputDeviceName ? { outputDeviceName: this.outputDeviceName } : {}),
      inputTranscript: this.inputTranscript,
      outputTranscript: this.outputTranscript,
      ...(this.activeToolName ? { activeToolName: this.activeToolName } : {}),
      ...(this.pendingApprovalId ? { pendingApprovalId: this.pendingApprovalId } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
      privacy: this.getPrivacyPolicy(),
      wakeWord: this.wakeWord.status(),
      latency: { ...this.latency },
      updatedAt: new Date().toISOString(),
    };
  }

  private startEventPump(session: LiveSessionHandle, myGen: number): void {
    this.pumpAbort?.abort();
    const ac = new AbortController();
    this.pumpAbort = ac;

    void (async () => {
      try {
        for await (const ev of session.events()) {
          if (ac.signal.aborted || myGen !== this.generation) break;
          this.handleLiveEvent(ev, myGen);
        }
      } catch (err) {
        if (!ac.signal.aborted && myGen === this.generation) {
          this.lastError = err instanceof Error ? err.message : String(err);
          this.transition("failed");
        }
      }
    })();
  }

  private handleLiveEvent(ev: LiveSessionEvent, myGen: number): void {
    if (myGen !== this.generation) return;

    switch (ev.type) {
      case "audio": {
        if (!this.firstProviderAudioRecorded) {
          this.firstProviderAudioRecorded = true;
          this.latency = {
            ...this.latency,
            firstProviderAudioMs: Number((performance.now() - this.activationEpochMs).toFixed(2)),
          };
        }
        if (this.state !== "assistant_speaking" && this.state !== "closing") {
          this.transition("assistant_speaking");
        }
        const gen = this.deps.audio.getPlaybackGeneration();
        this.deps.audio.submitPlaybackAudio(Buffer.from(ev.data), gen);
        break;
      }
      case "input_transcription": {
        if (this.privacy.persistTranscriptions) {
          this.inputTranscript = ev.text;
        }
        this.emitSnapshot();
        break;
      }
      case "output_transcription": {
        if (this.privacy.persistTranscriptions) {
          this.outputTranscript = ev.text;
        }
        this.emitSnapshot();
        break;
      }
      case "function_call": {
        this.activeToolName = ev.calls[0]?.name;
        this.transition("tool_executing");
        break;
      }
      case "approval_required": {
        this.activeToolName = ev.approval.tool;
        this.pendingApprovalId = ev.approval.id;
        this.transition("awaiting_approval");
        break;
      }
      case "tool_result": {
        this.activeToolName = undefined;
        this.pendingApprovalId = undefined;
        if (this.state === "tool_executing" || this.state === "awaiting_approval") {
          this.transition("processing");
        }
        break;
      }
      case "interrupted": {
        void this.deps.audio.interruptPlayback();
        this.transition("interrupted");
        this.transition("listening");
        break;
      }
      case "turn_complete": {
        this.clearProcessingFallback();
        if (this.state === "assistant_speaking" || this.state === "processing" || this.state === "user_speaking") {
          this.transition("listening");
        }
        break;
      }
      case "reconnecting": {
        this.transition("reconnecting");
        break;
      }
      case "reconnected": {
        this.transition("listening");
        break;
      }
      case "error": {
        this.lastError = ev.error.message;
        this.emitSnapshot();
        break;
      }
      case "close": {
        if (this.state !== "closing" && this.state !== "disabled") {
          this.transition("disabled");
        }
        break;
      }
      default:
        break;
    }
  }

  private processingFallbackTimer: ReturnType<typeof setTimeout> | undefined;

  private clearProcessingFallback(): void {
    if (this.processingFallbackTimer) {
      clearTimeout(this.processingFallbackTimer);
      this.processingFallbackTimer = undefined;
    }
  }

  private armProcessingFallback(myGen: number): void {
    this.clearProcessingFallback();
    this.processingFallbackTimer = setTimeout(() => {
      this.processingFallbackTimer = undefined;
      if (myGen === this.generation && this.state === "processing") {
        this.transition("listening");
      }
    }, 12_000);
    this.processingFallbackTimer.unref?.();
  }

  private transition(next: VoiceSessionState): void {
    if (next !== "processing") {
      this.clearProcessingFallback();
    }
    if (this.state === next) return;
    const allowed = VALID_TRANSITIONS[this.state];
    if (allowed && !allowed.has(next)) {
      throw new AelvoError(
        "LIVE_SESSION_STATE_INVALID",
        `Invalid voice session transition: ${this.state} -> ${next} (${newId("vtr")})`,
      );
    }
    this.state = next;
    this.emitSnapshot();
  }

  private emitSnapshot(): void {
    const snap = this.snapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }
}

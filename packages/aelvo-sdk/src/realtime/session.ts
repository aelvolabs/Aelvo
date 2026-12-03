import { randomUUID } from "node:crypto";
import { inspect } from "node:util";
import type {
  RealtimeActivityState,
  RealtimeAudioChunk,
  RealtimeConnectionState,
  RealtimeInboundEvent,
  RealtimeInterruptionResult,
  RealtimeSessionBoundary,
  RealtimeSessionConfig,
  RealtimeSessionContinuity,
  RealtimeToolResponse,
} from "../contracts/realtime.js";
import type { TelemetrySink } from "../contracts/telemetry.js";
import { redactSecrets } from "../errors/redaction.js";
import {
  AelvoSdkError,
  CancellationError,
  ConnectionError,
  InvalidConfigError,
  InvalidProtocolResponseError,
  InvalidRequestError,
  ResourceExhaustedError,
  TimeoutError,
  UnsupportedCapabilityError,
} from "../errors/sdk-error.js";
import { BoundedAsyncQueue } from "../streaming/bounded-queue.js";
import type { RealtimeConnection, RealtimePayload, RealtimeTransportFrame } from "../transport/realtime.js";
import {
  audioFormatForInput,
  BoundedAudioBuffer,
  computeAudioDurationMs,
  DEFAULT_INPUT_AUDIO_MIME,
  validateAudioChunk,
} from "./media.js";
import { RealtimeRecoveryPolicy } from "./recovery.js";

export interface RealtimeDecodedMessage {
  readonly events: readonly RealtimeInboundEvent[];
  readonly privateResumptionHandle?: string;
}

export interface RealtimeProtocolDriver {
  readonly providerId: string;
  connect(params: {
    readonly resumptionHandle?: string;
    readonly signal: AbortSignal;
  }): Promise<RealtimeConnection>;
  encodeSetup(config: RealtimeSessionConfig, resumptionHandle?: string): RealtimePayload;
  encodeText(text: string, turnComplete: boolean): RealtimePayload | readonly RealtimePayload[];
  encodeRealtimeText(text: string): RealtimePayload | readonly RealtimePayload[];
  encodeAudio(chunk: Uint8Array, mimeType: string): RealtimePayload;
  encodeActivityStart(): RealtimePayload;
  encodeActivityEnd(): RealtimePayload;
  encodeAudioStreamEnd(): RealtimePayload;
  encodeToolResponses(responses: readonly RealtimeToolResponse[]): RealtimePayload | readonly RealtimePayload[];
  encodeInterrupt?(): RealtimePayload | undefined;
  encodeCancelResponse?(responseId?: string): RealtimePayload | undefined;
  encodeTruncateAudio?(itemId: string, contentIndex: number, audioEndMs: number): RealtimePayload | undefined;
  encodeDeleteItem?(itemId: string): RealtimePayload | undefined;
  encodeSessionUpdate?(patch: Partial<RealtimeSessionConfig>): RealtimePayload | undefined;
  decodeFrame(
    frame: RealtimeTransportFrame,
    context: { readonly generationId: string },
  ): RealtimeDecodedMessage;
  classifyClose(code: number, reason: string): AelvoSdkError;
  classifyError(error: unknown): AelvoSdkError;
}

type OutboundItem =
  | { readonly kind: "text"; readonly text: string; readonly turnComplete: boolean }
  | { readonly kind: "realtime_text"; readonly text: string }
  | { readonly kind: "audio"; readonly data: Uint8Array; readonly mimeType: string }
  | { readonly kind: "activity_start" }
  | { readonly kind: "activity_end" }
  | { readonly kind: "audio_stream_end" }
  | { readonly kind: "tool_response"; readonly responses: readonly RealtimeToolResponse[] }
  | { readonly kind: "cancel_response"; readonly responseId?: string }
  | { readonly kind: "truncate_audio"; readonly itemId: string; readonly contentIndex: number; readonly audioEndMs: number }
  | { readonly kind: "delete_item"; readonly itemId: string }
  | { readonly kind: "session_update"; readonly patch: Partial<RealtimeSessionConfig> };

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(err: Error): void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}

export class ManagedRealtimeSession implements RealtimeSessionBoundary {
  readonly sessionId: string;
  private readonly driver: RealtimeProtocolDriver;
  private readonly config: RealtimeSessionConfig;
  private readonly recovery: RealtimeRecoveryPolicy;
  private readonly telemetry: TelemetrySink | undefined;
  private readonly extraSecrets: readonly string[];

  private connState: RealtimeConnectionState = "idle";
  private actState: RealtimeActivityState = "listening";
  private currentGenId: string = `gen_${randomUUID()}`;
  private connGeneration = 0;

  private connection: RealtimeConnection | undefined;
  private connectionAbort: AbortController | undefined;
  private readonly sessionAbort = new AbortController();
  private setupDeferred: Deferred<void> = createDeferred<void>();
  private setupComplete = false;
  private setupTimer: ReturnType<typeof setTimeout> | undefined;
  private goAwayTimer: ReturnType<typeof setTimeout> | undefined;

  private readonly eventQueue: BoundedAsyncQueue<RealtimeInboundEvent>;
  private readonly inputQueue: OutboundItem[] = [];
  private readonly maxInputQueue: number;
  private readonly audioBuffer: BoundedAudioBuffer;
  private readonly sequences = new Map<string, number>();

  private privateResumptionHandle: string | undefined;
  private currentResumed = false;
  private currentContinuity: RealtimeSessionContinuity = "original";
  private reconnectAttempts = 0;
  private activeResponseId: string | undefined;
  private playedAudioMs = 0;
  private recoveryStartedAt = 0;
  private recovering = false;
  private awaitingReconnectSetup = false;
  private pumpRunning = false;
  private closed = false;
  private closing = false;
  private expectedClose = false;
  private callerAbortCleanup: (() => void) | undefined;

  constructor(params: {
    readonly driver: RealtimeProtocolDriver;
    readonly config: RealtimeSessionConfig;
    readonly telemetry?: TelemetrySink;
    readonly extraSecrets?: readonly string[];
  }) {
    this.sessionId = `rt_${randomUUID()}`;
    this.driver = params.driver;
    this.config = params.config;
    this.telemetry = params.telemetry;
    this.extraSecrets = params.extraSecrets ?? [];
    this.recovery = new RealtimeRecoveryPolicy(params.config.recovery);
    this.maxInputQueue = Math.max(8, params.config.maxSendQueueItems ?? 256);
    this.audioBuffer = new BoundedAudioBuffer({
      initialGenerationId: this.currentGenId,
      ...(params.config.maxAudioBufferBytes === undefined
        ? {}
        : { maxBytes: params.config.maxAudioBufferBytes }),
      ...(params.config.audioOverflowPolicy === undefined
        ? {}
        : { overflowPolicy: params.config.audioOverflowPolicy }),
    });
    this.eventQueue = new BoundedAsyncQueue<RealtimeInboundEvent>(
      params.config.maxEventQueueItems ?? 1024,
    );

    if (params.config.signal !== undefined) {
      const sig = params.config.signal;
      if (sig.aborted) {
        this.sessionAbort.abort(sig.reason ?? new CancellationError("Session aborted by caller"));
      } else {
        const onAbort = (): void => {
          void this.close("Aborted by caller");
        };
        sig.addEventListener("abort", onAbort, { once: true });
        this.callerAbortCleanup = () => sig.removeEventListener("abort", onAbort);
      }
    }
  }

  get state(): RealtimeConnectionState {
    return this.connState;
  }

  get activityState(): RealtimeActivityState {
    return this.actState;
  }

  get generationId(): string {
    return this.currentGenId;
  }

  get connectionGeneration(): number {
    return this.connGeneration;
  }

  get audioBufferStats(): { readonly bufferedBytes: number; readonly droppedChunks: number } {
    return {
      bufferedBytes: this.audioBuffer.bufferedBytes,
      droppedChunks: this.audioBuffer.droppedCount,
    };
  }

  events(): AsyncIterable<RealtimeInboundEvent> {
    return this.eventQueue;
  }

  [Symbol.asyncIterator](): AsyncIterator<RealtimeInboundEvent> {
    return this.eventQueue[Symbol.asyncIterator]();
  }

  async start(): Promise<void> {
    if (this.connState !== "idle") {
      throw new InvalidConfigError("Realtime session has already been started", {
        providerId: this.driver.providerId,
        stage: "validation",
      });
    }
    if (this.sessionAbort.signal.aborted) {
      throw new CancellationError("Realtime session cancelled before start", {
        providerId: this.driver.providerId,
        stage: "connect",
      });
    }

    try {
      await this.connectOnce(false);
      await this.setupDeferred.promise;
    } catch (err) {
      const classified = this.driver.classifyError(err);
      this.failPermanent(classified);
      throw classified;
    }
  }

  async sendText(text: string, turnComplete = true): Promise<void> {
    this.assertOpenForInput();
    if (text.trim().length === 0) {
      throw new InvalidRequestError("Realtime text input must not be empty", {
        providerId: this.driver.providerId,
        stage: "validation",
      });
    }
    if (text.length > 100_000) {
      throw new InvalidRequestError("Realtime text input exceeds 100,000 characters", {
        providerId: this.driver.providerId,
        stage: "validation",
      });
    }
    this.enqueueInput({ kind: "text", text, turnComplete });
    this.setActivityState("listening");
    this.startPump();
  }

  async sendRealtimeText(text: string): Promise<void> {
    this.assertOpenForInput();
    if (text.trim().length === 0) {
      throw new InvalidRequestError("Realtime text input must not be empty", {
        providerId: this.driver.providerId,
        stage: "validation",
      });
    }
    this.enqueueInput({ kind: "realtime_text", text });
    this.setActivityState("listening");
    this.startPump();
  }

  async sendAudio(chunk: Uint8Array | RealtimeAudioChunk, mimeType?: string): Promise<void> {
    this.assertOpenForInput();
    const rawBytes = chunk instanceof Uint8Array ? chunk : chunk.data;
    const rawMime = chunk instanceof Uint8Array ? mimeType : (chunk.mimeType ?? mimeType);
    const streamId = chunk instanceof Uint8Array ? "default" : (chunk.streamId ?? "default");
    const seq = chunk instanceof Uint8Array ? undefined : chunk.sequence;

    const effectiveMime = rawMime ?? this.config.speech?.inputAudioMimeType ?? DEFAULT_INPUT_AUDIO_MIME;
    validateAudioChunk(rawBytes, effectiveMime, "Realtime audio chunk", this.driver.providerId);
    const format = audioFormatForInput(effectiveMime, this.driver.providerId);

    if (seq !== undefined) {
      const expected = this.sequences.get(streamId) ?? 0;
      if (seq !== expected) {
        throw new InvalidRequestError(
          `Realtime audio stream "${streamId}" expected sequence ${expected}, received ${seq}`,
          { providerId: this.driver.providerId, stage: "validation" },
        );
      }
      this.sequences.set(streamId, expected + 1);
    }

    // Copy caller buffer so buffer reuse cannot corrupt queued audio frames
    this.enqueueInput({
      kind: "audio",
      data: rawBytes.slice(),
      mimeType: format.mimeType,
    });
    this.setActivityState("user_speaking");
    this.startPump();
  }

  async sendActivityStart(): Promise<void> {
    this.assertOpenForInput();
    if (this.config.vad?.mode !== "manual") {
      throw new InvalidRequestError("Explicit activityStart requires vad.mode = 'manual'", {
        providerId: this.driver.providerId,
        stage: "validation",
      });
    }
    this.enqueueInput({ kind: "activity_start" });
    this.setActivityState("user_speaking");
    this.startPump();
  }

  async sendActivityEnd(): Promise<void> {
    this.assertOpenForInput();
    if (this.config.vad?.mode !== "manual") {
      throw new InvalidRequestError("Explicit activityEnd requires vad.mode = 'manual'", {
        providerId: this.driver.providerId,
        stage: "validation",
      });
    }
    this.enqueueInput({ kind: "activity_end" });
    this.setActivityState("listening");
    this.startPump();
  }

  async sendAudioStreamEnd(): Promise<void> {
    this.assertOpenForInput();
    if (this.config.vad?.mode === "manual") {
      throw new InvalidRequestError("audioStreamEnd is only valid with automatic VAD", {
        providerId: this.driver.providerId,
        stage: "validation",
      });
    }
    this.enqueueInput({ kind: "audio_stream_end" });
    this.startPump();
  }

  async sendToolResponses(responses: readonly RealtimeToolResponse[]): Promise<void> {
    this.assertOpenForInput();
    if (responses.length === 0) return;
    for (const r of responses) {
      if (r.id.trim().length === 0 || r.name.trim().length === 0) {
        throw new InvalidRequestError("Realtime tool response requires non-empty id and name", {
          providerId: this.driver.providerId,
          stage: "validation",
        });
      }
    }
    this.enqueueInput({ kind: "tool_response", responses });
    this.startPump();
  }

  async interrupt(): Promise<RealtimeInterruptionResult> {
    if (
      this.closed ||
      this.closing ||
      this.connState === "idle" ||
      this.connState === "connecting" ||
      this.connState === "setting_up" ||
      this.connState === "reconnecting" ||
      this.connState === "failed"
    ) {
      throw new InvalidRequestError(
        `Cannot interrupt realtime session in state "${this.connState}"`,
        {
          providerId: this.driver.providerId,
          stage: "validation",
        },
      );
    }
    const previousGen = this.currentGenId;
    const nextGen = `gen_${randomUUID()}`;
    this.currentGenId = nextGen;
    const clearedOutputChunks = this.audioBuffer.advanceGeneration(nextGen);

    let providerNotified = false;
    const interruptPayload = this.driver.encodeInterrupt?.();
    if (interruptPayload !== undefined && this.connection !== undefined) {
      try {
        await this.connection.send(interruptPayload);
        providerNotified = true;
      } catch {
        providerNotified = false;
      }
    }

    this.actState = "interrupted";
    this.emitEvent({
      type: "interrupted",
      generationId: previousGen,
      providerNotified,
      clearedOutputChunks,
    });
    this.emitStateChanged();

    return {
      generationId: previousGen,
      providerNotified,
      clearedOutputChunks,
      remoteStatus: providerNotified ? "provider_confirmed" : "unknown",
    };
  }

  async cancelResponse(responseId?: string): Promise<void> {
    this.assertOpenForInput();
    if (this.driver.encodeCancelResponse === undefined) {
      throw new UnsupportedCapabilityError(
        `Provider "${this.driver.providerId}" does not support response cancellation`,
        { providerId: this.driver.providerId, stage: "validation" },
      );
    }
    this.enqueueInput({
      kind: "cancel_response",
      ...(responseId === undefined ? {} : { responseId }),
    });
    this.startPump();
  }

  async truncateAudio(itemId: string, contentIndex: number, audioEndMs: number): Promise<void> {
    this.assertOpenForInput();
    if (this.driver.encodeTruncateAudio === undefined) {
      throw new UnsupportedCapabilityError(
        `Provider "${this.driver.providerId}" does not support conversation item audio truncation`,
        { providerId: this.driver.providerId, stage: "validation" },
      );
    }
    if (itemId.trim().length === 0 || !Number.isInteger(contentIndex) || contentIndex < 0 || !Number.isFinite(audioEndMs) || audioEndMs < 0) {
      throw new InvalidRequestError("truncateAudio requires valid itemId, non-negative integer contentIndex, and non-negative audioEndMs", {
        providerId: this.driver.providerId,
        stage: "validation",
      });
    }
    this.enqueueInput({
      kind: "truncate_audio",
      itemId,
      contentIndex,
      audioEndMs: Math.round(audioEndMs),
    });
    this.startPump();
  }

  async deleteItem(itemId: string): Promise<void> {
    this.assertOpenForInput();
    if (this.driver.encodeDeleteItem === undefined) {
      throw new UnsupportedCapabilityError(
        `Provider "${this.driver.providerId}" does not support conversation item deletion`,
        { providerId: this.driver.providerId, stage: "validation" },
      );
    }
    if (itemId.trim().length === 0) {
      throw new InvalidRequestError("deleteItem requires a non-empty itemId", {
        providerId: this.driver.providerId,
        stage: "validation",
      });
    }
    this.enqueueInput({ kind: "delete_item", itemId });
    this.startPump();
  }

  async updateSession(patch: Partial<RealtimeSessionConfig>): Promise<void> {
    this.assertOpenForInput();
    if (this.driver.encodeSessionUpdate === undefined) {
      throw new UnsupportedCapabilityError(
        `Provider "${this.driver.providerId}" does not support live session updates`,
        { providerId: this.driver.providerId, stage: "validation" },
      );
    }
    this.enqueueInput({ kind: "session_update", patch });
    this.startPump();
  }

  recordAudioPlayback(durationMs: number): void {
    if (Number.isFinite(durationMs) && durationMs > 0) {
      this.playedAudioMs += durationMs;
    }
  }

  getPlayedAudioMs(): number {
    return this.playedAudioMs;
  }

  async close(reason = "Normal closure"): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.closing = true;
    this.expectedClose = true;
    this.setConnectionState("closing");
    this.clearTimers();
    this.callerAbortCleanup?.();
    this.callerAbortCleanup = undefined;
    this.sessionAbort.abort(new CancellationError(reason));
    this.connectionAbort?.abort(new CancellationError(reason));
    this.connectionAbort = undefined;
    this.inputQueue.splice(0);
    this.audioBuffer.clear();

    const conn = this.connection;
    this.connection = undefined;
    if (conn !== undefined) {
      await conn.close(1000, reason);
    }

    this.setupDeferred.reject(new CancellationError("Realtime session closed"));
    this.setConnectionState("closed");
    this.emitEvent({ type: "closed", code: 1000, reason, expected: true });
    this.eventQueue.end();
  }

  toJSON(): Record<string, unknown> {
    return {
      sessionId: this.sessionId,
      providerId: this.driver.providerId,
      model: this.config.model,
      state: this.connState,
      activityState: this.actState,
      connectionGeneration: this.connGeneration,
      hasResumptionHandle: this.privateResumptionHandle !== undefined,
    };
  }

  [inspect.custom](): string {
    return `ManagedRealtimeSession(id=${this.sessionId}, provider=${this.driver.providerId}, state=${this.connState})`;
  }

  private assertOpenForInput(): void {
    if (this.closed || this.closing || this.connState === "failed") {
      throw new InvalidRequestError("Realtime session is closed or failed", {
        providerId: this.driver.providerId,
        stage: "validation",
      });
    }
    if (this.connState === "idle") {
      throw new InvalidRequestError("Realtime session has not been started", {
        providerId: this.driver.providerId,
        stage: "validation",
      });
    }
  }

  private enqueueInput(item: OutboundItem): void {
    if (this.inputQueue.length >= this.maxInputQueue) {
      throw new ResourceExhaustedError(
        `Realtime input queue exceeded ${this.maxInputQueue} buffered items`,
        { providerId: this.driver.providerId, stage: "request" },
      );
    }
    this.inputQueue.push(item);
  }

  private startPump(): void {
    if (this.pumpRunning || this.closed || this.closing) return;
    this.pumpRunning = true;
    void this.runPump();
  }

  private async runPump(): Promise<void> {
    try {
      await this.setupDeferred.promise;
      while (!this.closed && !this.closing) {
        const item = this.inputQueue.shift();
        if (item === undefined) break;
        const conn = this.connection;
        if (conn === undefined) {
          this.inputQueue.unshift(item);
          break;
        }
        const payload = this.encodeOutbound(item);
        if (Array.isArray(payload)) {
          for (const frame of payload) {
            await conn.send(frame);
          }
        } else {
          await conn.send(payload as RealtimePayload);
        }
      }
    } catch (err) {
      if (!this.closed && !this.closing) {
        this.handleConnectionFailure(err);
      }
    } finally {
      this.pumpRunning = false;
      if (!this.closed && !this.closing && this.setupComplete && this.inputQueue.length > 0) {
        this.startPump();
      }
    }
  }

  private encodeOutbound(item: OutboundItem): RealtimePayload | readonly RealtimePayload[] {
    switch (item.kind) {
      case "text":
        return this.driver.encodeText(item.text, item.turnComplete);
      case "realtime_text":
        return this.driver.encodeRealtimeText(item.text);
      case "audio":
        return this.driver.encodeAudio(item.data, item.mimeType);
      case "activity_start":
        return this.driver.encodeActivityStart();
      case "activity_end":
        return this.driver.encodeActivityEnd();
      case "audio_stream_end":
        return this.driver.encodeAudioStreamEnd();
      case "tool_response":
        return this.driver.encodeToolResponses(item.responses);
      case "cancel_response": {
        const payload = this.driver.encodeCancelResponse?.(item.responseId ?? this.activeResponseId);
        if (payload === undefined) {
          throw new UnsupportedCapabilityError(
            `Provider "${this.driver.providerId}" does not support response cancellation`,
            { providerId: this.driver.providerId, stage: "request" },
          );
        }
        return payload;
      }
      case "truncate_audio": {
        const payload = this.driver.encodeTruncateAudio?.(item.itemId, item.contentIndex, item.audioEndMs);
        if (payload === undefined) {
          throw new UnsupportedCapabilityError(
            `Provider "${this.driver.providerId}" does not support conversation item audio truncation`,
            { providerId: this.driver.providerId, stage: "request" },
          );
        }
        return payload;
      }
      case "delete_item": {
        const payload = this.driver.encodeDeleteItem?.(item.itemId);
        if (payload === undefined) {
          throw new UnsupportedCapabilityError(
            `Provider "${this.driver.providerId}" does not support conversation item deletion`,
            { providerId: this.driver.providerId, stage: "request" },
          );
        }
        return payload;
      }
      case "session_update": {
        const payload = this.driver.encodeSessionUpdate?.(item.patch);
        if (payload === undefined) {
          throw new UnsupportedCapabilityError(
            `Provider "${this.driver.providerId}" does not support live session updates`,
            { providerId: this.driver.providerId, stage: "request" },
          );
        }
        return payload;
      }
    }
  }

  private async connectOnce(isReconnect: boolean): Promise<void> {
    if (this.closed || this.closing) {
      throw new CancellationError("Realtime session closed");
    }

    this.connGeneration += 1;
    const generation = this.connGeneration;
    const abort = new AbortController();
    this.connectionAbort = abort;
    this.setupComplete = false;
    this.setupDeferred = createDeferred<void>();

    const handle = this.config.sessionResumption === true ? this.privateResumptionHandle : undefined;
    this.currentResumed = handle !== undefined;
    this.currentContinuity = !isReconnect
      ? "original"
      : this.currentResumed
        ? "resumed"
        : "replacement";

    this.setConnectionState(isReconnect ? "reconnecting" : "connecting");

    const conn = await this.driver.connect({
      ...(handle === undefined ? {} : { resumptionHandle: handle }),
      signal: abort.signal,
    });

    if (generation !== this.connGeneration || this.closed || this.closing) {
      await conn.close(1000, "Superseded");
      throw new CancellationError("Realtime connection superseded");
    }

    this.connection = conn;
    this.setConnectionState("setting_up");
    this.emitEvent({
      type: "open",
      connectionGeneration: generation,
      resumed: this.currentResumed,
      continuity: this.currentContinuity,
    });

    this.startSetupTimer(generation);
    try {
      const setupPayload = this.driver.encodeSetup(this.config, handle);
      await conn.send(setupPayload);
    } catch (err) {
      this.teardownCurrentConnection(this.driver.classifyError(err));
      throw err;
    }

    void this.consumeFrames(conn, generation);
  }

  private async consumeFrames(conn: RealtimeConnection, generation: number): Promise<void> {
    try {
      for await (const frame of conn.events()) {
        if (generation !== this.connGeneration || this.closed || this.closing) return;

        if (frame.type === "error") {
          this.handleConnectionFailure(frame.error);
          return;
        }
        if (frame.type === "close") {
          if (this.expectedClose || this.closing || this.closed) return;
          const err = this.driver.classifyClose(frame.code, frame.reason);
          this.handleConnectionFailure(err);
          return;
        }

        const decoded = this.driver.decodeFrame(frame, { generationId: this.currentGenId });
        if (decoded.privateResumptionHandle !== undefined) {
          this.privateResumptionHandle = decoded.privateResumptionHandle;
        }

        for (const evt of decoded.events) {
          if (generation !== this.connGeneration || this.closed || this.closing) break;
          this.handleDecodedEvent(evt, generation);
        }
      }
      if (
        generation === this.connGeneration &&
        !this.expectedClose &&
        !this.closing &&
        !this.closed
      ) {
        this.handleConnectionFailure(
          new ConnectionError("Realtime transport stream ended unexpectedly", {
            providerId: this.driver.providerId,
            stage: "stream_parse",
            retryable: true,
          }),
        );
      }
    } catch (err) {
      if (generation === this.connGeneration && !this.expectedClose && !this.closing && !this.closed) {
        this.handleConnectionFailure(err);
      }
    }
  }

  private handleDecodedEvent(event: RealtimeInboundEvent, generation: number): void {
    switch (event.type) {
      case "ready": {
        this.setupComplete = true;
        this.clearSetupTimer();
        this.reconnectAttempts = 0;
        this.recovering = false;
        this.setConnectionState("connected");
        this.setActivityState("listening");
        this.setupDeferred.resolve();
        this.telemetry?.emit({
          type: "first_event",
          providerId: this.driver.providerId,
          ttfeMs: 0,
        });
        this.emitEvent({
          type: "ready",
          ...(event.sessionId === undefined ? {} : { sessionId: event.sessionId }),
          connectionGeneration: generation,
          resumed: this.currentResumed,
          continuity: this.currentContinuity,
        });
        this.startPump();
        return;
      }
      case "text_delta":
        if (event.generationId !== this.currentGenId) {
          return;
        }
        this.setActivityState(event.thought === true ? "model_thinking" : "model_responding");
        this.emitEvent(event);
        return;
      case "audio_chunk": {
        // Generation fencing: ignore late audio from an interrupted generation
        if (event.generationId !== this.currentGenId) {
          return;
        }
        const prevDropped = this.audioBuffer.droppedCount;
        this.audioBuffer.push({
          data: event.data,
          mimeType: event.mimeType,
          generationId: event.generationId,
        });
        if (this.audioBuffer.droppedCount > prevDropped) {
          this.emitEvent({
            type: "audio_dropped",
            droppedChunks: this.audioBuffer.droppedCount - prevDropped,
            droppedBytes: event.data.byteLength,
          });
        }
        // Consume immediately after accounting so buffer stays bounded to consumer pace
        this.audioBuffer.shift();
        this.setActivityState("model_responding");
        const durationMs = event.durationMs ?? computeAudioDurationMs(event.data.byteLength, event.format);
        this.emitEvent({
          ...event,
          durationMs,
        });
        return;
      }
      case "vad_speech_started":
        this.setActivityState("user_speaking");
        this.emitEvent(event);
        return;
      case "vad_speech_stopped":
        this.setActivityState("listening");
        this.emitEvent(event);
        return;
      case "response_created":
        this.activeResponseId = event.responseId;
        this.playedAudioMs = 0;
        this.setActivityState("model_responding");
        this.emitEvent(event);
        return;
      case "response_done": {
        if (event.generationId !== this.currentGenId && event.status !== "cancelled") {
          return;
        }
        if (event.responseId === undefined || event.responseId === this.activeResponseId) {
          this.activeResponseId = undefined;
        }
        const nextGen = `gen_${randomUUID()}`;
        this.currentGenId = nextGen;
        this.audioBuffer.advanceGeneration(nextGen);
        this.setActivityState("listening");
        this.emitEvent(event);
        return;
      }
      case "tool_calls":
        this.setActivityState("tool_pending");
        this.emitEvent(event);
        return;
      case "interrupted": {
        const prevGen = this.currentGenId;
        const nextGen = `gen_${randomUUID()}`;
        this.currentGenId = nextGen;
        this.activeResponseId = undefined;
        const cleared = this.audioBuffer.advanceGeneration(nextGen);
        this.setActivityState("interrupted");
        this.emitEvent({
          type: "interrupted",
          generationId: prevGen,
          providerNotified: event.providerNotified,
          clearedOutputChunks: cleared,
        });
        return;
      }
      case "turn_complete": {
        const nextGen = `gen_${randomUUID()}`;
        this.currentGenId = nextGen;
        this.activeResponseId = undefined;
        this.audioBuffer.advanceGeneration(nextGen);
        this.setActivityState("listening");
        this.emitEvent(event);
        return;
      }
      case "go_away": {
        this.emitEvent(event);
        if (event.timeLeftMs !== undefined && !this.recovering && this.goAwayTimer === undefined) {
          const delay = Math.max(0, event.timeLeftMs - 1_000);
          this.goAwayTimer = setTimeout(() => {
            this.goAwayTimer = undefined;
            this.scheduleReconnect("Provider GoAway notice received");
          }, delay);
        }
        return;
      }
      case "error":
        if (event.fatal) {
          this.handleConnectionFailure(event.error);
        } else {
          this.emitEvent(event);
        }
        return;
      default:
        this.emitEvent(event);
    }
  }

  private startSetupTimer(generation: number): void {
    this.clearSetupTimer();
    const timeoutMs = this.config.setupTimeoutMs ?? 15_000;
    if (timeoutMs <= 0 || !Number.isFinite(timeoutMs)) return;
    this.setupTimer = setTimeout(() => {
      if (generation !== this.connGeneration || this.setupComplete || this.closed || this.closing) {
        return;
      }
      this.handleConnectionFailure(
        new TimeoutError(`Realtime setup did not complete within ${timeoutMs}ms`, {
          providerId: this.driver.providerId,
          stage: "connect",
          retryable: true,
        }),
      );
    }, timeoutMs);
  }

  private handleConnectionFailure(rawError: unknown): void {
    if (this.expectedClose || this.closing || this.closed) return;
    if (this.recovering && !this.awaitingReconnectSetup) return;
    const wasInitialConnecting = !this.setupComplete && this.connGeneration <= 1;
    const classified = this.driver.classifyError(rawError);
    this.teardownCurrentConnection(classified);

    if (this.awaitingReconnectSetup || wasInitialConnecting) {
      // Initial start() or executeReconnect() awaits setupDeferred; let it handle the rejection cleanly
      return;
    }

    if (!this.recovery.shouldRetry(classified)) {
      this.failPermanent(classified);
      return;
    }

    this.scheduleReconnect(classified.message);
  }

  private scheduleReconnect(reason: string): void {
    if (this.recovering || this.closing || this.closed) return;
    if (this.reconnectAttempts === 0) {
      this.recoveryStartedAt = Date.now();
    }
    if (
      this.reconnectAttempts >= this.recovery.maxAttempts ||
      (this.recovery.maxTotalDurationMs > 0 &&
        Date.now() - this.recoveryStartedAt > this.recovery.maxTotalDurationMs)
    ) {
      this.failPermanent(
        new ConnectionError(
          `Realtime reconnect budget exhausted: ${redactSecrets(reason, this.extraSecrets)}`,
          { providerId: this.driver.providerId, stage: "connect", retryable: false },
        ),
      );
      return;
    }

    this.recovering = true;
    const attemptIndex = this.reconnectAttempts;
    this.reconnectAttempts += 1;
    const delayMs = this.recovery.delayMs(attemptIndex);
    this.setConnectionState("reconnecting");
    this.emitEvent({
      type: "reconnecting",
      attempt: this.reconnectAttempts,
      delayMs,
      reason: redactSecrets(reason, this.extraSecrets),
    });

    void this.executeReconnect(delayMs);
  }

  private async executeReconnect(delayMs: number): Promise<void> {
    try {
      await this.recovery.waitBeforeReconnect(delayMs, this.sessionAbort.signal);
      if (this.closed || this.closing) return;
      if (this.connection !== undefined) {
        this.teardownCurrentConnection(new CancellationError("Replaced by reconnect"));
      }
      this.awaitingReconnectSetup = true;
      try {
        await this.connectOnce(true);
        await this.setupDeferred.promise;
      } finally {
        this.awaitingReconnectSetup = false;
      }
      if (this.closed || this.closing) return;
      this.recovering = false;
      this.emitEvent({
        type: "reconnected",
        resumed: this.currentResumed,
        continuity: this.currentContinuity,
        connectionGeneration: this.connGeneration,
      });
    } catch (err) {
      if (this.closed || this.closing) return;
      const classified = this.driver.classifyError(err);
      if (
        this.currentResumed &&
        this.recovery.allowReplacementSession &&
        !this.recovery.shouldRetry(classified)
      ) {
        // Stale or expired handle: clear it and open an explicit replacement session
        this.privateResumptionHandle = undefined;
        this.currentResumed = false;
        this.recovering = false;
        this.scheduleReconnect("Session resumption unavailable; opening replacement session");
        return;
      }
      if (!this.recovery.shouldRetry(classified)) {
        this.failPermanent(classified);
        return;
      }
      this.recovering = false;
      this.scheduleReconnect(classified.message);
    }
  }

  private teardownCurrentConnection(reason: Error): void {
    this.clearTimers();
    this.connGeneration += 1;
    this.connectionAbort?.abort(reason);
    this.connectionAbort = undefined;
    const conn = this.connection;
    this.connection = undefined;
    if (conn !== undefined) {
      void conn.close(1000, "Teardown");
    }
    this.setupComplete = false;
    this.setupDeferred.reject(reason);
    this.setupDeferred = createDeferred<void>();
  }

  private failPermanent(error: AelvoSdkError): void {
    if (this.closed) return;
    this.closed = true;
    this.closing = true;
    this.clearTimers();
    this.callerAbortCleanup?.();
    this.callerAbortCleanup = undefined;
    this.connectionAbort?.abort(error);
    this.connectionAbort = undefined;
    const conn = this.connection;
    this.connection = undefined;
    if (conn !== undefined) {
      void conn.close(1000, "Failed");
    }
    this.sessionAbort.abort(error);
    this.inputQueue.splice(0);
    this.audioBuffer.clear();
    this.setupDeferred.reject(error);
    this.setConnectionState("failed");
    this.emitEvent({ type: "error", error, fatal: true });
    this.emitEvent({ type: "closed", expected: false, reason: error.message });
    this.eventQueue.end(error);
  }

  private setConnectionState(next: RealtimeConnectionState): void {
    if (this.connState === next) return;
    this.connState = next;
    this.emitStateChanged();
  }

  private setActivityState(next: RealtimeActivityState): void {
    if (this.actState === next) return;
    this.actState = next;
    this.emitStateChanged();
  }

  private emitStateChanged(): void {
    if (this.closed && this.connState !== "closed" && this.connState !== "failed") return;
    this.emitEvent({
      type: "state_changed",
      connectionState: this.connState,
      activityState: this.actState,
      connectionGeneration: this.connGeneration,
    });
  }

  private emitEvent(event: RealtimeInboundEvent): void {
    try {
      this.eventQueue.push(event);
    } catch (err) {
      if (err instanceof ResourceExhaustedError || err instanceof InvalidProtocolResponseError) {
        this.failPermanent(err);
      }
    }
  }

  private clearSetupTimer(): void {
    if (this.setupTimer !== undefined) {
      clearTimeout(this.setupTimer);
      this.setupTimer = undefined;
    }
  }

  private clearTimers(): void {
    this.clearSetupTimer();
    if (this.goAwayTimer !== undefined) {
      clearTimeout(this.goAwayTimer);
      this.goAwayTimer = undefined;
    }
  }
}

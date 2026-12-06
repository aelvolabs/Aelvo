import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { arch, cpus, freemem, platform, totalmem, uptime } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Logger } from "../observability/logger.js";
import type { EventBus } from "../runtime/events/bus.js";
import type { PolicyService } from "../security/policies/policy.js";
import type { SandboxBridge } from "../security/sandbox/index.js";
import { AelvoError } from "../shared/errors/index.js";
import { newId } from "../shared/ids.js";
import {
  MAX_IPC_MESSAGE_BYTES,
  MEDIA_FRAME_HEADER_BYTES,
  MEDIA_FRAME_MAGIC,
  MediaFrameDecoder,
  NATIVE_PROTOCOL_VERSION,
  NativeEventSchema,
  type NativeEvent,
  NativeResponseSchema,
  type MediaFrame,
  type NativeCancel,
  type NativeRequest,
  type NativeResourceSnapshot,
  type NativeResponse,
  type NativeWorkerState,
  type PlatformCapabilityMatrix,
} from "./protocol.js";

const MAX_PENDING_REQUESTS = 64;

export interface NativeWorkerTransport {
  send(jsonLine: string): void;
  sendBinary?(frame: Buffer): void;
  onMessage(handler: (jsonLine: string) => void): void;
  onBinary?(handler: (frame: MediaFrame) => void): void;
  onExit(handler: (code: number | null) => void): void;
  close(): Promise<void>;
}

export function resolveNativeWorkerBinary(packageRoot = process.cwd()): string | undefined {
  const exe = process.platform === "win32" ? "aelvo_native_worker.exe" : "aelvo_native_worker";
  const moduleRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const candidates = [
    join(packageRoot, "native_worker", "target", "release", exe),
    join(packageRoot, "native_worker", "target", "debug", exe),
    join(packageRoot, "bin", exe),
    join(moduleRoot, "native_worker", "target", "release", exe),
    join(moduleRoot, "bin", exe),
  ];
  return candidates.find((p) => existsSync(p));
}

export function createStdioWorkerTransport(binaryPath: string): NativeWorkerTransport {
  const child = spawn(binaryPath, [], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  child.stdin?.on("error", () => {
    // Ignore EPIPE when worker exits while frames/requests are in flight
  });
  let msgHandler: ((line: string) => void) | undefined;
  let binHandler: ((frame: MediaFrame) => void) | undefined;
  let exitHandler: ((code: number | null) => void) | undefined;
  let stdoutBuf: Buffer = Buffer.alloc(0);
  const frameDecoder = new MediaFrameDecoder();

  child.stdout?.on("data", (chunk: Buffer) => {
    stdoutBuf = stdoutBuf.byteLength === 0 ? chunk : Buffer.concat([stdoutBuf, chunk]);
    while (stdoutBuf.byteLength > 0) {
      if (stdoutBuf.byteLength >= 4 && stdoutBuf.subarray(0, 4).equals(MEDIA_FRAME_MAGIC)) {
        if (stdoutBuf.byteLength < MEDIA_FRAME_HEADER_BYTES) break;
        const payloadLen = stdoutBuf.readUInt32BE(20);
        const total = MEDIA_FRAME_HEADER_BYTES + payloadLen;
        if (stdoutBuf.byteLength < total) break;
        const slice = stdoutBuf.subarray(0, total);
        stdoutBuf = stdoutBuf.subarray(total);
        for (const f of frameDecoder.push(slice)) {
          binHandler?.(f);
        }
      } else {
        const nl = stdoutBuf.indexOf(0x0a);
        if (nl === -1) break;
        const line = stdoutBuf.subarray(0, nl).toString("utf8").trim();
        stdoutBuf = stdoutBuf.subarray(nl + 1);
        if (line.length > 0) msgHandler?.(line);
      }
    }
  });

  child.on("exit", (code) => exitHandler?.(code));

  return {
    send(jsonLine: string): void {
      child.stdin?.write(`${jsonLine}\n`);
    },
    sendBinary(frame: Buffer): void {
      child.stdin?.write(frame);
    },
    onMessage(handler: (jsonLine: string) => void): void {
      msgHandler = handler;
    },
    onBinary(handler: (frame: MediaFrame) => void): void {
      binHandler = handler;
    },
    onExit(handler: (code: number | null) => void): void {
      exitHandler = handler;
    },
    async close(): Promise<void> {
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      if (!child.killed) {
        child.kill();
      }
    },
  };
}

interface PendingEntry {
  readonly requestId: string;
  readonly generation: number;
  readonly timer: NodeJS.Timeout;
  readonly resolve: (res: NativeResponse) => void;
  readonly reject: (err: Error) => void;
}

export class NativeWorkerBridge {
  private state: NativeWorkerState = "not_started";
  private generation = 0;
  private transport: NativeWorkerTransport | undefined;
  private readonly pending = new Map<string, PendingEntry>();
  private restartCount = 0;
  private readonly maxRestarts = 3;

  private readonly binaryListeners = new Set<(frame: MediaFrame) => void>();
  private readonly eventListeners = new Set<(ev: NativeEvent) => void>();
  private readonly exitListeners = new Set<(code: number | null) => void>();

  constructor(
    private readonly deps: {
      readonly sandbox: SandboxBridge;
      readonly policy?: PolicyService;
      readonly events?: EventBus;
      readonly logger?: Logger;
      readonly createTransport?: () => Promise<NativeWorkerTransport>;
    },
  ) {}

  onBinaryFrame(listener: (frame: MediaFrame) => void): () => void {
    this.binaryListeners.add(listener);
    return () => this.binaryListeners.delete(listener);
  }

  onEvent(listener: (ev: NativeEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onExit(listener: (code: number | null) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  sendBinaryFrame(frame: Buffer): void {
    if (!this.transport?.sendBinary || this.state !== "ready") {
      throw new AelvoError("TOOL_UNAVAILABLE", "Native worker binary stream is not ready");
    }
    this.transport.sendBinary(frame);
  }

  getState(): NativeWorkerState {
    return this.state;
  }

  getGeneration(): number {
    return this.generation;
  }

  private startPromise: Promise<void> | undefined;

  async ensureStarted(): Promise<void> {
    if (this.state === "ready") return;
    if (this.startPromise) return this.startPromise;
    return this.start();
  }

  async start(): Promise<void> {
    if (this.state === "ready") {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    if (this.deps.policy?.isEmergencyStopActive()) {
      throw new AelvoError("EMERGENCY_STOP", "Emergency stop is active; native worker startup blocked");
    }
    if (!this.deps.createTransport) {
      // No native worker binary compiled/configured on host; remain safely not_started
      this.state = "not_started";
      return;
    }

    this.state = "starting";
    this.generation += 1;
    const myGen = this.generation;

    const runStart = async (): Promise<void> => {
      try {
        const transport = await this.deps.createTransport!();
        this.transport = transport;
        transport.onMessage((line) => this.handleIncomingLine(line, myGen));
        transport.onBinary?.((frame) => {
          if (myGen !== this.generation) return;
          for (const l of this.binaryListeners) l(frame);
        });
        transport.onExit((code) => this.handleWorkerExit(code, myGen));

        this.state = "handshaking";
        const res = await this.request("worker.handshake", {}, { deadlineMs: 3_000 });
        if (!res.ok) {
          throw new Error(res.error?.message ?? "Native worker handshake rejected");
        }
        this.state = "ready";
        this.restartCount = 0;
      } catch (err) {
        this.state = "failed";
        await this.cleanupTransport();
        throw err;
      } finally {
        this.startPromise = undefined;
      }
    };

    this.startPromise = runStart();
    return this.startPromise;
  }

  async request(
    operation: string,
    payload: Record<string, unknown> = {},
    options: { readonly deadlineMs?: number; readonly signal?: AbortSignal } = {},
  ): Promise<NativeResponse> {
    if (this.deps.policy?.isEmergencyStopActive()) {
      throw new AelvoError("EMERGENCY_STOP", "Emergency stop active; native IPC blocked");
    }
    if (options.signal?.aborted) {
      throw new AelvoError("EXECUTION_ABORTED", "Native request cancelled before dispatch");
    }
    if (!this.transport || (this.state !== "ready" && this.state !== "handshaking")) {
      throw new AelvoError("TOOL_UNAVAILABLE", `Native worker is not ready (state=${this.state})`);
    }
    if (this.pending.size >= MAX_PENDING_REQUESTS) {
      throw new AelvoError("TOOL_QUEUE_FULL", `Native IPC pending queue full (max=${MAX_PENDING_REQUESTS})`);
    }

    const requestId = newId("nreq");
    const generation = this.generation;
    const deadlineMs = Math.max(50, Math.min(300_000, options.deadlineMs ?? 5_000));

    const envelope: NativeRequest = {
      protocolVersion: NATIVE_PROTOCOL_VERSION,
      kind: "request",
      requestId,
      generation,
      operation,
      deadlineMs,
      payload,
    };

    const serialized = JSON.stringify(envelope);
    if (Buffer.byteLength(serialized, "utf8") > MAX_IPC_MESSAGE_BYTES) {
      throw new AelvoError("TOOL_INPUT_INVALID", "Native IPC request exceeds maximum payload bytes");
    }

    return new Promise<NativeResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(requestId)) {
          this.sendCancel(requestId, generation);
          reject(new AelvoError("EXECUTION_TIMEOUT", `Native IPC request ${operation} timed out after ${deadlineMs}ms`));
        }
      }, deadlineMs);
      timer.unref();

      const onAbort = () => {
        if (this.pending.delete(requestId)) {
          clearTimeout(timer);
          this.sendCancel(requestId, generation);
          reject(new AelvoError("EXECUTION_ABORTED", `Native IPC request ${operation} cancelled`));
        }
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });

      this.pending.set(requestId, {
        requestId,
        generation,
        timer,
        resolve: (res) => {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", onAbort);
          resolve(res);
        },
        reject: (err) => {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
      });

      try {
        this.transport!.send(serialized);
      } catch (sendErr) {
        this.pending.delete(requestId);
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        reject(sendErr instanceof Error ? sendErr : new Error(String(sendErr)));
      }
    });
  }

  private sendCancel(requestId: string, generation: number): void {
    if (!this.transport) return;
    const msg: NativeCancel = {
      protocolVersion: NATIVE_PROTOCOL_VERSION,
      kind: "cancel",
      requestId,
      generation,
    };
    try {
      this.transport.send(JSON.stringify(msg));
    } catch {
      // ignore transport send error during cancel
    }
  }

  private handleIncomingLine(line: string, transportGen: number): void {
    if (transportGen !== this.generation) {
      // Reject late messages from an obsolete worker generation
      return;
    }
    if (Buffer.byteLength(line, "utf8") > MAX_IPC_MESSAGE_BYTES) {
      this.deps.logger?.warn({ generation: transportGen }, "Dropped oversized native IPC message");
      return;
    }

    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      this.deps.logger?.warn({ generation: transportGen }, "Dropped malformed JSON from native worker");
      return;
    }

    const respParsed = NativeResponseSchema.safeParse(raw);
    if (respParsed.success) {
      const resp = respParsed.data;
      if (resp.generation !== this.generation) return;
      const entry = this.pending.get(resp.requestId);
      if (!entry) return; // Unknown or already-settled requestId ignored safely
      this.pending.delete(resp.requestId);
      entry.resolve(resp);
      return;
    }

    const evtParsed = NativeEventSchema.safeParse(raw);
    if (evtParsed.success) {
      if (evtParsed.data.generation !== this.generation) return;
      for (const listener of this.exitListeners.size >= 0 ? this.eventListeners : []) {
        listener(evtParsed.data);
      }
      this.deps.events?.publish({
        type: "system.notice",
        level: "info",
        message: `[native:${evtParsed.data.event}] ${JSON.stringify(evtParsed.data.payload).slice(0, 200)}`,
      });
    }
  }

  private handleWorkerExit(code: number | null, transportGen: number): void {
    if (transportGen !== this.generation) return;
    const wasStopping = this.state === "stopping" || this.state === "stopped";
    this.state = wasStopping ? "stopped" : "failed";

    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(
        new AelvoError(
          "EXECUTION_FAILED",
          `Native worker exited unexpectedly (code=${String(code)})`,
        ),
      );
      this.pending.delete(id);
    }
    this.transport = undefined;

    for (const listener of this.exitListeners) {
      listener(code);
    }

    if (!wasStopping && this.restartCount < this.maxRestarts && !this.deps.policy?.isEmergencyStopActive()) {
      this.restartCount += 1;
    }
  }

  abortAll(reason = "Emergency stop"): number {
    let aborted = 0;
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.sendCancel(id, entry.generation);
      entry.reject(new AelvoError("EMERGENCY_STOP", reason));
      this.pending.delete(id);
      aborted += 1;
    }
    return aborted;
  }

  async stop(): Promise<void> {
    if (this.state === "stopped" || this.state === "not_started") return;
    this.state = "stopping";
    this.abortAll("Native worker stopping");
    await this.cleanupTransport();
    this.state = "stopped";
  }

  private async cleanupTransport(): Promise<void> {
    const t = this.transport;
    this.transport = undefined;
    if (t) {
      try {
        await t.close();
      } catch {
        // ignore close errors
      }
    }
  }

  observeSystemResources(): NativeResourceSnapshot {
    return {
      source: "node_os_observation",
      platform: platform(),
      arch: arch(),
      cpuCount: cpus().length,
      totalMemoryBytes: totalmem(),
      freeMemoryBytes: freemem(),
      processRssBytes: process.memoryUsage().rss,
      uptimeSeconds: Math.round(uptime()),
      observedAt: new Date().toISOString(),
    };
  }

  capabilities(): PlatformCapabilityMatrix {
    const sb = this.deps.sandbox.status();
    const sandboxVerified = sb.readiness === "AVAILABLE_AND_VERIFIED";
    const nativeWorkerVerified = this.state === "ready";
    return {
      os: platform(),
      arch: arch(),
      protocolVersion: NATIVE_PROTOCOL_VERSION,
      workerVersion: "0.1.0",
      workerState: this.state,
      sandboxVerified,
      nativeWorkerVerified,
      supportedOperations: [
        "system.resources",
        "media.frame_codec",
        ...(sandboxVerified ? ["sandbox.fs_jail", "sandbox.process_supervision"] : []),
        ...(nativeWorkerVerified
          ? [
              "worker.handshake",
              "worker.heartbeat",
              "audio.devices",
              "audio.capture_start",
              "audio.capture_stop",
              "audio.playback_start",
              "audio.playback_flush",
              "audio.playback_status",
              "audio.playback_stop",
              "audio.resample",
              "audio.vad_process",
              "os.applications_list",
              "os.applications_running",
              "os.application_launch",
              "os.application_close",
              "os.open_target",
              "os.displays_list",
              "os.windows_list",
              "os.window_manage",
              "os.clipboard_read",
              "os.clipboard_write",
              "os.notification_show",
              "os.hotkey_register",
              "os.hotkey_unregister",
              "os.hotkeys_list",
            ]
          : []),
      ],
      unsupportedOperations: [
        ...(!sandboxVerified ? ["sandbox.compiled_binary_unavailable"] : []),
        ...(!nativeWorkerVerified ? ["audio.physical_capture", "audio.physical_playback"] : []),
        ...(process.platform !== "win32" || !nativeWorkerVerified ? ["os.global_hotkeys"] : []),
        "perception.screen_capture",
      ],
      limitations: [
        "GPU utilization/VRAM intentionally omitted (no verified native GPU provider).",
        ...(!sandboxVerified
          ? ["Rust sandbox_core binary not compiled on host (rustc/cargo/MSVC unavailable)."]
          : []),
      ],
    };
  }
}

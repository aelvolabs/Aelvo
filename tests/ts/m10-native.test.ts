import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { AelvoApplication } from "../../src/app.js";
import { NativeWorkerBridge, type NativeWorkerTransport } from "../../src/native/bridge.js";
import {
  encodeMediaFrame,
  MAX_BINARY_FRAME_BYTES,
  MAX_IPC_MESSAGE_BYTES,
  MediaFrameDecoder,
  NATIVE_PROTOCOL_VERSION,
} from "../../src/native/protocol.js";
import { runDiagnostics } from "../../src/runtime/diagnostics.js";
import type { CredentialBackend } from "../../src/security/credentials/backends.js";
import { PolicyService } from "../../src/security/policies/policy.js";
import { SandboxBridge } from "../../src/security/sandbox/index.js";
import { testConfig } from "./helpers.js";

class InMemoryCredentialBackend implements CredentialBackend {
  readonly kind = "env" as const;
  private readonly secrets = new Map<string, string>();
  async available(): Promise<boolean> { return true; }
  async write(name: string, secret: string): Promise<void> { this.secrets.set(name, secret); }
  async read(name: string): Promise<string | undefined> { return this.secrets.get(name); }
  async remove(name: string): Promise<boolean> { return this.secrets.delete(name); }
}

class MockNativeTransport implements NativeWorkerTransport {
  onMsg?: (line: string) => void;
  onExitCb?: (code: number | null) => void;
  sent: string[] = [];
  closed = false;

  send(jsonLine: string): void {
    this.sent.push(jsonLine);
    const parsed = JSON.parse(jsonLine) as {
      kind: string;
      requestId?: string;
      generation: number;
      operation?: string;
    };
    if (parsed.kind === "request" && parsed.operation === "worker.handshake") {
      this.onMsg?.(
        JSON.stringify({
          protocolVersion: NATIVE_PROTOCOL_VERSION,
          kind: "response",
          requestId: parsed.requestId,
          generation: parsed.generation,
          ok: true,
          payload: { workerVersion: "0.1.0" },
        }),
      );
    } else if (parsed.kind === "request" && parsed.operation === "echo") {
      this.onMsg?.(
        JSON.stringify({
          protocolVersion: NATIVE_PROTOCOL_VERSION,
          kind: "response",
          requestId: parsed.requestId,
          generation: parsed.generation,
          ok: true,
          payload: { echoed: true },
        }),
      );
    }
  }
  onMessage(handler: (jsonLine: string) => void): void { this.onMsg = handler; }
  onExit(handler: (code: number | null) => void): void { this.onExitCb = handler; }
  async close(): Promise<void> { this.closed = true; }
}

describe("M10 Native Worker Protocol, Binary Framing, Adversarial & Diagnostics", () => {
  it("encodes and decodes binary media frames across fragmented chunks and rejects malformed/oversized headers", () => {
    const pcm = Buffer.alloc(640, 0x2a);
    const f1 = encodeMediaFrame({
      mediaType: 1,
      streamId: 7,
      sequence: 1,
      timestampMs: 100,
      payload: pcm,
    });
    const f2 = encodeMediaFrame({
      mediaType: 1,
      streamId: 7,
      sequence: 2,
      timestampMs: 120,
      payload: pcm,
      endOfStream: true,
    });

    const combined = Buffer.concat([f1, f2]);
    const decoder = new MediaFrameDecoder();
    // Feed fragmented chunks
    const decoded = [
      ...decoder.push(combined.subarray(0, 15)),
      ...decoder.push(combined.subarray(15, 700)),
      ...decoder.push(combined.subarray(700)),
    ];
    expect(decoded.length).toBe(2);
    expect(decoded[0]!.sequence).toBe(1);
    expect(decoded[0]!.endOfStream).toBe(false);
    expect(decoded[1]!.sequence).toBe(2);
    expect(decoded[1]!.endOfStream).toBe(true);
    expect(decoded[1]!.payload.equals(pcm)).toBe(true);

    // Reject invalid magic
    const badMagic = Buffer.from(f1);
    badMagic[0] = 0x00;
    expect(() => new MediaFrameDecoder().push(badMagic)).toThrow();

    // Reject oversized length header BEFORE buffering payload
    const hugeHeader = Buffer.from(f1.subarray(0, 24));
    hugeHeader.writeUInt32BE(MAX_BINARY_FRAME_BYTES + 1, 20);
    expect(() => new MediaFrameDecoder().push(hugeHeader)).toThrow();

    // Benchmark 5,000 synthetic binary frames (~3.2 MB PCM)
    const t0 = performance.now();
    const benchDecoder = new MediaFrameDecoder();
    for (let i = 0; i < 5_000; i++) {
      const frame = encodeMediaFrame({
        mediaType: 1,
        streamId: 1,
        sequence: i,
        timestampMs: i * 20,
        payload: pcm,
      });
      benchDecoder.push(frame);
    }
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(2_000);
  });

  it("enforces worker lifecycle, generation isolation, malformed/oversized IPC rejection, cancellation, crash recovery & emergency stop", async () => {
    let activeTransport!: MockNativeTransport;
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
      createTransport: async () => {
        activeTransport = new MockNativeTransport();
        return activeTransport;
      },
    });

    expect(bridge.getState()).toBe("not_started");
    await bridge.start();
    expect(bridge.getState()).toBe("ready");
    expect(bridge.getGeneration()).toBe(1);

    // Valid echo request
    const res = await bridge.request("echo", { hello: "world" });
    expect(res.ok).toBe(true);

    // Adversarial: malformed JSON, unsupported version, oversized message, stale generation
    activeTransport.onMsg?.("{not json");
    activeTransport.onMsg?.(JSON.stringify({ protocolVersion: 99, kind: "response", requestId: "x", generation: 1, ok: true }));
    activeTransport.onMsg?.("x".repeat(MAX_IPC_MESSAGE_BYTES + 10));
    activeTransport.onMsg?.(JSON.stringify({ protocolVersion: 1, kind: "response", requestId: "unknown", generation: 0, ok: true }));
    expect(bridge.getState()).toBe("ready");

    // Cancellation sends cancel envelope
    const ac = new AbortController();
    const slowPromise = bridge.request("slow.op", {}, { signal: ac.signal, deadlineMs: 5_000 });
    ac.abort();
    await expect(slowPromise).rejects.toThrow();
    expect(activeTransport.sent.some((s) => s.includes('"kind":"cancel"'))).toBe(true);

    // Crash rejects pending requests and transitions to failed
    const inFlight = bridge.request("hang.op", {}, { deadlineMs: 5_000 });
    activeTransport.onExitCb?.(1);
    await expect(inFlight).rejects.toThrow();
    expect(bridge.getState()).toBe("failed");

    // Restart increments generation; stale gen-1 responses are ignored
    await bridge.start();
    expect(bridge.getGeneration()).toBe(2);
    expect(bridge.getState()).toBe("ready");

    // Emergency stop aborts pending requests and blocks new ones
    const pendingStop = bridge.request("hang.op", {}, { deadlineMs: 5_000 });
    policy.setEmergencyStop(true, "user");
    expect(bridge.abortAll("Emergency stop")).toBe(1);
    await expect(pendingStop).rejects.toThrow();
    await expect(bridge.request("echo")).rejects.toThrow();

    await bridge.stop();
  });

  it("exposes honest capability matrix, real OS resource snapshot without fabricated GPU, and doctor diagnostics", async () => {
    const root = mkdtempSync(join(tmpdir(), "aelvo-m10-"));
    const ws = join(root, "ws");
    const data = join(root, "data");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(ws, { recursive: true });
    mkdirSync(data, { recursive: true });

    try {
      const app = await AelvoApplication.create({
        config: testConfig(ws, data),
        credentialBackend: new InMemoryCredentialBackend(),
      });

      const caps = app.native.capabilities();
      expect(caps.os).toBe(process.platform);
      expect(caps.protocolVersion).toBe(NATIVE_PROTOCOL_VERSION);
      expect(caps.unsupportedOperations).toContain("audio.physical_capture");

      const res = app.native.observeSystemResources();
      expect(res.cpuCount).toBeGreaterThanOrEqual(1);
      expect(res.totalMemoryBytes).toBeGreaterThan(0);
      expect(res.processRssBytes).toBeGreaterThan(0);
      expect((res as unknown as Record<string, unknown>)["gpuUtilization"]).toBeUndefined();

      const checks = await runDiagnostics(app, { network: false });
      const nw = checks.find((c) => c.name === "native_worker");
      expect(nw).toBeDefined();
      app.close();
    } finally {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Ignore transient Windows WAL handle cleanup
      }
    }
  });
});

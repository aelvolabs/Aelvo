import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LiveServerMessage } from "@google/genai";
import { afterEach, describe, expect, it } from "vitest";
import { AelvoApplication } from "../../src/app.js";
import { GoogleLiveTransport, type LiveTransport, type LiveTransportConnectRequest, type LiveTransportConnection } from "../../src/intelligence/providers/google/live/transport.js";
import { LiveSessionManager } from "../../src/intelligence/providers/google/live/session.js";
import { LiveToolDispatcher } from "../../src/intelligence/providers/google/live/tool-dispatch.js";
import { ApprovalService } from "../../src/security/approvals/service.js";
import type { ToolExecutionRecord } from "../../src/shared/contracts/index.js";
import type { LiveSessionEvent, LiveSessionHandle, ProviderFunctionCall } from "../../src/intelligence/providers/types.js";
import { MockGateway } from "../../src/intelligence/providers/mock/gateway.js";
import { silentLogger } from "../../src/observability/logger.js";
import type { CredentialBackend } from "../../src/security/credentials/backends.js";
import { testConfig } from "./helpers.js";

class MemoryCredentialBackend implements CredentialBackend {
  readonly kind = "env" as const;
  private readonly values = new Map<string, string>();
  async available(): Promise<boolean> {
    return true;
  }
  async read(name: string): Promise<string | undefined> {
    return this.values.get(name);
  }
  async write(name: string, secret: string): Promise<void> {
    this.values.set(name, secret);
  }
  async remove(name: string): Promise<void> {
    this.values.delete(name);
  }
}

function message(partial: Partial<LiveServerMessage>): LiveServerMessage {
  return partial as LiveServerMessage;
}

function audioBase64(bytes: number[]): string {
  return Buffer.from(bytes).toString("base64");
}

type SentKind = "client_content" | "realtime" | "tool_response";

interface SentItem {
  kind: SentKind;
  payload: unknown;
}

class FakeConnection implements LiveTransportConnection {
  readonly sent: SentItem[] = [];
  closeCount = 0;
  closed = false;
  constructor(readonly callbacks: LiveTransportConnectRequest["callbacks"]) {}

  sendClientContent(params: Parameters<LiveTransportConnection["sendClientContent"]>[0]): void {
    this.sent.push({ kind: "client_content", payload: params });
  }
  sendRealtimeInput(params: Parameters<LiveTransportConnection["sendRealtimeInput"]>[0]): void {
    this.sent.push({ kind: "realtime", payload: params });
  }
  sendToolResponse(params: Parameters<LiveTransportConnection["sendToolResponse"]>[0]): void {
    this.sent.push({ kind: "tool_response", payload: params });
  }
  close(): void {
    this.closeCount += 1;
    this.closed = true;
  }

  server(partial: Partial<LiveServerMessage>): void {
    this.callbacks.onMessage(message(partial));
  }
  serverError(error: Error): void {
    this.callbacks.onError?.(error);
  }
  serverClose(code?: number, reason?: string): void {
    this.callbacks.onClose?.(code, reason);
  }
}

class FakeTransport implements LiveTransport {
  readonly requests: LiveTransportConnectRequest[] = [];
  readonly connections: FakeConnection[] = [];
  readonly connectErrors: unknown[] = [];
  hang = false;

  async connect(request: LiveTransportConnectRequest): Promise<LiveTransportConnection> {
    this.requests.push(request);
    if (this.hang) return await new Promise<LiveTransportConnection>(() => undefined);
    if (this.connectErrors.length > 0) throw this.connectErrors.shift();
    const connection = new FakeConnection(request.callbacks);
    this.connections.push(connection);
    queueMicrotask(() => request.callbacks.onOpen?.());
    return connection;
  }
}

interface TestLiveApp {
  app: AelvoApplication;
  transport: FakeTransport;
  root: string;
  cleanup: () => void;
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

const VALID_KEY = "AIzaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

async function createLiveApp(options: { apiKey?: string; liveModel?: string; credentialBackend?: CredentialBackend } = {}): Promise<TestLiveApp> {
  const root = mkdtempSync(join(tmpdir(), "aelvo-live-"));
  const workspace = join(root, "workspace");
  const dataDir = join(root, "data");
  const transport = new FakeTransport();
  const config = {
    ...testConfig(workspace, dataDir),
    model: "mock-model",
    liveModel: options.liveModel ?? "gemini-3.8-live",
    apiKey: options.apiKey,
  };
  const app = await AelvoApplication.create({
    config,
    logger: silentLogger,
    gateway: new MockGateway([]),
    liveTransport: transport,
    credentialBackend: options.credentialBackend ?? new MemoryCredentialBackend(),
    packageRoot: root,
  });
  const cleanup = (): void => {
    try {
      app.close();
    } catch {
      // Tests may close the application explicitly.
    }
    rmSync(root, { recursive: true, force: true });
  };
  cleanups.push(cleanup);
  return { app, transport, root, cleanup };
}

async function makeSession(
  app: TestLiveApp,
  config: Parameters<LiveSessionManager["createLiveSession"]>[0] = {},
): Promise<{ handle: LiveSessionHandle; iterator: AsyncIterator<LiveSessionEvent>; connection: FakeConnection }> {
  const handle = await app.app.live.createLiveSession({
    model: "gemini-3.8-live",
    responseModalities: ["AUDIO"],
    ...config,
  });
  const connection = app.transport.connections.at(-1);
  if (connection === undefined) throw new Error("No fake connection was created");
  const iterator = handle.events()[Symbol.asyncIterator]();
  connection.server({ setupComplete: { sessionId: "provider-session" } });
  await nextEvent(iterator, (event) => event.type === "setup_complete");
  return { handle, iterator, connection };
}

async function nextEvent(
  iterator: AsyncIterator<LiveSessionEvent>,
  predicate: (event: LiveSessionEvent) => boolean,
  timeoutMs = 2_000,
): Promise<LiveSessionEvent> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("Timed out waiting for a Live event");
    const result = await Promise.race([
      iterator.next(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Timed out waiting for a Live event")), remaining),
      ),
    ]);
    if (result.done === true) throw new Error("Live event stream ended");
    if (predicate(result.value)) return result.value;
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for condition");
}

describe("Gemini Live session lifecycle and protocol", () => {
  it("connects with verified SDK configuration, normalizes mixed server fields, and closes idempotently", async () => {
    const app = await createLiveApp({ apiKey: VALID_KEY });
    const { handle, iterator, connection } = await makeSession(app, {
      inputAudioTranscription: true,
      outputAudioTranscription: true,
      inputLanguageCodes: ["en", "te", "hi"],
      sessionResumption: true,
      contextWindowCompression: { triggerTokens: 8_000, targetTokens: 4_000 },
    });

    expect(app.transport.requests[0]?.model).toBe("gemini-3.8-live");
    expect(app.transport.requests[0]?.config.responseModalities).toEqual(["AUDIO"]);
    expect(app.transport.requests[0]?.config.sessionResumption).toEqual({});
    expect(app.transport.requests[0]?.config.contextWindowCompression).toEqual({
      triggerTokens: "8000",
      slidingWindow: { targetTokens: "4000" },
    });

    const audioBytes = [1, 0, 2, 0];
    connection.server({
      serverContent: {
        modelTurn: {
          role: "model",
          parts: [
            { text: "Hello " },
            { inlineData: { mimeType: "audio/pcm;rate=24000", data: audioBase64(audioBytes) } },
          ],
        },
        outputTranscription: { text: "नमस्ते", finished: true },
        inputTranscription: { text: "Hello", finished: false },
        turnComplete: true,
      },
      usageMetadata: { promptTokenCount: 7, responseTokenCount: 3 },
      goAway: { timeLeft: "5s" },
      sessionResumptionUpdate: { resumable: true, newHandle: "secret-handle" },
    });

    const events: LiveSessionEvent[] = [];
    for (let index = 0; index < 8; index += 1) {
      const event = await nextEvent(iterator, () => true);
      events.push(event);
    }
    expect(events.slice(0, 5).map((event) => event.type)).toEqual([
      "text",
      "audio",
      "input_transcription",
      "output_transcription",
      "turn_complete",
    ]);
    expect(events.map((event) => event.type)).toContain("usage");
    expect(events.map((event) => event.type)).toContain("connection_expiring");
    expect(events.map((event) => event.type)).toContain("resumption_update");
    const audio = events.find((event) => event.type === "audio");
    expect(audio?.type === "audio" ? Array.from(audio.data) : []).toEqual(audioBytes);
    expect(events.some((event) => event.type === "connection_expiring")).toBe(true);

    handle.close();
    handle.close();
    expect(connection.closeCount).toBe(1);
    expect(handle.connectionState()).toBe("CLOSED");
  });

  it("validates model capability, missing credentials, duplicate session ids, and connect timeout", async () => {
    const noCredentials = await createLiveApp({ apiKey: undefined });
    await expect(
      noCredentials.app.live.createLiveSession({ model: "gemini-3.8-live" }),
    ).rejects.toMatchObject({ code: "PROVIDER_NOT_CONFIGURED" });

    const app = await createLiveApp({ apiKey: VALID_KEY });
    await expect(
      app.app.live.createLiveSession({ model: "gemini-2.5-flash" }),
    ).rejects.toMatchObject({ code: "PROVIDER_MODEL_UNSUPPORTED" });

    const { handle } = await makeSession(app, { sessionId: "duplicate-live" });
    await expect(
      app.app.live.createLiveSession({ model: "gemini-3.8-live", sessionId: "duplicate-live" }),
    ).rejects.toMatchObject({ code: "LIVE_SESSION_STATE_INVALID" });
    handle.close();

    app.transport.hang = true;
    await expect(
      app.app.live.createLiveSession({ model: "gemini-3.8-live", connectTimeoutMs: 25 }),
    ).rejects.toMatchObject({ code: "PROVIDER_TIMEOUT" });
  });

  it("fails setup honestly, bounds queue growth, and rejects invalid audio/order", async () => {
    const app = await createLiveApp({ apiKey: VALID_KEY });
    const timeoutSession = await app.app.live.createLiveSession({
      model: "gemini-3.8-live",
      setupTimeoutMs: 20,
      reconnect: { maxAttempts: 0 },
    });
    const timeoutEvents = timeoutSession.events()[Symbol.asyncIterator]();
    await nextEvent(timeoutEvents, (event) => event.type === "error");
    expect(timeoutSession.connectionState()).toBe("FAILED");

    const bounded = await app.app.live.createLiveSession({ model: "gemini-3.8-live", maxInputQueue: 1 });
    bounded.sendText("first", false);
    expect(() => bounded.sendText("second", false)).toThrowError(
      expect.objectContaining({ code: "LIVE_QUEUE_OVERFLOW" }),
    );
    bounded.close();

    const { handle } = await makeSession(app);
    expect(() => handle.sendAudio({ data: new Uint8Array([1]), streamId: "a", sequence: 0 })).toThrowError(
      expect.objectContaining({ code: "LIVE_PROTOCOL_INVALID" }),
    );
    expect(() => handle.sendAudio({ data: new Uint8Array([1, 0]), mimeType: "audio/webm", streamId: "a", sequence: 0 })).toThrowError(
      expect.objectContaining({ code: "LIVE_PROTOCOL_INVALID" }),
    );
    handle.sendAudio({ data: new Uint8Array([1, 0]), streamId: "a", sequence: 0 });
    expect(() => handle.sendAudio({ data: new Uint8Array([2, 0]), streamId: "a", sequence: 2 })).toThrowError(
      expect.objectContaining({ code: "LIVE_SESSION_STATE_INVALID" }),
    );
    handle.close();
  });

  it("emits interruptions with the invalidated generation and preserves multilingual transcript text", async () => {
    const app = await createLiveApp({ apiKey: VALID_KEY });
    const { handle, iterator, connection } = await makeSession(app, {
      inputAudioTranscription: true,
      outputAudioTranscription: true,
    });

    handle.sendAudio({ data: new Uint8Array([1, 0, 2, 0]), streamId: "mic", sequence: 0 });
    await waitFor(() => connection.sent.some((item) => item.kind === "realtime"));
    const sentAudio = connection.sent.find((item) => item.kind === "realtime");
    expect(sentAudio?.payload).toMatchObject({ audio: { mimeType: "audio/pcm;rate=16000" } });

    connection.server({
      serverContent: {
        modelTurn: { role: "model", parts: [{ text: "नमस्ते, హాయ్!" }] },
        interrupted: true,
      },
    });
    const interrupted = await nextEvent(iterator, (event) => event.type === "interrupted");
    expect(interrupted).toMatchObject({ providerNotified: true });
    const firstGeneration = interrupted.type === "interrupted" ? interrupted.generationId : "";
    handle.interrupt();
    const appInterrupt = await nextEvent(iterator, (event) => event.type === "interrupted");
    expect(appInterrupt).toMatchObject({ providerNotified: false });
    expect(appInterrupt.type === "interrupted" ? appInterrupt.generationId : "").not.toBe(firstGeneration);

    connection.server({
      serverContent: {
        inputTranscription: { text: "नमस्ते", finished: true },
        outputTranscription: { text: "हैलो", finished: true },
        turnComplete: true,
      },
    });
    await nextEvent(iterator, (event) => event.type === "turn_complete");
    const messages = app.app.memory.recentMessages(handle.sessionId);
    expect(messages.some((entry) => entry.content === "नमस्ते")).toBe(true);
    expect(messages.some((entry) => entry.content === "हैलो")).toBe(true);
    handle.close();
  });

  it("rejects unsupported TEXT output on native-audio Live models", async () => {
    const app = await createLiveApp({ apiKey: VALID_KEY });
    await expect(
      app.app.live.createLiveSession({ model: "gemini-3.8-live", responseModalities: ["TEXT"] }),
    ).rejects.toMatchObject({ code: "PROVIDER_MODEL_UNSUPPORTED" });
  });

  it("sends low-latency realtime text through the official realtime input path", async () => {
    const app = await createLiveApp({ apiKey: VALID_KEY });
    const { handle, connection } = await makeSession(app);
    handle.sendRealtimeText("నమస్తే, hello");
    await waitFor(() => connection.sent.some((item) => item.kind === "realtime" && "text" in (item.payload as object)));
    const realtime = connection.sent.find(
      (item) => item.kind === "realtime" && "text" in (item.payload as object),
    );
    expect(realtime?.payload).toEqual({ text: "నమస్తే, hello" });
    handle.close();
  });

  it("supports manual VAD activity signals only when automatic detection is disabled", async () => {
    const app = await createLiveApp({ apiKey: VALID_KEY });
    const { handle, connection } = await makeSession(app, {
      automaticActivityDetection: false,
      responseModalities: ["AUDIO"],
    });
    handle.sendActivityStart("mic");
    handle.sendAudio({ data: new Uint8Array([1, 0]), streamId: "mic", sequence: 0 });
    handle.sendActivityEnd("mic");
    await waitFor(() => connection.sent.filter((item) => item.kind === "realtime").length >= 3);
    const realtime = connection.sent
      .filter((item) => item.kind === "realtime")
      .map((item) => item.payload as Record<string, unknown>);
    expect(realtime[0]).toHaveProperty("activityStart");
    expect(realtime[1]).toHaveProperty("audio");
    expect(realtime[2]).toHaveProperty("activityEnd");
    expect(() => handle.sendAudioStreamEnd("mic")).toThrowError(
      expect.objectContaining({ code: "LIVE_SESSION_STATE_INVALID" }),
    );
    handle.close();
  });

  it("bounds the outbound event queue and surfaces overflow as a fault rather than silent loss", async () => {
    const app = await createLiveApp({ apiKey: VALID_KEY });
    const handle = await app.app.live.createLiveSession({
      model: "gemini-3.8-live",
      maxEventQueue: 1,
      reconnect: { maxAttempts: 0 },
    });
    const connection = app.transport.connections[0];
    const iterator = handle.events()[Symbol.asyncIterator]();
    if (connection === undefined) throw new Error("No connection");
    connection.server({ setupComplete: { sessionId: "overflow" } });
    await nextEvent(iterator, (event) => event.type === "open");
    await expect(iterator.next()).rejects.toMatchObject({ code: "LIVE_QUEUE_OVERFLOW" });
    expect(handle.connectionState()).toBe("FAILED");
  });

  it("fails closed on a malformed function call and removes the abort listener on close", async () => {
    const app = await createLiveApp({ apiKey: VALID_KEY });
    const controller = new AbortController();
    const handle = await app.app.live.createLiveSession({
      model: "gemini-3.8-live",
      signal: controller.signal,
      reconnect: { maxAttempts: 0 },
    });
    const connection = app.transport.connections[0];
    const iterator = handle.events()[Symbol.asyncIterator]();
    if (connection === undefined) throw new Error("No connection");
    connection.server({ setupComplete: { sessionId: "listener" } });
    await nextEvent(iterator, (event) => event.type === "setup_complete");
    connection.server({ toolCall: { functionCalls: [{ id: "missing-name", args: {} }] } });
    const error = await nextEvent(iterator, (event) => event.type === "error");
    expect(error.type === "error" ? error.error.code : "").toBe("LIVE_PROTOCOL_INVALID");
    expect(handle.connectionState()).toBe("FAILED");
    controller.abort();
    expect(handle.connectionState()).toBe("FAILED");
  });

  it("replays only pre-session context and never duplicates a user turn queued during setup", async () => {
    const app = await createLiveApp({ apiKey: VALID_KEY });
    app.app.memory.ensureSession("ctx-live", "Live context");
    app.app.memory.appendMessage("ctx-live", "user", "earlier question");
    app.app.memory.appendMessage("ctx-live", "assistant", "earlier answer");
    const handle = await app.app.live.createLiveSession({
      model: "gemini-3.8-live",
      sessionId: "ctx-live",
      contextSessionId: "ctx-live",
    });
    const connection = app.transport.connections[0];
    const iterator = handle.events()[Symbol.asyncIterator]();
    if (connection === undefined) throw new Error("No connection");
    handle.sendText("new question", false);
    connection.server({ setupComplete: { sessionId: "context" } });
    await nextEvent(iterator, (event) => event.type === "setup_complete");
    const replay = connection.sent.find((item) => item.kind === "client_content")?.payload as {
      turns?: Array<{ parts?: Array<{ text?: string }> }>;
    };
    const replayed = replay.turns?.flatMap((turn) => turn.parts?.map((part) => part.text) ?? []) ?? [];
    expect(replayed).toContain("earlier question");
    expect(replayed).not.toContain("new question");
    handle.close();
  });
});

describe("Gemini Live governed function calling and interruption", () => {
  it("routes a function call through the real executor, returns a correlated response, and replays safely on duplicate ids", async () => {
    const app = await createLiveApp({ apiKey: VALID_KEY });
    writeFileSync(join(app.app.config.workspaceRoot, "note.txt"), "live-file-content");
    const { handle, connection } = await makeSession(app);
    let executions = 0;
    const original = app.app.executor.execute.bind(app.app.executor);
    app.app.executor.execute = (async (...args: Parameters<typeof original>) => {
      executions += 1;
      return await original(...args);
    }) as typeof app.app.executor.execute;

    const call: ProviderFunctionCall = {
      id: "call_read_1",
      name: "read_file",
      args: { path: "note.txt" },
    };
    connection.server({ toolCall: { functionCalls: [call] } });
    await waitFor(() => connection.sent.some((item) => item.kind === "tool_response"));
    const first = connection.sent.find((item) => item.kind === "tool_response");
    expect(first?.payload).toMatchObject({
      functionResponses: [{ id: "call_read_1", name: "read_file", response: { ok: true, data: { content: "live-file-content" } } }],
    });
    expect(executions).toBe(1);

    connection.server({ toolCall: { functionCalls: [call] } });
    await waitFor(
      () => connection.sent.filter((item) => item.kind === "tool_response").length >= 2,
    );
    expect(executions).toBe(1);
    handle.close();
  });

  it("does not bypass approval, and applies the approved filesystem effect only after explicit approval", async () => {
    const app = await createLiveApp({ apiKey: VALID_KEY });
    const target = join(app.app.config.workspaceRoot, "delete-me.txt");
    writeFileSync(target, "keep until approved");
    const { handle, iterator, connection } = await makeSession(app);

    connection.server({
      toolCall: {
        functionCalls: [{ id: "call_delete", name: "delete_path", args: { path: "delete-me.txt" } }],
      },
    });
    const approvalEvent = await nextEvent(iterator, (event) => event.type === "approval_required");
    expect(approvalEvent.type === "approval_required" ? approvalEvent.approval.tool : "").toBe("delete_path");
    expect(connection.sent.some((item) => item.kind === "tool_response")).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("keep until approved");

    if (approvalEvent.type === "approval_required") {
      await handle.resolveApproval(approvalEvent.approval.id, false);
    }
    await waitFor(() => connection.sent.some((item) => item.kind === "tool_response"));
    expect(readFileSync(target, "utf8")).toBe("keep until approved");

    connection.server({
      toolCall: {
        functionCalls: [{ id: "call_delete_2", name: "delete_path", args: { path: "delete-me.txt" } }],
      },
    });
    const secondApproval = await nextEvent(iterator, (event) => event.type === "approval_required");
    if (secondApproval.type === "approval_required") {
      await handle.resolveApproval(secondApproval.approval.id, true);
    }
    await waitFor(
      () => connection.sent.filter((item) => item.kind === "tool_response").length >= 2,
    );
    expect(() => readFileSync(target, "utf8")).toThrow();
    handle.close();
  });

  it("returns explicit failures for unknown tools and invalid arguments without executing arbitrary code", async () => {
    const app = await createLiveApp({ apiKey: VALID_KEY });
    const { handle, connection } = await makeSession(app);
    connection.server({
      toolCall: {
        functionCalls: [
          { id: "unknown", name: "not_a_real_tool", args: {} },
          { id: "invalid", name: "read_file", args: {} },
        ],
      },
    });
    await waitFor(
      () => connection.sent.filter((item) => item.kind === "tool_response").length >= 2,
    );
    const responses = connection.sent
      .filter((item) => item.kind === "tool_response")
      .map((item) => item.payload as { functionResponses: Array<{ response: { ok: boolean; error?: { code: string } } }> });
    expect(responses.every((entry) => entry.functionResponses[0]?.response.ok === false)).toBe(true);
    expect(responses.some((entry) => entry.functionResponses[0]?.response.error?.code === "TOOL_INPUT_INVALID")).toBe(true);
    handle.close();
  });

  it("discards a cancelled call before execution and never claims a completed effect was undone", async () => {
    const app = await createLiveApp({ apiKey: VALID_KEY });
    const { handle, iterator, connection } = await makeSession(app);
    connection.server({
      toolCall: {
        functionCalls: [{ id: "cancelled-call", name: "read_file", args: { path: "missing.txt" } }],
      },
    });
    connection.server({ toolCallCancellation: { ids: ["cancelled-call"] } });
    await nextEvent(iterator, (event) => event.type === "function_call_cancellation");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(connection.sent.some((item) => item.kind === "tool_response")).toBe(false);
    handle.close();
  });
});

describe("Gemini Live reconnection, resumption, credential, and event boundaries", () => {
  it("reconnects after a transient close and rejects stale callbacks from the old connection", async () => {
    const app = await createLiveApp({ apiKey: VALID_KEY });
    const { handle, iterator, connection: oldConnection } = await makeSession(app);
    oldConnection.serverClose(1006, "network reset");
    await nextEvent(iterator, (event) => event.type === "reconnecting");
    await waitFor(() => app.transport.connections.length >= 2);
    const newConnection = app.transport.connections[1];
    if (newConnection === undefined) throw new Error("Reconnect did not create a connection");
    newConnection.server({ setupComplete: { sessionId: "replacement" } });
    await nextEvent(iterator, (event) => event.type === "reconnected");
    expect(handle.connectionState()).toBe("CONNECTED");

    oldConnection.server({ serverContent: { modelTurn: { role: "model", parts: [{ text: "stale" }] } } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(handle.connectionState()).toBe("CONNECTED");
    handle.close();
  });

  it("treats GoAway as an orderly expiry and replaces the fenced connection", async () => {
    const app = await createLiveApp({ apiKey: VALID_KEY });
    const { handle, iterator, connection: first } = await makeSession(app, {
      reconnect: { maxAttempts: 2, baseDelayMs: 5, maxDelayMs: 5 },
    });
    first.server({ goAway: { timeLeft: "1s" } });
    await nextEvent(iterator, (event) => event.type === "connection_expiring");
    await nextEvent(iterator, (event) => event.type === "reconnecting");
    await waitFor(() => app.transport.connections.length >= 2);
    const replacement = app.transport.connections[1];
    if (replacement === undefined) throw new Error("GoAway did not create a replacement connection");
    expect(first.closeCount).toBeGreaterThanOrEqual(1);
    replacement.server({ setupComplete: { sessionId: "after-goaway" } });
    await nextEvent(iterator, (event) => event.type === "reconnected");
    expect(handle.connectionState()).toBe("CONNECTED");
    handle.close();
  });

  it("preserves input queued while reconnecting instead of failing on the torn-down setup promise", async () => {
    const app = await createLiveApp({ apiKey: VALID_KEY });
    const { handle, iterator, connection: first } = await makeSession(app, {
      reconnect: { maxAttempts: 2, baseDelayMs: 25, maxDelayMs: 25 },
    });
    first.serverClose(1006, "network reset");
    await nextEvent(iterator, (event) => event.type === "reconnecting");
    handle.sendText("queued while reconnecting", false);
    await waitFor(() => app.transport.connections.length >= 2);
    const replacement = app.transport.connections[1];
    if (replacement === undefined) throw new Error("Reconnect did not create a connection");
    replacement.server({ setupComplete: { sessionId: "replacement" } });
    await nextEvent(iterator, (event) => event.type === "reconnected");
    await waitFor(() => replacement.sent.some((item) => item.kind === "client_content"));
    expect(handle.connectionState()).toBe("CONNECTED");
    expect(replacement.sent.find((item) => item.kind === "client_content")?.payload).toMatchObject({
      turns: [{ role: "user", parts: [{ text: "queued while reconnecting" }] }],
    });
    expect(replacement.sent.filter((item) => item.kind === "client_content")).toHaveLength(1);
    handle.close();
  });

  it("uses a resumption handle without exposing it publicly, and labels a replacement session honestly", async () => {
    const app = await createLiveApp({ apiKey: VALID_KEY });
    const { handle, iterator, connection: first } = await makeSession(app, {
      sessionResumption: true,
      reconnect: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2 },
    });
    first.server({ sessionResumptionUpdate: { resumable: true, newHandle: "private-handle" } });
    await nextEvent(iterator, (event) => event.type === "resumption_update");
    first.serverClose(1011, "server reset");
    await nextEvent(iterator, (event) => event.type === "reconnecting");
    await waitFor(() => app.transport.requests.length >= 2);
    expect(app.transport.requests[1]?.config.sessionResumption).toEqual({ handle: "private-handle" });
    const resumedConnection = app.transport.connections[1];
    resumedConnection?.server({ setupComplete: { sessionId: "resumed" } });
    const reconnected = await nextEvent(iterator, (event) => event.type === "reconnected");
    expect(reconnected).toMatchObject({ resumed: true });
    handle.close();
  });

  it("falls back to a replacement session when a resume handle is rejected, without claiming it resumed", async () => {
    const app = await createLiveApp({ apiKey: VALID_KEY });
    const { handle, iterator, connection: first } = await makeSession(app, {
      sessionResumption: true,
      reconnect: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2, allowReplacementSession: true },
    });
    first.server({ sessionResumptionUpdate: { resumable: true, newHandle: "expired-handle" } });
    await nextEvent(iterator, (event) => event.type === "resumption_update");
    app.transport.connectErrors.push(new Error("INVALID_ARGUMENT: session handle expired"));
    first.serverClose(1011, "server reset");
    await nextEvent(iterator, (event) => event.type === "reconnecting");
    await waitFor(() => app.transport.requests.length >= 3);
    const replacement = app.transport.connections[1];
    replacement?.server({ setupComplete: { sessionId: "replacement" } });
    const reconnected = await nextEvent(iterator, (event) => event.type === "reconnected");
    expect(reconnected).toMatchObject({ resumed: false });
    expect(app.transport.requests[2]?.config.sessionResumption).toEqual({});
    handle.close();
  });

  it("stops scheduled reconnection on close and invalidates active sessions on credential rotation", async () => {
    const app = await createLiveApp({ apiKey: VALID_KEY });
    const { handle, connection } = await makeSession(app, {
      reconnect: { maxAttempts: 3, baseDelayMs: 50, maxDelayMs: 50 },
    });
    connection.serverClose(1006, "network reset");
    handle.close();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(app.transport.connections.length).toBe(1);
    expect(handle.connectionState()).toBe("CLOSED");

    const rotated = await makeSession(app, { sessionId: "credential-live" });
    expect(app.app.live.activeSessions()).toHaveLength(1);
    await app.app.credentials.set("google.api-key", VALID_KEY);
    expect(app.app.live.activeSessions()).toHaveLength(0);
    expect(rotated.handle.connectionState()).toBe("CLOSED");
    expect(rotated.connection.closeCount).toBeGreaterThanOrEqual(1);
  });

  it("terminates with a fatal error on permanent authentication failure and bounds reconnect attempts", async () => {
    const app = await createLiveApp({ apiKey: VALID_KEY });
    const { handle, iterator, connection } = await makeSession(app, {
      reconnect: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 2 },
    });
    connection.serverError(Object.assign(new Error("API_KEY_INVALID"), { status: 401 }));
    const error = await nextEvent(iterator, (event) => event.type === "error");
    expect(error.type === "error" ? error.error.code : "").toBe("PROVIDER_AUTH");
    expect(error.type === "error" ? error.fatal : false).toBe(true);
    expect(handle.connectionState()).toBe("FAILED");

    const app2 = await createLiveApp({ apiKey: VALID_KEY });
    const { handle: handle2, iterator: iterator2, connection: connection2 } = await makeSession(app2, {
      reconnect: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 2 },
    });
    app2.transport.connectErrors.push(new Error("service unavailable"));
    connection2.serverClose(1006, "reset");
    await nextEvent(iterator2, (event) => event.type === "reconnecting");
    await nextEvent(iterator2, (event) => event.type === "error");
    expect(app2.transport.requests.length).toBe(2);
    handle2.close();
  });

  it("does not emit audio payloads through the general runtime event bus", async () => {
    const app = await createLiveApp({ apiKey: VALID_KEY });
    const runtimeEvents: string[] = [];
    app.app.subscribe((event) => runtimeEvents.push(event.type));
    const { handle, connection } = await makeSession(app);
    connection.server({
      serverContent: {
        modelTurn: {
          role: "model",
          parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: audioBase64([0, 0, 1, 0]) } }],
        },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(runtimeEvents).toContain("live.session.state");
    expect(runtimeEvents.some((type) => type.includes("audio"))).toBe(false);
    handle.close();
  });
});

describe("Live tool dispatcher cancellation semantics", () => {
  it("propagates provider cancellation into the in-flight governed tool signal", async () => {
    let runtimeCalls = 0;
    const result: ToolExecutionRecord[] = [];
    const runtime = {
      async executeToolCalls(calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>, context: { signal: AbortSignal }, options?: { signalsByCall?: Record<string, AbortSignal> }) {
        runtimeCalls += 1;
        const signal = options?.signalsByCall?.[calls[0]?.id ?? ""] ?? context.signal;
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        return calls.map((call) => ({
          call,
          status: "cancelled" as const,
          error: { code: "EXECUTION_ABORTED", message: "cancelled" },
          durationMs: 1,
          attempts: 0,
        }));
      },
    };
    const dispatcher = new LiveToolDispatcher({
      runtime,
      approvals: new ApprovalService(60),
      callbacks: {
        onResult: (record, sendResponse) => result.push({ ...record, attempts: sendResponse ? 1 : 0 }),
        onApprovalRequired: () => undefined,
      },
    });
    const running = dispatcher.dispatch(
      [{ id: "slow", name: "read_file", args: { path: "x" } }],
      { runId: "live-run", sessionId: "session", signal: new AbortController().signal, userInitiated: false },
    );
    await waitFor(() => dispatcher.stateOf("slow") === "executing");
    dispatcher.cancel(["slow"]);
    await running;
    expect(runtimeCalls).toBe(1);
    expect(result.at(-1)?.status).toBe("cancelled");
    expect(result.at(-1)?.attempts).toBe(0);
  });

  it("does not replay or undo a completed external effect when cancellation arrives later", async () => {
    let runtimeCalls = 0;
    const results: ToolExecutionRecord[] = [];
    const dispatcher = new LiveToolDispatcher({
      runtime: {
        async executeToolCalls(calls) {
          runtimeCalls += 1;
          return calls.map((call) => ({
            call,
            status: "succeeded" as const,
            outcome: { summary: "done", data: { value: 1 }, evidence: [{ kind: "external_result" as const, detail: {} }] },
            durationMs: 1,
            attempts: 1,
          }));
        },
      },
      approvals: new ApprovalService(60),
      callbacks: {
        onResult: (record) => results.push(record),
        onApprovalRequired: () => undefined,
      },
    });
    await dispatcher.dispatch(
      [{ id: "done", name: "read_file", args: { path: "x" } }],
      { runId: "live-run", sessionId: "session", signal: new AbortController().signal, userInitiated: false },
    );
    dispatcher.cancel(["done"]);
    expect(runtimeCalls).toBe(1);
    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("succeeded");
  });
});

describe("Google Live SDK transport adapter", () => {
  it("uses the official connect/send/close method surface and forwards callbacks", async () => {
    const sent: string[] = [];
    let captured: unknown;
    const transport = new GoogleLiveTransport({
      clientFactory: () =>
        ({
          live: {
            connect: async (params) => {
              captured = params;
              params.callbacks.onopen?.();
              return {
                sendClientContent: () => sent.push("content"),
                sendRealtimeInput: () => sent.push("realtime"),
                sendToolResponse: () => sent.push("tool"),
                close: () => sent.push("close"),
              };
            },
          },
        }) as never,
    });
    const messages: LiveServerMessage[] = [];
    const connection = await transport.connect({
      model: "gemini-3.8-live",
      apiKey: VALID_KEY,
      config: { responseModalities: [] },
      callbacks: { onMessage: (value) => messages.push(value), onError: () => undefined },
    });
    expect(captured).toMatchObject({ model: "gemini-3.8-live" });
    connection.sendClientContent({});
    connection.sendRealtimeInput({});
    connection.sendToolResponse({ functionResponses: [] });
    connection.close();
    expect(sent).toEqual(["content", "realtime", "tool", "close"]);
    expect(messages).toHaveLength(0);
  });

  it("fails permanently on WebSocket 1007 unsupported modality and 1008 auth closures without retrying", async () => {
    const app = await createLiveApp({ apiKey: VALID_KEY });

    const s1 = await app.app.live.createLiveSession({ model: "gemini-3.8-live" });
    const iter1 = s1.events()[Symbol.asyncIterator]();
    const conn1 = app.transport.connections[0]!;
    conn1.server({ setupComplete: { sessionId: "srv_1007" } });
    await nextEvent(iter1, (e) => e.type === "setup_complete");
    conn1.serverClose(1007, "Thinking level must be specified for this model.");
    const err1 = await nextEvent(iter1, (e) => e.type === "error");
    expect(err1.type === "error" ? err1.error.code : "").toBe("PROVIDER_MODEL_UNSUPPORTED");
    expect(app.transport.connections).toHaveLength(1);
    s1.close();

    const s2 = await app.app.live.createLiveSession({ model: "gemini-3.8-live" });
    const iter2 = s2.events()[Symbol.asyncIterator]();
    const conn2 = app.transport.connections[1]!;
    conn2.server({ setupComplete: { sessionId: "srv_1008" } });
    await nextEvent(iter2, (e) => e.type === "setup_complete");
    conn2.serverClose(1008, "API key expired");
    const err2 = await nextEvent(iter2, (e) => e.type === "error");
    expect(err2.type === "error" ? err2.error.code : "").toBe("PROVIDER_AUTH");
    expect(app.transport.connections).toHaveLength(2);
    s2.close();
  });
});

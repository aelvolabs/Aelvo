import { execFileSync } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { userInfo } from "node:os";
import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import {
  MAX_BRIDGE_MESSAGE_BYTES,
  ServerCommandSchema,
  type RuntimeEvent,
  type ServerResponse,
} from "../../shared/contracts/index.js";
import { AelvoError, toPublicError } from "../../shared/errors/index.js";
import type { Logger } from "../../observability/logger.js";
import { redactValue } from "../../observability/redact.js";
import type { AuditLog } from "../../security/audit/log.js";
import type { RunResult } from "../coordinator/run-coordinator.js";

export type BridgeScope = "read" | "execute" | "approve" | "admin";

export interface BridgeTokenGrant {
  token: string;
  scopes: BridgeScope[];
  label?: string;
}

export interface BridgeRuntime {
  startRun(
    input: string,
    hooks?: { onRunCreated?: (info: { runId: string; sessionId: string }) => void },
    sessionId?: string,
  ): Promise<RunResult>;
  cancel(runId: string): void;
  resolveApproval(approvalId: string, approved: boolean): Promise<RunResult | undefined>;
  searchMemory(query: string, limit: number): unknown[];
  state(): Record<string, unknown>;
  subscribe(listener: (event: RuntimeEvent) => void): () => void;
  activateEmergencyStop?(reason?: string): unknown;
  resumeEmergencyStop?(reason?: string): unknown;
  voiceStart?(options?: Record<string, unknown>): Promise<Record<string, unknown>>;
  voiceStop?(reason?: string): Promise<Record<string, unknown>>;
  voiceInterrupt?(reason?: string): Promise<unknown>;
  voiceMute?(muted: boolean): void;
  voiceWakeWord?(enabled: boolean): Promise<unknown>;
  voicePrivacy?(patch: Record<string, unknown>): Promise<unknown>;
  voiceDevices?(): Promise<Record<string, unknown>>;
  voiceSendText?(text: string): Promise<void>;
  voiceState?(): Record<string, unknown>;
  subscribeVoice?(listener: (voice: Record<string, unknown>) => void): () => void;
  productivityTasks?(): { tasks: unknown[]; reminders: unknown[] };
  createProductivityTask?(input: {
    title: string;
    notes?: string;
    dueAt?: string;
    reminderAt?: string;
  }): Promise<unknown>;
  completeProductivityTask?(taskId: string): Promise<unknown>;
  providersList?(): Promise<Record<string, unknown>>;
  providersConfigure?(providerId: string, patch: Record<string, unknown>): Promise<Record<string, unknown>>;
  providersCredentialSet?(providerId: string, input: Record<string, unknown>): Promise<Record<string, unknown>>;
  providersCredentialDelete?(providerId: string): Promise<Record<string, unknown>>;
  providersTest?(providerId: string): Promise<Record<string, unknown>>;
  modelsDiscover?(providerId: string): Promise<Record<string, unknown>>;
  rolesSet?(role: string, providerId: string, modelId?: string): Promise<Record<string, unknown>>;
  nativeEnsure?(): Promise<Record<string, unknown>>;
  policiesSet?(patch: { allowNetwork?: boolean; allowAppLaunch?: boolean }): Record<string, unknown>;
}

export interface BridgeOptions {
  runtime: BridgeRuntime;
  logger: Logger;
  host: string;
  port: number;
  allowedOrigins: string[];
  dataDir: string;
  audit?: AuditLog;
  /** Injected only by tests; otherwise a fresh token is generated and stored. */
  token?: string;
  /** Optional scoped credentials for multi-privilege bridge clients (e.g. read-only viewers). */
  scopedTokens?: BridgeTokenGrant[];
}

export interface BridgeHandle {
  port: number;
  url: string;
  token: string;
  close(): Promise<void>;
}

interface ClientState {
  authed: boolean;
  scopes: Set<BridgeScope>;
  clientLabel: string;
  authTimer: NodeJS.Timeout;
  topics: Set<string>;
  tokens: number;
  lastRefill: number;
}

const AUTH_TIMEOUT_MS = 5_000;
const RATE_BURST = 30;
const RATE_PER_SECOND = 10;
const ALL_SCOPES: BridgeScope[] = ["read", "execute", "approve", "admin"];

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

function topicFor(event: RuntimeEvent): string {
  return event.type.split(".", 1)[0] ?? event.type;
}

/**
 * Authenticated loopback bridge for the desktop UI.
 *
 * Defence in depth: loopback bind by default, origin allowlist, per-socket
 * payload cap, auth-first handshake with constant-time token verification,
 * per-connection least-privilege scopes, token-bucket rate limit, secret-safe
 * response redaction, and schema validation of every command.
 */
export async function startBridge(options: BridgeOptions): Promise<BridgeHandle> {
  const primaryToken = options.token ?? randomBytes(32).toString("base64url");
  if (options.token === undefined) {
    const tokenPath = join(options.dataDir, "bridge-token");
    mkdirSync(options.dataDir, { recursive: true });
    writeFileSync(tokenPath, primaryToken, { encoding: "utf8", mode: 0o600 });
    if (process.platform === "win32") {
      try {
        const username = userInfo().username;
        if (username) {
          execFileSync("icacls", [tokenPath, "/inheritance:r", "/grant:r", `${username}:(F)`], {
            stdio: "ignore",
            windowsHide: true,
          });
        }
      } catch {
        // Best-effort ACL tightening; %LOCALAPPDATA% already restricts to user + SYSTEM/Admins.
      }
    }
    try {
      chmodSync(tokenPath, 0o600);
    } catch {
      // Windows ACLs are inherited from the user's profile directory.
    }
  }

  const tokenTable: BridgeTokenGrant[] = [
    { token: primaryToken, scopes: ALL_SCOPES, label: "operator" },
    ...(options.scopedTokens ?? []),
  ];

  const httpServer: Server = createServer((request, response) => {
    // Readiness probe for the owning desktop shell. It exposes no state beyond
    // liveness and protocol version, and never echoes credentials.
    if (request.method === "GET" && request.url === "/healthz") {
      response.writeHead(200, {
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      response.end(
        JSON.stringify({
          ok: true,
          service: "aelvo-bridge",
          protocol: 1,
          pid: process.pid,
        }),
      );
      return;
    }
    response.writeHead(426, { "content-type": "text/plain" });
    response.end("AELVO bridge requires a WebSocket connection");
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BRIDGE_MESSAGE_BYTES });

  httpServer.on("upgrade", (request, socket, head) => {
    const origin = request.headers.origin;
    if (origin !== undefined && !options.allowedOrigins.includes(origin)) {
      options.logger.warn({ origin }, "Rejected WebSocket upgrade from disallowed origin");
      options.audit?.record({
        origin: "bridge",
        actor: "bridge",
        action: "bridge.upgrade",
        resource: origin,
        decision: "deny",
        decisionReason: "Disallowed WebSocket origin",
      });
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit("connection", ws, request);
    });
  });

  const clients = new Map<WebSocket, ClientState>();
  const send = (ws: WebSocket, message: ServerResponse): void => {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(redactValue(message)));
    }
  };
  const sendError = (ws: WebSocket, error: unknown): void => {
    const publicError = toPublicError(error);
    send(ws, { type: "error", error: { code: publicError.code, message: publicError.message } });
  };

  const requireScope = (state: ClientState, scope: BridgeScope, action: string): boolean => {
    if (state.scopes.has(scope)) return true;
    options.audit?.record({
      origin: "bridge",
      actor: "bridge",
      action,
      decision: "deny",
      decisionReason: `Bridge client (${state.clientLabel}) lacks required "${scope}" scope`,
    });
    return false;
  };

  const unsubscribe = options.runtime.subscribe((event) => {
    for (const [ws, state] of clients) {
      if (!state.authed || !state.scopes.has("read")) continue;
      if (state.topics.size > 0 && !state.topics.has(topicFor(event)) && !state.topics.has(event.type)) continue;
      send(ws, { type: "event", event });
    }
  });

  const unsubscribeVoice = options.runtime.subscribeVoice?.((voice) => {
    for (const [ws, state] of clients) {
      if (!state.authed || !state.scopes.has("read")) continue;
      send(ws, { type: "voice.state", voice });
    }
  });

  wss.on("connection", (ws) => {
    const state: ClientState = {
      authed: false,
      scopes: new Set(),
      clientLabel: "unauthenticated",
      authTimer: setTimeout(() => {
        if (!state.authed) {
          send(ws, { type: "error", error: { code: "SERVER_UNAUTHORIZED", message: "Authentication timed out" } });
          ws.close(4401, "unauthenticated");
        }
      }, AUTH_TIMEOUT_MS),
      topics: new Set(),
      tokens: RATE_BURST,
      lastRefill: Date.now(),
    };
    state.authTimer.unref();
    clients.set(ws, state);
    send(ws, { type: "ready", authRequired: true });

    ws.on("error", (error) => {
      options.logger.warn({ err: error }, "Bridge WebSocket error");
    });

    ws.on("message", (raw) => {
      void (async () => {
        const now = Date.now();
        state.tokens = Math.min(RATE_BURST, state.tokens + ((now - state.lastRefill) / 1_000) * RATE_PER_SECOND);
        state.lastRefill = now;
        if (state.tokens < 1) {
          sendError(ws, new AelvoError("SERVER_RATE_LIMITED", "Too many bridge messages"));
          ws.close(4429, "rate limited");
          return;
        }
        state.tokens -= 1;

        const text = typeof raw === "string" ? raw : raw.toString("utf8");
        if (Buffer.byteLength(text, "utf8") > MAX_BRIDGE_MESSAGE_BYTES) {
          sendError(ws, new AelvoError("SERVER_PAYLOAD_INVALID", "Bridge message too large"));
          ws.close(4400, "payload too large");
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          sendError(ws, new AelvoError("SERVER_PAYLOAD_INVALID", "Bridge message is not valid JSON"));
          return;
        }
        const command = ServerCommandSchema.safeParse(parsed);
        if (!command.success) {
          sendError(ws, new AelvoError("SERVER_PAYLOAD_INVALID", "Unknown or malformed bridge command"));
          return;
        }

        if (command.data.type === "auth") {
          const suppliedToken = command.data.token;
          const matchedGrant = tokenTable.find((grant) => safeEqual(suppliedToken, grant.token));
          if (matchedGrant === undefined) {
            options.logger.warn("Rejected bridge authentication");
            options.audit?.record({
              origin: "bridge",
              actor: "bridge",
              action: "bridge.auth",
              decision: "deny",
              decisionReason: "Invalid bridge token",
            });
            sendError(ws, new AelvoError("SERVER_UNAUTHORIZED", "Invalid bridge token"));
            ws.close(4401, "invalid token");
            return;
          }
          clearTimeout(state.authTimer);
          state.authed = true;
          state.scopes = new Set(matchedGrant.scopes);
          state.clientLabel = matchedGrant.label ?? "scoped";
          options.audit?.record({
            origin: "bridge",
            actor: "bridge",
            action: "bridge.auth",
            decision: "allow",
            decisionReason: `Authenticated bridge client (${state.clientLabel})`,
          });
          send(ws, { type: "authenticated", sessionId: "bridge" });
          return;
        }

        if (!state.authed) {
          sendError(ws, new AelvoError("SERVER_UNAUTHORIZED", "Authenticate before sending commands"));
          return;
        }

        try {
          switch (command.data.type) {
            case "run.start": {
              if (!requireScope(state, "execute", "bridge.run.start")) {
                sendError(ws, new AelvoError("SERVER_UNAUTHORIZED", "Client lacks execute permission"));
                return;
              }
              let accepted = false;
              await options.runtime
                .startRun(
                  command.data.input,
                  {
                    onRunCreated: ({ runId, sessionId }) => {
                      accepted = true;
                      send(ws, { type: "run.accepted", runId, sessionId });
                    },
                  },
                  command.data.sessionId,
                )
                .then((result) => {
                  send(ws, {
                    type: "run.state",
                    runId: result.runId,
                    status: result.status,
                    ...(result.output === undefined ? {} : { output: result.output }),
                  });
                });
              if (!accepted) {
                sendError(ws, new AelvoError("EXECUTION_FAILED", "Run did not start"));
              }
              break;
            }
            case "run.cancel":
              if (!requireScope(state, "execute", "bridge.run.cancel")) {
                sendError(ws, new AelvoError("SERVER_UNAUTHORIZED", "Client lacks execute permission"));
                return;
              }
              options.runtime.cancel(command.data.runId);
              send(ws, { type: "run.state", runId: command.data.runId, status: "cancelled" });
              break;
            case "approval.resolve": {
              if (!requireScope(state, "approve", "bridge.approval.resolve")) {
                sendError(ws, new AelvoError("SERVER_UNAUTHORIZED", "Client lacks approval authorization"));
                return;
              }
              const result = await options.runtime.resolveApproval(command.data.approvalId, command.data.approved);
              if (result) {
                send(ws, {
                  type: "run.state",
                  runId: result.runId,
                  status: result.status,
                  ...(result.output === undefined ? {} : { output: result.output }),
                });
              }
              break;
            }
            case "memory.search":
              if (!requireScope(state, "read", "bridge.memory.search")) {
                sendError(ws, new AelvoError("SERVER_UNAUTHORIZED", "Client lacks read permission"));
                return;
              }
              send(ws, { type: "memory.results", items: options.runtime.searchMemory(command.data.query, command.data.limit) });
              break;
            case "state.get":
              if (!requireScope(state, "read", "bridge.state.get")) {
                sendError(ws, new AelvoError("SERVER_UNAUTHORIZED", "Client lacks read permission"));
                return;
              }
              send(ws, { type: "state", runtime: options.runtime.state() });
              break;
            case "subscribe":
              if (!requireScope(state, "read", "bridge.subscribe")) {
                sendError(ws, new AelvoError("SERVER_UNAUTHORIZED", "Client lacks read permission"));
                return;
              }
              state.topics = new Set(command.data.topics);
              break;
            case "emergency.stop":
              if (!requireScope(state, "admin", "bridge.emergency.stop") || options.runtime.activateEmergencyStop === undefined) {
                sendError(ws, new AelvoError("SERVER_UNAUTHORIZED", "Client lacks emergency stop permission"));
                return;
              }
              options.runtime.activateEmergencyStop(command.data.reason);
              send(ws, { type: "state", runtime: options.runtime.state() });
              break;
            case "emergency.resume":
              if (!requireScope(state, "admin", "bridge.emergency.resume") || options.runtime.resumeEmergencyStop === undefined) {
                sendError(ws, new AelvoError("SERVER_UNAUTHORIZED", "Client lacks emergency resume permission"));
                return;
              }
              options.runtime.resumeEmergencyStop(command.data.reason);
              send(ws, { type: "state", runtime: options.runtime.state() });
              break;
            case "voice.state":
              if (!requireScope(state, "read", "bridge.voice.state") || !options.runtime.voiceState) {
                sendError(ws, new AelvoError("SERVER_UNAUTHORIZED", "Voice state unavailable"));
                return;
              }
              send(ws, { type: "voice.state", voice: options.runtime.voiceState() });
              break;
            case "voice.devices":
              if (!requireScope(state, "read", "bridge.voice.devices") || !options.runtime.voiceDevices) {
                sendError(ws, new AelvoError("SERVER_UNAUTHORIZED", "Voice devices unavailable"));
                return;
              }
              send(ws, { type: "voice.devices", devices: await options.runtime.voiceDevices() });
              break;
            case "voice.start":
              if (!requireScope(state, "execute", "bridge.voice.start") || !options.runtime.voiceStart) {
                sendError(ws, new AelvoError("SERVER_UNAUTHORIZED", "Voice start unauthorized or unavailable"));
                return;
              }
              send(ws, { type: "voice.state", voice: await options.runtime.voiceStart(command.data) });
              break;
            case "voice.stop":
              if (!requireScope(state, "execute", "bridge.voice.stop") || !options.runtime.voiceStop) {
                sendError(ws, new AelvoError("SERVER_UNAUTHORIZED", "Voice stop unauthorized or unavailable"));
                return;
              }
              send(ws, { type: "voice.state", voice: await options.runtime.voiceStop(command.data.reason) });
              break;
            case "voice.interrupt":
              if (!requireScope(state, "execute", "bridge.voice.interrupt") || !options.runtime.voiceInterrupt) {
                sendError(ws, new AelvoError("SERVER_UNAUTHORIZED", "Voice interrupt unauthorized or unavailable"));
                return;
              }
              await options.runtime.voiceInterrupt(command.data.reason);
              if (options.runtime.voiceState) {
                send(ws, { type: "voice.state", voice: options.runtime.voiceState() });
              }
              break;
            case "voice.mute":
              if (!requireScope(state, "execute", "bridge.voice.mute") || !options.runtime.voiceMute) {
                sendError(ws, new AelvoError("SERVER_UNAUTHORIZED", "Voice mute unauthorized or unavailable"));
                return;
              }
              options.runtime.voiceMute(command.data.muted);
              if (options.runtime.voiceState) {
                send(ws, { type: "voice.state", voice: options.runtime.voiceState() });
              }
              break;
            case "voice.wake_word":
              if (!requireScope(state, "execute", "bridge.voice.wake_word") || !options.runtime.voiceWakeWord) {
                sendError(ws, new AelvoError("SERVER_UNAUTHORIZED", "Wake-word control unauthorized or unavailable"));
                return;
              }
              await options.runtime.voiceWakeWord(command.data.enabled);
              if (options.runtime.voiceState) {
                send(ws, { type: "voice.state", voice: options.runtime.voiceState() });
              }
              break;
            case "voice.privacy":
              if (!requireScope(state, "admin", "bridge.voice.privacy") || !options.runtime.voicePrivacy) {
                sendError(ws, new AelvoError("SERVER_UNAUTHORIZED", "Voice privacy control unauthorized"));
                return;
              }
              await options.runtime.voicePrivacy(command.data);
              if (options.runtime.voiceState) {
                send(ws, { type: "voice.state", voice: options.runtime.voiceState() });
              }
              break;
            case "voice.send_text":
              if (!requireScope(state, "execute", "bridge.voice.send_text") || !options.runtime.voiceSendText) {
                sendError(ws, new AelvoError("SERVER_UNAUTHORIZED", "Voice text input unauthorized"));
                return;
              }
              await options.runtime.voiceSendText(command.data.text);
              break;
            case "productivity.tasks":
              if (!requireScope(state, "read", "bridge.productivity.tasks") || !options.runtime.productivityTasks) {
                sendError(ws, new AelvoError("SERVER_UNAUTHORIZED", "Productivity state unavailable"));
                return;
              }
              send(ws, { type: "productivity.tasks", ...options.runtime.productivityTasks() });
              break;
            case "productivity.task.create": {
              if (!requireScope(state, "execute", "bridge.productivity.task.create") || !options.runtime.createProductivityTask) {
                sendError(ws, new AelvoError("SERVER_UNAUTHORIZED", "Client lacks execute permission for task creation"));
                return;
              }
              await options.runtime.createProductivityTask({
                title: command.data.title,
                ...(command.data.notes === undefined ? {} : { notes: command.data.notes }),
                ...(command.data.dueAt === undefined ? {} : { dueAt: command.data.dueAt }),
                ...(command.data.reminderAt === undefined ? {} : { reminderAt: command.data.reminderAt }),
              });
              send(ws, { type: "productivity.tasks", ...(options.runtime.productivityTasks?.() ?? { tasks: [], reminders: [] }) });
              break;
            }
            case "productivity.task.complete": {
              if (!requireScope(state, "execute", "bridge.productivity.task.complete") || !options.runtime.completeProductivityTask) {
                sendError(ws, new AelvoError("SERVER_UNAUTHORIZED", "Task completion unavailable"));
                return;
              }
              await options.runtime.completeProductivityTask(command.data.taskId);
              send(ws, { type: "productivity.tasks", ...(options.runtime.productivityTasks?.() ?? { tasks: [], reminders: [] }) });
              break;
            }
            case "providers.list": {
              if (!requireScope(state, "read", "bridge.providers.list") || !options.runtime.providersList) {
                sendError(ws, new AelvoError("SERVER_UNAUTHORIZED", "Provider list unavailable"));
                return;
              }
              const payload = await options.runtime.providersList();
              send(ws, { type: "providers.state", ...payload } as ServerResponse);
              break;
            }
            case "providers.configure": {
              if (!requireScope(state, "admin", "bridge.providers.configure") || !options.runtime.providersConfigure) {
                sendError(ws, new AelvoError("SERVER_UNAUTHORIZED", "Client lacks admin permission to configure providers"));
                return;
              }
              const { type: _t, providerId, ...patch } = command.data;
              const payload = await options.runtime.providersConfigure(providerId, patch);
              send(ws, { type: "providers.state", ...payload } as ServerResponse);
              send(ws, { type: "state", runtime: options.runtime.state() });
              break;
            }
            case "providers.credential.set": {
              if (!requireScope(state, "admin", "bridge.providers.credential.set") || !options.runtime.providersCredentialSet) {
                sendError(ws, new AelvoError("SERVER_UNAUTHORIZED", "Client lacks admin permission to store credentials"));
                return;
              }
              const { type: _t, providerId, ...credInput } = command.data;
              const payload = await options.runtime.providersCredentialSet(providerId, credInput);
              send(ws, { type: "providers.state", ...payload } as ServerResponse);
              send(ws, { type: "state", runtime: options.runtime.state() });
              break;
            }
            case "providers.credential.delete": {
              if (!requireScope(state, "admin", "bridge.providers.credential.delete") || !options.runtime.providersCredentialDelete) {
                sendError(ws, new AelvoError("SERVER_UNAUTHORIZED", "Client lacks admin permission to remove credentials"));
                return;
              }
              const payload = await options.runtime.providersCredentialDelete(command.data.providerId);
              send(ws, { type: "providers.state", ...payload } as ServerResponse);
              send(ws, { type: "state", runtime: options.runtime.state() });
              break;
            }
            case "providers.test": {
              if (!requireScope(state, "execute", "bridge.providers.test") || !options.runtime.providersTest) {
                sendError(ws, new AelvoError("SERVER_UNAUTHORIZED", "Client lacks execute permission to test providers"));
                return;
              }
              const payload = await options.runtime.providersTest(command.data.providerId);
              send(ws, { type: "providers.test", ...payload } as ServerResponse);
              break;
            }
            case "models.discover": {
              if (!requireScope(state, "read", "bridge.models.discover") || !options.runtime.modelsDiscover) {
                sendError(ws, new AelvoError("SERVER_UNAUTHORIZED", "Model discovery unavailable"));
                return;
              }
              const payload = await options.runtime.modelsDiscover(command.data.providerId);
              send(ws, { type: "models.discovered", ...payload } as ServerResponse);
              break;
            }
            case "roles.set": {
              if (!requireScope(state, "admin", "bridge.roles.set") || !options.runtime.rolesSet) {
                sendError(ws, new AelvoError("SERVER_UNAUTHORIZED", "Client lacks admin permission to assign roles"));
                return;
              }
              const payload = await options.runtime.rolesSet(
                command.data.role,
                command.data.providerId,
                command.data.modelId,
              );
              send(ws, { type: "providers.state", ...payload } as ServerResponse);
              send(ws, { type: "state", runtime: options.runtime.state() });
              break;
            }
            case "native.ensure": {
              if (!requireScope(state, "execute", "bridge.native.ensure") || !options.runtime.nativeEnsure) {
                sendError(ws, new AelvoError("SERVER_UNAUTHORIZED", "Native worker unavailable"));
                return;
              }
              const payload = await options.runtime.nativeEnsure();
              send(ws, { type: "native.state", ...payload } as ServerResponse);
              send(ws, { type: "state", runtime: options.runtime.state() });
              break;
            }
            case "policies.set": {
              if (!requireScope(state, "admin", "bridge.policies.set") || !options.runtime.policiesSet) {
                sendError(ws, new AelvoError("SERVER_UNAUTHORIZED", "Client lacks admin permission to update policies"));
                return;
              }
              options.runtime.policiesSet({
                ...(command.data.allowNetwork === undefined ? {} : { allowNetwork: command.data.allowNetwork }),
                ...(command.data.allowAppLaunch === undefined ? {} : { allowAppLaunch: command.data.allowAppLaunch }),
              });
              send(ws, { type: "state", runtime: options.runtime.state() });
              break;
            }
          }
        } catch (error) {
          sendError(ws, error);
        }
      })();
    });

    ws.on("close", () => {
      clearTimeout(state.authTimer);
      clients.delete(ws);
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(options.port, options.host, () => resolve());
  });
  const address = httpServer.address();
  const port = typeof address === "object" && address !== null ? address.port : options.port;
  options.logger.info({ host: options.host, port }, "AELVO bridge listening");

  return {
    port,
    url: `ws://${options.host}:${port}`,
    token: primaryToken,
    close: async () => {
      unsubscribe();
      unsubscribeVoice?.();
      for (const ws of clients.keys()) ws.close(1001, "server shutting down");
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

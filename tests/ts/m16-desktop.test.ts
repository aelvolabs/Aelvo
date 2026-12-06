import { readFileSync, existsSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { silentLogger } from "../../src/observability/logger.js";
import { startBridge, type BridgeHandle } from "../../src/runtime/bridge/server.js";

type Message = { type: string; [key: string]: unknown };

function client(url: string, origin?: string): {
  ws: WebSocket;
  messages: Message[];
  waitFor(predicate: (message: Message) => boolean, timeoutMs?: number): Promise<Message>;
  close(): void;
} {
  const ws = new WebSocket(url, origin === undefined ? {} : { origin });
  const messages: Message[] = [];
  const waiters: Array<{ predicate: (message: Message) => boolean; resolve: (m: Message) => void }> = [];
  ws.on("error", () => undefined);
  ws.on("message", (data) => {
    const message = JSON.parse(String(data)) as Message;
    messages.push(message);
    const index = waiters.findIndex((waiter) => waiter.predicate(message));
    if (index !== -1) {
      const [waiter] = waiters.splice(index, 1);
      waiter?.resolve(message);
    }
  });
  return {
    ws,
    messages,
    waitFor(predicate, timeoutMs = 4_000) {
      const existing = messages.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise<Message>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for bridge message")), timeoutMs);
        waiters.push({
          predicate,
          resolve: (message) => {
            clearTimeout(timer);
            resolve(message);
          },
        });
      });
    },
    close() {
      ws.close();
    },
  };
}

function getHealth(port: number): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(`http://127.0.0.1:${port}/healthz`, { timeout: 3_000 }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => (body += chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.on("timeout", () => reject(new Error("health probe timed out")));
    req.end();
  });
}

const resources: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (resources.length > 0) await resources.pop()?.();
});

describe("M16 — desktop bridge surface", () => {
  it("binds an ephemeral loopback port and reports readiness without secrets", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dataDir = mkdtempSync(join(tmpdir(), "aelvo-m16-bridge-"));
    const bridge: BridgeHandle = await startBridge({
      runtime: {
        startRun: async () => ({ runId: "r1", status: "completed" as const }),
        cancel: () => undefined,
        resolveApproval: async () => undefined,
        searchMemory: () => [],
        state: () => ({}),
        subscribe: () => () => undefined,
      },
      logger: silentLogger,
      host: "127.0.0.1",
      port: 0,
      allowedOrigins: ["http://tauri.localhost"],
      dataDir,
    });
    resources.push(() => bridge.close());

    expect(bridge.port).toBeGreaterThan(0);
    const health = await getHealth(bridge.port);
    expect(health.status).toBe(200);
    const body = JSON.parse(health.body) as Record<string, unknown>;
    expect(body["ok"]).toBe(true);
    expect(body["service"]).toBe("aelvo-bridge");
    expect(JSON.stringify(body)).not.toContain(bridge.token);

    const tokenPath = join(dataDir, "bridge-token");
    expect(existsSync(tokenPath)).toBe(true);
    expect(readFileSync(tokenPath, "utf8")).toBe(bridge.token);
  });

  it("rejects an untrusted WebView origin before authentication", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dataDir = mkdtempSync(join(tmpdir(), "aelvo-m16-origin-"));
    const bridge = await startBridge({
      runtime: {
        startRun: async () => ({ runId: "r1", status: "completed" as const }),
        cancel: () => undefined,
        resolveApproval: async () => undefined,
        searchMemory: () => [],
        state: () => ({}),
        subscribe: () => () => undefined,
      },
      logger: silentLogger,
      host: "127.0.0.1",
      port: 0,
      allowedOrigins: ["http://tauri.localhost"],
      dataDir,
      token: "desktop-token-0002",
    });
    resources.push(() => bridge.close());

    const rejected = client(bridge.url, "https://attacker.example");
    const outcome = await new Promise<string>((resolve) => {
      rejected.ws.on("close", (code) => resolve(`close:${code}`));
      rejected.ws.on("error", () => resolve("error"));
      setTimeout(() => resolve("open"), 2_000);
    });
    expect(outcome).not.toBe("open");
    expect(rejected.messages.some((message) => message.type === "ready")).toBe(false);
    rejected.close();
  });

  it("routes productivity task commands through governed scopes", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dataDir = mkdtempSync(join(tmpdir(), "aelvo-m16-tasks-"));
    const tasks = [{ id: "t1", title: "Existing task" }];
    const created: Array<Record<string, unknown>> = [];
    const completed: string[] = [];
    const bridge = await startBridge({
      runtime: {
        startRun: async () => ({ runId: "r1", status: "completed" as const }),
        cancel: () => undefined,
        resolveApproval: async () => undefined,
        searchMemory: () => [],
        state: () => ({}),
        subscribe: () => () => undefined,
        productivityTasks: () => ({ tasks, reminders: [{ bindingId: "b1" }] }),
        createProductivityTask: async (input) => {
          created.push(input as unknown as Record<string, unknown>);
          tasks.push({ id: "t2", title: input.title });
          return { id: "t2" };
        },
        completeProductivityTask: async (taskId) => {
          completed.push(taskId);
          return { id: taskId, status: "completed" };
        },
      },
      logger: silentLogger,
      host: "127.0.0.1",
      port: 0,
      allowedOrigins: ["http://tauri.localhost"],
      dataDir,
      token: "desktop-token-0003",
      scopedTokens: [{ token: "read-token-0003", scopes: ["read"], label: "viewer" }],
    });
    resources.push(() => bridge.close());

    const operator = client(bridge.url, "http://tauri.localhost");
    resources.push(() => operator.close());
    await operator.waitFor((message) => message.type === "ready");
    operator.ws.send(JSON.stringify({ type: "auth", token: "desktop-token-0003" }));
    await operator.waitFor((message) => message.type === "authenticated");

    operator.ws.send(JSON.stringify({ type: "productivity.tasks" }));
    const list = await operator.waitFor((message) => message.type === "productivity.tasks");
    expect(list["tasks"]).toEqual(tasks);
    expect(list["reminders"]).toEqual([{ bindingId: "b1" }]);

    operator.ws.send(
      JSON.stringify({
        type: "productivity.task.create",
        title: "New local task",
        reminderAt: "2030-01-01T09:00:00.000Z",
      }),
    );
    await operator.waitFor(
      (message) => message.type === "productivity.tasks" && (message["tasks"] as unknown[]).length > 1,
    );
    expect(created).toEqual([
      { title: "New local task", reminderAt: "2030-01-01T09:00:00.000Z" },
    ]);

    operator.ws.send(JSON.stringify({ type: "productivity.task.complete", taskId: "t2" }));
    await operator.waitFor(
      (message) => message.type === "productivity.tasks" && completed.length === 1,
    );
    expect(completed).toEqual(["t2"]);

    const viewer = client(bridge.url, "http://tauri.localhost");
    resources.push(() => viewer.close());
    await viewer.waitFor((message) => message.type === "ready");
    viewer.ws.send(JSON.stringify({ type: "auth", token: "read-token-0003" }));
    await viewer.waitFor((message) => message.type === "authenticated");
    viewer.ws.send(JSON.stringify({ type: "productivity.task.create", title: "Denied" }));
    const denied = await viewer.waitFor((message) => message.type === "error");
    expect((denied["error"] as Record<string, unknown>)["message"]).toMatch(/execute/i);
    expect(created).toHaveLength(1);
  });
});

import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { AelvoApplication } from "../dist/app.js";
import { silentLogger } from "../dist/observability/logger.js";
import { MemoryCredentialBackend } from "../dist/security/credentials/backends.js";

const root = mkdtempSync(join(tmpdir(), "aelvo-m17-soak-"));
const workspace = join(root, "ws");
const dataDir = join(root, "data");
const dbPath = join(dataDir, "aelvo.db");

const app = await AelvoApplication.create({
  config: {
    dataDir,
    dbPath,
    workspaceRoot: workspace,
    model: "mock-model",
    liveModel: undefined,
    liveVoice: undefined,
    apiKey: undefined,
    logLevel: "silent",
    server: { host: "127.0.0.1", port: 0, allowedOrigins: ["http://127.0.0.1:5173"] },
    approvals: { ttlSeconds: 60 },
    autonomy: "balanced",
    tools: { timeoutMs: 10_000, maxOutputBytes: 64_000, allowProcessExec: false, allowNetwork: false },
    runtime: { maxRunSteps: 6 },
  },
  logger: silentLogger,
  credentialBackend: new MemoryCredentialBackend(),
});

const loopMonitor = monitorEventLoopDelay({ resolution: 20 });
loopMonitor.enable();

const DURATION_MS = 60_000; // 60-second bounded deterministic mixed workload
const startTime = Date.now();
const startRss = process.memoryUsage().rss;
const startHandles = process._getActiveHandles?.().length ?? 0;

let memoryOps = 0;
let taskOps = 0;
let contextOps = 0;
let toolOps = 0;
let nativeOps = 0;
let failures = 0;

try {
  await app.native.start().catch(() => {});
  const sess = app.memory.createSession("soak-sess");

  while (Date.now() - startTime < DURATION_MS) {
    try {
      // 1. Memory write & retrieval
      const idx = memoryOps;
      app.memoryEngine.rememberEnhanced({
        kind: "fact",
        category: "semantic",
        subject: `soak_subj_${idx % 50}`,
        value: `soak_val_${idx}`,
        text: `Soak iteration ${idx} metric check.`,
        importance: 0.7,
        confidence: 0.9,
        source: "user_confirmed",
      });
      app.memoryEngine.retrieve(`soak_subj_${idx % 50}`, { limit: 5 });
      memoryOps += 1;

      // 2. Personal task create + complete
      const t = app.productivity.local.createTask({ title: `Soak task ${idx}`, priority: 3, importance: 3 });
      app.productivity.local.completeTask(t.id);
      taskOps += 1;

      // 3. Context construction
      app.memory.appendMessage(sess.id, "user", `Turn ${idx}`);
      app.context.build(sess.id, { query: `soak_subj_${idx % 50}` });
      contextOps += 1;

      // 4. Controlled tool execution (daily_briefing)
      const rec = await app.executor.execute(
        { id: `soak-${idx}`, name: "daily_briefing", arguments: {} },
        { runId: `soak-run-${idx}`, sessionId: sess.id, signal: new AbortController().signal, userInitiated: true },
      );
      if (rec.status !== "succeeded") failures += 1;
      toolOps += 1;

      // 5. Native worker system.resources check every 10 iterations
      if (idx % 10 === 0 && app.native.capabilities().nativeWorkerVerified) {
        await app.native.request("system.resources");
        nativeOps += 1;
      }
    } catch {
      failures += 1;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
} finally {
  loopMonitor.disable();
  await app.native.stop().catch(() => {});
  app.close();
}

const endRss = process.memoryUsage().rss;
const endHandles = process._getActiveHandles?.().length ?? 0;
const dbBytes = statSync(dbPath).size;

try {
  rmSync(root, { recursive: true, force: true });
} catch {}

console.log(
  JSON.stringify(
    {
      schema: "aelvo-m17-sustained-workload/2",
      measuredAt: new Date().toISOString(),
      durationMs: Date.now() - startTime,
      operations: { memoryOps, taskOps, contextOps, toolOps, nativeOps },
      failures,
      rssStartMb: Number((startRss / (1024 * 1024)).toFixed(2)),
      rssEndMb: Number((endRss / (1024 * 1024)).toFixed(2)),
      rssDeltaMb: Number(((endRss - startRss) / (1024 * 1024)).toFixed(2)),
      handlesStart: startHandles,
      handlesEnd: endHandles,
      dbBytes,
      eventLoopP95Ms: Number((loopMonitor.percentile(95) / 1e6).toFixed(2)),
    },
    null,
    2,
  ),
);

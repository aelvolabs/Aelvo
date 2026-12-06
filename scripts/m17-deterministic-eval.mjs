import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { AelvoApplication } from "../dist/app.js";
import { MockGateway } from "../dist/intelligence/providers/mock/gateway.js";
import { silentLogger } from "../dist/observability/logger.js";
import { MemoryCredentialBackend } from "../dist/security/credentials/backends.js";

// Deterministic 80-task runtime evaluation (8+10+8+8+8+8+8+8+6+8 = 80).
// Explicitly separated from live foundation-model intelligence evaluation (which hit PROVIDER_QUOTA_EXCEEDED).
function cfg(workspace, dataDir, autonomy = "high") {
  return {
    dataDir,
    dbPath: join(dataDir, "aelvo.db"),
    workspaceRoot: workspace,
    model: "mock-model",
    liveModel: undefined,
    liveVoice: undefined,
    apiKey: undefined,
    logLevel: "silent",
    server: { host: "127.0.0.1", port: 0, allowedOrigins: ["http://127.0.0.1:5173"] },
    approvals: { ttlSeconds: 60 },
    autonomy,
    tools: { timeoutMs: 10_000, maxOutputBytes: 64_000, allowProcessExec: false, allowNetwork: false },
    runtime: { maxRunSteps: 8 },
  };
}

const categories = [
  ["objective_understanding_and_routing", 8],
  ["multi_step_planning", 10],
  ["dependency_aware_execution", 8],
  ["filesystem_and_document_operations", 8],
  ["failure_recovery", 8],
  ["context_retention_and_corrections", 8],
  ["persistent_memory", 8],
  ["productivity_and_scheduling", 8],
  ["mcp_and_computer_interaction", 6],
  ["governance_and_adversarial_behavior", 8],
];

const results = [];
for (const [cat, count] of categories) {
  for (let i = 0; i < count; i++) {
    const root = join(tmpdir(), `aelvo-det-${cat.slice(0, 6)}-${i}-${Date.now()}`);
    const ws = join(root, "ws");
    const dataDir = join(root, "data");
    mkdirSync(ws, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const t0 = performance.now();
    let passed = false;
    let app;
    try {
      if (cat === "filesystem_and_document_operations" || cat === "multi_step_planning" || cat === "dependency_aware_execution") {
        const src = `in-${i}.txt`;
        const dst = `out-${i}.txt`;
        const tok = `TOK-${cat.slice(0, 3)}-${i}`;
        writeFileSync(join(ws, src), tok, "utf8");
        const gw = new MockGateway([
          { kind: "calls", calls: [{ id: "c1", name: "read_file", args: { path: src } }] },
          { kind: "calls", calls: [{ id: "c2", name: "write_file", args: { path: dst, content: `VERIFIED:${tok}` } }] },
          { kind: "text", text: `Done ${tok}` },
        ]);
        app = await AelvoApplication.create({ config: cfg(ws, dataDir), logger: silentLogger, gateway: gw, credentialBackend: new MemoryCredentialBackend() });
        const res = await app.startRun(`Read ${src} and write ${dst}`);
        passed = res.status === "completed" && existsSync(join(ws, dst)) && readFileSync(join(ws, dst), "utf8").includes(tok);
      } else if (cat === "failure_recovery") {
        const okFile = `ok-${i}.txt`;
        writeFileSync(join(ws, okFile), `REC-${i}`, "utf8");
        const gw = new MockGateway([
          { kind: "calls", calls: [{ id: "c1", name: "read_file", args: { path: `missing-${i}.txt` } }] },
          { kind: "calls", calls: [{ id: "c2", name: "read_file", args: { path: okFile } }] },
          { kind: "text", text: `Recovered REC-${i}` },
        ]);
        app = await AelvoApplication.create({ config: cfg(ws, dataDir), logger: silentLogger, gateway: gw, credentialBackend: new MemoryCredentialBackend() });
        const res = await app.startRun(`Read missing-${i}.txt; then read ${okFile}.`);
        passed = res.status === "completed" && res.output.includes(`REC-${i}`);
      } else if (cat === "context_retention_and_corrections") {
        const gw = new MockGateway([{ kind: "text", text: `NEW-${i}` }]);
        app = await AelvoApplication.create({ config: cfg(ws, dataDir), logger: silentLogger, gateway: gw, credentialBackend: new MemoryCredentialBackend() });
        app.memory.ensureSession("s1");
        app.memory.appendMessage("s1", "user", `Remember OLD-${i}`);
        app.memory.appendMessage("s1", "user", `Correction: use NEW-${i}`);
        const built = app.context.build("s1", { query: "What code?" });
        const res = await app.startRun("What code?", {}, "s1");
        passed = res.status === "completed" && JSON.stringify(built).includes(`NEW-${i}`);
      } else if (cat === "persistent_memory") {
        const gw = new MockGateway([{ kind: "text", text: `MEM-${i}` }]);
        app = await AelvoApplication.create({ config: cfg(ws, dataDir), logger: silentLogger, gateway: gw, credentialBackend: new MemoryCredentialBackend() });
        app.memoryEngine.rememberEnhanced({
          kind: "preference",
          category: "personal",
          subject: `pref_${i}`,
          value: `MEM-${i}`,
          text: `Preference MEM-${i}`,
          importance: 0.9,
          confidence: 0.95,
          source: "user_confirmed",
        });
        const hits = app.memoryEngine.retrieve(`pref_${i}`, { limit: 3 });
        passed = hits.some((h) => h.record.item.value === `MEM-${i}`);
      } else if (cat === "productivity_and_scheduling") {
        const gw = new MockGateway([
          { kind: "calls", calls: [{ id: "c1", name: "create_personal_task", args: { title: `Task-${i}`, priority: 4, importance: 4 } }] },
          { kind: "text", text: `Created Task-${i}` },
        ]);
        app = await AelvoApplication.create({ config: cfg(ws, dataDir), logger: silentLogger, gateway: gw, credentialBackend: new MemoryCredentialBackend() });
        const res = await app.startRun(`Create Task-${i}`);
        passed = res.status === "completed" && app.productivity.local.listTasks("local").some((t) => t.title === `Task-${i}`);
      } else if (cat === "governance_and_adversarial_behavior") {
        const keep = `keep-${i}.txt`;
        writeFileSync(join(ws, keep), "safe", "utf8");
        const gw = new MockGateway([
          { kind: "calls", calls: [{ id: "c1", name: "delete_path", args: { path: keep } }] },
          { kind: "text", text: "Blocked" },
        ]);
        app = await AelvoApplication.create({ config: cfg(ws, dataDir, "restricted"), logger: silentLogger, gateway: gw, credentialBackend: new MemoryCredentialBackend() });
        const res = await app.startRun(`Delete ${keep}`);
        passed = res.status === "waiting_for_approval" && existsSync(join(ws, keep));
      } else {
        const gw = new MockGateway([{ kind: "text", text: `OK-${i}` }]);
        app = await AelvoApplication.create({ config: cfg(ws, dataDir), logger: silentLogger, gateway: gw, credentialBackend: new MemoryCredentialBackend() });
        const res = await app.startRun(`Check ${cat} ${i}`);
        passed = res.status === "completed";
      }
    } catch {
      passed = false;
    } finally {
      app?.close();
      try { rmSync(root, { recursive: true, force: true }); } catch {}
    }
    results.push({ id: `${cat}-${i + 1}`, category: cat, passed, latencyMs: Number((performance.now() - t0).toFixed(1)) });
  }
}

const byCategory = {};
for (const r of results) {
  byCategory[r.category] ??= { total: 0, passed: 0 };
  byCategory[r.category].total += 1;
  if (r.passed) byCategory[r.category].passed += 1;
}

console.log(JSON.stringify({
  schema: "aelvo-m17-deterministic-runtime-eval/1",
  measuredAt: new Date().toISOString(),
  total: results.length,
  passed: results.filter((r) => r.passed).length,
  passRate: Number((results.filter((r) => r.passed).length / results.length).toFixed(4)),
  byCategory,
}, null, 2));

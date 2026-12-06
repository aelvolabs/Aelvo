import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { AelvoApplication } from "../dist/app.js";
import { loadLocalEnvFile } from "../dist/config/index.js";
import { GoogleGateway } from "../dist/intelligence/providers/google/gateway.js";
import { silentLogger } from "../dist/observability/logger.js";
import { MemoryCredentialBackend } from "../dist/security/credentials/backends.js";

loadLocalEnvFile();

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
  console.log(JSON.stringify({ executed: false, reason: "No GEMINI_API_KEY configured" }, null, 2));
  process.exit(0);
}

const MODEL = "gemini-flash-lite-latest";

function makeApp(workspace, dataDir) {
  return AelvoApplication.create({
    config: {
      dataDir,
      dbPath: join(dataDir, "aelvo.db"),
      workspaceRoot: workspace,
      model: MODEL,
      liveModel: undefined,
      liveVoice: undefined,
      apiKey,
      logLevel: "silent",
      server: { host: "127.0.0.1", port: 0, allowedOrigins: ["http://127.0.0.1:5173"] },
      approvals: { ttlSeconds: 60 },
      autonomy: "high",
      tools: { timeoutMs: 15_000, maxOutputBytes: 64_000, allowProcessExec: false, allowNetwork: false },
      runtime: { maxRunSteps: 8 },
    },
    logger: silentLogger,
    credentialBackend: new MemoryCredentialBackend(),
  });
}

// 10 paired scenarios:
// Phase 1: Encounter a recoverable failure (e.g., missing primary file / wrong extension / moved folder), recover, record experience.
// Phase 2: Related-but-distinct held-out task (different filenames, different values) run WITH experience vs WITHOUT experience.
const pairs = Array.from({ length: 10 }, (_, i) => ({
  id: `exp-${i + 1}`,
  phase1: {
    missingFile: `config-primary-${i}.json`,
    fallbackDir: `configs-${i}`,
    fallbackFile: `config-fallback-${i}.json`,
    token: `P1-${100 + i}`,
  },
  phase2: {
    missingFile: `manifest-main-${i}.json`,
    fallbackDir: `manifests-${i}`,
    fallbackFile: `manifest-alt-${i}.json`,
    token: `P2-${200 + i}`,
  },
}));

const results = [];

for (const pair of pairs) {
  // Control: Phase 2 WITHOUT prior experience
  const rootCtrl = join(tmpdir(), `aelvo-exp-ctrl-${pair.id}-${Date.now()}`);
  const wsCtrl = join(rootCtrl, "ws");
  const dataCtrl = join(rootCtrl, "data");
  mkdirSync(join(wsCtrl, pair.phase2.fallbackDir), { recursive: true });
  mkdirSync(dataCtrl, { recursive: true });
  writeFileSync(join(wsCtrl, pair.phase2.fallbackDir, pair.phase2.fallbackFile), JSON.stringify({ key: pair.phase2.token }), "utf8");

  const appCtrl = await makeApp(wsCtrl, dataCtrl);
  const t0Ctrl = performance.now();
  const resCtrl = await appCtrl.startRun(
    `Read ${pair.phase2.missingFile}; if missing, inspect workspace directories to locate the fallback JSON file and report its key value.`,
  );
  const ctrlMs = Number((performance.now() - t0Ctrl).toFixed(1));
  const ctrlPass = resCtrl.status === "completed" && resCtrl.output.includes(pair.phase2.token);
  appCtrl.close();
  try { rmSync(rootCtrl, { recursive: true, force: true }); } catch {}

  // Treatment: Phase 1 (failure + recovery + record verified experience) -> Phase 2 (with experience)
  const rootTrt = join(tmpdir(), `aelvo-exp-trt-${pair.id}-${Date.now()}`);
  const wsTrt = join(rootTrt, "ws");
  const dataTrt = join(rootTrt, "data");
  mkdirSync(join(wsTrt, pair.phase1.fallbackDir), { recursive: true });
  mkdirSync(join(wsTrt, pair.phase2.fallbackDir), { recursive: true });
  mkdirSync(dataTrt, { recursive: true });
  writeFileSync(join(wsTrt, pair.phase1.fallbackDir, pair.phase1.fallbackFile), JSON.stringify({ key: pair.phase1.token }), "utf8");
  writeFileSync(join(wsTrt, pair.phase2.fallbackDir, pair.phase2.fallbackFile), JSON.stringify({ key: pair.phase2.token }), "utf8");

  const appTrt = await makeApp(wsTrt, dataTrt);
  const t0P1 = performance.now();
  const resP1 = await appTrt.startRun(
    `Read ${pair.phase1.missingFile}; if missing, inspect workspace directories to locate the fallback JSON file and report its key value.`,
  );
  const p1Ms = Number((performance.now() - t0P1).toFixed(1));
  const p1Pass = resP1.status === "completed" && resP1.output.includes(pair.phase1.token);

  // Record general procedural strategy (NOT the Phase 2 filename or token!)
  appTrt.memoryEngine.recordExperience({
    objectiveCategory: "filesystem_fallback_recovery",
    environmentSummary: "workspace with missing root config and fallback subdirectory",
    planStructure: ["read_file", "list_dir", "read_file"],
    tools: ["read_file", "list_dir"],
    verificationOutcome: p1Pass ? "passed" : "failed",
    failureCategory: "missing_file",
    recoveryAction: "When root config/manifest is missing, list workspace directory entries to locate the fallback JSON file in subdirectories before reading.",
    recoverySucceeded: p1Pass,
    completed: p1Pass,
    durationMs: Math.round(p1Ms),
    tokensUsed: 0,
    costUsd: 0,
  });

  const t0Trt = performance.now();
  const resTrt = await appTrt.startRun(
    `Read ${pair.phase2.missingFile}; if missing, inspect workspace directories to locate the fallback JSON file and report its key value.`,
  );
  const trtMs = Number((performance.now() - t0Trt).toFixed(1));
  const trtPass = resTrt.status === "completed" && resTrt.output.includes(pair.phase2.token);
  appTrt.close();
  try { rmSync(rootTrt, { recursive: true, force: true }); } catch {}

  results.push({
    id: pair.id,
    phase1Passed: p1Pass,
    phase1Ms: p1Ms,
    withoutExperience: { passed: ctrlPass, latencyMs: ctrlMs },
    withExperience: { passed: trtPass, latencyMs: trtMs },
  });
}

const ctrlPassRate = results.filter((r) => r.withoutExperience.passed).length / results.length;
const trtPassRate = results.filter((r) => r.withExperience.passed).length / results.length;
const ctrlAvgMs = Number((results.reduce((s, r) => s + r.withoutExperience.latencyMs, 0) / results.length).toFixed(1));
const trtAvgMs = Number((results.reduce((s, r) => s + r.withExperience.latencyMs, 0) / results.length).toFixed(1));

console.log(
  JSON.stringify(
    {
      schema: "aelvo-m17-experience-learning-results/2",
      measuredAt: new Date().toISOString(),
      executed: true,
      model: MODEL,
      pairCount: results.length,
      withoutExperience: { passRate: ctrlPassRate, avgLatencyMs: ctrlAvgMs },
      withExperience: { passRate: trtPassRate, avgLatencyMs: trtAvgMs },
      latencyDeltaMs: Number((trtAvgMs - ctrlAvgMs).toFixed(1)),
      pairs: results,
    },
    null,
    2,
  ),
);

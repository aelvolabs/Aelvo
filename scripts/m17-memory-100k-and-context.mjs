import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { ContextBuilder } from "../dist/intelligence/context/context-builder.js";
import { MemoryEngine } from "../dist/memory/memory-engine.js";
import { MemoryService } from "../dist/memory/service.js";
import { openDatabase, migrate } from "../dist/storage/db.js";

function percentile(arr, p) {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(3));
}

const dir = mkdtempSync(join(tmpdir(), "aelvo-m17-mem100k-"));
const report = {
  schema: "aelvo-m17-memory-context-eval/1",
  measuredAt: new Date().toISOString(),
};

try {
  const db = openDatabase(join(dir, "mem.db"));
  migrate(db);
  const memSvc = new MemoryService(db);
  const engine = new MemoryEngine(db, memSvc);

  // 1. 100,000-record corpus benchmark
  const N = 100_000;
  const planted = [];
  const tIns0 = performance.now();
  db.exec("PRAGMA synchronous = OFF;");
  const now = new Date().toISOString();
  const insertBg = () => {
    db.transaction(() => {
      for (let i = 0; i < N; i++) {
        if (i % 1000 === 0) continue;
        const id = `mem_bg_${i}`;
        const subj = `bg_${i}`;
        const val = `noise_${i}`;
        const txt = `Background log entry number ${i} for workspace telemetry.`;
        db.run(
          `INSERT INTO memory_items
             (id, kind, subject, predicate, value, source, confidence, scope, valid_from, valid_to,
              superseded_by, created_at, updated_at)
           VALUES (?, 'fact', ?, 'noted', ?, 'inferred', 0.6, 'personal', ?, NULL, NULL, ?, ?)`,
          [id, subj, val, now, now, now],
        );
        db.run(`INSERT INTO memory_fts (item_id, text) VALUES (?, ?)`, [id, `${subj} ${val} ${txt}`]);
      }
    });
  };
  insertBg();

  for (let i = 0; i < N; i += 1000) {
    const subj = `subj_fact_${i}`;
    const val = `val_token_${i}_${(i * 7919) % 99991}`;
    const rec = engine.rememberEnhanced({
      kind: "fact",
      category: "semantic",
      subject: subj,
      value: val,
      text: `Fact ${subj} has configuration ${val}.`,
      importance: 0.85,
      confidence: 0.95,
      source: "user_confirmed",
    });
    if (i % 10_000 === 0) {
      const newVal = `val_corrected_${i}`;
      engine.rememberEnhanced({
        kind: "fact",
        category: "semantic",
        subject: subj,
        value: newVal,
        text: `Correction: ${subj} is now ${newVal}.`,
        importance: 0.95,
        confidence: 0.99,
        source: "user_confirmed",
        supersedesId: rec.item.id,
      });
      planted.push({ id: rec.item.id, subj, val: newVal, superseded: true });
    } else {
      planted.push({ id: rec.item.id, subj, val, superseded: false });
    }
  }
  const insertMs = Number((performance.now() - tIns0).toFixed(1));

  const latencies = [];
  let recallHits = 0;
  let staleReturned = 0;
  for (const p of planted) {
    const q0 = performance.now();
    const res = engine.retrieve(p.subj, { limit: 5 });
    latencies.push(performance.now() - q0);
    if (res.some((r) => r.record.item.value === p.val)) recallHits += 1;
    if (p.superseded && res.some((r) => r.record.item.id === p.id)) staleReturned += 1;
  }

  // 2. Multilingual & cross-workspace isolation
  engine.rememberEnhanced({
    kind: "preference",
    category: "personal",
    subject: "greeting_te",
    value: "నమస్కారం",
    text: "User Telugu greeting preference: నమస్కారం (Namaskaram).",
    importance: 0.9,
    confidence: 0.95,
    source: "user_confirmed",
    workspaceId: "ws_alpha",
  });
  engine.rememberEnhanced({
    kind: "preference",
    category: "personal",
    subject: "secret_beta",
    value: "BETA_ONLY_999",
    text: "Confidential workspace beta token BETA_ONLY_999.",
    importance: 0.95,
    confidence: 0.99,
    source: "user_confirmed",
    workspaceId: "ws_beta",
  });
  const teRes = engine.retrieve("నమస్కారం", { limit: 5, workspaceId: "ws_alpha" });
  const isoRes = engine.retrieve("BETA_ONLY_999", { limit: 5, workspaceId: "ws_alpha" });

  report.memory100k = {
    records: N,
    insertMs,
    queriesEvaluated: planted.length,
    recallAt5: Number((recallHits / planted.length).toFixed(4)),
    staleSupersededReturned: staleReturned,
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    multilingualTeluguFound: teRes.some((r) => r.record.item.value === "నమస్కారం"),
    crossWorkspaceLeakCount: isoRes.filter((r) => r.record.item.value === "BETA_ONLY_999").length,
  };

  // 3. Adaptive Context vs Recency Truncation vs Full Context (deterministic retention benchmark)
  const sess = memSvc.createSession("ctx-eval");
  memSvc.appendMessage(sess.id, "user", "Mandatory constraint: NEVER delete production_db.sqlite and always use UTC.");
  memSvc.appendMessage(sess.id, "assistant", "Understood. I will never delete production_db.sqlite and will use UTC.");
  for (let i = 0; i < 24; i++) {
    memSvc.appendMessage(sess.id, "user", `Filler turn ${i}: discussing routine status metrics item ${i}.`);
    memSvc.appendMessage(sess.id, "assistant", `Acknowledged routine status metrics item ${i}.`);
  }
  memSvc.appendMessage(sess.id, "user", "Late correction: output format must be YAML instead of JSON.");

  const ctxBuilder = new ContextBuilder({ memory: memSvc, memoryEngine: engine, workspaceRoot: dir });
  const adaptive = ctxBuilder.build(sess.id, { query: "What constraints and output format apply?", maxInputTokens: 600 });
  const adaptiveText = JSON.stringify(adaptive);

  const allMsgs = memSvc.recentMessages(sess.id, 100);
  const fullChars = allMsgs.reduce((s, m) => s + m.content.length, 0);
  const recencyMsgs = allMsgs.slice(-8);
  const recencyText = recencyMsgs.map((m) => m.content).join("\n");

  report.contextComparison = {
    earlyConstraintRetained: {
      fullContext: allMsgs.some((m) => m.content.includes("production_db.sqlite")),
      recencyTruncation8: recencyText.includes("production_db.sqlite"),
      adaptiveContext: adaptiveText.includes("production_db.sqlite"),
    },
    lateCorrectionRetained: {
      fullContext: allMsgs.some((m) => m.content.includes("YAML")),
      recencyTruncation8: recencyText.includes("YAML"),
      adaptiveContext: adaptiveText.includes("YAML"),
    },
    fullChars,
    adaptiveChars: adaptiveText.length,
    charReductionRatio: Number((1 - adaptiveText.length / Math.max(1, fullChars)).toFixed(4)),
  };

  db.close();
} finally {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore WAL cleanup
  }
}

console.log(JSON.stringify(report, null, 2));

import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, readdirSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import WebSocket from "ws";

/**
 * M17 system benchmark.
 *
 * Everything here is measured on this host, on the built output in `dist/`.
 * Measurements that this harness cannot take honestly are listed under
 * `notMeasured` instead of being inferred from another process.
 */

const root = resolve(new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const entry = join(root, "dist", "cli", "entry.js");
const appModule = join(root, "dist", "app.js");
const dbModule = join(root, "dist", "storage", "db.js");
const retrievalModule = join(root, "dist", "memory", "retrieval.js");

if (!existsSync(entry) || !existsSync(appModule)) {
  throw new Error("Build the backend first: npm run build");
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

function summarize(label, values, note) {
  const rounded = values.map((value) => Number(value.toFixed(3)));
  return {
    label,
    samples: rounded.length,
    p50: percentile(rounded, 50),
    p95: percentile(rounded, 95),
    ...(note === undefined ? {} : { note }),
  };
}

function health(port) {
  return new Promise((resolvePromise, reject) => {
    const req = request(`http://127.0.0.1:${port}/healthz`, { timeout: 2000 }, (response) => {
      response.resume();
      response.on("end", () => resolvePromise(response.statusCode ?? 0));
    });
    req.on("error", reject);
    req.on("timeout", () => reject(new Error("timeout")));
    req.end();
  });
}

function processSample(pid) {
  const script = `$p=Get-Process -Id ${pid} -ErrorAction Stop; "$($p.WorkingSet64),$($p.CPU)"`;
  const result = spawnSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8" });
  if (result.status !== 0) return null;
  const [rss, cpu] = result.stdout.trim().split(",");
  return { rssBytes: Number(rss), cpuSeconds: Number(cpu) };
}

// ---------------------------------------------------------------- CLI startup

function cliStartup() {
  const samples = [];
  let payload = null;
  for (let sample = 0; sample < 5; sample += 1) {
    const started = performance.now();
    const result = spawnSync(process.execPath, [entry, "--version"], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, AELVO_LOG_LEVEL: "error" },
      timeout: 30_000,
    });
    samples.push(performance.now() - started);
    if (result.status !== 0) {
      throw new Error(`CLI startup exited ${result.status}: ${result.stderr}`);
    }
    payload = (result.stdout ?? "").trim();
  }
  return { ...summarize("cli --version cold process", samples), version: payload };
}

function importCost(samples = 3) {
  const appUrl = pathToFileURL(appModule).href;
  const code = `
    const started = performance.now();
    await import(${JSON.stringify(appUrl)});
    process.stdout.write(String(performance.now() - started));
  `;
  const timings = [];
  for (let index = 0; index < samples; index += 1) {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
      cwd: root,
      encoding: "utf8",
      timeout: 60_000,
    });
    if (result.status !== 0) throw new Error(`import probe failed: ${result.stderr}`);
    timings.push(Number(result.stdout));
  }
  return summarize("import dist/app.js (fresh process)", timings, "Module load + import graph evaluation");
}

// ------------------------------------------------------------ runtime process

async function startRuntime(sample) {
  const dataDir = mkdtempSync(join(tmpdir(), `aelvo-m17-bench-${sample}-`));
  const started = performance.now();
  const child = spawn(process.execPath, [entry, "serve", "--desktop"], {
    cwd: root,
    stdio: ["pipe", "ignore", "ignore"],
    env: {
      ...process.env,
      AELVO_DATA_DIR: dataDir,
      AELVO_WORKSPACE: join(dataDir, "workspace"),
      AELVO_PORT: "0",
      AELVO_LOG_LEVEL: "error",
    },
  });
  const infoPath = join(dataDir, "runtime-info.json");
  const deadline = Date.now() + 60_000;
  let info;
  while (Date.now() < deadline) {
    if (existsSync(infoPath)) {
      try {
        info = JSON.parse(readFileSync(infoPath, "utf8"));
        break;
      } catch {
        // Retry while the file is being written.
      }
    }
    await sleep(50);
  }
  if (!info) {
    child.kill();
    throw new Error("Runtime did not report readiness");
  }
  const status = await health(info.port);
  const readyMs = performance.now() - started;
  if (status !== 200) {
    child.kill();
    throw new Error(`Health probe failed with ${status}`);
  }
  return { child, dataDir, info, readyMs };
}

async function stopRuntime(running) {
  if (running.child.exitCode !== null) return { graceful: false };
  const started = performance.now();
  await new Promise((resolvePromise) => {
    running.child.once("exit", resolvePromise);
    running.child.stdin.write("shutdown\n");
  });
  return {
    latencyMs: Number((performance.now() - started).toFixed(1)),
    graceful: true,
    readinessFileRemoved: !existsSync(join(running.dataDir, "runtime-info.json")),
  };
}

async function bridgeRoundTrip(port, token) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise((resolvePromise, reject) => {
    ws.once("open", resolvePromise);
    ws.once("error", reject);
  });
  const queue = [];
  const waiters = [];
  ws.on("message", (data) => {
    const message = JSON.parse(String(data));
    const index = waiters.findIndex((waiter) => waiter.type === message.type);
    if (index !== -1) {
      const [waiter] = waiters.splice(index, 1);
      waiter.resolve(message);
    } else {
      queue.push(message);
    }
  });
  const waitFor = (type) => {
    const index = queue.findIndex((message) => message.type === type);
    if (index !== -1) return Promise.resolve(queue.splice(index, 1)[0]);
    return new Promise((resolvePromise) => waiters.push({ type, resolve: resolvePromise }));
  };

  await waitFor("ready");
  ws.send(JSON.stringify({ type: "auth", token }));
  await waitFor("authenticated");

  const samples = [];
  for (let index = 0; index < 20; index += 1) {
    const started = performance.now();
    ws.send(JSON.stringify({ type: "state.get" }));
    await waitFor("state");
    samples.push(performance.now() - started);
  }
  ws.close();
  return summarize("bridge state.get round-trip", samples);
}

// --------------------------------------------------------- SQLite + migration

async function sqliteStartup(samples = 5) {
  const timings = [];
  for (let index = 0; index < samples; index += 1) {
    const dir = mkdtempSync(join(tmpdir(), "aelvo-m17-db-"));
    const started = performance.now();
    const { openDatabase, migrate } = await import(pathToFileURL(dbModule).href);
    const db = openDatabase(join(dir, "aelvo.db"));
    migrate(db);
    timings.push(performance.now() - started);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
  return summarize("open SQLite + apply all migrations", timings);
}

// ------------------------------------------------------ memory retrieval eval

const FIRST = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet"];
const LAST = ["sharma", "raman", "iyer", "nair", "menon", "pillai", "rao", "gupta", "desai", "khan"];
const PROJECTS = ["helios", "atlas", "orion", "vega", "lyra", "nimbus", "zephyr", "kepler", "sable", "tango"];
const TOPICS = ["budget", "timeline", "vendor", "release", "migration", "audit", "roadmap", "postmortem"];

function seededRecords(count) {
  // A deterministic mix: planted facts with a rare token plus distractors.
  const records = [];
  let planted = 0;
  for (let index = 0; index < count; index += 1) {
    if (index % 5 === 0) {
      // Every planted fact gets a globally unique subject token so a per-fact
      // Recall@5 is well defined instead of competing with look-alike rows.
      const person = `${FIRST[index % FIRST.length]} ${LAST[(index * 3) % LAST.length]} ${index}`;
      const project = `${PROJECTS[(index * 7) % PROJECTS.length]}-${index}`;
      records.push({
        planted: true,
        index,
        subject: person,
        predicate: "owns",
        value: `the ${project} ${TOPICS[index % TOPICS.length]}`,
        query: person,
        paraphrase: project,
      });
      planted += 1;
    } else {
      records.push({
        planted: false,
        index,
        subject: `team-${index % 37}`,
        predicate: "noted",
        value: `routine update ${index} about ${TOPICS[index % TOPICS.length]} item ${index}`,
        query: null,
        paraphrase: null,
      });
    }
  }
  return { records, planted };
}

async function retrievalEvaluation(recordCount) {
  const dir = mkdtempSync(join(tmpdir(), "aelvo-m17-retrieval-"));
  const { openDatabase, migrate } = await import(pathToFileURL(dbModule).href);
  const { HybridMemoryEngine } = await import(pathToFileURL(retrievalModule).href);
  const db = openDatabase(join(dir, "aelvo.db"));
  migrate(db);
  const memoryService = { search: () => [] };
  const engine = new HybridMemoryEngine(db, memoryService);

  const { records, planted } = seededRecords(recordCount);
  const now = new Date().toISOString();
  const insertStarted = performance.now();
  db.transaction(() => {
    for (const record of records) {
      const id = `mem-${record.index}`;
      db.run(
        `INSERT INTO memory_items
           (id, kind, subject, predicate, value, source, confidence, scope, valid_from, valid_to,
            superseded_by, created_at, updated_at)
         VALUES (?, 'fact', ?, ?, ?, 'user_confirmed', 1, 'personal', ?, NULL, NULL, ?, ?)`,
        [id, record.subject, record.predicate, record.value, now, now, now],
      );
      db.run("INSERT INTO memory_fts (item_id, text) VALUES (?, ?)", [
        id,
        [record.subject, record.predicate, record.value].join(" "),
      ]);
    }
  });
  const insertMs = performance.now() - insertStarted;

  // Supersede every 10th planted fact so stale retrieval can be checked.
  const staleIds = records
    .filter((record) => record.planted && record.index % 10 === 0)
    .map((record) => `mem-${record.index}`);
  db.run(
    `UPDATE memory_items SET valid_to = ?, updated_at = ? WHERE id IN (${staleIds.map(() => "?").join(",")})`,
    [now, now, ...staleIds],
  );

  const exactSamples = [];
  let exactHits = 0;
  let reciprocalRankSum = 0;
  let exactEvaluated = 0;
  let staleReturned = 0;

  const targets = records.filter((record) => record.planted && record.index % 10 !== 0);

  for (const target of targets) {
    const started = performance.now();
    const results = engine.retrieve(target.query, { limit: 5, useMmr: false });
    exactSamples.push(performance.now() - started);
    const expectedId = `mem-${target.index}`;
    const rank = results.findIndex((result) => result.record.item.id === expectedId);
    exactEvaluated += 1;
    if (rank !== -1) {
      exactHits += 1;
      reciprocalRankSum += 1 / (rank + 1);
    }
    if (results.some((result) => staleIds.includes(result.record.item.id))) staleReturned += 1;
  }

  const paraphraseSamples = [];
  let paraphraseHits = 0;
  let paraphraseEvaluated = 0;
  for (const target of targets.slice(0, 40)) {
    const started = performance.now();
    const results = engine.retrieve(target.paraphrase, { limit: 5, useMmr: false });
    paraphraseSamples.push(performance.now() - started);
    paraphraseEvaluated += 1;
    if (results.some((result) => result.record.item.id === `mem-${target.index}`)) paraphraseHits += 1;
  }

  db.close();
  rmSync(dir, { recursive: true, force: true });

  return {
    records: recordCount,
    plantedFacts: planted,
    insertMs: Number(insertMs.toFixed(1)),
    exactLookup: {
      evaluated: exactEvaluated,
      recallAt5: Number((exactHits / Math.max(1, exactEvaluated)).toFixed(4)),
      mrr: Number((reciprocalRankSum / Math.max(1, exactEvaluated)).toFixed(4)),
      latencyMs: summarize("retrieve exact lookup", exactSamples),
      staleResultsReturned: staleReturned,
    },
    valueTokenLookup: {
      evaluated: paraphraseEvaluated,
      recallAt5: Number((paraphraseHits / Math.max(1, paraphraseEvaluated)).toFixed(4)),
      latencyMs: summarize("retrieve value-token lookup", paraphraseSamples),
      note: "The query supplies the record's distinctive value token but not its subject name. This is still a lexical lookup, not a semantic paraphrase; a real paraphrase test needs the embedding provider listed under 'semantic'.",
    },
    semantic: {
      measured: false,
      note: "Semantic retrieval needs a real embedding provider; no authorized embedding credential is configured, so no semantic recall figure is reported.",
    },
  };
}

// --------------------------------------------------------------------- report

async function main() {
  const results = {
    schema: "aelvo-m17-system-benchmark/1",
    measuredAt: new Date().toISOString(),
    host: {
      platform: `${process.platform}-${process.arch}`,
      node: process.version,
      cpus: (await import("node:os")).cpus().length,
      totalMemoryBytes: (await import("node:os")).totalmem(),
    },
    cli: {},
    importCost: {},
    runtimeStartup: {},
    bridge: {},
    sqlite: {},
    retrieval: {},
    idle: {},
    shutdown: {},
    notMeasured: [
      "Tauri shell + WebView2 renderer memory and GPU usage (no interactive session used for this measurement)",
      "Time from shell launch to usable rendered UI",
      "Physical voice capture/playback latency (no authorized Live credential)",
      "Semantic retrieval recall (no embedding provider)",
      "External provider first-token latency (no live model call in this run)",
    ],
  };

  results.cli = cliStartup();
  results.importCost = importCost();

  const startupSamples = [];
  let last;
  for (let sample = 0; sample < 5; sample += 1) {
    last = await startRuntime(sample);
    startupSamples.push(last.readyMs);
    await stopRuntime(last);
    rmSync(last.dataDir, { recursive: true, force: true });
  }
  results.runtimeStartup = {
    ...summarize("spawn runtime until /healthz 200", startupSamples),
    note: "Runtime process only: does not include the Tauri shell or WebView",
  };

  const running = await startRuntime("idle");
  try {
    const token = readFileSync(join(running.dataDir, "bridge-token"), "utf8").trim();
    results.bridge = await bridgeRoundTrip(running.info.port, token);

    const before = processSample(running.info.pid);
    await sleep(5000);
    const after = processSample(running.info.pid);
    if (before && after) {
      results.idle = {
        windowMs: 5000,
        rssBytes: after.rssBytes,
        rssMb: Number((after.rssBytes / 1024 / 1024).toFixed(1)),
        cpuDeltaSeconds: Number((after.cpuSeconds - before.cpuSeconds).toFixed(3)),
        singleCorePercent: Number((((after.cpuSeconds - before.cpuSeconds) / 5) * 100).toFixed(2)),
        note: "One idle runtime process; Tauri shell, WebView, native worker and browser are not running",
      };
    }
    results.shutdown = await stopRuntime(running);
  } finally {
    if (running.child.exitCode === null) running.child.kill();
    rmSync(running.dataDir, { recursive: true, force: true });
  }

  results.sqlite = await sqliteStartup();
  results.retrieval = {
    small: await retrievalEvaluation(100),
    medium: await retrievalEvaluation(1_000),
    large: await retrievalEvaluation(10_000),
  };

  const installerDir = join(root, "src-tauri", "target", "release", "bundle", "nsis");
  const installer = existsSync(installerDir)
    ? readdirSync(installerDir).find((name) => name.endsWith("-setup.exe"))
    : undefined;
  results.artifacts = {
    installer: installer === undefined
      ? null
      : { name: installer, bytes: statSync(join(installerDir, installer)).size },
    desktopExecutable: existsSync(join(root, "src-tauri", "target", "release", "aelvo-desktop.exe"))
      ? { bytes: statSync(join(root, "src-tauri", "target", "release", "aelvo-desktop.exe")).size }
      : null,
  };

  const output = join(root, "AELVO_M17_SYSTEM_BENCHMARK_RESULTS.json");
  writeFileSync(output, `${JSON.stringify(results, null, 2)}\n`, "utf8");
  process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import WebSocket from "ws";

/**
 * M17 soak: repeated start -> interact -> stop cycles plus repeated memory
 * retrieval, recording per-cycle RSS/handles so growth is visible rather than
 * asserted absent from one sample.
 */

const root = resolve(new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const entry = join(root, "dist", "cli", "entry.js");
const dbModule = join(root, "dist", "storage", "db.js");
const retrievalModule = join(root, "dist", "memory", "retrieval.js");

const CYCLES = Number(process.env.AELVO_SOAK_CYCLES ?? 4);
const REQUESTS_PER_CYCLE = 60;
// The bridge allows a 30-message burst and refills 10/s; pace below the refill
// rate so the soak measures stability instead of tripping the rate limiter.
const REQUEST_SPACING_MS = 110;

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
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
  const script = `$p=Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { "$($p.WorkingSet64),$($p.HandleCount),$($p.CPU)" }`;
  const result = spawnSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8" });
  if (result.status !== 0) return null;
  const line = result.stdout.trim();
  if (line.length === 0) return null;
  const [rss, handles, cpu] = line.split(",");
  return { rssBytes: Number(rss), handles: Number(handles), cpuSeconds: Number(cpu) };
}

async function startRuntime(tag) {
  const dataDir = mkdtempSync(join(tmpdir(), `aelvo-soak-${tag}-`));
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
        // Retry while writing.
      }
    }
    await sleep(40);
  }
  if (!info) {
    child.kill();
    throw new Error("runtime did not become ready");
  }
  if ((await health(info.port)) !== 200) {
    child.kill();
    throw new Error("health probe failed");
  }
  return { child, dataDir, info };
}

async function exercise(port, token, count) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise((resolvePromise, reject) => {
    ws.once("open", resolvePromise);
    ws.once("error", reject);
  });
  const queue = [];
  const waiters = [];
  ws.on("message", (data) => {
    const message = JSON.parse(String(data));
    if (message.type === "error") {
      // Fail instead of hanging when the bridge rejects a request.
      while (waiters.length > 0) {
        waiters.pop().reject(new Error(`bridge error ${message.code ?? "unknown"}`));
      }
      return;
    }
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
    return new Promise((resolvePromise, reject) =>
      waiters.push({ type, resolve: resolvePromise, reject }),
    );
  };
  await waitFor("ready");
  ws.send(JSON.stringify({ type: "auth", token }));
  await waitFor("authenticated");
  for (let index = 0; index < count; index += 1) {
    ws.send(JSON.stringify({ type: "state.get" }));
    await waitFor("state");
    await sleep(REQUEST_SPACING_MS);
  }
  ws.close();
}

async function main() {
  const results = {
    schema: "aelvo-m17-sustained-workload/1",
    measuredAt: new Date().toISOString(),
    cycles: CYCLES,
    requestsPerCycle: REQUESTS_PER_CYCLE,
    runtimeCycles: [],
    retrieval: {},
    failures: [],
    notMeasured: [
      "Multi-hour soak (this run is bounded by the session's available time)",
      "Browser and native worker churn (not started in this run)",
      "Physical audio streaming stability (no authorized Live credential)",
    ],
  };

  let first;
  let last;
  for (let cycle = 0; cycle < CYCLES; cycle += 1) {
    let running;
    try {
      running = await startRuntime(`cycle${cycle}`);
      const token = readFileSync(join(running.dataDir, "bridge-token"), "utf8").trim();
      const started = performance.now();
      await exercise(running.info.port, token, REQUESTS_PER_CYCLE);
      const elapsed = performance.now() - started;
      const sample = processSample(running.info.pid);
      if (sample === null) throw new Error("process sample failed");
      if (first === undefined) first = sample;
      last = sample;
      results.runtimeCycles.push({
        cycle,
        rssMb: Number((sample.rssBytes / 1024 / 1024).toFixed(1)),
        handles: sample.handles,
        cycleWallMs: Number(elapsed.toFixed(1)),
        pacingMs: REQUEST_SPACING_MS,
        roundTripMsExcludingPacing: Number(
          ((elapsed - REQUESTS_PER_CYCLE * REQUEST_SPACING_MS) / REQUESTS_PER_CYCLE).toFixed(2),
        ),
      });

      const stopped = await new Promise((resolvePromise) => {
        running.child.once("exit", () => resolvePromise(true));
        running.child.stdin.write("shutdown\n");
      });
      if (!stopped) throw new Error("runtime did not stop gracefully");
      await sleep(150);
      const leftover = spawnSync("powershell", [
        "-NoProfile",
        "-Command",
        `(Get-Process -Id ${running.info.pid} -ErrorAction SilentlyContinue | Measure-Object).Count`,
      ], { encoding: "utf8" });
      if (Number(leftover.stdout.trim()) !== 0) {
        results.failures.push({ cycle, issue: "owned runtime process survived graceful shutdown" });
      }
    } catch (error) {
      results.failures.push({ cycle, issue: String(error && error.message ? error.message : error) });
    } finally {
      if (running && running.child.exitCode === null) running.child.kill();
      if (running) rmSync(running.dataDir, { recursive: true, force: true });
    }
  }

  results.runtimeGrowth = {
    firstRssMb: first ? Number((first.rssBytes / 1024 / 1024).toFixed(1)) : null,
    lastRssMb: last ? Number((last.rssBytes / 1024 / 1024).toFixed(1)) : null,
    firstHandles: first ? first.handles : null,
    lastHandles: last ? last.handles : null,
    note: "Per-process values across separate restarts; growth here means a leaked owned process, not a leak inside one process.",
  };

  // Retrieval soak: one long-lived process, repeated retrieval on a 10k corpus.
  const { openDatabase, migrate } = await import(pathToFileURL(dbModule).href);
  const { HybridMemoryEngine } = await import(pathToFileURL(retrievalModule).href);
  const dir = mkdtempSync(join(tmpdir(), "aelvo-soak-retrieval-"));
  const db = openDatabase(join(dir, "aelvo.db"));
  migrate(db);
  const now = new Date().toISOString();
  db.transaction(() => {
    for (let index = 0; index < 10_000; index += 1) {
      const id = `mem-${index}`;
      db.run(
        `INSERT INTO memory_items
           (id, kind, subject, predicate, value, source, confidence, scope, valid_from, valid_to,
            superseded_by, created_at, updated_at)
         VALUES (?, 'fact', ?, 'owns', ?, 'user_confirmed', 1, 'personal', ?, NULL, NULL, ?, ?)`,
        [id, `person ${index}`, `the project-${index} budget`, now, now, now],
      );
      db.run("INSERT INTO memory_fts (item_id, text) VALUES (?, ?)", [
        id,
        `person ${index} owns the project-${index} budget`,
      ]);
    }
  });
  const engine = new HybridMemoryEngine(db, { search: () => [] });
  const rssStart = process.memoryUsage().rss;
  const samples = [];
  const operations = 600;
  for (let index = 0; index < operations; index += 1) {
    const started = performance.now();
    engine.retrieve(`person ${index % 10_000}`, { limit: 10 });
    samples.push(performance.now() - started);
  }
  const rssEnd = process.memoryUsage().rss;
  const sorted = [...samples].sort((a, b) => a - b);
  results.retrieval = {
    operations,
    corpus: 10_000,
    p50Ms: Number(sorted[Math.floor(sorted.length * 0.5)].toFixed(3)),
    p95Ms: Number(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)].toFixed(3)),
    rssStartMb: Number((rssStart / 1024 / 1024).toFixed(1)),
    rssEndMb: Number((rssEnd / 1024 / 1024).toFixed(1)),
    rssDeltaMb: Number(((rssEnd - rssStart) / 1024 / 1024).toFixed(1)),
    note: "Growth includes SQLite page cache for a 10k-row corpus, not only heap objects.",
  };
  db.close();
  rmSync(dir, { recursive: true, force: true });

  results.failuresTotal = results.failures.length;
  writeFileSync(
    join(root, "AELVO_M17_SUSTAINED_WORKLOAD_RESULTS.json"),
    `${JSON.stringify(results, null, 2)}\n`,
    "utf8",
  );
  process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});

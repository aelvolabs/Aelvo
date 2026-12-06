import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, readdirSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { request } from "node:http";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import WebSocket from "ws";

/**
 * M16 desktop performance measurements.
 *
 * Measured: packaged runtime cold start, readiness, local bridge interaction
 * latency, idle CPU/RSS of the owned runtime process, graceful shutdown, and
 * artifact sizes.
 *
 * Not measured: WebView memory or GPU, because the visible window was not
 * exercised in this headless verification. They are reported as not measured
 * rather than inferred.
 */

const root = resolve(new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const runtime = join(root, "desktop-runtime");
if (!existsSync(join(runtime, "dist", "cli", "entry.js"))) {
  throw new Error("Assemble the desktop runtime first: node scripts/build-desktop.mjs --skip-tauri");
}

const node = join(runtime, "node", process.platform === "win32" ? "node.exe" : "node");
const entry = join(runtime, "dist", "cli", "entry.js");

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
  const script = `$p=Get-Process -Id ${pid} -ErrorAction Stop; "$($p.WorkingSet64),$($p.CPU)"`;
  const result = spawnSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8" });
  if (result.status !== 0) return null;
  const [rss, cpu] = result.stdout.trim().split(",");
  return { rssBytes: Number(rss), cpuSeconds: Number(cpu) };
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

async function coldStart(sample) {
  const dataDir = mkdtempSync(join(tmpdir(), `aelvo-m16-bench-${sample}-`));
  const started = performance.now();
  const child = spawn(node, [entry, "serve", "--desktop"], {
    cwd: runtime,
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
  const deadline = Date.now() + 30_000;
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

async function interactionLatency(port, token) {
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
  return {
    samples: samples.length,
    p50: Number(percentile(samples, 50).toFixed(3)),
    p95: Number(percentile(samples, 95).toFixed(3)),
  };
}

function gzipSize(path) {
  return gzipSync(readFileSync(path)).length;
}

async function main() {
  const results = {
    measuredAt: new Date().toISOString(),
    platform: `${process.platform}-${process.arch}`,
    node: process.version,
    startup: {},
    interaction: {},
    idle: {},
    shutdown: {},
    artifacts: {},
    notMeasured: [
      "Desktop WebView process memory and GPU usage (visible window not exercised)",
      "Physical voice audio latency (no authorized Live session)",
      "Cold start of the installed shell executable before the runtime (not instrumented separately)",
    ],
  };

  const startSamples = [];
  let last;
  for (let sample = 0; sample < 5; sample += 1) {
    last = await coldStart(sample);
    startSamples.push(last.readyMs);
    await new Promise((resolvePromise) => {
      last.child.once("exit", resolvePromise);
      last.child.stdin.write("shutdown\n");
    });
    rmSync(last.dataDir, { recursive: true, force: true });
  }
  results.startup = {
    samples: startSamples.length,
    p50Ms: Number(percentile(startSamples, 50).toFixed(1)),
    p95Ms: Number(percentile(startSamples, 95).toFixed(1)),
    note: "Spawn of the packaged Node runtime until /healthz returned 200",
  };

  const running = await coldStart("idle");
  try {
    const token = readFileSync(join(running.dataDir, "bridge-token"), "utf8").trim();
    results.interaction = await interactionLatency(running.info.port, token);

    const before = processSample(running.info.pid);
    await sleep(5000);
    const after = processSample(running.info.pid);
    if (before && after) {
      results.idle = {
        windowMs: 5000,
        rssBytes: after.rssBytes,
        rssMb: Number((after.rssBytes / 1024 / 1024).toFixed(1)),
        cpuDeltaSeconds: Number((after.cpuSeconds - before.cpuSeconds).toFixed(3)),
        singleCorePercent: Number(
          (((after.cpuSeconds - before.cpuSeconds) / 5) * 100).toFixed(2),
        ),
        note: "One idle runtime process; native worker/browser not started",
      };
    }

    const shutdownStarted = performance.now();
    await new Promise((resolvePromise) => {
      running.child.once("exit", resolvePromise);
      running.child.stdin.write("shutdown\n");
    });
    results.shutdown = {
      latencyMs: Number((performance.now() - shutdownStarted).toFixed(1)),
      graceful: true,
      readinessFileRemoved: !existsSync(join(running.dataDir, "runtime-info.json")),
    };
  } finally {
    if (running.child.exitCode === null) running.child.kill();
    rmSync(running.dataDir, { recursive: true, force: true });
  }

  const webAssets = join(root, "web", "dist", "assets");
  const assets = readdirSync(webAssets).filter((name) => name.endsWith(".js") && !name.endsWith(".map"));
  const mainAsset = assets
    .map((name) => ({ name, size: statSync(join(webAssets, name)).size }))
    .sort((a, b) => b.size - a.size)[0];
  const installerDir = join(root, "src-tauri", "target", "release", "bundle", "nsis");
  const installer = existsSync(installerDir)
    ? readdirSync(installerDir).find((name) => name.endsWith("-setup.exe"))
    : undefined;
  results.artifacts = {
    installer: installer === undefined
      ? null
      : {
          name: installer,
          bytes: statSync(join(installerDir, installer)).size,
          mib: Number((statSync(join(installerDir, installer)).size / 1024 / 1024).toFixed(2)),
        },
    desktopExecutableBytes: statSync(join(root, "src-tauri", "target", "release", "aelvo-desktop.exe")).size,
    frontendMainAsset: mainAsset
      ? { name: mainAsset.name, bytes: mainAsset.size, gzipBytes: gzipSize(join(webAssets, mainAsset.name)) }
      : null,
    installedRuntimeBytes: directorySize(runtime),
    nodeBinaryBytes: statSync(node).size,
  };

  const output = join(root, "AELVO_M16_BENCHMARK_RESULTS.json");
  (await import("node:fs")).writeFileSync(output, JSON.stringify(results, null, 2));
  process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
}

function directorySize(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    total += entry.isDirectory() ? directorySize(path) : statSync(path).size;
  }
  return total;
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});

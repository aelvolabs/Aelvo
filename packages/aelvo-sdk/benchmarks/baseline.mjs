import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { NdjsonDecoder, SseDecoder } from "../dist/streaming/index.js";

const ROOT = resolve(import.meta.dirname, "../../..");
const SDK_ROOT = resolve(import.meta.dirname, "..");

function measurePackageTree(pkgName) {
  const seen = new Set();
  function walkDeps(name) {
    if (seen.has(name)) return;
    const p = join(ROOT, "node_modules", name, "package.json");
    if (!existsSync(p)) return;
    seen.add(name);
    const json = JSON.parse(readFileSync(p, "utf8"));
    for (const d of Object.keys(json.dependencies ?? {})) walkDeps(d);
  }
  walkDeps(pkgName);
  let files = 0;
  let bytes = 0;
  function walkDir(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) walkDir(p);
      else {
        files++;
        bytes += statSync(p).size;
      }
    }
  }
  for (const name of seen) {
    const dir = join(ROOT, "node_modules", name);
    if (existsSync(dir)) walkDir(dir);
  }
  return { packages: seen.size, files, bytes };
}

function measureDir(dir) {
  let files = 0;
  let bytes = 0;
  function walk(d) {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, entry.name);
      if (entry.isDirectory()) walk(p);
      else {
        files++;
        bytes += statSync(p).size;
      }
    }
  }
  if (existsSync(dir)) walk(dir);
  return { files, bytes };
}

function percentile(sorted, p) {
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function measureProcess(scriptBody, runs = 10) {
  const times = [];
  let lastMem = null;
  for (let i = 0; i < runs; i++) {
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", scriptBody], {
      cwd: ROOT,
      encoding: "utf8",
    }).trim();
    const parsed = JSON.parse(out);
    times.push(parsed.dt);
    lastMem = parsed;
  }
  times.sort((a, b) => a - b);
  return {
    samples: runs,
    p50Ms: Number(percentile(times, 50).toFixed(2)),
    p95Ms: Number(percentile(times, 95).toFixed(2)),
    rssBytes: lastMem.rss,
    heapUsedBytes: lastMem.heapUsed,
  };
}

function benchmarkSseAndNdjson() {
  const sseChunk = new TextEncoder().encode(
    'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"hello world "}]}}]}\n\n'.repeat(2000),
  );
  const ndjsonChunk = new TextEncoder().encode(
    '{"message":{"content":"hello world "},"done":false}\n'.repeat(2000),
  );

  for (let i = 0; i < 3; i++) {
    const d = new SseDecoder();
    d.push(sseChunk);
    d.finish();
  }

  const sseRuns = 10;
  const sseStart = performance.now();
  for (let i = 0; i < sseRuns; i++) {
    const d = new SseDecoder();
    for (let off = 0; off < sseChunk.byteLength; off += 256) {
      d.push(sseChunk.subarray(off, Math.min(sseChunk.byteLength, off + 256)));
    }
    d.finish();
  }
  const sseElapsedMs = performance.now() - sseStart;
  const sseMbPerSec = (sseChunk.byteLength * sseRuns) / (1024 * 1024) / (sseElapsedMs / 1000);

  const ndStart = performance.now();
  for (let i = 0; i < sseRuns; i++) {
    const d = new NdjsonDecoder();
    for (let off = 0; off < ndjsonChunk.byteLength; off += 256) {
      d.push(ndjsonChunk.subarray(off, Math.min(ndjsonChunk.byteLength, off + 256)));
    }
    d.finish();
  }
  const ndElapsedMs = performance.now() - ndStart;
  const ndMbPerSec = (ndjsonChunk.byteLength * sseRuns) / (1024 * 1024) / (ndElapsedMs / 1000);

  return {
    sseThroughputMbPerSec: Number(sseMbPerSec.toFixed(2)),
    ndjsonThroughputMbPerSec: Number(ndMbPerSec.toFixed(2)),
  };
}

const coreUrl = `file:///${join(SDK_ROOT, "dist", "index.js").replace(/\\/g, "/")}`;
const googleUrl = `file:///${join(SDK_ROOT, "dist", "providers", "google", "index.js").replace(/\\/g, "/")}`;

const bareNode = measureProcess(
  `const t0=performance.now(); const dt=performance.now()-t0; const m=process.memoryUsage(); console.log(JSON.stringify({dt,rss:m.rss,heapUsed:m.heapUsed}));`,
);
const sdkCore = measureProcess(
  `const t0=performance.now(); await import(${JSON.stringify(coreUrl)}); const dt=performance.now()-t0; const m=process.memoryUsage(); console.log(JSON.stringify({dt,rss:m.rss,heapUsed:m.heapUsed}));`,
);
const sdkWithGoogle = measureProcess(
  `const t0=performance.now(); await import(${JSON.stringify(coreUrl)}); await import(${JSON.stringify(googleUrl)}); const dt=performance.now()-t0; const m=process.memoryUsage(); console.log(JSON.stringify({dt,rss:m.rss,heapUsed:m.heapUsed}));`,
);
const officialGoogle = measureProcess(
  `const t0=performance.now(); await import("@google/genai"); const dt=performance.now()-t0; const m=process.memoryUsage(); console.log(JSON.stringify({dt,rss:m.rss,heapUsed:m.heapUsed}));`,
);
const sdkInitialized = measureProcess(
  `const t0=performance.now(); const sdk=await import(${JSON.stringify(coreUrl)}); const g=await import(${JSON.stringify(googleUrl)}); const c=sdk.createAIClient({provider:"google",adapter:g.createGoogleAdapter(),credentials:new sdk.ExplicitCredentialResolver({google:{kind:"api_key",apiKey:"AIzaSyBench1234567890123456789012345"}})}); await c.registry.getInstance("google"); const dt=performance.now()-t0; await c.close(); const m=process.memoryUsage(); console.log(JSON.stringify({dt,rss:m.rss,heapUsed:m.heapUsed}));`,
);
const officialInitialized = measureProcess(
  `const t0=performance.now(); const {GoogleGenAI}=await import("@google/genai"); new GoogleGenAI({apiKey:"AIzaSyBench1234567890123456789012345"}); const dt=performance.now()-t0; const m=process.memoryUsage(); console.log(JSON.stringify({dt,rss:m.rss,heapUsed:m.heapUsed}));`,
);

const report = {
  nodeVersion: process.version,
  platform: process.platform,
  arch: process.arch,
  baselines: {
    googleGenAiTree: measurePackageTree("@google/genai"),
    aelvoSdkRuntimeDeps: 0,
    aelvoSdkDist: measureDir(join(SDK_ROOT, "dist")),
  },
  coldImportAndInit: {
    bareNode,
    aelvoSdkCore: sdkCore,
    aelvoSdkPlusGoogle: sdkWithGoogle,
    officialGoogleSdk: officialGoogle,
    aelvoSdkInitialized: sdkInitialized,
    officialGoogleInitialized: officialInitialized,
    incrementalRssVsBareBytes: {
      aelvoSdkPlusGoogle: sdkWithGoogle.rssBytes - bareNode.rssBytes,
      officialGoogleSdk: officialGoogle.rssBytes - bareNode.rssBytes,
      aelvoSdkInitialized: sdkInitialized.rssBytes - bareNode.rssBytes,
      officialGoogleInitialized: officialInitialized.rssBytes - bareNode.rssBytes,
    },
  },
  streaming: benchmarkSseAndNdjson(),
};

console.log(JSON.stringify(report, null, 2));

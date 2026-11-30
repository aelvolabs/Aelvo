import { execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

const coreUrl = pathToFileURL("D:/aelvo/packages/aelvo-sdk/dist/index.js").href;
const ollamaUrl = pathToFileURL("D:/aelvo/packages/aelvo-sdk/dist/providers/ollama/index.js").href;
const localUrl = pathToFileURL("D:/aelvo/packages/aelvo-sdk/dist/providers/local/index.js").href;

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(2));
}

function measureImport(expr) {
  const times = [];
  let rss = 0;
  for (let i = 0; i < 8; i++) {
    const out = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const t0=performance.now();${expr};const dt=performance.now()-t0;console.log(JSON.stringify({dt,rss:process.memoryUsage().rss}));`,
      ],
      { cwd: "D:/aelvo", encoding: "utf8" },
    );
    const parsed = JSON.parse(out.trim());
    times.push(parsed.dt);
    rss = parsed.rss;
  }
  times.sort((a, b) => a - b);
  return { p50: percentile(times, 50), p95: percentile(times, 95), rss };
}

const bare = measureImport("");
const core = measureImport(`await import('${coreUrl}');`);
const ollama = measureImport(`await import('${ollamaUrl}');`);
const local = measureImport(`await import('${localUrl}');`);

const { NdjsonDecoder } = await import(coreUrl);
const { computeOllamaTimings } = await import(ollamaUrl);

const ndjsonLine =
  JSON.stringify({
    model: "qwen3:4b",
    message: { role: "assistant", content: "token " },
    done: false,
  }) + "\n";
const payload = Buffer.from(ndjsonLine.repeat(10_000), "utf8");

const decoder = new NdjsonDecoder({ providerId: "ollama" });
const t0 = performance.now();
const records = decoder.push(payload);
const parseMs = Number((performance.now() - t0).toFixed(2));
const throughputMBps = Number((payload.byteLength / (1024 * 1024) / (parseMs / 1000)).toFixed(2));

const timingCheck = computeOllamaTimings({
  load_duration: 50_000_000,
  prompt_eval_count: 100,
  prompt_eval_duration: 200_000_000,
  eval_count: 50,
  eval_duration: 500_000_000,
  total_duration: 750_000_000,
});

console.log(
  JSON.stringify(
    {
      coldImportMs: {
        bare_p50: bare.p50,
        core_p50: core.p50,
        ollama_p50: ollama.p50,
        ollama_p95: ollama.p95,
        local_p50: local.p50,
        local_p95: local.p95,
      },
      incrementalRssBytes: {
        core: core.rss - bare.rss,
        ollama: ollama.rss - bare.rss,
        local: local.rss - bare.rss,
      },
      ndjson10kRecordsCount: records.length,
      ndjson10kParseMs: parseMs,
      ndjsonThroughputMBps: throughputMBps,
      sampleTiming: timingCheck,
    },
    null,
    2,
  ),
);

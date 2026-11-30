import { execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

const coreUrl = pathToFileURL("D:/aelvo/packages/aelvo-sdk/dist/index.js").href;
const antUrl = pathToFileURL("D:/aelvo/packages/aelvo-sdk/dist/providers/anthropic/index.js").href;
const cohUrl = pathToFileURL("D:/aelvo/packages/aelvo-sdk/dist/providers/cohere/index.js").href;
const bedUrl = pathToFileURL("D:/aelvo/packages/aelvo-sdk/dist/providers/bedrock/index.js").href;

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
const anthropic = measureImport(`await import('${antUrl}');`);
const cohere = measureImport(`await import('${cohUrl}');`);
const bedrock = measureImport(`await import('${bedUrl}');`);

const { AwsEventStreamDecoder, encodeAwsEventStreamFrame } = await import(bedUrl);
const sampleFrame = encodeAwsEventStreamFrame(
  { ":message-type": "event", ":event-type": "contentBlockDelta" },
  JSON.stringify({ contentBlockIndex: 0, delta: { text: "benchmark payload chunk" } }),
);
const dec = new AwsEventStreamDecoder();
const t0 = performance.now();
for (let i = 0; i < 10_000; i++) {
  dec.push(sampleFrame);
}
const esMs = Number((performance.now() - t0).toFixed(2));
const esMbps = Number(((sampleFrame.byteLength * 10_000) / (1024 * 1024) / (esMs / 1000)).toFixed(2));

console.log(
  JSON.stringify(
    {
      coldImportMs: {
        bare_p50: bare.p50,
        core_p50: core.p50,
        anthropic_p50: anthropic.p50,
        anthropic_p95: anthropic.p95,
        cohere_p50: cohere.p50,
        cohere_p95: cohere.p95,
        bedrock_p50: bedrock.p50,
        bedrock_p95: bedrock.p95,
      },
      incrementalRssBytes: {
        core: core.rss - bare.rss,
        anthropic: anthropic.rss - bare.rss,
        cohere: cohere.rss - bare.rss,
        bedrock: bedrock.rss - bare.rss,
      },
      eventStream10kFramesMs: esMs,
      eventStreamThroughputMBps: esMbps,
    },
    null,
    2,
  ),
);

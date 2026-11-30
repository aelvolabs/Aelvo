import { execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

const coreUrl = pathToFileURL("D:/aelvo/packages/aelvo-sdk/dist/index.js").href;
const openaiUrl = pathToFileURL("D:/aelvo/packages/aelvo-sdk/dist/providers/openai/index.js").href;
const compatUrl = pathToFileURL("D:/aelvo/packages/aelvo-sdk/dist/providers/compatible/index.js").href;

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
const openai = measureImport(`await import('${openaiUrl}');`);
const compat = measureImport(`await import('${compatUrl}');`);

const { parseOpenAIChatResponse } = await import(openaiUrl);
const sampleResp = {
  id: "cmpl_1",
  model: "gpt-4o",
  choices: [
    {
      index: 0,
      message: {
        role: "assistant",
        content: "hello",
        tool_calls: [{ id: "c1", type: "function", function: { name: "fn", arguments: '{"a":1}' } }],
      },
      finish_reason: "tool_calls",
    },
  ],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
};

const t0 = performance.now();
for (let i = 0; i < 10_000; i++) {
  parseOpenAIChatResponse({ data: sampleResp, providerId: "openai", modelId: "gpt-4o" });
}
const parse10kMs = Number((performance.now() - t0).toFixed(2));

console.log(
  JSON.stringify(
    {
      coldImportMs: {
        bare_p50: bare.p50,
        core_p50: core.p50,
        openai_p50: openai.p50,
        openai_p95: openai.p95,
        compatible_p50: compat.p50,
        compatible_p95: compat.p95,
      },
      incrementalRssBytes: {
        core: core.rss - bare.rss,
        openai: openai.rss - bare.rss,
        compatible: compat.rss - bare.rss,
      },
      parse10kResponsesMs: parse10kMs,
    },
    null,
    2,
  ),
);

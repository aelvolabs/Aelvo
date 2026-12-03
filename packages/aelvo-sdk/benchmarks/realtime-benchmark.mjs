import { execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { WebSocketServer } from "ws";

const sdkUrl = pathToFileURL("D:/aelvo/packages/aelvo-sdk/dist/index.js").href;
const googleUrl = pathToFileURL("D:/aelvo/packages/aelvo-sdk/dist/providers/google/index.js").href;
const openaiRealtimeUrl = pathToFileURL("D:/aelvo/packages/aelvo-sdk/dist/providers/openai/realtime/index.js").href;

const { createAIClient, ExplicitCredentialResolver, encodePcmBase64, decodePcmBase64 } = await import(sdkUrl);
const { createGoogleAdapter, normalizeGeminiLiveServerMessage } = await import(googleUrl);
const { createOpenAIRealtimeProtocolState, normalizeOpenAIRealtimeServerMessage } = await import(openaiRealtimeUrl);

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
const aelvoLive = measureImport(
  `await import('${sdkUrl}'); await import('${googleUrl}');`,
);
const aelvoOpenAIRealtime = measureImport(
  `await import('${sdkUrl}'); await import('${openaiRealtimeUrl}');`,
);
const official = measureImport(`await import('@google/genai');`);

// Audio PCM encode/decode throughput (10,000 frames x 3200 bytes = 32 MB)
const pcmFrame = new Uint8Array(3200);
const tEnc0 = performance.now();
let b64 = "";
for (let i = 0; i < 10_000; i++) b64 = encodePcmBase64(pcmFrame);
const encMs = performance.now() - tEnc0;
const encodeMbps = Number(((32_000_000 / (1024 * 1024)) / (encMs / 1000)).toFixed(2));

const tDec0 = performance.now();
for (let i = 0; i < 10_000; i++) decodePcmBase64(b64);
const decMs = performance.now() - tDec0;
const decodeMbps = Number(((32_000_000 / (1024 * 1024)) / (decMs / 1000)).toFixed(2));

// Local WebSocket setup + message parse latency (20 sessions)
const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
await new Promise((r) => wss.once("listening", r));
const addr = wss.address();
const wsUrl = `ws://127.0.0.1:${addr.port}`;
const samplePayload = JSON.stringify({
  serverContent: {
    modelTurn: {
      parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: b64 } }],
    },
    turnComplete: true,
  },
});

wss.on("connection", (ws) => {
  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.setup) ws.send(JSON.stringify({ setupComplete: {} }));
    else if (msg.clientContent) ws.send(samplePayload);
  });
});

const client = createAIClient({
  provider: "google",
  adapter: createGoogleAdapter({ wsBaseUrl: wsUrl }),
  credentials: new ExplicitCredentialResolver({ google: { kind: "api_key", apiKey: "bench-key" } }),
});

const setupLatencies = [];
const parseLatencies = [];
for (let i = 0; i < 20; i++) {
  const t0 = performance.now();
  const session = await client.connectRealtime({ model: "gemini-3.8-live" });
  setupLatencies.push(performance.now() - t0);
  await session.sendText("ping");
  for await (const evt of session.events()) {
    if (evt.type === "turn_complete") break;
  }
  await session.close();

  const p0 = performance.now();
  normalizeGeminiLiveServerMessage(samplePayload, { generationId: "g1" });
  parseLatencies.push(performance.now() - p0);
}
await client.close();
await new Promise((r) => wss.close(r));

setupLatencies.sort((a, b) => a - b);
parseLatencies.sort((a, b) => a - b);

const oaState = createOpenAIRealtimeProtocolState("audio/pcm;rate=24000");
const oaSampleMsg = { type: "response.output_audio.delta", item_id: "i1", content_index: 0, delta: b64 };
const oaParseLatencies = [];
for (let i = 0; i < 20; i++) {
  const p0 = performance.now();
  normalizeOpenAIRealtimeServerMessage(oaSampleMsg, { generationId: "g1", state: oaState });
  oaParseLatencies.push(performance.now() - p0);
}
oaParseLatencies.sort((a, b) => a - b);

console.log(
  JSON.stringify(
    {
      coldImportMs: {
        bare_p50: bare.p50,
        aelvo_sdk_live_p50: aelvoLive.p50,
        aelvo_sdk_live_p95: aelvoLive.p95,
        aelvo_sdk_openai_realtime_p50: aelvoOpenAIRealtime.p50,
        aelvo_sdk_openai_realtime_p95: aelvoOpenAIRealtime.p95,
        official_google_sdk_p50: official.p50,
        official_google_sdk_p95: official.p95,
      },
      incrementalRssBytes: {
        aelvo_sdk_live: aelvoLive.rss - bare.rss,
        aelvo_sdk_openai_realtime: aelvoOpenAIRealtime.rss - bare.rss,
        official_google_sdk: official.rss - bare.rss,
      },
      audioThroughputMBps: { encode: encodeMbps, decode: decodeMbps },
      localWsSetupMs: {
        p50: percentile(setupLatencies, 50),
        p95: percentile(setupLatencies, 95),
      },
      serverMessageParseMs: {
        google_live_p50: percentile(parseLatencies, 50),
        google_live_p95: percentile(parseLatencies, 95),
        openai_realtime_p50: percentile(oaParseLatencies, 50),
        openai_realtime_p95: percentile(oaParseLatencies, 95),
      },
    },
    null,
    2,
  ),
);

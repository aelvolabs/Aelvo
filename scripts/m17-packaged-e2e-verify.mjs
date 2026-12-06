import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { request } from "node:http";
import { WebSocket } from "ws";

const root = resolve(new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const installer = join(root, "src-tauri", "target", "release", "bundle", "nsis", "AELVO_3.0.0_x64-setup.exe");
if (!existsSync(installer)) throw new Error(`Missing installer: ${installer}`);

const nonce = `${Date.now()}`;
const installDir = join(tmpdir(), `aelvo-e2e-inst-${nonce}`);
const dataDir = join(tmpdir(), `aelvo-e2e-data-${nonce}`);
mkdirSync(installDir, { recursive: true });
mkdirSync(dataDir, { recursive: true });

function httpGet(url) {
  return new Promise((res, rej) => {
    const r = request(url, { timeout: 3000 }, (resp) => {
      let b = "";
      resp.setEncoding("utf8");
      resp.on("data", (c) => (b += c));
      resp.on("end", () => res({ status: resp.statusCode, body: b }));
    });
    r.on("error", rej);
    r.on("timeout", () => rej(new Error("timeout")));
    r.end();
  });
}

async function waitForRuntime(infoPath, excludePid = null, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(infoPath)) {
      try {
        const info = JSON.parse(readFileSync(infoPath, "utf8"));
        if (info?.url && info?.pid && info.pid !== excludePid) {
          const h = await httpGet(info.url.replace(/^ws:/, "http:") + "/healthz");
          if (h.status === 200) return info;
        }
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("Timed out waiting for packaged runtime");
}

async function connectBridge(url, token) {
  const ws = new WebSocket(url, { headers: { Origin: "http://127.0.0.1:5173" } });
  await new Promise((r, j) => { ws.once("open", r); ws.once("error", j); });
  const queue = [];
  const waiters = [];
  ws.on("message", (d) => {
    const msg = JSON.parse(String(d));
    const idx = waiters.findIndex((w) => w.match(msg));
    if (idx !== -1) {
      const [w] = waiters.splice(idx, 1);
      w.resolve(msg);
    } else {
      queue.push(msg);
    }
  });
  const waitFor = (match, label = "unknown", timeoutMs = 15_000) => {
    const idx = queue.findIndex(match);
    if (idx !== -1) return Promise.resolve(queue.splice(idx, 1)[0]);
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error(`Bridge response timeout (${label}); queued=${JSON.stringify(queue)}`)), timeoutMs);
      waiters.push({ match, resolve: (m) => { clearTimeout(t); res(m); } });
    });
  };
  const clearQueue = (type) => {
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      if (queue[i]?.type === type) queue.splice(i, 1);
    }
  };
  await waitFor((m) => m.type === "ready", "ready");
  ws.send(JSON.stringify({ type: "auth", token }));
  await waitFor((m) => m.type === "authenticated", "authenticated");
  return { ws, waitFor, clearQueue };
}

const report = {
  schema: "aelvo-m17-packaged-e2e/1",
  measuredAt: new Date().toISOString(),
  installerBytes: statSync(installer).size,
};

let shell1 = null;
let shell2 = null;
try {
  const inst = spawnSync(installer, ["/S", `/D=${installDir}`], { encoding: "utf8", timeout: 180_000 });
  if (inst.status !== 0) throw new Error(`Install failed: ${inst.stderr}`);
  const exe = readdirSync(installDir).find((n) => n.toLowerCase().endsWith(".exe") && !n.toLowerCase().includes("uninstall"));
  const exePath = join(installDir, exe);
  const env = { ...process.env, AELVO_DATA_DIR: dataDir, AELVO_WORKSPACE: join(dataDir, "workspace") };
  const infoPath = join(dataDir, "runtime-info.json");
  const tokenPath = join(dataDir, "bridge-token");

  report.bundledNativeBins = {
    nativeWorker: existsSync(join(installDir, "resources", "desktop-runtime", "bin", "aelvo_native_worker.exe")),
    sandboxCore: existsSync(join(installDir, "resources", "desktop-runtime", "bin", "sandbox_core.exe")),
  };

  // Launch 1: Configure provider, OS-store credential, roles, native worker, audio devices
  shell1 = spawn(exePath, [], { env, stdio: "ignore", detached: false });
  const info1 = await waitForRuntime(infoPath);
  const tok1 = readFileSync(tokenPath, "utf8").trim();
  const b1 = await connectBridge(info1.url, tok1);

  b1.ws.send(JSON.stringify({ type: "providers.list" }));
  const plist1 = await b1.waitFor((m) => m.type === "providers.state", "providers.list#1");

  // Store synthetic OpenAI key via OS DPAPI CredentialService and assign roles
  b1.ws.send(JSON.stringify({ type: "providers.credential.set", providerId: "openai", apiKey: "sk-aelvo-e2e-9f8e7d6c5b4a3210fedcba9876543210" }));
  const credSetRes = await b1.waitFor((m) => m.type === "providers.state", "providers.credential.set");

  b1.ws.send(JSON.stringify({ type: "roles.set", role: "primary", providerId: "openai", modelId: "gpt-4o" }));
  await b1.waitFor((m) => m.type === "providers.state", "roles.set:primary");

  b1.ws.send(JSON.stringify({ type: "roles.set", role: "voice", providerId: "google", modelId: "models/gemini-2.5-flash-native-audio-latest" }));
  await b1.waitFor((m) => m.type === "providers.state", "roles.set:voice");

  // Initialize native worker on-demand & enumerate real audio devices
  b1.ws.send(JSON.stringify({ type: "native.ensure" }));
  const nativeRes = await b1.waitFor((m) => m.type === "native.state", "native.ensure");

  b1.ws.send(JSON.stringify({ type: "voice.devices" }));
  const devRes = await b1.waitFor((m) => m.type === "voice.devices", "voice.devices");

  b1.clearQueue("state");
  b1.ws.send(JSON.stringify({ type: "state.get" }));
  const state1 = await b1.waitFor((m) => m.type === "state", "state.get");

  report.firstLaunch = {
    providerCount: plist1.providers.length,
    openaiConfiguredInStore: credSetRes.providers.find((p) => p.providerId === "openai")?.credentialConfigured === true,
    nativeWorkerState: nativeRes.state,
    nativeWorkerVerified: nativeRes.capabilities?.nativeWorkerVerified === true,
    audioInputsCount: devRes.devices?.inputs?.length ?? 0,
    audioOutputsCount: devRes.devices?.outputs?.length ?? 0,
    readiness: state1.runtime?.readiness,
  };

  b1.ws.close();
  spawnSync("taskkill", ["/F", "/T", "/PID", String(shell1.pid)], { encoding: "utf8" });
  try { spawnSync("taskkill", ["/F", "/PID", String(info1.pid)], { encoding: "utf8" }); } catch {}
  shell1 = null;
  await new Promise((r) => setTimeout(r, 1500));

  // Verify intelligence-config.json contains zero secrets
  const rawCfg = readFileSync(join(dataDir, "intelligence-config.json"), "utf8");
  report.zeroSecretsInConfigFile = !rawCfg.includes("sk-aelvo-e2e-9f8e7d6c5b4a3210fedcba9876543210");

  // Launch 2: Verify persistence across complete desktop restart
  shell2 = spawn(exePath, [], { env, stdio: "ignore", detached: false });
  const info2 = await waitForRuntime(infoPath, info1.pid);
  const tok2 = readFileSync(tokenPath, "utf8").trim();
  const b2 = await connectBridge(info2.url, tok2);

  b2.ws.send(JSON.stringify({ type: "providers.list" }));
  const plist2 = await b2.waitFor((m) => m.type === "providers.state", "providers.list#2");

  report.afterRestart = {
    activeProviderId: plist2.activeProviderId,
    primaryRole: plist2.roles?.primary,
    voiceRole: plist2.roles?.voice,
    openaiStillConfigured: plist2.providers.find((p) => p.providerId === "openai")?.credentialConfigured === true,
  };

  // Clean up test credential
  b2.ws.send(JSON.stringify({ type: "providers.credential.delete", providerId: "openai" }));
  await b2.waitFor((m) => m.type === "providers.state", "providers.credential.delete");
  b2.ws.close();
  spawnSync("taskkill", ["/F", "/T", "/PID", String(shell2.pid)], { encoding: "utf8" });
  try { spawnSync("taskkill", ["/F", "/PID", String(info2.pid)], { encoding: "utf8" }); } catch {}
  shell2 = null;
} finally {
  if (shell1) spawnSync("taskkill", ["/F", "/T", "/PID", String(shell1.pid)], { encoding: "utf8" });
  if (shell2) spawnSync("taskkill", ["/F", "/T", "/PID", String(shell2.pid)], { encoding: "utf8" });
  await new Promise((r) => setTimeout(r, 1000));
  const uninst = join(installDir, "uninstall.exe");
  if (existsSync(uninst)) {
    spawnSync(uninst, ["/S"], { encoding: "utf8", timeout: 120_000 });
    await new Promise((r) => setTimeout(r, 1500));
  }
  try {
    rmSync(installDir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  } catch {}
}

console.log(JSON.stringify(report, null, 2));

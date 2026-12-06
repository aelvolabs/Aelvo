import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { request } from "node:http";
import { performance } from "node:perf_hooks";

const root = resolve(new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const installer = join(root, "src-tauri", "target", "release", "bundle", "nsis", "AELVO_3.0.0_x64-setup.exe");
if (!existsSync(installer)) throw new Error(`Missing installer: ${installer}`);

const nonce = `${Date.now()}`;
const installDir = join(tmpdir(), `aelvo-prof-inst-${nonce}`);
const dataDir = join(tmpdir(), `aelvo-prof-data-${nonce}`);
mkdirSync(installDir, { recursive: true });
mkdirSync(dataDir, { recursive: true });

function httpGet(url) {
  return new Promise((resolvePromise, reject) => {
    const req = request(url, { timeout: 3000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (body += c));
      res.on("end", () => resolvePromise({ status: res.statusCode, body }));
    });
    req.on("error", reject);
    req.on("timeout", () => reject(new Error("timeout")));
    req.end();
  });
}

function getProcessTree(rootPid) {
  const ps = `
$procs = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize,PrivatePageCount
$byParent = @{}
foreach ($p in $procs) {
  $pp = [int]$p.ParentProcessId
  if (-not $byParent.ContainsKey($pp)) { $byParent[$pp] = @() }
  $byParent[$pp] += $p
}
$seen = New-Object 'System.Collections.Generic.HashSet[int]'
$queue = New-Object 'System.Collections.Generic.Queue[int]'
$queue.Enqueue(${rootPid})
$tree = @()
while ($queue.Count -gt 0) {
  $cur = $queue.Dequeue()
  if (-not $seen.Add($cur)) { continue }
  $match = $procs | Where-Object { [int]$_.ProcessId -eq $cur }
  if ($match) { $tree += $match }
  if ($byParent.ContainsKey($cur)) {
    foreach ($ch in $byParent[$cur]) { $queue.Enqueue([int]$ch.ProcessId) }
  }
}
$tree | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize,PrivatePageCount | ConvertTo-Json -Compress
`;
  const out = spawnSync("powershell", ["-NoProfile", "-Command", ps], { encoding: "utf8" });
  if (out.status !== 0 || !out.stdout.trim()) return [];
  const parsed = JSON.parse(out.stdout.trim());
  return Array.isArray(parsed) ? parsed : [parsed];
}

async function waitForRuntimeInfo(infoPath, excludePid = null, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(infoPath)) {
      try {
        const info = JSON.parse(readFileSync(infoPath, "utf8"));
        if (info?.url && info?.pid && info.pid !== excludePid) {
          const httpUrl = info.url.replace(/^ws:/, "http:") + "/healthz";
          const h = await httpGet(httpUrl);
          if (h.status === 200) return { info, health: JSON.parse(h.body) };
        }
      } catch {
        // retry
      }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("Timed out waiting for packaged runtime");
}

const report = {
  schema: "aelvo-m17-desktop-profile-recovery/1",
  measuredAt: new Date().toISOString(),
  installerBytes: statSync(installer).size,
  installDir,
  dataDir,
};

try {
  const inst = spawnSync(installer, ["/S", `/D=${installDir}`], { encoding: "utf8", timeout: 180_000 });
  if (inst.status !== 0) throw new Error(`Install failed: ${inst.stderr}`);
  const exe = readdirSync(installDir).find((n) => n.toLowerCase().endsWith(".exe") && !n.toLowerCase().includes("uninstall"));
  const exePath = join(installDir, exe);
  const env = { ...process.env, AELVO_DATA_DIR: dataDir, AELVO_WORKSPACE: join(dataDir, "workspace") };
  const infoPath = join(dataDir, "runtime-info.json");

  const t0 = performance.now();
  const shell = spawn(exePath, [], { env, stdio: "ignore", detached: false });
  const ready = await waitForRuntimeInfo(infoPath);
  const startupToHealthMs = Number((performance.now() - t0).toFixed(1));

  // Wait 2.5s for WebView2 to settle
  await new Promise((r) => setTimeout(r, 2500));
  const tree = getProcessTree(shell.pid);
  const totals = tree.reduce(
    (acc, p) => {
      acc.workingSetBytes += Number(p.WorkingSetSize || 0);
      acc.privateBytes += Number(p.PrivatePageCount || 0);
      return acc;
    },
    { workingSetBytes: 0, privateBytes: 0 },
  );

  report.startupToHealthMs = startupToHealthMs;
  report.initialProcessTree = {
    shellPid: shell.pid,
    backendPid: ready.info.pid,
    processCount: tree.length,
    totalWorkingSetMb: Number((totals.workingSetBytes / (1024 * 1024)).toFixed(2)),
    totalPrivateMb: Number((totals.privateBytes / (1024 * 1024)).toFixed(2)),
    processes: tree.map((p) => ({
      pid: p.ProcessId,
      parentPid: p.ParentProcessId,
      name: p.Name,
      workingSetMb: Number((Number(p.WorkingSetSize || 0) / (1024 * 1024)).toFixed(2)),
      privateMb: Number((Number(p.PrivatePageCount || 0) / (1024 * 1024)).toFixed(2)),
    })),
  };

  // Same-data-dir single-instance check
  const second = spawnSync(exePath, [], { env, encoding: "utf8", timeout: 15_000 });
  report.sameDataDirSecondLaunch = {
    exitedCleanly: second.status === 0,
    exitCode: second.status,
    firstShellStillAlive: getProcessTree(shell.pid).some((p) => Number(p.ProcessId) === shell.pid),
  };

  // Controlled backend crash check + Forced Tauri termination -> verify Windows Job Object kills owned backend
  const backendPid = ready.info.pid;
  spawnSync("taskkill", ["/F", "/PID", String(shell.pid)], { encoding: "utf8" });
  await new Promise((r) => setTimeout(r, 1500));
  const survivingShell = getProcessTree(shell.pid);
  const survivingBackend = getProcessTree(backendPid);
  report.forcedTauriTermination = {
    killedShellPid: shell.pid,
    ownedBackendPid: backendPid,
    survivingShellCount: survivingShell.length,
    survivingBackendCount: survivingBackend.length,
    jobObjectCleanupVerified: survivingShell.length === 0 && survivingBackend.length === 0,
  };
} finally {
  const uninst = join(installDir, "uninstall.exe");
  if (existsSync(uninst)) {
    spawnSync(uninst, ["/S"], { encoding: "utf8", timeout: 120_000 });
    await new Promise((r) => setTimeout(r, 1500));
  }
  try {
    rmSync(installDir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    // ignore cleanup lock
  }
}

console.log(JSON.stringify(report, null, 2));

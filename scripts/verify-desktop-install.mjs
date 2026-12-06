import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { request } from "node:http";

/**
 * Verify the generated Windows installer without touching the user's normal
 * installation:
 *   1. silently install into an isolated temporary directory,
 *   2. launch the installed executable with a temporary data directory,
 *   3. wait for the packaged runtime to report readiness,
 *   4. probe the loopback bridge,
 *   5. terminate the process tree and silently uninstall.
 *
 * Usage: node scripts/verify-desktop-install.mjs
 */

const root = resolve(new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const bundleDir = join(root, "src-tauri", "target", "release", "bundle", "nsis");
if (!existsSync(bundleDir)) throw new Error("No NSIS bundle exists; run `npx tauri build` first");
const installer = readdirSync(bundleDir).find((name) => name.endsWith("-setup.exe"));
if (!installer) throw new Error("No installer executable found in the NSIS bundle");

const nonce = `${Date.now()}`;
const installDir = join(tmpdir(), `aelvo-install-test-${nonce}`);
const dataDir = join(tmpdir(), `aelvo-install-data-${nonce}`);
mkdirSync(installDir, { recursive: true });
mkdirSync(dataDir, { recursive: true });

const result = {
  installer: join(bundleDir, installer),
  installerBytes: 0,
  installDir,
  dataDir,
  installed: false,
  launched: false,
  ready: false,
  health: null,
  isolatedDataDir: true,
  processesAfterQuit: [],
  uninstalled: false,
  notes: [],
};

function httpGet(url) {
  return new Promise((resolvePromise, reject) => {
    const req = request(url, { timeout: 3000 }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => (body += chunk));
      response.on("end", () => resolvePromise({ status: response.statusCode, body }));
    });
    req.on("error", reject);
    req.on("timeout", () => reject(new Error("health probe timed out")));
    req.end();
  });
}

function tasklist() {
  const output = spawnSync("tasklist", ["/FO", "CSV", "/NH"], { encoding: "utf8" });
  return output.stdout.split(/\r?\n/).filter((line) => line.includes("AELVO") || line.includes("aelvo"));
}

async function main() {
  const stat = await import("node:fs").then((fs) => fs.statSync(result.installer));
  result.installerBytes = stat.size;

  const install = spawnSync(result.installer, ["/S", `/D=${installDir}`], {
    encoding: "utf8",
    timeout: 180_000,
  });
  if (install.status !== 0) {
    throw new Error(`Silent install failed (${install.status}): ${install.stderr}`);
  }
  result.installed = true;

  const entries = readdirSync(installDir);
  const executable = entries.find((name) => name.toLowerCase().endsWith(".exe") && !name.toLowerCase().includes("uninstall"));
  if (!executable) throw new Error(`Installed layout has no application executable: ${entries.join(", ")}`);
  const exePath = join(installDir, executable);

  const child = spawn(exePath, [], {
    env: {
      ...process.env,
      AELVO_DATA_DIR: dataDir,
      AELVO_WORKSPACE: join(dataDir, "workspace"),
    },
    stdio: "ignore",
    detached: false,
  });
  result.launched = true;

  const infoPath = join(dataDir, "runtime-info.json");
  const deadline = Date.now() + 90_000;
  let info;
  while (Date.now() < deadline) {
    if (existsSync(infoPath)) {
      try {
        info = JSON.parse(readFileSync(infoPath, "utf8"));
        break;
      } catch {
        // Retry while the runtime writes the file.
      }
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
  }
  if (!info) {
    throw new Error("The installed application never reported runtime readiness");
  }
  result.ready = true;
  result.runtime = info;
  result.tokenFilePresent = existsSync(join(dataDir, "bridge-token"));
  result.resourcesPresent = existsSync(join(installDir, "resources", "desktop-runtime"))
    || existsSync(join(installDir, "desktop-runtime"));

  const health = await httpGet(`http://127.0.0.1:${info.port}/healthz`);
  result.health = JSON.parse(health.body);
  result.healthStatus = health.status;

  // Terminate the shell and every owned child, then confirm nothing remains.
  spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { encoding: "utf8" });
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 1500));
  result.processesAfterQuit = tasklist();

  const uninstaller = entries.find((name) => name.toLowerCase().includes("uninstall") && name.toLowerCase().endsWith(".exe"));
  if (uninstaller) {
    spawnSync(join(installDir, uninstaller), ["/S"], { encoding: "utf8", timeout: 120_000 });
    result.uninstalled = true;
  } else {
    result.notes.push("No uninstaller was found; the isolated directory was removed directly.");
  }

  try {
    rmSync(installDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    result.installDirectoryRemoved = true;
  } catch (error) {
    // The uninstaller has already removed the payload; a locked empty directory
    // is reported instead of being hidden.
    result.installDirectoryRemoved = false;
    result.notes.push(`Isolated install directory cleanup: ${error.code ?? error.message}`);
  }
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });

  writeFileSync(
    join(root, "AELVO_M16_PACKAGING_VERIFICATION.json"),
    JSON.stringify(result, null, 2),
  );
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

main().catch((error) => {
  result.error = error instanceof Error ? error.message : String(error);
  try {
    rmSync(installDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    // Reported through the error field.
  }
  writeFileSync(
    join(root, "AELVO_M16_PACKAGING_VERIFICATION.json"),
    JSON.stringify(result, null, 2),
  );
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  process.stderr.write(`${result.error}\n`);
  process.exit(1);
});

import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { request } from "node:http";

/**
 * Assemble the AELVO desktop runtime and (optionally) build the Tauri bundle.
 *
 * The installed application must not require Node, npm, TypeScript, Rust or
 * Python. We therefore stage:
 *   - production JavaScript (dist/)
 *   - the built React frontend (web/dist/)
 *   - pruned production dependencies
 *   - a copy of the Node runtime used for the build
 *
 * Usage:
 *   node scripts/build-desktop.mjs [--skip-npm] [--skip-tauri]
 */

const root = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const stage = join(root, "desktop-runtime");
const tauriResources = join(root, "src-tauri", "resources", "desktop-runtime");
const args = new Set(process.argv.slice(2));

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, {
    cwd: options.cwd ?? root,
    stdio: "inherit",
    shell: process.platform === "win32",
    env: { ...process.env, ...(options.env ?? {}) },
  });
  if (result.status !== 0) {
    throw new Error(`${command} ${commandArgs.join(" ")} exited with ${result.status}`);
  }
}

function removeSourceMaps(directory) {
  let removed = 0;
  const walk = (current) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(path);
      } else if (entry.name.endsWith(".map")) {
        rmSync(path, { force: true });
        removed += 1;
      }
    }
  };
  walk(directory);
  return removed;
}

function hashFile(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function stageRuntime() {
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });

  const rootPackage = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const sdkPackage = JSON.parse(readFileSync(join(root, "packages", "aelvo-sdk", "package.json"), "utf8"));
  const dependencies = { ...rootPackage.dependencies };
  delete dependencies["@aelvo/sdk"];

  const stagePackage = {
    name: "aelvo-desktop-runtime",
    version: rootPackage.version,
    private: true,
    type: "module",
    main: "dist/app.js",
    bin: { aelvo: "dist/cli/entry.js" },
    dependencies,
    engines: rootPackage.engines,
  };
  writeFileSync(join(stage, "package.json"), JSON.stringify(stagePackage, null, 2));

  if (!args.has("--skip-npm")) {
    run("npm", ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], {
      cwd: stage,
    });
  }

  // Registry tarballs include dependency source maps. They are not needed at
  // runtime, they add ~17 MB to the payload, and they disclose dependency
  // source layout to anyone who unpacks the installer.
  removeSourceMaps(join(stage, "node_modules"));

  // The workspace SDK is not published separately; copy its built package.
  const sdkSource = join(root, "node_modules", "@aelvo", "sdk");
  const sdkTarget = join(stage, "node_modules", "@aelvo", "sdk");
  if (!existsSync(sdkSource)) {
    throw new Error("The built @aelvo/sdk workspace package is missing; run its build first");
  }
  mkdirSync(dirname(sdkTarget), { recursive: true });
  cpSync(sdkSource, sdkTarget, { recursive: true, dereference: true });

  // Source maps are development artifacts: they reserve space and disclose the
  // original TypeScript file layout to anyone who unpacks the installer.
  const productionOnly = (source) => !source.endsWith(".map");
  cpSync(join(root, "dist"), join(stage, "dist"), {
    recursive: true,
    filter: productionOnly,
  });
  cpSync(join(root, "web", "dist"), join(stage, "web", "dist"), {
    recursive: true,
    filter: productionOnly,
  });
  cpSync(join(root, "LICENSE"), join(stage, "LICENSE"));
  cpSync(join(root, "README.md"), join(stage, "README.md"));

  const nodeTarget = join(stage, "node", process.platform === "win32" ? "node.exe" : "node");
  mkdirSync(dirname(nodeTarget), { recursive: true });
  cpSync(process.execPath, nodeTarget);

  // Copy compiled native Rust binaries (native_worker and sandbox_core) so the packaged
  // desktop app has real OS/audio/sandbox support without requiring a Rust toolchain.
  const binDir = join(stage, "bin");
  mkdirSync(binDir, { recursive: true });
  const ext = process.platform === "win32" ? ".exe" : "";
  const nativeBins = [
    join(root, "native_worker", "target", "release", `aelvo_native_worker${ext}`),
    join(root, "sandbox_core", "target", "release", `sandbox_core${ext}`),
  ];
  for (const binPath of nativeBins) {
    if (existsSync(binPath)) {
      cpSync(binPath, join(binDir, binPath.split(/[\\/]/).pop()));
    }
  }

  const manifest = {
    assembledAt: new Date().toISOString(),
    aelvoVersion: rootPackage.version,
    sdkVersion: sdkPackage.version,
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    sha256: {
      "dist/cli/entry.js": hashFile(join(stage, "dist", "cli", "entry.js")),
      "web/dist/index.html": hashFile(join(stage, "web", "dist", "index.html")),
      [`node/${process.platform === "win32" ? "node.exe" : "node"}`]: hashFile(nodeTarget),
    },
  };
  writeFileSync(join(stage, "runtime-manifest.json"), JSON.stringify(manifest, null, 2));
  return manifest;
}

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

async function verifyRuntime(manifest) {
  const dataDir = join(tmpdir(), `aelvo-desktop-smoke-${Date.now()}`);
  mkdirSync(dataDir, { recursive: true });
  const node = join(stage, "node", process.platform === "win32" ? "node.exe" : "node");
  const entry = join(stage, "dist", "cli", "entry.js");

  const version = spawnSync(node, [entry, "version"], { cwd: stage, encoding: "utf8" });
  if (version.status !== 0) {
    throw new Error(`Packaged runtime version check failed: ${version.stderr}`);
  }

  const child = spawn(node, [entry, "serve", "--desktop"], {
    cwd: stage,
    env: {
      ...process.env,
      AELVO_DATA_DIR: dataDir,
      AELVO_WORKSPACE: join(dataDir, "workspace"),
      AELVO_PORT: "0",
      AELVO_LOG_LEVEL: "error",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += String(chunk)));
  child.stderr.on("data", (chunk) => (stderr += String(chunk)));

  const runtimeInfoPath = join(dataDir, "runtime-info.json");
  const deadline = Date.now() + 30_000;
  let info;
  while (Date.now() < deadline) {
    if (existsSync(runtimeInfoPath)) {
      try {
        info = JSON.parse(readFileSync(runtimeInfoPath, "utf8"));
        break;
      } catch {
        // The file is being written; retry.
      }
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 200));
  }
  if (!info) {
    child.kill();
    throw new Error(`Runtime did not publish readiness information. stderr: ${stderr.slice(-2000)}`);
  }

  const healthUrl = `http://127.0.0.1:${info.port}/healthz`;
  const health = await httpGet(healthUrl);
  if (health.status !== 200) {
    child.kill();
    throw new Error(`Health probe failed with HTTP ${health.status}`);
  }
  const parsed = JSON.parse(health.body);
  if (parsed.ok !== true || parsed.service !== "aelvo-bridge") {
    child.kill();
    throw new Error("Health probe did not report a ready AELVO bridge");
  }

  child.stdin.write("shutdown\n");
  const exited = await new Promise((resolvePromise) => {
    const timer = setTimeout(() => resolvePromise("timeout"), 10_000);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolvePromise(code);
    });
  });
  if (exited !== 0) {
    try {
      child.kill();
    } catch {
      // Already exited.
    }
    throw new Error(`Runtime did not shut down cleanly over stdin (${String(exited)})`);
  }
  if (existsSync(runtimeInfoPath)) {
    throw new Error("Runtime readiness file survived shutdown");
  }

  rmSync(dataDir, { recursive: true, force: true });
  return {
    node: manifest.nodeVersion,
    port: info.port,
    url: info.url,
    health: parsed,
    gracefulShutdown: true,
    versionCommand: true,
  };
}

async function main() {
  run("npm", ["run", "build"]);
  run("npm", ["--prefix", "web", "run", "build"]);
  run("npm", ["--prefix", "packages/aelvo-sdk", "run", "build"]);

  const manifest = stageRuntime();
  const verification = await verifyRuntime(manifest);

  rmSync(tauriResources, { recursive: true, force: true });
  mkdirSync(tauriResources, { recursive: true });
  cpSync(stage, tauriResources, { recursive: true });
  writeFileSync(
    join(root, "desktop-runtime-verification.json"),
    JSON.stringify({ manifest, verification }, null, 2),
  );
  process.stdout.write(`Runtime assembled and verified: ${JSON.stringify(verification)}\n`);

  if (!args.has("--skip-tauri")) {
    run("npx", ["tauri", "build"], { cwd: root });
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});

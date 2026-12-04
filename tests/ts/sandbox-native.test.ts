import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AelvoApplication } from "../../src/app.js";
import { silentLogger } from "../../src/observability/logger.js";
import { MockGateway } from "../../src/intelligence/providers/mock/gateway.js";
import {
  buildSafeSandboxEnv,
  SANDBOX_MAX_PAYLOAD_BYTES,
  SANDBOX_PROTOCOL_VERSION,
  SandboxBridge,
  SandboxRequestSchema,
  SandboxResponseSchema,
} from "../../src/security/sandbox/index.js";
import { runDiagnostics } from "../../src/runtime/diagnostics.js";
import { AelvoError } from "../../src/shared/errors/index.js";
import { testConfig } from "./helpers.js";

const REPO_ROOT = process.cwd();
const NATIVE_EXE =
  process.platform === "win32"
    ? join(REPO_ROOT, "sandbox_core", "target", "release", "sandbox_core.exe")
    : join(REPO_ROOT, "sandbox_core", "target", "release", "sandbox_core");
const HAS_NATIVE_BINARY = existsSync(NATIVE_EXE);

describe("Module 03B — Deterministic SandboxBridge, Protocol & Governance Boundaries", () => {
  it("strips credentials from child sandbox environment while preserving safe system keys", () => {
    const env = buildSafeSandboxEnv({
      PATH: process.env["PATH"] ?? "/usr/bin",
      SYSTEMROOT: "C:\\Windows",
      TEMP: "C:\\Temp",
      GEMINI_API_KEY: "AIzaSySecretKeyNeverLeak1234567890",
      GOOGLE_API_KEY: "AIzaSySecretGoogleNeverLeak12345678",
      AELVO_BRIDGE_TOKEN: "secret-bridge-token",
      OPENAI_API_KEY: "sk-proj-secret",
      CUSTOM_PASSWORD: "password123",
    });
    expect(env["GEMINI_API_KEY"]).toBeUndefined();
    expect(env["GOOGLE_API_KEY"]).toBeUndefined();
    expect(env["AELVO_BRIDGE_TOKEN"]).toBeUndefined();
    expect(env["OPENAI_API_KEY"]).toBeUndefined();
    expect(env["CUSTOM_PASSWORD"]).toBeUndefined();
    expect(env["PATH"]).toBeDefined();
  });

  it("reports UNAVAILABLE / DISABLED_BY_POLICY and fails closed when native binary is absent", async () => {
    const missingRoot = mkdtempSync(join(tmpdir(), "aelvo-sbx-missing-"));
    try {
      const bridge = new SandboxBridge(missingRoot);
      const st = bridge.status();
      expect(st.available).toBe(false);
      expect(st.verified).toBe(false);
      expect(st.readiness).toBe("UNAVAILABLE");
      expect(() => bridge.assertAvailable()).toThrowError(AelvoError);

      const probe = await bridge.probe();
      expect(probe.available).toBe(false);
      expect(probe.readiness).toBe("UNAVAILABLE");

      await expect(
        bridge.dispatch({
          action: "read_file",
          workspace_root: missingRoot,
          params: { path: "a.txt" },
        }),
      ).rejects.toMatchObject({ code: "SANDBOX_UNAVAILABLE" });
    } finally {
      rmSync(missingRoot, { recursive: true, force: true });
    }
  });

  it("rejects emergency stop, aborted signal, and oversized payloads before spawning native binary", async () => {
    const root = mkdtempSync(join(tmpdir(), "aelvo-sbx-precheck-"));
    try {
      const bridge = new SandboxBridge(REPO_ROOT);

      await expect(
        bridge.dispatch(
          { action: "probe", workspace_root: root },
          { isEmergencyStopActive: () => true },
        ),
      ).rejects.toMatchObject({ code: "EMERGENCY_STOP" });

      const ac = new AbortController();
      ac.abort();
      await expect(
        bridge.dispatch({ action: "probe", workspace_root: root }, { signal: ac.signal }),
      ).rejects.toMatchObject({ code: "EXECUTION_ABORTED" });

      if (HAS_NATIVE_BINARY) {
        const huge = "x".repeat(SANDBOX_MAX_PAYLOAD_BYTES + 1024);
        await expect(
          bridge.dispatch({
            action: "write_atomic",
            workspace_root: root,
            write_mode: true,
            params: { path: "huge.txt", content: huge },
          }),
        ).rejects.toMatchObject({ code: "TOOL_INPUT_INVALID" });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("denies execute_process by default (allowProcessExec=false) and requires explicit approval + binary even when enabled", async () => {
    const root = mkdtempSync(join(tmpdir(), "aelvo-proc-gov-"));
    const workspace = join(root, "workspace");
    const dataDir = join(root, "data");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    // 1. Default config: allowProcessExec=false -> TOOL_DENIED
    const appDefault = await AelvoApplication.create({
      config: testConfig(workspace, dataDir),
      logger: silentLogger,
      gateway: new MockGateway([
        { kind: "calls", calls: [{ name: "execute_process", args: { executable: "whoami", args: [] } }] },
        { kind: "text", text: "denied" },
      ]),
      packageRoot: root,
    });
    try {
      const res = await appDefault.startRun("Run whoami");
      expect(res.status).toBe("completed");
      const denials = appDefault.audit.query({ runId: res.runId, decision: "deny" });
      expect(denials.some((d) => d.action === "execute_process")).toBe(true);
    } finally {
      appDefault.close();
    }

    // 2. allowProcessExec=true + missing binary -> requires approval first, then fails closed with SANDBOX_UNAVAILABLE
    const cfgEnabled = testConfig(workspace, join(root, "data2"));
    cfgEnabled.tools.allowProcessExec = true;
    const appEnabled = await AelvoApplication.create({
      config: cfgEnabled,
      logger: silentLogger,
      gateway: new MockGateway([
        { kind: "calls", calls: [{ name: "execute_process", args: { executable: "whoami", args: [] } }] },
        { kind: "text", text: "sandbox unavailable" },
      ]),
      packageRoot: root, // no binary present under root
    });
    try {
      const paused = await appEnabled.startRun("Run whoami");
      expect(paused.status).toBe("waiting_for_approval");
      expect(paused.approval?.capability).toBe("process.exec");

      const finished = await appEnabled.resolveApproval(paused.approval!.id, true, "user");
      expect(finished.status).toBe("completed");
      const failed = appEnabled.audit.query({ runId: paused.runId, decision: "failed" });
      expect(failed.some((e) => e.action === "execute_process" && (e.decisionReason ?? "").includes("not built"))).toBe(true);

      // Diagnostics reports fail when allowProcessExec=true but binary absent
      const diags = await runDiagnostics(appEnabled);
      const sbxDiag = diags.find((d) => d.name === "sandbox");
      expect(sbxDiag?.status).toBe("fail");
    } finally {
      appEnabled.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("validates SandboxRequestSchema and SandboxResponseSchema contracts strictly", () => {
    const validReq = SandboxRequestSchema.safeParse({
      protocol_version: 1,
      request_id: "sbxreq_1",
      execution_id: "sbxexec_1",
      action: "execute_process",
      workspace_root: REPO_ROOT,
      limits: { cpu_time_seconds: 10, memory_bytes: 16 * 1024 * 1024, max_processes: 5, max_handles: 500, max_output_bytes: 65536 },
      params: { executable: "whoami", args: [] },
    });
    expect(validReq.success).toBe(true);

    // Reject unknown protocol version, excessive memory limits, and empty action
    expect(SandboxRequestSchema.safeParse({
      protocol_version: 2,
      request_id: "r1",
      execution_id: "e1",
      action: "probe",
      workspace_root: REPO_ROOT,
    }).success).toBe(false);
    expect(SandboxRequestSchema.safeParse({
      protocol_version: 1,
      request_id: "r1",
      execution_id: "e1",
      action: "probe",
      workspace_root: REPO_ROOT,
      limits: { memory_bytes: 100 * 1024 * 1024 * 1024 },
    }).success).toBe(false);

    // Response schema parses honest enforcement metadata cleanly
    const validResp = SandboxResponseSchema.safeParse({
      protocol_version: 1,
      request_id: "sbxreq_1",
      execution_id: "sbxexec_1",
      status: "denied",
      error_code: "POLICY_DENIED",
      data: null,
      logs: "Shell interpreter blocked",
      audit: { events: [] },
      enforcement: {
        platform: "windows",
        arch: "x86_64",
        filesystem_mediated: false,
        handle_validated: false,
        process_supervised: false,
        supervision_mechanism: "none",
        arbitrary_fs_isolated: false,
        arbitrary_network_isolated: false,
        duration_ms: 1,
      },
      success: false,
    });
    expect(validResp.success).toBe(true);
    expect(SandboxResponseSchema.safeParse({ status: "success" }).success).toBe(false);
  });

  it("validates execute_process schema strictly and reports emergency stop native abort count", async () => {
    const root = mkdtempSync(join(tmpdir(), "aelvo-proc-schema-"));
    const workspace = join(root, "workspace");
    const dataDir = join(root, "data");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const cfg = testConfig(workspace, dataDir);
    cfg.tools.allowProcessExec = true;
    const app = await AelvoApplication.create({
      config: cfg,
      logger: silentLogger,
      gateway: new MockGateway([]),
      packageRoot: root,
    });
    try {
      // Malformed/unknown property rejected at Zod validation before policy/sandbox
      const badArgsRec = await app.executor.execute(
        {
          id: "c_bad",
          name: "execute_process",
          arguments: { executable: "whoami", shellEscape: true },
        },
        { runId: "r_bad", sessionId: "s_bad", signal: new AbortController().signal, userInitiated: false },
      );
      expect(badArgsRec.status).toBe("failed");
      expect(badArgsRec.error?.code).toBe("TOOL_INPUT_INVALID");

      // Cwd traversal rejected before execution
      app.policy.grantPermission(
        { capabilities: ["process.exec"], tools: ["execute_process"], allowDestructive: true, reason: "test grant" },
        "user",
      );
      const traversalRec = await app.executor.execute(
        {
          id: "c_trav",
          name: "execute_process",
          arguments: { executable: "whoami", cwd: "../../Windows/System32" },
        },
        { runId: "r_trav", sessionId: "s_trav", signal: new AbortController().signal, userInitiated: false },
      );
      expect(traversalRec.status).toBe("failed");

      // Emergency stop receipt exposes abortedNativeProcesses count cleanly
      const stopReceipt = app.activateEmergencyStop("user", "test emergency integration");
      expect(stopReceipt.abortedNativeProcesses).toBe(0);
      expect(stopReceipt.active).toBe(true);
    } finally {
      app.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe.runIf(HAS_NATIVE_BINARY)("Module 03B — Real Compiled Rust sandbox_core Native Verification", () => {
  it("passes live native protocol probe and reports honest capability & isolation bounds", async () => {
    const bridge = new SandboxBridge(REPO_ROOT);
    const preStatus = bridge.status();
    expect(preStatus.available).toBe(true);
    expect(preStatus.sha256).toMatch(/^[a-f0-9]{64}$/);

    const probe = await bridge.probe(REPO_ROOT);
    expect(probe.available).toBe(true);
    expect(probe.verified).toBe(true);
    expect(probe.readiness).toBe("AVAILABLE_AND_VERIFIED");
    expect(probe.protocolVersion).toBe(SANDBOX_PROTOCOL_VERSION);
    expect(probe.capabilities?.filesystem_mediation).toBe(true);
    expect(probe.capabilities?.process_supervision).toBe(true);
    expect(probe.capabilities?.arbitrary_subproc_fs_isolation).toBe(false);
    expect(probe.capabilities?.arbitrary_subproc_network_isolation).toBe(false);
    expect(bridge.status().readiness).toBe("AVAILABLE_AND_VERIFIED");
  });

  it("rejects unsupported protocol version, unsupported action, and empty IDs natively", async () => {
    const { spawnSync } = await import("node:child_process");
    const badProto = spawnSync(NATIVE_EXE, [], {
      input: JSON.stringify({
        protocol_version: 99,
        request_id: "r1",
        execution_id: "e1",
        action: "probe",
        workspace_root: REPO_ROOT,
      }),
      encoding: "utf8",
      windowsHide: true,
    });
    const badProtoJson = JSON.parse(badProto.stdout.trim()) as Record<string, unknown>;
    expect(badProtoJson["success"]).toBe(false);
    expect(badProtoJson["error_code"]).toBe("UNSUPPORTED_PROTOCOL_VERSION");

    const bridge = new SandboxBridge(REPO_ROOT);
    await expect(
      bridge.dispatch({
        action: "bash_exec",
        workspace_root: REPO_ROOT,
        params: { command: "echo hi" },
      }),
    ).rejects.toMatchObject({ code: "TOOL_DENIED" });
  });

  it("mediates real filesystem reads/writes/edits/deletes cleanly and blocks escapes, junctions, hard links, ADS, reserved names, and secrets", async () => {
    const root = mkdtempSync(join(tmpdir(), "aelvo-native-fs-"));
    const workspace = join(root, "workspace");
    const outside = join(root, "outside");
    const dataDir = join(root, "data");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const outsideSecret = join(outside, "secret.txt");
    writeFileSync(outsideSecret, "TOP_SECRET", "utf8");
    const insideOrig = join(workspace, "orig.txt");
    writeFileSync(insideOrig, "ORIG", "utf8");

    const bridge = new SandboxBridge(REPO_ROOT);
    const stateDir = join(dataDir, "sandbox-state");

    try {
      // Authorized atomic write + handle-verified read + edit + delete (with zero .aelvo_* workspace pollution)
      await bridge.dispatch({
        action: "write_atomic",
        workspace_root: workspace,
        state_dir: stateDir,
        write_mode: true,
        params: { path: "notes/hello.txt", content: "hello-native", overwrite: true },
      });
      expect(existsSync(join(workspace, ".aelvo_checkpoints"))).toBe(false);
      expect(existsSync(join(workspace, ".aelvo_inode_whitelist"))).toBe(false);
      expect(existsSync(join(workspace, "sandbox_audit.jsonl"))).toBe(false);

      const readResp = await bridge.dispatch({
        action: "read_file",
        workspace_root: workspace,
        state_dir: stateDir,
        params: { path: "notes/hello.txt" },
      });
      expect((readResp.data as Record<string, unknown>)["content"]).toBe("hello-native");
      expect(readResp.enforcement.filesystem_mediated).toBe(true);
      expect(readResp.enforcement.handle_validated).toBe(true);

      // Traversal & outside path blocked natively
      await expect(
        bridge.dispatch({ action: "read_file", workspace_root: workspace, state_dir: stateDir, params: { path: "../outside/secret.txt" } }),
      ).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });

      // Junction/symlink escape (including nonexistent child) blocked natively
      const linkDir = join(workspace, "escape-link");
      symlinkSync(outside, linkDir, process.platform === "win32" ? "junction" : "dir");
      await expect(
        bridge.dispatch({ action: "read_file", workspace_root: workspace, state_dir: stateDir, params: { path: "escape-link/secret.txt" } }),
      ).rejects.toThrowError(AelvoError);
      await expect(
        bridge.dispatch({ action: "write_atomic", workspace_root: workspace, state_dir: stateDir, write_mode: true, params: { path: "escape-link/new.txt", content: "x" } }),
      ).rejects.toThrowError(AelvoError);

      // Hard link inside workspace rejected natively
      linkSync(insideOrig, join(workspace, "hardlinked.txt"));
      await expect(
        bridge.dispatch({ action: "read_file", workspace_root: workspace, state_dir: stateDir, params: { path: "hardlinked.txt" } }),
      ).rejects.toMatchObject({ code: "PATH_INVALID" });

      // Protected files & Windows ADS/reserved names rejected natively
      for (const secretPath of [".env", "bridge-token", "id_rsa", "aelvo.db"]) {
        await expect(
          bridge.dispatch({ action: "read_file", workspace_root: workspace, state_dir: stateDir, params: { path: secretPath } }),
        ).rejects.toMatchObject({ code: "PATH_PROTECTED" });
      }
      if (process.platform === "win32") {
        for (const winBad of ["notes/hello.txt:stream", "CON", "nul.txt"]) {
          await expect(
            bridge.dispatch({ action: "read_file", workspace_root: workspace, state_dir: stateDir, params: { path: winBad } }),
          ).rejects.toThrowError(AelvoError);
        }
      }

      // Full pipeline through AelvoApplication uses native sandbox mediation cleanly
      const app = await AelvoApplication.create({
        config: testConfig(workspace, dataDir),
        logger: silentLogger,
        gateway: new MockGateway([
          { kind: "calls", calls: [{ name: "read_file", args: { path: "notes/hello.txt" } }] },
          { kind: "text", text: "ok" },
        ]),
        packageRoot: REPO_ROOT,
      });
      try {
        const rec = await app.executor.execute(
          { id: "c_nat_rd", name: "read_file", arguments: { path: "notes/hello.txt" } },
          { runId: "r_nat", sessionId: "s_nat", signal: new AbortController().signal, userInitiated: false },
        );
        expect(rec.status).toBe("succeeded");
        const statDetail = rec.outcome?.evidence.find((e) => e.kind === "file_stat")?.detail;
        expect(statDetail?.["sandboxMediated"]).toBe(true);
        expect(statDetail?.["handleVerified"]).toBe(true);

        const diags = await runDiagnostics(app);
        expect(diags.find((d) => d.name === "sandbox")?.status).toBe("ok");
      } finally {
        app.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("supervises explicit processes cleanly: strips secrets, enforces output cap, enforces timeouts, and kills descendants on emergency stop", async () => {
    const root = mkdtempSync(join(tmpdir(), "aelvo-native-proc-"));
    const workspace = join(root, "workspace");
    const dataDir = join(root, "data");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const cfg = testConfig(workspace, dataDir);
    cfg.tools.allowProcessExec = true;

    const app = await AelvoApplication.create({
      config: cfg,
      logger: silentLogger,
      gateway: new MockGateway([]),
      packageRoot: REPO_ROOT,
    });

    const prevKey = process.env["GEMINI_API_KEY"];
    process.env["GEMINI_API_KEY"] = "AIzaSyTemporarySyntheticLeakCheckKey99999";

    try {
      app.policy.grantPermission(
        { capabilities: ["process.exec"], tools: ["execute_process"], allowDestructive: true, reason: "Native process test" },
        "user",
      );

      // 1. Secret env isolation check using Node executable explicitly allowed
      const ctx = { runId: "r_proc_1", sessionId: "s_proc", signal: new AbortController().signal, userInitiated: false };
      const execApproved = async (
        call: { id: string; name: string; arguments: Record<string, unknown> },
        c = ctx,
      ) => {
        const first = await app.executor.execute(call, c);
        if (first.status === "approval_required" && first.approval) {
          app.approvals.approve(first.approval.id, "user");
          return app.executor.execute(call, c, { approvalId: first.approval.id });
        }
        return first;
      };
      const envRec = await execApproved({
        id: "c_env",
        name: "execute_process",
        arguments: {
          executable: process.execPath,
          args: ["-e", "console.log(process.env.GEMINI_API_KEY || 'NO_SECRET')"],
          allowedExecutables: ["node", "node.exe", process.execPath],
        },
      });
      expect(envRec.status).toBe("succeeded");
      const envData = envRec.outcome?.data as Record<string, unknown>;
      expect(String(envData["stdout"]).trim()).toBe("NO_SECRET");
      expect((envData["enforcement"] as Record<string, unknown>)["process_supervised"]).toBe(true);

      // 2. Shell interpreter explicitly denied natively even if approved under allowProcessExec=true
      const shellRec = await execApproved({
        id: "c_shell",
        name: "execute_process",
        arguments: {
          executable: process.platform === "win32" ? "cmd.exe" : "sh",
          args: [process.platform === "win32" ? "/C" : "-c", "echo pwned"],
        },
      });
      expect(shellRec.status).toBe("denied");

      // 3. Output cap truncation check
      const floodRec = await execApproved({
        id: "c_flood",
        name: "execute_process",
        arguments: {
          executable: process.execPath,
          args: ["-e", "process.stdout.write('A'.repeat(400000))"],
          allowedExecutables: ["node", "node.exe", process.execPath],
        },
      });
      expect(floodRec.status).toBe("succeeded");
      const floodData = floodRec.outcome?.data as Record<string, unknown>;
      expect(floodData["outputTruncated"]).toBe(true);
      expect(String(floodData["stdout"])).toContain("OUTPUT TRUNCATED");

      // 4. Timeout terminates long-running process cleanly
      const timeoutRec = await execApproved({
        id: "c_timeout",
        name: "execute_process",
        arguments: {
          executable: process.execPath,
          args: ["-e", "setTimeout(() => {}, 30000)"],
          timeoutSeconds: 1,
          allowedExecutables: ["node", "node.exe", process.execPath],
        },
      });
      expect(timeoutRec.status).toBe("failed");
      expect(timeoutRec.error?.code).toBe("EXECUTION_TIMEOUT");

      // 5. Emergency stop cancels in-flight native process and terminates child + grandchild
      const grandchildPidFile = join(workspace, "grandchild.pid");
      const treeCtx = { runId: "r_tree", sessionId: "s_proc", signal: new AbortController().signal, userInitiated: false };
      const treeCall = {
        id: "c_tree",
        name: "execute_process",
        arguments: {
          executable: process.execPath,
          args: [
            "-e",
            `const { spawn } = require('node:child_process'); const fs = require('node:fs'); const ch = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 30000)'], { stdio: 'ignore' }); fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(ch.pid)); setTimeout(()=>{}, 30000);`,
          ],
          timeoutSeconds: 20,
          allowedExecutables: ["node", "node.exe", process.execPath],
        },
      };
      const preTree = await app.executor.execute(treeCall, treeCtx);
      expect(preTree.status).toBe("approval_required");
      app.approvals.approve(preTree.approval!.id, "user");
      const sleeper = app.executor.execute(treeCall, treeCtx, { approvalId: preTree.approval!.id });

      // Wait until grandchild PID file is written, then trigger EmergencyStop
      const waitStart = Date.now();
      while (!existsSync(grandchildPidFile) && Date.now() - waitStart < 3_000) {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(existsSync(grandchildPidFile)).toBe(true);
      const grandchildPid = Number(readFileSync(grandchildPidFile, "utf8").trim());
      expect(Number.isFinite(grandchildPid) && grandchildPid > 0).toBe(true);

      const estop = app.activateEmergencyStop("user", "kill native tree");
      expect(estop.abortedNativeProcesses).toBeGreaterThanOrEqual(1);
      await sleeper;
      await new Promise((r) => setTimeout(r, 250));

      // Verify grandchild PID is no longer alive (process.kill(pid, 0) throws ESRCH)
      let alive = true;
      try {
        process.kill(grandchildPid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    } finally {
      if (prevKey === undefined) delete process.env["GEMINI_API_KEY"];
      else process.env["GEMINI_API_KEY"] = prevKey;
      app.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// Keep reference used cleanly to prevent unused import warning
void SANDBOX_PROTOCOL_VERSION;

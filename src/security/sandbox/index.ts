import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { AelvoError } from "../../shared/errors/index.js";
import { newId } from "../../shared/ids.js";
import { redactText } from "../../observability/redact.js";

export const SANDBOX_PROTOCOL_VERSION = 1;
export const SANDBOX_MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;

export type SandboxAction =
  | "probe"
  | "resolve_path"
  | "read_file"
  | "read_file_range"
  | "write_atomic"
  | "edit_file_block"
  | "delete_file"
  | "list_directory"
  | "grep_file"
  | "search_code"
  | "find_files"
  | "project_tree"
  | "execute_process";

export type SandboxReadiness =
  | "AVAILABLE_AND_VERIFIED"
  | "AVAILABLE_UNVERIFIED"
  | "PARTIALLY_SUPPORTED"
  | "UNAVAILABLE"
  | "DISABLED_BY_POLICY"
  | "ENVIRONMENT_BLOCKED";

export const SandboxLimitsSchema = z.object({
  cpu_time_seconds: z.number().int().min(1).max(300).optional(),
  memory_bytes: z.number().int().min(1_048_576).max(4 * 1024 * 1024 * 1024).optional(),
  max_processes: z.number().int().min(1).max(100).optional(),
  max_handles: z.number().int().min(16).max(10_000).optional(),
  max_output_bytes: z.number().int().min(1_024).max(10 * 1024 * 1024).optional(),
});
export type SandboxLimits = z.infer<typeof SandboxLimitsSchema>;

export const SandboxRequestSchema = z.object({
  protocol_version: z.literal(SANDBOX_PROTOCOL_VERSION),
  request_id: z.string().min(1),
  execution_id: z.string().min(1),
  action: z.string().min(1),
  workspace_root: z.string().min(1),
  repo_root: z.string().optional(),
  approved_directories: z.array(z.string()).default([]),
  state_dir: z.string().optional(),
  write_mode: z.boolean().default(false),
  deadline_ms: z.number().int().min(50).max(300_000).optional(),
  limits: SandboxLimitsSchema.optional(),
  allowed_executables: z.array(z.string()).optional(),
  params: z.record(z.string(), z.unknown()).default({}),
});
export type SandboxRequest = z.infer<typeof SandboxRequestSchema>;

export const SandboxEnforcementSchema = z.object({
  platform: z.string(),
  arch: z.string(),
  filesystem_mediated: z.boolean(),
  handle_validated: z.boolean(),
  process_supervised: z.boolean(),
  supervision_mechanism: z.string(),
  arbitrary_fs_isolated: z.boolean(),
  arbitrary_network_isolated: z.boolean(),
  duration_ms: z.number(),
});

export const SandboxResponseSchema = z.object({
  protocol_version: z.number().int(),
  request_id: z.string(),
  execution_id: z.string(),
  status: z.enum(["success", "denied", "error", "timeout", "cancelled"]),
  error_code: z.string().optional(),
  data: z.unknown().nullable().optional(),
  logs: z.string(),
  audit: z.unknown().nullable().optional(),
  enforcement: SandboxEnforcementSchema,
  success: z.boolean(),
});
export type SandboxResponse = z.infer<typeof SandboxResponseSchema>;

export interface SandboxCapabilities {
  filesystem_mediation: boolean;
  handle_reparse_checks: boolean;
  hard_link_rejection: boolean;
  process_supervision: boolean;
  descendant_termination: string;
  cpu_time_limit: boolean;
  memory_limit: boolean;
  output_limit: boolean;
  arbitrary_subproc_fs_isolation: boolean;
  arbitrary_subproc_network_isolation: boolean;
}

export interface SandboxProbeResult {
  available: boolean;
  verified: boolean;
  readiness: SandboxReadiness;
  binaryPath: string;
  sha256?: string;
  protocolVersion?: number;
  platform?: string;
  arch?: string;
  supportedActions?: string[];
  capabilities?: SandboxCapabilities;
  reason: string;
}

export interface SandboxStatus {
  available: boolean;
  verified: boolean;
  readiness: SandboxReadiness;
  binaryPath: string;
  sha256?: string;
  reason: string;
  probe?: SandboxProbeResult;
}

export interface SandboxDispatchOptions {
  signal?: AbortSignal;
  isEmergencyStopActive?: () => boolean;
}

const ENV_ALLOWLIST_WINDOWS = new Set([
  "PATH",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "OS",
  "TEMP",
  "TMP",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
]);

const ENV_ALLOWLIST_POSIX = new Set(["PATH", "LANG", "LC_ALL", "TMPDIR", "HOME"]);

export function buildSafeSandboxEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const allow = process.platform === "win32" ? ENV_ALLOWLIST_WINDOWS : ENV_ALLOWLIST_POSIX;
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (allow.has(upper)) {
      result[key] = value;
    }
  }
  return result;
}

function killChildTree(child: ChildProcess): void {
  const pid = child.pid;
  try {
    child.kill("SIGKILL");
  } catch {
    // Ignore if already exited.
  }
  if (pid !== undefined && process.platform === "win32") {
    try {
      spawn("taskkill", ["/F", "/T", "/PID", String(pid)], {
        stdio: "ignore",
        windowsHide: true,
        shell: false,
      });
    } catch {
      // Best-effort cleanup.
    }
  }
}

function mapNativeErrorToAelvo(response: SandboxResponse): AelvoError {
  const message = redactText(response.logs || "Native sandbox execution failed");
  const code = response.error_code ?? "EXECUTION_FAILED";
  switch (code) {
    case "PATH_PROTECTED":
      return new AelvoError("PATH_PROTECTED", message);
    case "PATH_OUTSIDE_WORKSPACE":
      return new AelvoError("PATH_OUTSIDE_WORKSPACE", message);
    case "PATH_INVALID":
      return new AelvoError("PATH_INVALID", message);
    case "PROCESS_TIMEOUT":
      return new AelvoError("EXECUTION_TIMEOUT", message, { retryable: false });
    case "POLICY_DENIED":
    case "RESOURCE_LIMIT_EXCEEDED":
      return new AelvoError("TOOL_DENIED", message);
    case "UNSUPPORTED_PROTOCOL_VERSION":
    case "UNSUPPORTED_ACTION":
    case "OVERSIZED_REQUEST":
    case "INVALID_REQUEST":
      return new AelvoError("TOOL_INPUT_INVALID", message);
    default:
      return new AelvoError("EXECUTION_FAILED", message);
  }
}

/**
 * Bridge to the Rust security primitives (`sandbox_core`).
 *
 * The Rust binary enforces filesystem containment (reparse-point / hard-link /
 * handle validation), bounded process supervision (Windows Job Object attached
 * pre-resume / Unix PGID + setrlimit), and structured output caps. It NEVER
 * serves as a replacement policy authority and ALWAYS fails closed when missing
 * or when protocol/identity checks fail.
 */
export class SandboxBridge {
  private readonly packageRoot: string;
  private cachedHash: { path: string; size: number; mtimeMs: number; sha256: string } | undefined;
  private lastProbe: SandboxProbeResult | undefined;
  private readonly activeChildren = new Set<ChildProcess>();

  constructor(packageRoot: string) {
    this.packageRoot = resolve(packageRoot);
  }

  private candidatePaths(): string[] {
    const exe = process.platform === "win32" ? "sandbox_core.exe" : "sandbox_core";
    return [
      join(this.packageRoot, "sandbox_core", "target", "release", exe),
      join(this.packageRoot, "sandbox_core", "target", "debug", exe),
      join(this.packageRoot, "bin", exe),
    ];
  }

  private fileSha256(binaryPath: string): string | undefined {
    try {
      const info = statSync(binaryPath);
      if (!info.isFile()) return undefined;
      if (
        this.cachedHash !== undefined &&
        this.cachedHash.path === binaryPath &&
        this.cachedHash.size === info.size &&
        this.cachedHash.mtimeMs === info.mtimeMs
      ) {
        return this.cachedHash.sha256;
      }
      const digest = createHash("sha256").update(readFileSync(binaryPath)).digest("hex");
      this.cachedHash = { path: binaryPath, size: info.size, mtimeMs: info.mtimeMs, sha256: digest };
      return digest;
    } catch {
      return undefined;
    }
  }

  status(): SandboxStatus {
    for (const candidate of this.candidatePaths()) {
      if (existsSync(candidate)) {
        const sha256 = this.fileSha256(candidate);
        if (sha256 === undefined) continue;
        const verified =
          this.lastProbe !== undefined &&
          this.lastProbe.verified &&
          this.lastProbe.binaryPath === candidate &&
          this.lastProbe.sha256 === sha256;
        return {
          available: true,
          verified,
          readiness: verified ? "AVAILABLE_AND_VERIFIED" : "AVAILABLE_UNVERIFIED",
          binaryPath: candidate,
          sha256,
          reason: verified ? "Rust sandbox binary verified via native probe" : "Rust sandbox binary present (unprobed)",
          ...(verified && this.lastProbe !== undefined ? { probe: this.lastProbe } : {}),
        };
      }
    }
    return {
      available: false,
      verified: false,
      readiness: "UNAVAILABLE",
      binaryPath: "",
      reason: "Rust sandbox binary not built (cargo build --release in sandbox_core)",
    };
  }

  /** Guard called before any process execution or native-required containment claim. */
  assertAvailable(): string {
    const status = this.status();
    if (!status.available) {
      throw new AelvoError("SANDBOX_UNAVAILABLE", status.reason);
    }
    return status.binaryPath;
  }

  /** Terminate every in-flight sandbox_core child process immediately (e.g. emergency stop). */
  abortAll(): number {
    let killed = 0;
    for (const child of this.activeChildren) {
      killChildTree(child);
      killed += 1;
    }
    this.activeChildren.clear();
    return killed;
  }

  /** Live capability handshake against the native sandbox binary. */
  async probe(workspaceRoot = this.packageRoot): Promise<SandboxProbeResult> {
    const current = this.status();
    if (!current.available) {
      const unavailable: SandboxProbeResult = {
        available: false,
        verified: false,
        readiness: "UNAVAILABLE",
        binaryPath: "",
        reason: current.reason,
      };
      this.lastProbe = unavailable;
      return unavailable;
    }

    try {
      const response = await this.dispatch({
        action: "probe",
        workspace_root: workspaceRoot,
        execution_id: "probe",
        write_mode: false,
        deadline_ms: 5_000,
        params: {},
      });
      const data = (response.data ?? {}) as Record<string, unknown>;
      const protocolVersion = typeof data["protocol_version"] === "number" ? data["protocol_version"] : undefined;
      if (protocolVersion !== SANDBOX_PROTOCOL_VERSION) {
        const mismatch: SandboxProbeResult = {
          available: true,
          verified: false,
          readiness: "PARTIALLY_SUPPORTED",
          binaryPath: current.binaryPath,
          ...(current.sha256 === undefined ? {} : { sha256: current.sha256 }),
          ...(protocolVersion === undefined ? {} : { protocolVersion }),
          reason: `Unsupported sandbox protocol version: ${String(protocolVersion)}`,
        };
        this.lastProbe = mismatch;
        return mismatch;
      }

      const probed: SandboxProbeResult = {
        available: true,
        verified: true,
        readiness: "AVAILABLE_AND_VERIFIED",
        binaryPath: current.binaryPath,
        ...(current.sha256 === undefined ? {} : { sha256: current.sha256 }),
        protocolVersion,
        ...(typeof data["platform"] === "string" ? { platform: data["platform"] } : {}),
        ...(typeof data["arch"] === "string" ? { arch: data["arch"] } : {}),
        ...(Array.isArray(data["supported_actions"]) ? { supportedActions: data["supported_actions"] as string[] } : {}),
        ...(data["security_capabilities"] !== null && typeof data["security_capabilities"] === "object"
          ? { capabilities: data["security_capabilities"] as SandboxCapabilities }
          : {}),
        reason: response.logs,
      };
      this.lastProbe = probed;
      return probed;
    } catch (error) {
      const failed: SandboxProbeResult = {
        available: true,
        verified: false,
        readiness: "ENVIRONMENT_BLOCKED",
        binaryPath: current.binaryPath,
        ...(current.sha256 === undefined ? {} : { sha256: current.sha256 }),
        reason: error instanceof Error ? error.message : String(error),
      };
      this.lastProbe = failed;
      return failed;
    }
  }

  /**
   * Dispatch a single governed operation to the Rust sandbox binary over stdio.
   * Rejects missing binaries, oversized payloads, emergency stop, protocol/ID
   * mismatches, malformed JSON responses, and child crashes fail-closed.
   */
  async dispatch(
    input: {
      action: SandboxAction | string;
      workspace_root: string;
      repo_root?: string;
      approved_directories?: string[];
      state_dir?: string;
      execution_id?: string;
      write_mode?: boolean;
      deadline_ms?: number;
      limits?: SandboxLimits;
      allowed_executables?: string[];
      params?: Record<string, unknown>;
    },
    options: SandboxDispatchOptions = {},
  ): Promise<SandboxResponse> {
    if (options.isEmergencyStopActive?.() === true) {
      throw new AelvoError("EMERGENCY_STOP", "Emergency stop is active; native sandbox dispatch blocked");
    }
    if (options.signal?.aborted) {
      throw new AelvoError("EXECUTION_ABORTED", "Operation was cancelled prior to native dispatch");
    }

    const binaryPath = this.assertAvailable();
    const request: SandboxRequest = SandboxRequestSchema.parse({
      protocol_version: SANDBOX_PROTOCOL_VERSION,
      request_id: newId("sbxreq"),
      execution_id: input.execution_id ?? newId("sbxexec"),
      action: input.action,
      workspace_root: input.workspace_root,
      ...(input.repo_root === undefined ? {} : { repo_root: input.repo_root }),
      approved_directories: input.approved_directories ?? [],
      ...(input.state_dir === undefined ? {} : { state_dir: input.state_dir }),
      write_mode: input.write_mode ?? false,
      ...(input.deadline_ms === undefined ? {} : { deadline_ms: input.deadline_ms }),
      ...(input.limits === undefined ? {} : { limits: input.limits }),
      ...(input.allowed_executables === undefined ? {} : { allowed_executables: input.allowed_executables }),
      params: input.params ?? {},
    });

    const payload = JSON.stringify(request);
    if (Buffer.byteLength(payload, "utf8") > SANDBOX_MAX_PAYLOAD_BYTES) {
      throw new AelvoError("TOOL_INPUT_INVALID", `Native sandbox request exceeds ${SANDBOX_MAX_PAYLOAD_BYTES} byte cap`);
    }

    const timeoutMs = (request.deadline_ms ?? 30_000) + 3_000;
    const maxStdoutBytes = (request.limits?.max_output_bytes ?? 256 * 1024) + 512 * 1024;
    const maxStderrBytes = 64 * 1024;

    return new Promise<SandboxResponse>((resolvePromise, rejectPromise) => {
      let settled = false;
      const child = spawn(binaryPath, [], {
        shell: false,
        windowsHide: true,
        env: buildSafeSandboxEnv(),
        stdio: ["pipe", "pipe", "pipe"],
      });
      this.activeChildren.add(child);

      let stdoutBuf = "";
      let stderrBuf = "";
      let stdoutOverflow = false;

      const finish = (cb: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        this.activeChildren.delete(child);
        cb();
      };

      const onAbort = (): void => {
        killChildTree(child);
        finish(() =>
          rejectPromise(new AelvoError("EXECUTION_ABORTED", "Native sandbox operation cancelled; descendant cleanup requested")),
        );
      };

      options.signal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        killChildTree(child);
        finish(() => rejectPromise(new AelvoError("EXECUTION_TIMEOUT", `Native sandbox exceeded ${timeoutMs}ms watchdog`)));
      }, timeoutMs);

      child.stdout.on("data", (chunk: Buffer) => {
        if (stdoutOverflow) return;
        if (Buffer.byteLength(stdoutBuf, "utf8") + chunk.byteLength > maxStdoutBytes) {
          stdoutOverflow = true;
          killChildTree(child);
          finish(() => rejectPromise(new AelvoError("EXECUTION_FAILED", "Native sandbox response exceeded output cap")));
          return;
        }
        stdoutBuf += chunk.toString("utf8");
      });

      child.stderr.on("data", (chunk: Buffer) => {
        if (Buffer.byteLength(stderrBuf, "utf8") + chunk.byteLength <= maxStderrBytes) {
          stderrBuf += chunk.toString("utf8");
        }
      });

      child.on("error", (error) => {
        finish(() => rejectPromise(new AelvoError("SANDBOX_UNAVAILABLE", "Failed to launch native sandbox binary", { cause: error })));
      });

      child.on("close", (code) => {
        if (settled) return;
        const firstLine = stdoutBuf.trim().split(/\r?\n/)[0]?.trim() ?? "";
        if (firstLine.length === 0) {
          finish(() =>
            rejectPromise(
              new AelvoError(
                "EXECUTION_FAILED",
                `Native sandbox exited (${code ?? "signal"}) without response${stderrBuf.trim() ? `: ${redactText(stderrBuf.trim())}` : ""}`,
              ),
            ),
          );
          return;
        }
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(firstLine);
        } catch {
          finish(() =>
            rejectPromise(new AelvoError("EXECUTION_FAILED", "Native sandbox returned malformed JSON response")),
          );
          return;
        }
        const validated = SandboxResponseSchema.safeParse(parsedJson);
        if (!validated.success) {
          finish(() =>
            rejectPromise(new AelvoError("EXECUTION_FAILED", "Native sandbox response failed schema validation")),
          );
          return;
        }
        const resp = validated.data;
        if (resp.protocol_version !== SANDBOX_PROTOCOL_VERSION) {
          finish(() =>
            rejectPromise(new AelvoError("EXECUTION_FAILED", `Native sandbox protocol mismatch: ${resp.protocol_version}`)),
          );
          return;
        }
        if (resp.request_id !== request.request_id || resp.execution_id !== request.execution_id) {
          finish(() =>
            rejectPromise(new AelvoError("EXECUTION_FAILED", "Native sandbox response request/execution identity mismatch")),
          );
          return;
        }
        if (!resp.success || resp.status !== "success") {
          finish(() => rejectPromise(mapNativeErrorToAelvo(resp)));
          return;
        }
        finish(() => resolvePromise(resp));
      });

      child.stdin.on("error", () => {
        // Closed pipe errors are handled cleanly via child 'close'.
      });
      child.stdin.end(payload);
    });
  }
}

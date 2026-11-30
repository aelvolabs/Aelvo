import { z } from "zod";
import type { ToolOutcome } from "../../shared/contracts/index.js";
import { AelvoError } from "../../shared/errors/index.js";
import { assertInsideWorkspace, type PathPolicy } from "../../security/paths.js";
import type { SandboxBridge } from "../../security/sandbox/index.js";
import { defineTool, type AnyTool } from "../registry/types.js";

export interface ProcessToolOptions {
  paths: PathPolicy;
  sandbox: SandboxBridge;
  stateDir?: string;
  maxOutputBytes: number;
  defaultTimeoutMs: number;
  isPolicyEnabled?: () => boolean;
}

const ExecuteProcessInput = z
  .object({
    executable: z.string().min(1).max(512),
    args: z.array(z.string().max(4_096)).max(64).default([]),
    cwd: z.string().min(1).max(4_096).optional(),
    timeoutSeconds: z.number().int().min(1).max(300).optional(),
    allowedExecutables: z.array(z.string().min(1).max(256)).max(32).optional(),
  })
  .strict();

/**
 * Structured native process execution tool backed exclusively by SandboxBridge.
 *
 * Security invariants:
 *   - Disabled by default unless PolicyService allowProcessExec is enabled.
 *   - Destructive/non-idempotent -> always requires explicit single-use approval
 *     or explicit grant matching `process.exec`.
 *   - Disallows shell interpolation (explicit executable + args array only).
 *   - Fails closed with SANDBOX_UNAVAILABLE when sandbox_core is missing.
 */
export function createProcessTools(options: ProcessToolOptions): AnyTool[] {
  const { paths, sandbox, stateDir, maxOutputBytes, defaultTimeoutMs, isPolicyEnabled } = options;

  const execTool = defineTool({
    name: "execute_process",
    description:
      "Execute an explicit, allowlisted binary inside the supervised native sandbox (no shell interpolation). Disabled by default.",
    category: "execution",
    tags: ["process", "native"],
    capability: "process.exec",
    destructive: true,
    idempotent: false,
    supportedStrategies: ["direct", "queued", "conditional"],
    resourceLockMode: "exclusive",
    verificationMode: "evidence_only",
    isAvailable: () => {
      if (isPolicyEnabled !== undefined && !isPolicyEnabled()) {
        return { available: false, reason: "Process execution is disabled by configuration" };
      }
      const s = sandbox.status();
      return s.available ? { available: true } : { available: false, reason: s.reason };
    },
    inputSchema: ExecuteProcessInput,
    resource: (input) => `${input.executable} ${input.args.join(" ")}`.trim(),
    paths: (input) => (input.cwd === undefined ? [] : [assertInsideWorkspace(input.cwd, paths)]),
    summary: (input) => `Execute supervised process: ${input.executable}`,
    async execute(input, context): Promise<ToolOutcome> {
      sandbox.assertAvailable();
      const cwd = input.cwd === undefined ? undefined : assertInsideWorkspace(input.cwd, paths);
      const timeoutMs =
        input.timeoutSeconds !== undefined ? input.timeoutSeconds * 1_000 : Math.min(defaultTimeoutMs, 60_000);

      const response = await sandbox.dispatch(
        {
          action: "execute_process",
          workspace_root: paths.workspaceRoot,
          repo_root: paths.workspaceRoot,
          approved_directories: paths.approvedDirectories ?? [],
          ...(stateDir === undefined ? {} : { state_dir: stateDir }),
          execution_id: context.runId,
          write_mode: false,
          deadline_ms: timeoutMs,
          limits: {
            cpu_time_seconds: Math.max(1, Math.ceil(timeoutMs / 1_000)),
            memory_bytes: 512 * 1024 * 1024,
            max_processes: 10,
            max_handles: 2_000,
            max_output_bytes: Math.min(maxOutputBytes, 10 * 1024 * 1024),
          },
          ...(input.allowedExecutables === undefined ? {} : { allowed_executables: input.allowedExecutables }),
          params: {
            executable: input.executable,
            args: input.args,
            ...(cwd === undefined ? {} : { cwd }),
            timeout_ms: timeoutMs,
          },
        },
        { signal: context.signal },
      );

      const data = (response.data ?? {}) as Record<string, unknown>;
      const exitCode = typeof data["exit_code"] === "number" ? data["exit_code"] : -1;
      if (exitCode === -1073740790) {
        throw new AelvoError("TOOL_DENIED", "Supervised child process terminated due to native resource limits");
      }

      return {
        summary: `Executed ${input.executable} (exit=${exitCode}) via ${response.enforcement.supervision_mechanism}`,
        data: {
          executable: input.executable,
          args: input.args,
          exitCode,
          stdout: data["stdout"] ?? "",
          stderr: data["stderr"] ?? "",
          outputTruncated: Boolean(data["output_truncated"]),
          enforcement: response.enforcement,
        },
        evidence: [
          {
            kind: "process_exit",
            detail: {
              executable: input.executable,
              exitCode,
              pid: data["pid"] ?? null,
              supervision: response.enforcement.supervision_mechanism,
              requestId: response.request_id,
              durationMs: response.enforcement.duration_ms,
            },
          },
        ],
      };
    },
  });

  return [execTool];
}

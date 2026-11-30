import { statSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { ZodError } from "zod";
import {
  ToolOutcomeSchema,
  type CancellationOutcome,
  type DetailedToolExecutionStatus,
  type ExecutionStrategy,
  type RequestOrigin,
  type SideEffectCertainty,
  type ToolCall,
  type ToolExecutionRecord,
  type ToolOutcome,
  type VerificationStatus,
} from "../../shared/contracts/index.js";
import { AelvoError, asAelvoError, toPublicError, type ErrorCode } from "../../shared/errors/index.js";
import { canonicalJson, sha256 } from "../../shared/canonical.js";
import { newId } from "../../shared/ids.js";
import { redactValue } from "../../observability/redact.js";
import type { AnyTool, ToolContext } from "../registry/types.js";
import type { PolicyDecision, PolicyService } from "../../security/policies/policy.js";
import type { AuditLog } from "../../security/audit/log.js";
import type { ApprovalBinding, ApprovalService } from "../../security/approvals/service.js";
import type { Logger } from "../../observability/logger.js";
import type { RuntimeMetrics } from "../../observability/metrics.js";
import type { ToolRegistry } from "../registry/registry.js";
import { FailureClassifier, RecoveryStrategyEngine, RetrySafetyEngine } from "../../runtime/recovery/index.js";
import {
  ToolExecutionCoordinator,
  normalizeLockPaths,
  type CoordinatorConfig,
  type CoordinatorStats,
  type ExecutionLease,
  type QueuePriority,
} from "./coordinator.js";

export interface ToolExecutorOptions {
  registry: ToolRegistry;
  policy: PolicyService;
  approvals: ApprovalService;
  audit: AuditLog;
  logger: Logger;
  defaultTimeoutMs: number;
  metrics?: RuntimeMetrics;
  coordinator?: CoordinatorConfig;
  maxCacheEntries?: number;
}

export interface ExecuteOptions {
  approvalId?: string;
  userInitiated?: boolean;
  origin?: RequestOrigin;
  decidedBy?: "user" | "cli" | "bridge" | "system" | "model";
  maxAttempts?: number;
  bypassCache?: boolean;
  strategy?: ExecutionStrategy;
  priority?: QueuePriority | number;
  queueTimeoutMs?: number;
  precondition?: (ctx: { tool: AnyTool; input: unknown; preview: ToolPreview }) => boolean | Promise<boolean>;
}

export interface BatchExecuteOptions extends ExecuteOptions {
  maxConcurrent?: number;
  signalsByCall?: Record<string, AbortSignal>;
  approvalByCall?: Record<string, string>;
  onStarted?: (call: ToolCall) => void;
  onFinished?: (record: ToolExecutionRecord) => void;
}

export interface ToolPreview {
  tool: AnyTool;
  input: unknown;
  resource: string;
  paths: string[];
  decision: PolicyDecision;
}

export interface ToolExecutorStats {
  coordinator: CoordinatorStats;
  cache: {
    size: number;
    maxEntries: number;
    hits: number;
    misses: number;
    evictions: number;
    invalidations: number;
  };
  totals: {
    dispatched: number;
    succeeded: number;
    failed: number;
    denied: number;
    cancelled: number;
    retries: number;
  };
}

interface FileSnapshot {
  path: string;
  size: number;
  mtimeMs: number;
  isFile: boolean;
}

interface CacheEntry {
  toolName: string;
  capability: string;
  paths: string[];
  fileSnapshots?: FileSnapshot[];
  policyEpoch: number;
  autonomy: string;
  outcome: ToolOutcome;
  expiresAtMs: number;
}

const NON_RETRYABLE_ERROR_CODES = new Set<ErrorCode>([
  "TOOL_DENIED",
  "APPROVAL_INVALID",
  "APPROVAL_REQUIRED",
  "APPROVAL_EXPIRED",
  "APPROVAL_DIGEST_MISMATCH",
  "APPROVAL_ALREADY_USED",
  "EMERGENCY_STOP",
  "TOOL_INPUT_INVALID",
  "TOOL_NOT_FOUND",
  "TOOL_UNAVAILABLE",
  "SANDBOX_UNAVAILABLE",
  "PATH_INVALID",
  "PATH_PROTECTED",
  "PATH_OUTSIDE_WORKSPACE",
  "EVIDENCE_MISSING",
  "VERIFICATION_FAILED",
  "DEPENDENCY_BLOCKED",
]);

function cachePathsOverlap(left: readonly string[], right: readonly string[]): boolean {
  for (const a of left) {
    for (const b of right) {
      if (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) return true;
    }
  }
  return false;
}

function isCacheEligible(tool: AnyTool, decision: PolicyDecision, bypassCache?: boolean): boolean {
  if (bypassCache === true) return false;
  if (tool.cacheTtlMs === undefined || tool.cacheTtlMs <= 0) return false;
  if (!tool.idempotent || tool.destructive) return false;
  if (decision.verdict !== "allow") return false;
  return tool.capability === "fs.read" || tool.capability === "memory";
}

function cloneOutcome(outcome: ToolOutcome): ToolOutcome {
  return structuredClone(outcome);
}

/**
 * The single governed execution gateway.
 *
 * Authoritative security pipeline:
 *   Request -> Identity & schema validation -> Capability & scope evaluation ->
 *   Policy decision -> Single-use digest-bound approval -> Bounded priority
 *   queue & canonical RW lock admission -> Pre-execution TOCTOU re-validation ->
 *   Bounded execution -> Output schema & read-back verification ->
 *   Redaction & mutation cache invalidation -> Accurate audit & metrics.
 */
export class ToolExecutor {
  private readonly options: ToolExecutorOptions;
  private readonly classifier = new FailureClassifier();
  private readonly retrySafety = new RetrySafetyEngine();
  private readonly strategies = new RecoveryStrategyEngine();
  private readonly coordinator: ToolExecutionCoordinator;
  private readonly maxCacheEntries: number;
  private readonly cache = new Map<string, CacheEntry>();

  private cacheHits = 0;
  private cacheMisses = 0;
  private cacheEvictions = 0;
  private cacheInvalidations = 0;
  private totalDispatched = 0;
  private totalSucceeded = 0;
  private totalFailed = 0;
  private totalDenied = 0;
  private totalCancelled = 0;
  private totalRetries = 0;

  constructor(options: ToolExecutorOptions) {
    this.options = options;
    this.maxCacheEntries = Math.max(16, options.maxCacheEntries ?? 256);
    this.coordinator = new ToolExecutionCoordinator(options.coordinator);
    this.options.policy.onChange(() => {
      this.invalidateCache();
    });
  }

  /**
   * Resolve a call through registry validation and policy without executing it.
   * Uses caller context when available so preview reflects active session/task grants.
   */
  preview(call: ToolCall, context?: Partial<ToolContext>): ToolPreview | undefined {
    try {
      const tool = this.options.registry.get(call.name);
      const input = tool.inputSchema.parse(call.arguments);
      const resource = tool.resource(input);
      const paths = tool.paths(input);
      const decision = this.options.policy.evaluate({
        capability: tool.capability,
        resource,
        paths,
        destructive: tool.destructive,
        runId: context?.runId ?? "preview",
        ...(context?.sessionId === undefined ? {} : { sessionId: context.sessionId }),
        ...(context?.taskId === undefined ? {} : { taskId: context.taskId }),
        ...(context?.origin === undefined ? {} : { origin: context.origin }),
        toolName: call.name,
        actor: context?.userInitiated ? "user" : "model",
        userInitiated: context?.userInitiated ?? false,
      });
      return { tool, input, resource, paths, decision };
    } catch {
      return undefined;
    }
  }

  /** Execute multiple calls under direct, queued, parallel, or conditional strategy. */
  async executeBatch(
    calls: ToolCall[],
    context: ToolContext,
    options: BatchExecuteOptions = {},
  ): Promise<ToolExecutionRecord[]> {
    if (calls.length === 0) return [];
    const strategy = options.strategy ?? "parallel";
    const signals = options.signalsByCall ?? {};
    const approvals = options.approvalByCall ?? {};

    const invokeOne = async (call: ToolCall): Promise<ToolExecutionRecord> => {
      const sig = signals[call.id];
      const approvalId = approvals[call.id] ?? options.approvalId;
      const callCtx = sig === undefined ? context : { ...context, signal: sig };
      options.onStarted?.(call);
      const rec = await this.execute(call, callCtx, {
        ...options,
        ...(approvalId === undefined ? {} : { approvalId }),
        strategy,
      });
      options.onFinished?.(rec);
      return rec;
    };

    if (strategy === "direct" || strategy === "queued") {
      const records: ToolExecutionRecord[] = [];
      for (const call of calls) {
        records.push(await invokeOne(call));
      }
      return records;
    }

    const cap = Math.max(1, Math.min(options.maxConcurrent ?? 4, calls.length));
    const results = new Array<ToolExecutionRecord>(calls.length);
    let nextIndex = 0;

    const worker = async (): Promise<void> => {
      while (nextIndex < calls.length) {
        const idx = nextIndex;
        nextIndex += 1;
        const call = calls[idx];
        if (call === undefined) continue;
        results[idx] = await invokeOne(call);
      }
    };

    await Promise.all(Array.from({ length: cap }, () => worker()));
    return results;
  }

  async execute(call: ToolCall, context: ToolContext, options: ExecuteOptions = {}): Promise<ToolExecutionRecord> {
    const started = performance.now();
    this.totalDispatched += 1;
    const requestId = newId("req");
    const executionId = call.id;
    const { registry, policy, approvals, audit, logger, metrics } = this.options;
    const userInitiated = options.userInitiated ?? context.userInitiated;
    const actor: "user" | "model" = userInitiated ? "user" : "model";
    const origin: RequestOrigin = options.origin ?? context.origin ?? "system";

    let tool: AnyTool;
    try {
      tool = registry.get(call.name);
    } catch (error) {
      const publicError = toPublicError(error);
      const auditEventId = audit.record({
        runId: context.runId,
        sessionId: context.sessionId,
        executionId,
        origin,
        actor,
        action: call.name,
        decision: "deny",
        decisionReason: publicError.message,
        riskLevel: "high",
        executionStatus: "denied",
        detail: { requestId },
      });
      return this.buildFailureRecord({
        call,
        requestId,
        executionId,
        origin,
        code: publicError.code,
        message: publicError.message,
        started,
        attempts: 0,
        queueWaitMs: 0,
        resultStatus: "failed",
        sideEffectCertainty: "certain_none",
        cancellationOutcome: "none",
        verificationStatus: "not_applicable",
        auditEventId,
      });
    }

    let input: unknown;
    try {
      input = tool.inputSchema.parse(call.arguments);
    } catch (error) {
      const detail = error instanceof ZodError ? error.issues.map((issue) => issue.message).join("; ") : String(error);
      const auditEventId = audit.record({
        runId: context.runId,
        sessionId: context.sessionId,
        executionId,
        origin,
        actor,
        action: call.name,
        capability: tool.capability,
        decision: "failed",
        decisionReason: detail,
        riskLevel: "moderate",
        executionStatus: "failed",
        detail: { requestId, phase: "validation", error: detail },
      });
      return this.buildFailureRecord({
        call,
        requestId,
        executionId,
        origin,
        code: "TOOL_INPUT_INVALID",
        message: `Invalid arguments: ${detail}`,
        started,
        attempts: 0,
        queueWaitMs: 0,
        resultStatus: "failed",
        sideEffectCertainty: "certain_none",
        cancellationOutcome: "none",
        verificationStatus: "not_applicable",
        auditEventId,
      });
    }

    const resolveResourceAndPaths = (): { resource: string; paths: string[] } => ({
      resource: tool.resource(input),
      paths: tool.paths(input),
    });

    let resource: string;
    let paths: string[];
    try {
      ({ resource, paths } = resolveResourceAndPaths());
    } catch (error) {
      const publicError = toPublicError(error);
      const auditEventId = audit.record({
        runId: context.runId,
        sessionId: context.sessionId,
        executionId,
        origin,
        actor,
        action: call.name,
        capability: tool.capability,
        decision: "deny",
        decisionReason: publicError.message,
        riskLevel: "high",
        executionStatus: "denied",
        detail: { requestId, phase: "path", error: publicError.message },
      });
      return this.buildFailureRecord({
        call,
        requestId,
        executionId,
        origin,
        code: publicError.code,
        message: publicError.message,
        started,
        attempts: 0,
        queueWaitMs: 0,
        resultStatus: "failed",
        sideEffectCertainty: "certain_none",
        cancellationOutcome: "none",
        verificationStatus: "not_applicable",
        auditEventId,
      });
    }

    const evalPolicy = (targetResource: string, targetPaths: string[]): PolicyDecision => {
      const t0 = performance.now();
      const decision = policy.evaluate({
        capability: tool.capability,
        resource: targetResource,
        paths: targetPaths,
        destructive: tool.destructive,
        runId: context.runId,
        sessionId: context.sessionId,
        ...(context.taskId === undefined ? {} : { taskId: context.taskId }),
        origin,
        toolName: call.name,
        actor,
        userInitiated,
      });
      metrics?.record("security.policy_ms", performance.now() - t0, {
        capability: tool.capability,
      });
      return decision;
    };

    const decision = evalPolicy(resource, paths);
    if (options.approvalId === undefined) {
      audit.record({
        runId: context.runId,
        sessionId: context.sessionId,
        executionId,
        origin,
        actor,
        action: call.name,
        capability: tool.capability,
        resource,
        scope: decision.scope,
        decision: "requested",
        decisionReason: decision.reason,
        riskLevel: decision.riskLevel,
        executionStatus: "evaluating",
        detail: { requestId },
      });
    }

    if (decision.verdict === "deny") {
      const available = policy.isCapabilityAvailable(tool.capability);
      metrics?.record("tool.denied", 1, { tool: call.name });
      const auditEventId = audit.record({
        runId: context.runId,
        sessionId: context.sessionId,
        executionId,
        origin,
        actor,
        action: call.name,
        capability: tool.capability,
        resource,
        scope: decision.scope,
        decision: "deny",
        decisionReason: decision.reason,
        riskLevel: decision.riskLevel,
        executionStatus: "denied",
        detail: { requestId },
      });
      return this.buildFailureRecord({
        call,
        requestId,
        executionId,
        origin,
        code: policy.isEmergencyStopActive()
          ? "EMERGENCY_STOP"
          : !available
            ? "TOOL_UNAVAILABLE"
            : "TOOL_DENIED",
        message: decision.reason,
        started,
        attempts: 0,
        queueWaitMs: 0,
        status: "denied",
        resultStatus: !available ? "unavailable" : "denied",
        sideEffectCertainty: "certain_none",
        cancellationOutcome: "none",
        verificationStatus: "not_applicable",
        auditEventId,
      });
    }

    let redeemedApprovalId: string | undefined;
    if (decision.verdict === "approval") {
      const binding: ApprovalBinding = {
        runId: context.runId,
        sessionId: context.sessionId,
        executionId,
        origin,
        tool: call.name,
        capability: tool.capability,
        resource,
        scope: decision.scope,
        policyEpoch: decision.policyEpoch,
        arguments: input as Record<string, unknown>,
      };
      if (options.approvalId === undefined) {
        const request = approvals.request(binding, tool.summary(input), { riskLevel: decision.riskLevel });
        const auditEventId = audit.record({
          runId: context.runId,
          sessionId: context.sessionId,
          executionId,
          origin,
          actor,
          action: call.name,
          capability: tool.capability,
          resource,
          scope: decision.scope,
          decision: "approval_requested",
          decisionReason: decision.reason,
          riskLevel: decision.riskLevel,
          approvalId: request.id,
          executionStatus: "approval_required",
          detail: { requestId, digest: request.digest },
        });
        return {
          call,
          status: "approval_required",
          resultStatus: "approval_required",
          requestId,
          executionId,
          origin,
          approval: request,
          durationMs: Math.round(performance.now() - started),
          queueWaitMs: 0,
          attempts: 0,
          cached: false,
          cacheStatus: "ineligible",
          verificationStatus: "not_applicable",
          sideEffectCertainty: "certain_none",
          cancellationOutcome: "none",
          auditEventId,
        };
      }
      if (options.decidedBy === "model") {
        throw new AelvoError("TOOL_DENIED", "The model cannot authorize its own tool approvals");
      }
      try {
        const tRedeem0 = performance.now();
        approvals.redeem(options.approvalId, binding);
        metrics?.record("security.approval_redeem_ms", performance.now() - tRedeem0, {
          capability: tool.capability,
        });
        redeemedApprovalId = options.approvalId;
        audit.record({
          runId: context.runId,
          sessionId: context.sessionId,
          executionId,
          origin,
          actor: "user",
          action: call.name,
          capability: tool.capability,
          resource,
          scope: decision.scope,
          decision: "approval_granted",
          decisionReason: "Single-use digest-bound approval redeemed",
          riskLevel: decision.riskLevel,
          approvalId: options.approvalId,
          executionStatus: "authorized",
          detail: { requestId },
        });
      } catch (error) {
        const publicError = toPublicError(error);
        metrics?.record("tool.denied", 1, { tool: call.name });
        const auditEventId = audit.record({
          runId: context.runId,
          sessionId: context.sessionId,
          executionId,
          origin,
          actor: "user",
          action: call.name,
          capability: tool.capability,
          resource,
          scope: decision.scope,
          decision: "deny",
          decisionReason: publicError.message,
          riskLevel: decision.riskLevel,
          approvalId: options.approvalId,
          executionStatus: "denied",
          detail: { requestId, phase: "approval" },
        });
        return this.buildFailureRecord({
          call,
          requestId,
          executionId,
          origin,
          code: publicError.code,
          message: publicError.message,
          started,
          attempts: 0,
          queueWaitMs: 0,
          resultStatus: "denied",
          sideEffectCertainty: "certain_none",
          cancellationOutcome: "none",
          verificationStatus: "not_applicable",
          auditEventId,
        });
      }
    }

    if (options.strategy !== undefined && !tool.supportedStrategies.includes(options.strategy)) {
      const message = `Execution strategy '${options.strategy}' is not supported by tool '${call.name}'`;
      const auditEventId = audit.record({
        runId: context.runId,
        sessionId: context.sessionId,
        executionId,
        origin,
        actor,
        action: call.name,
        capability: tool.capability,
        resource,
        scope: decision.scope,
        decision: "failed",
        decisionReason: message,
        riskLevel: decision.riskLevel,
        executionStatus: "failed",
        detail: { requestId, strategy: options.strategy },
      });
      return this.buildFailureRecord({
        call,
        requestId,
        executionId,
        origin,
        code: "TOOL_INPUT_INVALID",
        message,
        started,
        attempts: 0,
        queueWaitMs: 0,
        resultStatus: "failed",
        sideEffectCertainty: "certain_none",
        cancellationOutcome: "none",
        verificationStatus: "not_applicable",
        auditEventId,
      });
    }

    if (options.precondition !== undefined) {
      const ok = await options.precondition({
        tool,
        input,
        preview: { tool, input, resource, paths, decision },
      });
      if (!ok) {
        const message = `Execution precondition not satisfied for '${call.name}'`;
        const auditEventId = audit.record({
          runId: context.runId,
          sessionId: context.sessionId,
          executionId,
          origin,
          actor,
          action: call.name,
          capability: tool.capability,
          resource,
          scope: decision.scope,
          decision: "failed",
          decisionReason: message,
          riskLevel: decision.riskLevel,
          executionStatus: "dependency_blocked",
          detail: { requestId, phase: "precondition" },
        });
        return this.buildFailureRecord({
          call,
          requestId,
          executionId,
          origin,
          code: "DEPENDENCY_BLOCKED",
          message,
          started,
          attempts: 0,
          queueWaitMs: 0,
          resultStatus: "dependency_blocked",
          sideEffectCertainty: "certain_none",
          cancellationOutcome: "none",
          verificationStatus: "not_applicable",
          auditEventId,
        });
      }
    }

    const avail = registry.availability(call.name);
    if (!avail.available) {
      const code: ErrorCode = tool.capability === "process.exec" ? "SANDBOX_UNAVAILABLE" : "TOOL_UNAVAILABLE";
      const message = avail.reason ?? `Tool '${call.name}' is unavailable`;
      const auditEventId = audit.record({
        runId: context.runId,
        sessionId: context.sessionId,
        executionId,
        origin,
        actor,
        action: call.name,
        capability: tool.capability,
        resource,
        scope: decision.scope,
        decision: "failed",
        decisionReason: message,
        riskLevel: decision.riskLevel,
        ...(redeemedApprovalId === undefined ? {} : { approvalId: redeemedApprovalId }),
        executionStatus: "unavailable",
        detail: { requestId, phase: "availability" },
      });
      return this.buildFailureRecord({
        call,
        requestId,
        executionId,
        origin,
        code,
        message,
        started,
        attempts: 0,
        queueWaitMs: 0,
        resultStatus: "unavailable",
        sideEffectCertainty: "certain_none",
        cancellationOutcome: "none",
        verificationStatus: "not_applicable",
        auditEventId,
      });
    }

    const canonicalPaths = normalizeLockPaths(paths);
    const cacheEligible = isCacheEligible(tool, decision, options.bypassCache);
    const cacheKey = cacheEligible
      ? this.computeCacheKey(call.name, canonicalPaths, input, decision, actor, origin, context.sessionId)
      : undefined;

    if (cacheKey !== undefined) {
      const cached = this.getCached(cacheKey, decision);
      if (cached !== undefined) {
        this.cacheHits += 1;
        this.totalSucceeded += 1;
        metrics?.record("tool.cache.hit", 1, { tool: call.name });
        metrics?.record("tool.dispatch_ms", performance.now() - started, { tool: call.name, cached: "true" });
        const auditEventId = audit.record({
          runId: context.runId,
          sessionId: context.sessionId,
          executionId,
          origin,
          actor,
          action: call.name,
          capability: tool.capability,
          resource,
          scope: decision.scope,
          decision: "executed",
          decisionReason: decision.reason,
          riskLevel: decision.riskLevel,
          executionStatus: "succeeded",
          verified: true,
          detail: { requestId, cached: true },
        });
        return {
          call,
          status: "succeeded",
          resultStatus: "succeeded",
          requestId,
          executionId,
          origin,
          outcome: cloneOutcome(cached.outcome),
          durationMs: 0,
          queueWaitMs: 0,
          attempts: 0,
          cached: true,
          cacheStatus: "hit",
          verificationStatus: "verified",
          sideEffectCertainty: "certain_none",
          cancellationOutcome: "none",
          auditEventId,
        };
      }
      this.cacheMisses += 1;
      metrics?.record("tool.cache.miss", 1, { tool: call.name });
    }

    try {
      this.coordinator.assertCircuitClosed(call.name);
    } catch (error) {
      const aelvoError = asAelvoError(error);
      const auditEventId = audit.record({
        runId: context.runId,
        sessionId: context.sessionId,
        executionId,
        origin,
        actor,
        action: call.name,
        capability: tool.capability,
        resource,
        scope: decision.scope,
        decision: "failed",
        decisionReason: aelvoError.message,
        riskLevel: decision.riskLevel,
        ...(redeemedApprovalId === undefined ? {} : { approvalId: redeemedApprovalId }),
        executionStatus: "failed",
        detail: { requestId, phase: "circuit_breaker" },
      });
      return this.buildFailureRecord({
        call,
        requestId,
        executionId,
        origin,
        code: aelvoError.code,
        message: aelvoError.message,
        started,
        attempts: 0,
        queueWaitMs: 0,
        resultStatus: "failed",
        sideEffectCertainty: "certain_none",
        cancellationOutcome: "none",
        verificationStatus: "not_applicable",
        auditEventId,
      });
    }

    let lease: ExecutionLease | undefined;
    try {
      lease = await this.coordinator.acquire({
        toolName: call.name,
        lockMode: tool.resourceLockMode,
        paths,
        priority: options.priority ?? tool.priority,
        signal: context.signal,
        ...(tool.maxConcurrent === undefined ? {} : { maxConcurrentForTool: tool.maxConcurrent }),
        ...(options.queueTimeoutMs === undefined ? {} : { queueTimeoutMs: options.queueTimeoutMs }),
      });
    } catch (error) {
      const aelvoError = asAelvoError(error);
      const isCancelled = aelvoError.code === "EXECUTION_ABORTED";
      const isTimeout = aelvoError.code === "EXECUTION_TIMEOUT";
      if (isCancelled) metrics?.record("tool.cancelled", 1, { tool: call.name, phase: "queue" });
      if (isTimeout) metrics?.record("tool.timeout", 1, { tool: call.name, phase: "queue" });
      const auditEventId = audit.record({
        runId: context.runId,
        sessionId: context.sessionId,
        executionId,
        origin,
        actor,
        action: call.name,
        capability: tool.capability,
        resource,
        scope: decision.scope,
        decision: isCancelled ? "cancelled" : "failed",
        decisionReason: aelvoError.message,
        riskLevel: decision.riskLevel,
        ...(redeemedApprovalId === undefined ? {} : { approvalId: redeemedApprovalId }),
        executionStatus: isCancelled ? "cancelled" : "failed",
        cancelled: isCancelled,
        verified: false,
        detail: { requestId, cancellationOutcome: "before_execution" },
      });
      if (isCancelled) {
        this.totalCancelled += 1;
        return {
          call,
          status: "cancelled",
          resultStatus: "cancelled",
          requestId,
          executionId,
          origin,
          error: { code: aelvoError.code, message: aelvoError.message },
          durationMs: Math.round(performance.now() - started),
          queueWaitMs: 0,
          attempts: 0,
          cached: false,
          cacheStatus: cacheEligible ? "miss" : options.bypassCache ? "bypassed" : "ineligible",
          verificationStatus: "not_applicable",
          sideEffectCertainty: "certain_none",
          cancellationOutcome: "before_execution",
          auditEventId,
        };
      }
      return this.buildFailureRecord({
        call,
        requestId,
        executionId,
        origin,
        code: aelvoError.code,
        message: aelvoError.message,
        started,
        attempts: 0,
        queueWaitMs: 0,
        resultStatus: isTimeout ? "timed_out" : "failed",
        sideEffectCertainty: "certain_none",
        cancellationOutcome: isCancelled || isTimeout ? "before_execution" : "none",
        verificationStatus: "not_applicable",
        auditEventId,
      });
    }

    const queueWaitMs = lease.queueWaitMs;
    if (queueWaitMs > 0) {
      metrics?.record("tool.queue_wait_ms", queueWaitMs, { tool: call.name });
    }
    if (lease.lockWaitMs > 0) {
      metrics?.record("tool.lock_contention", 1, { tool: call.name });
    }

    const timeoutMs = tool.timeoutMs ?? this.options.defaultTimeoutMs;
    const configuredMaxAttempts =
      options.maxAttempts ??
      (tool.retryPolicy?.maxRetries !== undefined ? tool.retryPolicy.maxRetries + 1 : tool.idempotent ? 2 : 1);
    const maxAttempts = tool.idempotent && !tool.destructive ? Math.max(1, Math.min(configuredMaxAttempts, 4)) : 1;
    let attempts = 0;
    let lastError: AelvoError | undefined;
    let verificationStatus: VerificationStatus = "not_applicable";
    let cancellationOutcome: CancellationOutcome = "none";

    let inFlightOp: Promise<unknown> | undefined;
    let inFlightSettled = true;
    try {
      while (attempts < maxAttempts) {
        attempts += 1;
        verificationStatus = "not_applicable";
        try {
          // Pre-execution TOCTOU guard inside lock & retry loop.
          const fresh = resolveResourceAndPaths();
          const freshDecision = evalPolicy(fresh.resource, fresh.paths);
          if (freshDecision.verdict === "deny") {
            const code = policy.isEmergencyStopActive() ? "EMERGENCY_STOP" : "TOOL_DENIED";
            throw new AelvoError(code, freshDecision.reason, {
              details: { phase: "pre_execution_recheck" },
            });
          }
          if (freshDecision.verdict === "approval" && decision.verdict !== "approval") {
            throw new AelvoError(
              "TOOL_DENIED",
              "Security policy tightened before execution; explicit approval is now required",
              { details: { phase: "pre_execution_recheck" } },
            );
          }
          if (
            redeemedApprovalId !== undefined &&
            (freshDecision.policyEpoch !== decision.policyEpoch || fresh.resource !== resource)
          ) {
            throw new AelvoError(
              "APPROVAL_INVALID",
              "Security policy or target resource changed after approval was granted",
              { details: { phase: "pre_execution_recheck" } },
            );
          }

          const execResult = await this.runOnce(call, tool, input, context, timeoutMs, (op) => {
            inFlightSettled = false;
            const tracked = op.finally(() => {
              inFlightSettled = true;
            });
            // Prevent unhandled rejection if caller timed out and `op` rejects later.
            tracked.catch(() => undefined);
            inFlightOp = tracked;
          });
          verificationStatus = execResult.verificationStatus;
          this.coordinator.recordSuccess(call.name);

          const isReadOnly = tool.idempotent && !tool.destructive && tool.capability === "fs.read";
          if (!isReadOnly) {
            this.invalidateOverlapping(fresh.paths);
          } else if (cacheKey !== undefined && tool.cacheTtlMs !== undefined) {
            const canonicalCachePaths = normalizeLockPaths(fresh.paths);
            this.putCache(cacheKey, {
              toolName: call.name,
              capability: tool.capability,
              paths: canonicalCachePaths,
              fileSnapshots: this.captureFileSnapshots(fresh.paths),
              policyEpoch: freshDecision.policyEpoch,
              autonomy: policy.autonomy,
              outcome: execResult.outcome,
              expiresAtMs: Date.now() + tool.cacheTtlMs,
            });
          }

          const durationMs = Math.round(performance.now() - started);
          metrics?.record("tool.execution", durationMs, { tool: call.name, status: "succeeded" });
          metrics?.record("tool.dispatch_ms", durationMs, { tool: call.name, cached: "false" });
          metrics?.record("tool.attempts", attempts, { tool: call.name });
          this.totalSucceeded += 1;

          const auditEventId = audit.record({
            runId: context.runId,
            sessionId: context.sessionId,
            executionId,
            origin,
            actor,
            action: call.name,
            capability: tool.capability,
            resource: fresh.resource,
            scope: freshDecision.scope,
            decision: "executed",
            decisionReason: freshDecision.reason,
            riskLevel: freshDecision.riskLevel,
            ...(redeemedApprovalId === undefined ? {} : { approvalId: redeemedApprovalId }),
            executionStatus: "succeeded",
            verified: verificationStatus === "verified",
            detail: { requestId, attempts, queueWaitMs, evidence: execResult.outcome.evidence.length },
          });

          return {
            call,
            status: "succeeded",
            resultStatus: "succeeded",
            requestId,
            executionId,
            origin,
            outcome: execResult.outcome,
            durationMs,
            queueWaitMs,
            attempts,
            cached: false,
            cacheStatus: cacheEligible ? "miss" : options.bypassCache ? "bypassed" : "ineligible",
            verificationStatus,
            sideEffectCertainty: tool.destructive || !tool.idempotent ? "certain_committed" : "certain_none",
            cancellationOutcome: "none",
            auditEventId,
          };
        } catch (error) {
          const aelvoError = asAelvoError(error);
          lastError = aelvoError;
          if (aelvoError.code === "VERIFICATION_FAILED" || aelvoError.code === "EVIDENCE_MISSING") {
            verificationStatus = "failed";
          }
          const aborted = aelvoError.code === "EXECUTION_ABORTED";
          const timedOut = aelvoError.code === "EXECUTION_TIMEOUT";
          const uncertain = (aborted || timedOut) && (tool.destructive || !tool.idempotent);
          if (uncertain) {
            this.invalidateOverlapping(paths);
          }

          if (
            aelvoError.code === "TOOL_DENIED" ||
            aelvoError.code === "APPROVAL_INVALID" ||
            aelvoError.code === "EMERGENCY_STOP"
          ) {
            metrics?.record("tool.denied", 1, { tool: call.name });
            const auditEventId = audit.record({
              runId: context.runId,
              sessionId: context.sessionId,
              executionId,
              origin,
              actor,
              action: call.name,
              capability: tool.capability,
              resource,
              scope: decision.scope,
              decision: "deny",
              decisionReason: aelvoError.message,
              riskLevel: decision.riskLevel,
              ...(redeemedApprovalId === undefined ? {} : { approvalId: redeemedApprovalId }),
              executionStatus: "denied",
              detail: { requestId, attempts },
            });
            return this.buildFailureRecord({
              call,
              requestId,
              executionId,
              origin,
              code: aelvoError.code,
              message: aelvoError.message,
              started,
              attempts,
              queueWaitMs,
              resultStatus: "denied",
              sideEffectCertainty: "certain_none",
              cancellationOutcome: "none",
              verificationStatus,
              auditEventId,
            });
          }

          if (aborted) {
            cancellationOutcome = "during_execution";
            metrics?.record("tool.cancelled", 1, { tool: call.name, phase: "execution" });
            this.totalCancelled += 1;
            const auditEventId = audit.record({
              runId: context.runId,
              sessionId: context.sessionId,
              executionId,
              origin,
              actor,
              action: call.name,
              capability: tool.capability,
              resource,
              scope: decision.scope,
              decision: uncertain ? "effect_uncertain" : "cancelled",
              decisionReason: aelvoError.message,
              riskLevel: decision.riskLevel,
              ...(redeemedApprovalId === undefined ? {} : { approvalId: redeemedApprovalId }),
              executionStatus: "cancelled",
              cancelled: true,
              verified: false,
              detail: { requestId, attempts, queueWaitMs, effectUncertain: uncertain },
            });
            return {
              call,
              status: "cancelled",
              resultStatus: uncertain ? "effect_uncertain" : "cancelled",
              requestId,
              executionId,
              origin,
              error: {
                code: aelvoError.code,
                message: uncertain
                  ? `${aelvoError.message} (external side effect uncertain; refusing blind replay)`
                  : aelvoError.message,
              },
              durationMs: Math.round(performance.now() - started),
              queueWaitMs,
              attempts,
              cached: false,
              cacheStatus: cacheEligible ? "miss" : options.bypassCache ? "bypassed" : "ineligible",
              verificationStatus: verificationStatus === "failed" ? "failed" : "not_applicable",
              sideEffectCertainty: uncertain ? "uncertain" : "certain_none",
              cancellationOutcome: "during_execution",
              auditEventId,
            };
          }

          const classification = this.classifier.classify({
            errorMessage: aelvoError.message,
            exitCode: null,
          });
          if (timedOut) {
            metrics?.record("tool.timeout", 1, { tool: call.name, phase: "execution" });
          }

          const isSecurityOrPermanent = NON_RETRYABLE_ERROR_CODES.has(aelvoError.code);
          if (!isSecurityOrPermanent && (timedOut || classification.primary === "environment_failure" || aelvoError.retryable)) {
            this.coordinator.recordTransientFailure(call.name);
          }

          const matchedToolCondition =
            tool.retryPolicy?.retryOn?.some((rx) => rx.test(aelvoError.message)) === true;
          const retryableSignal =
            !isSecurityOrPermanent &&
            !uncertain &&
            tool.retryPolicy?.retryable !== false &&
            (aelvoError.retryable || matchedToolCondition || classification.primary === "environment_failure" || timedOut);

          const effectiveClassification =
            classification.primary === "unknown_failure" && matchedToolCondition
              ? ("tool_failure" as const)
              : classification.primary;
          const strategy = this.strategies.getStrategy(effectiveClassification);
          const strategyBudget = Math.max(strategy?.maxRetries ?? 0, tool.retryPolicy?.maxRetries ?? 0);
          const retryDecision = this.retrySafety.evaluate({
            nodeId: `${context.runId}:${call.id}:${call.name}`,
            classification: effectiveClassification,
            retryability: retryableSignal ? "safe" : "never",
            retryCount: attempts,
            capabilityValid: registry.availability(call.name).available,
          });
          const canRetry =
            !isSecurityOrPermanent &&
            !uncertain &&
            retryableSignal &&
            retryDecision.canRetry &&
            tool.idempotent &&
            !tool.destructive &&
            attempts < maxAttempts &&
            attempts <= strategyBudget;

          logger.debug(
            {
              tool: call.name,
              attempt: attempts,
              code: aelvoError.code,
              classification: classification.primary,
              canRetry,
            },
            "tool attempt failed",
          );
          if (!canRetry) break;

          this.totalRetries += 1;
          metrics?.record("tool.retry", 1, { tool: call.name });
          const jitter = 0.85 + Math.random() * 0.3;
          const backoffMs = Math.min(1_000, Math.round(retryDecision.suggestedBackoffMs * jitter));
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
              context.signal.removeEventListener("abort", abort);
              resolve();
            }, backoffMs);
            const abort = (): void => {
              clearTimeout(timer);
              reject(new AelvoError("EXECUTION_ABORTED", "Tool retry cancelled"));
            };
            context.signal.addEventListener("abort", abort, { once: true });
          });
        }
      }
    } finally {
      if (inFlightOp !== undefined && !inFlightSettled) {
        // Yield once to allow cooperative signal handlers to settle synchronously/microtask.
        await Promise.resolve();
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      if (inFlightOp !== undefined && !inFlightSettled) {
        // Non-cooperative operation is still running in the background: retain both lock
        // and concurrency slot until it finishes, quarantine mutating targets, and
        // invalidate caches on late completion without overwriting newer state.
        const mutates = tool.destructive || !tool.idempotent || tool.resourceLockMode !== "read";
        lease.markUnsettled(mutates, `Non-cooperative ${call.name} remained active after abort/timeout`);
        metrics?.record("tool.unsettled", 1, { tool: call.name });
        const trackedPaths = [...paths];
        inFlightOp.finally(() => {
          if (mutates) {
            this.invalidateOverlapping(trackedPaths);
          }
          lease.release();
        });
      } else {
        lease.release();
      }
    }

    const error = lastError ?? new AelvoError("EXECUTION_FAILED", "Tool execution failed");
    const timedOutFinal = error.code === "EXECUTION_TIMEOUT";
    const uncertainTimeout = timedOutFinal && (tool.destructive || !tool.idempotent);
    const unavailableFinal = error.code === "SANDBOX_UNAVAILABLE" || error.code === "TOOL_UNAVAILABLE";
    const resultStatus: DetailedToolExecutionStatus = uncertainTimeout
      ? "effect_uncertain"
      : timedOutFinal
        ? "timed_out"
        : unavailableFinal
          ? "unavailable"
          : "failed";

    const auditEventId = audit.record({
      runId: context.runId,
      sessionId: context.sessionId,
      executionId,
      origin,
      actor,
      action: call.name,
      capability: tool.capability,
      resource,
      scope: decision.scope,
      decision: uncertainTimeout ? "effect_uncertain" : "failed",
      decisionReason: error.message,
      riskLevel: decision.riskLevel,
      ...(redeemedApprovalId === undefined ? {} : { approvalId: redeemedApprovalId }),
      executionStatus: unavailableFinal ? "unavailable" : timedOutFinal ? "timed_out" : "failed",
      verified: false,
      detail: { requestId, attempts, queueWaitMs, code: error.code, effectUncertain: uncertainTimeout },
    });

    return this.buildFailureRecord({
      call,
      requestId,
      executionId,
      origin,
      code: error.code,
      message: uncertainTimeout
        ? `${error.message} (external side effect uncertain)`
        : error.message,
      started,
      attempts,
      queueWaitMs,
      resultStatus,
      sideEffectCertainty: uncertainTimeout ? "uncertain" : "certain_none",
      cancellationOutcome,
      verificationStatus: verificationStatus === "failed" ? "failed" : "not_applicable",
      auditEventId,
      cacheStatus: cacheEligible ? "miss" : options.bypassCache ? "bypassed" : "ineligible",
    });
  }

  private async runOnce(
    call: ToolCall,
    tool: AnyTool,
    input: unknown,
    context: ToolContext,
    timeoutMs: number,
    onOp?: (op: Promise<unknown>) => void,
  ): Promise<{ outcome: ToolOutcome; verificationStatus: VerificationStatus }> {
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(timeoutMs)]);
    const scopedContext: ToolContext = { ...context, signal };
    const execStart = performance.now();
    const op = tool.execute(input, scopedContext);
    onOp?.(op);
    const outcome = await this.withAbort(op, signal, timeoutMs);
    this.options.metrics?.record("tool.execution_ms", performance.now() - execStart, { tool: call.name });

    const parsed = ToolOutcomeSchema.safeParse(outcome);
    if (!parsed.success) {
      throw new AelvoError("EVIDENCE_MISSING", "Tool returned an invalid or evidence-free outcome", {
        details: { issues: parsed.error.issues.map((issue) => issue.message) },
      });
    }

    if (tool.outputSchema !== undefined) {
      const outputCheck = tool.outputSchema.safeParse(parsed.data.data);
      if (!outputCheck.success) {
        throw new AelvoError("VERIFICATION_FAILED", "Tool output data violated its declared output schema", {
          details: { tool: call.name, issues: outputCheck.error.issues.map((issue) => issue.message) },
        });
      }
    }

    let verificationStatus: VerificationStatus = tool.verificationMode === "evidence_only" ? "verified" : "skipped";
    if (tool.verify !== undefined) {
      const verifyStart = performance.now();
      const verification = await this.withAbort(
        tool.verify(input, parsed.data, scopedContext),
        signal,
        timeoutMs,
      );
      this.options.metrics?.record("tool.verification_ms", performance.now() - verifyStart, { tool: call.name });
      if (!verification.ok) {
        throw new AelvoError("VERIFICATION_FAILED", `Verification failed: ${verification.detail}`, {
          details: { tool: call.name, verification: verification.detail },
        });
      }
      verificationStatus = "verified";
    }

    const redactedOutcome: ToolOutcome = {
      summary: typeof redactValue(parsed.data.summary) === "string" ? (redactValue(parsed.data.summary) as string) : parsed.data.summary,
      data: redactValue(parsed.data.data),
      evidence: redactValue(parsed.data.evidence) as ToolOutcome["evidence"],
    };
    return { outcome: redactedOutcome, verificationStatus };
  }

  /** Race an operation against abort/timeout without leaking a pending promise. */
  private withAbort<T>(operation: Promise<T>, signal: AbortSignal, timeoutMs: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const finish = (callback: () => void): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        callback();
      };
      const onAbort = (): void => {
        const timedOut = signal.reason instanceof Error && signal.reason.name === "TimeoutError";
        finish(() =>
          reject(
            new AelvoError(
              timedOut ? "EXECUTION_TIMEOUT" : "EXECUTION_ABORTED",
              timedOut ? `Tool exceeded its ${timeoutMs}ms timeout` : "Tool execution was cancelled",
              { retryable: timedOut },
            ),
          ),
        );
      };
      signal.addEventListener("abort", onAbort, { once: true });
      operation.then(
        (value) => finish(() => resolve(value)),
        (error: unknown) => finish(() => reject(error)),
      );
    });
  }

  private computeCacheKey(
    toolName: string,
    canonicalPaths: readonly string[],
    input: unknown,
    decision: PolicyDecision,
    actor: string,
    origin: RequestOrigin,
    sessionId: string,
  ): string {
    const includePrincipal = decision.scope !== "workspace";
    let normalizedArgs = input;
    if (
      input !== null &&
      typeof input === "object" &&
      !Array.isArray(input) &&
      typeof (input as Record<string, unknown>)["path"] === "string" &&
      canonicalPaths.length === 1
    ) {
      normalizedArgs = { ...(input as Record<string, unknown>), path: canonicalPaths[0] };
    }
    return sha256(
      canonicalJson({
        tool: toolName,
        paths: canonicalPaths,
        arguments: normalizedArgs,
        scope: decision.scope,
        policyEpoch: decision.policyEpoch,
        autonomy: this.options.policy.autonomy,
        ...(includePrincipal ? { actor, origin, sessionId } : {}),
      }),
    );
  }

  private captureFileSnapshots(rawPaths: readonly string[]): FileSnapshot[] {
    const snaps: FileSnapshot[] = [];
    for (const p of rawPaths) {
      try {
        const st = statSync(p);
        snaps.push({
          path: p,
          size: st.size,
          mtimeMs: st.mtimeMs,
          isFile: st.isFile(),
        });
      } catch {
        // Unstatable target is treated as unverified and will miss cleanly on next check.
        snaps.push({ path: p, size: -1, mtimeMs: -1, isFile: true });
      }
    }
    return snaps;
  }

  private isFresh(entry: CacheEntry): boolean {
    if (
      entry.expiresAtMs <= Date.now() ||
      entry.policyEpoch !== this.options.policy.policyEpoch ||
      entry.autonomy !== this.options.policy.autonomy
    ) {
      return false;
    }
    if (entry.capability === "fs.read" && entry.fileSnapshots !== undefined) {
      for (const snap of entry.fileSnapshots) {
        if (!snap.isFile) continue;
        try {
          const st = statSync(snap.path);
          if (!st.isFile() || st.size !== snap.size || st.mtimeMs !== snap.mtimeMs) {
            return false;
          }
        } catch {
          return false;
        }
      }
    }
    return true;
  }

  private getCached(key: string, decision: PolicyDecision): CacheEntry | undefined {
    const entry = this.cache.get(key);
    if (entry === undefined) return undefined;
    if (!this.isFresh(entry) || entry.policyEpoch !== decision.policyEpoch) {
      this.cache.delete(key);
      return undefined;
    }
    // LRU touch: re-insert to move key to tail.
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry;
  }

  private putCache(key: string, entry: CacheEntry): void {
    if (this.cache.has(key)) {
      this.cache.delete(key);
    } else if (this.cache.size >= this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) {
        this.cache.delete(oldest);
        this.cacheEvictions += 1;
      }
    }
    this.cache.set(key, entry);
  }

  /** Invalidate cache entries whose canonical paths overlap a mutation target. */
  invalidateOverlapping(mutatedPaths: readonly string[]): number {
    const normalizedMutated = normalizeLockPaths(mutatedPaths);
    if (normalizedMutated.length === 0) {
      return this.invalidateCache();
    }
    let removed = 0;
    for (const [key, entry] of this.cache) {
      if (entry.paths.length === 0 || cachePathsOverlap(normalizedMutated, entry.paths)) {
        this.cache.delete(key);
        removed += 1;
      }
    }
    if (removed > 0) {
      this.cacheInvalidations += removed;
      this.options.metrics?.record("tool.cache.invalidate", removed);
    }
    return removed;
  }

  invalidateCache(toolName?: string): number {
    if (toolName === undefined) {
      const count = this.cache.size;
      this.cache.clear();
      if (count > 0) {
        this.cacheInvalidations += count;
        this.options.metrics?.record("tool.cache.invalidate", count);
      }
      return count;
    }
    let removed = 0;
    for (const [key, entry] of this.cache) {
      if (entry.toolName === toolName) {
        this.cache.delete(key);
        removed += 1;
      }
    }
    if (removed > 0) {
      this.cacheInvalidations += removed;
      this.options.metrics?.record("tool.cache.invalidate", removed);
    }
    return removed;
  }

  cacheSize(): number {
    return this.cache.size;
  }

  resetCircuit(toolName?: string): void {
    this.coordinator.resetCircuit(toolName);
  }

  /** Reconcile quarantined resources after unsettled or uncertain effects are verified. */
  reconcileQuarantine(path?: string): number {
    this.invalidateCache();
    return this.coordinator.reconcile(path);
  }

  stats(): ToolExecutorStats {
    return {
      coordinator: this.coordinator.stats(),
      cache: {
        size: this.cache.size,
        maxEntries: this.maxCacheEntries,
        hits: this.cacheHits,
        misses: this.cacheMisses,
        evictions: this.cacheEvictions,
        invalidations: this.cacheInvalidations,
      },
      totals: {
        dispatched: this.totalDispatched,
        succeeded: this.totalSucceeded,
        failed: this.totalFailed,
        denied: this.totalDenied,
        cancelled: this.totalCancelled,
        retries: this.totalRetries,
      },
    };
  }

  private buildFailureRecord(params: {
    call: ToolCall;
    requestId: string;
    executionId: string;
    origin: RequestOrigin;
    code: string;
    message: string;
    started: number;
    attempts: number;
    queueWaitMs: number;
    status?: "denied" | "failed";
    resultStatus: DetailedToolExecutionStatus;
    sideEffectCertainty: SideEffectCertainty;
    cancellationOutcome: CancellationOutcome;
    verificationStatus: VerificationStatus;
    auditEventId: string;
    cacheStatus?: "miss" | "bypassed" | "ineligible";
  }): ToolExecutionRecord {
    const durationMs = Math.round(performance.now() - params.started);
    const status = params.status ?? (params.resultStatus === "denied" ? ("denied" as const) : ("failed" as const));
    if (status === "denied") {
      this.totalDenied += 1;
    } else {
      this.totalFailed += 1;
    }
    this.options.metrics?.record("tool.execution", durationMs, {
      tool: params.call.name,
      status,
    });
    this.options.metrics?.record("tool.dispatch_ms", durationMs, {
      tool: params.call.name,
      cached: "false",
    });
    return {
      call: params.call,
      status,
      resultStatus: params.resultStatus,
      requestId: params.requestId,
      executionId: params.executionId,
      origin: params.origin,
      error: { code: params.code, message: params.message },
      durationMs,
      queueWaitMs: params.queueWaitMs,
      attempts: params.attempts,
      cached: false,
      cacheStatus: params.cacheStatus ?? "ineligible",
      verificationStatus: params.verificationStatus,
      sideEffectCertainty: params.sideEffectCertainty,
      cancellationOutcome: params.cancellationOutcome,
      auditEventId: params.auditEventId,
    };
  }
}

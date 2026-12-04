import type { z } from "zod";
import type {
  Capability,
  ExecutionStrategy,
  RequestOrigin,
  RiskLevel,
  ToolCategory,
  ToolOutcome,
  VerificationResult,
} from "../../shared/contracts/index.js";

export type ResourceLockMode = "none" | "read" | "write" | "exclusive";

export type VerificationMode = "read_back" | "postcondition" | "evidence_only";

export interface ToolAvailabilityStatus {
  available: boolean;
  reason?: string;
}

export interface ToolRetrySpec {
  retryable?: boolean;
  maxRetries?: number;
  retryOn?: readonly RegExp[];
}

export interface ToolContext {
  runId: string;
  sessionId: string;
  signal: AbortSignal;
  userInitiated: boolean;
  origin?: RequestOrigin;
  taskId?: string;
}

export interface ToolDefinition<Input, Output = unknown> {
  name: string;
  description: string;
  category?: ToolCategory;
  tags?: readonly string[];
  capability: Capability;
  destructive: boolean;
  idempotent: boolean;
  inputSchema: z.ZodType<Input>;
  jsonInputSchema?: Record<string, unknown>;
  outputSchema?: z.ZodType<Output>;
  supportedStrategies?: readonly ExecutionStrategy[];
  riskHint?: RiskLevel;
  resourceLockMode?: ResourceLockMode;
  maxConcurrent?: number;
  priority?: number;
  cancellable?: boolean;
  verificationMode?: VerificationMode;
  platforms?: readonly NodeJS.Platform[];
  retryPolicy?: ToolRetrySpec;
  isAvailable?: () => ToolAvailabilityStatus;
  /** Human-readable target for audit and approval records. */
  resource(input: Input): string;
  /** Canonical absolute paths this call may touch; used by policy and resource locking. */
  paths(input: Input): string[];
  summary(input: Input): string;
  execute(input: Input, context: ToolContext): Promise<ToolOutcome>;
  /** Independent read-back or postcondition check; a tool without it must still return evidence. */
  verify?(input: Input, outcome: ToolOutcome, context: ToolContext): Promise<VerificationResult>;
  timeoutMs?: number;
  /** TTL for idempotent read-result caching; omitted means no caching. */
  cacheTtlMs?: number;
}

/** Type-erased tool stored in the registry. Inputs are validated on entry. */
export interface AnyTool {
  name: string;
  description: string;
  category: ToolCategory;
  tags: readonly string[];
  capability: Capability;
  destructive: boolean;
  idempotent: boolean;
  inputSchema: z.ZodType;
  jsonInputSchema?: Record<string, unknown>;
  outputSchema?: z.ZodType;
  supportedStrategies: readonly ExecutionStrategy[];
  riskHint?: RiskLevel;
  resourceLockMode: ResourceLockMode;
  maxConcurrent?: number;
  priority: number;
  cancellable: boolean;
  verificationMode: VerificationMode;
  platforms?: readonly NodeJS.Platform[];
  retryPolicy?: ToolRetrySpec;
  isAvailable?: () => ToolAvailabilityStatus;
  resource(input: unknown): string;
  paths(input: unknown): string[];
  summary(input: unknown): string;
  execute(input: unknown, context: ToolContext): Promise<ToolOutcome>;
  verify?(input: unknown, outcome: ToolOutcome, context: ToolContext): Promise<VerificationResult>;
  timeoutMs?: number;
  cacheTtlMs?: number;
}

function inferLockMode(capability: Capability, destructive: boolean, idempotent: boolean): ResourceLockMode {
  if (capability === "fs.read" && idempotent && !destructive) return "read";
  if (
    capability === "fs.write" ||
    capability === "fs.delete" ||
    capability === "fs.move" ||
    destructive
  ) {
    return "write";
  }
  return "none";
}

export function defineTool<Input, Output = unknown>(definition: ToolDefinition<Input, Output>): AnyTool {
  const erased: AnyTool = {
    name: definition.name,
    description: definition.description,
    category: definition.category ?? "utility",
    tags: [...(definition.tags ?? [])],
    capability: definition.capability,
    destructive: definition.destructive,
    idempotent: definition.idempotent,
    inputSchema: definition.inputSchema,
    supportedStrategies: definition.supportedStrategies
      ? [...definition.supportedStrategies]
      : definition.destructive
        ? ["direct", "queued", "conditional"]
        : ["direct", "queued", "parallel", "conditional"],
    resourceLockMode:
      definition.resourceLockMode ?? inferLockMode(definition.capability, definition.destructive, definition.idempotent),
    priority: definition.priority ?? (definition.destructive ? 0 : 1),
    cancellable: definition.cancellable ?? true,
    verificationMode:
      definition.verificationMode ?? (definition.verify !== undefined ? "read_back" : "evidence_only"),
    resource: (input) => definition.resource(input as Input),
    paths: (input) => definition.paths(input as Input),
    summary: (input) => definition.summary(input as Input),
    execute: (input, context) => definition.execute(input as Input, context),
    ...(definition.jsonInputSchema === undefined ? {} : { jsonInputSchema: definition.jsonInputSchema }),
    ...(definition.outputSchema === undefined ? {} : { outputSchema: definition.outputSchema }),
    ...(definition.riskHint === undefined ? {} : { riskHint: definition.riskHint }),
    ...(definition.maxConcurrent === undefined ? {} : { maxConcurrent: definition.maxConcurrent }),
    ...(definition.platforms === undefined ? {} : { platforms: [...definition.platforms] }),
    ...(definition.retryPolicy === undefined ? {} : { retryPolicy: definition.retryPolicy }),
    ...(definition.isAvailable === undefined ? {} : { isAvailable: definition.isAvailable }),
    ...(definition.timeoutMs === undefined ? {} : { timeoutMs: definition.timeoutMs }),
    ...(definition.cacheTtlMs === undefined ? {} : { cacheTtlMs: definition.cacheTtlMs }),
  };
  if (definition.verify !== undefined) {
    erased.verify = (input, outcome, context) =>
      definition.verify === undefined
        ? Promise.resolve({ ok: true, detail: "no verifier" })
        : definition.verify(input as Input, outcome, context);
  }
  return erased;
}

/** JSON-schema-like description sent to the model. */
export interface ToolDescriptor {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

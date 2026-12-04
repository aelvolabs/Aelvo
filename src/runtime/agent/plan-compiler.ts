import type { ToolRegistry } from "../../tools/registry/registry.js";
import type { ResourceLockMode } from "../../tools/registry/types.js";
import type { ProviderGateway } from "../../intelligence/providers/types.js";
import {
  ExecutionGraph,
  NodeDefinition,
  OutputContract,
  RetryPolicy,
  type Criticality,
  type NodeType,
} from "../execution/graph.js";
import type { ObjectiveBudgets } from "./objective.js";

export type SideEffectClassification =
  | "read_only"
  | "idempotent"
  | "conditionally_idempotent"
  | "non_idempotent";

export interface InputBinding {
  /** Target field path on `input` (e.g. `"content"`). */
  readonly targetField: string;
  /** Upstream node ID whose output supplies the value. */
  readonly fromNodeId: string;
  /** Source field path on upstream node output (omit for full output). */
  readonly sourceField?: string;
}

export interface VerificationSpec {
  readonly method: "none" | "non_empty" | "output_schema" | "fs_exists" | "fs_contains" | "custom";
  readonly targetPath?: string;
  readonly expectedSubstring?: string;
  readonly requiredFields?: readonly string[];
}

export interface ResourceClaim {
  readonly paths: readonly string[];
  readonly lockMode: ResourceLockMode;
}

export interface ExecutablePlanNode {
  readonly id: string;
  readonly objective: string;
  readonly operation: NodeType;
  readonly toolName?: string;
  readonly input: Record<string, unknown>;
  readonly inputBindings?: readonly InputBinding[];
  readonly dependencies: readonly string[];
  readonly expectedOutputs?: readonly string[];
  readonly successCriteria: string;
  readonly verification?: VerificationSpec;
  readonly resourceClaims?: ResourceClaim;
  readonly timeoutMs?: number;
  readonly estimatedDurationMs?: number;
  readonly estimatedSteps?: number;
  readonly retryPolicy?: {
    readonly maxRetries?: number;
    readonly baseDelayMs?: number;
    readonly strategy?: "fixed" | "linear" | "exponential";
  };
  readonly sideEffect?: SideEffectClassification;
  readonly requiresApproval?: boolean;
  readonly criticality?: Criticality;
  readonly priority?: number;
}

export interface ExecutablePlan {
  readonly id: string;
  readonly goal: string;
  readonly nodes: readonly ExecutablePlanNode[];
  readonly budgets: ObjectiveBudgets;
  readonly successConditions: readonly string[];
}

export interface PlanValidationError {
  readonly code:
    | "EMPTY_PLAN"
    | "DUPLICATE_NODE_ID"
    | "MISSING_DEPENDENCY"
    | "SELF_DEPENDENCY"
    | "CYCLE_DETECTED"
    | "UNSUPPORTED_TOOL"
    | "INVALID_TOOL_INPUT"
    | "INVALID_BINDING"
    | "INVALID_BUDGET"
    | "MISSING_SUCCESS_CRITERIA";
  readonly nodeId?: string;
  readonly message: string;
}

export interface PlanValidationResult {
  readonly valid: boolean;
  readonly errors: readonly PlanValidationError[];
  readonly topologicalOrder: readonly string[];
}

/**
 * Deterministic validation of an `ExecutablePlan` before graph compilation.
 * Checks unique IDs, dependency validity, DAG acyclicity (Kahn's algorithm),
 * tool existence, Zod input schema compatibility, input bindings, budgets,
 * and success criteria.
 */
export function validateExecutablePlan(
  plan: ExecutablePlan,
  registry?: ToolRegistry,
): PlanValidationResult {
  const errors: PlanValidationError[] = [];

  if (plan.nodes.length === 0) {
    errors.push({ code: "EMPTY_PLAN", message: "ExecutablePlan must contain at least one node" });
    return { valid: false, errors, topologicalOrder: [] };
  }

  if (
    !Number.isFinite(plan.budgets.maxToolCalls) ||
    plan.budgets.maxToolCalls <= 0 ||
    !Number.isFinite(plan.budgets.wallClockMs) ||
    plan.budgets.wallClockMs <= 0
  ) {
    errors.push({ code: "INVALID_BUDGET", message: "Plan budgets must be finite positive numbers" });
  }

  if (plan.successConditions.length === 0) {
    errors.push({ code: "MISSING_SUCCESS_CRITERIA", message: "Plan must define at least one success condition" });
  }

  const nodeMap = new Map<string, ExecutablePlanNode>();
  for (const node of plan.nodes) {
    if (nodeMap.has(node.id)) {
      errors.push({
        code: "DUPLICATE_NODE_ID",
        nodeId: node.id,
        message: `Duplicate node id "${node.id}"`,
      });
    } else {
      nodeMap.set(node.id, node);
    }
    if (!node.successCriteria || node.successCriteria.trim().length === 0) {
      errors.push({
        code: "MISSING_SUCCESS_CRITERIA",
        nodeId: node.id,
        message: `Node "${node.id}" is missing successCriteria`,
      });
    }
  }

  // Dependency & binding checks
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const node of nodeMap.values()) {
    inDegree.set(node.id, 0);
    dependents.set(node.id, []);
  }

  for (const node of nodeMap.values()) {
    const seenDeps = new Set<string>();
    for (const dep of node.dependencies) {
      if (dep === node.id) {
        errors.push({
          code: "SELF_DEPENDENCY",
          nodeId: node.id,
          message: `Node "${node.id}" cannot depend on itself`,
        });
        continue;
      }
      if (!nodeMap.has(dep)) {
        errors.push({
          code: "MISSING_DEPENDENCY",
          nodeId: node.id,
          message: `Node "${node.id}" depends on unknown node "${dep}"`,
        });
        continue;
      }
      if (!seenDeps.has(dep)) {
        seenDeps.add(dep);
        inDegree.set(node.id, (inDegree.get(node.id) ?? 0) + 1);
        dependents.get(dep)!.push(node.id);
      }
    }

    for (const binding of node.inputBindings ?? []) {
      if (!nodeMap.has(binding.fromNodeId)) {
        errors.push({
          code: "INVALID_BINDING",
          nodeId: node.id,
          message: `Node "${node.id}" binding references unknown node "${binding.fromNodeId}"`,
        });
      } else if (!seenDeps.has(binding.fromNodeId)) {
        errors.push({
          code: "INVALID_BINDING",
          nodeId: node.id,
          message: `Node "${node.id}" binding from "${binding.fromNodeId}" requires a dependency edge`,
        });
      }
    }

    if (node.operation === "tool_call") {
      if (!node.toolName) {
        errors.push({
          code: "UNSUPPORTED_TOOL",
          nodeId: node.id,
          message: `Tool node "${node.id}" is missing toolName`,
        });
      } else if (registry !== undefined) {
        const tool = registry.get(node.toolName);
        if (tool === undefined) {
          errors.push({
            code: "UNSUPPORTED_TOOL",
            nodeId: node.id,
            message: `Unknown tool "${node.toolName}" on node "${node.id}"`,
          });
        } else if ((node.inputBindings?.length ?? 0) === 0) {
          const parsed = tool.inputSchema.safeParse(node.input);
          if (!parsed.success) {
            errors.push({
              code: "INVALID_TOOL_INPUT",
              nodeId: node.id,
              message: `Invalid arguments for "${node.toolName}" on node "${node.id}": ${parsed.error.issues.map((i) => i.message).join("; ")}`,
            });
          }
        }
      }
    }
  }

  // Kahn's topological sort
  const queue: string[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) queue.push(id);
  }
  const order: string[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    order.push(id);
    for (const next of dependents.get(id) ?? []) {
      const nextDeg = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) queue.push(next);
    }
  }

  if (order.length !== nodeMap.size) {
    errors.push({
      code: "CYCLE_DETECTED",
      message: "ExecutablePlan contains a dependency cycle",
    });
  }

  return {
    valid: errors.length === 0,
    errors,
    topologicalOrder: order,
  };
}

/**
 * Compile a validated `ExecutablePlan` into an `ExecutionGraph`.
 */
export function compilePlanToGraph(plan: ExecutablePlan): ExecutionGraph {
  const graph = new ExecutionGraph(plan.id, plan.goal, plan.budgets.maxToolCalls);
  for (const n of plan.nodes) {
    const node = new NodeDefinition({
      id: n.id,
      nodeType: n.operation,
      description: n.objective,
      criticality: n.criticality ?? "important",
      ...(n.toolName === undefined ? {} : { toolName: n.toolName }),
      args: n.input,
      estimatedSteps: n.estimatedSteps ?? 1,
      estimatedDurationMs: n.estimatedDurationMs ?? 1_000,
      priority: n.priority ?? 0,
      retryBudget: n.retryPolicy?.maxRetries ?? (n.sideEffect === "non_idempotent" ? 0 : 1),
      retryPolicy: new RetryPolicy({
        maxRetries: n.retryPolicy?.maxRetries ?? (n.sideEffect === "non_idempotent" ? 0 : 1),
        baseDelayMs: n.retryPolicy?.baseDelayMs ?? 100,
        delayStrategy: n.retryPolicy?.strategy ?? "exponential",
      }),
      ...(n.verification?.requiredFields && n.verification.requiredFields.length > 0
        ? { outputContract: new OutputContract({ requiredFields: [...n.verification.requiredFields] }) }
        : {}),
      metadata: {
        ...(n.toolName === undefined ? {} : { toolName: n.toolName }),
        input: n.input,
        ...(n.inputBindings === undefined ? {} : { inputBindings: n.inputBindings }),
        successCriteria: n.successCriteria,
        ...(n.verification === undefined ? {} : { verification: n.verification }),
        ...(n.resourceClaims === undefined ? {} : { resourceClaims: n.resourceClaims }),
        sideEffect: n.sideEffect ?? "conditionally_idempotent",
        requiresApproval: n.requiresApproval ?? false,
      },
    });
    graph.addNode(node);
  }

  for (const n of plan.nodes) {
    for (const dep of n.dependencies) {
      graph.connect(dep, n.id);
    }
  }

  // Validate acyclicity immediately
  graph.topologicalSort();
  return graph;
}

/**
 * Optional model-assisted structured plan synthesis with bounded repair (max 2 attempts).
 * Only used for complex structured-graph planning when explicitly invoked.
 */
export async function synthesizePlanWithModel(params: {
  readonly planId: string;
  readonly goal: string;
  readonly gateway: ProviderGateway;
  readonly registry: ToolRegistry;
  readonly budgets: ObjectiveBudgets;
  readonly maxRepairAttempts?: number;
}): Promise<{ plan: ExecutablePlan; validation: PlanValidationResult; attempts: number }> {
  const maxAttempts = Math.min(Math.max(params.maxRepairAttempts ?? 2, 1), 3);
  const toolList = params.registry
    .descriptors()
    .map((t) => `- ${t.name}: ${t.description}`)
    .join("\n");

  const schema: Record<string, unknown> = {
    type: "object",
    properties: {
      nodes: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            objective: { type: "string" },
            operation: { type: "string", enum: ["memory_query", "tool_call", "verification", "decision", "synthesis"] },
            toolName: { type: "string" },
            input: { type: "object" },
            dependencies: { type: "array", items: { type: "string" } },
            successCriteria: { type: "string" },
            criticality: { type: "string", enum: ["critical", "important", "optional"] },
          },
          required: ["id", "objective", "operation", "input", "dependencies", "successCriteria"],
        },
      },
      successConditions: { type: "array", items: { type: "string" } },
    },
    required: ["nodes", "successConditions"],
  };

  let feedback = "";
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const prompt =
      `Goal: ${params.goal}\n\nAvailable tools:\n${toolList}\n\n` +
      `Return a valid DAG JSON plan with nodes and successConditions.` +
      (feedback.length > 0 ? `\n\nFix these validation errors from the previous plan:\n${feedback}` : "");

    const res = await params.gateway.generate({
      system: "You synthesize structured, acyclic execution plans as strict JSON.",
      messages: [{ role: "user", parts: [{ kind: "text", text: prompt }] }],
      tools: [],
      structuredOutput: { jsonSchema: schema, schemaName: "ExecutablePlan" },
    });

    const parsed = JSON.parse(res.text) as {
      nodes?: ExecutablePlanNode[];
      successConditions?: string[];
    };
    const plan: ExecutablePlan = {
      id: params.planId,
      goal: params.goal,
      nodes: parsed.nodes ?? [],
      budgets: params.budgets,
      successConditions: parsed.successConditions ?? ["All critical nodes verified"],
    };
    const validation = validateExecutablePlan(plan, params.registry);
    if (validation.valid) {
      return { plan, validation, attempts: attempt };
    }
    feedback = validation.errors.map((e) => `[${e.code}] ${e.message}`).join("\n");
  }

  throw new Error(`Model plan synthesis failed validation after ${maxAttempts} attempts: ${feedback}`);
}

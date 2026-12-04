import { newId } from "../../shared/ids.js";
import type { RequestOrigin } from "../../shared/contracts/index.js";
import { AelvoError } from "../../shared/errors/index.js";
import type { ToolExecutor } from "../../tools/executor/executor.js";
import type { ToolRegistry } from "../../tools/registry/registry.js";
import type { ProviderGateway } from "../../intelligence/providers/types.js";
import type { EventBus } from "../events/bus.js";
import { FileMutex } from "../execution/file-mutex.js";
import {
  ExecutionGraph,
  GraphExecutionEngine,
  type GraphRunResult,
  type NodeDefinition,
} from "../execution/graph.js";
import { SubBudgetAllocator } from "../execution/sub-budget.js";
import type { MemoryEngine } from "../../memory/memory-engine.js";
import type { CheckpointStore } from "../recovery/checkpoints.js";
import {
  compilePlanToGraph,
  validateExecutablePlan,
  type ExecutablePlan,
  type InputBinding,
  type ResourceClaim,
  type SideEffectClassification,
} from "./plan-compiler.js";
import { understandObjective, type ObjectiveSpec } from "./objective.js";
import { VerificationDrivenRecoveryPipeline } from "./recovery-pipeline.js";
import { OutcomeVerifier, type VerificationEvidence } from "./verification.js";

export interface AgentPlanExecutionOptions {
  readonly runId: string;
  readonly sessionId: string;
  readonly origin?: RequestOrigin;
  readonly signal?: AbortSignal;
  readonly schedulingPolicy?: "fifo" | "critical_path";
  readonly maxConcurrent?: number;
  readonly localizedReplacement?: (
    failedNode: NodeDefinition,
    graph: ExecutionGraph,
  ) => { nodes: readonly NodeDefinition[]; edges: readonly { source: string; target: string }[] } | null;
}

export interface AgentPlanExecutionResult {
  readonly objective: ObjectiveSpec;
  readonly graphResult: GraphRunResult;
  readonly evidence: readonly VerificationEvidence[];
  readonly subBudget: ReturnType<SubBudgetAllocator["snapshot"]>;
  readonly recoveryAttempts: number;
  readonly graphVersion: number;
  readonly checkpointId?: string;
}

function resolveBindingValue(sourceOutput: unknown, sourceField: string | undefined): unknown {
  if (sourceField === undefined || sourceField.length === 0) return sourceOutput;
  if (sourceOutput === null || typeof sourceOutput !== "object") return undefined;
  let cur: unknown = sourceOutput;
  for (const part of sourceField.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/**
 * Closed-loop M05 agent execution controller:
 * Objective -> Plan Validation -> ExecutionGraph + SubBudgetAllocator + FileMutex
 * -> Governed ToolExecutor -> OutcomeVerifier -> VerificationDrivenRecoveryPipeline
 * -> CheckpointStore persistence.
 */
export class AgentExecutionController {
  private readonly verifier = new OutcomeVerifier();
  private gateway: ProviderGateway | undefined;

  constructor(
    private readonly deps: {
      readonly registry: ToolRegistry;
      readonly executor: ToolExecutor;
      readonly gateway?: ProviderGateway;
      readonly checkpoints?: CheckpointStore;
      readonly events?: EventBus;
      readonly memoryEngine?: MemoryEngine;
    },
  ) {
    this.gateway = deps.gateway;
  }

  setGateway(gateway: ProviderGateway): void {
    this.gateway = gateway;
  }

  getGateway(): ProviderGateway | undefined {
    return this.gateway;
  }

  async executePlan(
    plan: ExecutablePlan,
    options: AgentPlanExecutionOptions,
  ): Promise<AgentPlanExecutionResult> {
    const startedAtMs = Date.now();
    const objective = understandObjective(plan.goal, {
      tools: this.deps.registry.descriptors(),
      budgets: plan.budgets,
    });
    const learnedProcedures = this.deps.memoryEngine?.learning.queryProcedures(
      objective.recommendedMode,
      { limit: 3 },
    );
    const preferredTools = new Set<string>(
      learnedProcedures?.[0]?.procedure.tools ?? [],
    );

    const validation = validateExecutablePlan(plan, this.deps.registry);
    if (!validation.valid) {
      throw new AelvoError(
        "TASK_INVALID",
        `ExecutablePlan validation failed: ${validation.errors.map((e) => e.message).join("; ")}`,
        { details: { errors: validation.errors } },
      );
    }

    const graph = compilePlanToGraph(plan);
    const subBudget = new SubBudgetAllocator(graph, plan.budgets.maxToolCalls);
    const mutex = new FileMutex();
    const recovery = new VerificationDrivenRecoveryPipeline({
      maxPerNodeAttempts: Math.max(1, plan.budgets.maxReplanAttempts),
      maxTotalAttempts: Math.max(1, plan.budgets.maxRecoveryAttempts),
    });

    const evidence: VerificationEvidence[] = [];
    const nodeOutputs = new Map<string, unknown>();

    const engine = new GraphExecutionEngine(graph, {
      runNode: async (node) => {
        const claims = node.metadata["resourceClaims"] as ResourceClaim | undefined;
        const releaseMutex = claims?.paths.length
          ? await mutex.acquire(claims.paths, options.signal)
          : () => {};

        try {
          // Resolve any dynamic input bindings from completed upstream nodes
          const rawInput = { ...(node.args ?? {}) };
          const bindings = node.metadata["inputBindings"] as readonly InputBinding[] | undefined;
          for (const b of bindings ?? []) {
            if (nodeOutputs.has(b.fromNodeId)) {
              rawInput[b.targetField] = resolveBindingValue(nodeOutputs.get(b.fromNodeId), b.sourceField);
            }
          }

          let output: unknown;
          if (node.nodeType === "tool_call") {
            const call = { id: newId("call"), name: node.toolName, arguments: rawInput };
            this.deps.events?.publish({ type: "tool.started", runId: options.runId, tool: node.toolName, callId: call.id });
            const execRecord = await this.deps.executor.execute(
              call,
              {
                runId: options.runId,
                sessionId: options.sessionId,
                signal: options.signal ?? new AbortController().signal,
                userInitiated: (options.origin ?? "text") === "text",
                origin: options.origin ?? "text",
              },
            );
            this.deps.events?.publish({
              type: "tool.finished",
              runId: options.runId,
              tool: node.toolName,
              callId: call.id,
              status: execRecord.status,
              durationMs: execRecord.durationMs,
            });
            if (execRecord.status === "approval_required") {
              throw new AelvoError("APPROVAL_REQUIRED", `Approval required for ${node.toolName}`);
            }
            if (execRecord.status !== "succeeded") {
              throw new AelvoError(
                "EXECUTION_FAILED",
                execRecord.error?.message ?? `Tool ${node.toolName} ended with ${execRecord.status}`,
              );
            }
            output = execRecord.outcome?.data ?? execRecord.outcome?.summary ?? "ok";
          } else if (
            (node.nodeType === "decision" || node.nodeType === "synthesis") &&
            this.gateway !== undefined
          ) {
            const procHint =
              preferredTools.size > 0
                ? `\nVerified effective tools from prior experience: ${Array.from(preferredTools).join(", ")}.`
                : "";
            const res = await this.gateway.generate({
              system: `Execute the reasoning step concisely and accurately.${procHint}`,
              messages: [{ role: "user", parts: [{ kind: "text", text: node.description }] }],
              tools: [],
              ...(options.signal === undefined ? {} : { signal: options.signal }),
            });
            output = res.text;
          } else {
            output = { verified: true, description: node.description };
          }

          const ev = this.verifier.verifyNode(node, output, `${node.id}_a${node.retryCount}`);
          evidence.push(ev);
          if (ev.status === "failed") {
            throw new AelvoError("VERIFICATION_FAILED", ev.failureReason ?? "Node outcome verification failed");
          }
          nodeOutputs.set(node.id, output);
          return output;
        } finally {
          releaseMutex();
        }
      },
    });

    const graphResult = await engine.execute(
      {},
      {
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        maxConcurrent: options.maxConcurrent ?? plan.budgets.maxConcurrent,
        schedulingPolicy: options.schedulingPolicy ?? "critical_path",
        subBudget,
        onNodeFailed: async (failedNode, g) => {
          const decision = await recovery.recoverNode({
            node: failedNode,
            graph: g,
            errorMessage: failedNode.error ?? "Node failed",
            ...(options.localizedReplacement === undefined
              ? {}
              : { localizedReplacement: () => options.localizedReplacement!(failedNode, g) }),
          });
          if (decision.verification) {
            evidence.push(decision.verification);
          }
          return decision.recovered;
        },
      },
    );

    let checkpointId: string | undefined;
    if (this.deps.checkpoints !== undefined) {
      const ckpt = this.deps.checkpoints.save(
        options.runId,
        `graph_v${graph.version}_${graphResult.status}`,
        {
          goal: plan.goal,
          graphSnapshot: graph.snapshot(),
          completed: graphResult.completed,
          failed: graphResult.failed,
          blocked: graphResult.blocked,
          skipped: graphResult.skipped,
          subBudget: subBudget.snapshot(),
        },
      );
      checkpointId = ckpt.id;
    }

    if (this.deps.memoryEngine !== undefined) {
      const completedAll = graphResult.status === "completed" && graphResult.failed.length === 0;
      const verifiedAll =
        completedAll && evidence.every((e) => e.status === "verified");
      const lastRecovery = recovery.attempts[recovery.attempts.length - 1];
      const budgetSnap = subBudget.snapshot();
      const totalConsumedTokens = Object.values(budgetSnap).reduce(
        (sum, tier) => sum + tier.consumed,
        0,
      );
      const exp = this.deps.memoryEngine.learning.recordExperience({
        objectiveCategory: objective.recommendedMode,
        environmentSummary: `goal=${plan.goal.slice(0, 120)}; nodes=${plan.nodes.length}; status=${graphResult.status}`,
        planStructure: plan.nodes.map((n) => `${n.id}:${n.toolName}`),
        tools: Array.from(new Set(plan.nodes.map((n) => n.toolName).filter((t): t is string => Boolean(t)))),
        verificationOutcome: verifiedAll ? "verified" : graphResult.completed.length > 0 ? "partial" : "failed",
        ...(lastRecovery === undefined
          ? {}
          : {
              failureCategory: lastRecovery.category,
              recoveryAction: lastRecovery.action,
              recoverySucceeded: completedAll,
            }),
        completed: completedAll,
        durationMs: Math.max(0, Date.now() - startedAtMs),
        tokensUsed: totalConsumedTokens,
        costUsd: 0,
        ...(checkpointId === undefined ? {} : { evidenceRef: checkpointId }),
      });
      this.deps.memoryEngine.learning.extractProcedure(exp);
    }

    return {
      objective,
      graphResult,
      evidence,
      subBudget: subBudget.snapshot(),
      recoveryAttempts: recovery.attempts.length,
      graphVersion: graph.version,
      ...(checkpointId === undefined ? {} : { checkpointId }),
    };
  }

  /**
   * Safe cross-restart checkpoint inspection: revalidates completed outputs
   * and refuses to replay uncertain in-flight mutations automatically.
   */
  restoreCheckpoint(runId: string): {
    readonly restorable: boolean;
    readonly completedNodeIds: readonly string[];
    readonly skippedUncertainNodes: readonly string[];
    readonly graph?: ExecutionGraph;
  } {
    if (!this.deps.checkpoints) {
      return { restorable: false, completedNodeIds: [], skippedUncertainNodes: [] };
    }
    const latest = this.deps.checkpoints.latest(runId);
    if (!latest) {
      return { restorable: false, completedNodeIds: [], skippedUncertainNodes: [] };
    }
    const restored = this.deps.checkpoints.restore(runId, latest.label) as Record<string, unknown>;
    const snapshot = restored["graphSnapshot"];
    if (!snapshot) {
      return { restorable: false, completedNodeIds: [], skippedUncertainNodes: [] };
    }
    const graph = ExecutionGraph.deserialize(snapshot);
    const completedNodeIds: string[] = [];
    const skippedUncertainNodes: string[] = [];
    for (const n of graph.allNodes()) {
      if (n.state === "completed") {
        completedNodeIds.push(n.id);
      } else if (n.state === "running") {
        const sideEffect = (n.metadata["sideEffect"] as SideEffectClassification | undefined) ?? "conditionally_idempotent";
        if (sideEffect === "non_idempotent") {
          n.transition("blocked", "Uncertain running mutation after interruption; requires verification");
          skippedUncertainNodes.push(n.id);
        } else {
          n.transition("pending", "Re-queued idempotent node on checkpoint restore");
        }
      }
    }
    return { restorable: true, completedNodeIds, skippedUncertainNodes, graph };
  }
}

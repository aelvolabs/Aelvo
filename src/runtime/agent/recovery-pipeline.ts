import type { ExecutionGraph, NodeDefinition } from "../execution/graph.js";
import type { SideEffectClassification } from "./plan-compiler.js";
import { OutcomeVerifier, type VerificationEvidence } from "./verification.js";

export type AgentFailureCategory =
  | "invalid_plan"
  | "invalid_args"
  | "unsupported_capability"
  | "missing_dependency"
  | "missing_resource"
  | "permission_denied"
  | "approval_rejected"
  | "auth_blocked"
  | "transient_network"
  | "quota_exhausted"
  | "resource_exhausted"
  | "timeout"
  | "cancelled"
  | "tool_failed"
  | "verification_failed"
  | "partial_side_effect"
  | "unknown_side_effect"
  | "irrecoverable";

export type TaskRecoveryAction =
  | "retry"
  | "repair_args"
  | "refresh_state"
  | "revalidate_deps"
  | "alternative_tool"
  | "replace_node"
  | "inject_recovery_node"
  | "recompute_downstream"
  | "skip_optional"
  | "request_approval"
  | "report_blocker"
  | "abort";

export interface RecoveryDecision {
  readonly category: AgentFailureCategory;
  readonly action: TaskRecoveryAction;
  readonly reason: string;
  readonly loopDetected: boolean;
  readonly recovered: boolean;
  readonly verification?: VerificationEvidence;
}

export interface RecoveryAttemptRecord {
  readonly nodeId: string;
  readonly category: AgentFailureCategory;
  readonly action: TaskRecoveryAction;
  readonly signature: string;
  readonly at: string;
}

export function classifyAgentFailure(
  errorMessage: string,
  sideEffect: SideEffectClassification = "conditionally_idempotent",
): AgentFailureCategory {
  const lower = errorMessage.toLowerCase();
  if (lower.includes("cancel") || lower.includes("abort")) return "cancelled";
  if (lower.includes("approval_rejected") || lower.includes("approval denied")) return "approval_rejected";
  if (lower.includes("approval_required") || lower.includes("requires approval")) return "permission_denied";
  if (lower.includes("permission") || lower.includes("path_outside") || lower.includes("protected") || lower.includes("denied")) {
    return "permission_denied";
  }
  if (lower.includes("auth") || lower.includes("credential") || lower.includes("401") || lower.includes("403")) {
    return "auth_blocked";
  }
  if (lower.includes("quota") || lower.includes("budget")) return "quota_exhausted";
  if (lower.includes("rate_limit") || lower.includes("429") || lower.includes("econnreset") || lower.includes("network") || lower.includes("503")) {
    return "transient_network";
  }
  if (lower.includes("timeout") || lower.includes("timed out")) {
    return sideEffect === "read_only" || sideEffect === "idempotent" ? "timeout" : "unknown_side_effect";
  }
  if (lower.includes("verification")) return "verification_failed";
  if (lower.includes("enoent") || lower.includes("not found") || lower.includes("missing")) return "missing_resource";
  if (lower.includes("invalid") || lower.includes("schema")) return "invalid_args";
  if (lower.includes("unsupported")) return "unsupported_capability";
  return "tool_failed";
}

/**
 * Verification-driven recovery pipeline with per-(nodeId, category, action)
 * attempt tracking, side-effect retry safety, localized subgraph replacement,
 * and recovery-loop prevention.
 */
export class VerificationDrivenRecoveryPipeline {
  private readonly history: RecoveryAttemptRecord[] = [];
  private readonly maxPerNodeAttempts: number;
  private readonly maxTotalAttempts: number;
  private readonly verifier = new OutcomeVerifier();

  constructor(options: { maxPerNodeAttempts?: number; maxTotalAttempts?: number } = {}) {
    this.maxPerNodeAttempts = Math.max(1, options.maxPerNodeAttempts ?? 2);
    this.maxTotalAttempts = Math.max(1, options.maxTotalAttempts ?? 5);
  }

  get attempts(): readonly RecoveryAttemptRecord[] {
    return this.history;
  }

  selectAction(
    node: NodeDefinition,
    errorMessage: string,
  ): { category: AgentFailureCategory; action: TaskRecoveryAction; loopDetected: boolean; reason: string } {
    const sideEffect = (node.metadata["sideEffect"] as SideEffectClassification | undefined) ?? "conditionally_idempotent";
    const category = classifyAgentFailure(errorMessage, sideEffect);

    // Non-bypassable governance / cancellation / auth boundaries
    if (category === "cancelled") {
      return { category, action: "abort", loopDetected: false, reason: "Operation was cancelled" };
    }
    if (category === "permission_denied" || category === "approval_rejected" || category === "auth_blocked") {
      return { category, action: "report_blocker", loopDetected: false, reason: `Governance/auth blocker: ${category}` };
    }
    if (category === "unknown_side_effect") {
      return {
        category,
        action: "refresh_state",
        loopDetected: false,
        reason: "Timeout on mutating operation; must verify state before retrying",
      };
    }

    let action: TaskRecoveryAction;
    if (category === "transient_network" || category === "timeout") {
      action = sideEffect === "non_idempotent" ? "report_blocker" : "retry";
    } else if (category === "missing_resource" && node.criticality === "optional") {
      action = "skip_optional";
    } else if (category === "verification_failed" || category === "missing_resource") {
      action = "inject_recovery_node";
    } else if (node.criticality === "optional") {
      action = "skip_optional";
    } else {
      action = "report_blocker";
    }

    const signature = `${node.id}:${category}:${action}`;
    const nodeAttempts = this.history.filter((h) => h.nodeId === node.id).length;
    const repeatedSame = this.history.some((h) => h.signature === signature);
    if (repeatedSame || nodeAttempts >= this.maxPerNodeAttempts || this.history.length >= this.maxTotalAttempts) {
      return {
        category,
        action: "report_blocker",
        loopDetected: true,
        reason: `Recovery loop/budget limit reached for ${node.id} (${signature})`,
      };
    }

    return { category, action, loopDetected: false, reason: `Selected ${action} for ${category}` };
  }

  async recoverNode(params: {
    readonly node: NodeDefinition;
    readonly graph: ExecutionGraph;
    readonly errorMessage: string;
    readonly localizedReplacement?: () => {
      nodes: readonly NodeDefinition[];
      edges: readonly { source: string; target: string }[];
    } | null;
  }): Promise<RecoveryDecision> {
    const sel = this.selectAction(params.node, params.errorMessage);
    this.history.push({
      nodeId: params.node.id,
      category: sel.category,
      action: sel.action,
      signature: `${params.node.id}:${sel.category}:${sel.action}`,
      at: new Date().toISOString(),
    });

    if (sel.loopDetected || sel.action === "report_blocker" || sel.action === "abort") {
      return {
        category: sel.category,
        action: sel.action,
        reason: sel.reason,
        loopDetected: sel.loopDetected,
        recovered: false,
      };
    }

    if (sel.action === "skip_optional") {
      params.node.transition("skipped", `Optional node skipped during recovery (${sel.category})`);
      return {
        category: sel.category,
        action: "skip_optional",
        reason: sel.reason,
        loopDetected: false,
        recovered: true,
      };
    }

    if (sel.action === "retry" && params.node.canRetry()) {
      params.node.transition("pending", "Re-queued by recovery pipeline");
      return {
        category: sel.category,
        action: "retry",
        reason: sel.reason,
        loopDetected: false,
        recovered: true,
      };
    }

    if (
      (sel.action === "inject_recovery_node" || sel.action === "replace_node" || sel.action === "refresh_state") &&
      params.localizedReplacement !== undefined
    ) {
      const replacement = params.localizedReplacement();
      if (replacement !== null && replacement.nodes.length > 0) {
        params.graph.replaceSubgraph(
          params.node.id,
          replacement.nodes,
          replacement.edges,
          params.graph.version,
          `Localized recovery for ${params.node.id} (${sel.category})`,
        );
        const verification = this.verifier.verifyNode(
          replacement.nodes[replacement.nodes.length - 1]!,
          { replaced: true },
          `rec_${this.history.length}`,
          { method: "none" },
        );
        return {
          category: sel.category,
          action: "replace_node",
          reason: sel.reason,
          loopDetected: false,
          recovered: true,
          verification,
        };
      }
    }

    return {
      category: sel.category,
      action: "report_blocker",
      reason: "No automated localized recovery available",
      loopDetected: false,
      recovered: false,
    };
  }
}

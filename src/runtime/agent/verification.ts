import { existsSync, readFileSync } from "node:fs";
import type { ExecutionGraph, NodeDefinition } from "../execution/graph.js";
import type { VerificationSpec } from "./plan-compiler.js";

export type VerificationStatus = "verified" | "failed" | "uncertain";
export type VerificationCertainty = "deterministic" | "model_assisted";

export interface VerificationEvidence {
  readonly nodeId: string;
  readonly attemptId: string;
  readonly method: string;
  readonly expectedCondition: string;
  readonly observedCondition: string;
  readonly evidenceRef?: string;
  readonly timestamp: string;
  readonly status: VerificationStatus;
  readonly certainty: VerificationCertainty;
  readonly failureReason?: string;
  readonly remainingUncertainty?: string;
}

export interface GraphConsistencyReport {
  readonly consistent: boolean;
  readonly issues: readonly string[];
  readonly totalNodes: number;
  readonly completedNodes: number;
  readonly failedNodes: number;
  readonly blockedNodes: number;
  readonly skippedNodes: number;
}

/**
 * Deterministic outcome verifier. Distinguishes tool completion from
 * verified observable state changes without performing unauthorized actions.
 */
export class OutcomeVerifier {
  verifyNode(
    node: NodeDefinition,
    result: unknown,
    attemptId: string,
    spec?: VerificationSpec,
  ): VerificationEvidence {
    const now = new Date().toISOString();
    const effectiveSpec: VerificationSpec =
      spec ??
      ((node.metadata["verification"] as VerificationSpec | undefined) ?? {
        method: "non_empty",
      });

    if (effectiveSpec.method === "none") {
      return {
        nodeId: node.id,
        attemptId,
        method: "none",
        expectedCondition: "Execution completed without error",
        observedCondition: "Execution returned",
        timestamp: now,
        status: "verified",
        certainty: "deterministic",
      };
    }

    if (effectiveSpec.method === "fs_exists") {
      const target = effectiveSpec.targetPath;
      if (!target) {
        return {
          nodeId: node.id,
          attemptId,
          method: "fs_exists",
          expectedCondition: "Target path specified",
          observedCondition: "Missing targetPath in verification spec",
          timestamp: now,
          status: "failed",
          certainty: "deterministic",
          failureReason: "Missing targetPath",
        };
      }
      const ok = existsSync(target);
      return {
        nodeId: node.id,
        attemptId,
        method: "fs_exists",
        expectedCondition: `File exists at ${target}`,
        observedCondition: ok ? `Exists: ${target}` : `Not found: ${target}`,
        evidenceRef: target,
        timestamp: now,
        status: ok ? "verified" : "failed",
        certainty: "deterministic",
        ...(ok ? {} : { failureReason: `Expected file not found: ${target}` }),
      };
    }

    if (effectiveSpec.method === "fs_contains") {
      const target = effectiveSpec.targetPath;
      const needle = effectiveSpec.expectedSubstring ?? "";
      if (!target || !existsSync(target)) {
        return {
          nodeId: node.id,
          attemptId,
          method: "fs_contains",
          expectedCondition: `File ${target ?? "<missing>"} contains expected content`,
          observedCondition: "File does not exist",
          timestamp: now,
          status: "failed",
          certainty: "deterministic",
          failureReason: `Target file missing: ${target ?? "<missing>"}`,
        };
      }
      const content = readFileSync(target, "utf8");
      const ok = content.includes(needle);
      return {
        nodeId: node.id,
        attemptId,
        method: "fs_contains",
        expectedCondition: `File contains "${needle.slice(0, 64)}"`,
        observedCondition: ok ? `Matched in ${target}` : `Substring absent in ${target}`,
        evidenceRef: target,
        timestamp: now,
        status: ok ? "verified" : "failed",
        certainty: "deterministic",
        ...(ok ? {} : { failureReason: "Expected content not observed in target file" }),
      };
    }

    if (effectiveSpec.method === "output_schema") {
      const obj =
        result !== null && typeof result === "object" && !Array.isArray(result)
          ? (result as Record<string, unknown>)
          : undefined;
      if (!obj) {
        return {
          nodeId: node.id,
          attemptId,
          method: "output_schema",
          expectedCondition: "Structured object output",
          observedCondition: `Received ${typeof result}`,
          timestamp: now,
          status: "failed",
          certainty: "deterministic",
          failureReason: "Output is not an object",
        };
      }
      const missing = (effectiveSpec.requiredFields ?? []).filter(
        (f) => obj[f] === undefined || obj[f] === null,
      );
      const ok = missing.length === 0;
      return {
        nodeId: node.id,
        attemptId,
        method: "output_schema",
        expectedCondition: `Required fields: ${(effectiveSpec.requiredFields ?? []).join(", ")}`,
        observedCondition: ok ? "All required fields present" : `Missing: ${missing.join(", ")}`,
        timestamp: now,
        status: ok ? "verified" : "failed",
        certainty: "deterministic",
        ...(ok ? {} : { failureReason: `Missing required fields: ${missing.join(", ")}` }),
      };
    }

    // Default: non_empty
    const text =
      typeof result === "string"
        ? result.trim()
        : result !== null && result !== undefined
          ? JSON.stringify(result)
          : "";
    const ok = text.length > 0 && text !== "null";
    return {
      nodeId: node.id,
      attemptId,
      method: "non_empty",
      expectedCondition: "Non-empty observable output",
      observedCondition: ok ? `Output length ${text.length} chars` : "Empty output",
      timestamp: now,
      status: ok ? "verified" : "failed",
      certainty: "deterministic",
      ...(ok ? {} : { failureReason: "Tool/node produced empty output" }),
    };
  }

  verifyGraphConsistency(graph: ExecutionGraph, isExecuting = false): GraphConsistencyReport {
    const issues: string[] = [];
    const nodes = graph.allNodes();
    const nodeIds = new Set(nodes.map((n) => n.id));
    let completedNodes = 0;
    let failedNodes = 0;
    let blockedNodes = 0;
    let skippedNodes = 0;

    for (const edge of graph.allEdges()) {
      if (!nodeIds.has(edge.source) || !nodeIds.has(edge.target)) {
        issues.push(`Dangling edge ${edge.source} -> ${edge.target}`);
      }
    }

    for (const n of nodes) {
      if (n.state === "completed") completedNodes++;
      else if (n.state === "failed") failedNodes++;
      else if (n.state === "blocked") blockedNodes++;
      else if (n.state === "skipped") skippedNodes++;
      else if (!isExecuting) {
        issues.push(`Node "${n.id}" left in non-terminal state "${n.state}"`);
      }
    }

    try {
      graph.topologicalSort();
    } catch {
      issues.push("ExecutionGraph contains a dependency cycle");
    }

    return {
      consistent: issues.length === 0 && failedNodes === 0 && blockedNodes === 0,
      issues,
      totalNodes: nodes.length,
      completedNodes,
      failedNodes,
      blockedNodes,
      skippedNodes,
    };
  }
}

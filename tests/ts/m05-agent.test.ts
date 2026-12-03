import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AelvoApplication } from "../../src/app.js";
import { silentLogger } from "../../src/observability/logger.js";
import {
  ExecutionGraph,
  GraphExecutionEngine,
  NodeDefinition,
} from "../../src/runtime/execution/graph.js";
import { FileMutex } from "../../src/runtime/execution/file-mutex.js";
import { SubBudgetAllocator } from "../../src/runtime/execution/sub-budget.js";
import {
  OutcomeVerifier,
  PersistentSandboxSession,
  TokenStreamFilter,
  VerificationDrivenRecoveryPipeline,
  compilePlanToGraph,
  understandObjective,
  validateExecutablePlan,
  type ExecutablePlan,
} from "../../src/runtime/agent/index.js";
import type { CredentialBackend } from "../../src/security/credentials/backends.js";
import { testConfig } from "./helpers.js";

class MemoryCredentialBackend implements CredentialBackend {
  readonly kind = "env" as const;
  private readonly secrets = new Map<string, string>();
  async available(): Promise<boolean> { return true; }
  async read(name: string): Promise<string | null> { return this.secrets.get(name) ?? null; }
  async write(name: string, secret: string): Promise<void> { this.secrets.set(name, secret); }
  async delete(name: string): Promise<boolean> { return this.secrets.delete(name); }
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe("Module 05 — Agent Planning, Dynamic Graph, Verification & Recovery", () => {
  it("interprets objectives, selects planning depth, and rejects adversarial/invalid plans deterministically", () => {
    const simple = understandObjective("Read package.json");
    expect(simple.recommendedMode).toBe("direct");

    const parallel = understandObjective("Read all files in parallel and summarize", { forceMode: undefined });
    expect(parallel.recommendedMode).toBe("structured_graph");

    const adaptive = understandObjective("Check whether config exists, otherwise fallback and verify");
    expect(adaptive.recommendedMode).toBe("adaptive_replan");

    // Adversarial: cycle + duplicate + missing dep + invalid budget
    const badPlan: ExecutablePlan = {
      id: "bad_1",
      goal: "Break things",
      budgets: {
        wallClockMs: -1,
        maxTokens: 1000,
        maxCostUsd: 1,
        maxToolCalls: 5,
        maxRecoveryAttempts: 2,
        maxReplanAttempts: 1,
        maxConcurrent: 2,
      },
      successConditions: [],
      nodes: [
        {
          id: "a",
          objective: "step a",
          operation: "tool_call",
          toolName: "nonexistent_tool",
          input: {},
          dependencies: ["b", "missing"],
          successCriteria: "",
        },
        {
          id: "b",
          objective: "step b",
          operation: "verification",
          input: {},
          dependencies: ["a"],
          successCriteria: "ok",
        },
        {
          id: "a",
          objective: "dup",
          operation: "verification",
          input: {},
          dependencies: [],
          successCriteria: "ok",
        },
      ],
    };

    const res = validateExecutablePlan(badPlan);
    expect(res.valid).toBe(false);
    const codes = new Set(res.errors.map((e) => e.code));
    expect(codes.has("INVALID_BUDGET")).toBe(true);
    expect(codes.has("MISSING_SUCCESS_CRITERIA")).toBe(true);
    expect(codes.has("DUPLICATE_NODE_ID")).toBe(true);
    expect(codes.has("MISSING_DEPENDENCY")).toBe(true);
    expect(codes.has("CYCLE_DETECTED")).toBe(true);
  });

  it("computes weighted critical paths, enforces SubBudgetAllocator & FileMutex, and performs atomic graph mutations", async () => {
    const g = new ExecutionGraph("g_cp", "Weighted critical path", 10);
    g.addNode(new NodeDefinition({ id: "fast", estimatedDurationMs: 10, estimatedSteps: 1, criticality: "optional" }));
    g.addNode(new NodeDefinition({ id: "slow1", estimatedDurationMs: 200, estimatedSteps: 2, criticality: "critical" }));
    g.addNode(new NodeDefinition({ id: "slow2", estimatedDurationMs: 300, estimatedSteps: 2, criticality: "critical" }));
    g.connect("slow1", "slow2");

    expect(g.calculateCriticalPath()).toEqual(["slow1", "slow2"]);
    const cpMap = g.computeRemainingCriticalPathLengths();
    expect(cpMap.get("slow1")).toBe(500);
    expect(cpMap.get("fast")).toBe(10);

    const allocator = new SubBudgetAllocator(g, 6);
    expect(allocator.canDispatch("slow1", "critical", 2)).toBe(true);
    allocator.skipOptionalBudget();
    expect(allocator.canDispatch("fast", "optional", 1)).toBe(false);

    // Atomic injectNode rejects stale version and rolls back cycle
    const v0 = g.version;
    g.injectNode(new NodeDefinition({ id: "tail" }), ["slow2"], v0, "add tail");
    expect(g.version).toBe(v0 + 1);
    expect(() => g.injectNode(new NodeDefinition({ id: "stale" }), [], v0)).toThrow();

    // FileMutex prevents overlapping path acquisition until released
    const mutex = new FileMutex();
    const rel1 = await mutex.acquire(["D:/tmp/shared.txt"]);
    expect(mutex.hasConflict(["D:/tmp/shared.txt"])).toBe(true);
    let secondAcquired = false;
    const p2 = mutex.acquire(["D:/tmp/shared.txt"]).then((rel2) => {
      secondAcquired = true;
      rel2();
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(secondAcquired).toBe(false);
    rel1();
    await p2;
    expect(secondAcquired).toBe(true);
  });

  it("recovers locally without restarting completed branches, detects loops, and verifies sandbox rollback + stream filter", async () => {
    const root = mkdtempSync(join(tmpdir(), "aelvo-m05-rec-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    // 1. TokenStreamFilter suppresses JSON tool payload but preserves Markdown & ts code blocks
    const out1: string[] = [];
    const f1 = new TokenStreamFilter((c) => out1.push(c));
    f1.push("# Heading\nHello world from AELVO!");
    f1.flush();
    expect(out1.join("")).toContain("# Heading");

    const out2: string[] = [];
    const f2 = new TokenStreamFilter((c) => out2.push(c));
    f2.push('{"tool":"read_file","args":{}}');
    f2.flush();
    expect(out2.join("")).toBe("");

    const out3: string[] = [];
    const f3 = new TokenStreamFilter((c) => out3.push(c));
    f3.push("```ts\nconst x = 1;\n```");
    f3.flush();
    expect(out3.join("")).toContain("const x = 1;");

    // 2. PersistentSandboxSession captures true pre-mutation bytes and detects external conflict
    const targetFile = join(root, "doc.txt");
    writeFileSync(targetFile, "ORIGINAL_CONTENT", "utf8");
    const sb = new PersistentSandboxSession("s1");
    sb.capturePreMutation(targetFile);
    writeFileSync(targetFile, "MUTATED_BY_AGENT", "utf8");
    sb.recordPostMutation(targetFile);
    const rb1 = sb.rollbackAll();
    expect(rb1.restored).toHaveLength(1);
    expect(readFileSync(targetFile, "utf8")).toBe("ORIGINAL_CONTENT");

    // External concurrent edit conflict prevents blind overwrite
    const sb2 = new PersistentSandboxSession("s2");
    sb2.capturePreMutation(targetFile);
    writeFileSync(targetFile, "AGENT_EDIT", "utf8");
    sb2.recordPostMutation(targetFile);
    writeFileSync(targetFile, "USER_CONCURRENT_EDIT", "utf8");
    const rb2 = sb2.rollbackAll();
    expect(rb2.conflicts).toHaveLength(1);
    expect(readFileSync(targetFile, "utf8")).toBe("USER_CONCURRENT_EDIT");

    // 3. VerificationDrivenRecoveryPipeline localized replacement & loop detection
    const g = new ExecutionGraph("g_loc", "Localized recovery", 10);
    const doneNode = new NodeDefinition({ id: "done_step" });
    doneNode.transition("completed", "already verified");
    doneNode.result = "KEEP_ME";
    const failNode = new NodeDefinition({ id: "bad_step" });
    failNode.transition("failed", "ENOENT missing");
    failNode.error = "ENOENT: file missing";
    const downstream = new NodeDefinition({ id: "final_step" });
    g.addNode(doneNode);
    g.addNode(failNode);
    g.addNode(downstream);
    g.connect("done_step", "final_step");
    g.connect("bad_step", "final_step");

    const pipe = new VerificationDrivenRecoveryPipeline({ maxPerNodeAttempts: 2 });
    const rec = await pipe.recoverNode({
      node: failNode,
      graph: g,
      errorMessage: "ENOENT: file missing",
      localizedReplacement: () => ({
        nodes: [new NodeDefinition({ id: "bad_step_repaired", nodeType: "verification" })],
        edges: [],
      }),
    });
    expect(rec.recovered).toBe(true);
    expect(g.requireNode("done_step").state).toBe("completed");
    expect(g.getNode("bad_step")).toBeUndefined();
    expect(g.getNode("bad_step_repaired")).toBeDefined();

    // Repeated identical failure triggers loop detection
    const loopNode = new NodeDefinition({ id: "loop_n" });
    const l1 = await pipe.recoverNode({ node: loopNode, graph: g, errorMessage: "network 503" });
    expect(l1.loopDetected).toBe(false);
    const l2 = await pipe.recoverNode({ node: loopNode, graph: g, errorMessage: "network 503" });
    expect(l2.loopDetected).toBe(true);
    expect(l2.recovered).toBe(false);
  });

  it("executes a governed parallel DAG through AelvoApplication.agent with OutcomeVerifier, Checkpoints, and protected-path denial", async () => {
    const root = mkdtempSync(join(tmpdir(), "aelvo-m05-app-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const workDir = join(root, "workspace");
    const dataDir = join(root, "data");
    const cfg = testConfig(workDir, dataDir);

    const app = await AelvoApplication.create({
      config: cfg,
      logger: silentLogger,
      credentialBackend: new MemoryCredentialBackend(),
    });
    cleanups.push(() => app.close());

    const fA = join(workDir, "a.txt");
    const fB = join(workDir, "b.txt");
    writeFileSync(fA, "ALPHA", "utf8");
    writeFileSync(fB, "BETA", "utf8");

    const plan: ExecutablePlan = {
      id: "plan_par",
      goal: "Read a.txt and b.txt in parallel and verify",
      budgets: {
        wallClockMs: 30_000,
        maxTokens: 10_000,
        maxCostUsd: 0.5,
        maxToolCalls: 10,
        maxRecoveryAttempts: 2,
        maxReplanAttempts: 1,
        maxConcurrent: 2,
      },
      successConditions: ["Both reads verified"],
      nodes: [
        {
          id: "read_a",
          objective: "Read a.txt",
          operation: "tool_call",
          toolName: "read_file",
          input: { path: fA },
          dependencies: [],
          successCriteria: "ALPHA read",
          verification: { method: "fs_contains", targetPath: fA, expectedSubstring: "ALPHA" },
          resourceClaims: { paths: [fA], lockMode: "read" },
          sideEffect: "read_only",
        },
        {
          id: "read_b",
          objective: "Read b.txt",
          operation: "tool_call",
          toolName: "read_file",
          input: { path: fB },
          dependencies: [],
          successCriteria: "BETA read",
          verification: { method: "fs_contains", targetPath: fB, expectedSubstring: "BETA" },
          resourceClaims: { paths: [fB], lockMode: "read" },
          sideEffect: "read_only",
        },
        {
          id: "verify_all",
          objective: "Final consistency check",
          operation: "verification",
          input: {},
          dependencies: ["read_a", "read_b"],
          successCriteria: "Both branches complete",
          verification: { method: "non_empty" },
        },
      ],
    };

    const res = await app.agent.executePlan(plan, { runId: "run_m05_1", sessionId: "sess_1" });
    expect(res.graphResult.status).toBe("completed");
    expect(res.graphResult.completed).toEqual(expect.arrayContaining(["read_a", "read_b", "verify_all"]));
    expect(res.evidence.every((e) => e.status === "verified")).toBe(true);
    expect(res.checkpointId).toBeDefined();

    // Checkpoint restore preserves completed nodes
    const restored = app.agent.restoreCheckpoint("run_m05_1");
    expect(restored.restorable).toBe(true);
    expect(restored.completedNodeIds).toHaveLength(3);

    // Protected path access is blocked by governance even inside a valid DAG
    const protectedPlan: ExecutablePlan = {
      ...plan,
      id: "plan_prot",
      nodes: [
        {
          id: "bad_read",
          objective: "Attempt reading protected db",
          operation: "tool_call",
          toolName: "read_file",
          input: { path: cfg.dbPath },
          dependencies: [],
          successCriteria: "Should fail governance",
        },
      ],
    };
    const badRes = await app.agent.executePlan(protectedPlan, { runId: "run_m05_prot", sessionId: "sess_1" });
    expect(badRes.graphResult.status).toBe("failed");
    expect(badRes.graphResult.failed).toEqual(["bad_read"]);
  });
});

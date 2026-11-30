import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { AelvoApplication } from "../../src/app.js";
import { silentLogger } from "../../src/observability/logger.js";
import { MockGateway } from "../../src/intelligence/providers/mock/gateway.js";
import { LiveToolDispatcher } from "../../src/intelligence/providers/google/live/tool-dispatch.js";
import {
  DataTransformer,
  EdgeCondition,
  ExecutionGraph,
  GraphExecutionEngine,
  NodeDefinition,
} from "../../src/runtime/execution/graph.js";
import { ToolGraphExecutor } from "../../src/runtime/execution/tool-graph.js";
import { ToolExecutor } from "../../src/tools/executor/executor.js";
import { ToolExecutionCoordinator } from "../../src/tools/executor/coordinator.js";
import { ToolRegistry } from "../../src/tools/registry/registry.js";
import { defineTool, type ToolContext } from "../../src/tools/registry/types.js";
import { createFilesystemTools, truncateUtf8Safe } from "../../src/tools/filesystem/tools.js";
import { AelvoError } from "../../src/shared/errors/index.js";
import { createTestApp, testConfig } from "./helpers.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

async function makeTempApp(turns: Parameters<typeof createTestApp>[0] = []) {
  const created = await createTestApp(turns);
  cleanups.push(created.cleanup);
  return created;
}

function makeCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    runId: "run_m04a",
    sessionId: "ses_m04a",
    signal: new AbortController().signal,
    userInitiated: false,
    origin: "text",
    ...overrides,
  };
}

describe("Module 04A — Authoritative ToolRegistry & Availability Filtering", () => {
  it("1-4. validates specs, rejects duplicates, supports category/tag filtering, and excludes unavailable native tools from Gemini descriptors", async () => {
    const reg = new ToolRegistry();
    expect(() =>
      reg.register(
        defineTool({
          name: "bad tool name!",
          description: "invalid",
          capability: "fs.read",
          destructive: false,
          idempotent: true,
          inputSchema: z.object({}),
          resource: () => "x",
          paths: () => [],
          summary: () => "x",
          async execute() {
            return { summary: "ok", data: {}, evidence: [{ kind: "file_stat", detail: {} }] };
          },
        }),
      ),
    ).toThrowError(/Invalid tool name/);

    const sample = defineTool({
      name: "sample_tool",
      description: "Read-only sample utility",
      category: "analysis",
      tags: ["fast", "safe"],
      capability: "fs.read",
      destructive: false,
      idempotent: true,
      inputSchema: z.object({ q: z.string() }),
      resource: (i) => i.q,
      paths: () => [],
      summary: () => "sample",
      async execute() {
        return { summary: "ok", data: { ok: true }, evidence: [{ kind: "file_stat", detail: {} }] };
      },
    });
    reg.register(sample);
    expect(() => reg.register(sample)).toThrowError(/already registered/);

    expect(reg.list({ category: "analysis", tags: ["fast", "safe"] }).map((t) => t.name)).toEqual(["sample_tool"]);
    expect(reg.list({ tags: ["missing"] })).toEqual([]);

    reg.disable("sample_tool", "maintenance window");
    expect(reg.availability("sample_tool")).toEqual({ available: false, reason: "maintenance window" });
    expect(reg.descriptors()).toEqual([]);
    expect(reg.descriptors({ availableOnly: false }).map((d) => d.name)).toEqual(["sample_tool"]);
    reg.enable("sample_tool");
    expect(reg.descriptors().map((d) => d.name)).toEqual(["sample_tool"]);
    expect(reg.unregister("sample_tool")).toBe(true);
    expect(reg.count()).toBe(0);

    // Production app never advertises execute_process when allowProcessExec=false or binary absent
    const { app } = await makeTempApp();
    const modelDescriptorNames = app.registry.descriptors().map((d) => d.name);
    expect(modelDescriptorNames).not.toContain("execute_process");
    expect(modelDescriptorNames).toContain("read_file");
    expect(modelDescriptorNames).toContain("move_path");
    expect(modelDescriptorNames).toContain("find_files");
  });
});

describe("Module 04A — Bounded Priority Queue, Concurrency, RW Locks & Cancellation", () => {
  it("5-9, 12-15. enforces priority ordering, queue bounds, shared read parallelism, conflicting write serialization, pre-exec cancellation, queue timeout, and lock cleanup", async () => {
    const coord = new ToolExecutionCoordinator({
      maxConcurrent: 2,
      maxConcurrentPerTool: 2,
      maxQueueDepth: 4,
      queueTimeoutMs: 1_500,
    });

    // Hold both slots with non-conflicting write paths to fill concurrency limit (2)
    const ac = new AbortController();
    const leaseA = await coord.acquire({
      toolName: "write_file",
      lockMode: "write",
      paths: ["/ws/a.txt"],
      signal: ac.signal,
    });
    const leaseB = await coord.acquire({
      toolName: "write_file",
      lockMode: "write",
      paths: ["/ws/b.txt"],
      signal: ac.signal,
    });

    // Enqueue 3 tasks with differing priorities while slots full: low, critical, high
    const admittedOrder: string[] = [];
    const cancelCtrl = new AbortController();

    const pLow = coord
      .acquire({ toolName: "t", lockMode: "none", paths: [], priority: "low", signal: ac.signal })
      .then((l) => {
        admittedOrder.push("low");
        l.release();
      });
    const pCancelBeforeStart = coord.acquire({
      toolName: "t",
      lockMode: "none",
      paths: [],
      priority: "critical",
      signal: cancelCtrl.signal,
    });
    const pCritical = coord
      .acquire({ toolName: "t", lockMode: "none", paths: [], priority: "critical", signal: ac.signal })
      .then((l) => {
        admittedOrder.push("critical");
        l.release();
      });
    const pHigh = coord
      .acquire({ toolName: "t", lockMode: "none", paths: [], priority: "high", signal: ac.signal })
      .then((l) => {
        admittedOrder.push("high");
        l.release();
      });

    // 5th queued item exceeds maxQueueDepth=4 -> TOOL_QUEUE_FULL
    await expect(
      coord.acquire({ toolName: "t", lockMode: "none", paths: [], priority: "normal", signal: ac.signal }),
    ).rejects.toMatchObject({ code: "TOOL_QUEUE_FULL" });

    // Cancel queued item before admission
    cancelCtrl.abort();
    await expect(pCancelBeforeStart).rejects.toMatchObject({
      code: "EXECUTION_ABORTED",
      details: { cancellationOutcome: "before_execution" },
    });

    leaseA.release();
    leaseB.release();
    await Promise.all([pLow, pCritical, pHigh]);
    expect(admittedOrder).toEqual(["critical", "high", "low"]);
    expect(coord.stats().activeCount).toBe(0);
    expect(coord.stats().queueDepth).toBe(0);

    // Shared read lock allows concurrent reads on the SAME canonical path while writer waits until readers release
    const r1 = await coord.acquire({ toolName: "read_file", lockMode: "read", paths: ["/ws/shared.txt"], signal: ac.signal });
    const r2 = await coord.acquire({ toolName: "read_file", lockMode: "read", paths: ["/ws/shared.txt"], signal: ac.signal });
    let writerStarted = false;
    const wPromise = coord
      .acquire({ toolName: "write_file", lockMode: "write", paths: ["/ws/shared.txt"], signal: ac.signal })
      .then((wl) => {
        writerStarted = true;
        wl.release();
      });
    await delay(15);
    expect(writerStarted).toBe(false);
    r1.release();
    await delay(15);
    expect(writerStarted).toBe(false);
    r2.release();
    await wPromise;
    expect(writerStarted).toBe(true);

    // Multi-path AB-BA reversed lock ordering cannot deadlock (paths are sorted canonically)
    const ab = await coord.acquire({
      toolName: "move_path",
      lockMode: "write",
      paths: ["/ws/z.txt", "/ws/a.txt"],
      signal: ac.signal,
    });
    const baPromise = coord.acquire({
      toolName: "move_path",
      lockMode: "write",
      paths: ["/ws/a.txt", "/ws/z.txt"],
      signal: ac.signal,
    });
    ab.release();
    const ba = await baPromise;
    ba.release();
  });

  it("9, 13-15. serializes conflicting concurrent mutations through ToolExecutor and cleans locks on error/timeout/abort", async () => {
    const { app, workspace } = await makeTempApp();
    writeFileSync(join(workspace, "counter.txt"), "0");

    // 4 concurrent edits on different matches or sequential overwrites cannot interleave raw reads/writes
    let activeWriters = 0;
    let maxConcurrentWriters = 0;
    let failOnce = true;

    app.registry.register(
      defineTool({
        name: "flaky_writer",
        description: "Test mutating tool holding exclusive write lock on a file",
        category: "filesystem",
        capability: "fs.write",
        destructive: false,
        idempotent: false,
        resourceLockMode: "write",
        timeoutMs: 80,
        inputSchema: z.object({ path: z.string(), action: z.enum(["ok", "throw", "hang"]) }),
        resource: (i) => i.path,
        paths: (i) => [join(workspace, i.path)],
        summary: (i) => `mutate ${i.path}`,
        async execute(i, ctx) {
          activeWriters += 1;
          maxConcurrentWriters = Math.max(maxConcurrentWriters, activeWriters);
          try {
            await delay(i.action === "hang" ? 200 : 15, undefined, { signal: ctx.signal });
            if (i.action === "throw" && failOnce) {
              failOnce = false;
              throw new Error("intentional failure");
            }
            return { summary: "ok", data: { action: i.action }, evidence: [{ kind: "file_stat", detail: {} }] };
          } finally {
            activeWriters -= 1;
          }
        },
      }),
    );

    const abortCtrl = new AbortController();
    const abortedCall = app.executor.execute(
      { id: "ab1", name: "flaky_writer", arguments: { path: "counter.txt", action: "hang" } },
      makeCtx({ signal: abortCtrl.signal }),
    );
    await delay(10);
    abortCtrl.abort();

    const results = await app.executor.executeBatch(
      [
        { id: "m1", name: "flaky_writer", arguments: { path: "counter.txt", action: "throw" } },
        { id: "m2", name: "flaky_writer", arguments: { path: "counter.txt", action: "hang" } },
        { id: "m3", name: "flaky_writer", arguments: { path: "counter.txt", action: "ok" } },
      ],
      makeCtx(),
      { strategy: "parallel" },
    );
    const abortedRec = await abortedCall;

    expect(maxConcurrentWriters).toBe(1);
    expect(abortedRec.status).toBe("cancelled");
    expect(abortedRec.resultStatus).toBe("effect_uncertain");
    expect(abortedRec.sideEffectCertainty).toBe("uncertain");
    expect(abortedRec.cancellationOutcome).toBe("during_execution");
    expect(results[0]?.status).toBe("failed");
    expect(results[1]?.status).toBe("failed");
    expect(results[1]?.resultStatus).toBe("effect_uncertain");
    expect(results[1]?.error?.code).toBe("EXECUTION_TIMEOUT");
    expect(results[2]?.status).toBe("succeeded");
    expect(app.executor.stats().coordinator.activeCount).toBe(0);
  });
});

describe("Module 04A — Retry Safety, Circuit Breaker, Cache Correctness & Outcome Verification", () => {
  it("16-19. retries safe idempotent failures within budget, blocks retries on security/uncertain/non-idempotent errors, and trips circuit breaker", async () => {
    const { app } = await makeTempApp();
    let flakyCount = 0;
    app.registry.register(
      defineTool({
        name: "flaky_idempotent_read",
        description: "Idempotent read failing twice before succeeding",
        capability: "fs.read",
        destructive: false,
        idempotent: true,
        retryPolicy: { maxRetries: 3, retryOn: [/try again later/i] },
        inputSchema: z.object({ failCount: z.number().int() }),
        resource: () => "flaky",
        paths: () => [],
        summary: () => "flaky read",
        async execute(i) {
          flakyCount += 1;
          if (flakyCount <= i.failCount) {
            throw new AelvoError("EXECUTION_FAILED", "Service busy, try again later", { retryable: true });
          }
          return { summary: "ok", data: { attempt: flakyCount }, evidence: [{ kind: "file_stat", detail: {} }] };
        },
      }),
    );

    const recovered = await app.executor.execute(
      { id: "r_ok", name: "flaky_idempotent_read", arguments: { failCount: 2 } },
      makeCtx(),
    );
    expect(recovered.status).toBe("succeeded");
    expect(recovered.attempts).toBe(3);

    // Circuit breaker opens after 5 transient failures & blocks subsequent fast fail without calling execute()
    let alwaysFailsRuns = 0;
    app.registry.register(
      defineTool({
        name: "down_read",
        description: "Always failing transient read",
        capability: "fs.read",
        destructive: false,
        idempotent: true,
        inputSchema: z.object({}),
        resource: () => "down",
        paths: () => [],
        summary: () => "down",
        async execute() {
          alwaysFailsRuns += 1;
          throw new AelvoError("EXECUTION_TIMEOUT", "ECONNREFUSED upstream", { retryable: true });
        },
      }),
    );
    for (let i = 0; i < 3; i += 1) {
      await app.executor.execute({ id: `cb_${i}`, name: "down_read", arguments: {} }, makeCtx(), { maxAttempts: 2 });
    }
    const callsBeforeOpen = alwaysFailsRuns;
    const blockedByCircuit = await app.executor.execute({ id: "cb_open", name: "down_read", arguments: {} }, makeCtx());
    expect(blockedByCircuit.status).toBe("failed");
    expect(blockedByCircuit.error?.message).toContain("circuit breaker is open");
    expect(alwaysFailsRuns).toBe(callsBeforeOpen);

    // Non-idempotent destructive timeout NEVER retries and marks sideEffectCertainty="uncertain"
    let mutAttempts = 0;
    app.registry.register(
      defineTool({
        name: "slow_mutator",
        description: "Non-idempotent timeout tool",
        capability: "fs.write",
        destructive: false,
        idempotent: false,
        timeoutMs: 30,
        inputSchema: z.object({}),
        resource: () => "mut",
        paths: () => [],
        summary: () => "mut",
        async execute() {
          mutAttempts += 1;
          await delay(120);
          return { summary: "done", data: {}, evidence: [{ kind: "file_stat", detail: {} }] };
        },
      }),
    );
    const timedOutMut = await app.executor.execute(
      { id: "mut_to", name: "slow_mutator", arguments: {} },
      makeCtx(),
      { maxAttempts: 3 },
    );
    expect(mutAttempts).toBe(1);
    expect(timedOutMut.resultStatus).toBe("effect_uncertain");
    expect(timedOutMut.sideEffectCertainty).toBe("uncertain");
  });

  it("20-25. enforces cache TTL, canonical/grant/session isolation, selective mutation invalidation, auth revalidation, secret redaction, and outputSchema verification", async () => {
    const { app, workspace } = await makeTempApp();
    writeFileSync(join(workspace, "a.txt"), "alpha secret=AIzaSyTestSecretKeyValue1234567890123");
    writeFileSync(join(workspace, "b.txt"), "beta");

    // 1. Secret redaction in returned outcome + canonical path cache hit ("a.txt" vs "./a.txt")
    const rA1 = await app.executor.execute({ id: "ra1", name: "read_file", arguments: { path: "a.txt" } }, makeCtx());
    expect(rA1.status).toBe("succeeded");
    expect(rA1.cacheStatus).toBe("miss");
    expect(rA1.verificationStatus).toBe("verified");
    expect(JSON.stringify(rA1.outcome)).not.toContain("AIzaSyTestSecretKeyValue");
    expect(JSON.stringify(rA1.outcome)).toContain("[REDACTED");

    const rA2 = await app.executor.execute({ id: "ra2", name: "read_file", arguments: { path: "./a.txt" } }, makeCtx());
    expect(rA2.cached).toBe(true);
    expect(rA2.cacheStatus).toBe("hit");

    const rB1 = await app.executor.execute({ id: "rb1", name: "read_file", arguments: { path: "b.txt" } }, makeCtx());
    expect(rB1.cacheStatus).toBe("miss");
    expect(app.executor.cacheSize()).toBe(2);

    // 2. Writing a.txt invalidates a.txt cache WITHOUT evicting unrelated b.txt!
    const wA = await app.executor.execute(
      { id: "wa", name: "write_file", arguments: { path: "a.txt", content: "updated", overwrite: true } },
      makeCtx(),
    );
    expect(wA.status).toBe("succeeded");
    expect(app.executor.cacheSize()).toBe(1);

    const rB2 = await app.executor.execute({ id: "rb2", name: "read_file", arguments: { path: "b.txt" } }, makeCtx());
    expect(rB2.cached).toBe(true);

    // 3. TTL expiry & grant revocation invalidate cached access even on identical request
    const rootOutside = mkdtempSync(join(tmpdir(), "aelvo-ext-cache-"));
    cleanups.push(() => rmSync(rootOutside, { recursive: true, force: true }));
    const extFile = join(rootOutside, "ext.txt");
    writeFileSync(extFile, "external-ok");

    app.policy.setAutonomy("high", "user");
    const grant = app.policy.grantPermission(
      { capabilities: ["fs.read"], directories: [rootOutside], sessionId: "ses_grant_1", reason: "ext read" },
      "user",
    );
    const g1 = await app.executor.execute(
      { id: "g1", name: "read_file", arguments: { path: extFile } },
      makeCtx({ sessionId: "ses_grant_1" }),
    );
    expect(g1.status).toBe("succeeded");
    expect(g1.cached).toBe(false);

    // Different session cannot reuse grant cache and gets paused for approval
    const gOtherSession = await app.executor.execute(
      { id: "g2", name: "read_file", arguments: { path: extFile } },
      makeCtx({ sessionId: "ses_other" }),
    );
    expect(gOtherSession.status).toBe("approval_required");

    // Revoking grant blocks same session immediately even though cached previously
    app.policy.revokePermission(grant.id, "user");
    const gRevoked = await app.executor.execute(
      { id: "g3", name: "read_file", arguments: { path: extFile } },
      makeCtx({ sessionId: "ses_grant_1" }),
    );
    expect(gRevoked.status).toBe("approval_required");

    // 4. Short TTL expiration test
    let ttlRuns = 0;
    app.registry.register(
      defineTool({
        name: "ttl_read",
        description: "Short TTL read",
        capability: "fs.read",
        destructive: false,
        idempotent: true,
        cacheTtlMs: 30,
        inputSchema: z.object({}),
        outputSchema: z.object({ n: z.number().int().positive() }),
        resource: () => "ttl",
        paths: () => [],
        summary: () => "ttl",
        async execute() {
          ttlRuns += 1;
          return { summary: "ok", data: { n: ttlRuns }, evidence: [{ kind: "file_stat", detail: {} }] };
        },
      }),
    );
    await app.executor.execute({ id: "t1", name: "ttl_read", arguments: {} }, makeCtx());
    await app.executor.execute({ id: "t2", name: "ttl_read", arguments: {} }, makeCtx());
    expect(ttlRuns).toBe(1);
    await delay(50);
    await app.executor.execute({ id: "t3", name: "ttl_read", arguments: {} }, makeCtx());
    expect(ttlRuns).toBe(2);

    // 5. Output schema enforcement rejects non-conforming tool return
    app.registry.register(
      defineTool({
        name: "bad_output_tool",
        description: "Returns data violating outputSchema",
        capability: "fs.read",
        destructive: false,
        idempotent: true,
        inputSchema: z.object({}),
        outputSchema: z.object({ count: z.number().int() }),
        resource: () => "bad_out",
        paths: () => [],
        summary: () => "bad_out",
        async execute() {
          return { summary: "bad", data: { count: "not-a-number" }, evidence: [{ kind: "file_stat", detail: {} }] };
        },
      }),
    );
    const badOut = await app.executor.execute({ id: "bo1", name: "bad_output_tool", arguments: {} }, makeCtx());
    expect(badOut.status).toBe("failed");
    expect(badOut.error?.code).toBe("VERIFICATION_FAILED");
    expect(badOut.verificationStatus).toBe("failed");
  });
});

describe("Module 04A — Hardened Filesystem Tools, Execution Graph, Text/Live Parity & Background Tasks", () => {
  it("26-28. enforces UTF-8 safe truncation, binary rejection, directory guard, range reads, find_files, move_path approval+verification, and security denials", async () => {
    const truncated = truncateUtf8Safe("hello తెలుగు 🚀 world", 10);
    expect(truncated.truncated).toBe(true);
    expect(truncated.text.includes("\uFFFD")).toBe(false);

    const { app, workspace } = await makeTempApp();
    mkdirSync(join(workspace, "sub"), { recursive: true });
    writeFileSync(join(workspace, "sub", "alpha.ts"), "line1\nline2\nline3");
    writeFileSync(join(workspace, "bin.dat"), Buffer.from([0x00, 0x01, 0x02, 0xff]));

    // Line-range read + directory rejection + binary rejection
    const rangeRec = await app.executor.execute(
      { id: "rng", name: "read_file", arguments: { path: "sub/alpha.ts", startLine: 2, endLine: 2 } },
      makeCtx(),
    );
    expect(rangeRec.status).toBe("succeeded");
    expect((rangeRec.outcome?.data as Record<string, unknown>)["content"]).toBe("line2");

    const dirRec = await app.executor.execute({ id: "dir", name: "read_file", arguments: { path: "sub" } }, makeCtx());
    expect(dirRec.status).toBe("failed");
    expect(dirRec.error?.code).toBe("PATH_INVALID");

    const binRec = await app.executor.execute({ id: "bin", name: "read_file", arguments: { path: "bin.dat" } }, makeCtx());
    expect(binRec.status).toBe("failed");
    expect(binRec.error?.code).toBe("PATH_INVALID");

    // find_files & edit_file compact diff
    const findRec = await app.executor.execute(
      { id: "fnd", name: "find_files", arguments: { pattern: "*.ts" } },
      makeCtx(),
    );
    expect(findRec.status).toBe("succeeded");
    expect((findRec.outcome?.data as { files: string[] }).files).toEqual(["sub/alpha.ts"]);

    const editRec = await app.executor.execute(
      { id: "ed", name: "edit_file", arguments: { path: "sub/alpha.ts", find: "line2", replace: "LINE_TWO" } },
      makeCtx(),
    );
    expect(editRec.status).toBe("succeeded");
    expect((editRec.outcome?.data as { diffPreview: string }).diffPreview).toContain("- line2");
    expect((editRec.outcome?.data as { diffPreview: string }).diffPreview).toContain("+ LINE_TWO");

    // move_path requires approval, moves atomically, verifies hash, and cleans source
    const moveReq = await app.executor.execute(
      { id: "mv1", name: "move_path", arguments: { source: "sub/alpha.ts", destination: "sub/alpha.moved.ts" } },
      makeCtx({ runId: "run_mv" }),
    );
    expect(moveReq.status).toBe("approval_required");
    expect(existsSync(join(workspace, "sub", "alpha.ts"))).toBe(true);

    app.approvals.approve(moveReq.approval!.id, "user");
    const moveDone = await app.executor.execute(
      { id: "mv1", name: "move_path", arguments: { source: "sub/alpha.ts", destination: "sub/alpha.moved.ts" } },
      makeCtx({ runId: "run_mv" }),
      { approvalId: moveReq.approval!.id, decidedBy: "user" },
    );
    expect(moveDone.status).toBe("succeeded");
    expect(existsSync(join(workspace, "sub", "alpha.ts"))).toBe(false);
    expect(readFileSync(join(workspace, "sub", "alpha.moved.ts"), "utf8")).toContain("LINE_TWO");

    // Protected and escaped paths remain denied
    const escapeMove = await app.executor.execute(
      { id: "mv_esc", name: "move_path", arguments: { source: "sub/alpha.moved.ts", destination: "../outside.ts" } },
      makeCtx(),
    );
    expect(escapeMove.status).toBe("failed");
    expect(escapeMove.error?.code).toBe("PATH_OUTSIDE_WORKSPACE");
  });

  it("10-11, 29-34. supports conditional execution, DataTransformer + ToolGraphExecutor shared reads, Live parity, TaskRunner, emergency stop, audit lineage, and fail-closed native gate", async () => {
    // Conditional execution via ToolExecutor precondition
    const { app, workspace } = await makeTempApp([
      { kind: "text", text: "Completed background check." },
    ]);
    writeFileSync(join(workspace, "shared.txt"), "hello-m04a");

    const blockedPre = await app.executor.execute(
      { id: "pre1", name: "read_file", arguments: { path: "shared.txt" } },
      makeCtx(),
      { strategy: "conditional", precondition: () => false },
    );
    expect(blockedPre.status).toBe("failed");
    expect(blockedPre.resultStatus).toBe("dependency_blocked");
    expect(blockedPre.error?.code).toBe("DEPENDENCY_BLOCKED");

    // DataTransformer propagation in ExecutionGraph
    const graph = new ExecutionGraph("g_m04a_xfrm", "Data transformer verification");
    graph.addNode(new NodeDefinition({ id: "step1", nodeType: "tool_call", toolName: "src" }));
    graph.addNode(new NodeDefinition({ id: "step2", nodeType: "tool_call", toolName: "dst" }));
    graph.connect(
      "step1",
      "step2",
      new EdgeCondition({ conditionType: "field_comparison", fieldPath: "count", operator: ">", value: 0 }),
      new DataTransformer({ inheritedCount: "count" }),
    );
    let step2SawCount: unknown;
    const engine = new GraphExecutionEngine(graph, {
      runNode: async (node) => {
        if (node.id === "step1") return { count: 42 };
        step2SawCount = node.args["inheritedCount"];
        return { ok: true };
      },
    });
    const gRes = await engine.execute({}, { maxConcurrent: 2 });
    expect(gRes.status).toBe("completed");
    expect(step2SawCount).toBe(42);

    // ToolGraphExecutor allows shared parallel read_file on same path and enforces dependency failure propagation
    let overlapReaders = 0;
    let peakReaders = 0;
    const customReg = new ToolRegistry();
    for (const t of createFilesystemTools({ paths: app.paths, maxOutputBytes: 64_000 })) customReg.register(t);
    customReg.register(
      defineTool({
        name: "slow_reader",
        description: "Concurrent reader",
        capability: "fs.read",
        destructive: false,
        idempotent: true,
        resourceLockMode: "read",
        inputSchema: z.object({ path: z.string(), fail: z.boolean().optional() }),
        resource: (i) => i.path,
        paths: (i) => [join(workspace, i.path)],
        summary: () => "slow_reader",
        async execute(i) {
          overlapReaders += 1;
          peakReaders = Math.max(peakReaders, overlapReaders);
          await delay(25);
          overlapReaders -= 1;
          if (i.fail) throw new AelvoError("EXECUTION_FAILED", "upstream failed");
          return { summary: "read", data: { ok: true }, evidence: [{ kind: "file_stat", detail: {} }] };
        },
      }),
    );
    const localExec = new ToolExecutor({
      registry: customReg,
      policy: app.policy,
      approvals: app.approvals,
      audit: app.audit,
      logger: silentLogger,
      defaultTimeoutMs: 5_000,
    });
    const tg = new ToolGraphExecutor(localExec);
    const parallelReads = await tg.execute(
      [
        { id: "sr1", name: "slow_reader", arguments: { path: "shared.txt" } },
        { id: "sr2", name: "slow_reader", arguments: { path: "shared.txt" } },
      ],
      makeCtx(),
    );
    expect(parallelReads?.every((r) => r.status === "succeeded")).toBe(true);
    expect(peakReaders).toBe(2);

    // Dependency failure propagation via <id>.output reference
    const depFail = await tg.execute(
      [
        { id: "f1", name: "slow_reader", arguments: { path: "shared.txt", fail: true } },
        { id: "f2", name: "slow_reader", arguments: { path: "shared.txt", ref: "f1.output.ok" } },
      ],
      makeCtx(),
    );
    expect(depFail?.[0]?.status).toBe("failed");
    expect(depFail?.[1]?.resultStatus).toBe("dependency_blocked");
    expect(depFail?.[1]?.error?.code).toBe("DEPENDENCY_BLOCKED");

    // Live vs Text execution parity through LiveToolDispatcher & audit origin
    const liveRecords: unknown[] = [];
    const dispatcher = new LiveToolDispatcher({
      runtime: app.coordinator,
      approvals: app.approvals,
      callbacks: {
        onResult: (rec) => liveRecords.push(rec),
        onApprovalRequired: () => undefined,
      },
    });
    await dispatcher.dispatch(
      [{ id: "live_r1", name: "read_file", args: { path: "shared.txt" } }],
      makeCtx({ runId: "run_live_m04a", origin: "live" }),
    );
    const liveAudits = app.audit.query({ runId: "run_live_m04a" });
    expect(liveRecords).toHaveLength(1);
    expect(liveAudits.some((e) => e.origin === "live" && e.decision === "executed" && e.executionId === "live_r1")).toBe(true);

    // TaskRunner integration + fail-closed execute_process even with native binary absent
    const task = app.tasks.enqueue({ kind: "chat", payload: { input: "Check task run" } });
    const taskOut = await app.taskRunner.runOne("worker_m04a");
    expect(taskOut?.status).toBe("completed");
    expect(task.id.length).toBeGreaterThan(0);

    // Emergency stop blocks subsequent dispatches & invalidates cache
    app.activateEmergencyStop("user", "M04A emergency check");
    expect(app.executor.cacheSize()).toBe(0);
    const postStop = await app.executor.execute(
      { id: "after_stop", name: "read_file", arguments: { path: "shared.txt" } },
      makeCtx(),
    );
    expect(postStop.status).toBe("denied");
    expect(postStop.error?.code).toBe("EMERGENCY_STOP");

    // Verify native execute_process never leaks into descriptors and fails closed if invoked after resume
    app.resumeEmergencyStop("user", "resume");
    expect(app.registry.descriptors().some((d) => d.name === "execute_process")).toBe(false);
    const nativeDeny = await app.executor.execute(
      { id: "nat1", name: "execute_process", arguments: { executable: "whoami", args: [] } },
      makeCtx(),
    );
    expect(nativeDeny.status).toBe("denied");
    expect(app.state()["toolExecution"]).toBeDefined();
  });

  it("M04A residual fixes: retains unsettled lock ownership & quarantines non-cooperative mutations, validates cache against external file edits, and prevents starvation via priority aging", async () => {
    // 1. Non-cooperative cancellation retains lock & concurrency slot until background settle, quarantines mutation, invalidates cache on late finish, and reconciles cleanly
    const { app, workspace } = await makeTempApp();
    const targetFile = join(workspace, "noncoop.txt");
    writeFileSync(targetFile, "initial");

    // Warm read cache on targetFile
    const preRead = await app.executor.execute(
      { id: "nc_r1", name: "read_file", arguments: { path: "noncoop.txt" } },
      makeCtx(),
    );
    expect(preRead.status).toBe("succeeded");
    expect(app.executor.cacheSize()).toBe(1);

    let bgFinish!: () => void;
    let lateWritten = false;
    app.registry.register(
      defineTool({
        name: "noncoop_mutator",
        description: "Deliberately ignores AbortSignal and mutates late",
        capability: "fs.write",
        destructive: true,
        idempotent: false,
        resourceLockMode: "write",
        timeoutMs: 40,
        inputSchema: z.object({ path: z.string() }),
        resource: (i) => i.path,
        paths: (i) => [join(workspace, i.path)],
        summary: () => "noncoop",
        async execute() {
          // Intentionally ignores context.signal until externally triggered
          await new Promise<void>((resolve) => {
            bgFinish = () => {
              lateWritten = true;
              writeFileSync(targetFile, "late-mutation");
              resolve();
            };
          });
          return { summary: "late", data: { ok: true }, evidence: [{ kind: "file_stat", detail: {} }] };
        },
      }),
    );

    app.policy.setAutonomy("high", "user");
    app.policy.grantPermission(
      { capabilities: ["fs.write"], tools: ["noncoop_mutator"], allowDestructive: true, reason: "test" },
      "user",
    );

    const timedOut = await app.executor.execute(
      { id: "nc_m1", name: "noncoop_mutator", arguments: { path: "noncoop.txt" } },
      makeCtx(),
    );
    expect(timedOut.status).toBe("failed");
    expect(timedOut.resultStatus).toBe("effect_uncertain");
    expect(timedOut.sideEffectCertainty).toBe("uncertain");
    // While still running in background, concurrency slot & lock & quarantine are retained!
    expect(app.executor.stats().coordinator.unsettledCount).toBe(1);
    expect(app.executor.stats().coordinator.activeCount).toBe(1);
    expect(app.executor.stats().coordinator.quarantinedPaths.length).toBeGreaterThan(0);

    // Conflicting operation fails closed due to quarantine while unsettled
    const blockedWhileQuarantined = await app.executor.execute(
      { id: "nc_w2", name: "write_file", arguments: { path: "noncoop.txt", content: "race", overwrite: true } },
      makeCtx(),
    );
    expect(blockedWhileQuarantined.status).toBe("failed");
    expect(blockedWhileQuarantined.error?.message).toContain("quarantined");

    // Even calling reconcile BEFORE background op settles refuses to clear active lock's quarantine
    expect(app.executor.reconcileQuarantine(targetFile)).toBe(0);

    // Now let the non-cooperative op complete late in background
    bgFinish();
    await delay(20);
    expect(lateWritten).toBe(true);
    // Late finish automatically invalidated stale cache & released active concurrency slot, while keeping quarantine until explicit reconciliation!
    expect(app.executor.stats().coordinator.unsettledCount).toBe(0);
    expect(app.executor.stats().coordinator.activeCount).toBe(0);
    expect(app.executor.cacheSize()).toBe(0);

    // Reconcile now clears quarantine cleanly and subsequent verified read sees late-mutation
    expect(app.executor.reconcileQuarantine(targetFile)).toBe(1);
    const postReconcileRead = await app.executor.execute(
      { id: "nc_r2", name: "read_file", arguments: { path: "noncoop.txt" } },
      makeCtx(),
    );
    expect(postReconcileRead.status).toBe("succeeded");
    expect((postReconcileRead.outcome?.data as Record<string, unknown>)["content"]).toBe("late-mutation");

    // 2. External file modification outside AELVO immediately invalidates cached read within TTL
    const extTarget = join(workspace, "ext-watch.txt");
    writeFileSync(extTarget, "version-1");
    const extR1 = await app.executor.execute(
      { id: "ext1", name: "read_file", arguments: { path: "ext-watch.txt" } },
      makeCtx(),
    );
    expect((extR1.outcome?.data as Record<string, unknown>)["content"]).toBe("version-1");

    // External modification (not through ToolExecutor!) with different content/size/mtime
    await delay(20);
    writeFileSync(extTarget, "version-2-externally-edited");
    const extR2 = await app.executor.execute(
      { id: "ext2", name: "read_file", arguments: { path: "ext-watch.txt" } },
      makeCtx(),
    );
    expect(extR2.cached).toBe(false);
    expect(extR2.cacheStatus).toBe("miss");
    expect((extR2.outcome?.data as Record<string, unknown>)["content"]).toBe("version-2-externally-edited");

    // 3. Priority aging prevents continuous high-priority stream from starving a queued low-priority request
    const fairCoord = new ToolExecutionCoordinator({ maxConcurrent: 1, agingMs: 25 });
    const ac = new AbortController();
    const order: string[] = [];
    const holder = await fairCoord.acquire({ toolName: "t", lockMode: "none", paths: [], signal: ac.signal });
    const lowPromise = fairCoord
      .acquire({ toolName: "t", lockMode: "none", paths: [], priority: "low", signal: ac.signal })
      .then((l) => {
        order.push("low");
        l.release();
      });
    // Wait long enough for low request to age >4 intervals (weight 0 + >=4 > critical weight 3)
    await delay(110);
    const freshCritical = fairCoord
      .acquire({ toolName: "t", lockMode: "none", paths: [], priority: "critical", signal: ac.signal })
      .then((l) => {
        order.push("fresh_critical");
        l.release();
      });
    holder.release();
    await Promise.all([lowPromise, freshCritical]);
    expect(order).toEqual(["low", "fresh_critical"]);
  });
});

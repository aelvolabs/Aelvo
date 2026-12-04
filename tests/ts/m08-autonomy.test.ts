import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AelvoApplication } from "../../src/app.js";
import { resolveLocalWallClock, resolveMissedRuns } from "../../src/autonomy/time.js";
import { evaluateConditionPredicate } from "../../src/autonomy/triggers.js";
import { testConfig } from "./helpers.js";
import type {
  ProviderGateway,
  ProviderRequest,
  ProviderResponse,
  ProviderStreamEvent,
} from "../../src/intelligence/providers/types.js";
import type { CredentialBackend } from "../../src/security/credentials/backends.js";

class InMemoryCredentialBackend implements CredentialBackend {
  readonly kind = "env" as const;
  private readonly secrets = new Map<string, string>();
  async available(): Promise<boolean> { return true; }
  async set(name: string, secret: string): Promise<void> { this.secrets.set(name, secret); }
  async get(name: string): Promise<string | undefined> { return this.secrets.get(name); }
  async delete(name: string): Promise<boolean> { return this.secrets.delete(name); }
}

function withTempWorkspace(fn: (ctx: { dir: string; dataDir: string }) => Promise<void> | void) {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), "aelvo-m08-"));
    const dir = join(root, "ws");
    const dataDir = join(root, "data");
    try {
      const { mkdirSync } = await import("node:fs");
      mkdirSync(dir, { recursive: true });
      mkdirSync(dataDir, { recursive: true });
      await fn({ dir, dataDir });
    } finally {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Ignore transient Windows WAL cleanup delay
      }
    }
  };
}

function makeTestGateway(handler: (req: ProviderRequest) => { text: string }): ProviderGateway {
  return {
    name: "test-gateway",
    model: "test-model",
    capabilities: () => ({
      streaming: true,
      functionCalling: true,
      nativeAudio: false,
      liveSession: false,
    }),
    async generate(req: ProviderRequest): Promise<ProviderResponse> {
      const { text } = handler(req);
      return {
        text,
        functionCalls: [],
        usage: { inputTokens: 10, outputTokens: 5 },
        finishReason: "STOP",
      };
    },
    async *stream(req: ProviderRequest): AsyncIterable<ProviderStreamEvent> {
      const { text } = handler(req);
      const usage = { inputTokens: 10, outputTokens: 5 };
      if (text) yield { type: "text", text };
      yield { type: "usage", usage };
      yield { type: "done", response: { text, functionCalls: [], usage, finishReason: "STOP" } };
    },
  };
}

describe("M08 Autonomous Operation, Scheduling, Triggers & Governance", () => {
  it(
    "routes complex objectives through RunCoordinator -> AgentExecutionController and keeps simple chat lightweight",
    withTempWorkspace(async ({ dir, dataDir }) => {
      writeFileSync(join(dir, "hello.txt"), "M08_CONTENT", "utf8");
      let planSynthesized = false;

      const gateway = makeTestGateway((req) => {
        if (req.structuredOutput?.schemaName === "ExecutablePlan") {
          planSynthesized = true;
          return {
            text: JSON.stringify({
              nodes: [
                {
                  id: "read_step",
                  objective: "Read hello.txt",
                  operation: "tool_call",
                  toolName: "read_file",
                  input: { path: "hello.txt" },
                  dependencies: [],
                  successCriteria: "File content returned",
                  criticality: "critical",
                },
              ],
              successConditions: ["hello.txt read"],
            }),
          };
        }
        return { text: "Simple chat reply" };
      });

      const app = await AelvoApplication.create({
        config: testConfig(dir, dataDir),
        gateway,
        credentialBackend: new InMemoryCredentialBackend(),
      });

      // Simple conversation uses lightweight loop (no plan synthesis)
      const simple = await app.startRun("Hello there");
      expect(simple.status).toBe("completed");
      expect(simple.output).toBe("Simple chat reply");
      expect(planSynthesized).toBe(false);

      // Complex multi-step objective triggers AgentExecutionController + records ExperienceRecord
      const complex = await app.startRun(
        "First read hello.txt, then inspect the workspace files in parallel, and verify all outputs",
      );
      expect(complex.status).toBe("completed");
      expect(planSynthesized).toBe(true);
      expect(app.memoryEngine.learning.listExperiences().length).toBeGreaterThanOrEqual(1);
      app.close();
    }),
  );

  it(
    "executes scheduled objective, emits deduplicated notification, and enforces duplicate lease / stale epoch protection",
    withTempWorkspace(async ({ dir, dataDir }) => {
      const gateway = makeTestGateway(() => ({
        text: "Scheduled check complete",
      }));

      const app = await AelvoApplication.create({
        config: testConfig(dir, dataDir),
        gateway,
        credentialBackend: new InMemoryCredentialBackend(),
      });

      const pastIso = new Date(Date.now() - 5_000).toISOString();
      const obj = app.objectives.createObjective({
        goal: "Run periodic status summary",
        trigger: { kind: "one_time", runAt: pastIso },
        priority: 80,
      });

      const tickRes = await app.autonomy.tick(new Date());
      expect(tickRes.occurrencesExecuted).toBe(1);

      const updated = app.objectives.requireObjective(obj.id);
      expect(updated.state).toBe("completed");
      expect(app.notifications.listUnread().length).toBeGreaterThanOrEqual(1);

      // Stale generation update must be rejected
      expect(() => app.objectives.transitionObjective(obj.id, "paused", 1)).toThrow();

      // Simultaneous claim on same occurrence: only 1 worker wins, stale epoch rejected
      const obj2 = app.objectives.createObjective({
        goal: "Lease test",
        trigger: { kind: "one_time", runAt: pastIso },
      });
      const occ = app.objectives.createOccurrence(obj2.id, pastIso, "unique_occ_1");
      const occDup = app.objectives.createOccurrence(obj2.id, pastIso, "unique_occ_1");
      expect(occDup.id).toBe(occ.id);

      const claimA = app.objectives.claimOccurrence(occ.id, "worker-A", 10_000);
      const claimB = app.objectives.claimOccurrence(occ.id, "worker-B", 10_000);
      expect(claimA).not.toBeNull();
      expect(claimB).toBeNull();
      expect(app.objectives.completeOccurrence(occ.id, "worker-B", claimA!.leaseEpoch)).toBeNull();
      expect(app.objectives.completeOccurrence(occ.id, "worker-A", 0)).toBeNull();
      expect(app.objectives.completeOccurrence(occ.id, "worker-A", claimA!.leaseEpoch)).not.toBeNull();

      app.close();
    }),
  );

  it(
    "recovers interrupted uncertain occurrences safely across restart and enforces standing auth, budgets & emergency stop",
    withTempWorkspace(async ({ dir, dataDir }) => {
      const gateway = makeTestGateway(() => ({ text: "ok" }));

      // Run 1: create uncertain running occurrence + revoked standing auth + exhausted budget
      const app1 = await AelvoApplication.create({
        config: testConfig(dir, dataDir),
        gateway,
        credentialBackend: new InMemoryCredentialBackend(),
      });

      const objUncertain = app1.objectives.createObjective({
        goal: "Uncertain external mutation",
        trigger: { kind: "one_time", runAt: new Date(Date.now() + 3_600_000).toISOString() },
      });
      const occ = app1.objectives.createOccurrence(objUncertain.id, new Date().toISOString());
      app1.objectives.claimOccurrence(occ.id, "crashed-worker", 30_000);

      const objAuth = app1.objectives.createObjective({
        goal: "Revoked standing auth task",
        trigger: { kind: "one_time", runAt: new Date(Date.now() - 1000).toISOString() },
        standingAuth: {
          permittedOperations: ["read_file"],
          approvedScope: dir,
          allowedDestinations: [],
          maxExecutions: 5,
          executionCount: 0,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          revoked: false,
          requirePerOccurrenceConfirm: false,
        },
      });
      app1.objectives.revokeStandingAuthorization(objAuth.id);

      const objBudget = app1.objectives.createObjective({
        goal: "Budget exhausted task",
        trigger: { kind: "one_time", runAt: new Date(Date.now() - 1000).toISOString() },
        budget: { maxTokens: 100, usedTokens: 100 },
      });

      app1.close();

      // Run 2: restart on same DB
      const app2 = await AelvoApplication.create({
        config: testConfig(dir, dataDir),
        gateway,
        credentialBackend: new InMemoryCredentialBackend(),
      });

      const occs = app2.objectives.listOccurrences(objUncertain.id);
      expect(occs[0]!.state).toBe("blocked");

      await app2.autonomy.tick(new Date());
      expect(app2.objectives.requireObjective(objAuth.id).state).toBe("waiting_for_approval");
      expect(app2.objectives.requireObjective(objBudget.id).state).toBe("blocked");

      // Emergency stop disables autonomy
      app2.activateEmergencyStop("user", "test emergency");
      expect(app2.autonomy.isEnabled()).toBe(false);
      const stoppedTick = await app2.autonomy.tick(new Date());
      expect(stoppedTick.occurrencesExecuted).toBe(0);

      app2.close();
    }),
  );

  it(
    "handles timezone DST transitions, missed-run catchup bounds, event storms, conditions, and notification dedup/quiet hours",
    withTempWorkspace(async ({ dir, dataDir }) => {
      // DST spring-forward in America/New_York: 2026-03-08 02:30 does not exist -> advances
      const spring = resolveLocalWallClock(2026, 3, 8, 2, 30, "America/New_York");
      expect(Number.isFinite(spring.getTime())).toBe(true);

      // Missed-run bounded catch-up never returns unlimited backlog
      const missed = resolveMissedRuns({
        scheduledAt: new Date("2026-01-01T00:00:00.000Z"),
        now: new Date("2026-01-01T05:00:00.000Z"),
        trigger: { kind: "interval", everyMs: 60_000 },
        timeZone: "UTC",
        policy: "bounded_catchup",
        maxCatchup: 3,
      });
      expect(missed.runTimes.length).toBe(3);

      // Condition predicate deterministic evaluation
      expect(
        evaluateConditionPredicate(
          { kind: "condition", metric: "queue_depth", op: "gt", threshold: 5, checkIntervalMs: 1000 },
          { queue_depth: 8 },
        ),
      ).toBe(true);

      const gateway = makeTestGateway(() => ({ text: "triggered" }));
      const app = await AelvoApplication.create({
        config: testConfig(dir, dataDir),
        gateway,
        credentialBackend: new InMemoryCredentialBackend(),
      });

      const evtObj = app.objectives.createObjective({
        goal: "React to test.alert",
        trigger: { kind: "event", eventType: "test.alert", source: "monitor", cooldownMs: 10_000 },
      });

      // Duplicate eventId rejected; storm bounded
      expect(app.autonomy.notifyEvent({ eventId: "e1", eventType: "test.alert", source: "monitor" }).accepted).toBe(true);
      expect(app.autonomy.notifyEvent({ eventId: "e1", eventType: "test.alert", source: "monitor" }).accepted).toBe(false);

      await app.autonomy.tick(new Date());
      expect(app.objectives.listOccurrences(evtObj.id).length).toBe(1);

      // Notification deduplication + quiet hours
      app.notifications.setQuietHours({ startHour: 0, endHour: 24 });
      const n1 = app.notifications.notify({
        category: "condition_changed",
        dedupKey: "quiet_dup_1",
        title: "Quiet Notice",
        body: "Deferred",
        urgency: "low",
      });
      const n2 = app.notifications.notify({
        category: "condition_changed",
        dedupKey: "quiet_dup_1",
        title: "Quiet Notice",
        body: "Deferred",
        urgency: "low",
      });
      expect(n1.id).toBe(n2.id);
      expect(n1.delivered).toBe(false);

      app.close();
    }),
  );
});

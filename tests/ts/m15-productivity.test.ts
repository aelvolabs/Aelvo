import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AelvoApplication } from "../../src/app.js";
import { silentLogger } from "../../src/observability/logger.js";
import { MockGateway } from "../../src/intelligence/providers/mock/gateway.js";
import { createPkceAuthorizationRequest, OAuthPkceClient } from "../../src/productivity/accounts.js";
import {
  assertValidDraftHash,
  prioritizeTasks,
  resolveContact,
  sanitizeDocumentText,
  scoreEmailPriority,
  validateAttachment,
} from "../../src/productivity/intelligence.js";
import {
  GoogleProductivityAdapter,
  hashDraftPayload,
  MicrosoftGraphAdapter,
} from "../../src/productivity/providers.js";
import { findFeasibleSlots, mergeBusyIntervals, subtractBusyIntervals } from "../../src/productivity/scheduling.js";
import { ProductivityService } from "../../src/productivity/service.js";
import { MemoryCredentialBackend } from "../../src/security/credentials/backends.js";
import { testConfig } from "./helpers.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("M15A/B — PKCE OAuth, Issuer/Audience Validation & Account Isolation", () => {
  it("generates S256 PKCE request, rejects non-loopback redirect, and exchanges code via loopback HTTP", async () => {
    expect(() =>
      createPkceAuthorizationRequest({
        authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
        clientId: "cid-1",
        redirectUri: "https://evil.example.com/cb",
        scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
        expectedIssuer: "https://accounts.google.com",
      }),
    ).toThrow(/loopback/i);

    const req = createPkceAuthorizationRequest({
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      clientId: "cid-1",
      redirectUri: "http://127.0.0.1:43210/callback",
      scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
      expectedIssuer: "https://accounts.google.com",
      expectedAudience: "cid-1",
    });
    expect(req.codeChallenge.length).toBeGreaterThan(20);
    expect(req.authorizationUrl).toContain("code_challenge_method=S256");

    const server = createServer((httpReq, res) => {
      if (httpReq.url === "/token") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: "tok-google-1234567890",
            refresh_token: "ref-google-1234567890",
            expires_in: 3600,
            scope: "https://www.googleapis.com/auth/gmail.readonly",
            id_token_issuer: "https://accounts.google.com",
            iss: "https://accounts.google.com",
            aud: "cid-1",
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    try {
      const oauth = new OAuthPkceClient();
      await expect(
        oauth.exchangeCode({
          tokenEndpoint: `http://127.0.0.1:${port}/token`,
          clientId: "cid-1",
          code: "auth-code-1",
          returnedState: "wrong-state",
          returnedRedirectUri: req.redirectUri,
          pkce: req,
        }),
      ).rejects.toThrow(/state mismatch/i);

      const tok = await oauth.exchangeCode({
        tokenEndpoint: `http://127.0.0.1:${port}/token`,
        clientId: "cid-1",
        code: "auth-code-1",
        returnedState: req.state,
        returnedRedirectUri: req.redirectUri,
        pkce: req,
      });
      expect(tok.accessToken).toBe("tok-google-1234567890");
      expect(tok.refreshToken).toBe("ref-google-1234567890");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("isolates accounts, invalidates cache on revocation, and blocks expired tokens", async () => {
    const dir = makeTempDir("aelvo-m15-acct-");
    const dataDir = makeTempDir("aelvo-m15-acct-data-");
    const app = await AelvoApplication.create({
      config: testConfig(dir, dataDir),
      logger: silentLogger,
      credentialBackend: new MemoryCredentialBackend(),
    });
    try {
      await app.credentials.set("cred_work", "secret-work-token-123456", { credentialType: "oauth_token" });
      app.productivity.accounts.registerAccount({
        accountId: "work_google",
        provider: "google",
        displayName: "Work Google",
        credentialRef: "cred_work",
        scopes: ["gmail.readonly"],
      });
      app.productivity.accounts.registerAccount({
        accountId: "personal_ms",
        provider: "microsoft",
        displayName: "Personal MS",
        credentialRef: "cred_personal",
        tokenExpiresAt: new Date(Date.now() - 60_000).toISOString(),
      });

      app.productivity.accounts.setCache("work_google", "google", "mail", "q1", [{ id: "m1" }], 60_000);
      expect(app.productivity.accounts.getCache("work_google", "google", "mail", "q1")).toEqual([{ id: "m1" }]);
      expect(app.productivity.accounts.getCache("personal_ms", "google", "mail", "q1")).toBeUndefined();

      expect(() => app.productivity.accounts.assertAuthorizedAccount("personal_ms")).toThrow(/expired/i);

      await app.productivity.accounts.revokeAccount("work_google");
      expect(app.productivity.accounts.getCache("work_google", "google", "mail", "q1")).toBeUndefined();
      expect(() => app.productivity.accounts.assertAuthorizedAccount("work_google")).toThrow(/revoked/i);
    } finally {
      app.close();
    }
  });
});

describe("M15C/D — O(n log n) Scheduling, Priority Scoring, Contacts & Sanitization", () => {
  it("merges overlapping busy intervals and computes timezone-aware buffered feasible slots", () => {
    const merged = mergeBusyIntervals([
      { startMs: 100, endMs: 300 },
      { startMs: 250, endMs: 450 },
      { startMs: 600, endMs: 700 },
    ]);
    expect(merged).toEqual([
      { startMs: 100, endMs: 450 },
      { startMs: 600, endMs: 700 },
    ]);

    const free = subtractBusyIntervals({ startMs: 0, endMs: 1000 }, merged);
    expect(free).toEqual([
      { startMs: 0, endMs: 100 },
      { startMs: 450, endMs: 600 },
      { startMs: 700, endMs: 1000 },
    ]);

    // 2026-12-07 is a Monday
    const slots = findFeasibleSlots({
      rangeStartIso: "2026-12-07T08:00:00Z",
      rangeEndIso: "2026-12-07T18:00:00Z",
      durationMinutes: 60,
      bufferMinutes: 15,
      timeZone: "UTC",
      busyIntervals: [
        {
          startMs: Date.parse("2026-12-07T09:30:00Z"),
          endMs: Date.parse("2026-12-07T11:00:00Z"),
        },
      ],
    });
    expect(slots.length).toBeGreaterThan(0);
    // Busy [09:30, 11:00] with 15m buffer => [09:15, 11:15] blocked => first slot >= 11:15
    for (const s of slots) {
      const sMs = Date.parse(s.startIso);
      const eMs = Date.parse(s.endIso);
      expect(sMs >= Date.parse("2026-12-07T11:15:00Z") || eMs <= Date.parse("2026-12-07T09:15:00Z")).toBe(true);
    }
  });

  it("blocks executable/oversized attachments, scores urgent emails, resolves ambiguous contacts, and prioritizes tasks", () => {
    expect(
      validateAttachment({ id: "a1", filename: "payload.exe", mimeType: "application/octet-stream", sizeBytes: 100 }).safe,
    ).toBe(false);
    expect(
      validateAttachment({ id: "a2", filename: "../../etc/passwd", mimeType: "text/plain", sizeBytes: 100 }).safe,
    ).toBe(false);
    expect(
      validateAttachment({ id: "a3", filename: "big.pdf", mimeType: "application/pdf", sizeBytes: 11 * 1024 * 1024 }).safe,
    ).toBe(false);
    expect(
      validateAttachment({ id: "a4", filename: "report.pdf", mimeType: "application/pdf", sizeBytes: 2048 }).safe,
    ).toBe(true);

    const score = scoreEmailPriority(
      {
        id: "m1",
        threadId: "t1",
        accountId: "a1",
        from: "boss@company.com",
        to: ["me@company.com"],
        subject: "Action required before deadline 2026-12-08",
        snippet: "Please review",
        receivedAt: new Date().toISOString(),
        unread: true,
        labels: ["IMPORTANT"],
        attachments: [],
        untrusted: true,
      },
      { importantSenders: ["boss@company.com"] },
    );
    expect(score.score).toBeGreaterThan(0.5);

    const contacts = [
      { id: "c1", accountId: "acct_a", displayName: "Alex Rivera", email: "alex.r@a.com" },
      { id: "c2", accountId: "acct_a", displayName: "Alex Chen", email: "alex.c@a.com" },
      { id: "c3", accountId: "acct_b", displayName: "Alex Rivera", email: "alex@b.com" },
    ];
    const ambig = resolveContact(contacts, "Alex", "acct_a");
    expect(ambig.ambiguous).toBe(true);
    expect(ambig.resolved).toBeUndefined();
    const exact = resolveContact(contacts, "alex@b.com", "acct_b");
    expect(exact.ambiguous).toBe(false);
    expect(exact.resolved?.id).toBe("c3");

    expect(sanitizeDocumentText("Hello\x00\x07\x1b[31mWorld\nLine2").text).toBe("HelloWorld\nLine2");
    expect(() => assertValidDraftHash("a".repeat(64), "b".repeat(64))).toThrow(/re-approval required/i);

    const nowMs = Date.parse("2026-12-07T10:00:00Z");
    const ranked = prioritizeTasks(
      [
        {
          id: "t_dep",
          accountId: "local",
          title: "Unblocker",
          notes: "",
          status: "pending",
          priority: 4,
          importance: 5,
          dueAt: "2026-12-07T14:00:00Z",
          effortMinutes: 30,
          dependencies: [],
          createdAt: "2026-12-07T08:00:00Z",
          updatedAt: "2026-12-07T08:00:00Z",
        },
        {
          id: "t_blocked",
          accountId: "local",
          title: "Blocked task",
          notes: "",
          status: "pending",
          priority: 2,
          importance: 2,
          effortMinutes: 30,
          dependencies: ["t_dep"],
          createdAt: "2026-12-07T08:00:00Z",
          updatedAt: "2026-12-07T08:00:00Z",
        },
      ],
      nowMs,
    );
    expect(ranked[0]!.task.id).toBe("t_dep");
  });
});

describe("M15E — Loopback Wire-Level Google & Microsoft Adapters + Duplicate-Send Ledger", () => {
  it("verifies GoogleProductivityAdapter & MicrosoftGraphAdapter wire payloads and prevents duplicate uncertain sends", async () => {
    let sendAttempts = 0;
    const server = createServer((req, res) => {
      const url = req.url ?? "/";
      if (url.startsWith("/gmail/v1/users/me/messages?q=")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            messages: [
              {
                id: "gmsg-1",
                threadId: "gthr-1",
                from: "alice@example.com",
                to: ["me@example.com"],
                subject: "Quarterly Review",
                snippet: "Quarterly review at 2pm",
                receivedAt: "2026-12-07T09:00:00Z",
                unread: true,
                labelIds: ["UNREAD", "IMPORTANT"],
              },
            ],
          }),
        );
        return;
      }
      if (url === "/gmail/v1/users/me/messages/gmsg-1?format=metadata") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "gmsg-1",
            threadId: "gthr-1",
            snippet: "Quarterly review at 2pm",
            labelIds: ["UNREAD", "IMPORTANT"],
            payload: {
              headers: [
                { name: "From", value: "alice@example.com" },
                { name: "To", value: "me@example.com" },
                { name: "Subject", value: "Quarterly Review" },
                { name: "Date", value: "2026-12-07T09:00:00Z" },
              ],
            },
          }),
        );
        return;
      }
      if (url === "/gmail/v1/users/me/messages/send") {
        sendAttempts += 1;
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "transient_timeout_after_dispatch" }));
        return;
      }
      if (url.startsWith("/v1.0/me/messages?")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            value: [
              {
                id: "msmsg-1",
                conversationId: "msthr-1",
                subject: "Roadmap Sync",
                bodyPreview: "Let us meet tomorrow",
                receivedDateTime: "2026-12-07T08:00:00Z",
                isRead: false,
                from: { emailAddress: { address: "bob@contoso.com" } },
                toRecipients: [{ emailAddress: { address: "me@contoso.com" } }],
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    const dir = makeTempDir("aelvo-m15-wire-");
    const dataDir = makeTempDir("aelvo-m15-wire-data-");
    const app = await AelvoApplication.create({
      config: testConfig(dir, dataDir),
      logger: silentLogger,
      credentialBackend: new MemoryCredentialBackend(),
    });
    try {
      await app.credentials.set("cred_g", "google-access-token-123456", { credentialType: "oauth_token" });
      await app.credentials.set("cred_m", "ms-access-token-123456", { credentialType: "oauth_token" });

      const svc = new ProductivityService(app.db, app.credentials, app.paths, {
        google: new GoogleProductivityAdapter(fetch, {
          gmail: `http://127.0.0.1:${port}/gmail/v1`,
          calendar: `http://127.0.0.1:${port}/calendar/v3`,
          drive: `http://127.0.0.1:${port}/drive/v3`,
          people: `http://127.0.0.1:${port}/people/v1`,
        }),
        microsoft: new MicrosoftGraphAdapter(fetch, `http://127.0.0.1:${port}/v1.0`),
      });
      svc.accounts.registerAccount({
        accountId: "g_work",
        provider: "google",
        displayName: "Google Work",
        credentialRef: "cred_g",
      });
      svc.accounts.registerAccount({
        accountId: "m_work",
        provider: "microsoft",
        displayName: "MS Work",
        credentialRef: "cred_m",
      });

      const gMsgs = await svc.searchEmail("g_work", "Quarterly", 5);
      expect(gMsgs).toHaveLength(1);
      expect(gMsgs[0]!.subject).toBe("Quarterly Review");

      const msMsgs = await svc.searchEmail("m_work", "Roadmap", 5);
      expect(msMsgs).toHaveLength(1);
      expect(msMsgs[0]!.from).toBe("bob@contoso.com");

      const draft = svc.prepareEmailDraft({
        accountId: "g_work",
        to: ["alice@example.com"],
        subject: "Confirmed",
        body: "See you at 2pm",
      });
      expect(draft.targetHash).toBe(
        hashDraftPayload({
          accountId: "g_work",
          to: ["alice@example.com"],
          subject: "Confirmed",
          body: "See you at 2pm",
        }),
      );
      await expect(svc.sendEmail(draft)).rejects.toThrow();
      // Second attempt must be refused locally without hitting the provider again
      await expect(svc.sendEmail(draft)).rejects.toThrow(/Refusing duplicate send_email/i);
      expect(sendAttempts).toBe(1);
    } finally {
      app.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("M15F — Governed ToolRegistry, E2E Workflow, Daily Briefing & Experience Learning", () => {
  it("executes governed productivity tools via AelvoApplication.startRun, produces briefing, and applies experience learning", async () => {
    const dir = makeTempDir("aelvo-m15-e2e-");
    const dataDir = makeTempDir("aelvo-m15-e2e-data-");
    writeFileSync(join(dir, "meeting-notes.md"), "# Q4 Roadmap\nAction: Prepare budget\x00\n", "utf8");

    const gateway = new MockGateway([
      {
        kind: "calls",
        calls: [
          {
            id: "call_1",
            name: "create_personal_task",
            args: {
              title: "Prepare Q4 budget",
              priority: 5,
              importance: 5,
              dueAt: "2026-12-08T17:00:00Z",
            },
          },
          {
            id: "call_2",
            name: "search_documents",
            args: { accountId: "local", query: "Roadmap" },
          },
        ],
      },
      {
        kind: "calls",
        calls: [
          {
            id: "call_3",
            name: "daily_briefing",
            args: {},
          },
        ],
      },
      {
        kind: "text",
        text: "Created task 'Prepare Q4 budget', found meeting-notes.md, and generated your daily briefing.",
      },
    ]);

    const app = await AelvoApplication.create({
      config: {
        ...testConfig(dir, dataDir),
        autonomy: "high" as const,
      },
      logger: silentLogger,
      gateway,
      credentialBackend: new MemoryCredentialBackend(),
    });
    try {
      expect(app.registry.get("send_email")?.destructive).toBe(true);
      expect(app.registry.get("create_calendar_event")?.destructive).toBe(true);
      expect(app.registry.get("prepare_email_draft")?.destructive).toBe(false);

      let res = await app.startRun(
        "Add a high-priority task to prepare the Q4 budget, check roadmap docs, and give me a daily briefing.",
        {},
        "sess-m15",
      );
      for (let i = 0; i < 10 && res.status === "waiting_for_approval" && res.approval; i++) {
        const next = await app.resolveApproval(res.approval.id, true);
        if (!next) break;
        res = next;
      }
      expect(res.status).toBe("completed");
      expect(res.output).toContain("daily briefing");

      const tasks = app.productivity.local.listTasks("local");
      expect(tasks.some((t) => t.title === "Prepare Q4 budget")).toBe(true);

      // Verify M07 experience recording & strategy retrieval for productivity workflows
      await app.memoryEngine.recordExperience({
        objectiveCategory: "productivity_briefing",
        environmentSummary: "Local workspace with personal tasks and a daily briefing request",
        planStructure: ["retrieve tasks", "rank tasks", "generate briefing"],
        tools: ["daily_briefing", "list_personal_tasks"],
        verificationOutcome: "verified",
        completed: true,
        durationMs: 42,
        tokensUsed: 0,
        costUsd: 0,
      });
      const strategies = app.memoryEngine.learning.queryProcedures("productivity_briefing", { limit: 3 });
      expect(strategies.length).toBeGreaterThan(0);
      expect(strategies[0]!.procedure.tools).toContain("daily_briefing");
    } finally {
      app.close();
    }
  });
});

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AelvoApplication } from "../../src/app.js";
import { loadConfig } from "../../src/config/index.js";
import type {
  ProviderGateway,
  ProviderRequest,
  ProviderResponse,
  ProviderStreamEvent,
} from "../../src/intelligence/providers/types.js";
import { selectToolsForTask } from "../../src/intelligence/context/tool-selector.js";
import { ApprovalService } from "../../src/security/approvals/service.js";
import { formatSystemDateTime } from "../../src/tools/os/datetime.js";
import type { SearchProvider } from "../../src/tools/network/types.js";

class ScriptedModelGateway implements ProviderGateway {
  readonly name = "mock-realworld";
  readonly model = "gemini-3.1-flash-lite";
  private idx = 0;
  readonly seenRequests: ProviderRequest[] = [];

  constructor(private readonly handler: (req: ProviderRequest, callIndex: number) => ProviderResponse) {}

  capabilities() {
    return {
      streaming: true,
      functionCalling: true,
      nativeAudio: false,
      liveSession: false,
      structuredOutput: true,
      multimodalInput: false,
      thinking: false,
      knownModel: true,
      source: "known" as const,
      details: { searchGrounding: true },
    };
  }

  async generate(request: ProviderRequest): Promise<ProviderResponse> {
    this.seenRequests.push(request);
    return this.handler(request, this.idx++);
  }

  async *stream(request: ProviderRequest): AsyncIterable<ProviderStreamEvent> {
    const resp = await this.generate(request);
    if (resp.text) {
      yield { type: "text", text: resp.text };
    }
    yield { type: "done", response: resp };
  }
}

const tempRoots: string[] = [];

async function makeApp(options: {
  allowNetwork?: boolean;
  allowAppLaunch?: boolean;
  gateway?: ProviderGateway;
  searchProvider?: SearchProvider;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "aelvo-rw-"));
  tempRoots.push(root);
  const workspace = join(root, "workspace");
  const dataDir = join(root, "data");
  const outsideDir = join(root, "outside-drive");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, "mnemo research.txt"), "Neural memory architecture notes: episodic + semantic consolidation.", "utf8");

  const config = loadConfig({ env: {}, cwd: workspace, home: root });
  config.workspaceRoot = workspace;
  config.dataDir = dataDir;
  config.tools.allowNetwork = options.allowNetwork ?? true;

  const app = await AelvoApplication.create({
    config,
    ...(options.gateway ? { gateway: options.gateway } : {}),
    ...(options.searchProvider ? { searchProvider: options.searchProvider } : {}),
  });
  if (options.allowAppLaunch !== undefined) {
    app.setRuntimePolicies({ allowAppLaunch: options.allowAppLaunch });
  }
  return { app, root, workspace, dataDir, outsideDir };
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore locked files
    }
  }
});

describe("M17 Real-World Acceptance Suite (20 Scenarios)", () => {
  it("1-3. handles Hello (single response), system time, and timezone evidence", async () => {
    const gw = new ScriptedModelGateway((req, i) => {
      if (i === 0) {
        return { text: "Hello! How can I help?", functionCalls: [], usage: { inputTokens: 10, outputTokens: 8 } };
      }
      if (i === 1) {
        return {
          text: "",
          functionCalls: [{ id: "c_dt", name: "get_current_datetime", args: { timeZone: "Asia/Kolkata" } }],
          usage: { inputTokens: 12, outputTokens: 6 },
        };
      }
      const last = req.messages[req.messages.length - 1]!;
      const part = last.parts[0] as { response?: { summary?: string } } | undefined;
      return {
        text: `Time verified: ${part?.response?.summary ?? ""}`,
        functionCalls: [],
        usage: { inputTokens: 15, outputTokens: 10 },
      };
    });

    const { app } = await makeApp({ gateway: gw });
    try {
      const events: string[] = [];
      app.events.subscribe((e) => events.push(e.type));

      const r1 = await app.coordinator.run({ input: "Hello" }, { origin: "text" });
      expect(r1.status).toBe("completed");
      expect(events.filter((e) => e === "run.completed")).toHaveLength(1);

      const r2 = await app.coordinator.run({ input: "What time and time zone is it?", sessionId: r1.sessionId }, { origin: "text" });
      expect(r2.output).toContain("Asia/Kolkata");
      expect(r2.output).toContain("+05:30");

      const dt = formatSystemDateTime(new Date(), "Asia/Kolkata");
      expect(dt.timeZone).toBe("Asia/Kolkata");
      expect(dt.utcOffset).toBe("+05:30");
    } finally {
      app.close();
    }
  });

  it("4-6. lists applications (process.inspect allowed) and enforces/authorizes app launch tools", async () => {
    const { app } = await makeApp({ allowAppLaunch: false });
    try {
      const listRes = await app.executor.execute(
        { id: "c_apps", name: "list_applications", arguments: {} },
        { runId: "r_apps", sessionId: "s_apps", signal: new AbortController().signal, userInitiated: true },
      );
      expect(listRes.status).toBe("succeeded");

      const winRes = await app.executor.execute(
        { id: "c_win", name: "list_windows", arguments: {} },
        { runId: "r_apps", sessionId: "s_apps", signal: new AbortController().signal, userInitiated: true },
      );
      expect(winRes.status).toBe("succeeded");

      const openBlocked = await app.executor.execute(
        { id: "c_calc", name: "open_application", arguments: { query: "Calculator" } },
        { runId: "r_apps", sessionId: "s_apps", signal: new AbortController().signal, userInitiated: true },
      );
      expect(openBlocked.error).toBeUndefined();
      expect(openBlocked.status).toBe("approval_required");

      const selection = selectToolsForTask({
        tools: app.registry.descriptors(),
        profile: "conversation",
        objective: "Open Google Chrome",
      });
      expect(selection.selected.map((t) => t.name)).toEqual(
        expect.arrayContaining(["list_applications", "open_application", "list_windows"]),
      );
    } finally {
      app.close();
    }
  });

  it("7-10. exposes browser & web_search tools (not search_documents) and returns 3 online sources", async () => {
    const mockSearch: SearchProvider = {
      name: "mock-google-grounding",
      isAvailable: () => ({ available: true }),
      search: async (query) => ({
        query,
        provider: "mock-google-grounding",
        available: true,
        trustLevel: "untrusted",
        retrievedAt: new Date().toISOString(),
        summary: "Three grounded papers on neural memory architectures.",
        results: [
          { title: "Titans: Learning to Memorize at Test Time", url: "https://arxiv.org/abs/2501.00663", domain: "arxiv.org", snippet: "Neural long-term memory module.", credibilityTier: "high" },
          { title: "MemoryLLM: Self-Updatable LLMs", url: "https://arxiv.org/abs/2402.04624", domain: "arxiv.org", snippet: "Latent memory pool.", credibilityTier: "high" },
          { title: "Episodic Memory in Agents", url: "https://en.wikipedia.org/wiki/Artificial_intelligence", domain: "en.wikipedia.org", snippet: "Overview of AI memory.", credibilityTier: "high" },
        ],
      }),
    };

    const { app } = await makeApp({ allowNetwork: true, searchProvider: mockSearch });
    try {
      const descriptors = app.registry.descriptors();
      const webSel = selectToolsForTask({
        tools: descriptors,
        profile: "conversation",
        objective: "Search the web for the latest AI research papers about neural memory architectures",
      });
      const webNames = webSel.selected.map((t) => t.name);
      expect(webNames).toContain("web_search");
      expect(webNames).not.toContain("search_documents");

      const browserSel = selectToolsForTask({
        tools: descriptors,
        profile: "conversation",
        objective: "Open Google Chrome, navigate to Wikipedia, search for Artificial Intelligence and summarize",
      });
      expect(browserSel.selected.map((t) => t.name)).toEqual(
        expect.arrayContaining(["navigate_browser", "inspect_browser_page", "open_application"]),
      );

      const req = await app.executor.execute(
        { id: "c_ws", name: "web_search", arguments: { query: "neural memory architectures", maxResults: 3 } },
        { runId: "r_ws", sessionId: "s_ws", signal: new AbortController().signal, userInitiated: true },
      );
      expect(req.status).toBe("approval_required");
      app.approvals.approve(req.approval!.id, "user");
      const exec = await app.executor.execute(
        { id: "c_ws", name: "web_search", arguments: { query: "neural memory architectures", maxResults: 3 } },
        { runId: "r_ws", sessionId: "s_ws", signal: new AbortController().signal, userInitiated: true },
        { approvalId: req.approval!.id, decidedBy: "user" },
      );
      expect(exec.error).toBeUndefined();
      expect(exec.status).toBe("succeeded");
      const data = exec.outcome?.data as { results: unknown[] };
      expect(data.results).toHaveLength(3);
    } finally {
      app.close();
    }
  });

  it("11-17. lists outside dir with approval, preserves discovered path across turns, approves/denies/resumes, and rejects expired approval", async () => {
    const gw = new ScriptedModelGateway((req, i) => {
      if (i === 0) {
        return {
          text: "",
          functionCalls: [{ id: "c_list", name: "list_directory", args: { path: outsideDirRef } }],
          usage: { inputTokens: 10, outputTokens: 10 },
        };
      }
      if (i === 1) {
        return { text: "Found mnemo research.txt in outside-drive.", functionCalls: [], usage: { inputTokens: 20, outputTokens: 10 } };
      }
      if (i === 2) {
        expect(req.system).toContain("mnemo research.txt");
        return {
          text: "",
          functionCalls: [{ id: "c_read", name: "read_file", args: { path: join(outsideDirRef, "mnemo research.txt") } }],
          usage: { inputTokens: 20, outputTokens: 10 },
        };
      }
      return {
        text: "Contents: Neural memory architecture notes: episodic + semantic consolidation.",
        functionCalls: [],
        usage: { inputTokens: 25, outputTokens: 15 },
      };
    });

    const { app, outsideDir } = await makeApp({ gateway: gw });
    const outsideDirRef = outsideDir;
    try {
      const r1 = await app.coordinator.run({ input: `List ${outsideDir}` }, { origin: "text" });
      expect(r1.status).toBe("waiting_for_approval");
      expect(r1.approval?.id).toBeTruthy();

      const resumed1 = await app.coordinator.resolveApproval(r1.approval!.id, true, "user");
      expect(resumed1.status).toBe("completed");
      expect(resumed1.output).toContain("mnemo research.txt");

      const r2 = await app.coordinator.run({ input: "Display mnemo research.txt", sessionId: r1.sessionId }, { origin: "text" });
      expect(r2.status).toBe("waiting_for_approval");

      const resumed2 = await app.coordinator.resolveApproval(r2.approval!.id, true, "user");
      expect(resumed2.status).toBe("completed");
      expect(resumed2.output).toContain("episodic + semantic consolidation");

      // Deny test
      const denyGw = new ScriptedModelGateway((_req, idx) =>
        idx === 0
          ? { text: "", functionCalls: [{ id: "c_d", name: "read_file", args: { path: join(outsideDir, "mnemo research.txt") } }], usage: { inputTokens: 5, outputTokens: 5 } }
          : { text: "Understood, denied.", functionCalls: [], usage: { inputTokens: 5, outputTokens: 5 } },
      );
      const { app: denyApp } = await makeApp({ gateway: denyGw });
      try {
        const rd = await denyApp.coordinator.run({ input: "Read outside file" }, { origin: "text" });
        expect(rd.status).toBe("waiting_for_approval");
        const deniedRes = await denyApp.coordinator.resolveApproval(rd.approval!.id, false, "user");
        expect(deniedRes.status).toBe("completed");
        expect(deniedRes.output).toContain("denied");

        // Expired approval rejection
        const shortApprovals = new ApprovalService(-1);
        const expired = shortApprovals.request({
          tool: "read_file",
          capability: "fs.read",
          resource: join(outsideDir, "mnemo research.txt"),
          summary: "Expired test",
          runId: "r_exp",
          sessionId: "s_exp",
          arguments: { path: join(outsideDir, "mnemo research.txt") },
        });
        expect(() => shortApprovals.approve(expired.id, "user")).toThrow(/expired/i);
      } finally {
        denyApp.close();
      }
    } finally {
      app.close();
    }
  });

  it("18-20. exposes accurate capability summary, recovers from controlled tool failure, and completes multi-tool objective", async () => {
    const gw = new ScriptedModelGateway((_req, i) => {
      if (i === 0) {
        return {
          text: "",
          functionCalls: [{ id: "c_missing", name: "read_file", args: { path: "does-not-exist.txt" } }],
          usage: { inputTokens: 10, outputTokens: 8 },
        };
      }
      if (i === 1) {
        return {
          text: "",
          functionCalls: [
            { id: "c_dt", name: "get_current_datetime", args: {} },
            { id: "c_ls", name: "list_directory", args: { path: "." } },
          ],
          usage: { inputTokens: 12, outputTokens: 8 },
        };
      }
      return { text: "Recovered and completed multi-tool check.", functionCalls: [], usage: { inputTokens: 15, outputTokens: 10 } };
    });

    const { app, workspace } = await makeApp({ gateway: gw, allowNetwork: false });
    writeFileSync(join(workspace, "hello.txt"), "ok", "utf8");
    try {
      const cap = app.buildCapabilitySummary();
      expect(cap).toContain("get_current_datetime");
      expect(cap).toContain("disabled by policy");

      const res = await app.coordinator.run({ input: "Check missing file then get time and list workspace" }, { origin: "text" });
      expect(res.status).toBe("completed");
      expect(res.output).toContain("Recovered");
      expect(existsSync(join(workspace, "hello.txt"))).toBe(true);
    } finally {
      app.close();
    }
  });
});

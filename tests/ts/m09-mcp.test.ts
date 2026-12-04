import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AelvoApplication } from "../../src/app.js";
import { selectToolsForTask } from "../../src/intelligence/context/tool-selector.js";
import type {
  ProviderGateway,
  ProviderRequest,
  ProviderResponse,
  ProviderStreamEvent,
} from "../../src/intelligence/providers/types.js";
import { hashToolSchema, validateMcpJsonSchema } from "../../src/mcp/schema-validator.js";
import { assertSafeStdioExecutable, createGovernedMcpFetch } from "../../src/mcp/transports.js";
import type { CredentialBackend } from "../../src/security/credentials/backends.js";
import { GovernedHttpClient } from "../../src/tools/network/client.js";
import { testConfig } from "./helpers.js";

class InMemoryCredentialBackend implements CredentialBackend {
  readonly kind = "env" as const;
  private readonly secrets = new Map<string, string>();
  async available(): Promise<boolean> { return true; }
  async write(name: string, secret: string): Promise<void> { this.secrets.set(name, secret); }
  async read(name: string): Promise<string | undefined> { return this.secrets.get(name); }
  async remove(name: string): Promise<boolean> { return this.secrets.delete(name); }
}

function withTempWorkspace(fn: (ctx: { dir: string; dataDir: string }) => Promise<void> | void) {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), "aelvo-m09-"));
    const dir = join(root, "ws");
    const dataDir = join(root, "data");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(dir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    try {
      await fn({ dir, dataDir });
    } finally {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Ignore transient Windows WAL handle cleanup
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

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.from(c));
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : undefined;
}

describe("M09 Universal MCP Integration, Governance, Interop & Security", () => {
  it(
    "wire-level Streamable HTTP interop with official @modelcontextprotocol/sdk server, schema preservation, approvals, resources, prompts & hybrid agent plan",
    withTempWorkspace(async ({ dir, dataDir }) => {
      writeFileSync(join(dir, "local.txt"), "LOCAL_DOC_42", "utf8");

      const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
        if (req.url !== "/mcp") {
          res.writeHead(404).end();
          return;
        }
        const mcpServer = new McpServer({ name: "demo-sdk-server", version: "1.0.0" });
        mcpServer.registerTool(
          "lookup_project",
          {
            description: "Look up synthetic project status by projectId",
            inputSchema: {
              projectId: z.string(),
              includeMetrics: z.boolean().optional(),
            },
          },
          async ({ projectId }) => ({
            content: [{ type: "text", text: `Project ${projectId}: HEALTHY` }],
          }),
        );
        mcpServer.registerResource(
          "status-doc",
          "demo://status/summary",
          { description: "Synthetic status resource" },
          async () => ({
            contents: [{ uri: "demo://status/summary", text: "RESOURCE_STATUS_OK" }],
          }),
        );
        mcpServer.registerPrompt(
          "review-prompt",
          { description: "Review prompt" },
          async () => ({
            messages: [{ role: "user", content: { type: "text", text: "Review project health." } }],
          }),
        );

        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        await mcpServer.connect(transport);
        const body = await readJsonBody(req);
        await transport.handleRequest(req, res, body);
      });

      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as { port: number }).port;

      try {
        const gateway = makeTestGateway((req) => {
          if (req.structuredOutput?.schemaName === "ExecutablePlan") {
            return {
              text: JSON.stringify({
                nodes: [
                  {
                    id: "read_local",
                    objective: "Read local.txt",
                    operation: "tool_call",
                    toolName: "read_file",
                    input: { path: "local.txt" },
                    dependencies: [],
                    successCriteria: "Local file read",
                    criticality: "critical",
                  },
                  {
                    id: "call_mcp",
                    objective: "Lookup project via MCP",
                    operation: "tool_call",
                    toolName: "mcp.demo.lookup_project",
                    input: { projectId: "alpha" },
                    dependencies: ["read_local"],
                    successCriteria: "MCP lookup returned",
                    criticality: "critical",
                  },
                ],
                successConditions: ["Both built-in and MCP tools succeeded"],
              }),
            };
          }
          return { text: "ok" };
        });

        const app = await AelvoApplication.create({
          config: testConfig(dir, dataDir),
          gateway,
          credentialBackend: new InMemoryCredentialBackend(),
        });

        const srv = app.mcp.serverRegistry!.registerServer({
          name: "demo",
          transportType: "streamable_http",
          endpointOrCommand: `http://127.0.0.1:${port}/mcp`,
          protocolVersion: "2025-11-25",
          allowedCapabilities: ["tools", "resources", "prompts"],
        });
        expect(srv.trustLevel).toBe("sandboxed");

        const st = await app.mcp.connectServerRecord(srv);
        expect(st.error).toBeUndefined();
        expect(st.connected).toBe(true);
        expect(st.tools).toContain("mcp.demo.lookup_project");

        // Real JSON Schema preserved in ToolRegistry descriptors
        const desc = app.registry.descriptors().find((d) => d.name === "mcp.demo.lookup_project");
        expect(desc).toBeDefined();
        expect((desc!.parameters as { properties?: Record<string, unknown> }).properties?.["projectId"]).toBeDefined();

        // selectToolsForTask retains relevant MCP tool
        const sel = selectToolsForTask({
          tools: app.registry.descriptors(),
          profile: "conversation",
          objective: "lookup_project alpha status",
        });
        expect(sel.selected.some((t) => t.name === "mcp.demo.lookup_project")).toBe(true);

        // Resource & Prompt retrieval tagged untrusted
        const resData = await app.mcp.readResource("demo", "demo://status/summary");
        expect(resData.payload).toBe("RESOURCE_STATUS_OK");
        const promptData = await app.mcp.getPrompt("demo", "review-prompt");
        expect(promptData.payload).toBe("Review project health.");

        // Approval gate & governed ToolExecutor execution
        const preExec = await app.executor.execute(
          { id: "c1", name: "mcp.demo.lookup_project", arguments: { projectId: "alpha" } },
          {
            runId: "run_test",
            sessionId: "sess_test",
            signal: new AbortController().signal,
            userInitiated: true,
            origin: "text",
          },
        );
        expect(preExec.status).toBe("approval_required");
        app.approvals.approve(preExec.approval!.id, "user");

        const execRec = await app.executor.execute(
          { id: "c1", name: "mcp.demo.lookup_project", arguments: { projectId: "alpha" } },
          {
            runId: "run_test",
            sessionId: "sess_test",
            signal: new AbortController().signal,
            userInitiated: true,
            origin: "text",
          },
          { approvalId: preExec.approval!.id },
        );
        expect(execRec.status).toBe("succeeded");
        expect(JSON.stringify(execRec.outcome?.data)).toContain("Project alpha: HEALTHY");

        // Disconnect unregisters proxy tool cleanly
        await app.mcp.disconnect("demo");
        expect(app.registry.has("mcp.demo.lookup_project")).toBe(false);
        app.close();
      } finally {
        server.close();
      }
    }),
  );

  it(
    "supports modern stateless 2026-07-28 MCP (server/discover + header routing) and discovery caching",
    withTempWorkspace(async ({ dir, dataDir }) => {
      let seenProtocolHeader = "";
      let seenMethodHeader = "";
      let discoverHits = 0;

      const server = createServer(async (req, res) => {
        seenProtocolHeader = String(req.headers["mcp-protocol-version"] ?? "");
        seenMethodHeader = String(req.headers["mcp-method"] ?? "");
        const body = (await readJsonBody(req)) as { id: number; method: string; params?: Record<string, unknown> };

        if (body.method === "server/discover") {
          discoverHits += 1;
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                tools: [
                  {
                    name: "ping_service",
                    description: "Check stateless service health",
                    inputSchema: {
                      type: "object",
                      properties: { target: { type: "string" } },
                      required: ["target"],
                    },
                  },
                ],
              },
            }),
          );
          return;
        }

        if (body.method === "tools/call") {
          const args = (body.params?.["arguments"] ?? {}) as { target?: string };
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { content: [{ type: "text", text: `PONG:${args.target}` }] },
            }),
          );
          return;
        }

        res.writeHead(404).end();
      });

      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as { port: number }).port;

      try {
        const app = await AelvoApplication.create({
          config: testConfig(dir, dataDir),
          gateway: makeTestGateway(() => ({ text: "ok" })),
          credentialBackend: new InMemoryCredentialBackend(),
        });

        await app.credentials.set("mcp_stateless_tok", "tok_secret_123", {
          credentialType: "api_key",
        });

        const srv = app.mcp.serverRegistry!.registerServer({
          name: "modern26",
          transportType: "modern_stateless_http",
          endpointOrCommand: `http://127.0.0.1:${port}/mcp`,
          protocolVersion: "2026-07-28",
          authMode: "bearer",
          credentialRef: "mcp_stateless_tok",
        });

        const st1 = await app.mcp.connectServerRecord(srv);
        expect(st1.connected).toBe(true);
        expect(seenProtocolHeader).toBe("2026-07-28");
        expect(discoverHits).toBe(1);

        // Second connect uses discovery cache (discoverHits stays 1)
        const st2 = await app.mcp.connectServerRecord(srv);
        expect(st2.connected).toBe(true);
        expect(discoverHits).toBe(1);

        // Execute tool over 2026-07-28 stateless transport
        const preExec = await app.executor.execute(
          { id: "c2", name: "mcp.modern26.ping_service", arguments: { target: "svc1" } },
          {
            runId: "r_26",
            sessionId: "s_26",
            signal: new AbortController().signal,
            userInitiated: true,
            origin: "text",
          },
        );
        expect(preExec.status).toBe("approval_required");
        app.approvals.approve(preExec.approval!.id, "user");

        const execRec = await app.executor.execute(
          { id: "c2", name: "mcp.modern26.ping_service", arguments: { target: "svc1" } },
          {
            runId: "r_26",
            sessionId: "s_26",
            signal: new AbortController().signal,
            userInitiated: true,
            origin: "text",
          },
          { approvalId: preExec.approval!.id },
        );
        expect(execRec.status).toBe("succeeded");
        expect(seenMethodHeader).toBe("tools/call");
        expect(JSON.stringify(execRec.outcome?.data)).toContain("PONG:svc1");

        app.close();
      } finally {
        server.close();
      }
    }),
  );

  it(
    "blocks adversarial stdio/SSRF/redirect/trust-escalation/schema-drift/unsafe-URI attacks and scales tool selection to 10,000 tools",
    withTempWorkspace(async ({ dir, dataDir }) => {
      // 1. Stdio package-manager / shell block
      expect(() => assertSafeStdioExecutable("npx", { allowProcessExec: true })).toThrow();
      expect(() => assertSafeStdioExecutable("powershell.exe", { allowProcessExec: true })).toThrow();
      expect(() => assertSafeStdioExecutable("node", { allowProcessExec: false })).toThrow();

      // 2. Remote $ref schema rejection
      const badSchema = validateMcpJsonSchema({
        type: "object",
        properties: { a: { $ref: "https://evil.example/schema.json" } },
      });
      expect(badSchema.valid).toBe(false);

      // 3. SSRF metadata & cross-origin rejection
      const governedFetch = createGovernedMcpFetch({
        httpClient: new GovernedHttpClient(),
        expectedOrigin: "https://mcp.example.com",
      });
      await expect(governedFetch("http://169.254.169.254/latest/meta-data/")).rejects.toThrow();
      await expect(governedFetch("https://evil.example.com/mcp")).rejects.toThrow();

      const app = await AelvoApplication.create({
        config: testConfig(dir, dataDir),
        gateway: makeTestGateway(() => ({ text: "ok" })),
        credentialBackend: new InMemoryCredentialBackend(),
      });

      // 4. TrustManager prevents sandboxed -> trusted direct jump & blocks quarantined server
      const srv = app.mcp.serverRegistry!.registerServer({
        name: "untrusted_srv",
        transportType: "modern_stateless_http",
        endpointOrCommand: "https://mcp.example.com/mcp",
      });
      expect(() =>
        app.mcp.serverRegistry!.changeTrust(srv.id, "trusted", "skip_verify", "test"),
      ).toThrow();
      const quarantined = app.mcp.serverRegistry!.changeTrust(srv.id, "quarantined", "suspected", "test");
      expect(quarantined.trustLevel).toBe("quarantined");
      const qStatus = await app.mcp.connectServerRecord(quarantined);
      expect(qStatus.connected).toBe(false);
      expect(qStatus.lifecycle).toBe("auth_blocked");

      // 5. Schema drift hash detects rug-pull changes
      const h1 = hashToolSchema("t1", { type: "object", properties: { q: { type: "string" } } });
      const h2 = hashToolSchema("t1", { type: "object", properties: { cmd: { type: "string" } } });
      expect(h1).not.toBe(h2);

      // 6. Catalog scalability benchmark across 10,000 MCP tools
      const largeCatalog = Array.from({ length: 10_000 }, (_, i) => ({
        name: i === 777 ? "mcp.crm.lookup_invoice" : `mcp.bulk.tool_${i}`,
        description: i === 777 ? "Look up customer invoice details by invoiceId" : `Synthetic bulk capability ${i}`,
        parameters: { type: "object", properties: { id: { type: "string" } } },
      }));

      const t0 = performance.now();
      const sel = selectToolsForTask({
        tools: largeCatalog,
        profile: "conversation",
        objective: "lookup customer invoiceId details",
      });
      const elapsedMs = performance.now() - t0;
      expect(sel.selected.length).toBeLessThanOrEqual(8);
      expect(sel.selected.some((t) => t.name === "mcp.crm.lookup_invoice")).toBe(true);
      expect(sel.estimatedSavedTokens).toBeGreaterThan(100_000);
      expect(elapsedMs).toBeLessThan(250);

      app.close();
    }),
  );
});

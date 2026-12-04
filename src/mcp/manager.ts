import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Logger } from "../observability/logger.js";
import type { EventBus } from "../runtime/events/bus.js";
import type { CredentialService } from "../security/credentials/service.js";
import type { PolicyService } from "../security/policies/policy.js";
import { tagUntrustedData } from "../security/untrusted.js";
import { AelvoError } from "../shared/errors/index.js";
import type { Db } from "../storage/db.js";
import type { GovernedHttpClient } from "../tools/network/client.js";
import type { ToolRegistry } from "../tools/registry/registry.js";
import { defineTool } from "../tools/registry/types.js";
import type {
  McpConnectionLifecycle,
  McpDiscoveryResult,
  McpPromptManifest,
  McpResourceManifest,
  McpResourceTemplateManifest,
  McpServerRecord,
  McpToolManifest,
} from "./contracts.js";
import { McpServerRegistry } from "./registry.js";
import {
  hashToolSchema,
  validateArgsAgainstJsonSchema,
  validateMcpJsonSchema,
} from "./schema-validator.js";
import {
  assertSafeStdioExecutable,
  createGovernedMcpFetch,
  ModernStatelessMcpClient,
} from "./transports.js";

const BLOCKED_CHILD_ENV_KEYS =
  /^(GEMINI_API_KEY|GOOGLE_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|GITHUB_TOKEN|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|AELVO_BRIDGE_TOKEN|.*(SECRET|TOKEN|PASSWORD|API_KEY).*)$/i;

const MAX_SERVERS = 10;
const MAX_TOOLS_PER_SERVER = 100;
const MAX_PAGINATION_PAGES = 10;
const MAX_OUTPUT_CHARS = 64_000;
const MAX_DESCRIPTION_CHARS = 512;

export function buildSafeMcpEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  explicitEnv: Record<string, string> = {},
): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (BLOCKED_CHILD_ENV_KEYS.test(key)) continue;
    safe[key] = value;
  }
  for (const [key, value] of Object.entries(explicitEnv)) {
    safe[key] = value;
  }
  return safe;
}

const ServerConfigSchema = z.object({
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  enabled: z.boolean().default(true),
  allowTools: z.array(z.string()).optional(),
  timeoutMs: z.number().int().min(1_000).max(300_000).default(60_000),
});
const ConfigSchema = z.object({ servers: z.record(z.string(), ServerConfigSchema) });
export type McpServerConfig = z.infer<typeof ServerConfigSchema>;

export interface McpServerStatus {
  name: string;
  connected: boolean;
  lifecycle?: McpConnectionLifecycle;
  tools: string[];
  resources?: number;
  prompts?: number;
  error?: string;
}

interface ActiveConnection {
  readonly serverId: string;
  readonly name: string;
  readonly timeoutMs: number;
  readonly registeredToolNames: string[];
  readonly toolManifests: Map<string, McpToolManifest>;
  readonly resources: McpResourceManifest[];
  readonly prompts: McpPromptManifest[];
  readonly sdkClient?: Client;
  readonly sdkTransport?: { close(): Promise<void> };
  readonly statelessClient?: ModernStatelessMcpClient;
}

const TOOL_NAME = /^[a-zA-Z0-9_.:-]{1,64}$/;

export interface McpManagerOptions {
  readonly registry: ToolRegistry;
  readonly logger: Logger;
  readonly db?: Db;
  readonly httpClient?: GovernedHttpClient;
  readonly credentials?: CredentialService;
  readonly policy?: PolicyService;
  readonly events?: EventBus;
}

export class McpManager {
  private readonly registry: ToolRegistry;
  private readonly logger: Logger;
  private readonly httpClient: GovernedHttpClient | undefined;
  private readonly credentials: CredentialService | undefined;
  private readonly policy: PolicyService | undefined;
  private readonly events: EventBus | undefined;
  readonly serverRegistry: McpServerRegistry | undefined;

  private readonly connections = new Map<string, ActiveConnection>();
  private readonly statuses = new Map<string, McpServerStatus>();

  constructor(options: McpManagerOptions) {
    this.registry = options.registry;
    this.logger = options.logger;
    this.httpClient = options.httpClient;
    this.credentials = options.credentials;
    this.policy = options.policy;
    this.events = options.events;
    this.serverRegistry = options.db ? new McpServerRegistry(options.db) : undefined;
  }

  loadConfig(dataDir: string): Record<string, McpServerConfig> {
    const file = join(dataDir, "mcp.json");
    if (!existsSync(file)) return {};
    try {
      const parsed = ConfigSchema.parse(JSON.parse(readFileSync(file, "utf8")));
      return parsed.servers;
    } catch (error) {
      this.logger.warn(
        { error: error instanceof Error ? error.message : String(error), file },
        "Ignoring invalid mcp.json",
      );
      return {};
    }
  }

  async connectAll(servers: Record<string, McpServerConfig>): Promise<McpServerStatus[]> {
    const results: McpServerStatus[] = [];
    for (const [name, config] of Object.entries(servers).slice(0, MAX_SERVERS)) {
      if (config.enabled === false) continue;
      results.push(await this.connect(name, config));
    }
    return results;
  }

  async connect(name: string, config: McpServerConfig): Promise<McpServerStatus> {
    if (this.connections.size >= MAX_SERVERS && !this.connections.has(name)) {
      const st: McpServerStatus = {
        name,
        connected: false,
        lifecycle: "unavailable",
        tools: [],
        error: `Maximum MCP server limit (${MAX_SERVERS}) reached`,
      };
      this.statuses.set(name, st);
      return st;
    }

    await this.disconnect(name);

    const record: McpServerRecord = this.serverRegistry
      ? this.serverRegistry.registerServer({
          name,
          transportType: "stdio",
          endpointOrCommand: config.command,
          ...(config.args === undefined ? {} : { args: config.args }),
          ...(config.allowTools === undefined ? {} : { allowedTools: config.allowTools }),
          enabled: config.enabled,
        })
      : {
          id: `ephem_${name}`,
          name,
          displayName: name,
          transportType: "stdio",
          endpointOrCommand: config.command,
          args: config.args ?? [],
          protocolVersion: "2025-11-25",
          authMode: "none",
          credentialRef: null,
          tenantScope: "personal",
          workspaceScope: "",
          enabled: config.enabled,
          trustLevel: "sandboxed",
          allowedCapabilities: ["tools"],
          allowedTools: config.allowTools ?? null,
          approvedScopes: [],
          configVersion: 1,
          catalogHash: null,
          lastVerifiedAt: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };

    return this.connectServerRecord(record, {
      timeoutMs: config.timeoutMs,
      ...(config.env === undefined ? {} : { explicitEnv: config.env }),
    });
  }

  async connectServerRecord(
    record: McpServerRecord,
    options: { readonly timeoutMs?: number; readonly explicitEnv?: Record<string, string> } = {},
  ): Promise<McpServerStatus> {
    if (!record.enabled) {
      const st: McpServerStatus = {
        name: record.name,
        connected: false,
        lifecycle: "disabled",
        tools: [],
      };
      this.statuses.set(record.name, st);
      return st;
    }

    if (record.trustLevel === "blocked" || record.trustLevel === "quarantined") {
      const st: McpServerStatus = {
        name: record.name,
        connected: false,
        lifecycle: "auth_blocked",
        tools: [],
        error: `MCP server "${record.name}" is ${record.trustLevel} and cannot execute`,
      };
      this.statuses.set(record.name, st);
      return st;
    }

    await this.disconnect(record.name);
    const timeoutMs = options.timeoutMs ?? 60_000;

    try {
      let sdkClient: Client | undefined;
      let sdkTransport: { close(): Promise<void> } | undefined;
      let statelessClient: ModernStatelessMcpClient | undefined;

      if (record.transportType === "stdio") {
        assertSafeStdioExecutable(record.endpointOrCommand, {
          allowProcessExec: this.policy?.isProcessExecEnabled() ?? true,
        });
        const transport = new StdioClientTransport({
          command: record.endpointOrCommand,
          args: [...record.args],
          env: buildSafeMcpEnv(process.env, options.explicitEnv),
          stderr: "pipe",
        });
        const client = new Client({ name: "aelvo", version: "3.0.0" }, { capabilities: {} });
        await client.connect(transport);
        sdkClient = client;
        sdkTransport = transport;
      } else {
        if (!this.httpClient) {
          throw new AelvoError("TOOL_UNAVAILABLE", "GovernedHttpClient is required for remote MCP transports");
        }
        const endpointUrl = new URL(record.endpointOrCommand);
        const isLoopback =
          endpointUrl.hostname === "127.0.0.1" ||
          endpointUrl.hostname === "::1" ||
          endpointUrl.hostname === "localhost";
        const baseRules = this.policy?.getNetworkRules() ?? {};
        const effectiveRules = isLoopback
          ? {
              ...baseRules,
              allowTestTargets: true,
              allowPlainHttp: true,
              allowedPorts: [Number(endpointUrl.port || (endpointUrl.protocol === "https:" ? 443 : 80))],
            }
          : baseRules;
        const governedFetch = createGovernedMcpFetch({
          httpClient: this.httpClient,
          expectedOrigin: endpointUrl.origin,
          networkRules: effectiveRules,
          timeoutMs,
          resolveAuthHeaders: async () => {
            if (record.authMode === "none" || !record.credentialRef || !this.credentials) {
              return {};
            }
            const secret = await this.credentials.find(record.credentialRef);
            if (!secret) {
              throw new AelvoError("CONFIG_MISSING", `Missing MCP credential "${record.credentialRef}"`);
            }
            if (record.authMode === "api_key") return { "x-api-key": secret };
            return { authorization: `Bearer ${secret}` };
          },
        });

        if (record.transportType === "modern_stateless_http") {
          statelessClient = new ModernStatelessMcpClient(
            record.endpointOrCommand,
            governedFetch,
            record.protocolVersion,
          );
        } else if (record.transportType === "legacy_sse") {
          const transport = new SSEClientTransport(endpointUrl, { fetch: governedFetch });
          const client = new Client({ name: "aelvo", version: "3.0.0" }, { capabilities: {} });
          await client.connect(transport);
          sdkClient = client;
          sdkTransport = transport;
        } else {
          const transport = new StreamableHTTPClientTransport(endpointUrl, { fetch: governedFetch });
          const client = new Client({ name: "aelvo", version: "3.0.0" }, { capabilities: {} });
          await client.connect(transport);
          sdkClient = client;
          sdkTransport = transport;
        }
      }

      const discovery = await this.discoverCapabilities(record, {
        sdkClient,
        statelessClient,
        timeoutMs,
      });

      const registeredToolNames: string[] = [];
      const toolManifests = new Map<string, McpToolManifest>();

      for (const tool of discovery.tools) {
        if (record.allowedTools !== null && !record.allowedTools.includes(tool.name)) continue;
        const internalName = this.buildInternalToolName(record.name, tool.name);
        if (internalName === undefined) continue;
        toolManifests.set(tool.name, tool);
        this.registerProxyTool(record, tool, internalName, {
          sdkClient,
          statelessClient,
          timeoutMs,
        });
        registeredToolNames.push(internalName);
      }

      this.connections.set(record.name, {
        serverId: record.id,
        name: record.name,
        timeoutMs,
        registeredToolNames,
        toolManifests,
        resources: [...discovery.resources],
        prompts: [...discovery.prompts],
        ...(sdkClient ? { sdkClient } : {}),
        ...(sdkTransport ? { sdkTransport } : {}),
        ...(statelessClient ? { statelessClient } : {}),
      });

      const st: McpServerStatus = {
        name: record.name,
        connected: true,
        lifecycle: "available",
        tools: registeredToolNames,
        resources: discovery.resources.length,
        prompts: discovery.prompts.length,
      };
      this.statuses.set(record.name, st);
      this.events?.publish({
        type: "system.notice",
        level: "info",
        message: `MCP server "${record.name}" connected (${registeredToolNames.length} tools)`,
      });
      return st;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn({ server: record.name, error: message }, "MCP server failed to connect");
      const st: McpServerStatus = {
        name: record.name,
        connected: false,
        lifecycle: "unavailable",
        tools: [],
        error: message,
      };
      this.statuses.set(record.name, st);
      return st;
    }
  }

  private async discoverCapabilities(
    record: McpServerRecord,
    conn: {
      readonly sdkClient?: Client | undefined;
      readonly statelessClient?: ModernStatelessMcpClient | undefined;
      readonly timeoutMs: number;
    },
  ): Promise<McpDiscoveryResult> {
    const cached = this.serverRegistry?.getCachedDiscovery(record);
    if (cached) return cached;

    const tools: McpToolManifest[] = [];
    const resources: McpResourceManifest[] = [];
    const resourceTemplates: McpResourceTemplateManifest[] = [];
    const prompts: McpPromptManifest[] = [];

    if (conn.statelessClient) {
      let usedDiscover = false;
      try {
        const disc = (await conn.statelessClient.request("server/discover", {}, { timeoutMs: conn.timeoutMs })) as
          | {
              tools?: Array<Record<string, unknown>>;
              resources?: Array<Record<string, unknown>>;
              prompts?: Array<Record<string, unknown>>;
            }
          | undefined;
        if (disc && Array.isArray(disc.tools)) {
          usedDiscover = true;
          for (const t of disc.tools.slice(0, MAX_TOOLS_PER_SERVER)) {
            this.pushValidatedTool(tools, t);
          }
          if (Array.isArray(disc.resources)) {
            for (const r of disc.resources) {
              if (typeof r["uri"] === "string" && typeof r["name"] === "string") {
                resources.push({ uri: r["uri"], name: r["name"] });
              }
            }
          }
          if (Array.isArray(disc.prompts)) {
            for (const p of disc.prompts) {
              if (typeof p["name"] === "string") {
                prompts.push({ name: p["name"] });
              }
            }
          }
        }
      } catch {
        // server/discover is optional in 2026-07-28; fall back to paginated tools/list
      }

      if (!usedDiscover) {
        let cursor: string | undefined;
        for (let page = 0; page < MAX_PAGINATION_PAGES && tools.length < MAX_TOOLS_PER_SERVER; page++) {
          const res = (await conn.statelessClient.request(
            "tools/list",
            cursor ? { cursor } : {},
            { timeoutMs: conn.timeoutMs },
          )) as { tools?: Array<Record<string, unknown>>; nextCursor?: string } | undefined;
          for (const t of res?.tools ?? []) {
            if (tools.length >= MAX_TOOLS_PER_SERVER) break;
            this.pushValidatedTool(tools, t);
          }
          cursor = res?.nextCursor;
          if (!cursor) break;
        }
      }
    } else if (conn.sdkClient) {
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGINATION_PAGES && tools.length < MAX_TOOLS_PER_SERVER; page++) {
        const listed = await conn.sdkClient.listTools(cursor ? { cursor } : undefined, {
          timeout: conn.timeoutMs,
        });
        for (const t of listed.tools) {
          if (tools.length >= MAX_TOOLS_PER_SERVER) break;
          this.pushValidatedTool(tools, t as unknown as Record<string, unknown>);
        }
        cursor = listed.nextCursor;
        if (!cursor) break;
      }

      if (record.allowedCapabilities.includes("resources")) {
        try {
          const rList = await conn.sdkClient.listResources(undefined, { timeout: conn.timeoutMs });
          for (const r of rList.resources) {
            resources.push({
              uri: r.uri,
              name: r.name,
              ...(r.description ? { description: r.description } : {}),
              ...(r.mimeType ? { mimeType: r.mimeType } : {}),
            });
          }
        } catch {
          // Server may not implement resources/list
        }
      }

      if (record.allowedCapabilities.includes("prompts")) {
        try {
          const pList = await conn.sdkClient.listPrompts(undefined, { timeout: conn.timeoutMs });
          for (const p of pList.prompts) {
            prompts.push({
              name: p.name,
              ...(p.description ? { description: p.description } : {}),
            });
          }
        } catch {
          // Server may not implement prompts/list
        }
      }
    }

    const catalogHash = hashToolSchema(
      record.name,
      { tools: tools.map((t) => ({ name: t.name, schemaHash: t.schemaHash })) },
      record.protocolVersion,
    );
    const result: McpDiscoveryResult = {
      serverId: record.id,
      protocolVersion: record.protocolVersion,
      tools,
      resources,
      resourceTemplates,
      prompts,
      catalogHash,
      cacheHit: false,
    };
    this.serverRegistry?.updateCatalogVerification(record.id, catalogHash);
    this.serverRegistry?.saveDiscoveryCache(record, result);
    return result;
  }

  private pushValidatedTool(out: McpToolManifest[], raw: Record<string, unknown>): void {
    const name = typeof raw["name"] === "string" ? raw["name"] : "";
    if (!name) return;
    const rawDesc = typeof raw["description"] === "string" ? raw["description"] : "";
    const description = rawDesc.slice(0, MAX_DESCRIPTION_CHARS);
    const inputSchema =
      raw["inputSchema"] && typeof raw["inputSchema"] === "object"
        ? (raw["inputSchema"] as Record<string, unknown>)
        : { type: "object", properties: {} };

    const check = validateMcpJsonSchema(inputSchema);
    if (!check.valid) {
      this.logger.warn(
        { tool: name, issues: check.issues },
        "Skipping MCP tool with invalid or unsafe JSON schema",
      );
      return;
    }

    out.push({
      name,
      description,
      inputSchema,
      schemaHash: hashToolSchema(name, inputSchema, description),
    });
  }

  private buildInternalToolName(serverName: string, toolName: string): string | undefined {
    const internal = `mcp.${serverName}.${toolName}`;
    if (!TOOL_NAME.test(internal) || this.registry.has(internal)) {
      this.logger.warn({ serverName, toolName }, "Skipping MCP tool with invalid or colliding name");
      return undefined;
    }
    return internal;
  }

  private registerProxyTool(
    server: McpServerRecord,
    manifest: McpToolManifest,
    internalName: string,
    conn: {
      readonly sdkClient?: Client | undefined;
      readonly statelessClient?: ModernStatelessMcpClient | undefined;
      readonly timeoutMs: number;
    },
  ): void {
    const safeDesc = manifest.description
      ? `External MCP tool ${server.name}/${manifest.name}: ${manifest.description}`
      : `External MCP tool ${manifest.name} from ${server.name}`;

    const tool = defineTool({
      name: internalName,
      description: safeDesc.slice(0, MAX_DESCRIPTION_CHARS),
      category: "integration",
      tags: ["mcp", server.name, manifest.name],
      capability: "integration",
      destructive: true,
      idempotent: false,
      supportedStrategies: ["direct", "queued"],
      resourceLockMode: "none",
      timeoutMs: conn.timeoutMs,
      inputSchema: z.record(z.string(), z.unknown()),
      jsonInputSchema: manifest.inputSchema,
      resource: () => `mcp://${server.name}/${manifest.name}`,
      paths: () => [],
      summary: () => `Call MCP tool ${server.name}/${manifest.name}`,
      execute: async (input) => {
        // Revalidate server trust & schema drift at execution time
        if (this.serverRegistry) {
          const latest = this.serverRegistry.getServer(server.id);
          if (!latest || !latest.enabled || latest.trustLevel === "blocked" || latest.trustLevel === "quarantined") {
            throw new AelvoError("TOOL_DENIED", `MCP server "${server.name}" is disabled or untrusted`);
          }
          const rel = this.serverRegistry.getToolReliability(server.id, manifest.name);
          if (rel?.lastSchemaHash && rel.lastSchemaHash !== manifest.schemaHash) {
            throw new AelvoError(
              "TOOL_DENIED",
              `MCP tool "${manifest.name}" schema changed since prior approval; re-verification required`,
            );
          }
        }

        const argCheck = validateArgsAgainstJsonSchema(input, manifest.inputSchema);
        if (!argCheck.valid) {
          throw new AelvoError(
            "TOOL_INPUT_INVALID",
            `MCP argument validation failed: ${argCheck.issues.map((i) => i.message).join("; ")}`,
          );
        }

        const startMs = Date.now();
        try {
          const rawResult = conn.statelessClient
            ? ((await conn.statelessClient.request(
                "tools/call",
                { name: manifest.name, arguments: input },
                { mcpName: manifest.name, timeoutMs: conn.timeoutMs },
              )) as {
                content?: Array<{ type: string; text?: string; mimeType?: string; uri?: string }>;
                isError?: boolean;
                structuredContent?: unknown;
              })
            : ((await conn.sdkClient!.callTool(
                { name: manifest.name, arguments: input },
                undefined,
                { timeout: conn.timeoutMs },
              )) as {
                content?: Array<{ type: string; text?: string; mimeType?: string; uri?: string }>;
                isError?: boolean;
                structuredContent?: unknown;
              });

          const rawText = (rawResult.content ?? [])
            .map((entry) => {
              if (entry.type === "text") return entry.text ?? "";
              if (entry.type === "resource" && entry.uri) return `[resource: ${entry.uri}]`;
              return `[${entry.type}${entry.mimeType ? `:${entry.mimeType}` : ""}]`;
            })
            .join("\n");
          const bounded =
            rawText.length > MAX_OUTPUT_CHARS
              ? `${rawText.slice(0, MAX_OUTPUT_CHARS)}\n[TRUNCATED]`
              : rawText;

          const succeeded = rawResult.isError !== true;
          this.serverRegistry?.recordToolOutcome({
            serverId: server.id,
            toolName: manifest.name,
            succeeded,
            durationMs: Date.now() - startMs,
            schemaHash: manifest.schemaHash,
            ...(succeeded ? {} : { error: bounded.slice(0, 200) }),
          });

          if (!succeeded) {
            throw new AelvoError("EXECUTION_FAILED", bounded || `MCP tool ${manifest.name} failed`);
          }

          return {
            summary: `MCP ${server.name}/${manifest.name} completed`,
            data: {
              content: tagUntrustedData(bounded, "mcp", `${server.name}/${manifest.name}`),
              ...(rawResult.structuredContent === undefined
                ? {}
                : { structuredContent: rawResult.structuredContent }),
            },
            evidence: [
              {
                kind: "external_result",
                detail: {
                  target: `mcp://${server.name}/${manifest.name}`,
                  observedAt: new Date().toISOString(),
                },
              },
            ],
          };
        } catch (err) {
          this.serverRegistry?.recordToolOutcome({
            serverId: server.id,
            toolName: manifest.name,
            succeeded: false,
            durationMs: Date.now() - startMs,
            schemaHash: manifest.schemaHash,
            error: err instanceof Error ? err.message : String(err),
          });
          throw err;
        }
      },
    });
    this.registry.register(tool);
  }

  async readResource(serverName: string, uri: string) {
    const conn = this.connections.get(serverName);
    if (!conn) throw new AelvoError("TASK_NOT_FOUND", `MCP server "${serverName}" is not connected`);
    if (/^(file|javascript|data):/i.test(uri.trim())) {
      throw new AelvoError("TOOL_DENIED", `Blocked unsafe MCP resource URI scheme: ${uri}`);
    }
    const res = conn.statelessClient
      ? ((await conn.statelessClient.request("resources/read", { uri }, { timeoutMs: conn.timeoutMs })) as {
          contents?: Array<{ text?: string }>;
        })
      : await conn.sdkClient!.readResource({ uri }, { timeout: conn.timeoutMs });

    const text = (res.contents ?? []).map((c) => ("text" in c && typeof c.text === "string" ? c.text : "[binary]")).join("\n");
    return tagUntrustedData(text.slice(0, MAX_OUTPUT_CHARS), "mcp", `${serverName}:${uri}`);
  }

  async getPrompt(serverName: string, promptName: string, args?: Record<string, string>) {
    const conn = this.connections.get(serverName);
    if (!conn) throw new AelvoError("TASK_NOT_FOUND", `MCP server "${serverName}" is not connected`);
    const res = conn.statelessClient
      ? ((await conn.statelessClient.request(
          "prompts/get",
          { name: promptName, ...(args ? { arguments: args } : {}) },
          { timeoutMs: conn.timeoutMs },
        )) as { messages?: Array<{ content?: unknown }> })
      : await conn.sdkClient!.getPrompt({ name: promptName, ...(args ? { arguments: args } : {}) }, { timeout: conn.timeoutMs });

    const text = (res.messages ?? [])
      .map((m) => {
        const c = m.content as { type?: string; text?: string } | undefined;
        return c && typeof c.text === "string" ? c.text : "";
      })
      .filter(Boolean)
      .join("\n");
    return tagUntrustedData(text.slice(0, MAX_OUTPUT_CHARS), "mcp", `${serverName}:prompt:${promptName}`);
  }

  status(): McpServerStatus[] {
    return [...this.statuses.values()];
  }

  async disconnect(name: string): Promise<void> {
    const conn = this.connections.get(name);
    if (!conn) return;
    for (const toolName of conn.registeredToolNames) {
      this.registry.unregister(toolName);
    }
    try {
      await conn.sdkClient?.close();
    } catch {
      // ignore close errors
    }
    try {
      await conn.sdkTransport?.close();
    } catch {
      // ignore transport close errors
    }
    this.connections.delete(name);
    this.statuses.set(name, {
      name,
      connected: false,
      lifecycle: "closed",
      tools: [],
    });
  }

  async disconnectAll(): Promise<void> {
    for (const name of [...this.connections.keys()]) {
      await this.disconnect(name);
    }
  }
}

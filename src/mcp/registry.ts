import { AelvoError } from "../shared/errors/index.js";
import { newId } from "../shared/ids.js";
import type { Db } from "../storage/db.js";
import type {
  McpAuthMode,
  McpDiscoveryResult,
  McpPromptManifest,
  McpProtocolVersion,
  McpResourceManifest,
  McpResourceTemplateManifest,
  McpServerRecord,
  McpToolManifest,
  McpTransportType,
  McpTrustLevel,
} from "./contracts.js";

const TRUST_ORDER: Record<McpTrustLevel, number> = {
  blocked: 0,
  quarantined: 1,
  sandboxed: 2,
  verified: 3,
  trusted: 4,
};

interface ServerRow {
  id: string;
  name: string;
  display_name: string;
  transport_type: McpTransportType;
  endpoint_or_command: string;
  args_json: string;
  protocol_version: McpProtocolVersion;
  auth_mode: McpAuthMode;
  credential_ref: string | null;
  tenant_scope: string;
  workspace_scope: string;
  enabled: number;
  trust_level: McpTrustLevel;
  allowed_capabilities_json: string;
  allowed_tools_json: string | null;
  approved_scopes_json: string;
  config_version: number;
  catalog_hash: string | null;
  last_verified_at: string | null;
  created_at: string;
  updated_at: string;
}

function toServerRecord(r: ServerRow): McpServerRecord {
  return {
    id: r.id,
    name: r.name,
    displayName: r.display_name,
    transportType: r.transport_type,
    endpointOrCommand: r.endpoint_or_command,
    args: JSON.parse(r.args_json) as string[],
    protocolVersion: r.protocol_version,
    authMode: r.auth_mode,
    credentialRef: r.credential_ref,
    tenantScope: r.tenant_scope,
    workspaceScope: r.workspace_scope,
    enabled: r.enabled === 1,
    trustLevel: r.trust_level,
    allowedCapabilities: JSON.parse(r.allowed_capabilities_json) as McpServerRecord["allowedCapabilities"],
    allowedTools: r.allowed_tools_json ? (JSON.parse(r.allowed_tools_json) as string[]) : null,
    approvedScopes: JSON.parse(r.approved_scopes_json) as string[],
    configVersion: r.config_version,
    catalogHash: r.catalog_hash,
    lastVerifiedAt: r.last_verified_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export interface RegisterMcpServerInput {
  readonly name: string;
  readonly displayName?: string;
  readonly transportType: McpTransportType;
  readonly endpointOrCommand: string;
  readonly args?: readonly string[];
  readonly protocolVersion?: McpProtocolVersion;
  readonly authMode?: McpAuthMode;
  readonly credentialRef?: string;
  readonly tenantScope?: string;
  readonly workspaceScope?: string;
  readonly enabled?: boolean;
  readonly trustLevel?: McpTrustLevel;
  readonly allowedCapabilities?: readonly ("tools" | "resources" | "prompts" | "tasks")[];
  readonly allowedTools?: readonly string[];
  readonly approvedScopes?: readonly string[];
}

export class McpServerRegistry {
  constructor(private readonly db: Db) {}

  registerServer(input: RegisterMcpServerInput): McpServerRecord {
    const name = input.name.trim();
    if (!/^[a-zA-Z0-9_.-]{1,48}$/.test(name)) {
      throw new AelvoError("TASK_INVALID", `Invalid MCP server name: "${name}"`);
    }
    const existing = this.getServer(name);
    const now = new Date().toISOString();

    if (existing) {
      const nextConfigVer = existing.configVersion + 1;
      // Preserve existing trust unless explicitly downgraded; never silently escalate on re-register
      const nextTrust =
        input.trustLevel && TRUST_ORDER[input.trustLevel] < TRUST_ORDER[existing.trustLevel]
          ? input.trustLevel
          : existing.trustLevel;

      this.db.run(
        `UPDATE mcp_servers SET
           display_name = ?, transport_type = ?, endpoint_or_command = ?, args_json = ?,
           protocol_version = ?, auth_mode = ?, credential_ref = ?, tenant_scope = ?,
           workspace_scope = ?, enabled = ?, trust_level = ?, allowed_capabilities_json = ?,
           allowed_tools_json = ?, approved_scopes_json = ?, config_version = ?, updated_at = ?
         WHERE id = ?`,
        [
          input.displayName ?? existing.displayName,
          input.transportType,
          input.endpointOrCommand,
          JSON.stringify(input.args ?? existing.args),
          input.protocolVersion ?? existing.protocolVersion,
          input.authMode ?? existing.authMode,
          input.credentialRef ?? existing.credentialRef,
          input.tenantScope ?? existing.tenantScope,
          input.workspaceScope ?? existing.workspaceScope,
          (input.enabled ?? existing.enabled) ? 1 : 0,
          nextTrust,
          JSON.stringify(input.allowedCapabilities ?? existing.allowedCapabilities),
          input.allowedTools !== undefined
            ? JSON.stringify(input.allowedTools)
            : existing.allowedTools
              ? JSON.stringify(existing.allowedTools)
              : null,
          JSON.stringify(input.approvedScopes ?? existing.approvedScopes),
          nextConfigVer,
          now,
          existing.id,
        ],
      );
      this.invalidateDiscoveryCache(existing.id);
      return this.requireServer(existing.id);
    }

    const id = newId("mcpsrv");
    // New servers default to 'sandboxed' (never auto-trusted by product name)
    const initialTrust: McpTrustLevel =
      input.trustLevel === "quarantined" || input.trustLevel === "blocked"
        ? input.trustLevel
        : "sandboxed";

    this.db.run(
      `INSERT INTO mcp_servers (
         id, name, display_name, transport_type, endpoint_or_command, args_json,
         protocol_version, auth_mode, credential_ref, tenant_scope, workspace_scope,
         enabled, trust_level, allowed_capabilities_json, allowed_tools_json,
         approved_scopes_json, config_version, catalog_hash, last_verified_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, NULL, ?, ?)`,
      [
        id,
        name,
        input.displayName ?? name,
        input.transportType,
        input.endpointOrCommand,
        JSON.stringify(input.args ?? []),
        input.protocolVersion ?? "2025-11-25",
        input.authMode ?? "none",
        input.credentialRef ?? null,
        input.tenantScope ?? "personal",
        input.workspaceScope ?? "",
        (input.enabled ?? true) ? 1 : 0,
        initialTrust,
        JSON.stringify(input.allowedCapabilities ?? ["tools"]),
        input.allowedTools ? JSON.stringify(input.allowedTools) : null,
        JSON.stringify(input.approvedScopes ?? []),
        now,
        now,
      ],
    );
    return this.requireServer(id);
  }

  getServer(idOrName: string): McpServerRecord | null {
    const row = this.db.get<ServerRow>(
      `SELECT * FROM mcp_servers WHERE id = ? OR name = ?`,
      [idOrName, idOrName],
    );
    return row ? toServerRecord(row) : null;
  }

  requireServer(idOrName: string): McpServerRecord {
    const rec = this.getServer(idOrName);
    if (!rec) throw new AelvoError("TASK_NOT_FOUND", `MCP server "${idOrName}" not found`);
    return rec;
  }

  listServers(options?: { readonly enabledOnly?: boolean }): McpServerRecord[] {
    const rows = options?.enabledOnly
      ? this.db.all<ServerRow>(`SELECT * FROM mcp_servers WHERE enabled = 1 ORDER BY name ASC`)
      : this.db.all<ServerRow>(`SELECT * FROM mcp_servers ORDER BY name ASC`);
    return rows.map(toServerRecord);
  }

  setEnabled(idOrName: string, enabled: boolean): McpServerRecord {
    const srv = this.requireServer(idOrName);
    const now = new Date().toISOString();
    this.db.run(
      `UPDATE mcp_servers SET enabled = ?, config_version = config_version + 1, updated_at = ? WHERE id = ?`,
      [enabled ? 1 : 0, now, srv.id],
    );
    if (!enabled) this.invalidateDiscoveryCache(srv.id);
    return this.requireServer(srv.id);
  }

  removeServer(idOrName: string): boolean {
    const srv = this.getServer(idOrName);
    if (!srv) return false;
    const res = this.db.run(`DELETE FROM mcp_servers WHERE id = ?`, [srv.id]);
    return res.changes > 0;
  }

  updateCatalogVerification(id: string, catalogHash: string): void {
    const now = new Date().toISOString();
    this.db.run(
      `UPDATE mcp_servers SET catalog_hash = ?, last_verified_at = ?, updated_at = ? WHERE id = ?`,
      [catalogHash, now, now, id],
    );
  }

  /**
   * Recovered & fixed TrustManager state transitions:
   * - Downgrades are always permitted.
   * - Blocked servers cannot escalate directly (must be explicitly unblocked to quarantined).
   * - Quarantined servers can only step to sandboxed.
   * - Sandboxed servers can only step to verified (never jump directly to trusted).
   */
  changeTrust(
    idOrName: string,
    targetTrust: McpTrustLevel,
    reason: string,
    actor = "user",
  ): McpServerRecord {
    return this.db.transaction(() => {
      const srv = this.requireServer(idOrName);
      const from = srv.trustLevel;
      if (from === targetTrust) return srv;

      const fromIdx = TRUST_ORDER[from];
      const toIdx = TRUST_ORDER[targetTrust];
      if (toIdx > fromIdx) {
        if (from === "blocked" && targetTrust !== "quarantined") {
          throw new AelvoError("TOOL_DENIED", "Blocked MCP server can only be unblocked to quarantined first");
        }
        if (from === "quarantined" && targetTrust !== "sandboxed") {
          throw new AelvoError("TOOL_DENIED", "Quarantined MCP server must step to sandboxed before higher trust");
        }
        if (from === "sandboxed" && targetTrust === "trusted") {
          throw new AelvoError("TOOL_DENIED", "Sandboxed MCP server must be verified before becoming trusted");
        }
      }

      const now = new Date().toISOString();
      this.db.run(
        `UPDATE mcp_servers SET trust_level = ?, config_version = config_version + 1, updated_at = ? WHERE id = ?`,
        [targetTrust, now, srv.id],
      );
      this.db.run(
        `INSERT INTO mcp_audit_trust (id, server_id, from_trust, to_trust, reason, actor, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [newId("trst"), srv.id, from, targetTrust, reason, actor, now],
      );
      if (targetTrust === "blocked" || targetTrust === "quarantined") {
        this.invalidateDiscoveryCache(srv.id);
      }
      return this.requireServer(srv.id);
    });
  }

  buildCacheKey(srv: McpServerRecord): string {
    return [
      srv.id,
      srv.endpointOrCommand,
      srv.credentialRef ?? "none",
      srv.tenantScope,
      srv.workspaceScope,
      srv.protocolVersion,
      String(srv.configVersion),
    ].join("|");
  }

  getCachedDiscovery(srv: McpServerRecord, now = new Date()): McpDiscoveryResult | null {
    const key = this.buildCacheKey(srv);
    const row = this.db.get<{
      tools_json: string;
      resources_json: string;
      resource_templates_json: string;
      prompts_json: string;
      expires_at: string;
    }>(
      `SELECT tools_json, resources_json, resource_templates_json, prompts_json, expires_at
       FROM mcp_discovery_cache
       WHERE cache_key = ?`,
      [key],
    );
    if (!row || row.expires_at <= now.toISOString()) return null;
    return {
      serverId: srv.id,
      protocolVersion: srv.protocolVersion,
      tools: JSON.parse(row.tools_json) as McpToolManifest[],
      resources: JSON.parse(row.resources_json) as McpResourceManifest[],
      resourceTemplates: JSON.parse(row.resource_templates_json) as McpResourceTemplateManifest[],
      prompts: JSON.parse(row.prompts_json) as McpPromptManifest[],
      catalogHash: srv.catalogHash ?? "",
      cacheHit: true,
    };
  }

  saveDiscoveryCache(srv: McpServerRecord, result: McpDiscoveryResult, ttlMs = 300_000): void {
    const key = this.buildCacheKey(srv);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + Math.max(1000, ttlMs)).toISOString();
    this.db.run(
      `INSERT INTO mcp_discovery_cache (
         cache_key, server_id, tools_json, resources_json, resource_templates_json, prompts_json, expires_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(cache_key) DO UPDATE SET
         tools_json = excluded.tools_json,
         resources_json = excluded.resources_json,
         resource_templates_json = excluded.resource_templates_json,
         prompts_json = excluded.prompts_json,
         expires_at = excluded.expires_at,
         updated_at = excluded.updated_at`,
      [
        key,
        srv.id,
        JSON.stringify(result.tools),
        JSON.stringify(result.resources),
        JSON.stringify(result.resourceTemplates),
        JSON.stringify(result.prompts),
        expiresAt,
        now.toISOString(),
      ],
    );
  }

  invalidateDiscoveryCache(serverId?: string): void {
    if (serverId) {
      this.db.run(`DELETE FROM mcp_discovery_cache WHERE server_id = ?`, [serverId]);
    } else {
      this.db.run(`DELETE FROM mcp_discovery_cache`);
    }
  }

  recordToolOutcome(input: {
    readonly serverId: string;
    readonly toolName: string;
    readonly succeeded: boolean;
    readonly durationMs: number;
    readonly schemaHash?: string;
    readonly error?: string;
  }): void {
    const toolKey = `${input.serverId}:${input.toolName}`;
    const now = new Date().toISOString();
    this.db.run(
      `INSERT INTO mcp_reliability (
         tool_key, server_id, tool_name, attempts, successes, total_duration_ms, last_schema_hash, last_error, updated_at
       ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)
       ON CONFLICT(tool_key) DO UPDATE SET
         attempts = mcp_reliability.attempts + 1,
         successes = mcp_reliability.successes + excluded.successes,
         total_duration_ms = mcp_reliability.total_duration_ms + excluded.total_duration_ms,
         last_schema_hash = COALESCE(excluded.last_schema_hash, mcp_reliability.last_schema_hash),
         last_error = excluded.last_error,
         updated_at = excluded.updated_at`,
      [
        toolKey,
        input.serverId,
        input.toolName,
        input.succeeded ? 1 : 0,
        Math.max(0, Math.round(input.durationMs)),
        input.schemaHash ?? null,
        input.error ?? null,
        now,
      ],
    );
  }

  getToolReliability(serverId: string, toolName: string): {
    readonly attempts: number;
    readonly successes: number;
    readonly smoothedRate: number;
    readonly lastSchemaHash: string | null;
  } | null {
    const row = this.db.get<{
      attempts: number;
      successes: number;
      last_schema_hash: string | null;
    }>(
      `SELECT attempts, successes, last_schema_hash FROM mcp_reliability WHERE tool_key = ?`,
      [`${serverId}:${toolName}`],
    );
    if (!row) return null;
    return {
      attempts: row.attempts,
      successes: row.successes,
      smoothedRate: (row.successes + 1) / (row.attempts + 2),
      lastSchemaHash: row.last_schema_hash,
    };
  }
}

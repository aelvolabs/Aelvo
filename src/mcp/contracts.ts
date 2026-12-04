export type McpProtocolVersion = "2026-07-28" | "2025-11-25" | "2025-03-26" | "2024-11-05";

export type McpTransportType =
  | "streamable_http"
  | "modern_stateless_http"
  | "legacy_sse"
  | "stdio";

export type McpAuthMode = "none" | "api_key" | "bearer" | "oauth";

export type McpTrustLevel =
  | "trusted"
  | "verified"
  | "sandboxed"
  | "quarantined"
  | "blocked";

export type McpConnectionLifecycle =
  | "disabled"
  | "configured"
  | "connecting"
  | "authenticating"
  | "available"
  | "degraded"
  | "rate_limited"
  | "auth_blocked"
  | "unavailable"
  | "closing"
  | "closed";

export interface McpServerRecord {
  readonly id: string;
  readonly name: string;
  readonly displayName: string;
  readonly transportType: McpTransportType;
  readonly endpointOrCommand: string;
  readonly args: readonly string[];
  readonly protocolVersion: McpProtocolVersion;
  readonly authMode: McpAuthMode;
  readonly credentialRef: string | null;
  readonly tenantScope: string;
  readonly workspaceScope: string;
  readonly enabled: boolean;
  readonly trustLevel: McpTrustLevel;
  readonly allowedCapabilities: readonly ("tools" | "resources" | "prompts" | "tasks")[];
  readonly allowedTools: readonly string[] | null;
  readonly approvedScopes: readonly string[];
  readonly configVersion: number;
  readonly catalogHash: string | null;
  readonly lastVerifiedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface McpToolAnnotations {
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
}

export interface McpToolManifest {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly outputSchema?: Record<string, unknown>;
  readonly annotations?: McpToolAnnotations;
  readonly schemaHash: string;
}

export interface McpResourceManifest {
  readonly uri: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType?: string;
}

export interface McpResourceTemplateManifest {
  readonly uriTemplate: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType?: string;
}

export interface McpPromptManifest {
  readonly name: string;
  readonly description?: string;
  readonly arguments?: ReadonlyArray<{
    readonly name: string;
    readonly description?: string;
    readonly required?: boolean;
  }>;
}

export interface McpDiscoveryResult {
  readonly serverId: string;
  readonly protocolVersion: string;
  readonly tools: readonly McpToolManifest[];
  readonly resources: readonly McpResourceManifest[];
  readonly resourceTemplates: readonly McpResourceTemplateManifest[];
  readonly prompts: readonly McpPromptManifest[];
  readonly catalogHash: string;
  readonly cacheHit: boolean;
}

export interface McpContinuationHandle {
  readonly requestId: string;
  readonly serverId: string;
  readonly taskId: string;
  readonly status: "working" | "input_required" | "completed" | "failed" | "cancelled";
  readonly inputPrompt?: string;
  readonly inputSchema?: Record<string, unknown>;
  readonly round: number;
  readonly maxRounds: number;
}

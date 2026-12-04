import type { GovernedHttpClient } from "../tools/network/client.js";
import { resolveAndValidateDestination, SystemDnsResolver } from "../tools/network/resolver.js";
import { NodePinnedTransport } from "../tools/network/transport.js";
import type { NetworkPolicyRules } from "../tools/network/types.js";
import { validateNetworkUrl } from "../tools/network/url-policy.js";
import { AelvoError } from "../shared/errors/index.js";
import type { McpProtocolVersion } from "./contracts.js";

const BLOCKED_AUTO_INSTALL_EXECUTABLES = new Set([
  "npx",
  "npx.cmd",
  "uvx",
  "uv",
  "pip",
  "pip3",
  "npm",
  "pnpm",
  "yarn",
  "bunx",
  "sh",
  "bash",
  "zsh",
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
]);

export function assertSafeStdioExecutable(
  command: string,
  options: { readonly allowProcessExec: boolean },
): void {
  if (!options.allowProcessExec) {
    throw new AelvoError(
      "TOOL_DENIED",
      "Local stdio MCP servers require allowProcessExec and verified native sandbox boundaries",
    );
  }
  const base = command.trim().split(/[\\/]/).pop()?.toLowerCase() ?? "";
  if (base.length === 0 || BLOCKED_AUTO_INSTALL_EXECUTABLES.has(base)) {
    throw new AelvoError(
      "TOOL_DENIED",
      `Blocked automatic package-manager or shell executable for MCP stdio: "${command}"`,
    );
  }
}

export type McpCredentialHeaderResolver = (
  expectedOrigin: string,
) => Promise<Record<string, string>>;

/**
 * Wraps AELVO's SSRF-pinned validation + NodePinnedTransport into a Fetch-compatible function
 * for @modelcontextprotocol/sdk StreamableHTTPClientTransport and ModernStatelessMcpClient.
 * Credentials are injected ONLY for the exact authorized origin and redirects are rejected.
 */
export function createGovernedMcpFetch(options: {
  readonly httpClient: GovernedHttpClient;
  readonly expectedOrigin: string;
  readonly networkRules?: NetworkPolicyRules;
  readonly resolveAuthHeaders?: McpCredentialHeaderResolver;
  readonly timeoutMs?: number;
}): typeof fetch {
  const resolver = SystemDnsResolver;
  const transport = new NodePinnedTransport({
    allowTestTargets: options.networkRules?.allowTestTargets === true,
  });

  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(rawUrl);
    if (parsed.origin !== options.expectedOrigin) {
      throw new AelvoError(
        "TOOL_DENIED",
        `MCP transport blocked cross-origin request to ${parsed.origin} (expected ${options.expectedOrigin})`,
      );
    }

    const validated = validateNetworkUrl(rawUrl, options.networkRules);
    const dns = await resolveAndValidateDestination(validated.hostname, {
      resolver,
      ...(options.networkRules?.allowTestTargets === true ? { allowTestTargets: true } : {}),
      ...(init?.signal ? { signal: init.signal } : {}),
    });

    const headers: Record<string, string> = {};
    if (init?.headers) {
      const h = new Headers(init.headers);
      h.forEach((v, k) => {
        headers[k] = v;
      });
    }
    if (options.resolveAuthHeaders) {
      const authHeaders = await options.resolveAuthHeaders(options.expectedOrigin);
      Object.assign(headers, authHeaders);
    }

    const methodRaw = (init?.method ?? "GET").toUpperCase();
    const method: "GET" | "HEAD" | "POST" | "DELETE" =
      methodRaw === "POST" || methodRaw === "HEAD" || methodRaw === "DELETE" ? methodRaw : "GET";
    const bodyText =
      typeof init?.body === "string"
        ? init.body
        : init?.body instanceof Uint8Array
          ? Buffer.from(init.body).toString("utf8")
          : undefined;

    const controller = new AbortController();
    const onAbort = () => controller.abort();
    init?.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const resp = await transport.execute({
        url: validated,
        method,
        pinnedAddress: dns.addresses[0]!,
        headers,
        ...(bodyText === undefined ? {} : { body: bodyText }),
        connectTimeoutMs: 10_000,
        timeoutMs: options.timeoutMs ?? 30_000,
        maxHeaderBytes: 64 * 1024,
        maxResponseBytes: 4 * 1024 * 1024,
        maxDecompressedBytes: 4 * 1024 * 1024,
        signal: controller.signal,
      });

      if (resp.statusCode >= 300 && resp.statusCode < 400) {
        throw new AelvoError(
          "TOOL_DENIED",
          `MCP transport blocked redirect (${resp.statusCode}) to prevent credential leakage`,
        );
      }

      const responseHeaders = new Headers();
      for (const [k, v] of Object.entries(resp.headers)) {
        if (v !== undefined) responseHeaders.set(k, v);
      }
      return new Response(new Uint8Array(resp.bodyBuffer), {
        status: resp.statusCode,
        headers: responseHeaders,
      });
    } finally {
      init?.signal?.removeEventListener("abort", onAbort);
    }
  };
}

export interface JsonRpcResponseEnvelope {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

export class ModernStatelessMcpClient {
  private nextId = 1;
  private readonly maxMessageBytes: number;

  constructor(
    private readonly endpoint: string,
    private readonly governedFetch: typeof fetch,
    private readonly protocolVersion: McpProtocolVersion = "2026-07-28",
    options: { readonly maxMessageBytes?: number } = {},
  ) {
    this.maxMessageBytes = options.maxMessageBytes ?? 4 * 1024 * 1024;
  }

  async request(
    method: string,
    params: Record<string, unknown> = {},
    options: {
      readonly mcpName?: string;
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
    } = {},
  ): Promise<unknown> {
    const id = this.nextId++;
    const payload = {
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          protocolVersion: this.protocolVersion,
          clientInfo: { name: "aelvo", version: "3.0.0" },
        },
      },
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 30_000);
    const onAbort = () => controller.abort();
    options.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": this.protocolVersion,
        "mcp-method": method,
      };
      if (options.mcpName) {
        headers["mcp-name"] = options.mcpName;
      }

      const response = await this.governedFetch(this.endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      const rawText = await response.text();
      if (Buffer.byteLength(rawText, "utf8") > this.maxMessageBytes) {
        throw new AelvoError("EXECUTION_FAILED", `MCP response exceeded ${this.maxMessageBytes} byte limit`);
      }

      if (!response.ok) {
        throw new AelvoError("EXECUTION_FAILED", `MCP HTTP ${response.status}: ${rawText.slice(0, 240)}`);
      }

      const contentType = response.headers.get("content-type") ?? "";
      let parsed: JsonRpcResponseEnvelope | undefined;
      if (contentType.includes("text/event-stream")) {
        const lines = rawText.split(/\r?\n/);
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          const dataStr = line.slice(5).trim();
          if (!dataStr || dataStr === "[DONE]") continue;
          const candidate = JSON.parse(dataStr) as JsonRpcResponseEnvelope;
          if (candidate.id === id) {
            parsed = candidate;
            break;
          }
        }
      } else {
        parsed = JSON.parse(rawText) as JsonRpcResponseEnvelope;
      }

      if (!parsed || parsed.jsonrpc !== "2.0" || parsed.id !== id) {
        throw new AelvoError("EXECUTION_FAILED", `Malformed or mismatched JSON-RPC response for id=${id}`);
      }
      if (parsed.error) {
        throw new AelvoError("EXECUTION_FAILED", `MCP error ${parsed.error.code}: ${parsed.error.message}`);
      }
      return parsed.result;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    }
  }
}

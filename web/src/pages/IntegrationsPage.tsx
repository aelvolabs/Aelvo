import { useRuntime } from "../context/RuntimeContext";

export default function IntegrationsPage() {
  const { runtimeState, refreshState } = useRuntime();

  const productivity = runtimeState?.productivity as
    | { accounts?: Array<{ accountId: string; provider: string; status: string }>; pendingPersonalTasks?: number }
    | undefined;
  const accounts = productivity?.accounts ?? [];
  const mcpServers = Array.isArray(runtimeState?.mcpServers)
    ? (runtimeState.mcpServers as Array<Record<string, unknown>>)
    : [];

  return (
    <div className="h-full overflow-y-auto px-4 sm:px-6 py-6">
      <div className="max-w-3xl mx-auto space-y-6">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-xl font-semibold tracking-tight">Integrations</h1>
            <p className="text-xs mt-0.5" style={{ color: "var(--text-secondary)" }}>
              Connected productivity accounts and Model Context Protocol (MCP) tools.
            </p>
          </div>
          <button
            type="button"
            onClick={refreshState}
            className="px-3 py-1.5 rounded-lg text-xs font-medium border hover:bg-[var(--bg-hover)]"
            style={{ borderColor: "var(--border-subtle)" }}
          >
            Refresh
          </button>
        </div>

        {/* Productivity Accounts */}
        <section className="space-y-2.5">
          <h2 className="text-sm font-semibold">Accounts</h2>
          {accounts.length === 0 ? (
            <div
              className="rounded-xl border p-5 text-xs"
              style={{ backgroundColor: "var(--bg-surface)", borderColor: "var(--border-subtle)", color: "var(--text-muted)" }}
            >
              No accounts reported yet. Local workspace productivity is active; Google and Microsoft accounts remain disabled until OAuth credentials are configured.
            </div>
          ) : (
            <div className="space-y-2">
              {accounts.map((acct) => (
                <div
                  key={acct.accountId}
                  className="flex items-center justify-between rounded-xl border px-4 py-3 text-sm"
                  style={{ backgroundColor: "var(--bg-surface)", borderColor: "var(--border-subtle)" }}
                >
                  <div>
                    <div className="font-medium">{acct.accountId}</div>
                    <div className="text-xs" style={{ color: "var(--text-muted)" }}>
                      Provider: {acct.provider}
                    </div>
                  </div>
                  <span
                    className="text-xs px-2.5 py-0.5 rounded-full font-medium"
                    style={{
                      backgroundColor: acct.status === "active" ? "rgba(52,211,153,0.14)" : "var(--bg-elevated)",
                      color: acct.status === "active" ? "var(--success)" : "var(--text-muted)",
                    }}
                  >
                    {acct.status}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* MCP Servers */}
        <section className="space-y-2.5">
          <h2 className="text-sm font-semibold">MCP Servers</h2>
          {mcpServers.length === 0 ? (
            <div
              className="rounded-xl border p-5 text-xs"
              style={{ backgroundColor: "var(--bg-surface)", borderColor: "var(--border-subtle)", color: "var(--text-muted)" }}
            >
              No external MCP servers connected. External servers can be registered via the AELVO CLI (`aelvo mcp add`).
            </div>
          ) : (
            <div className="space-y-2">
              {mcpServers.map((srv, idx) => (
                <div
                  key={String(srv.id ?? idx)}
                  className="flex items-center justify-between rounded-xl border px-4 py-3 text-sm"
                  style={{ backgroundColor: "var(--bg-surface)", borderColor: "var(--border-subtle)" }}
                >
                  <span className="font-medium">{String(srv.name ?? srv.id ?? "MCP Server")}</span>
                  <span className="text-xs" style={{ color: "var(--text-secondary)" }}>
                    {String(srv.trustLevel ?? srv.status ?? "configured")}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

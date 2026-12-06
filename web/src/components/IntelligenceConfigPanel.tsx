import { useEffect, useMemo, useState } from "react";
import { useRuntime } from "../context/RuntimeContext";
import { RefreshIcon, SearchIcon } from "./Icons";

const ROLE_LABELS: Record<string, string> = {
  primary: "Primary assistant",
  voice: "Native Live voice",
  planning: "Planning",
  reasoning: "Reasoning",
  fast: "Fast",
  structured: "Structured output",
  embedding: "Embedding",
  local: "Local inference",
};

const TEST_STATUS_STYLES: Record<string, { label: string; color: string }> = {
  connected: { label: "Connected", color: "var(--success)" },
  credential_invalid: { label: "Credential invalid", color: "var(--danger)" },
  quota_exhausted: { label: "Quota exhausted", color: "var(--warning)" },
  endpoint_unavailable: { label: "Endpoint unavailable", color: "var(--danger)" },
  unconfigured: { label: "Unconfigured", color: "var(--text-muted)" },
  unsupported: { label: "Unsupported", color: "var(--text-muted)" },
};

export function IntelligenceConfigPanel() {
  const {
    status,
    bridgeError,
    clearBridgeError,
    providersList,
    providerRoles,
    activeProviderId,
    discoveredModels,
    providerTestResults,
    configureProvider,
    setProviderCredential,
    removeProviderCredential,
    testProvider,
    discoverModels,
    setRoleBinding,
  } = useRuntime();

  const [selectedProvider, setSelectedProvider] = useState(activeProviderId || "google");
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [awsAccessKey, setAwsAccessKey] = useState("");
  const [awsSecretKey, setAwsSecretKey] = useState("");
  const [awsRegion, setAwsRegion] = useState("us-east-1");
  const [azureResource, setAzureResource] = useState("");
  const [azureDeployment, setAzureDeployment] = useState("");
  const [vertexProject, setVertexProject] = useState("");
  const [vertexRegion, setVertexRegion] = useState("us-central1");
  const [baseUrlInput, setBaseUrlInput] = useState("");
  const [modelSearch, setModelSearch] = useState("");

  const [roleDrafts, setRoleDrafts] = useState<Record<string, { providerId: string; modelId: string }>>({});

  const activeCfg = useMemo(
    () => providersList.find((p) => p.providerId === selectedProvider),
    [providersList, selectedProvider],
  );

  useEffect(() => {
    setBaseUrlInput(activeCfg?.baseUrl ?? "");
    setApiKeyInput("");
    setAwsAccessKey("");
    setAwsSecretKey("");
  }, [selectedProvider, activeCfg?.baseUrl]);

  useEffect(() => {
    const next: Record<string, { providerId: string; modelId: string }> = {};
    for (const [role, b] of Object.entries(providerRoles)) {
      next[role] = { providerId: b.providerId, modelId: b.modelId ?? "" };
    }
    setRoleDrafts(next);
  }, [providerRoles]);

  const models = discoveredModels[selectedProvider] ?? [];
  const filteredModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    if (!q) return models;
    return models.filter((m) => {
      const mid = m.modelId ?? m.id ?? "";
      return mid.toLowerCase().includes(q) || (m.displayName?.toLowerCase().includes(q) ?? false);
    });
  }, [models, modelSearch]);

  const testRes = providerTestResults[selectedProvider];
  const testStyle = testRes ? TEST_STATUS_STYLES[testRes.status] ?? { label: testRes.status, color: "var(--text-secondary)" } : null;

  const saveCredentials = (e: React.FormEvent) => {
    e.preventDefault();
    if (selectedProvider === "bedrock") {
      configureProvider("bedrock", { enabled: true, region: awsRegion.trim() || "us-east-1" });
      setProviderCredential("bedrock", { accessKeyId: awsAccessKey, secretAccessKey: awsSecretKey });
      setAwsAccessKey("");
      setAwsSecretKey("");
      return;
    }
    if (selectedProvider === "azure") {
      configureProvider("azure", {
        enabled: true,
        resourceName: azureResource.trim(),
        deployment: azureDeployment.trim(),
      });
      setProviderCredential("azure", { apiKey: apiKeyInput });
      setApiKeyInput("");
      return;
    }
    if (selectedProvider === "vertex") {
      configureProvider("vertex", {
        enabled: true,
        projectId: vertexProject.trim(),
        region: vertexRegion.trim() || "us-central1",
      });
      setProviderCredential("vertex", { oauthToken: apiKeyInput });
      setApiKeyInput("");
      return;
    }
    setProviderCredential(selectedProvider, { apiKey: apiKeyInput });
    setApiKeyInput("");
  };

  return (
    <div className="space-y-5">
      {bridgeError && (
        <div
          className="rounded-xl border px-4 py-2.5 text-xs flex items-center justify-between gap-2"
          style={{ backgroundColor: "rgba(244,63,94,0.08)", borderColor: "rgba(244,63,94,0.3)", color: "var(--danger)" }}
        >
          <span>{bridgeError}</span>
          <button type="button" onClick={clearBridgeError} className="underline">
            Dismiss
          </button>
        </div>
      )}

      {/* Provider Selector Grid */}
      <div
        className="rounded-xl border p-4 space-y-3"
        style={{ backgroundColor: "var(--bg-surface)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold">Providers</h2>
            <p className="text-xs" style={{ color: "var(--text-muted)" }}>
              Select a provider to configure credentials, local endpoints, test connectivity, and discover models.
            </p>
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2">
          {providersList.map((p) => {
            const selected = p.providerId === selectedProvider;
            const tested = providerTestResults[p.providerId];
            return (
              <button
                key={p.providerId}
                type="button"
                onClick={() => setSelectedProvider(p.providerId)}
                className="text-left rounded-lg border px-3 py-2 text-xs transition-colors hover:bg-[var(--bg-hover)]"
                style={{
                  borderColor: selected ? "var(--accent)" : "var(--border-subtle)",
                  backgroundColor: selected ? "var(--accent-soft)" : "var(--bg-elevated)",
                }}
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="font-semibold capitalize">{p.providerId}</span>
                  <span
                    className="w-2 h-2 rounded-full shrink-0"
                    style={{
                      backgroundColor:
                        tested?.status === "connected"
                          ? "var(--success)"
                          : p.credentialConfigured && p.enabled
                            ? "var(--accent)"
                            : "var(--text-muted)",
                    }}
                    title={tested?.status ?? (p.credentialConfigured ? "Configured" : "Unconfigured")}
                  />
                </div>
                <div className="text-[10px] mt-0.5 truncate" style={{ color: "var(--text-muted)" }}>
                  {!p.enabled
                    ? "Disabled"
                    : tested?.status === "connected"
                      ? "Connected"
                      : p.credentialConfigured
                        ? "Configured"
                        : p.kind === "local"
                          ? p.baseUrl || "Needs endpoint"
                          : "Needs credential"}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Selected Provider Configuration */}
      {activeCfg && (
        <div
          className="rounded-xl border p-4 space-y-4"
          style={{ backgroundColor: "var(--bg-surface)", borderColor: "var(--border-subtle)" }}
        >
          {activeCfg.credentialConfigured && !providerRoles.primary?.modelId && (
            <div
              role="status"
              className="rounded-lg border px-3 py-2 text-xs"
              style={{
                backgroundColor: "rgba(245,158,11,0.08)",
                borderColor: "rgba(245,158,11,0.35)",
                color: "var(--warning)",
              }}
            >
              <span className="capitalize">{activeCfg.providerId}</span> is authenticated, but no primary model is selected yet.
              Click <strong>Discover models</strong> (if not listed) and choose <strong>Use primary</strong> on a model below to activate chat.
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold capitalize">
                {activeCfg.providerId} ({activeCfg.kind})
              </h3>
              <p className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                Status:{" "}
                <strong style={{ color: activeCfg.enabled ? "var(--text-primary)" : "var(--text-muted)" }}>
                  {activeCfg.enabled ? "Enabled" : "Disabled"}
                </strong>{" "}
                · Credential:{" "}
                <strong style={{ color: activeCfg.credentialConfigured ? "var(--success)" : "var(--warning)" }}>
                  {activeCfg.credentialConfigured ? `Stored (${activeCfg.credentialSource})` : "Not configured"}
                </strong>
                {testStyle && (
                  <>
                    {" "}
                    · Connection: <strong style={{ color: testStyle.color }}>{testStyle.label}</strong>
                  </>
                )}
              </p>
            </div>

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={status !== "connected"}
                onClick={() => configureProvider(activeCfg.providerId, { enabled: !activeCfg.enabled })}
                className="px-2.5 py-1 rounded-lg text-xs border hover:bg-[var(--bg-hover)]"
                style={{ borderColor: "var(--border-subtle)" }}
              >
                {activeCfg.enabled ? "Disable" : "Enable"}
              </button>
              <button
                type="button"
                disabled={status !== "connected"}
                onClick={() => testProvider(activeCfg.providerId)}
                className="px-3 py-1 rounded-lg text-xs font-medium border hover:bg-[var(--bg-hover)]"
                style={{ borderColor: "var(--border-strong)" }}
              >
                Test connection
              </button>
              <button
                type="button"
                disabled={status !== "connected"}
                onClick={() => discoverModels(activeCfg.providerId)}
                className="inline-flex items-center gap-1 px-3 py-1 rounded-lg text-xs font-semibold"
                style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
              >
                <RefreshIcon size={12} />
                <span>Discover models</span>
              </button>
            </div>
          </div>

          {testRes && (
            <div
              className="rounded-lg border px-3 py-2 text-xs"
              style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--bg-elevated)" }}
            >
              <span className="font-semibold" style={{ color: testStyle?.color }}>
                {testStyle?.label}:
              </span>{" "}
              <span style={{ color: "var(--text-secondary)" }}>{testRes.detail}</span>
            </div>
          )}

          {/* Local endpoint form */}
          {activeCfg.kind === "local" ? (
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                value={baseUrlInput}
                onChange={(e) => setBaseUrlInput(e.target.value)}
                placeholder="http://127.0.0.1:11434"
                aria-label="Local provider endpoint URL"
                className="flex-1 rounded-lg border px-3 py-1.5 text-xs bg-transparent"
                style={{ borderColor: "var(--border-subtle)" }}
              />
              <button
                type="button"
                disabled={status !== "connected" || !baseUrlInput.trim()}
                onClick={() =>
                  configureProvider(activeCfg.providerId, {
                    enabled: true,
                    baseUrl: baseUrlInput.trim(),
                    allowInsecureLocalHttp: true,
                  })
                }
                className="px-3.5 py-1.5 rounded-lg text-xs font-semibold"
                style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
              >
                Save endpoint
              </button>
            </div>
          ) : (
            /* Cloud credential form */
            <form onSubmit={saveCredentials} className="space-y-2.5">
              {selectedProvider === "bedrock" && (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <input
                    value={awsRegion}
                    onChange={(e) => setAwsRegion(e.target.value)}
                    placeholder="AWS Region (e.g. us-east-1)"
                    className="rounded-lg border px-3 py-1.5 text-xs bg-transparent"
                    style={{ borderColor: "var(--border-subtle)" }}
                  />
                  <input
                    type="password"
                    value={awsAccessKey}
                    onChange={(e) => setAwsAccessKey(e.target.value)}
                    placeholder="AWS Access Key ID"
                    className="rounded-lg border px-3 py-1.5 text-xs bg-transparent"
                    style={{ borderColor: "var(--border-subtle)" }}
                  />
                  <input
                    type="password"
                    value={awsSecretKey}
                    onChange={(e) => setAwsSecretKey(e.target.value)}
                    placeholder="AWS Secret Access Key"
                    className="rounded-lg border px-3 py-1.5 text-xs bg-transparent"
                    style={{ borderColor: "var(--border-subtle)" }}
                  />
                </div>
              )}

              {selectedProvider === "azure" && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <input
                    value={azureResource}
                    onChange={(e) => setAzureResource(e.target.value)}
                    placeholder="Azure Resource Name"
                    className="rounded-lg border px-3 py-1.5 text-xs bg-transparent"
                    style={{ borderColor: "var(--border-subtle)" }}
                  />
                  <input
                    value={azureDeployment}
                    onChange={(e) => setAzureDeployment(e.target.value)}
                    placeholder="Deployment Name"
                    className="rounded-lg border px-3 py-1.5 text-xs bg-transparent"
                    style={{ borderColor: "var(--border-subtle)" }}
                  />
                </div>
              )}

              {selectedProvider === "vertex" && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <input
                    value={vertexProject}
                    onChange={(e) => setVertexProject(e.target.value)}
                    placeholder="GCP Project ID"
                    className="rounded-lg border px-3 py-1.5 text-xs bg-transparent"
                    style={{ borderColor: "var(--border-subtle)" }}
                  />
                  <input
                    value={vertexRegion}
                    onChange={(e) => setVertexRegion(e.target.value)}
                    placeholder="Location (e.g. us-central1)"
                    className="rounded-lg border px-3 py-1.5 text-xs bg-transparent"
                    style={{ borderColor: "var(--border-subtle)" }}
                  />
                </div>
              )}

              <div className="flex flex-col sm:flex-row gap-2">
                {selectedProvider !== "bedrock" && (
                  <input
                    type="password"
                    value={apiKeyInput}
                    onChange={(e) => setApiKeyInput(e.target.value)}
                    placeholder={
                      selectedProvider === "vertex"
                        ? "Enter OAuth access token (stored in OS secure store)…"
                        : `Enter ${activeCfg.providerId} API key (stored in OS secure store)…`
                    }
                    aria-label={`${activeCfg.providerId} credential input`}
                    className="flex-1 rounded-lg border px-3 py-1.5 text-xs bg-transparent"
                    style={{ borderColor: "var(--border-subtle)" }}
                  />
                )}
                <button
                  type="submit"
                  disabled={status !== "connected" || (selectedProvider === "bedrock" ? !awsAccessKey || !awsSecretKey : !apiKeyInput.trim())}
                  className="px-3.5 py-1.5 rounded-lg text-xs font-semibold disabled:opacity-40"
                  style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
                >
                  {activeCfg.credentialConfigured ? "Replace credential" : "Save credential"}
                </button>
                {activeCfg.credentialConfigured && (
                  <button
                    type="button"
                    disabled={status !== "connected"}
                    onClick={() => removeProviderCredential(activeCfg.providerId)}
                    className="px-3 py-1.5 rounded-lg text-xs border hover:bg-[var(--bg-hover)]"
                    style={{ borderColor: "var(--border-subtle)", color: "var(--danger)" }}
                  >
                    Remove
                  </button>
                )}
              </div>
            </form>
          )}

          {/* Discovered Models */}
          {models.length > 0 && (
            <div className="pt-2 border-t space-y-2.5" style={{ borderColor: "var(--border-subtle)" }}>
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium">Discovered models ({models.length})</span>
                <div
                  className="flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  <SearchIcon size={12} style={{ color: "var(--text-muted)" }} />
                  <input
                    value={modelSearch}
                    onChange={(e) => setModelSearch(e.target.value)}
                    placeholder="Filter models…"
                    className="bg-transparent outline-none w-40"
                  />
                </div>
              </div>

              <div className="max-h-56 overflow-y-auto space-y-1.5 pr-1">
                {filteredModels.map((m) => {
                  const mid = m.modelId ?? m.id ?? "";
                  const caps = m.capabilities;
                  const isLive = caps?.realtimeLive?.support === "supported" || mid.toLowerCase().includes("live");
                  return (
                    <div
                      key={mid}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs"
                      style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--bg-elevated)" }}
                    >
                      <div className="min-w-0">
                        <div className="font-mono text-[11px] truncate">{mid}</div>
                        <div className="flex flex-wrap gap-1.5 mt-0.5 text-[10px]" style={{ color: "var(--text-muted)" }}>
                          {m.contextWindowTokens && <span>{Math.round(m.contextWindowTokens / 1000)}k ctx</span>}
                          {caps?.toolCalling?.support === "supported" && <span>Tools</span>}
                          {caps?.vision?.support === "supported" && <span>Vision</span>}
                          {isLive && <span style={{ color: "var(--accent)" }}>Live Audio</span>}
                          {caps?.embeddings?.support === "supported" && <span>Embeddings</span>}
                        </div>
                      </div>
                      <div className="flex gap-1.5">
                        <button
                          type="button"
                          onClick={() => setRoleBinding("primary", activeCfg.providerId, mid)}
                          className="px-2 py-1 rounded border text-[11px] hover:bg-[var(--bg-hover)]"
                          style={{ borderColor: "var(--border-subtle)" }}
                        >
                          Use primary
                        </button>
                        {isLive && (
                          <button
                            type="button"
                            onClick={() => setRoleBinding("voice", activeCfg.providerId, mid)}
                            className="px-2 py-1 rounded border text-[11px] hover:bg-[var(--bg-hover)]"
                            style={{ borderColor: "var(--accent)", color: "var(--accent)" }}
                          >
                            Use Live
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Model Roles Assignment */}
      <div
        className="rounded-xl border p-4 space-y-3"
        style={{ backgroundColor: "var(--bg-surface)", borderColor: "var(--border-subtle)" }}
      >
        <div>
          <h2 className="text-sm font-semibold">Model Roles</h2>
          <p className="text-xs" style={{ color: "var(--text-muted)" }}>
            Assign providers and models per capability role. Changes persist across restarts.
          </p>
        </div>

        <div className="space-y-2">
          {Object.keys(ROLE_LABELS).map((role) => {
            const draft = roleDrafts[role] ?? { providerId: activeProviderId, modelId: "" };
            const roleModels = discoveredModels[draft.providerId] ?? [];
            return (
              <div
                key={role}
                className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center rounded-lg border px-3 py-2 text-xs"
                style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--bg-elevated)" }}
              >
                <span className="sm:col-span-3 font-medium">{ROLE_LABELS[role]}</span>
                <select
                  value={draft.providerId}
                  onChange={(e) =>
                    setRoleDrafts((prev) => ({
                      ...prev,
                      [role]: { providerId: e.target.value, modelId: "" },
                    }))
                  }
                  aria-label={`${ROLE_LABELS[role]} provider`}
                  className="sm:col-span-3 rounded border px-2 py-1 bg-transparent"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  {providersList.map((p) => (
                    <option key={p.providerId} value={p.providerId}>
                      {p.providerId}
                    </option>
                  ))}
                </select>
                <div className="sm:col-span-4">
                  <input
                    list={`models-${role}`}
                    value={draft.modelId}
                    onChange={(e) =>
                      setRoleDrafts((prev) => ({
                        ...prev,
                        [role]: { ...draft, modelId: e.target.value },
                      }))
                    }
                    placeholder="Model ID (e.g. gemini-2.5-flash)"
                    aria-label={`${ROLE_LABELS[role]} model`}
                    className="w-full rounded border px-2 py-1 bg-transparent font-mono text-[11px]"
                    style={{ borderColor: "var(--border-subtle)" }}
                  />
                  {roleModels.length > 0 && (
                    <datalist id={`models-${role}`}>
                      {roleModels.map((m) => (
                        <option key={m.id} value={m.id} />
                      ))}
                    </datalist>
                  )}
                </div>
                <button
                  type="button"
                  disabled={status !== "connected"}
                  onClick={() => setRoleBinding(role, draft.providerId, draft.modelId)}
                  className="sm:col-span-2 px-2.5 py-1 rounded font-semibold text-[11px]"
                  style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
                >
                  Save
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

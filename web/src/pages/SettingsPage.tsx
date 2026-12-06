import { useState } from "react";
import { IntelligenceConfigPanel } from "../components/IntelligenceConfigPanel";
import { useRuntime } from "../context/RuntimeContext";
import { useSettings } from "../context/SettingsContext";
import { useTheme } from "../context/ThemeContext";
import { useOptionalDesktop } from "../desktop/DesktopContext";

type Group = "general" | "intelligence" | "voice" | "privacy" | "about";

export default function SettingsPage() {
  const { theme, setTheme } = useTheme();
  const { config, updateConfig } = useSettings();
  const { runtimeState, voiceState, sendCommand, status, emergencyStopActive, emergencyStop, resumeEmergencyStop, setRuntimePolicies } =
    useRuntime();
  const policyFlags = runtimeState?.policies as { allowNetwork?: boolean; allowAppLaunch?: boolean } | undefined;
  const allowNetwork = Boolean(policyFlags?.allowNetwork);
  const allowAppLaunch = Boolean(policyFlags?.allowAppLaunch);
  const desktop = useOptionalDesktop();
  const [group, setGroup] = useState<Group>("general");
  const [wsUrl, setWsUrl] = useState(config.url);

  const native = runtimeState?.native as { capabilities?: { nativeWorkerVerified?: boolean } } | undefined;

  return (
    <div className="h-full overflow-y-auto px-4 sm:px-6 py-6">
      <div className="max-w-3xl mx-auto space-y-6">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Settings</h1>
          <p className="text-xs mt-0.5" style={{ color: "var(--text-secondary)" }}>
            Appearance, intelligence providers, voice privacy, and runtime diagnostics.
          </p>
        </div>

        <div className="flex flex-wrap gap-1.5 border-b pb-2" style={{ borderColor: "var(--border-subtle)" }}>
          {(
            [
              ["general", "General"],
              ["intelligence", "Intelligence"],
              ["voice", "Voice"],
              ["privacy", "Privacy & Security"],
              ["about", "About & Diagnostics"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setGroup(id)}
              className="px-3 py-1.5 rounded-lg text-xs font-medium"
              style={{
                backgroundColor: group === id ? "var(--accent-soft)" : "transparent",
                color: group === id ? "var(--text-primary)" : "var(--text-secondary)",
              }}
            >
              {label}
            </button>
          ))}
        </div>

        {group === "general" && (
          <div
            className="rounded-xl border p-5 space-y-4"
            style={{ backgroundColor: "var(--bg-surface)", borderColor: "var(--border-subtle)" }}
          >
            <div className="flex items-center justify-between">
              <div>
                <div className="text-sm font-medium">Appearance</div>
                <div className="text-xs" style={{ color: "var(--text-muted)" }}>
                  Choose dark or light theme.
                </div>
              </div>
              <div className="flex gap-1.5">
                {(["dark", "light"] as const).map((t) => (
                  <button
                    key={t}
                    type="button"
                    onClick={() => setTheme(t)}
                    className="px-3 py-1 rounded-lg text-xs font-medium border capitalize"
                    style={{
                      borderColor: theme === t ? "var(--accent)" : "var(--border-subtle)",
                      backgroundColor: theme === t ? "var(--accent-soft)" : "transparent",
                    }}
                  >
                    {t}
                  </button>
                ))}
              </div>
            </div>

            <div className="pt-3 border-t space-y-2" style={{ borderColor: "var(--border-subtle)" }}>
              <label className="block text-xs font-medium">Local Bridge WebSocket URL</label>
              <div className="flex gap-2">
                <input
                  value={wsUrl}
                  onChange={(e) => setWsUrl(e.target.value)}
                  className="flex-1 rounded-lg border px-3 py-1.5 text-xs bg-transparent"
                  style={{ borderColor: "var(--border-subtle)" }}
                />
                <button
                  type="button"
                  onClick={() => updateConfig({ url: wsUrl.trim() })}
                  className="px-3 py-1.5 rounded-lg text-xs font-semibold"
                  style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
                >
                  Save
                </button>
              </div>
            </div>
          </div>
        )}

        {group === "intelligence" && <IntelligenceConfigPanel />}

        {group === "voice" && (
          <div
            className="rounded-xl border p-5 space-y-3 text-xs"
            style={{ backgroundColor: "var(--bg-surface)", borderColor: "var(--border-subtle)" }}
          >
            <div className="text-sm font-medium">Voice & Wake-Word Status</div>
            <p style={{ color: "var(--text-secondary)" }}>
              State: <strong>{String(voiceState?.state ?? "idle")}</strong> · Native Speech-to-Speech via Gemini Live SDK
            </p>
            <p style={{ color: "var(--text-muted)" }}>
              Wake-word (&quot;Hey AELVO&quot;) is disabled because no custom ONNX keyword model is bundled. Manual activation and global shortcuts remain available.
            </p>
          </div>
        )}

        {group === "privacy" && (
          <div
            className="rounded-xl border p-5 space-y-4 text-xs"
            style={{ backgroundColor: "var(--bg-surface)", borderColor: "var(--border-subtle)" }}
          >
            <div className="flex items-center justify-between">
              <div>
                <div className="text-sm font-medium">Emergency Stop</div>
                <div style={{ color: "var(--text-muted)" }}>
                  Immediately halts active runs, voice sessions, and background executions.
                </div>
              </div>
              {emergencyStopActive ? (
                <button
                  type="button"
                  onClick={resumeEmergencyStop}
                  className="px-3 py-1.5 rounded-lg font-semibold border"
                  style={{ borderColor: "var(--border-strong)" }}
                >
                  Resume operations
                </button>
              ) : (
                <button
                  type="button"
                  onClick={emergencyStop}
                  className="px-3 py-1.5 rounded-lg font-semibold"
                  style={{ backgroundColor: "var(--danger)", color: "#fff" }}
                >
                  Activate Emergency Stop
                </button>
              )}
            </div>

            <div className="pt-3 border-t flex items-center justify-between" style={{ borderColor: "var(--border-subtle)" }}>
              <div>
                <div className="text-sm font-medium">Microphone Privacy Gate</div>
                <div style={{ color: "var(--text-muted)" }}>
                  Explicitly allow or revoke microphone capture for native voice.
                </div>
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => sendCommand("voice.privacy", { microphoneAllowed: true })}
                  className="px-2.5 py-1 rounded border hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  Allow
                </button>
                <button
                  type="button"
                  onClick={() => sendCommand("voice.privacy", { microphoneAllowed: false })}
                  className="px-2.5 py-1 rounded border hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  Revoke
                </button>
              </div>
            </div>

            <div className="pt-3 border-t flex items-center justify-between" style={{ borderColor: "var(--border-subtle)" }}>
              <div>
                <div className="text-sm font-medium">Web Search &amp; Isolated Browser</div>
                <div style={{ color: "var(--text-muted)" }}>
                  Allow web search, URL retrieval, and isolated browser automation (still governed by URL/SSRF rules and approvals).
                </div>
              </div>
              <button
                type="button"
                disabled={status !== "connected"}
                onClick={() => setRuntimePolicies({ allowNetwork: !allowNetwork })}
                className="px-3 py-1.5 rounded-lg border font-medium hover:bg-[var(--bg-hover)]"
                style={{
                  borderColor: allowNetwork ? "var(--success)" : "var(--border-subtle)",
                  color: allowNetwork ? "var(--success)" : "var(--text-secondary)",
                }}
              >
                {allowNetwork ? "Enabled" : "Disabled"}
              </button>
            </div>

            <div className="pt-3 border-t flex items-center justify-between" style={{ borderColor: "var(--border-subtle)" }}>
              <div>
                <div className="text-sm font-medium">Direct Application Launching</div>
                <div style={{ color: "var(--text-muted)" }}>
                  Allow launching discovered desktop applications (e.g. Calculator, Chrome) without per-launch approval prompts.
                </div>
              </div>
              <button
                type="button"
                disabled={status !== "connected"}
                onClick={() => setRuntimePolicies({ allowAppLaunch: !allowAppLaunch })}
                className="px-3 py-1.5 rounded-lg border font-medium hover:bg-[var(--bg-hover)]"
                style={{
                  borderColor: allowAppLaunch ? "var(--success)" : "var(--border-subtle)",
                  color: allowAppLaunch ? "var(--success)" : "var(--text-secondary)",
                }}
              >
                {allowAppLaunch ? "Allowed" : "Ask each time"}
              </button>
            </div>
          </div>
        )}

        {group === "about" && (
          <div
            className="rounded-xl border p-5 space-y-3 text-xs"
            style={{ backgroundColor: "var(--bg-surface)", borderColor: "var(--border-subtle)" }}
          >
            <div className="text-sm font-medium">AELVO v3.0.0 (Windows Internal Alpha)</div>
            <div style={{ color: "var(--text-secondary)" }}>
              Native worker: {native?.capabilities?.nativeWorkerVerified ? "Verified" : "Unavailable"} · Desktop shell:{" "}
              {desktop?.mode === "desktop" ? desktop.status?.state ?? "active" : "Browser mode"}
            </div>
            {desktop?.mode === "desktop" && (
              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => void desktop.restart()}
                  className="px-3 py-1.5 rounded-lg border hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  Restart runtime
                </button>
                <button
                  type="button"
                  onClick={() => void desktop.openDataDir()}
                  className="px-3 py-1.5 rounded-lg border hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  Open data folder
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

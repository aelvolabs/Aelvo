import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useRuntime } from "../context/RuntimeContext";
import { MicIcon, MicOffIcon, RefreshIcon, StopIcon } from "../components/Icons";

const STATE_LABELS: Record<string, string> = {
  idle: "Ready to listen",
  disabled: "Voice standby off",
  connecting: "Connecting to live voice…",
  listening: "Listening",
  user_speaking: "Listening to you",
  model_responding: "AELVO is speaking",
  tool_executing: "Running requested action",
  interrupted: "Interrupted",
  error: "Voice unavailable",
  failed: "Voice session failed",
  unavailable: "Voice unavailable",
};

export default function VoicePage() {
  const navigate = useNavigate();
  const {
    status,
    readiness,
    providersList,
    providerRoles,
    discoveredModels,
    voiceState,
    voiceDevices,
    voiceError,
    clearVoiceError,
    sendCommand,
    setRoleBinding,
    discoverModels,
    ensureNativeWorker,
    turns,
  } = useRuntime();

  const [selectedInput, setSelectedInput] = useState("");
  const [selectedOutput, setSelectedOutput] = useState("");
  const [showTranscript, setShowTranscript] = useState(true);
  const [liveModelInput, setLiveModelInput] = useState("");

  const voiceRole = providerRoles.voice;
  const liveProviderId = voiceRole?.providerId ?? "google";
  const liveProviderSummary = providersList.find((p) => p.providerId === liveProviderId);
  const configuredLiveModel = voiceRole?.modelId ?? readiness?.voice.liveModelId ?? "";

  useEffect(() => {
    setLiveModelInput(configuredLiveModel);
  }, [configuredLiveModel]);

  useEffect(() => {
    if (status === "connected") {
      sendCommand("voice.state");
      ensureNativeWorker();
      sendCommand("voice.devices");
    }
  }, [status, sendCommand, ensureNativeWorker]);

  const liveModels = useMemo(() => {
    const all = discoveredModels[liveProviderId] ?? [];
    return all.filter((m) => {
      const mid = m.modelId ?? m.id ?? "";
      return m.capabilities?.realtimeLive?.support === "supported" || mid.toLowerCase().includes("live");
    });
  }, [discoveredModels, liveProviderId]);

  const rawState = typeof voiceState?.state === "string" ? voiceState.state : "idle";
  const muted = Boolean(voiceState?.muted);
  const wakeWordAvailable = Boolean(voiceState?.wakeWordAvailable);
  const nativeReady = readiness?.nativeWorker.ready ?? false;
  const nativeBinaryAvailable = readiness?.nativeWorker.binaryAvailable ?? false;
  const credOk = liveProviderSummary?.credentialConfigured ?? false;

  const liveInputTranscript = typeof voiceState?.inputTranscript === "string" ? voiceState.inputTranscript.trim() : "";
  const liveOutputTranscript = typeof voiceState?.outputTranscript === "string" ? voiceState.outputTranscript.trim() : "";

  const active =
    rawState === "connecting" ||
    rawState === "listening" ||
    rawState === "user_speaking" ||
    rawState === "model_responding" ||
    rawState === "tool_executing";

  const canStart =
    status === "connected" &&
    Boolean(liveModelInput.trim()) &&
    credOk &&
    nativeBinaryAvailable;

  const inputs = voiceDevices?.inputs ?? [];
  const outputs = voiceDevices?.outputs ?? [];

  // Only actual spoken conversation turns belong in the voice transcript — NEVER system/bridge errors.
  const spokenTurns = useMemo(
    () => turns.filter((t) => t.role === "user" || t.role === "assistant"),
    [turns],
  );

  const startVoice = () => {
    clearVoiceError();
    if (!canStart) return;
    sendCommand("voice.start", {
      mode: "manual",
      model: liveModelInput.trim(),
      enableNativeAudio: true,
      ...(selectedInput ? { inputDeviceName: selectedInput } : {}),
      ...(selectedOutput ? { outputDeviceName: selectedOutput } : {}),
    });
  };

  return (
    <div className="h-full overflow-y-auto px-4 sm:px-6 py-8">
      <div className="max-w-2xl mx-auto flex flex-col items-center space-y-6">
        <div className="text-center space-y-1">
          <h1 className="text-xl font-semibold tracking-tight">Voice Conversation</h1>
          <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
            Native speech-to-speech session via AELVO audio engine. Microphone starts only when you press Start.
          </p>
        </div>

        {/* Readiness & Configuration Summary */}
        <div
          className="w-full rounded-xl border p-4 space-y-3 text-xs"
          style={{ backgroundColor: "var(--bg-surface)", borderColor: "var(--border-subtle)" }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <span style={{ color: "var(--text-muted)" }}>Native audio worker: </span>
              <strong style={{ color: nativeReady ? "var(--success)" : "var(--warning)" }}>
                {nativeReady
                  ? "Ready"
                  : nativeBinaryAvailable
                    ? `Initializing (${readiness?.nativeWorker.state ?? "not_started"})`
                    : "Binary unavailable"}
              </strong>
              {" · "}
              <span style={{ color: "var(--text-muted)" }}>Provider ({liveProviderId}): </span>
              <strong style={{ color: credOk ? "var(--success)" : "var(--warning)" }}>
                {credOk ? "Authenticated" : "Credential missing"}
              </strong>
            </div>

            <div className="flex gap-2">
              {!nativeReady && (
                <button
                  type="button"
                  onClick={ensureNativeWorker}
                  className="px-2.5 py-1 rounded border hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  Initialize worker
                </button>
              )}
              {!credOk && (
                <button
                  type="button"
                  onClick={() => navigate("/settings")}
                  className="px-2.5 py-1 rounded border font-medium"
                  style={{ borderColor: "var(--accent)", color: "var(--accent)" }}
                >
                  Configure provider
                </button>
              )}
            </div>
          </div>

          <div className="flex flex-col sm:flex-row gap-2 items-stretch sm:items-center pt-1 border-t" style={{ borderColor: "var(--border-subtle)" }}>
            <input
              list="voice-live-models"
              value={liveModelInput}
              onChange={(e) => setLiveModelInput(e.target.value)}
              placeholder="Select or enter native Live model ID…"
              aria-label="Native Live model"
              className="flex-1 rounded-lg border px-2.5 py-1.5 bg-transparent font-mono text-[11px]"
              style={{ borderColor: "var(--border-subtle)" }}
            />
            {liveModels.length > 0 && (
              <datalist id="voice-live-models">
                {liveModels.map((m) => {
                  const mid = m.modelId ?? m.id ?? "";
                  return <option key={mid} value={mid} />;
                })}
              </datalist>
            )}
            <button
              type="button"
              disabled={status !== "connected"}
              onClick={() => discoverModels(liveProviderId)}
              className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg border hover:bg-[var(--bg-hover)]"
              style={{ borderColor: "var(--border-subtle)" }}
            >
              <RefreshIcon size={12} />
              <span>Discover Live models</span>
            </button>
            <button
              type="button"
              disabled={status !== "connected" || !liveModelInput.trim()}
              onClick={() => setRoleBinding("voice", liveProviderId, liveModelInput.trim())}
              className="px-3 py-1.5 rounded-lg font-semibold disabled:opacity-40"
              style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
            >
              Save Live model
            </button>
          </div>
        </div>

        {/* Dedicated Inline Voice Error Banner (never injected into spoken transcript) */}
        {voiceError && (
          <div
            role="alert"
            className="w-full rounded-xl border px-4 py-3 text-xs flex items-center justify-between gap-3"
            style={{
              backgroundColor: "rgba(244,63,94,0.08)",
              borderColor: "rgba(244,63,94,0.3)",
              color: "var(--danger)",
            }}
          >
            <span>{voiceError}</span>
            <button type="button" onClick={clearVoiceError} className="underline shrink-0">
              Dismiss
            </button>
          </div>
        )}

        {/* Calm State Ring */}
        <div className="relative flex flex-col items-center justify-center py-4">
          <div
            className={`w-36 h-36 rounded-full border-2 flex items-center justify-center transition-colors ${
              active ? "aelvo-voice-ring" : ""
            }`}
            style={{
              borderColor: active ? "var(--accent)" : "var(--border-strong)",
              backgroundColor: active ? "var(--accent-soft)" : "var(--bg-surface)",
            }}
          >
            {muted ? (
              <MicOffIcon size={34} style={{ color: "var(--text-muted)" }} />
            ) : (
              <MicIcon size={34} style={{ color: active ? "var(--accent)" : "var(--text-secondary)" }} />
            )}
          </div>
          <p className="mt-4 text-sm font-medium">{STATE_LABELS[rawState] ?? rawState}</p>
          <p className="mt-1 text-xs" style={{ color: "var(--text-muted)" }}>
            {wakeWordAvailable
              ? "Wake-word standby available"
              : "Wake-word ('Hey AELVO') disabled — manual activation & hotkeys active"}
          </p>
        </div>

        {/* Primary Controls */}
        <div className="flex flex-wrap items-center justify-center gap-2.5">
          {!active ? (
            <button
              type="button"
              disabled={!canStart}
              onClick={startVoice}
              title={!canStart ? "Configure a Live model, credential, and native worker first" : "Start voice"}
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl text-sm font-semibold disabled:opacity-40"
              style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
            >
              <MicIcon size={16} />
              <span>Start voice</span>
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={() => sendCommand("voice.mute", { muted: !muted })}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-medium border hover:bg-[var(--bg-hover)]"
                style={{ borderColor: "var(--border-strong)" }}
              >
                {muted ? <MicIcon size={14} /> : <MicOffIcon size={14} />}
                <span>{muted ? "Unmute" : "Mute"}</span>
              </button>
              <button
                type="button"
                onClick={() => sendCommand("voice.interrupt", { reason: "user_ui" })}
                className="px-4 py-2 rounded-xl text-xs font-medium border hover:bg-[var(--bg-hover)]"
                style={{ borderColor: "var(--border-strong)" }}
              >
                Interrupt
              </button>
              <button
                type="button"
                onClick={() => sendCommand("voice.stop", { reason: "user_ui" })}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold"
                style={{ backgroundColor: "var(--danger)", color: "#fff" }}
              >
                <StopIcon size={13} />
                <span>End session</span>
              </button>
            </>
          )}
        </div>

        {/* Audio Device Selection */}
        <div
          className="w-full rounded-xl border p-4 grid grid-cols-1 sm:grid-cols-2 gap-3"
          style={{ backgroundColor: "var(--bg-surface)", borderColor: "var(--border-subtle)" }}
        >
          <label className="block space-y-1 text-xs">
            <span style={{ color: "var(--text-secondary)" }}>Microphone</span>
            <select
              value={selectedInput}
              onChange={(e) => setSelectedInput(e.target.value)}
              className="w-full rounded-lg border px-2.5 py-1.5 text-xs outline-none"
              style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
            >
              <option value="">System default input</option>
              {inputs.map((d, i) => (
                <option key={i} value={String(d.name ?? "")}>
                  {String(d.name ?? `Input ${i + 1}`)}
                </option>
              ))}
            </select>
          </label>

          <label className="block space-y-1 text-xs">
            <span style={{ color: "var(--text-secondary)" }}>Speaker</span>
            <select
              value={selectedOutput}
              onChange={(e) => setSelectedOutput(e.target.value)}
              className="w-full rounded-lg border px-2.5 py-1.5 text-xs outline-none"
              style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
            >
              <option value="">System default output</option>
              {outputs.map((d, i) => (
                <option key={i} value={String(d.name ?? "")}>
                  {String(d.name ?? `Output ${i + 1}`)}
                </option>
              ))}
            </select>
          </label>
        </div>

        {/* Spoken Transcript */}
        <div className="w-full space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span style={{ color: "var(--text-secondary)" }}>Recent spoken transcript</span>
            <button
              type="button"
              onClick={() => setShowTranscript((v) => !v)}
              className="hover:underline"
              style={{ color: "var(--text-muted)" }}
            >
              {showTranscript ? "Hide" : "Show"}
            </button>
          </div>
          {showTranscript && (
            <div
              className="rounded-xl border p-3.5 max-h-48 overflow-y-auto space-y-2 text-xs"
              style={{ backgroundColor: "var(--bg-surface)", borderColor: "var(--border-subtle)" }}
            >
              {spokenTurns.length === 0 && !liveInputTranscript && !liveOutputTranscript ? (
                <p style={{ color: "var(--text-muted)" }}>No spoken transcript yet.</p>
              ) : (
                <>
                  {spokenTurns.slice(-8).map((t) => (
                    <div key={t.id}>
                      <span className="font-semibold mr-2" style={{ color: t.role === "user" ? "var(--accent)" : "var(--text-primary)" }}>
                        {t.role === "user" ? "You:" : "AELVO:"}
                      </span>
                      <span style={{ color: "var(--text-secondary)" }}>{t.text}</span>
                    </div>
                  ))}
                  {liveInputTranscript && (
                    <div>
                      <span className="font-semibold mr-2" style={{ color: "var(--accent)" }}>You (live):</span>
                      <span style={{ color: "var(--text-secondary)" }}>{liveInputTranscript}</span>
                    </div>
                  )}
                  {liveOutputTranscript && (
                    <div>
                      <span className="font-semibold mr-2" style={{ color: "var(--text-primary)" }}>AELVO (live):</span>
                      <span style={{ color: "var(--text-secondary)" }}>{liveOutputTranscript}</span>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

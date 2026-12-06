import { useEffect, useState } from "react";
import { useRuntime } from "../context/RuntimeContext";
import { MicIcon, MicOffIcon, StopIcon } from "../components/Icons";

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
  unavailable: "Voice unavailable",
};

export default function VoicePage() {
  const { status, voiceState, voiceDevices, sendCommand, turns } = useRuntime();
  const [selectedInput, setSelectedInput] = useState("");
  const [selectedOutput, setSelectedOutput] = useState("");
  const [showTranscript, setShowTranscript] = useState(true);

  useEffect(() => {
    if (status === "connected") {
      sendCommand("voice.state");
      sendCommand("voice.devices");
    }
  }, [status, sendCommand]);

  const rawState = typeof voiceState?.state === "string" ? voiceState.state : "idle";
  const muted = Boolean(voiceState?.muted);
  const wakeWordAvailable = Boolean(voiceState?.wakeWordAvailable);
  const active =
    rawState === "connecting" ||
    rawState === "listening" ||
    rawState === "user_speaking" ||
    rawState === "model_responding" ||
    rawState === "tool_executing";

  const inputs = voiceDevices?.inputs ?? [];
  const outputs = voiceDevices?.outputs ?? [];

  const startVoice = () => {
    sendCommand("voice.start", {
      mode: "manual",
      enableNativeAudio: true,
      ...(selectedInput ? { inputDeviceName: selectedInput } : {}),
      ...(selectedOutput ? { outputDeviceName: selectedOutput } : {}),
    });
  };

  return (
    <div className="h-full overflow-y-auto px-4 sm:px-6 py-8">
      <div className="max-w-2xl mx-auto flex flex-col items-center space-y-8">
        <div className="text-center space-y-1">
          <h1 className="text-xl font-semibold tracking-tight">Voice Conversation</h1>
          <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
            Native speech-to-speech session via AELVO audio engine. Microphone starts only when you press Start.
          </p>
        </div>

        {/* Calm State Ring */}
        <div className="relative flex flex-col items-center justify-center py-6">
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
              disabled={status !== "connected"}
              onClick={startVoice}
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

        {/* Optional Transcript */}
        <div className="w-full space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span style={{ color: "var(--text-secondary)" }}>Recent transcript</span>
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
              {turns.length === 0 ? (
                <p style={{ color: "var(--text-muted)" }}>No voice or text transcript yet.</p>
              ) : (
                turns.slice(-8).map((t) => (
                  <div key={t.id}>
                    <span className="font-semibold mr-2" style={{ color: t.role === "user" ? "var(--accent)" : "var(--text-primary)" }}>
                      {t.role === "user" ? "You:" : "AELVO:"}
                    </span>
                    <span style={{ color: "var(--text-secondary)" }}>{t.text}</span>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

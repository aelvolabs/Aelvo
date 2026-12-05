import { useMemo, useState } from "react";
import type { ConnectionStatus, UIEvent } from "../types";

interface VoiceDeviceEntry {
  name: string;
  isDefaultInput?: boolean;
  isDefaultOutput?: boolean;
}

interface VoicePanelProps {
  events: UIEvent[];
  connectionStatus: ConnectionStatus;
  sendCommand: (type: string, payload?: Record<string, unknown>) => boolean;
}

export function VoicePanel({ events, connectionStatus, sendCommand }: VoicePanelProps) {
  const [selectedInput, setSelectedInput] = useState<string>("");
  const [selectedOutput, setSelectedOutput] = useState<string>("");
  const [selectedModel, setSelectedModel] = useState<string>("");

  const latestVoice = useMemo(() => {
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]?.type === "voice_state") {
        return events[i]!.data;
      }
    }
    return null;
  }, [events]);

  const latestDevices = useMemo(() => {
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]?.type === "voice_devices") {
        return events[i]!.data;
      }
    }
    return null;
  }, [events]);

  const voiceState = typeof latestVoice?.state === "string" ? latestVoice.state : "disabled";
  const muted = latestVoice?.muted === true;
  const wakeWord = (latestVoice?.wakeWord as Record<string, unknown> | undefined) ?? {};
  const wakeEnabled = wakeWord.enabled === true;
  const inputTranscript = typeof latestVoice?.inputTranscript === "string" ? latestVoice.inputTranscript : "";
  const outputTranscript = typeof latestVoice?.outputTranscript === "string" ? latestVoice.outputTranscript : "";
  const activeTool = typeof latestVoice?.activeToolName === "string" ? latestVoice.activeToolName : "";
  const pendingApprovalId =
    typeof latestVoice?.pendingApprovalId === "string" ? latestVoice.pendingApprovalId : "";

  const inputs = Array.isArray(latestDevices?.inputs) ? (latestDevices.inputs as VoiceDeviceEntry[]) : [];
  const outputs = Array.isArray(latestDevices?.outputs) ? (latestDevices.outputs as VoiceDeviceEntry[]) : [];
  const isActive =
    voiceState !== "disabled" && voiceState !== "standby" && voiceState !== "failed" && voiceState !== "closing";
  const connected = connectionStatus === "connected";

  return (
    <section
      aria-label="Voice Assistant Controls"
      className="border-b border-slate-800 bg-slate-950/90 px-4 py-3 text-xs text-slate-200"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="font-semibold uppercase tracking-wider text-slate-400">Voice</span>
          <span
            data-testid="voice-state-badge"
            className="rounded bg-slate-800 px-2 py-0.5 font-mono text-slate-100"
          >
            {voiceState}
          </span>
          {wakeEnabled && (
            <span className="rounded bg-emerald-950 px-2 py-0.5 text-emerald-300">
              Wake-word: {String(wakeWord.phrase ?? "Hey AELVO")}
            </span>
          )}
          {activeTool && (
            <span className="rounded bg-blue-950 px-2 py-0.5 text-blue-300">Tool: {activeTool}</span>
          )}
          {pendingApprovalId && (
            <span className="rounded bg-amber-950 px-2 py-0.5 text-amber-300">
              Approval: {pendingApprovalId}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={!connected || isActive}
            onClick={() =>
              sendCommand("voice.start", {
                mode: "manual",
                ...(selectedModel ? { model: selectedModel } : {}),
                ...(selectedInput ? { inputDeviceName: selectedInput } : {}),
                ...(selectedOutput ? { outputDeviceName: selectedOutput } : {}),
              })
            }
            className="rounded bg-emerald-700 px-2.5 py-1 font-medium text-white disabled:opacity-40"
          >
            Start
          </button>
          <button
            type="button"
            disabled={!connected}
            onMouseDown={() =>
              sendCommand("voice.start", {
                mode: "push_to_talk",
                ...(selectedModel ? { model: selectedModel } : {}),
                ...(selectedInput ? { inputDeviceName: selectedInput } : {}),
                ...(selectedOutput ? { outputDeviceName: selectedOutput } : {}),
              })
            }
            onMouseUp={() => sendCommand("voice.stop", { reason: "ptt_release" })}
            className="rounded bg-indigo-700 px-2.5 py-1 font-medium text-white disabled:opacity-40"
          >
            Push-to-Talk
          </button>
          <button
            type="button"
            disabled={!connected || !isActive}
            onClick={() => sendCommand("voice.stop", { reason: "user_stop" })}
            className="rounded bg-rose-700 px-2.5 py-1 font-medium text-white disabled:opacity-40"
          >
            Stop
          </button>
          <button
            type="button"
            disabled={!connected || !isActive}
            onClick={() => sendCommand("voice.mute", { muted: !muted })}
            className="rounded bg-slate-700 px-2.5 py-1 font-medium text-white disabled:opacity-40"
          >
            {muted ? "Unmute" : "Mute"}
          </button>
          <button
            type="button"
            disabled={!connected || !isActive}
            onClick={() => sendCommand("voice.interrupt", { reason: "ui_interrupt" })}
            className="rounded bg-amber-700 px-2.5 py-1 font-medium text-white disabled:opacity-40"
          >
            Interrupt
          </button>
          <button
            type="button"
            disabled={!connected}
            onClick={() => sendCommand("voice.wake_word", { enabled: !wakeEnabled })}
            className="rounded bg-slate-800 px-2.5 py-1 text-slate-200 disabled:opacity-40"
          >
            {wakeEnabled ? "Disable Wake-Word" : "Enable Wake-Word"}
          </button>
          <button
            type="button"
            disabled={!connected}
            onClick={() => sendCommand("voice.devices")}
            className="rounded bg-slate-800 px-2 py-1 text-slate-300 disabled:opacity-40"
          >
            Devices
          </button>
        </div>
      </div>

      {(inputs.length > 0 || outputs.length > 0 || inputTranscript || outputTranscript) && (
        <div className="mt-2 grid gap-2 md:grid-cols-2">
          {(inputs.length > 0 || outputs.length > 0) && (
            <div className="flex flex-wrap gap-2">
              <select
                aria-label="Microphone"
                value={selectedInput}
                onChange={(e) => setSelectedInput(e.target.value)}
                className="rounded bg-slate-900 px-2 py-1 text-slate-200"
              >
                <option value="">Default Microphone</option>
                {inputs.map((d) => (
                  <option key={d.name} value={d.name}>
                    {d.name}
                  </option>
                ))}
              </select>
              <select
                aria-label="Speaker"
                value={selectedOutput}
                onChange={(e) => setSelectedOutput(e.target.value)}
                className="rounded bg-slate-900 px-2 py-1 text-slate-200"
              >
                <option value="">Default Speaker</option>
                {outputs.map((d) => (
                  <option key={d.name} value={d.name}>
                    {d.name}
                  </option>
                ))}
              </select>
              <input
                aria-label="Live Model"
                placeholder="Live model (optional)"
                value={selectedModel}
                onChange={(e) => setSelectedModel(e.target.value)}
                className="rounded bg-slate-900 px-2 py-1 text-slate-200"
              />
            </div>
          )}
          {(inputTranscript || outputTranscript) && (
            <div className="space-y-0.5 text-slate-300">
              {inputTranscript && (
                <div>
                  <span className="text-slate-500">You: </span>
                  {inputTranscript}
                </div>
              )}
              {outputTranscript && (
                <div>
                  <span className="text-slate-500">AELVO: </span>
                  {outputTranscript}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

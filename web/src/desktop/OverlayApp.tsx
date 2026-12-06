import { useEffect, useState } from "react";
import { useWebSocket } from "../hooks/useWebSocket";
import { useDesktop } from "./DesktopContext";
import { desktopInvoke } from "./tauri";

/**
 * Compact assistant overlay. It reuses the same runtime connection and bridge
 * commands as the main window; it is not a second runtime and it never listens
 * for global keyboard input.
 */
export default function OverlayApp() {
  const desktop = useDesktop();
  const { status, lastEvent, sendCommand } = useWebSocket();
  const [voiceState, setVoiceState] = useState("unavailable");
  const [pendingApprovals, setPendingApprovals] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (status !== "connected") return;
    sendCommand("voice.state");
    sendCommand("state.get");
  }, [status, sendCommand]);

  useEffect(() => {
    if (!lastEvent) return;
    if (lastEvent.type === "voice_state") {
      const state = (lastEvent.data as Record<string, unknown>).state;
      setVoiceState(typeof state === "string" ? state : "unknown");
    }
    if (lastEvent.type === "runtime_state") {
      const runtime = (lastEvent.data as Record<string, unknown>).runtime as
        | Record<string, unknown>
        | undefined;
      const approvals = runtime?.["approvals"];
      setPendingApprovals(Array.isArray(approvals) ? approvals.length : 0);
    }
  }, [lastEvent]);

  const run = (type: string, reason: string) => {
    if (!sendCommand(type, { reason })) {
      setNotice("Runtime is not connected.");
      return;
    }
    setNotice(null);
  };

  const ready = desktop.status?.state === "running" && status === "connected";

  return (
    <div className="h-screen w-screen overflow-hidden rounded-2xl border border-white/10 bg-[#1b120d]/95 text-white shadow-2xl flex flex-col">
      <header
        data-tauri-drag-region
        className="flex items-center gap-2 px-3 py-2 border-b border-white/10 select-none cursor-grab"
      >
        <span
          className={`w-2 h-2 rounded-full ${
            ready ? "bg-emerald-400" : status === "connecting" ? "bg-amber-400 animate-pulse" : "bg-rose-400"
          }`}
        />
        <span className="text-[11px] font-bold tracking-wide">AELVO</span>
        <span className="text-[10px] text-white/60 ml-auto">
          {desktop.status?.state ?? "browser"}
        </span>
        <button
          className="text-[11px] text-white/60 hover:text-white"
          onClick={() => void desktopInvoke<void>("hide_overlay")}
          title="Hide overlay"
        >
          ✕
        </button>
      </header>

      <div className="flex-1 px-3 py-2 text-[11px] space-y-1.5 overflow-y-auto">
        <div className="flex items-center justify-between">
          <span className="text-white/50">Bridge</span>
          <span>{status}</span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-white/50">Voice</span>
          <span>{voiceState}</span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-white/50">Approvals</span>
          <span className={pendingApprovals > 0 ? "text-amber-300" : ""}>{pendingApprovals}</span>
        </div>
        {!ready && (
          <p className="text-[10px] text-amber-200/90 leading-snug">
            {desktop.error ?? "Waiting for the desktop runtime to become ready."}
          </p>
        )}
        {notice && <p className="text-[10px] text-rose-300">{notice}</p>}
      </div>

      <div className="flex gap-1.5 px-3 pb-3">
        <button
          className="flex-1 rounded-lg bg-white/10 hover:bg-white/15 py-1.5 text-[11px] font-semibold disabled:opacity-40"
          disabled={!ready}
          onClick={() => run("voice.stop", "overlay")}
        >
          Stop voice
        </button>
        <button
          className="rounded-lg bg-rose-500/80 hover:bg-rose-500 py-1.5 px-2.5 text-[11px] font-semibold disabled:opacity-40"
          disabled={!ready}
          onClick={() => run("emergency.stop", "overlay")}
        >
          Stop
        </button>
      </div>
    </div>
  );
}

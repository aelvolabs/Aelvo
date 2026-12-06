import { useRuntime } from "../context/RuntimeContext";
import { AelvoMark, ExpandIcon, ShieldAlertIcon, StopIcon, XIcon } from "../components/Icons";
import { useOptionalDesktop } from "./DesktopContext";
import { desktopInvoke } from "./tauri";

export default function OverlayApp() {
  const desktop = useOptionalDesktop();
  const { status, voiceState, pendingApprovals, turns, sendCommand, emergencyStop } = useRuntime();

  const stateLabel = typeof voiceState?.state === "string" ? voiceState.state : "idle";
  const lastTurn = turns[turns.length - 1];
  const ready = desktop?.status?.state === "running" && status === "connected";

  return (
    <div
      className="h-screen w-screen overflow-hidden rounded-2xl border flex flex-col select-none"
      style={{
        backgroundColor: "var(--bg-surface)",
        borderColor: "var(--border-strong)",
        color: "var(--text-primary)",
      }}
    >
      <header
        data-tauri-drag-region
        className="h-10 flex items-center gap-2 px-3 border-b cursor-grab"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        <AelvoMark size={15} />
        <span className="text-xs font-semibold tracking-tight">AELVO</span>
        <span
          className="w-1.5 h-1.5 rounded-full ml-1"
          style={{ backgroundColor: ready ? "var(--success)" : "var(--warning)" }}
          title={ready ? "Connected" : status}
        />
        <span className="ml-auto text-[11px] capitalize" style={{ color: "var(--text-muted)" }}>
          {stateLabel}
        </span>
        <button
          type="button"
          onClick={() => void desktopInvoke<void>("show_main")}
          title="Open main window"
          aria-label="Open main window"
          className="p-1 rounded hover:bg-[var(--bg-hover)]"
          style={{ color: "var(--text-secondary)" }}
        >
          <ExpandIcon size={12} />
        </button>
        <button
          type="button"
          onClick={() => void desktopInvoke<void>("hide_overlay")}
          title="Hide overlay"
          aria-label="Hide overlay"
          className="p-1 rounded hover:bg-[var(--bg-hover)]"
          style={{ color: "var(--text-secondary)" }}
        >
          <XIcon size={13} />
        </button>
      </header>

      <div className="flex-1 px-3.5 py-2.5 flex flex-col justify-between gap-2 min-h-0">
        <div className="text-xs leading-relaxed line-clamp-3" style={{ color: "var(--text-secondary)" }}>
          {pendingApprovals.length > 0
            ? `${pendingApprovals.length} pending approval${pendingApprovals.length === 1 ? "" : "s"} waiting in main window.`
            : lastTurn
              ? lastTurn.text
              : "Assistant ready. Use main window or voice shortcut to begin."}
        </div>

        <div className="flex items-center gap-2 pt-1">
          <button
            type="button"
            onClick={() => sendCommand("voice.stop", { reason: "overlay" })}
            className="flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[11px] font-medium border hover:bg-[var(--bg-hover)]"
            style={{ borderColor: "var(--border-subtle)" }}
          >
            <StopIcon size={11} />
            <span>Stop voice</span>
          </button>
          <button
            type="button"
            onClick={emergencyStop}
            className="flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[11px] font-semibold"
            style={{ backgroundColor: "rgba(244,63,94,0.16)", color: "var(--danger)" }}
          >
            <ShieldAlertIcon size={12} />
            <span>Emergency stop</span>
          </button>
        </div>
      </div>
    </div>
  );
}

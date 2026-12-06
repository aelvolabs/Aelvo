import { useEffect, useState } from "react";
import { useDesktop } from "../desktop/DesktopContext";

function StateBadge({ state }: { state: string }) {
  const styles: Record<string, string> = {
    running: "bg-emerald-50 text-emerald-700 border-emerald-200",
    starting: "bg-amber-50 text-amber-700 border-amber-200",
    stopped: "bg-slate-50 text-slate-600 border-slate-200",
    failed: "bg-rose-50 text-rose-700 border-rose-200",
  };
  return (
    <span className={`chip !py-0.5 !px-2 text-[11px] border ${styles[state] ?? styles.stopped}`}>
      {state}
    </span>
  );
}

export default function DesktopPage() {
  const desktop = useDesktop();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (desktop.mode !== "desktop") return;
    void desktop.refreshLog();
  }, [desktop.mode]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } finally {
      setBusy(false);
    }
  };

  if (desktop.mode === "browser") {
    return (
      <div className="flex-1 overflow-y-auto px-6 py-8">
        <div className="panel max-w-3xl">
          <h2 className="text-xl font-extrabold text-ink">Desktop shell</h2>
          <p className="text-sm text-ink-muted mt-2 leading-relaxed">
            This page is running in a browser. The desktop shell owns the TypeScript runtime,
            starts it on an ephemeral loopback port, and hands the per-launch bridge token to
            the WebView over IPC — never through a URL.
          </p>
          <p className="text-sm text-ink-muted mt-3 leading-relaxed">
            Launch the packaged AELVO desktop application to use lifecycle controls, the tray,
            and hidden background operation. Browser use still requires{" "}
            <code className="font-mono text-brand-deep">aelvo serve</code> and a bridge token.
          </p>
        </div>
      </div>
    );
  }

  const status = desktop.status;
  const paths = status?.paths;

  return (
    <div className="flex-1 overflow-y-auto px-6 py-6 space-y-4">
      <header className="flex items-center justify-between">
        <div>
          <h2 className="text-xl font-extrabold text-ink">Desktop runtime</h2>
          <p className="text-xs text-ink-muted mt-0.5">
            One shell owns one runtime process. Closing the window keeps AELVO in the tray.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {status && <StateBadge state={status.state} />}
          <button
            className="btn-ghost !py-1.5 !px-3 text-xs"
            disabled={busy || status?.state === "running"}
            onClick={() => void run(desktop.start)}
          >
            Start
          </button>
          <button
            className="btn-ghost !py-1.5 !px-3 text-xs"
            disabled={busy || status?.state !== "running"}
            onClick={() => void run(desktop.restart)}
          >
            Restart
          </button>
          <button
            className="btn-ghost !py-1.5 !px-3 text-xs text-rose-600"
            disabled={busy || status?.state !== "running"}
            onClick={() => void run(desktop.stop)}
          >
            Stop
          </button>
        </div>
      </header>

      {desktop.error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
          {desktop.error}
        </div>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <section className="panel">
          <h3 className="text-sm font-bold text-ink mb-3">Runtime</h3>
          <dl className="space-y-2 text-xs">
            <Row label="State" value={status?.state ?? "unknown"} />
            <Row label="Process" value={status?.pid ? String(status.pid) : "not running"} />
            <Row label="Bridge" value={status?.url ?? "not ready"} mono />
            <Row label="Packaged" value={paths ? (paths.packaged ? "yes" : "no — development checkout") : "—"} />
            <Row label="Restarts" value={String(status?.restart_count ?? 0)} />
            <Row label="Data directory" value={paths?.data_dir ?? "—"} mono />
            <Row label="Workspace" value={paths?.workspace ?? "—"} mono />
            <Row label="Log" value={paths?.log_path ?? "—"} mono />
          </dl>
          <div className="flex gap-2 mt-4">
            <button className="btn-ghost !py-1.5 !px-3 text-xs" onClick={() => void desktop.openDataDir()}>
              Open data folder
            </button>
            <button className="btn-ghost !py-1.5 !px-3 text-xs" onClick={() => void desktop.refreshLog()}>
              Refresh log
            </button>
          </div>
        </section>

        <section className="panel">
          <h3 className="text-sm font-bold text-ink mb-3">Desktop capabilities</h3>
          {desktop.capabilities ? (
            <dl className="space-y-2 text-xs">
              <Row label="Platform" value={desktop.capabilities.platform} />
              <Row label="Tray" value={desktop.capabilities.tray ? "available" : "unavailable"} />
              <Row
                label="Window close"
                value={desktop.capabilities.window_close_hides ? "hides to tray" : "quits"}
              />
              <Row label="Shortcuts" value={desktop.capabilities.global_shortcuts} />
              <Row label="Auto update" value={desktop.capabilities.auto_update ? "enabled" : "disabled"} />
              <Row label="Bridge" value={desktop.capabilities.webview_bridge} />
            </dl>
          ) : (
            <p className="text-xs text-ink-muted">Capabilities were not reported by the shell.</p>
          )}
          <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-800">
            Updates stay disabled until signed release infrastructure exists. No unsigned update is
            downloaded or executed.
          </div>
        </section>
      </div>

      <section className="panel">
        <div className="flex items-center justify-between mb-2">
          <h3 className="text-sm font-bold text-ink">Runtime log (tail)</h3>
          <button className="btn-ghost !py-1 !px-2 text-[11px]" onClick={() => void desktop.refreshLog()}>
            Refresh
          </button>
        </div>
        <pre className="text-[11px] font-mono bg-slate-950 text-slate-100 rounded-lg p-3 max-h-64 overflow-auto whitespace-pre-wrap">
          {desktop.logTail.trim() || "No runtime log captured yet."}
        </pre>
      </section>
    </div>
  );
}

function Row({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex items-start justify-between gap-4">
      <dt className="text-ink-muted shrink-0">{label}</dt>
      <dd className={`text-ink text-right break-all ${mono ? "font-mono text-[11px]" : ""}`}>{value}</dd>
    </div>
  );
}

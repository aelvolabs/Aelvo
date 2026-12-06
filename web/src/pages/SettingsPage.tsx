import { useState } from "react";
import { useSettings } from "../context/SettingsContext";
import { useDesktop } from "../desktop/DesktopContext";
import { useWebSocket } from "../hooks/useWebSocket";

export default function SettingsPage() {
  const desktop = useDesktop();
  const { config, updateConfig, resetConfig } = useSettings();
  const { status, reconnect } = useWebSocket();
  const [url, setUrl] = useState(config.url);
  const [token, setToken] = useState("");
  const [notice, setNotice] = useState<string | null>(null);

  const saveBrowserConfig = () => {
    updateConfig({ url: url.trim(), ...(token.trim().length > 0 ? { token: token.trim() } : {}) });
    setToken("");
    setNotice("Connection settings updated for this session.");
    reconnect();
  };

  return (
    <div className="flex-1 overflow-y-auto px-6 py-6 space-y-4">
      <header>
        <h2 className="text-xl font-extrabold text-ink">Settings</h2>
        <p className="text-xs text-ink-muted mt-0.5">
          Runtime connection, data location and lifecycle. Credentials and models live on their own pages.
        </p>
      </header>

      <section className="panel max-w-3xl">
        <h3 className="text-sm font-bold text-ink mb-3">Application</h3>
        <dl className="space-y-2 text-xs">
          <div className="flex justify-between gap-4">
            <dt className="text-ink-muted">Mode</dt>
            <dd className="text-ink">{desktop.mode === "desktop" ? "Desktop shell" : "Browser"}</dd>
          </div>
          <div className="flex justify-between gap-4">
            <dt className="text-ink-muted">Bridge status</dt>
            <dd className="text-ink">{status}</dd>
          </div>
          <div className="flex justify-between gap-4">
            <dt className="text-ink-muted">Runtime</dt>
            <dd className="text-ink">{desktop.status?.state ?? "browser-managed"}</dd>
          </div>
          {desktop.status?.paths && (
            <>
              <div className="flex justify-between gap-4">
                <dt className="text-ink-muted">Data directory</dt>
                <dd className="text-ink font-mono text-[11px] text-right break-all">
                  {desktop.status.paths.data_dir}
                </dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-ink-muted">Workspace</dt>
                <dd className="text-ink font-mono text-[11px] text-right break-all">
                  {desktop.status.paths.workspace}
                </dd>
              </div>
            </>
          )}
        </dl>
        {desktop.mode === "desktop" && (
          <div className="flex gap-2 mt-4">
            <button className="btn-ghost !py-1.5 !px-3 text-xs" onClick={() => void desktop.openDataDir()}>
              Open data folder
            </button>
            <button
              className="btn-ghost !py-1.5 !px-3 text-xs text-rose-600"
              onClick={() => void desktop.quit()}
            >
              Quit AELVO
            </button>
          </div>
        )}
      </section>

      {desktop.mode === "browser" && (
        <section className="panel max-w-3xl">
          <h3 className="text-sm font-bold text-ink mb-1">Bridge connection</h3>
          <p className="text-[11px] text-ink-muted mb-3 leading-relaxed">
            The token is kept in session storage for the current tab only. In the desktop
            application it is supplied by the shell over IPC and never stored here.
          </p>
          <label className="block text-[11px] text-ink-muted">
            WebSocket URL
            <input
              className="input-field text-sm font-mono mt-1"
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              placeholder="ws://127.0.0.1:4317"
            />
          </label>
          <label className="block text-[11px] text-ink-muted mt-3">
            Bridge token
            <input
              type="password"
              className="input-field text-sm font-mono mt-1"
              value={token}
              onChange={(event) => setToken(event.target.value)}
              placeholder={config.token ? "token already set for this tab" : "paste token"}
            />
          </label>
          <div className="flex gap-2 mt-4">
            <button className="btn-primary !py-2 !px-4 text-xs" onClick={saveBrowserConfig}>
              Apply
            </button>
            <button
              className="btn-ghost !py-2 !px-4 text-xs"
              onClick={() => {
                resetConfig();
                setUrl("ws://127.0.0.1:4317");
                setNotice("Settings reset.");
              }}
            >
              Reset
            </button>
          </div>
          {notice && <p className="text-[11px] text-brand-deep mt-2">{notice}</p>}
        </section>
      )}

      <section className="panel max-w-3xl">
        <h3 className="text-sm font-bold text-ink mb-2">Honest boundaries</h3>
        <ul className="text-[11px] text-ink-muted space-y-1 list-disc pl-4">
          <li>Closing the desktop window hides it to the tray; Quit is explicit and stops owned processes.</li>
          <li>Automatic updates remain disabled until signed release infrastructure is configured.</li>
          <li>Microphone, screen capture and wake-word standby are never enabled automatically.</li>
          <li>External accounts require explicit authorization and a configured OAuth client.</li>
        </ul>
      </section>
    </div>
  );
}

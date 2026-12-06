import { Link } from "react-router-dom";
import { useDesktop } from "../desktop/DesktopContext";

/**
 * Short first-run orientation. It reports real state and links to the actual
 * configuration pages; it never enables the microphone, screen capture,
 * wake-word standby or background monitoring on its own.
 */
export default function WelcomePage({ onDone }: { onDone: () => void }) {
  const desktop = useDesktop();
  const paths = desktop.status?.paths;

  return (
    <div className="min-h-screen bg-brand-cream flex items-center justify-center px-6 py-10">
      <div className="panel max-w-2xl w-full">
        <h1 className="text-2xl font-extrabold text-ink">Welcome to AELVO</h1>
        <p className="text-sm text-ink-muted mt-1">
          A local-first assistant. Nothing external is connected until you authorize it.
        </p>

        <ol className="mt-5 space-y-3 text-sm">
          <li className="rounded-xl border border-surface-border px-4 py-3">
            <div className="font-semibold text-ink">1. Data location</div>
            <div className="text-[11px] font-mono text-ink-muted break-all mt-1">
              {paths?.data_dir ?? "Browser mode — the backend uses its configured data directory."}
            </div>
            <div className="text-[11px] text-ink-muted mt-1">
              An existing AELVO database is reused, never overwritten or silently relocated.
            </div>
          </li>
          <li className="rounded-xl border border-surface-border px-4 py-3">
            <div className="font-semibold text-ink">2. Runtime</div>
            <div className="text-xs text-ink-muted mt-1">
              {desktop.mode === "desktop"
                ? `Desktop runtime: ${desktop.status?.state ?? "starting"}${desktop.status?.error ? ` — ${desktop.status.error}` : ""}`
                : "Browser mode: run aelvo serve and paste the bridge token in Settings."}
            </div>
          </li>
          <li className="rounded-xl border border-surface-border px-4 py-3">
            <div className="font-semibold text-ink">3. Intelligence provider</div>
            <p className="text-xs text-ink-muted mt-1">
              Add or verify a provider key on <Link className="text-brand-deep underline" to="/providers">Providers</Link>.
              AELVO stays usable for local tasks and reminders without one.
            </p>
          </li>
          <li className="rounded-xl border border-surface-border px-4 py-3">
            <div className="font-semibold text-ink">4. Voice, privacy and background work</div>
            <p className="text-xs text-ink-muted mt-1">
              Microphone, screen capture, wake-word standby, tray background work and external accounts are
              all off by default. Review them in <Link className="text-brand-deep underline" to="/settings">Settings</Link>{" "}
              and <Link className="text-brand-deep underline" to="/desktop">Desktop</Link>.
            </p>
          </li>
        </ol>

        <div className="flex items-center gap-3 mt-6">
          <button className="btn-primary !py-2 !px-5 text-sm" onClick={onDone}>
            Continue
          </button>
          <button className="btn-ghost !py-2 !px-4 text-xs" onClick={onDone}>
            Skip setup
          </button>
          <span className="text-[11px] text-ink-muted ml-auto">You can change everything later.</span>
        </div>
      </div>
    </div>
  );
}

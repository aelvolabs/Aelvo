import { useEffect, useState, type ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useRuntime } from "../context/RuntimeContext";
import { useTheme } from "../context/ThemeContext";
import { CommandPalette } from "./CommandPalette";
import {
  AelvoMark,
  BrainIcon,
  CheckSquareIcon,
  CommandIcon,
  MessageIcon,
  MicIcon,
  MoonIcon,
  PlugIcon,
  PlusIcon,
  ShieldAlertIcon,
  SidebarIcon,
  SlidersIcon,
  SunIcon,
} from "./Icons";

const NAV_ITEMS = [
  { path: "/", label: "Assistant", Icon: MessageIcon },
  { path: "/voice", label: "Voice", Icon: MicIcon },
  { path: "/tasks", label: "Tasks", Icon: CheckSquareIcon },
  { path: "/memory", label: "Memory", Icon: BrainIcon },
  { path: "/integrations", label: "Integrations", Icon: PlugIcon },
  { path: "/settings", label: "Settings", Icon: SlidersIcon },
] as const;

export function Layout({ children }: { children: ReactNode }) {
  const location = useLocation();
  const navigate = useNavigate();
  const {
    status,
    readiness,
    pendingApprovals,
    emergencyStopActive,
    emergencyStop,
    resumeEmergencyStop,
    newConversation,
  } = useRuntime();
  const { theme, toggleTheme } = useTheme();
  const [collapsed, setCollapsed] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [statusOpen, setStatusOpen] = useState(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const intelReady = readiness?.standardIntelligence.ready ?? false;
  const statusColor =
    status !== "connected"
      ? status === "connecting"
        ? "var(--warning)"
        : "var(--danger)"
      : intelReady
        ? "var(--success)"
        : "var(--warning)";
  const statusLabel =
    status !== "connected"
      ? status === "connecting"
        ? "Connecting"
        : "Offline"
      : intelReady
        ? "Ready"
        : "Setup needed";

  return (
    <div className="flex h-screen overflow-hidden" style={{ backgroundColor: "var(--bg-canvas)", color: "var(--text-primary)" }}>
      {/* Collapsible Sidebar */}
      <aside
        aria-label="Primary navigation"
        className={`flex flex-col shrink-0 border-r transition-[width] duration-150 ${collapsed ? "w-[60px]" : "w-[228px]"}`}
        style={{ backgroundColor: "var(--bg-surface)", borderColor: "var(--border-subtle)" }}
      >
        {/* Brand */}
        <div className="h-12 flex items-center justify-between px-3 border-b" style={{ borderColor: "var(--border-subtle)" }}>
          <Link to="/" className="flex items-center gap-2.5 min-w-0">
            <AelvoMark size={20} />
            {!collapsed && <span className="text-sm font-semibold tracking-tight">AELVO</span>}
          </Link>
          <button
            type="button"
            onClick={() => setCollapsed((c) => !c)}
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            className="p-1.5 rounded-md hover:bg-[var(--bg-hover)]"
            style={{ color: "var(--text-secondary)" }}
          >
            <SidebarIcon size={15} />
          </button>
        </div>

        {/* New Session */}
        <div className="p-2.5">
          <button
            type="button"
            onClick={() => {
              newConversation();
              navigate("/");
            }}
            className={`w-full flex items-center gap-2 rounded-lg border text-xs font-medium transition-colors hover:bg-[var(--bg-hover)] ${
              collapsed ? "justify-center p-2" : "px-3 py-2"
            }`}
            style={{ borderColor: "var(--border-subtle)", color: "var(--text-primary)" }}
            title="New session"
          >
            <PlusIcon size={14} style={{ color: "var(--accent)" }} />
            {!collapsed && <span>New session</span>}
          </button>
        </div>

        {/* Navigation Links */}
        <nav className="flex-1 px-2 py-1 space-y-0.5 overflow-y-auto">
          {NAV_ITEMS.map(({ path, label, Icon }) => {
            const active =
              path === "/"
                ? location.pathname === "/" || location.pathname === "/chat"
                : location.pathname.startsWith(path);
            return (
              <Link
                key={path}
                to={path}
                title={collapsed ? label : undefined}
                aria-current={active ? "page" : undefined}
                className={`flex items-center gap-2.5 rounded-lg text-[13px] font-medium transition-colors ${
                  collapsed ? "justify-center p-2" : "px-2.5 py-2"
                }`}
                style={{
                  backgroundColor: active ? "var(--accent-soft)" : "transparent",
                  color: active ? "var(--text-primary)" : "var(--text-secondary)",
                }}
              >
                <Icon size={16} style={{ color: active ? "var(--accent)" : "var(--text-muted)" }} />
                {!collapsed && <span>{label}</span>}
                {!collapsed && path === "/tasks" && pendingApprovals.length > 0 && (
                  <span
                    className="ml-auto text-[11px] font-semibold px-1.5 py-0.2 rounded-full"
                    style={{ backgroundColor: "var(--accent-soft)", color: "var(--accent)" }}
                  >
                    {pendingApprovals.length}
                  </span>
                )}
              </Link>
            );
          })}
        </nav>

        {/* Footer Status */}
        <div className="relative p-2.5 border-t space-y-1.5" style={{ borderColor: "var(--border-subtle)" }}>
          <button
            type="button"
            onClick={() => setStatusOpen((v) => !v)}
            className={`w-full flex items-center gap-2 text-xs rounded-md py-1 hover:bg-[var(--bg-hover)] ${
              collapsed ? "justify-center" : "px-1.5 text-left"
            }`}
            title="Inspect capability readiness"
          >
            <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: statusColor }} />
            {!collapsed && <span style={{ color: "var(--text-secondary)" }}>{statusLabel}</span>}
          </button>
          {statusOpen && !collapsed && (
            <div
              className="rounded-lg border p-2.5 text-[11px] space-y-1"
              style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
            >
              <div className="flex justify-between">
                <span style={{ color: "var(--text-muted)" }}>Runtime</span>
                <span style={{ color: status === "connected" ? "var(--success)" : "var(--danger)" }}>
                  {status}
                </span>
              </div>
              <div className="flex justify-between">
                <span style={{ color: "var(--text-muted)" }}>Intelligence</span>
                <span style={{ color: intelReady ? "var(--success)" : "var(--warning)" }}>
                  {intelReady ? "Ready" : "Not configured"}
                </span>
              </div>
              <div className="flex justify-between">
                <span style={{ color: "var(--text-muted)" }}>Native worker</span>
                <span style={{ color: readiness?.nativeWorker.ready ? "var(--success)" : "var(--text-secondary)" }}>
                  {readiness?.nativeWorker.state ?? "unknown"}
                </span>
              </div>
              <div className="flex justify-between">
                <span style={{ color: "var(--text-muted)" }}>Voice</span>
                <span style={{ color: readiness?.voice.ready ? "var(--success)" : "var(--warning)" }}>
                  {readiness?.voice.status?.replace(/_/g, " ") ?? "unconfigured"}
                </span>
              </div>
            </div>
          )}
        </div>
      </aside>

      {/* Main Content Column */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Minimal Top Header */}
        <header
          className="h-12 shrink-0 flex items-center justify-between px-4 border-b"
          style={{ backgroundColor: "var(--bg-surface)", borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center gap-2 text-xs" style={{ color: "var(--text-secondary)" }}>
            {emergencyStopActive && (
              <span
                className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md font-medium"
                style={{ backgroundColor: "rgba(244,63,94,0.14)", color: "var(--danger)" }}
              >
                <ShieldAlertIcon size={13} />
                Emergency stop active
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              aria-label="Open command palette"
              className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-xs hover:bg-[var(--bg-hover)]"
              style={{ borderColor: "var(--border-subtle)", color: "var(--text-secondary)" }}
            >
              <CommandIcon size={12} />
              <span>Menu</span>
              <kbd className="text-[10px] opacity-70">Ctrl+K</kbd>
            </button>

            <button
              type="button"
              onClick={toggleTheme}
              aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}
              className="p-1.5 rounded-md hover:bg-[var(--bg-hover)]"
              style={{ color: "var(--text-secondary)" }}
            >
              {theme === "dark" ? <SunIcon size={15} /> : <MoonIcon size={15} />}
            </button>

            {emergencyStopActive ? (
              <button
                type="button"
                onClick={resumeEmergencyStop}
                className="px-2.5 py-1 rounded-md text-xs font-medium border hover:bg-[var(--bg-hover)]"
                style={{ borderColor: "var(--border-strong)", color: "var(--text-primary)" }}
              >
                Resume
              </button>
            ) : (
              <button
                type="button"
                onClick={emergencyStop}
                title="Emergency stop"
                aria-label="Emergency stop"
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-xs font-medium hover:bg-[var(--bg-hover)]"
                style={{ color: "var(--text-secondary)" }}
              >
                <ShieldAlertIcon size={14} style={{ color: "var(--danger)" }} />
                <span className="hidden md:inline">Stop all</span>
              </button>
            )}
          </div>
        </header>

        <main className="flex-1 min-h-0 overflow-hidden">{children}</main>
      </div>

      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} />
    </div>
  );
}

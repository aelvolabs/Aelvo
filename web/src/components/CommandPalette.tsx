import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useRuntime } from "../context/RuntimeContext";
import { useTheme } from "../context/ThemeContext";
import { SearchIcon } from "./Icons";

interface CommandItem {
  readonly id: string;
  readonly label: string;
  readonly hint?: string;
  readonly run: () => void;
}

export function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const navigate = useNavigate();
  const { newConversation, cancelActiveRun, activeRunId, emergencyStop } = useRuntime();
  const { toggleTheme, theme } = useTheme();
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setQuery("");
      setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [open]);

  const items = useMemo<CommandItem[]>(() => {
    const base: CommandItem[] = [
      { id: "new-chat", label: "New conversation", hint: "Assistant", run: () => { newConversation(); navigate("/"); } },
      { id: "voice", label: "Open voice mode", hint: "Voice", run: () => navigate("/voice") },
      { id: "tasks", label: "View tasks & objectives", hint: "Tasks", run: () => navigate("/tasks") },
      { id: "memory", label: "Inspect memory", hint: "Memory", run: () => navigate("/memory") },
      { id: "integrations", label: "Manage integrations & accounts", hint: "Integrations", run: () => navigate("/integrations") },
      { id: "settings", label: "Open settings", hint: "Settings", run: () => navigate("/settings") },
      { id: "theme", label: `Switch to ${theme === "dark" ? "light" : "dark"} theme`, hint: "Appearance", run: () => toggleTheme() },
    ];
    if (activeRunId) {
      base.unshift({ id: "stop-run", label: "Stop active response", hint: "Run", run: () => cancelActiveRun() });
    }
    base.push({ id: "estop", label: "Activate emergency stop", hint: "Safety", run: () => emergencyStop() });
    return base;
  }, [activeRunId, cancelActiveRun, emergencyStop, navigate, newConversation, theme, toggleTheme]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((i) => i.label.toLowerCase().includes(q) || (i.hint?.toLowerCase().includes(q) ?? false));
  }, [items, query]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-[14vh] px-4 bg-black/50 backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-label="Command palette"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg rounded-xl border shadow-2xl overflow-hidden"
        style={{ backgroundColor: "var(--bg-surface)", borderColor: "var(--border-strong)" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="flex items-center gap-2.5 px-3.5 py-2.5 border-b"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          <SearchIcon size={15} style={{ color: "var(--text-muted)" }} />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") onClose();
              if (e.key === "Enter" && filtered[0]) {
                filtered[0].run();
                onClose();
              }
            }}
            placeholder="Jump to view or run an action…"
            className="w-full bg-transparent text-sm outline-none"
            style={{ color: "var(--text-primary)" }}
          />
          <kbd
            className="text-[11px] px-1.5 py-0.5 rounded border"
            style={{ borderColor: "var(--border-subtle)", color: "var(--text-muted)" }}
          >
            Esc
          </kbd>
        </div>

        <ul className="max-h-72 overflow-y-auto py-1.5" role="listbox">
          {filtered.length === 0 ? (
            <li className="px-4 py-6 text-center text-xs" style={{ color: "var(--text-muted)" }}>
              No matching commands
            </li>
          ) : (
            filtered.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  onClick={() => {
                    item.run();
                    onClose();
                  }}
                  className="w-full flex items-center justify-between px-4 py-2 text-left text-sm transition-colors hover:bg-[var(--bg-hover)]"
                >
                  <span style={{ color: "var(--text-primary)" }}>{item.label}</span>
                  {item.hint && (
                    <span className="text-xs" style={{ color: "var(--text-muted)" }}>
                      {item.hint}
                    </span>
                  )}
                </button>
              </li>
            ))
          )}
        </ul>
      </div>
    </div>
  );
}

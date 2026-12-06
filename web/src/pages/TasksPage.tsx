import { useMemo, useState } from "react";
import { useRuntime } from "../context/RuntimeContext";
import { ApprovalCard } from "../components/ApprovalCard";
import { CheckIcon, PlusIcon } from "../components/Icons";

type Tab = "active" | "objectives" | "approvals" | "completed";

export default function TasksPage() {
  const { status, productivityTasks, runtimeState, pendingApprovals, sendCommand, resolveApproval } = useRuntime();
  const [tab, setTab] = useState<Tab>("active");
  const [title, setTitle] = useState("");
  const [reminderAt, setReminderAt] = useState("");

  const objectives = useMemo(() => {
    const raw = runtimeState?.objectives;
    return Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : [];
  }, [runtimeState]);

  const activeTasks = productivityTasks.filter((t) => t.status !== "completed" && t.status !== "cancelled");
  const completedTasks = productivityTasks.filter((t) => t.status === "completed");

  const createTask = (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || status !== "connected") return;
    sendCommand("productivity.task.create", {
      title: title.trim(),
      ...(reminderAt ? { reminderAt: new Date(reminderAt).toISOString() } : {}),
    });
    setTitle("");
    setReminderAt("");
  };

  return (
    <div className="h-full overflow-y-auto px-4 sm:px-6 py-6">
      <div className="max-w-3xl mx-auto space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold tracking-tight">Tasks & Objectives</h1>
            <p className="text-xs mt-0.5" style={{ color: "var(--text-secondary)" }}>
              Personal tasks, scheduled reminders, autonomous objectives, and pending approvals.
            </p>
          </div>
        </div>

        {/* Quick Create */}
        <form
          onSubmit={createTask}
          className="rounded-xl border p-3 flex flex-col sm:flex-row gap-2"
          style={{ backgroundColor: "var(--bg-surface)", borderColor: "var(--border-subtle)" }}
        >
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Add a personal task…"
            aria-label="New task title"
            className="flex-1 bg-transparent px-2.5 py-1.5 text-sm outline-none"
          />
          <input
            type="datetime-local"
            value={reminderAt}
            onChange={(e) => setReminderAt(e.target.value)}
            aria-label="Optional reminder time"
            className="rounded-lg border px-2.5 py-1.5 text-xs bg-transparent"
            style={{ borderColor: "var(--border-subtle)", color: "var(--text-secondary)" }}
          />
          <button
            type="submit"
            disabled={!title.trim() || status !== "connected"}
            className="inline-flex items-center justify-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold disabled:opacity-40"
            style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
          >
            <PlusIcon size={14} />
            <span>Add task</span>
          </button>
        </form>

        {/* Filter Tabs */}
        <div className="flex flex-wrap gap-1.5 border-b pb-2" style={{ borderColor: "var(--border-subtle)" }}>
          {(
            [
              ["active", `Active (${activeTasks.length})`],
              ["objectives", `Scheduled Objectives (${objectives.length})`],
              ["approvals", `Approvals (${pendingApprovals.length})`],
              ["completed", `Completed (${completedTasks.length})`],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className="px-3 py-1.5 rounded-lg text-xs font-medium transition-colors"
              style={{
                backgroundColor: tab === id ? "var(--accent-soft)" : "transparent",
                color: tab === id ? "var(--text-primary)" : "var(--text-secondary)",
              }}
            >
              {label}
            </button>
          ))}
        </div>

        {/* Tab Content */}
        {tab === "active" && (
          <div className="space-y-2">
            {activeTasks.length === 0 ? (
              <p className="text-sm py-8 text-center" style={{ color: "var(--text-muted)" }}>
                No active personal tasks. Add one above or ask AELVO in chat.
              </p>
            ) : (
              activeTasks.map((t) => (
                <div
                  key={t.id}
                  className="flex items-center gap-3 rounded-xl border px-3.5 py-2.5"
                  style={{ backgroundColor: "var(--bg-surface)", borderColor: "var(--border-subtle)" }}
                >
                  <button
                    type="button"
                    onClick={() => sendCommand("productivity.task.complete", { taskId: t.id })}
                    aria-label={`Complete ${t.title}`}
                    className="w-5 h-5 rounded-md border flex items-center justify-center hover:bg-[var(--bg-hover)]"
                    style={{ borderColor: "var(--border-strong)" }}
                  >
                    <CheckIcon size={12} className="opacity-0 hover:opacity-100" />
                  </button>
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium truncate">{t.title}</div>
                    {(t.dueAt || t.reminderAt) && (
                      <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                        {t.reminderAt ? `Reminder: ${new Date(t.reminderAt).toLocaleString()}` : `Due: ${t.dueAt}`}
                      </div>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {tab === "objectives" && (
          <div className="space-y-2">
            {objectives.length === 0 ? (
              <p className="text-sm py-8 text-center" style={{ color: "var(--text-muted)" }}>
                No autonomous scheduled objectives configured.
              </p>
            ) : (
              objectives.map((obj, idx) => (
                <div
                  key={String(obj.id ?? idx)}
                  className="rounded-xl border px-4 py-3 space-y-1"
                  style={{ backgroundColor: "var(--bg-surface)", borderColor: "var(--border-subtle)" }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-medium">{String(obj.goal ?? "Objective")}</span>
                    <span className="text-[11px] px-2 py-0.5 rounded-full" style={{ backgroundColor: "var(--bg-elevated)", color: "var(--text-secondary)" }}>
                      {String(obj.status ?? "active")}
                    </span>
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {tab === "approvals" && (
          <div className="space-y-3">
            {pendingApprovals.length === 0 ? (
              <p className="text-sm py-8 text-center" style={{ color: "var(--text-muted)" }}>
                No actions waiting for your approval.
              </p>
            ) : (
              pendingApprovals.map((a) => <ApprovalCard key={a.id} approval={a} onResolve={resolveApproval} />)
            )}
          </div>
        )}

        {tab === "completed" && (
          <div className="space-y-2">
            {completedTasks.length === 0 ? (
              <p className="text-sm py-8 text-center" style={{ color: "var(--text-muted)" }}>
                No completed tasks yet.
              </p>
            ) : (
              completedTasks.map((t) => (
                <div
                  key={t.id}
                  className="flex items-center gap-3 rounded-xl border px-3.5 py-2.5 opacity-75"
                  style={{ backgroundColor: "var(--bg-surface)", borderColor: "var(--border-subtle)" }}
                >
                  <CheckIcon size={14} style={{ color: "var(--success)" }} />
                  <span className="text-sm line-through">{t.title}</span>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
}

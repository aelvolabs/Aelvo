import { useEffect, useState } from "react";
import { useWebSocket } from "../hooks/useWebSocket";

interface PersonalTask {
  id: string;
  title: string;
  notes: string;
  status: string;
  priority: number;
  importance: number;
  dueAt?: string;
  reminderAt?: string;
  createdAt: string;
}

interface ReminderBinding {
  bindingId: string;
  kind: "reminder" | "briefing";
  sourceId: string;
  objectiveId: string;
  spec: Record<string, unknown>;
  lastDispatchedAt?: string;
}

function toIso(value: string): string | undefined {
  if (value.trim().length === 0) return undefined;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

export default function ProductivityPage() {
  const { status, lastEvent, lastError, sendCommand } = useWebSocket();
  const [tasks, setTasks] = useState<PersonalTask[]>([]);
  const [reminders, setReminders] = useState<ReminderBinding[]>([]);
  const [title, setTitle] = useState("");
  const [notes, setNotes] = useState("");
  const [dueAt, setDueAt] = useState("");
  const [reminderAt, setReminderAt] = useState("");
  const [notice, setNotice] = useState<string | null>(null);

  const connected = status === "connected";

  useEffect(() => {
    if (connected) sendCommand("productivity.tasks");
  }, [connected, sendCommand]);

  useEffect(() => {
    if (lastEvent?.type !== "productivity_tasks") return;
    const data = lastEvent.data as { tasks?: PersonalTask[]; reminders?: ReminderBinding[] };
    setTasks(Array.isArray(data.tasks) ? data.tasks : []);
    setReminders(Array.isArray(data.reminders) ? data.reminders : []);
  }, [lastEvent]);

  const create = () => {
    const trimmed = title.trim();
    if (trimmed.length === 0) {
      setNotice("A task title is required.");
      return;
    }
    const reminder = toIso(reminderAt);
    if (reminder !== undefined && Date.parse(reminder) <= Date.now()) {
      setNotice("The reminder time must be in the future.");
      return;
    }
    const sent = sendCommand("productivity.task.create", {
      title: trimmed,
      ...(notes.trim().length > 0 ? { notes: notes.trim() } : {}),
      ...(toIso(dueAt) === undefined ? {} : { dueAt: toIso(dueAt) }),
      ...(reminder === undefined ? {} : { reminderAt: reminder }),
    });
    setNotice(sent ? "Task submitted." : "Not connected to the runtime.");
    if (sent) {
      setTitle("");
      setNotes("");
      setDueAt("");
      setReminderAt("");
    }
  };

  const pending = tasks.filter((task) => task.status !== "completed" && task.status !== "cancelled");
  const completed = tasks.filter((task) => task.status === "completed");

  return (
    <div className="flex-1 flex flex-col overflow-hidden">
      <header className="border-b border-surface-border px-6 py-3 flex items-center justify-between shrink-0">
        <div>
          <h2 className="text-lg font-bold text-ink">Productivity</h2>
          <p className="text-[11px] text-ink-muted">
            Local tasks and reminders. Reminders are scheduled by the existing autonomy runtime.
          </p>
        </div>
        <span className="text-xs text-ink-muted">
          {pending.length} pending · {reminders.length} scheduled
        </span>
      </header>

      <div className="flex-1 overflow-y-auto px-6 py-5 grid grid-cols-1 xl:grid-cols-2 gap-5">
        <section className="panel">
          <h3 className="text-sm font-bold text-ink mb-3">New local task</h3>
          <div className="space-y-2">
            <input
              className="input-field text-sm"
              placeholder="Task title"
              value={title}
              maxLength={300}
              onChange={(event) => setTitle(event.target.value)}
            />
            <textarea
              className="input-field text-sm"
              placeholder="Notes (optional)"
              rows={2}
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
            />
            <label className="block text-[11px] text-ink-muted">
              Due
              <input
                type="datetime-local"
                className="input-field text-sm mt-1"
                value={dueAt}
                onChange={(event) => setDueAt(event.target.value)}
              />
            </label>
            <label className="block text-[11px] text-ink-muted">
              Reminder (uses the M08 scheduler)
              <input
                type="datetime-local"
                className="input-field text-sm mt-1"
                value={reminderAt}
                onChange={(event) => setReminderAt(event.target.value)}
              />
            </label>
            <button className="btn-primary w-full !py-2 text-sm" disabled={!connected} onClick={create}>
              Create task
            </button>
          </div>
          {notice && <p className="text-[11px] text-brand-deep mt-2">{notice}</p>}
          {lastError && <p className="text-[11px] text-rose-600 mt-2">{lastError}</p>}
          <p className="text-[10px] text-ink-muted mt-3 leading-relaxed">
            A reminder only records an in-app notification. It cannot send email or modify a
            calendar, and it does not run a model.
          </p>
        </section>

        <section className="panel">
          <h3 className="text-sm font-bold text-ink mb-3">Scheduled reminders</h3>
          {reminders.length === 0 ? (
            <p className="text-xs text-ink-muted">No reminder is scheduled.</p>
          ) : (
            <ul className="space-y-2">
              {reminders.map((reminder) => (
                <li key={reminder.bindingId} className="rounded-lg border border-surface-border px-3 py-2">
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-xs font-semibold text-ink">
                      {String(reminder.spec.reminderAt ?? reminder.spec.accountId ?? reminder.kind)}
                    </span>
                    <span className="chip !py-0 !px-2 text-[10px]">{reminder.kind}</span>
                  </div>
                  <div className="text-[10px] font-mono text-ink-muted mt-1">
                    objective {reminder.objectiveId}
                  </div>
                  {reminder.lastDispatchedAt && (
                    <div className="text-[10px] text-emerald-700 mt-1">
                      dispatched {reminder.lastDispatchedAt}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="panel xl:col-span-2">
          <h3 className="text-sm font-bold text-ink mb-3">Pending tasks</h3>
          {pending.length === 0 ? (
            <p className="text-xs text-ink-muted">No pending local tasks.</p>
          ) : (
            <ul className="divide-y divide-surface-border">
              {pending.map((task) => (
                <li key={task.id} className="py-2 flex items-start justify-between gap-3">
                  <div>
                    <div className="text-sm font-semibold text-ink">{task.title}</div>
                    <div className="text-[11px] text-ink-muted">
                      {task.dueAt ? `due ${task.dueAt}` : "no due date"}
                      {task.reminderAt ? ` · reminder ${task.reminderAt}` : ""}
                    </div>
                    {task.notes && <div className="text-[11px] text-ink-muted mt-1">{task.notes}</div>}
                  </div>
                  <button
                    className="btn-ghost !py-1 !px-2 text-[11px]"
                    disabled={!connected}
                    onClick={() => sendCommand("productivity.task.complete", { taskId: task.id })}
                  >
                    Complete
                  </button>
                </li>
              ))}
            </ul>
          )}
          {completed.length > 0 && (
            <p className="text-[10px] text-ink-muted mt-3">{completed.length} completed task(s) retained.</p>
          )}
        </section>
      </div>
    </div>
  );
}

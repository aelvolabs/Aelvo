import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useRuntime, type ActivityStep } from "../context/RuntimeContext";
import { ApprovalCard } from "../components/ApprovalCard";
import { AelvoMark, CheckIcon, ChevronDownIcon, CopyIcon, MicIcon, SendIcon, StopIcon } from "../components/Icons";
import { MarkdownText } from "../components/MarkdownText";

const STARTERS = [
  "Help me plan my day",
  "Explain something I'm studying",
  "Find a document in my workspace",
  "Remember a preference for me",
  "Create a task for today",
  "Check what tools and accounts are ready",
];

function ActivitySummary({ steps, active }: { steps: readonly ActivityStep[]; active: boolean }) {
  const [open, setOpen] = useState(active);
  if (steps.length === 0) return null;

  return (
    <div
      className="mb-2 rounded-lg border text-xs"
      style={{ backgroundColor: "var(--bg-surface)", borderColor: "var(--border-subtle)" }}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center justify-between px-3 py-2 text-left"
        style={{ color: "var(--text-secondary)" }}
      >
        <span>
          {active ? "Working…" : `Completed ${steps.length} step${steps.length === 1 ? "" : "s"}`}
        </span>
        <ChevronDownIcon size={13} className={open ? "rotate-180 transition-transform" : "transition-transform"} />
      </button>
      {open && (
        <ul className="px-3 pb-2.5 space-y-1 border-t pt-2" style={{ borderColor: "var(--border-subtle)" }}>
          {steps.map((s) => (
            <li key={s.callId} className="flex items-center gap-2" style={{ color: "var(--text-secondary)" }}>
              <span
                style={{
                  color:
                    s.status === "done"
                      ? "var(--success)"
                      : s.status === "failed"
                        ? "var(--danger)"
                        : "var(--accent)",
                }}
              >
                {s.status === "done" ? "✓" : s.status === "failed" ? "✕" : "→"}
              </span>
              <span className="font-medium">{s.tool.replace(/_/g, " ")}</span>
              {s.durationMs !== undefined && (
                <span className="ml-auto text-[11px]" style={{ color: "var(--text-muted)" }}>
                  {Math.round(s.durationMs)} ms
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export default function AssistantPage() {
  const navigate = useNavigate();
  const {
    status,
    turns,
    streamingText,
    activeRunId,
    activeSteps,
    runtimeState,
    sendMessage,
    cancelActiveRun,
    resolveApproval,
  } = useRuntime();

  const [draft, setDraft] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);

  const provider = runtimeState?.provider as { configured?: boolean; name?: string; model?: string } | undefined;
  const isBusy = Boolean(activeRunId);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
  };

  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickToBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [turns.length, streamingText, activeSteps.length]);

  const submit = (text?: string) => {
    const content = (text ?? draft).trim();
    if (!content || status !== "connected" || isBusy) return;
    if (sendMessage(content) && !text) {
      setDraft("");
    }
  };

  const hasConversation = turns.length > 0 || Boolean(streamingText) || Boolean(activeRunId);

  return (
    <div className="h-full flex flex-col">
      {/* Scrollable Transcript or Centered Home */}
      <div ref={scrollRef} onScroll={handleScroll} className="flex-1 overflow-y-auto px-4 sm:px-6">
        {!hasConversation ? (
          <div className="min-h-full max-w-[680px] mx-auto flex flex-col items-center justify-center py-10 text-center">
            <div
              className="w-11 h-11 rounded-2xl border flex items-center justify-center mb-5"
              style={{ backgroundColor: "var(--bg-surface)", borderColor: "var(--border-subtle)" }}
            >
              <AelvoMark size={22} />
            </div>
            <h1 className="text-2xl font-semibold tracking-tight mb-2">How can I help today?</h1>
            <p className="text-sm max-w-md mb-7" style={{ color: "var(--text-secondary)" }}>
              {provider?.configured
                ? `Connected to ${provider.model ?? provider.name}. Ask a question, organize tasks, or start a voice session.`
                : status === "connected"
                  ? "Local workspace and tasks are ready. Configure an AI provider in Settings when you want cloud or local model inference."
                  : "Connecting to the AELVO runtime…"}
            </p>

            <div className="w-full grid grid-cols-1 sm:grid-cols-2 gap-2 text-left">
              {STARTERS.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  disabled={status !== "connected"}
                  onClick={() => submit(prompt)}
                  className="px-3.5 py-2.5 rounded-xl border text-[13px] transition-colors text-left hover:bg-[var(--bg-hover)] disabled:opacity-50"
                  style={{ backgroundColor: "var(--bg-surface)", borderColor: "var(--border-subtle)" }}
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="max-w-[740px] mx-auto py-6 space-y-6">
            {turns.map((turn) => (
              <div key={turn.id} className={turn.role === "user" ? "flex justify-end" : ""}>
                {turn.role === "user" ? (
                  <div
                    className="max-w-[82%] rounded-2xl px-4 py-2.5 text-[14.5px] leading-relaxed border"
                    style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                  >
                    {turn.text}
                  </div>
                ) : turn.role === "error" ? (
                  <div
                    className="rounded-xl border px-4 py-3 text-sm"
                    style={{
                      backgroundColor: "rgba(244,63,94,0.08)",
                      borderColor: "rgba(244,63,94,0.3)",
                      color: "var(--danger)",
                    }}
                  >
                    {turn.text}
                  </div>
                ) : (
                  <div className="space-y-2 group">
                    {turn.steps && turn.steps.length > 0 && <ActivitySummary steps={turn.steps} active={false} />}
                    {turn.approval ? (
                      <ApprovalCard approval={turn.approval} onResolve={resolveApproval} />
                    ) : (
                      <div className="space-y-1.5">
                        <MarkdownText text={turn.text} />
                        <div className="flex items-center gap-2 opacity-0 group-hover:opacity-100 transition-opacity">
                          <button
                            type="button"
                            onClick={() => {
                              void navigator.clipboard?.writeText(turn.text);
                              setCopiedId(turn.id);
                              setTimeout(() => setCopiedId(null), 1500);
                            }}
                            className="inline-flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded hover:bg-[var(--bg-hover)]"
                            style={{ color: "var(--text-muted)" }}
                          >
                            {copiedId === turn.id ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                            <span>{copiedId === turn.id ? "Copied" : "Copy"}</span>
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            ))}

            {(activeRunId || streamingText || activeSteps.length > 0) && (
              <div className="space-y-2">
                <ActivitySummary steps={activeSteps} active />
                {streamingText ? (
                  <MarkdownText text={streamingText} />
                ) : (
                  <div className="flex items-center gap-2 text-xs" style={{ color: "var(--text-muted)" }}>
                    <span className="w-1.5 h-1.5 rounded-full animate-pulse" style={{ backgroundColor: "var(--accent)" }} />
                    <span>Thinking…</span>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Central Composer */}
      <div className="shrink-0 px-4 sm:px-6 pb-4 pt-2">
        <div
          className="max-w-[740px] mx-auto rounded-2xl border p-2.5 shadow-sm"
          style={{ backgroundColor: "var(--bg-surface)", borderColor: "var(--border-strong)" }}
        >
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submit();
              }
            }}
            rows={1}
            placeholder={status === "connected" ? "Message AELVO…" : "Waiting for runtime connection…"}
            aria-label="Message AELVO"
            className="w-full resize-none bg-transparent px-2 py-1.5 text-[14.5px] outline-none max-h-40"
            style={{ color: "var(--text-primary)" }}
          />
          <div className="flex items-center justify-between pt-1.5 px-1">
            <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
              {provider?.configured ? `${provider.model ?? provider.name}` : "Local mode"}
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => navigate("/voice")}
                aria-label="Open voice mode"
                title="Voice mode"
                className="p-2 rounded-lg hover:bg-[var(--bg-hover)]"
                style={{ color: "var(--text-secondary)" }}
              >
                <MicIcon size={16} />
              </button>

              {isBusy ? (
                <button
                  type="button"
                  onClick={cancelActiveRun}
                  aria-label="Stop response"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: "var(--border-strong)", color: "var(--text-primary)" }}
                >
                  <StopIcon size={13} />
                  <span>Stop</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!draft.trim() || status !== "connected"}
                  onClick={() => submit()}
                  aria-label="Send message"
                  className="inline-flex items-center justify-center p-2 rounded-lg transition-opacity disabled:opacity-40"
                  style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
                >
                  <SendIcon size={15} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

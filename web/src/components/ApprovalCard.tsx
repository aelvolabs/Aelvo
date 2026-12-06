import { useState } from "react";
import type { ApprovalItem } from "../context/RuntimeContext";
import { ChevronDownIcon, ShieldAlertIcon } from "./Icons";

interface ApprovalCardProps {
  approval: ApprovalItem;
  onResolve: (id: string, approved: boolean) => void;
}

export function ApprovalCard({ approval, onResolve }: ApprovalCardProps) {
  const [showArgs, setShowArgs] = useState(false);

  return (
    <div
      className="rounded-xl border p-4 space-y-3"
      style={{ backgroundColor: "var(--bg-surface)", borderColor: "var(--border-strong)" }}
      role="region"
      aria-label={`Approval required for ${approval.tool}`}
    >
      <div className="flex items-start gap-2.5">
        <ShieldAlertIcon size={17} style={{ color: "var(--warning)" }} className="mt-0.5 shrink-0" />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
              Permission requested: {approval.tool}
            </span>
            {approval.risk && (
              <span
                className="text-[11px] font-medium px-2 py-0.5 rounded-full"
                style={{ backgroundColor: "var(--accent-soft)", color: "var(--accent)" }}
              >
                {approval.risk} risk
              </span>
            )}
          </div>
          <p className="text-xs leading-relaxed" style={{ color: "var(--text-secondary)" }}>
            {approval.summary}
          </p>
          {approval.resource && (
            <p className="text-[11px] font-mono truncate" style={{ color: "var(--text-muted)" }}>
              Target: {approval.resource}
            </p>
          )}
        </div>
      </div>

      {approval.arguments && (
        <div>
          <button
            type="button"
            onClick={() => setShowArgs((v) => !v)}
            className="inline-flex items-center gap-1 text-xs hover:underline"
            style={{ color: "var(--text-muted)" }}
          >
            <ChevronDownIcon size={13} className={showArgs ? "rotate-180 transition-transform" : "transition-transform"} />
            <span>{showArgs ? "Hide parameters" : "Inspect parameters"}</span>
          </button>
          {showArgs && (
            <pre
              className="mt-2 p-2.5 rounded-lg text-[11px] overflow-x-auto border"
              style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
            >
              {JSON.stringify(approval.arguments, null, 2)}
            </pre>
          )}
        </div>
      )}

      <div className="flex items-center justify-end gap-2 pt-1">
        <button
          type="button"
          onClick={() => onResolve(approval.id, false)}
          className="px-3 py-1.5 rounded-lg text-xs font-medium border hover:bg-[var(--bg-hover)]"
          style={{ borderColor: "var(--border-strong)", color: "var(--text-secondary)" }}
        >
          Deny
        </button>
        <button
          type="button"
          onClick={() => onResolve(approval.id, true)}
          className="px-3.5 py-1.5 rounded-lg text-xs font-semibold"
          style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
        >
          Approve once
        </button>
      </div>
    </div>
  );
}

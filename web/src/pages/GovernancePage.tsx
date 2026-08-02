import { useState } from "react";
import { useWebSocket } from "../hooks/useWebSocket";
import { ConsensusDashboard } from "../components/ConsensusDashboard";
import { GovernanceDashboard } from "../components/GovernanceDashboard";

type GovTab = "consensus" | "governance";

const TABS: { key: GovTab; label: string; icon: string }[] = [
  { key: "consensus", label: "Consensus", icon: "↻" },
  { key: "governance", label: "Governance", icon: "◉" },
];

export default function GovernancePage() {
  const { events } = useWebSocket();
  const [activeTab, setActiveTab] = useState<GovTab>("consensus");

  return (
    <div className="flex-1 flex flex-col overflow-hidden">
      {/* Page-level tab bar (merged Consensus + Governance) */}
      <header className="border-b border-surface-border px-6 py-2.5 flex items-center gap-1 shrink-0 bg-white/70 backdrop-blur-md">
        <h2 className="text-sm font-bold text-ink mr-4">Governance</h2>
        <div className="flex gap-1">
          {TABS.map((tab) => (
            <button
              key={tab.key}
              onClick={() => setActiveTab(tab.key)}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-medium transition-all duration-150 ${
                activeTab === tab.key
                  ? "bg-gradient-to-r from-brand-orange/15 to-brand-purple/15 text-brand-deep border border-brand-orange/30 shadow-soft"
                  : "text-ink-muted hover:text-ink-soft hover:bg-brand-orange/10 border border-transparent"
              }`}
            >
              <span className="mr-1.5">{tab.icon}</span>
              {tab.label}
            </button>
          ))}
        </div>
      </header>

      <div className="flex-1 flex flex-col overflow-hidden">
        {activeTab === "consensus" ? (
          <ConsensusDashboard events={events} />
        ) : (
          <GovernanceDashboard events={events} />
        )}
      </div>
    </div>
  );
}

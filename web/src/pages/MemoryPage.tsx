import { useState } from "react";
import { useRuntime } from "../context/RuntimeContext";
import { SearchIcon } from "../components/Icons";

export default function MemoryPage() {
  const { status, memoryResults, runtimeState, searchMemory } = useRuntime();
  const [query, setQuery] = useState("");
  const [searched, setSearched] = useState(false);

  const counts = runtimeState?.memory as Record<string, unknown> | undefined;

  const onSearch = (e: React.FormEvent) => {
    e.preventDefault();
    if (!query.trim() || status !== "connected") return;
    setSearched(true);
    searchMemory(query.trim(), 25);
  };

  return (
    <div className="h-full overflow-y-auto px-4 sm:px-6 py-6">
      <div className="max-w-3xl mx-auto space-y-6">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Memory</h1>
          <p className="text-xs mt-0.5" style={{ color: "var(--text-secondary)" }}>
            Search and review what AELVO remembers across preferences, confirmed facts, and instructions.
            {counts && typeof counts.items === "number" ? ` (${counts.items} stored items)` : ""}
          </p>
        </div>

        <form
          onSubmit={onSearch}
          className="flex items-center gap-2 rounded-xl border px-3 py-2"
          style={{ backgroundColor: "var(--bg-surface)", borderColor: "var(--border-subtle)" }}
        >
          <SearchIcon size={15} style={{ color: "var(--text-muted)" }} />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search remembered facts, preferences, or instructions…"
            aria-label="Search memory"
            className="flex-1 bg-transparent text-sm outline-none"
          />
          <button
            type="submit"
            disabled={!query.trim() || status !== "connected"}
            className="px-3 py-1 rounded-lg text-xs font-semibold disabled:opacity-40"
            style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
          >
            Search
          </button>
        </form>

        {memoryResults.length === 0 ? (
          <div
            className="rounded-xl border p-8 text-center text-sm"
            style={{ backgroundColor: "var(--bg-surface)", borderColor: "var(--border-subtle)", color: "var(--text-muted)" }}
          >
            {searched
              ? "No matching memories found."
              : "Search above to inspect stored memories, or tell AELVO \"Remember that…\" in chat."}
          </div>
        ) : (
          <div className="space-y-2.5">
            {memoryResults.map((item, idx) => (
              <div
                key={item.id ?? idx}
                className="rounded-xl border p-3.5 space-y-1.5"
                style={{ backgroundColor: "var(--bg-surface)", borderColor: "var(--border-subtle)" }}
              >
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  {item.kind && (
                    <span
                      className="px-2 py-0.5 rounded-full font-medium"
                      style={{ backgroundColor: "var(--accent-soft)", color: "var(--accent)" }}
                    >
                      {item.kind}
                    </span>
                  )}
                  {item.subject && <span className="font-semibold">{item.subject}</span>}
                  {item.source && (
                    <span className="ml-auto text-[11px]" style={{ color: "var(--text-muted)" }}>
                      Source: {item.source.replace(/_/g, " ")}
                    </span>
                  )}
                </div>
                <p className="text-sm" style={{ color: "var(--text-secondary)" }}>
                  {item.text ?? item.value ?? "(empty)"}
                </p>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

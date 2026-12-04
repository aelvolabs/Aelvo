import type { ToolDescriptor } from "../../tools/registry/types.js";
import type { ContextProfile } from "./units.js";

export interface ToolSelectionOptions {
  readonly tools: readonly ToolDescriptor[];
  readonly profile: ContextProfile;
  readonly objective: string;
  readonly activeNodeToolName?: string;
  readonly expandedToolNames?: readonly string[];
  readonly disablePruning?: boolean;
}

export interface ToolSelectionResult {
  readonly selected: readonly ToolDescriptor[];
  readonly omittedCount: number;
  readonly estimatedSavedTokens: number;
}

function estimateToolSchemaTokens(tool: ToolDescriptor): number {
  return Math.max(20, Math.ceil(JSON.stringify(tool).length / 3.4));
}

/**
 * Task-aware dynamic tool-schema pruning.
 * Reduces repeated tool-schema token overhead without hiding tools required
 * to complete the objective or governed expansion requests.
 */
export function selectToolsForTask(options: ToolSelectionOptions): ToolSelectionResult {
  const { tools, profile, objective, activeNodeToolName, expandedToolNames, disablePruning } = options;
  if (disablePruning || tools.length === 0) {
    return { selected: tools, omittedCount: 0, estimatedSavedTokens: 0 };
  }

  const expanded = new Set(expandedToolNames ?? []);
  if (profile === "final_response" || profile === "planning") {
    const kept = tools.filter((t) => expanded.has(t.name));
    const omitted = tools.filter((t) => !expanded.has(t.name));
    return {
      selected: kept,
      omittedCount: omitted.length,
      estimatedSavedTokens: omitted.reduce((sum, t) => sum + estimateToolSchemaTokens(t), 0),
    };
  }

  if (profile === "node_execution" && activeNodeToolName !== undefined) {
    const kept = tools.filter((t) => t.name === activeNodeToolName || expanded.has(t.name));
    const omitted = tools.filter((t) => t.name !== activeNodeToolName && !expanded.has(t.name));
    return {
      selected: kept,
      omittedCount: omitted.length,
      estimatedSavedTokens: omitted.reduce((sum, t) => sum + estimateToolSchemaTokens(t), 0),
    };
  }

  if (profile === "verification") {
    const kept = tools.filter(
      (t) => t.name === "read_file" || t.name === "list_dir" || t.name === "find_files" || expanded.has(t.name),
    );
    const omitted = tools.filter((t) => !kept.includes(t));
    return {
      selected: kept,
      omittedCount: omitted.length,
      estimatedSavedTokens: omitted.reduce((sum, t) => sum + estimateToolSchemaTokens(t), 0),
    };
  }

  // Conversation / recovery: match objective keywords to tool domains, always keeping core read/search tools
  const lower = objective.toLowerCase();
  const objTokens = new Set(
    lower.split(/[^a-z0-9_]+/g).filter((tok) => tok.length >= 2),
  );
  const wantsFs = /\b(file|dir|folder|read|write|edit|move|path|workspace|code|src|test|find)\b/.test(lower);
  const wantsNet = /\b(web|search|url|http|fetch|internet|news|docs|online)\b/.test(lower);
  const wantsProc = /\b(run|exec|command|build|test|shell|npm|node|cargo)\b/.test(lower);

  const builtInSelected = tools.filter((t) => {
    if (t.name.startsWith("mcp.")) return false;
    if (expanded.has(t.name)) return true;
    if (t.name === "read_file" || t.name === "list_dir") return true;
    if (wantsFs && (t.name.includes("file") || t.name.includes("dir") || t.name.includes("path"))) return true;
    if (
      wantsNet &&
      (t.name.includes("search") || t.name.includes("fetch") || t.name.includes("web") || t.name.includes("url"))
    ) {
      return true;
    }
    if (wantsProc && (t.name.includes("exec") || t.name.includes("process") || t.name.includes("run"))) return true;
    if (!wantsFs && !wantsNet && !wantsProc) return true;
    return false;
  });

  // Rank MCP external tools by relevance + capability fit - context cost, bounded to top 8
  const mcpTools = tools.filter((t) => t.name.startsWith("mcp."));
  const scoredMcp = mcpTools
    .map((t) => {
      if (expanded.has(t.name)) return { tool: t, utility: 100 };
      const text = `${t.name} ${t.description}`.toLowerCase();
      const tokens = text.split(/[^a-z0-9_]+/g).filter((tok) => tok.length >= 2);
      let hits = 0;
      for (const tok of tokens) {
        if (objTokens.has(tok)) hits += 1;
      }
      const relevance = objTokens.size > 0 ? hits / Math.min(6, objTokens.size) : 0;
      const contextCost = Math.min(0.4, estimateToolSchemaTokens(t) / 1000);
      const utility = relevance + (hits > 0 ? 0.2 : 0) - contextCost;
      return { tool: t, utility, hits };
    })
    .filter((entry) => entry.utility >= 0 || mcpTools.length <= 6)
    .sort((a, b) => b.utility - a.utility || a.tool.name.localeCompare(b.tool.name))
    .slice(0, 8)
    .map((entry) => entry.tool);

  const selected = [...builtInSelected, ...scoredMcp];

  const selectedSet = new Set(selected.map((t) => t.name));
  const omitted = tools.filter((t) => !selectedSet.has(t.name));
  return {
    selected,
    omittedCount: omitted.length,
    estimatedSavedTokens: omitted.reduce((sum, t) => sum + estimateToolSchemaTokens(t), 0),
  };
}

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
      (t) =>
        t.name === "read_file" ||
        t.name === "list_directory" ||
        t.name === "find_files" ||
        t.name === "list_windows" ||
        t.name === "list_running_applications" ||
        expanded.has(t.name),
    );
    const omitted = tools.filter((t) => !kept.includes(t));
    return {
      selected: kept,
      omittedCount: omitted.length,
      estimatedSavedTokens: omitted.reduce((sum, t) => sum + estimateToolSchemaTokens(t), 0),
    };
  }

  // Conversation / recovery: match objective keywords to capability families,
  // keeping core observation tools and preserving relevant dependencies.
  const lower = objective.toLowerCase();
  const objTokens = new Set(
    lower.split(/[^a-z0-9_]+/g).filter((tok) => tok.length >= 2),
  );
  const wantsFs = /\b(file|files|dir|directory|folder|read|write|edit|move|delete|path|workspace|drive|txt|md|json|code|src|find|list|contents|show|display)\b/.test(lower) ||
    /[a-z]:\\/i.test(objective);
  const wantsTime = /\b(time|date|today|now|clock|timezone|zone|ist|utc|day|year|month)\b/.test(lower);
  const wantsOs = /\b(open|launch|start|close|quit|focus|switch|app|apps|application|applications|window|windows|chrome|calculator|calc|notepad|edge|arrange|tile|display|monitor|screen|clipboard|notify|notification|resource|resources|cpu|ram|memory)\b/.test(lower);
  const wantsBrowser = /\b(browser|wikipedia|page|webpage|website|site|navigate|visit|click|scroll|summarize|summary|url|http|https)\b/.test(lower);
  const wantsWeb = /\b(web|search|internet|online|latest|news|paper|papers|research|google|lookup|source|sources|article|articles)\b/.test(lower);
  const wantsLocalDocs = /\b(local|workspace|drive|email|mail|inbox|attachment|calendar|meeting|personal|notes|briefing)\b/.test(lower);
  const wantsProductivity = /\b(email|mail|inbox|calendar|meeting|event|slot|task|tasks|todo|reminder|briefing|preference|schedule|contact|attachment)\b/.test(lower);
  const wantsProc = /\b(exec|command|build|test|shell|npm|node|cargo|process)\b/.test(lower);
  const anyIntent = wantsFs || wantsTime || wantsOs || wantsBrowser || wantsWeb || wantsProductivity || wantsProc;

  const builtInSelected = tools.filter((t) => {
    if (t.name.startsWith("mcp.")) return false;
    if (expanded.has(t.name)) return true;
    if (
      t.name === "read_file" ||
      t.name === "list_directory" ||
      t.name === "find_files" ||
      t.name === "get_current_datetime"
    ) {
      return true;
    }
    if (!anyIntent) return true;

    if (wantsFs && (t.name.includes("file") || t.name.includes("dir") || t.name.includes("path"))) return true;
    if (wantsTime && t.name === "get_current_datetime") return true;
    if (
      wantsOs &&
      (t.name.includes("application") ||
        t.name.includes("window") ||
        t.name.includes("ui_element") ||
        t.name.includes("clipboard") ||
        t.name.includes("notification") ||
        t.name.includes("system_resources") ||
        t.name.includes("display_information") ||
        t.name === "scroll_target")
    ) {
      return true;
    }
    if (
      wantsBrowser &&
      (t.name.includes("browser") ||
        t.name === "read_webpage" ||
        t.name === "fetch_url" ||
        t.name === "inspect_url" ||
        t.name === "scroll_target" ||
        t.name === "open_application")
    ) {
      return true;
    }
    if (
      wantsWeb &&
      (t.name === "web_search" ||
        t.name === "fetch_url" ||
        t.name === "read_webpage" ||
        t.name === "inspect_url" ||
        t.name === "navigate_browser" ||
        t.name === "inspect_browser_page")
    ) {
      return true;
    }
    if (
      wantsProductivity &&
      (t.name.includes("email") ||
        t.name.includes("calendar") ||
        t.name.includes("meeting") ||
        t.name.includes("task") ||
        t.name.includes("briefing") ||
        t.name.includes("contact") ||
        t.name.includes("preference") ||
        t.name.includes("document") ||
        t.name.includes("attachment"))
    ) {
      return true;
    }
    if (wantsLocalDocs && !wantsWeb && (t.name === "search_documents" || t.name === "read_document")) {
      return true;
    }
    if (wantsProc && (t.name.includes("exec") || t.name.includes("process"))) return true;

    // Lexical fallback for any built-in tool whose name/description strongly overlaps the objective
    const toolText = `${t.name} ${t.description}`.toLowerCase();
    for (const tok of objTokens) {
      if (tok.length >= 4 && toolText.includes(tok) && !(wantsWeb && !wantsLocalDocs && t.name === "search_documents")) {
        return true;
      }
    }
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

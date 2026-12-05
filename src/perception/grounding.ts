export type ElementProvenance = "native_a11y" | "browser_dom" | "visual_ocr";

export type InteractionMethod =
  | "browser_semantic"
  | "native_a11y"
  | "visual_grounding"
  | "bounded_coordinate";

export interface UiElementCandidate {
  readonly id: string;
  readonly parentId?: string;
  readonly provenance: ElementProvenance;
  readonly role: string;
  readonly name: string;
  readonly text?: string;
  readonly selector?: string;
  readonly hwnd?: number;
  readonly enabled: boolean;
  readonly visible: boolean;
  readonly focused?: boolean;
  readonly isSensitive?: boolean;
  readonly bounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  readonly supportedActions: readonly string[];
  readonly visualConfidence?: number;
}

export interface GroundingQuery {
  readonly text: string;
  readonly expectedRole?: string;
  readonly contextHint?: string;
}

export interface GroundedCandidate {
  readonly element: UiElementCandidate;
  readonly score: number;
  readonly method: InteractionMethod;
}

export interface GroundingResult {
  readonly resolved?: GroundedCandidate;
  readonly ambiguous: boolean;
  readonly candidates: readonly GroundedCandidate[];
}

export function selectInteractionMethod(el: UiElementCandidate): InteractionMethod {
  if (el.provenance === "browser_dom" && el.selector) {
    return "browser_semantic";
  }
  if (el.provenance === "native_a11y" && el.hwnd && el.supportedActions.length > 0) {
    return "native_a11y";
  }
  if (el.provenance === "visual_ocr" && (el.visualConfidence ?? 0) >= 0.6) {
    return "visual_grounding";
  }
  return "bounded_coordinate";
}

export function scoreUiElement(el: UiElementCandidate, q: GroundingQuery): number {
  const qt = q.text.trim().toLowerCase();
  const label = `${el.name} ${el.text ?? ""}`.trim().toLowerCase();
  let lexical = 0;
  if (qt && label) {
    if (el.name.trim().toLowerCase() === qt) lexical = 1.0;
    else if (label.includes(qt)) lexical = 0.78;
    else {
      const tokens = qt.split(/\s+/).filter(Boolean);
      const hits = tokens.filter((t) => label.includes(t)).length;
      lexical = tokens.length > 0 ? (hits / tokens.length) * 0.6 : 0;
    }
  }

  let roleFit = 0.5;
  if (q.expectedRole) {
    roleFit = el.role.toLowerCase() === q.expectedRole.toLowerCase() ? 1.0 : 0.0;
  }

  let contextScore = 0;
  if (q.contextHint && label.includes(q.contextHint.toLowerCase())) {
    contextScore = 1.0;
  } else if (el.focused) {
    contextScore = 0.5;
  }

  const spatial = el.visible && el.bounds.width > 0 && el.bounds.height > 0 ? 1.0 : 0.0;
  const visual = el.visualConfidence ?? (el.provenance === "visual_ocr" ? 0.5 : 0.8);

  return Number((0.45 * lexical + 0.2 * roleFit + 0.15 * contextScore + 0.1 * spatial + 0.1 * visual).toFixed(4));
}

export function groundUiElement(
  elements: readonly UiElementCandidate[],
  query: GroundingQuery,
): GroundingResult {
  const eligible = elements.filter((e) => e.visible && e.enabled && !e.isSensitive);
  const scored: GroundedCandidate[] = eligible
    .map((element) => ({
      element,
      score: scoreUiElement(element, query),
      method: selectInteractionMethod(element),
    }))
    .filter((c) => c.score >= 0.25)
    .sort((a, b) => b.score - a.score);

  if (scored.length === 0) {
    return { ambiguous: false, candidates: [] };
  }
  const top = scored[0]!;
  const second = scored[1];
  if (second && top.score < 0.92 && top.score - second.score < 0.08) {
    return { ambiguous: true, candidates: scored.slice(0, 5) };
  }
  return { resolved: top, ambiguous: false, candidates: scored.slice(0, 5) };
}

const INTERACTIVE_ROLES = new Set(["button", "textbox", "combobox", "link", "checkbox", "radio", "menuitem"]);

export function compressAccessibilityTree(
  elements: readonly UiElementCandidate[],
  objective: string,
  maxNodes = 40,
): { readonly kept: UiElementCandidate[]; readonly omittedCount: number } {
  const objLower = objective.toLowerCase();
  const objTokens = objLower.split(/\s+/).filter((t) => t.length > 2);

  const ranked = elements
    .map((el) => {
      let priority = 0;
      if (el.focused) priority += 4;
      if (INTERACTIVE_ROLES.has(el.role.toLowerCase())) priority += 3;
      if (el.visible) priority += 2;
      const text = `${el.name} ${el.text ?? ""}`.toLowerCase();
      if (objTokens.some((t) => text.includes(t))) priority += 3;
      return { el, priority };
    })
    .sort((a, b) => b.priority - a.priority);

  const kept = ranked.slice(0, maxNodes).map((x) => x.el);
  return { kept, omittedCount: Math.max(0, elements.length - kept.length) };
}

import { z } from "zod";
import type { NativeWorkerBridge } from "../../native/bridge.js";
import type { IsolatedBrowserRuntime } from "../../perception/browser-runtime.js";
import type { PerceptionEngine } from "../../perception/engine.js";
import { compressAccessibilityTree, groundUiElement } from "../../perception/grounding.js";
import { defineTool, type AnyTool, type ToolAvailabilityStatus } from "../registry/types.js";

export interface PerceptionToolsDeps {
  readonly native: NativeWorkerBridge;
  readonly perception: PerceptionEngine;
  readonly browser: IsolatedBrowserRuntime;
  readonly isNativeAvailable?: () => boolean;
  readonly isBrowserAvailable?: () => boolean;
  readonly isScreenAvailable?: () => boolean;
}

const RecordSchema = z.record(z.string(), z.unknown());

export function createPerceptionTools(deps: PerceptionToolsDeps): AnyTool[] {
  const nativeAvail = (): ToolAvailabilityStatus => {
    const ok = deps.isNativeAvailable
      ? deps.isNativeAvailable()
      : process.platform === "win32" && deps.native.capabilities().nativeWorkerVerified;
    return ok ? { available: true } : { available: false, reason: "Native perception unavailable on this host" };
  };

  const screenAvail = (): ToolAvailabilityStatus => {
    const native = nativeAvail();
    if (!native.available) return native;
    const enabled = deps.isScreenAvailable ? deps.isScreenAvailable() : false;
    return enabled ? { available: true } : { available: false, reason: "Screen capture is disabled by policy" };
  };

  const browserAvail = (): ToolAvailabilityStatus => {
    const ok = deps.isBrowserAvailable ? deps.isBrowserAvailable() : true;
    return ok ? { available: true } : { available: false, reason: "Isolated browser runtime unavailable" };
  };

  const observeWindow = defineTool({
    name: "observe_window",
    description: "Inspect a specific window's accessibility tree (and optionally capture its visual image if authorized).",
    capability: "process.inspect",
    category: "system",
    destructive: false,
    idempotent: true,
    platforms: ["win32"],
    isAvailable: screenAvail,
    inputSchema: z.object({
      hwnd: z.number().int().positive(),
      includeScreenshot: z.boolean().optional(),
      maxNodes: z.number().int().min(10).max(300).optional(),
    }),
    outputSchema: RecordSchema,
    resource: (input) => `perception:window:${input.hwnd}`,
    paths: () => [],
    summary: (input) => `Observe window ${input.hwnd}`,
    execute: async (input) => {
      const snap = await deps.perception.observeWindow({
        hwnd: input.hwnd,
        ...(input.includeScreenshot !== undefined ? { includeScreenshot: input.includeScreenshot } : {}),
        ...(input.maxNodes !== undefined ? { maxNodes: input.maxNodes } : {}),
      });
      return {
        summary: `Observed window ${input.hwnd} (${snap.elements.length} elements, obs=${snap.observationId})`,
        data: {
          observationId: snap.observationId,
          stateVersion: snap.stateVersion,
          stateHash: snap.stateHash,
          elementCount: snap.elements.length,
          elements: snap.elements.slice(0, 50),
          hasImage: Boolean(snap.imageBase64),
        },
        evidence: [{ kind: "external_result", detail: { observationId: snap.observationId, stateHash: snap.stateHash } }],
      };
    },
  });

  const captureScreenRegion = defineTool({
    name: "capture_screen_region",
    description: "Capture an explicit authorized screen region or window image (disabled unless allowScreenCapture=true).",
    capability: "screen",
    category: "system",
    destructive: false,
    idempotent: true,
    platforms: ["win32"],
    isAvailable: screenAvail,
    inputSchema: z.object({
      hwnd: z.number().int().positive().optional(),
      region: z
        .object({
          x: z.number().int(),
          y: z.number().int(),
          width: z.number().int().min(1).max(2560),
          height: z.number().int().min(1).max(1440),
        })
        .optional(),
    }),
    outputSchema: RecordSchema,
    resource: (input) => (input.hwnd ? `screen:hwnd:${input.hwnd}` : "screen:region"),
    paths: () => [],
    summary: (input) => (input.hwnd ? `Capture window ${input.hwnd}` : "Capture authorized screen region"),
    execute: async (input) => {
      if (deps.native.getState() !== "ready") await deps.native.start();
      const res = await deps.native.request("perception.capture_screen", {
        ...(input.hwnd ? { hwnd: input.hwnd } : {}),
        ...(input.region ? { region: input.region } : {}),
      });
      if (!res.ok) throw new Error(res.error?.message ?? "Screen capture failed");
      return {
        summary: `Captured ${String(res.payload?.["mimeType"] ?? "image")} (${String(res.payload?.["byteLength"] ?? 0)} bytes)`,
        data: res.payload ?? {},
        evidence: [{ kind: "external_result", detail: { byteLength: res.payload?.["byteLength"] ?? 0 } }],
      };
    },
  });

  const inspectAccessibilityTree = defineTool({
    name: "inspect_accessibility_tree",
    description: "Extract a compressed, objective-relevant accessibility tree for a window (redacts password controls).",
    capability: "process.inspect",
    category: "system",
    destructive: false,
    idempotent: true,
    platforms: ["win32"],
    isAvailable: screenAvail,
    inputSchema: z.object({
      hwnd: z.number().int().positive(),
      objective: z.string().max(300).optional(),
      maxNodes: z.number().int().min(5).max(150).optional(),
    }),
    outputSchema: RecordSchema,
    resource: (input) => `a11y:hwnd:${input.hwnd}`,
    paths: () => [],
    summary: (input) => `Inspect accessibility tree for window ${input.hwnd}`,
    execute: async (input) => {
      const snap = await deps.perception.observeWindow({ hwnd: input.hwnd, maxNodes: 150 });
      const compressed = compressAccessibilityTree(snap.elements, input.objective ?? "", input.maxNodes ?? 40);
      return {
        summary: `Accessibility tree: ${compressed.kept.length} kept, ${compressed.omittedCount} omitted (obs=${snap.observationId})`,
        data: {
          observationId: snap.observationId,
          kept: compressed.kept,
          omittedCount: compressed.omittedCount,
        },
        evidence: [{ kind: "external_result", detail: { observationId: snap.observationId } }],
      };
    },
  });

  const findUiElement = defineTool({
    name: "find_ui_element",
    description: "Ground a UI element target inside an existing fresh observation using hybrid lexical/role/context/spatial scoring.",
    capability: "process.inspect",
    category: "system",
    destructive: false,
    idempotent: true,
    isAvailable: () => ({ available: true }),
    inputSchema: z.object({
      observationId: z.string().min(1).max(120),
      query: z.string().min(1).max(200),
      expectedRole: z.string().max(50).optional(),
    }),
    outputSchema: RecordSchema,
    resource: (input) => `ground:${input.observationId}`,
    paths: () => [],
    summary: (input) => `Find UI element "${input.query}" in ${input.observationId}`,
    execute: async (input) => {
      const snap = deps.perception.assertFreshObservation(input.observationId);
      const result = groundUiElement(snap.elements, {
        text: input.query,
        ...(input.expectedRole ? { expectedRole: input.expectedRole } : {}),
      });
      return {
        summary: result.resolved
          ? `Grounded "${result.resolved.element.name}" (${result.resolved.method}, score=${result.resolved.score})`
          : result.ambiguous
            ? `Ambiguous UI target "${input.query}" (${result.candidates.length} candidates)`
            : `No UI element matched "${input.query}"`,
        data: result,
        evidence: [{ kind: "external_result", detail: { ambiguous: result.ambiguous, resolvedId: result.resolved?.element.id ?? null } }],
      };
    },
  });

  const invokeUiElement = defineTool({
    name: "invoke_ui_element",
    description: "Invoke a semantic accessibility action (invoke, focus, set_value) bound to a fresh observationId.",
    capability: "app.control",
    category: "system",
    destructive: false,
    idempotent: false,
    platforms: ["win32"],
    isAvailable: screenAvail,
    inputSchema: z.object({
      observationId: z.string().min(1).max(120),
      hwnd: z.number().int().positive(),
      action: z.enum(["invoke", "focus", "set_value"]),
      value: z.string().max(1000).optional(),
    }),
    outputSchema: RecordSchema,
    resource: (input) => `a11y:invoke:${input.hwnd}`,
    paths: () => [],
    summary: (input) => `Invoke ${input.action} on element ${input.hwnd}`,
    execute: async (input) => {
      deps.perception.assertFreshObservation(input.observationId);
      const res = await deps.native.request("perception.a11y_invoke", {
        hwnd: input.hwnd,
        action: input.action,
        ...(input.value !== undefined ? { value: input.value } : {}),
      });
      if (!res.ok) throw new Error(res.error?.message ?? "Accessibility invocation failed");
      deps.perception.invalidateAll();
      return {
        summary: `Invoked ${input.action} on element ${input.hwnd}`,
        data: res.payload ?? {},
        evidence: [{ kind: "external_result", detail: res.payload ?? {} }],
      };
    },
  });

  const navigateBrowser = defineTool({
    name: "navigate_browser",
    description: "Navigate the isolated browser runtime to an authorized HTTP/HTTPS URL.",
    capability: "network",
    category: "system",
    destructive: false,
    idempotent: true,
    isAvailable: browserAvail,
    inputSchema: z.object({ url: z.string().url().max(2048) }),
    outputSchema: RecordSchema,
    resource: (input) => input.url,
    paths: () => [],
    summary: (input) => `Navigate isolated browser to ${input.url}`,
    execute: async (input) => {
      const res = await deps.browser.navigate(input.url);
      deps.perception.invalidateAll();
      return {
        summary: `Navigated to "${res.title}" (${res.url})`,
        data: res,
        evidence: [{ kind: "external_result", detail: res }],
      };
    },
  });

  const inspectBrowserPage = defineTool({
    name: "inspect_browser_page",
    description: "Extract structured DOM/accessibility elements and untrusted text from the isolated browser page.",
    capability: "network",
    category: "system",
    destructive: false,
    idempotent: true,
    isAvailable: browserAvail,
    inputSchema: z.object({}),
    outputSchema: RecordSchema,
    resource: () => "browser:page",
    paths: () => [],
    summary: () => "Inspect isolated browser page",
    execute: async () => {
      const snap = await deps.perception.observeBrowserPage();
      return {
        summary: `Inspected browser page ${snap.browserUrl ?? ""} (${snap.elements.length} elements, obs=${snap.observationId})`,
        data: {
          observationId: snap.observationId,
          url: snap.browserUrl,
          visibleText: snap.visibleText.slice(0, 1500),
          elements: snap.elements.slice(0, 50),
          untrusted: true,
        },
        evidence: [{ kind: "external_result", detail: { observationId: snap.observationId } }],
      };
    },
  });

  const interactBrowserElement = defineTool({
    name: "interact_browser_element",
    description: "Click or fill a validated element in the isolated browser bound to a fresh observationId.",
    capability: "app.control",
    category: "system",
    destructive: true,
    idempotent: false,
    isAvailable: browserAvail,
    inputSchema: z.object({
      observationId: z.string().min(1).max(120),
      selector: z.string().min(1).max(200),
      action: z.enum(["click", "fill"]),
      value: z.string().max(1000).optional(),
    }),
    outputSchema: RecordSchema,
    resource: (input) => `browser:${input.selector}`,
    paths: () => [],
    summary: (input) => `Browser ${input.action} on "${input.selector}"`,
    execute: async (input) => {
      deps.perception.assertFreshObservation(input.observationId);
      const res =
        input.action === "click"
          ? await deps.browser.clickElement(input.selector)
          : await deps.browser.fillElement(input.selector, input.value ?? "");
      deps.perception.invalidateAll();
      return {
        summary: `Executed browser ${input.action} on ${input.selector}`,
        data: res,
        evidence: [{ kind: "external_result", detail: res }],
      };
    },
  });

  const scrollTarget = defineTool({
    name: "scroll_target",
    description: "Scroll the active isolated browser page vertically.",
    capability: "app.control",
    category: "system",
    destructive: false,
    idempotent: false,
    isAvailable: browserAvail,
    inputSchema: z.object({ deltaY: z.number().int().min(-5000).max(5000) }),
    outputSchema: RecordSchema,
    resource: () => "browser:scroll",
    paths: () => [],
    summary: (input) => `Scroll browser by ${input.deltaY}px`,
    execute: async (input) => {
      const res = await deps.browser.scroll(input.deltaY);
      deps.perception.invalidateAll();
      return {
        summary: `Scrolled to y=${res.scrollY}`,
        data: res,
        evidence: [{ kind: "external_result", detail: res }],
      };
    },
  });

  return [
    observeWindow,
    captureScreenRegion,
    inspectAccessibilityTree,
    findUiElement,
    invokeUiElement,
    navigateBrowser,
    inspectBrowserPage,
    interactBrowserElement,
    scrollTarget,
  ];
}

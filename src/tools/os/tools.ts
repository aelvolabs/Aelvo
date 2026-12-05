import { z } from "zod";
import type { NativeWorkerBridge } from "../../native/bridge.js";
import type { NativeOsService } from "../../native/os-service.js";
import { defineTool, type AnyTool, type ToolAvailabilityStatus } from "../registry/types.js";

export interface OsToolsDeps {
  readonly os: NativeOsService;
  readonly native: NativeWorkerBridge;
  readonly isAvailable?: () => boolean;
}

const RecordSchema = z.record(z.string(), z.unknown());

export function createOsTools(deps: OsToolsDeps): AnyTool[] {
  const checkAvail = (): ToolAvailabilityStatus => {
    const ok = deps.isAvailable
      ? deps.isAvailable()
      : process.platform === "win32" && deps.native.capabilities().nativeWorkerVerified;
    return ok
      ? { available: true }
      : { available: false, reason: "Native OS worker is unavailable on this platform" };
  };

  const listApplications = defineTool({
    name: "list_applications",
    description: "Discover installed desktop applications on the host OS without scanning private user files.",
    capability: "process.inspect",
    category: "system",
    destructive: false,
    idempotent: true,
    platforms: ["win32"],
    isAvailable: checkAvail,
    inputSchema: z.object({
      forceRefresh: z.boolean().optional(),
      query: z.string().max(120).optional(),
    }),
    outputSchema: z.object({ applications: z.array(RecordSchema) }),
    resource: () => "os:applications",
    paths: () => [],
    summary: (input) => (input.query ? `List installed applications matching "${input.query}"` : "List installed applications"),
    execute: async (input): Promise<{ summary: string; data: unknown; evidence: { kind: "external_result"; detail: Record<string, unknown> }[] }> => {
      const apps = await deps.os.listApplications(input.forceRefresh === true);
      const q = input.query?.trim().toLowerCase();
      const filtered = q ? apps.filter((a) => a.name.toLowerCase().includes(q) || a.id.toLowerCase().includes(q)) : apps;
      return {
        summary: `Found ${filtered.length} application(s).`,
        data: { applications: filtered.slice(0, 100) },
        evidence: [{ kind: "external_result", detail: { count: filtered.length } }],
      };
    },
  });

  const openApplication = defineTool({
    name: "open_application",
    description: "Resolve and launch an authorized desktop application by name or ID (no shell execution).",
    capability: "app.control",
    category: "system",
    destructive: false,
    idempotent: false,
    platforms: ["win32"],
    isAvailable: checkAvail,
    inputSchema: z.object({
      query: z.string().min(1).max(200),
      args: z.array(z.string().max(200)).max(8).optional(),
    }),
    outputSchema: RecordSchema,
    resource: (input) => `os:app:${input.query}`,
    paths: () => [],
    summary: (input) => `Open application "${input.query}"`,
    execute: async (input): Promise<{ summary: string; data: unknown; evidence: { kind: "external_result"; detail: Record<string, unknown> }[] }> => {
      const resolved = await deps.os.resolveApplication(input.query);
      if (resolved.ambiguous) {
        return {
          summary: `Ambiguous application "${input.query}"; candidates: ${resolved.candidates.map((c) => c.app.name).join(", ")}`,
          data: { ambiguous: true, candidates: resolved.candidates },
          evidence: [{ kind: "external_result", detail: { ambiguous: true } }],
        };
      }
      if (!resolved.resolved) {
        throw new Error(`No matching installed application found for "${input.query}"`);
      }
      const launched = await deps.os.launchApplication(resolved.resolved.launchTarget, input.args ?? []);
      return {
        summary: `Launched ${resolved.resolved.name}`,
        data: { app: resolved.resolved, ...launched },
        evidence: [{ kind: "external_result", detail: { appId: resolved.resolved.id, ...launched } }],
      };
    },
  });

  const listRunningApplications = defineTool({
    name: "list_running_applications",
    description: "List running applications with PID, start time, window count, and foreground status (no command lines).",
    capability: "process.inspect",
    category: "system",
    destructive: false,
    idempotent: true,
    platforms: ["win32"],
    isAvailable: checkAvail,
    inputSchema: z.object({ userFacingOnly: z.boolean().optional() }),
    outputSchema: z.object({ running: z.array(RecordSchema) }),
    resource: () => "os:running",
    paths: () => [],
    summary: () => "List running applications",
    execute: async (input): Promise<{ summary: string; data: unknown; evidence: { kind: "external_result"; detail: Record<string, unknown> }[] }> => {
      const all = await deps.os.listRunningApplications();
      const running = input.userFacingOnly === false ? all : all.filter((r) => r.isUserFacing);
      return {
        summary: `Observed ${running.length} running application(s).`,
        data: { running: running.slice(0, 100) },
        evidence: [{ kind: "external_result", detail: { count: running.length } }],
      };
    },
  });

  const getActiveApplication = defineTool({
    name: "get_active_application",
    description: "Get the currently focused foreground window and application.",
    capability: "process.inspect",
    category: "system",
    destructive: false,
    idempotent: true,
    platforms: ["win32"],
    isAvailable: checkAvail,
    inputSchema: z.object({}),
    outputSchema: RecordSchema,
    resource: () => "os:active_app",
    paths: () => [],
    summary: () => "Inspect active foreground application",
    execute: async (): Promise<{ summary: string; data: unknown; evidence: { kind: "external_result"; detail: Record<string, unknown> }[] }> => {
      const windows = await deps.os.listWindows(false);
      const active = windows.find((w) => w.focused) ?? null;
      return {
        summary: active ? `Active window: ${active.title} (pid=${active.pid})` : "No focused visible window",
        data: { activeWindow: active },
        evidence: [{ kind: "external_result", detail: { hwnd: active?.hwnd ?? null } }],
      };
    },
  });

  const focusApplication = defineTool({
    name: "focus_application",
    description: "Focus a running application window by PID or title substring.",
    capability: "app.control",
    category: "system",
    destructive: false,
    idempotent: true,
    platforms: ["win32"],
    isAvailable: checkAvail,
    inputSchema: z.object({
      pid: z.number().int().positive().optional(),
      titleQuery: z.string().min(1).max(200).optional(),
    }),
    outputSchema: RecordSchema,
    resource: (input) => `os:focus:${input.pid ?? input.titleQuery ?? "unknown"}`,
    paths: () => [],
    summary: (input) => `Focus application (${input.pid ?? input.titleQuery ?? ""})`,
    execute: async (input): Promise<{ summary: string; data: unknown; evidence: { kind: "external_result"; detail: Record<string, unknown> }[] }> => {
      const windows = await deps.os.listWindows(false);
      const match = windows.find((w) => {
        if (input.pid !== undefined && w.pid === input.pid) return true;
        if (input.titleQuery && w.title.toLowerCase().includes(input.titleQuery.toLowerCase())) return true;
        return false;
      });
      if (!match) {
        throw new Error("No matching visible window found to focus");
      }
      const res = await deps.os.manageWindow(match.hwnd, "focus");
      return {
        summary: `Focused "${match.title}" (focused=${String(res["focused"])})`,
        data: res,
        evidence: [{ kind: "external_result", detail: res }],
      };
    },
  });

  const closeApplication = defineTool({
    name: "close_application",
    description: "Request graceful closure (WM_CLOSE) or force termination of a non-system application PID.",
    capability: "app.control",
    category: "system",
    destructive: true,
    idempotent: false,
    platforms: ["win32"],
    isAvailable: checkAvail,
    inputSchema: z.object({
      pid: z.number().int().positive(),
      force: z.boolean().optional(),
    }),
    outputSchema: RecordSchema,
    resource: (input) => `os:pid:${input.pid}`,
    paths: () => [],
    summary: (input) => `${input.force ? "Force terminate" : "Gracefully close"} PID ${input.pid}`,
    execute: async (input): Promise<{ summary: string; data: unknown; evidence: { kind: "external_result"; detail: Record<string, unknown> }[] }> => {
      const res = await deps.os.closeApplication(input.pid, input.force === true);
      return {
        summary: `Close requested for PID ${input.pid}`,
        data: res,
        evidence: [{ kind: "external_result", detail: res }],
      };
    },
  });

  const listWindows = defineTool({
    name: "list_windows",
    description: "Enumerate visible top-level windows with bounds, minimized/maximized/focus state, and display ID.",
    capability: "process.inspect",
    category: "system",
    destructive: false,
    idempotent: true,
    platforms: ["win32"],
    isAvailable: checkAvail,
    inputSchema: z.object({ includeUntitled: z.boolean().optional() }),
    outputSchema: z.object({ windows: z.array(RecordSchema) }),
    resource: () => "os:windows",
    paths: () => [],
    summary: () => "List desktop windows",
    execute: async (input): Promise<{ summary: string; data: unknown; evidence: { kind: "external_result"; detail: Record<string, unknown> }[] }> => {
      const windows = await deps.os.listWindows(input.includeUntitled === true);
      return {
        summary: `Enumerated ${windows.length} window(s).`,
        data: { windows: windows.slice(0, 100) },
        evidence: [{ kind: "external_result", detail: { count: windows.length } }],
      };
    },
  });

  const manageWindow = defineTool({
    name: "manage_window",
    description: "Focus, minimize, maximize, restore, or move/resize a specific window handle.",
    capability: "app.control",
    category: "system",
    destructive: false,
    idempotent: false,
    platforms: ["win32"],
    isAvailable: checkAvail,
    inputSchema: z.object({
      hwnd: z.number().int().positive(),
      action: z.enum(["focus", "minimize", "maximize", "restore", "move_resize"]),
      bounds: z
        .object({
          x: z.number().int(),
          y: z.number().int(),
          width: z.number().int().min(80),
          height: z.number().int().min(60),
        })
        .optional(),
    }),
    outputSchema: RecordSchema,
    resource: (input) => `os:hwnd:${input.hwnd}`,
    paths: () => [],
    summary: (input) => `Window ${input.action} on hwnd ${input.hwnd}`,
    execute: async (input): Promise<{ summary: string; data: unknown; evidence: { kind: "external_result"; detail: Record<string, unknown> }[] }> => {
      const res = await deps.os.manageWindow(input.hwnd, input.action, input.bounds);
      return {
        summary: `Executed ${input.action} on window ${input.hwnd}`,
        data: res,
        evidence: [{ kind: "external_result", detail: res }],
      };
    },
  });

  const arrangeWindows = defineTool({
    name: "arrange_windows",
    description: "Arrange selected window handles into side_by_side, two_column, grid, or primary_secondary layouts.",
    capability: "app.control",
    category: "system",
    destructive: false,
    idempotent: false,
    platforms: ["win32"],
    isAvailable: checkAvail,
    inputSchema: z.object({
      hwnds: z.array(z.number().int().positive()).min(1).max(8),
      layout: z.enum(["side_by_side", "two_column", "grid", "primary_secondary"]),
      displayId: z.string().max(64).optional(),
    }),
    outputSchema: z.object({ results: z.array(RecordSchema) }),
    resource: () => "os:windows:arrange",
    paths: () => [],
    summary: (input) => `Arrange ${input.hwnds.length} window(s) in ${input.layout} layout`,
    execute: async (input): Promise<{ summary: string; data: unknown; evidence: { kind: "external_result"; detail: Record<string, unknown> }[] }> => {
      const results = await deps.os.arrangeWindows(input.hwnds, input.layout, input.displayId);
      return {
        summary: `Arranged ${results.length} window(s) in ${input.layout} layout`,
        data: { results },
        evidence: [{ kind: "external_result", detail: { count: results.length, layout: input.layout } }],
      };
    },
  });

  const getSystemResources = defineTool({
    name: "get_system_resources",
    description: "Observe real native CPU %, memory, battery/AC power, disk availability, uptime, and display count.",
    capability: "process.inspect",
    category: "system",
    destructive: false,
    idempotent: true,
    platforms: ["win32"],
    isAvailable: checkAvail,
    inputSchema: z.object({}),
    outputSchema: RecordSchema,
    resource: () => "os:resources",
    paths: () => [],
    summary: () => "Observe native system resources",
    execute: async (): Promise<{ summary: string; data: unknown; evidence: { kind: "external_result"; detail: Record<string, unknown> }[] }> => {
      if (deps.native.getState() !== "ready") {
        await deps.native.start();
      }
      const res = await deps.native.request("system.resources");
      return {
        summary: `System resources observed (CPU=${String(res.payload?.["cpuPercent"] ?? "n/a")}%, availRAM=${String(res.payload?.["availableMemoryBytes"] ?? "n/a")})`,
        data: res.payload ?? {},
        evidence: [{ kind: "external_result", detail: res.payload ?? {} }],
      };
    },
  });

  const getDisplayInformation = defineTool({
    name: "get_display_information",
    description: "Inspect attached monitors, display bounds, work areas, and primary display.",
    capability: "process.inspect",
    category: "system",
    destructive: false,
    idempotent: true,
    platforms: ["win32"],
    isAvailable: checkAvail,
    inputSchema: z.object({}),
    outputSchema: z.object({ displays: z.array(RecordSchema) }),
    resource: () => "os:displays",
    paths: () => [],
    summary: () => "Inspect display configuration",
    execute: async (): Promise<{ summary: string; data: unknown; evidence: { kind: "external_result"; detail: Record<string, unknown> }[] }> => {
      const displays = await deps.os.listDisplays();
      return {
        summary: `Detected ${displays.length} display(s).`,
        data: { displays },
        evidence: [{ kind: "external_result", detail: { count: displays.length } }],
      };
    },
  });

  const readClipboard = defineTool({
    name: "read_clipboard",
    description: "Read bounded plain text from the OS clipboard (treated as untrusted sensitive data).",
    capability: "clipboard",
    category: "system",
    destructive: false,
    idempotent: true,
    platforms: ["win32"],
    isAvailable: checkAvail,
    inputSchema: z.object({ maxBytes: z.number().int().min(128).max(262_144).optional() }),
    outputSchema: RecordSchema,
    resource: () => "os:clipboard",
    paths: () => [],
    summary: () => "Read OS clipboard text",
    execute: async (input): Promise<{ summary: string; data: unknown; evidence: { kind: "external_result"; detail: Record<string, unknown> }[] }> => {
      const snap = await deps.os.readClipboard(input.maxBytes ?? 65_536);
      return {
        summary: `Read clipboard (${snap.byteLength} bytes, seq=${snap.sequenceNumber})`,
        data: snap,
        evidence: [{ kind: "external_result", detail: { byteLength: snap.byteLength, sequenceNumber: snap.sequenceNumber } }],
      };
    },
  });

  const writeClipboard = defineTool({
    name: "write_clipboard",
    description: "Write bounded plain text to the OS clipboard and verify clipboard sequence update.",
    capability: "clipboard",
    category: "system",
    destructive: true,
    idempotent: false,
    platforms: ["win32"],
    isAvailable: checkAvail,
    inputSchema: z.object({ text: z.string().max(262_144) }),
    outputSchema: RecordSchema,
    resource: () => "os:clipboard",
    paths: () => [],
    summary: (input) => `Write ${input.text.length} chars to OS clipboard`,
    execute: async (input): Promise<{ summary: string; data: unknown; evidence: { kind: "external_result"; detail: Record<string, unknown> }[] }> => {
      const res = await deps.os.writeClipboard(input.text);
      return {
        summary: `Wrote ${input.text.length} chars to clipboard`,
        data: res,
        evidence: [{ kind: "external_result", detail: res }],
      };
    },
  });

  const showNotification = defineTool({
    name: "show_notification",
    description: "Submit a native OS notification toast.",
    capability: "notification",
    category: "system",
    destructive: false,
    idempotent: false,
    platforms: ["win32"],
    isAvailable: checkAvail,
    inputSchema: z.object({
      title: z.string().min(1).max(120),
      body: z.string().min(1).max(500),
    }),
    outputSchema: RecordSchema,
    resource: () => "os:notification",
    paths: () => [],
    summary: (input) => `Show native notification "${input.title}"`,
    execute: async (input): Promise<{ summary: string; data: unknown; evidence: { kind: "external_result"; detail: Record<string, unknown> }[] }> => {
      const res = await deps.os.showNotification(input.title, input.body);
      return {
        summary: `Notification submitted (submitted=${String(res["submitted"])})`,
        data: res,
        evidence: [{ kind: "external_result", detail: res }],
      };
    },
  });

  return [
    listApplications,
    openApplication,
    listRunningApplications,
    getActiveApplication,
    focusApplication,
    closeApplication,
    listWindows,
    manageWindow,
    arrangeWindows,
    getSystemResources,
    getDisplayInformation,
    readClipboard,
    writeClipboard,
    showNotification,
  ];
}

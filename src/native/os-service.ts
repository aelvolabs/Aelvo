import { AelvoError } from "../shared/errors/index.js";
import type { VoiceSessionController } from "../voice/session-controller.js";
import type { NativeWorkerBridge } from "./bridge.js";

export interface DiscoveredApp {
  readonly id: string;
  readonly name: string;
  readonly launchTarget: string;
  readonly executablePath?: string;
  readonly source: string;
  readonly category: string;
  readonly available: boolean;
}

export interface RunningApp {
  readonly pid: number;
  readonly startTime100ns: number;
  readonly name: string;
  readonly executablePath?: string;
  readonly windowCount: number;
  readonly isForeground: boolean;
  readonly isUserFacing: boolean;
}

export interface DisplayBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface DisplayInfo {
  readonly id: string;
  readonly name: string;
  readonly bounds: DisplayBounds;
  readonly workArea: DisplayBounds;
  readonly isPrimary: boolean;
}

export interface WindowInfo {
  readonly hwnd: number;
  readonly pid: number;
  readonly title: string;
  readonly bounds: DisplayBounds;
  readonly visible: boolean;
  readonly minimized: boolean;
  readonly maximized: boolean;
  readonly focused: boolean;
  readonly displayId: string;
}

export interface ClipboardSnapshot {
  readonly text: string | null;
  readonly sequenceNumber: number;
  readonly byteLength: number;
  readonly truncated: boolean;
  readonly formats: readonly string[];
}

export type WindowLayoutKind = "side_by_side" | "two_column" | "grid" | "primary_secondary";

export interface AppResolutionResult {
  readonly resolved?: DiscoveredApp;
  readonly ambiguous: boolean;
  readonly candidates: readonly { app: DiscoveredApp; score: number }[];
}

const DEFAULT_ALIASES: Record<string, readonly string[]> = {
  browser: ["chrome", "google chrome", "microsoft edge", "msedge", "firefox", "brave"],
  editor: ["visual studio code", "code", "notepad++", "notepad", "cursor"],
  notes: ["notepad", "obsidian", "onenote", "notion"],
  calculator: ["calculator", "calc"],
  terminal: ["windows terminal", "wt"],
  files: ["file explorer", "explorer"],
};

export function scoreApplicationMatch(
  app: DiscoveredApp,
  query: string,
  runningNames: ReadonlySet<string>,
  preferences: Readonly<Record<string, string>> = {},
): number {
  const q = query.trim().toLowerCase();
  const name = app.name.toLowerCase();
  const id = app.id.toLowerCase();
  if (!q) return 0;

  let nameMatch = 0;
  if (name === q || id === q) {
    nameMatch = 1.0;
  } else if (name.startsWith(q)) {
    nameMatch = 0.85;
  } else if (name.includes(q)) {
    nameMatch = 0.65;
  } else {
    // Simple token overlap
    const qTokens = q.split(/\s+/);
    const hits = qTokens.filter((t) => name.includes(t)).length;
    nameMatch = qTokens.length > 0 ? (hits / qTokens.length) * 0.5 : 0;
  }

  let aliasMatch = 0;
  const aliases = DEFAULT_ALIASES[q] ?? [];
  for (const a of aliases) {
    if (name === a || name.includes(a)) {
      aliasMatch = 1.0;
      break;
    }
  }

  const prefTarget = preferences[q]?.toLowerCase();
  const prefMatch = prefTarget && (id === prefTarget || name === prefTarget) ? 1.0 : 0;
  const isRunning = runningNames.has(name) || (app.executablePath ? runningNames.has(app.executablePath.toLowerCase()) : false);

  return Number((0.55 * nameMatch + 0.25 * aliasMatch + 0.12 * prefMatch + 0.08 * (isRunning ? 1 : 0)).toFixed(4));
}

export function computeWindowLayout(
  count: number,
  workArea: DisplayBounds,
  layout: WindowLayoutKind,
): DisplayBounds[] {
  if (count <= 0) return [];
  const minW = Math.min(320, workArea.width);
  const minH = Math.min(240, workArea.height);
  const out: DisplayBounds[] = [];

  if (layout === "side_by_side" || layout === "two_column") {
    const cols = Math.min(2, count);
    const rows = Math.ceil(count / cols);
    const colW = Math.max(minW, Math.floor(workArea.width / cols));
    const rowH = Math.max(minH, Math.floor(workArea.height / rows));
    for (let i = 0; i < count; i++) {
      const c = i % cols;
      const r = Math.floor(i / cols);
      out.push({
        x: workArea.x + c * colW,
        y: workArea.y + r * rowH,
        width: colW,
        height: rowH,
      });
    }
    return out;
  }

  if (layout === "primary_secondary" && count >= 2) {
    const primaryW = Math.max(minW, Math.floor(workArea.width * 0.62));
    const secondaryW = Math.max(minW, workArea.width - primaryW);
    out.push({ x: workArea.x, y: workArea.y, width: primaryW, height: workArea.height });
    const secCount = count - 1;
    const secH = Math.max(minH, Math.floor(workArea.height / secCount));
    for (let i = 0; i < secCount; i++) {
      out.push({
        x: workArea.x + primaryW,
        y: workArea.y + i * secH,
        width: secondaryW,
        height: secH,
      });
    }
    return out;
  }

  // Grid layout
  const cols = Math.ceil(Math.sqrt(count));
  const rows = Math.ceil(count / cols);
  const cellW = Math.max(minW, Math.floor(workArea.width / cols));
  const cellH = Math.max(minH, Math.floor(workArea.height / rows));
  for (let i = 0; i < count; i++) {
    const c = i % cols;
    const r = Math.floor(i / cols);
    out.push({
      x: workArea.x + c * cellW,
      y: workArea.y + r * cellH,
      width: cellW,
      height: cellH,
    });
  }
  return out;
}

export class NativeOsService {
  private cachedApps: { at: number; items: DiscoveredApp[] } | undefined;
  private readonly cacheTtlMs = 60_000;
  private readonly hotkeyActions = new Map<string, string>();
  private unsubHotkeys: (() => void) | undefined;

  constructor(private readonly bridge: NativeWorkerBridge) {}

  private async ensureReady(): Promise<void> {
    if (this.bridge.getState() !== "ready") {
      await this.bridge.start();
    }
    if (this.bridge.getState() !== "ready") {
      throw new AelvoError("TOOL_UNAVAILABLE", "Native worker is unavailable on this host");
    }
  }

  async listApplications(forceRefresh = false): Promise<DiscoveredApp[]> {
    if (!forceRefresh && this.cachedApps && Date.now() - this.cachedApps.at < this.cacheTtlMs) {
      return this.cachedApps.items;
    }
    await this.ensureReady();
    const res = await this.bridge.request("os.applications_list");
    if (!res.ok) {
      throw new AelvoError("EXECUTION_FAILED", res.error?.message ?? "Failed to list applications");
    }
    const items = (res.payload?.["applications"] as DiscoveredApp[] | undefined) ?? [];
    this.cachedApps = { at: Date.now(), items };
    return items;
  }

  async listRunningApplications(): Promise<RunningApp[]> {
    await this.ensureReady();
    const res = await this.bridge.request("os.applications_running");
    if (!res.ok) {
      throw new AelvoError("EXECUTION_FAILED", res.error?.message ?? "Failed to list running applications");
    }
    return (res.payload?.["running"] as RunningApp[] | undefined) ?? [];
  }

  async resolveApplication(
    query: string,
    preferences: Readonly<Record<string, string>> = {},
    catalogOverride?: readonly DiscoveredApp[],
  ): Promise<AppResolutionResult> {
    const apps = catalogOverride ?? (await this.listApplications());
    let runningNames = new Set<string>();
    if (!catalogOverride) {
      try {
        const running = await this.listRunningApplications();
        runningNames = new Set(
          running.flatMap((r) => [
            r.name.toLowerCase(),
            r.name.replace(/\.exe$/i, "").toLowerCase(),
            ...(r.executablePath ? [r.executablePath.toLowerCase()] : []),
          ]),
        );
      } catch {
        // Non-fatal if running list unavailable
      }
    }

    const scored = apps
      .filter((a) => a.available)
      .map((app) => ({ app, score: scoreApplicationMatch(app, query, runningNames, preferences) }))
      .filter((x) => x.score >= 0.2)
      .sort((a, b) => b.score - a.score);

    if (scored.length === 0) {
      return { ambiguous: false, candidates: [] };
    }
    const top = scored[0]!;
    const second = scored[1];
    if (second && top.score < 0.95 && top.score - second.score < 0.12) {
      return { ambiguous: true, candidates: scored.slice(0, 3) };
    }
    return { resolved: top.app, ambiguous: false, candidates: scored.slice(0, 3) };
  }

  async launchApplication(target: string, args: readonly string[] = []): Promise<Record<string, unknown>> {
    await this.ensureReady();
    const res = await this.bridge.request("os.application_launch", { target, args: [...args] });
    if (!res.ok) {
      throw new AelvoError("EXECUTION_FAILED", res.error?.message ?? "Failed to launch application");
    }
    this.cachedApps = undefined;
    return res.payload ?? {};
  }

  async closeApplication(pid: number, force = false): Promise<Record<string, unknown>> {
    await this.ensureReady();
    const res = await this.bridge.request("os.application_close", { pid, force });
    if (!res.ok) {
      throw new AelvoError("EXECUTION_FAILED", res.error?.message ?? "Failed to close application");
    }
    return res.payload ?? {};
  }

  async listDisplays(): Promise<DisplayInfo[]> {
    await this.ensureReady();
    const res = await this.bridge.request("os.displays_list");
    if (!res.ok) {
      throw new AelvoError("EXECUTION_FAILED", res.error?.message ?? "Failed to list displays");
    }
    return (res.payload?.["displays"] as DisplayInfo[] | undefined) ?? [];
  }

  async listWindows(includeUntitled = false): Promise<WindowInfo[]> {
    await this.ensureReady();
    const res = await this.bridge.request("os.windows_list", { includeUntitled });
    if (!res.ok) {
      throw new AelvoError("EXECUTION_FAILED", res.error?.message ?? "Failed to list windows");
    }
    return (res.payload?.["windows"] as WindowInfo[] | undefined) ?? [];
  }

  async manageWindow(
    hwnd: number,
    action: "focus" | "minimize" | "maximize" | "restore" | "move_resize",
    bounds?: DisplayBounds,
  ): Promise<Record<string, unknown>> {
    await this.ensureReady();
    const res = await this.bridge.request("os.window_manage", {
      hwnd,
      action,
      ...(bounds ? { bounds } : {}),
    });
    if (!res.ok) {
      throw new AelvoError("EXECUTION_FAILED", res.error?.message ?? "Failed to manage window");
    }
    return res.payload ?? {};
  }

  async arrangeWindows(
    hwnds: readonly number[],
    layout: WindowLayoutKind,
    displayId?: string,
  ): Promise<Array<Record<string, unknown>>> {
    const displays = await this.listDisplays();
    const targetDisplay =
      (displayId ? displays.find((d) => d.id === displayId) : undefined) ??
      displays.find((d) => d.isPrimary) ??
      displays[0];
    if (!targetDisplay) {
      throw new AelvoError("EXECUTION_FAILED", "No active display available");
    }
    const rects = computeWindowLayout(hwnds.length, targetDisplay.workArea, layout);
    const results: Array<Record<string, unknown>> = [];
    for (let i = 0; i < hwnds.length; i++) {
      results.push(await this.manageWindow(hwnds[i]!, "move_resize", rects[i]!));
    }
    return results;
  }

  async readClipboard(maxBytes = 65_536): Promise<ClipboardSnapshot> {
    await this.ensureReady();
    const res = await this.bridge.request("os.clipboard_read", { maxBytes });
    if (!res.ok) {
      throw new AelvoError("EXECUTION_FAILED", res.error?.message ?? "Clipboard read failed");
    }
    return res.payload as unknown as ClipboardSnapshot;
  }

  async writeClipboard(text: string, maxBytes = 65_536): Promise<Record<string, unknown>> {
    await this.ensureReady();
    const res = await this.bridge.request("os.clipboard_write", { text, maxBytes });
    if (!res.ok) {
      throw new AelvoError("EXECUTION_FAILED", res.error?.message ?? "Clipboard write failed");
    }
    return res.payload ?? {};
  }

  async showNotification(title: string, body: string): Promise<Record<string, unknown>> {
    await this.ensureReady();
    const res = await this.bridge.request("os.notification_show", { title, body });
    if (!res.ok) {
      throw new AelvoError("EXECUTION_FAILED", res.error?.message ?? "Notification failed");
    }
    return res.payload ?? {};
  }

  async registerHotkey(
    id: string,
    modifiers: number,
    vk: number,
    action: string,
  ): Promise<Record<string, unknown>> {
    await this.ensureReady();
    const res = await this.bridge.request("os.hotkey_register", { id, modifiers, vk });
    if (!res.ok) {
      throw new AelvoError("EXECUTION_FAILED", res.error?.message ?? "Hotkey registration failed");
    }
    this.hotkeyActions.set(id, action);
    return res.payload ?? {};
  }

  async unregisterHotkey(id: string): Promise<boolean> {
    this.hotkeyActions.delete(id);
    if (this.bridge.getState() !== "ready") return false;
    const res = await this.bridge.request("os.hotkey_unregister", { id });
    return Boolean(res.payload?.["unregistered"]);
  }

  bindVoiceHotkeys(voice: VoiceSessionController, onEmergencyStop?: () => void): () => void {
    this.unsubHotkeys?.();
    this.unsubHotkeys = this.bridge.onEvent((ev) => {
      if (ev.event !== "hotkey.triggered") return;
      const id = String(ev.payload["id"] ?? "");
      const action = this.hotkeyActions.get(id);
      if (!action) return;
      switch (action) {
        case "voice.start":
          void voice.start({ mode: "manual" }).catch(() => {});
          break;
        case "voice.stop":
          void voice.stop("hotkey").catch(() => {});
          break;
        case "voice.interrupt":
          void voice.interrupt("hotkey").catch(() => {});
          break;
        case "emergency.stop":
          onEmergencyStop?.();
          break;
        default:
          break;
      }
    });
    return () => {
      this.unsubHotkeys?.();
      this.unsubHotkeys = undefined;
    };
  }

  async getDesktopContextSummary(): Promise<Record<string, unknown>> {
    if (this.bridge.getState() !== "ready") {
      return { nativeAvailable: false };
    }
    try {
      const [windows, displays, resources] = await Promise.all([
        this.listWindows(false),
        this.listDisplays(),
        this.bridge.request("system.resources").then((r) => r.payload ?? {}),
      ]);
      const active = windows.find((w) => w.focused);
      return {
        nativeAvailable: true,
        activeWindow: active ? { title: active.title, pid: active.pid, hwnd: active.hwnd } : null,
        visibleWindowCount: windows.length,
        displayCount: displays.length,
        resources,
      };
    } catch {
      return { nativeAvailable: false };
    }
  }
}

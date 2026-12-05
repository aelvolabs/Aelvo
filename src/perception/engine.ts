import { createHash } from "node:crypto";
import type { NativeWorkerBridge } from "../native/bridge.js";
import { AelvoError } from "../shared/errors/index.js";
import { newId } from "../shared/ids.js";
import type { IsolatedBrowserRuntime } from "./browser-runtime.js";
import type { UiElementCandidate } from "./grounding.js";

export interface PerceptionPrivacyPolicy {
  readonly allowScreenCapture: boolean;
  readonly allowCloudImageTransmission: boolean;
  readonly persistScreenshots: boolean;
}

export interface PerceptionSnapshot {
  readonly observationId: string;
  readonly capturedAt: string;
  readonly stateVersion: number;
  readonly stateHash: string;
  readonly windowHwnd?: number;
  readonly browserUrl?: string;
  readonly sourceTypes: readonly ("native_a11y" | "browser_dom" | "native_screen")[];
  readonly elements: readonly UiElementCandidate[];
  readonly visibleText: string;
  readonly imageBase64?: string;
  readonly imageMimeType?: string;
  readonly imageBounds?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  readonly privacyClassification: "local_only" | "cloud_authorized";
  readonly validity: "valid" | "stale" | "invalidated";
}

export class PerceptionEngine {
  private stateVersion = 0;
  private readonly snapshots = new Map<string, PerceptionSnapshot>();
  private readonly maxRetained = 20;
  private privacy: PerceptionPrivacyPolicy = {
    allowScreenCapture: true,
    allowCloudImageTransmission: false,
    persistScreenshots: false,
  };

  constructor(
    private readonly deps: {
      readonly native: NativeWorkerBridge;
      readonly browser: IsolatedBrowserRuntime;
    },
  ) {}

  getPrivacyPolicy(): PerceptionPrivacyPolicy {
    return { ...this.privacy };
  }

  updatePrivacyPolicy(patch: Partial<PerceptionPrivacyPolicy>): PerceptionPrivacyPolicy {
    this.privacy = {
      ...this.privacy,
      ...patch,
      persistScreenshots: patch.persistScreenshots === true ? true : false,
    };
    if (!this.privacy.allowScreenCapture) {
      this.invalidateAll();
    }
    return this.getPrivacyPolicy();
  }

  invalidateAll(): void {
    for (const [id, snap] of this.snapshots.entries()) {
      this.snapshots.set(id, { ...snap, validity: "invalidated" });
    }
  }

  getSnapshot(observationId: string): PerceptionSnapshot | undefined {
    return this.snapshots.get(observationId);
  }

  assertFreshObservation(
    observationId: string,
    maxAgeMs = 30_000,
    liveCheck?: { readonly activeHwnd?: number; readonly currentBrowserUrl?: string },
  ): PerceptionSnapshot {
    const snap = this.snapshots.get(observationId);
    if (!snap) {
      throw new AelvoError("EXECUTION_FAILED", `Unknown perception observation '${observationId}'`);
    }
    if (snap.validity !== "valid") {
      throw new AelvoError("EXECUTION_FAILED", `Observation '${observationId}' is ${snap.validity}`);
    }
    if (Date.now() - Date.parse(snap.capturedAt) > maxAgeMs) {
      this.snapshots.set(observationId, { ...snap, validity: "stale" });
      throw new AelvoError("EXECUTION_FAILED", `Observation '${observationId}' is stale`);
    }
    if (liveCheck?.activeHwnd !== undefined && snap.windowHwnd !== undefined && liveCheck.activeHwnd !== snap.windowHwnd) {
      this.snapshots.set(observationId, { ...snap, validity: "stale" });
      throw new AelvoError("EXECUTION_FAILED", `Observation '${observationId}' invalidated by focus change`);
    }
    if (liveCheck?.currentBrowserUrl !== undefined && snap.browserUrl !== undefined && liveCheck.currentBrowserUrl !== snap.browserUrl) {
      this.snapshots.set(observationId, { ...snap, validity: "stale" });
      throw new AelvoError("EXECUTION_FAILED", `Observation '${observationId}' invalidated by navigation`);
    }
    return snap;
  }

  private storeSnapshot(snap: PerceptionSnapshot): PerceptionSnapshot {
    this.snapshots.set(snap.observationId, snap);
    while (this.snapshots.size > this.maxRetained) {
      const oldest = this.snapshots.keys().next().value;
      if (!oldest) break;
      this.snapshots.delete(oldest);
    }
    return snap;
  }

  async observeWindow(options: {
    readonly hwnd: number;
    readonly includeScreenshot?: boolean;
    readonly maxNodes?: number;
  }): Promise<PerceptionSnapshot> {
    if (this.deps.native.getState() !== "ready") {
      await this.deps.native.start();
    }
    const a11yRes = await this.deps.native.request("perception.a11y_tree", {
      hwnd: options.hwnd,
      maxNodes: options.maxNodes ?? 150,
    });
    if (!a11yRes.ok) {
      throw new AelvoError("EXECUTION_FAILED", a11yRes.error?.message ?? "Accessibility traversal failed");
    }

    const rawElements = (a11yRes.payload?.["elements"] as Array<Record<string, unknown>> | undefined) ?? [];
    const elements: UiElementCandidate[] = rawElements.map((e) => ({
      id: String(e["id"] ?? ""),
      ...(typeof e["parentId"] === "string" ? { parentId: e["parentId"] } : {}),
      provenance: "native_a11y",
      role: String(e["role"] ?? "pane"),
      name: String(e["name"] ?? ""),
      ...(typeof e["value"] === "string" ? { text: e["value"] } : {}),
      hwnd: Number(e["hwnd"] ?? 0),
      enabled: Boolean(e["enabled"]),
      visible: Boolean(e["visible"]),
      focused: Boolean(e["focused"]),
      isSensitive: Boolean(e["isSensitive"]),
      bounds: (e["bounds"] as { x: number; y: number; width: number; height: number }) ?? {
        x: 0,
        y: 0,
        width: 0,
        height: 0,
      },
      supportedActions: Array.isArray(e["supportedActions"]) ? (e["supportedActions"] as string[]) : [],
    }));

    let imageBase64: string | undefined;
    let imageMimeType: string | undefined;
    let imageBounds: { x: number; y: number; width: number; height: number } | undefined;
    const sourceTypes: ("native_a11y" | "browser_dom" | "native_screen")[] = ["native_a11y"];

    if (options.includeScreenshot) {
      if (!this.privacy.allowScreenCapture) {
        throw new AelvoError("TOOL_DENIED", "Screen capture is disabled by perception privacy policy");
      }
      const capRes = await this.deps.native.request("perception.capture_screen", { hwnd: options.hwnd });
      if (!capRes.ok) {
        throw new AelvoError("EXECUTION_FAILED", capRes.error?.message ?? "Window capture failed");
      }
      sourceTypes.push("native_screen");
      imageBase64 = String(capRes.payload?.["dataBase64"] ?? "");
      imageMimeType = String(capRes.payload?.["mimeType"] ?? "image/bmp");
      imageBounds = capRes.payload?.["bounds"] as { x: number; y: number; width: number; height: number };
    }

    this.stateVersion += 1;
    const visibleText = elements.map((e) => e.name).filter(Boolean).join("\n").slice(0, 4000);
    const stateHash = createHash("sha256").update(JSON.stringify(elements.map((e) => [e.id, e.name, e.enabled]))).digest("hex").slice(0, 16);

    return this.storeSnapshot({
      observationId: newId("obs"),
      capturedAt: new Date().toISOString(),
      stateVersion: this.stateVersion,
      stateHash,
      windowHwnd: options.hwnd,
      sourceTypes,
      elements,
      visibleText,
      ...(imageBase64 !== undefined
        ? {
            imageBase64,
            ...(imageMimeType ? { imageMimeType } : {}),
            ...(imageBounds ? { imageBounds } : {}),
          }
        : {}),
      privacyClassification: this.privacy.allowCloudImageTransmission ? "cloud_authorized" : "local_only",
      validity: "valid",
    });
  }

  async observeBrowserPage(): Promise<PerceptionSnapshot> {
    const page = await this.deps.browser.inspectPage();
    const elements: UiElementCandidate[] = page.elements.map((el) => ({
      id: el.id,
      provenance: "browser_dom",
      role: el.role,
      name: el.name,
      text: el.text,
      selector: el.selector,
      enabled: !el.disabled,
      visible: el.visible,
      isSensitive: el.isPassword,
      bounds: el.bounds,
      supportedActions: el.role === "textbox" ? ["fill", "click"] : ["click"],
    }));

    this.stateVersion += 1;
    const stateHash = createHash("sha256").update(`${page.url}:${page.title}:${elements.length}`).digest("hex").slice(0, 16);

    return this.storeSnapshot({
      observationId: newId("obs"),
      capturedAt: page.capturedAt,
      stateVersion: this.stateVersion,
      stateHash,
      browserUrl: page.url,
      sourceTypes: ["browser_dom"],
      elements,
      visibleText: page.visibleText,
      privacyClassification: "local_only",
      validity: "valid",
    });
  }
}

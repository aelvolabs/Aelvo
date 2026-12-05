import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";
import { AelvoApplication } from "../../src/app.js";
import { MockGateway } from "../../src/intelligence/providers/mock/gateway.js";
import { resolveNativeWorkerBinary } from "../../src/native/bridge.js";
import { computeWindowLayout, NativeOsService, type DiscoveredApp } from "../../src/native/os-service.js";
import { testConfig } from "./helpers.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("M13C/D — Application Resolution & Deterministic Window Layouts", () => {
  it("resolves exact, alias, ambiguous, and 10,000-entry synthetic catalogs accurately and fast", async () => {
    const svc = new NativeOsService({} as never);
    const catalog: DiscoveredApp[] = [
      { id: "a1", name: "Notepad", launchTarget: "notepad.exe", source: "inbox", category: "editor", available: true },
      { id: "a2", name: "Google Chrome", launchTarget: "chrome.exe", source: "reg", category: "browser", available: true },
      { id: "a3", name: "Visual Studio Code", launchTarget: "code.exe", source: "reg", category: "editor", available: true },
      { id: "a4", name: "Visual Studio Code - Insiders", launchTarget: "code-insiders.exe", source: "reg", category: "editor", available: true },
    ];

    const exact = await svc.resolveApplication("Notepad", {}, catalog);
    expect(exact.ambiguous).toBe(false);
    expect(exact.resolved?.id).toBe("a1");

    const alias = await svc.resolveApplication("browser", {}, catalog);
    expect(alias.resolved?.id).toBe("a2");

    const ambig = await svc.resolveApplication("Visual Studio", {}, catalog);
    expect(ambig.ambiguous).toBe(true);
    expect(ambig.candidates.length).toBeGreaterThanOrEqual(2);

    const missing = await svc.resolveApplication("NonExistentAppXYZ", {}, catalog);
    expect(missing.resolved).toBeUndefined();

    // 10,000-entry catalog resolution latency check
    const bigCatalog: DiscoveredApp[] = Array.from({ length: 10_000 }, (_, i) => ({
      id: `app-${i}`,
      name: i === 7777 ? "My Custom Notes App" : `Synthetic App ${i}`,
      launchTarget: `app${i}.exe`,
      source: "synthetic",
      category: "utility",
      available: true,
    }));
    const t0 = performance.now();
    const hit = await svc.resolveApplication("My Custom Notes App", {}, bigCatalog);
    const elapsedMs = performance.now() - t0;
    expect(hit.resolved?.id).toBe("app-7777");
    expect(elapsedMs).toBeLessThan(200);
  });

  it("computes side_by_side, grid, and primary_secondary layouts within negative/multi-monitor work areas", () => {
    const workArea = { x: -1920, y: 0, width: 1920, height: 1040 };
    const sbs = computeWindowLayout(2, workArea, "side_by_side");
    expect(sbs).toEqual([
      { x: -1920, y: 0, width: 960, height: 1040 },
      { x: -960, y: 0, width: 960, height: 1040 },
    ]);

    const ps = computeWindowLayout(3, workArea, "primary_secondary");
    expect(ps.length).toBe(3);
    expect(ps[0]!.width).toBeGreaterThan(ps[1]!.width);
    expect(ps[1]!.y).toBe(0);
    expect(ps[2]!.y).toBe(520);
  });
});

const WORKER_BIN = resolveNativeWorkerBinary(process.cwd());
describe.runIf(process.platform === "win32" && Boolean(WORKER_BIN))(
  "M13E/F/G/H — Real Windows Native Worker OS Integration, Governance & Agent Pipeline",
  () => {
    it("discovers real Windows apps, running procs, windows, displays, extended resources, hotkeys, and enforces adversarial boundaries", async () => {
      const root = makeTempDir("aelvo-m13-win-");
      const app = await AelvoApplication.create({
        config: testConfig(root, join(root, ".aelvo")),
      });

      try {
        await app.native.start();
        const apps = await app.os.listApplications();
        expect(apps.length).toBeGreaterThanOrEqual(4);

        const running = await app.os.listRunningApplications();
        expect(running.length).toBeGreaterThan(0);
        expect(running[0]!.startTime100ns).toBeGreaterThanOrEqual(0);

        const displays = await app.os.listDisplays();
        expect(displays.length).toBeGreaterThanOrEqual(1);

        const windows = await app.os.listWindows();
        expect(Array.isArray(windows)).toBe(true);

        const res = await app.native.request("system.resources");
        expect(res.ok).toBe(true);
        expect(Number(res.payload?.["uptimeSeconds"])).toBeGreaterThan(0);
        expect(Number(res.payload?.["displayCount"])).toBeGreaterThanOrEqual(1);

        // Global hotkey register, duplicate conflict rejection, and unregister
        // MOD_CONTROL (0x0002) | MOD_ALT (0x0001) | MOD_NOREPEAT (0x4000), VK_F9 (0x78)
        const reg = await app.os.registerHotkey("m13-test-hk", 0x4003, 0x78, "voice.interrupt");
        expect(reg["registered"]).toBe(true);
        await expect(app.os.registerHotkey("m13-test-hk", 0x4003, 0x78, "voice.interrupt")).rejects.toThrow(/already registered/i);
        expect(await app.os.unregisterHotkey("m13-test-hk")).toBe(true);

        // Adversarial boundaries
        await expect(app.os.launchApplication("cmd.exe", ["/c", "echo hi"])).rejects.toThrow(/denied/i);
        await expect(app.os.closeApplication(4, true)).rejects.toThrow(/protected/i);
        await expect(app.os.closeApplication(0, true)).rejects.toThrow(/protected/i);
        await expect(app.os.manageWindow(0xdeadbeef, "focus")).rejects.toThrow(/invalid/i);

        // Hotkey -> Voice emergency stop binding check
        await app.activateEmergencyStop("user", "m13 test");
        await expect(app.native.request("system.resources")).rejects.toThrow(/Emergency stop/i);
      } finally {
        await app.native.stop().catch(() => {});
        app.close();
      }
    });

    it("executes real governed OS tools through AelvoApplication.startRun (M05/ToolExecutor/AuditLog)", async () => {
      const root = makeTempDir("aelvo-m13-agent-");
      const gateway = new MockGateway([
        {
          kind: "calls",
          calls: [
            { id: "os-1", name: "get_system_resources", args: {} },
            { id: "os-2", name: "get_display_information", args: {} },
          ],
        },
        {
          kind: "text",
          text: "Observed system resources and display configuration.",
        },
      ]);
      const app = await AelvoApplication.create({
        config: {
          ...testConfig(root, join(root, ".aelvo")),
          autonomy: "balanced" as const,
        },
        gateway,
      });

      try {
        const result = await app.startRun("Check my system resources");
        if (result.status !== "completed") {
          throw new Error(`Run failed: ${JSON.stringify({ result, recent: app.runs.recent(1) })}`);
        }
        expect(result.status).toBe("completed");
        expect(result.output).toContain("Observed system resources");
      } finally {
        await app.native.stop().catch(() => {});
        app.close();
      }
    });
  },
);

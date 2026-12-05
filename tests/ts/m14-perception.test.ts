import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AelvoApplication } from "../../src/app.js";
import { MockGateway } from "../../src/intelligence/providers/mock/gateway.js";
import {
  IsolatedBrowserRuntime,
  resolveInstalledBrowserBinary,
  validateBrowserUrl,
} from "../../src/perception/browser-runtime.js";
import {
  compressAccessibilityTree,
  groundUiElement,
  type UiElementCandidate,
} from "../../src/perception/grounding.js";
import {
  browserDocumentToViewport,
  browserViewportToDocument,
  logicalToPhysical,
  modelImageToScreen,
  physicalToLogical,
  screenToModelImage,
} from "../../src/perception/spatial.js";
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

describe("M14E — Spatial Coordinate Transforms & Hybrid Element Grounding", () => {
  it("round-trips physical/logical, resized model-image, and browser scroll/zoom coordinates", () => {
    const p1 = logicalToPhysical({ x: 400, y: 300 }, 1.5);
    expect(p1).toEqual({ x: 600, y: 450 });
    expect(physicalToLogical(p1, 1.5)).toEqual({ x: 400, y: 300 });

    const meta = {
      sourceBounds: { x: -1920, y: 0, width: 1920, height: 1080 },
      imageWidth: 960,
      imageHeight: 540,
      dpiScale: 1,
    };
    const screenPt = modelImageToScreen({ x: 480, y: 270 }, meta);
    expect(screenPt).toEqual({ x: -960, y: 540 });
    expect(screenToModelImage(screenPt, meta)).toEqual({ x: 480, y: 270 });

    const vp = browserDocumentToViewport({ x: 500, y: 1200 }, { x: 0, y: 800 }, 1.25);
    expect(browserViewportToDocument(vp, { x: 0, y: 800 }, 1.25)).toEqual({ x: 500, y: 1200 });
  });

  it("compresses accessibility trees, excludes sensitive fields, detects ambiguity, and selects semantic methods", () => {
    const elements: UiElementCandidate[] = [
      {
        id: "e1",
        provenance: "native_a11y",
        role: "button",
        name: "Submit Order",
        hwnd: 101,
        enabled: true,
        visible: true,
        bounds: { x: 10, y: 10, width: 100, height: 30 },
        supportedActions: ["invoke"],
      },
      {
        id: "e2",
        provenance: "native_a11y",
        role: "textbox",
        name: "Password",
        hwnd: 102,
        enabled: true,
        visible: true,
        isSensitive: true,
        bounds: { x: 10, y: 50, width: 100, height: 30 },
        supportedActions: [],
      },
      {
        id: "e3",
        provenance: "browser_dom",
        role: "button",
        name: "Save Draft",
        selector: "#save-draft",
        enabled: true,
        visible: true,
        bounds: { x: 10, y: 90, width: 100, height: 30 },
        supportedActions: ["click"],
      },
      {
        id: "e4",
        provenance: "browser_dom",
        role: "button",
        name: "Save Settings",
        selector: "#save-settings",
        enabled: true,
        visible: true,
        bounds: { x: 10, y: 130, width: 100, height: 30 },
        supportedActions: ["click"],
      },
    ];

    const compressed = compressAccessibilityTree(elements, "Submit Order", 2);
    expect(compressed.kept.length).toBe(2);
    expect(compressed.omittedCount).toBe(2);

    const hit = groundUiElement(elements, { text: "Submit Order", expectedRole: "button" });
    expect(hit.ambiguous).toBe(false);
    expect(hit.resolved?.element.id).toBe("e1");
    expect(hit.resolved?.method).toBe("native_a11y");

    // Sensitive password field is never returned
    const secretHit = groundUiElement(elements, { text: "Password" });
    expect(secretHit.resolved).toBeUndefined();

    // Ambiguous "Save" across two buttons
    const ambig = groundUiElement(elements, { text: "Save", expectedRole: "button" });
    expect(ambig.ambiguous).toBe(true);
  });

  it("blocks private, metadata, file://, and unauthorized loopback URLs in browser policy", () => {
    const policy = { allowNetwork: true, allowLoopback: false };
    expect(() => validateBrowserUrl("file:///C:/Windows/win.ini", policy)).toThrow(/Blocked/i);
    expect(() => validateBrowserUrl("http://169.254.169.254/latest/meta-data", policy)).toThrow(/Blocked/i);
    expect(() => validateBrowserUrl("http://10.0.0.5/", policy)).toThrow(/Blocked/i);
    expect(() => validateBrowserUrl("http://127.0.0.1:4317/", policy)).toThrow(/Blocked/i);
  });
});

const BROWSER_BIN = resolveInstalledBrowserBinary();
describe.runIf(Boolean(BROWSER_BIN))("M14D/G — Real Isolated Chromium/Edge CDP Browser & Governance", () => {
  it("navigates, inspects DOM with password redaction, interacts, and closes isolated profile cleanly", async () => {
    const server = createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(`<!doctype html><html><head><title>AELVO Fixture</title></head><body>
        <h1>Fixture Heading</h1>
        <input id="name-input" type="text" aria-label="Full Name" />
        <input id="secret-input" type="password" value="hunter2" aria-label="Secret" />
        <button id="go-btn" onclick="document.getElementById('status').textContent='Clicked:'+document.getElementById('name-input').value">Submit</button>
        <div id="status">Idle</div>
      </body></html>`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const url = `http://127.0.0.1:${addr.port}/`;

    const browser = new IsolatedBrowserRuntime({ allowNetwork: true, allowLoopback: true });
    try {
      const nav = await browser.navigate(url);
      expect(nav.title).toBe("AELVO Fixture");

      const page = await browser.inspectPage();
      expect(page.untrusted).toBe(true);
      expect(page.headings).toContain("Fixture Heading");
      const pwd = page.elements.find((e) => e.isPassword);
      expect(pwd?.value).toBe("[REDACTED]");

      await browser.fillElement("#name-input", "Ada Lovelace");
      await browser.clickElement("#go-btn");
      const after = await browser.inspectPage();
      expect(after.visibleText).toContain("Clicked:Ada Lovelace");
    } finally {
      await browser.close();
      server.close();
    }
  }, 20_000);

  it("enforces stale-observation rejection, default screen-capture denial, and governed browser tool execution", async () => {
    const root = makeTempDir("aelvo-m14-app-");
    const server = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(`<html><head><title>Loopback App</title></head><body><h1>Hello AELVO</h1><button id="b1">OK</button></body></html>`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const url = `http://127.0.0.1:${addr.port}/`;

    const gateway = new MockGateway([
      { kind: "calls", calls: [{ id: "b-1", name: "navigate_browser", args: { url } }] },
      { kind: "calls", calls: [{ id: "b-2", name: "inspect_browser_page", args: {} }] },
      { kind: "text", text: "Inspected Loopback App." },
    ]);

    const app = await AelvoApplication.create({
      config: {
        ...testConfig(root, join(root, ".aelvo")),
        autonomy: "balanced" as const,
        tools: { timeoutMs: 15_000, maxOutputBytes: 64_000, allowProcessExec: false, allowNetwork: true },
      },
      gateway,
    });

    try {
      // Allow loopback for controlled test fixture
      app.browser.setPolicy({ allowNetwork: true, allowLoopback: true });
      const res = await app.startRun("Inspect the loopback fixture page");
      expect(res.status).toBe("completed");
      expect(res.output).toContain("Inspected Loopback App");

      // Screen capture capability remains denied by default PolicyService
      const capRec = await app.executor.execute(
        { id: "c-scr", name: "capture_screen_region", arguments: { region: { x: 0, y: 0, width: 32, height: 32 } } },
        { runId: "run_scr", sessionId: "ses_scr", signal: new AbortController().signal, userInitiated: false },
      );
      expect(capRec.status).toBe("denied");

      // Stale observation rejection
      expect(() => app.perception.assertFreshObservation("obs_nonexistent")).toThrow(/Unknown perception/i);
    } finally {
      await app.browser.close();
      server.close();
      app.close();
    }
  }, 20_000);
});

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { AelvoError } from "../shared/errors/index.js";

export interface BrowserElementSummary {
  readonly id: string;
  readonly role: string;
  readonly tag: string;
  readonly name: string;
  readonly text: string;
  readonly selector: string;
  readonly disabled: boolean;
  readonly visible: boolean;
  readonly isPassword: boolean;
  readonly value?: string;
  readonly bounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
}

export interface BrowserPageSnapshot {
  readonly title: string;
  readonly url: string;
  readonly headings: readonly string[];
  readonly visibleText: string;
  readonly elements: readonly BrowserElementSummary[];
  readonly provenance: "browser_dom";
  readonly untrusted: true;
  readonly capturedAt: string;
}

export interface BrowserNavigationPolicy {
  readonly allowNetwork: boolean;
  readonly allowLoopback?: boolean;
  readonly allowedOrigins?: readonly string[];
}

const DEFAULT_BROWSER_CANDIDATES_WIN32 = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
];

export function resolveInstalledBrowserBinary(): string | undefined {
  const envPath = process.env["AELVO_BROWSER_PATH"]?.trim();
  if (envPath && existsSync(envPath)) return envPath;
  if (process.platform === "win32") {
    for (const candidate of DEFAULT_BROWSER_CANDIDATES_WIN32) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

export function validateBrowserUrl(rawUrl: string, policy: BrowserNavigationPolicy): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new AelvoError("TOOL_INPUT_INVALID", `Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new AelvoError("TOOL_DENIED", `Blocked browser URI scheme '${parsed.protocol}'`);
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  const isMetadataOrPrivate =
    host === "169.254.169.254" ||
    host.startsWith("10.") ||
    host.startsWith("192.168.") ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
    host.endsWith(".local") ||
    host.endsWith(".internal");

  if (isMetadataOrPrivate) {
    throw new AelvoError("TOOL_DENIED", `Blocked private/metadata browser host '${host}'`);
  }
  if (isLoopback && !policy.allowLoopback) {
    throw new AelvoError("TOOL_DENIED", `Blocked loopback browser host '${host}'`);
  }
  if (!isLoopback && !policy.allowNetwork) {
    throw new AelvoError("TOOL_DENIED", "Browser network access is disabled by policy");
  }
  if (policy.allowedOrigins && policy.allowedOrigins.length > 0 && !policy.allowedOrigins.includes(parsed.origin)) {
    throw new AelvoError("TOOL_DENIED", `Origin '${parsed.origin}' is not in allowedOrigins`);
  }
  return parsed;
}

export class IsolatedBrowserRuntime {
  private proc: ChildProcess | undefined;
  private profileDir: string | undefined;
  private pageWs: WebSocket | undefined;
  private nextCmdId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private policy: BrowserNavigationPolicy;

  constructor(policy: BrowserNavigationPolicy = { allowNetwork: false, allowLoopback: false }) {
    this.policy = policy;
  }

  setPolicy(policy: BrowserNavigationPolicy): void {
    this.policy = policy;
  }

  isRunning(): boolean {
    return Boolean(this.proc && this.pageWs && this.pageWs.readyState === WebSocket.OPEN);
  }

  async start(): Promise<void> {
    if (this.isRunning()) return;
    const bin = resolveInstalledBrowserBinary();
    if (!bin) {
      throw new AelvoError("TOOL_UNAVAILABLE", "No supported Chromium/Edge browser binary found on host");
    }

    const userDataDir = mkdtempSync(join(tmpdir(), "aelvo-browser-"));
    this.profileDir = userDataDir;

    const proc = spawn(
      bin,
      [
        "--headless=new",
        "--remote-debugging-port=0",
        `--user-data-dir=${userDataDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-background-networking",
        "--disable-sync",
        "about:blank",
      ],
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    this.proc = proc;

    const wsBrowserUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for CDP DevTools endpoint")), 10_000);
      let stderrBuf = "";
      proc.stderr?.on("data", (chunk: Buffer) => {
        stderrBuf += chunk.toString("utf8");
        const m = stderrBuf.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/);
        if (m?.[1]) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      });
      proc.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Browser exited prematurely (code=${String(code)})`));
      });
    });

    const portMatch = wsBrowserUrl.match(/:(\d+)\//);
    const port = portMatch?.[1];
    if (!port) {
      await this.close();
      throw new AelvoError("EXECUTION_FAILED", "Failed to parse CDP debugging port");
    }

    const targetsRes = await fetch(`http://127.0.0.1:${port}/json/list`);
    const targets = (await targetsRes.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
    const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
    if (!pageTarget?.webSocketDebuggerUrl) {
      await this.close();
      throw new AelvoError("EXECUTION_FAILED", "No page target found in isolated browser");
    }

    const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    this.pageWs = ws;
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", (err) => reject(err));
    });

    ws.on("message", (data) => {
      try {
        const msg = JSON.parse(data.toString()) as {
          id?: number;
          method?: string;
          params?: Record<string, unknown>;
          result?: unknown;
          error?: { message?: string };
        };
        if (msg.id !== undefined) {
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            if (msg.error) {
              entry.reject(new Error(msg.error.message ?? "CDP error"));
            } else {
              entry.resolve(msg.result);
            }
          }
          return;
        }
        if (msg.method === "Fetch.requestPaused" && msg.params) {
          const requestId = String(msg.params["requestId"] ?? "");
          const req = msg.params["request"] as { url?: string } | undefined;
          const url = req?.url ?? "";
          let allowed = false;
          try {
            if (url === "about:blank") {
              allowed = true;
            } else {
              validateBrowserUrl(url, this.policy);
              allowed = true;
            }
          } catch {
            allowed = false;
          }
          void this.cdp(allowed ? "Fetch.continueRequest" : "Fetch.failRequest", {
            requestId,
            ...(allowed ? {} : { errorReason: "AccessDenied" }),
          }).catch(() => {});
        }
      } catch {
        // ignore malformed CDP message
      }
    });

    await this.cdp("Page.enable");
    await this.cdp("Runtime.enable");
    await this.cdp("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    await this.cdp("Browser.setDownloadBehavior", { behavior: "deny" }).catch(() => {});
  }

  private cdp(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    if (!this.pageWs || this.pageWs.readyState !== WebSocket.OPEN) {
      return Promise.reject(new AelvoError("TOOL_UNAVAILABLE", "Browser CDP socket is not open"));
    }
    const id = this.nextCmdId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.pageWs!.send(JSON.stringify({ id, method, params }));
    });
  }

  private async evalFixed<T>(expression: string): Promise<T> {
    const res = (await this.cdp("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })) as { result?: { value?: T }; exceptionDetails?: { text?: string } };
    if (res.exceptionDetails) {
      throw new AelvoError("EXECUTION_FAILED", res.exceptionDetails.text ?? "Browser evaluation error");
    }
    return res.result?.value as T;
  }

  async navigate(url: string): Promise<{ url: string; title: string }> {
    const validated = validateBrowserUrl(url, this.policy);
    await this.start();
    await this.cdp("Page.navigate", { url: validated.toString() });
    await new Promise((r) => setTimeout(r, 350));
    const title = await this.evalFixed<string>("document.title");
    const currentUrl = await this.evalFixed<string>("location.href");
    return { url: currentUrl, title };
  }

  async inspectPage(): Promise<BrowserPageSnapshot> {
    await this.start();
    const raw = await this.evalFixed<{
      title: string;
      url: string;
      headings: string[];
      visibleText: string;
      elements: BrowserElementSummary[];
    }>(`(() => {
      const headings = Array.from(document.querySelectorAll("h1,h2,h3")).slice(0, 20).map(h => (h.textContent || "").trim()).filter(Boolean);
      const visibleText = (document.body ? document.body.innerText : "").slice(0, 4000);
      const nodes = Array.from(document.querySelectorAll("a,button,input,select,textarea,[role='button'],[role='link']")).slice(0, 100);
      const elements = nodes.map((el, idx) => {
        const r = el.getBoundingClientRect();
        const tag = el.tagName.toLowerCase();
        const typeAttr = (el.getAttribute("type") || "").toLowerCase();
        const isPassword = tag === "input" && typeAttr === "password";
        const role = el.getAttribute("role") || (tag === "a" ? "link" : tag === "button" ? "button" : tag === "select" ? "combobox" : tag === "input" ? "textbox" : tag);
        const name = (el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("name") || el.textContent || "").trim().slice(0, 120);
        const idAttr = el.id ? "#" + CSS.escape(el.id) : "";
        const selector = idAttr || (tag + (el.getAttribute("name") ? "[name='" + el.getAttribute("name").replace(/'/g, "\\\\'") + "']" : ":nth-of-type(" + (idx + 1) + ")"));
        return {
          id: "dom:" + idx,
          role,
          tag,
          name,
          text: (el.textContent || "").trim().slice(0, 120),
          selector,
          disabled: Boolean(el.disabled),
          visible: r.width > 0 && r.height > 0,
          isPassword,
          value: isPassword ? "[REDACTED]" : (typeof el.value === "string" ? el.value.slice(0, 120) : undefined),
          bounds: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) }
        };
      });
      return { title: document.title, url: location.href, headings, visibleText, elements };
    })()`);
    return {
      ...raw,
      provenance: "browser_dom",
      untrusted: true,
      capturedAt: new Date().toISOString(),
    };
  }

  async clickElement(selector: string): Promise<{ clicked: boolean; selector: string }> {
    await this.start();
    const safeSel = JSON.stringify(selector);
    const clicked = await this.evalFixed<boolean>(`(() => {
      const el = document.querySelector(${safeSel});
      if (!el || el.disabled) return false;
      el.click();
      return true;
    })()`);
    if (!clicked) {
      throw new AelvoError("EXECUTION_FAILED", `Browser element '${selector}' not found or disabled`);
    }
    return { clicked: true, selector };
  }

  async fillElement(selector: string, value: string): Promise<{ filled: boolean; selector: string }> {
    await this.start();
    const safeSel = JSON.stringify(selector);
    const safeVal = JSON.stringify(value);
    const filled = await this.evalFixed<boolean>(`(() => {
      const el = document.querySelector(${safeSel});
      if (!el || el.disabled) return false;
      if (el.tagName.toLowerCase() === "input" && (el.getAttribute("type") || "").toLowerCase() === "password") return false;
      el.focus();
      el.value = ${safeVal};
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })()`);
    if (!filled) {
      throw new AelvoError("EXECUTION_FAILED", `Cannot fill browser element '${selector}'`);
    }
    return { filled: true, selector };
  }

  async scroll(deltaY: number): Promise<{ scrollY: number }> {
    await this.start();
    const scrollY = await this.evalFixed<number>(`(() => { window.scrollBy(0, ${Number(deltaY) || 0}); return window.scrollY; })()`);
    return { scrollY };
  }

  async close(): Promise<void> {
    for (const entry of this.pending.values()) {
      entry.reject(new Error("Browser closing"));
    }
    this.pending.clear();
    try {
      this.pageWs?.close();
    } catch {
      // ignore
    }
    this.pageWs = undefined;
    if (this.proc && !this.proc.killed) {
      this.proc.kill();
    }
    this.proc = undefined;
    if (this.profileDir) {
      try {
        rmSync(this.profileDir, { recursive: true, force: true });
      } catch {
        // ignore Windows file lock races
      }
      this.profileDir = undefined;
    }
  }
}

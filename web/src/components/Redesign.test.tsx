import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import App from "../App";
import { ThemeProvider } from "../context/ThemeContext";
import { SettingsProvider } from "../context/SettingsContext";
import { DesktopProvider } from "../desktop/DesktopContext";
import { RuntimeProvider } from "../context/RuntimeContext";
import { ApprovalCard } from "./ApprovalCard";
import { MarkdownText } from "./MarkdownText";

function createStorageShim() {
  const store = new Map<string, string>();
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => { store.clear(); },
    get length() { return store.size; },
    key: (i: number) => Array.from(store.keys())[i] ?? null,
  };
}

function renderApp(initialRoute = "/", onboarded = true) {
  const ls = createStorageShim();
  Object.defineProperty(globalThis, "localStorage", { value: ls, configurable: true });
  Object.defineProperty(globalThis, "sessionStorage", { value: createStorageShim(), configurable: true });
  if (onboarded) {
    ls.setItem("aelvo_onboarded_v2", "1");
  }
  return render(
    <MemoryRouter initialEntries={[initialRoute]}>
      <ThemeProvider>
        <SettingsProvider>
          <DesktopProvider>
            <RuntimeProvider>
              <App />
            </RuntimeProvider>
          </DesktopProvider>
        </SettingsProvider>
      </ThemeProvider>
    </MemoryRouter>,
  );
}

describe("AELVO Redesigned UI", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("renders first-run onboarding when not yet onboarded and transitions to assistant home", () => {
    renderApp("/", false);
    expect(screen.getByText("Welcome to AELVO")).toBeTruthy();
    fireEvent.click(screen.getByText("Skip setup"));
    expect(screen.getByText("How can I help today?")).toBeTruthy();
  });

  it("renders assistant-first home with starters and coherent 6-item navigation", () => {
    renderApp("/", true);
    expect(screen.getByText("How can I help today?")).toBeTruthy();
    expect(screen.getByText("Help me plan my day")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Assistant" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Voice" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Tasks" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Memory" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Integrations" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Settings" })).toBeTruthy();
  });

  it("navigates to Voice mode and displays honest wake-word disabled status and Live model input", async () => {
    renderApp("/voice", true);
    expect(await screen.findByText("Voice Conversation")).toBeTruthy();
    expect(screen.getByText(/Wake-word \('Hey AELVO'\) disabled/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Start voice/i })).toBeTruthy();
    expect(screen.getByLabelText("Native Live model")).toBeTruthy();
  });

  it("navigates to Settings -> Intelligence and renders Model Roles and Providers controls", async () => {
    renderApp("/settings", true);
    expect(await screen.findByText("Appearance")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Intelligence" }));
    expect(await screen.findByText("Model Roles")).toBeTruthy();
    expect(screen.getByText("Primary assistant")).toBeTruthy();
    expect(screen.getByText("Native Live voice")).toBeTruthy();
  });

  it("navigates to Settings and toggles dark/light theme", async () => {
    renderApp("/settings", true);
    expect(await screen.findByText("Appearance")).toBeTruthy();
    const lightBtn = screen.getByRole("button", { name: "light" });
    fireEvent.click(lightBtn);
    expect(document.documentElement.dataset.theme).toBe("light");
    const darkBtn = screen.getByRole("button", { name: "dark" });
    fireEvent.click(darkBtn);
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  it("opens command palette with Ctrl+K", () => {
    renderApp("/", true);
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(screen.getByRole("dialog", { name: "Command palette" })).toBeTruthy();
    expect(screen.getByText("Open voice mode")).toBeTruthy();
  });

  it("renders ApprovalCard with exact operation, target, and approve/deny actions", () => {
    const onResolve = vi.fn();
    render(
      <ApprovalCard
        approval={{
          id: "appr-99",
          tool: "send_email",
          summary: "Send quarterly report to alice@example.com",
          resource: "productivity:mail:work:send",
          risk: "high",
          arguments: { to: ["alice@example.com"] },
        }}
        onResolve={onResolve}
      />,
    );
    expect(screen.getByText("Permission requested: send_email")).toBeTruthy();
    expect(screen.getByText("Target: productivity:mail:work:send")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Approve once" }));
    expect(onResolve).toHaveBeenCalledWith("appr-99", true);
  });

  it("renders MarkdownText code blocks with copy button", () => {
    render(<MarkdownText text={"Here is code:\n```ts\nconst x = 1;\n```"} />);
    expect(screen.getByText("const x = 1;")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy code" })).toBeTruthy();
  });
});

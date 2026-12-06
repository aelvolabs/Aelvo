import { useEffect, useState } from "react";
import { Routes, Route } from "react-router-dom";
import { useWebSocket } from "./hooks/useWebSocket";
import { Layout } from "./components/Layout";
import { useDesktop } from "./desktop/DesktopContext";
import DashboardPage from "./pages/DashboardPage";
import TasksPage from "./pages/TasksPage";
import KnowledgePage from "./pages/KnowledgePage";
import AgentsPage from "./pages/AgentsPage";
import ProvidersPage from "./pages/ProvidersPage";
import ChatPage from "./pages/ChatPage";
import FilesPage from "./pages/FilesPage";
import DesktopPage from "./pages/DesktopPage";
import ProductivityPage from "./pages/ProductivityPage";
import SettingsPage from "./pages/SettingsPage";
import WelcomePage from "./pages/WelcomePage";

const ONBOARDED_KEY = "aelvo_onboarded_v1";

export default function App() {
  const { status, events, sendCommand } = useWebSocket();
  const desktop = useDesktop();
  const [onboarded, setOnboarded] = useState(() => {
    try {
      return localStorage.getItem(ONBOARDED_KEY) === "1";
    } catch {
      return false;
    }
  });

  // Tray actions are executed through the authenticated bridge so every effect
  // still passes through the same governance pipeline.
  useEffect(() => {
    const action = desktop.trayAction;
    if (!action) return;
    if (action.id === "emergency.stop") {
      sendCommand("emergency.stop", { reason: "tray" });
    } else if (action.id === "voice.stop") {
      sendCommand("voice.stop", { reason: "tray" });
    }
    desktop.dismissTrayAction();
  }, [desktop.trayAction, desktop.dismissTrayAction, sendCommand, desktop]);

  if (!onboarded) {
    return (
      <WelcomePage
        onDone={() => {
          try {
            localStorage.setItem(ONBOARDED_KEY, "1");
          } catch {
            // Storage unavailable: continue without persisting the flag.
          }
          setOnboarded(true);
        }}
      />
    );
  }

  return (
    <Layout
      connectionStatus={status}
      eventCount={events.length}
    >
      <Routes>
        <Route path="/" element={<ChatPage />} />
        <Route path="/dashboard" element={<DashboardPage />} />
        <Route path="/tasks" element={<TasksPage />} />
        <Route path="/productivity" element={<ProductivityPage />} />
        <Route path="/knowledge" element={<KnowledgePage />} />
        <Route path="/agents" element={<AgentsPage />} />
        <Route path="/providers" element={<ProvidersPage />} />
        <Route path="/files" element={<FilesPage />} />
        <Route path="/desktop" element={<DesktopPage />} />
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="/chat" element={<ChatPage />} />
      </Routes>
    </Layout>
  );
}

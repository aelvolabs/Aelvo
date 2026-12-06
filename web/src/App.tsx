import { Suspense, lazy, useEffect, useState } from "react";
import { Navigate, Route, Routes } from "react-router-dom";
import { Layout } from "./components/Layout";
import { useRuntime } from "./context/RuntimeContext";
import { useDesktop } from "./desktop/DesktopContext";
import AssistantPage from "./pages/AssistantPage";
import WelcomePage from "./pages/WelcomePage";

const VoicePage = lazy(() => import("./pages/VoicePage"));
const TasksPage = lazy(() => import("./pages/TasksPage"));
const MemoryPage = lazy(() => import("./pages/MemoryPage"));
const IntegrationsPage = lazy(() => import("./pages/IntegrationsPage"));
const SettingsPage = lazy(() => import("./pages/SettingsPage"));

const ONBOARDED_KEY = "aelvo_onboarded_v2";

function RouteFallback() {
  return (
    <div className="h-full flex items-center justify-center text-xs" style={{ color: "var(--text-muted)" }}>
      Loading…
    </div>
  );
}

export default function App() {
  const { sendCommand } = useRuntime();
  const desktop = useDesktop();
  const [onboarded, setOnboarded] = useState(() => {
    try {
      return localStorage.getItem(ONBOARDED_KEY) === "1" || localStorage.getItem("aelvo_onboarded_v1") === "1";
    } catch {
      return false;
    }
  });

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
            // ignore
          }
          setOnboarded(true);
        }}
      />
    );
  }

  return (
    <Layout>
      <Suspense fallback={<RouteFallback />}>
        <Routes>
          <Route path="/" element={<AssistantPage />} />
          <Route path="/chat" element={<AssistantPage />} />
          <Route path="/voice" element={<VoicePage />} />
          <Route path="/tasks" element={<TasksPage />} />
          <Route path="/memory" element={<MemoryPage />} />
          <Route path="/knowledge" element={<Navigate to="/memory" replace />} />
          <Route path="/integrations" element={<IntegrationsPage />} />
          <Route path="/productivity" element={<Navigate to="/tasks" replace />} />
          <Route path="/providers" element={<Navigate to="/settings" replace />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
    </Layout>
  );
}

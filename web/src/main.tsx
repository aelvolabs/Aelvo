import React, { Suspense, lazy } from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { RuntimeProvider } from "./context/RuntimeContext";
import { SettingsProvider } from "./context/SettingsContext";
import { ThemeProvider } from "./context/ThemeContext";
import { DesktopProvider } from "./desktop/DesktopContext";
import "./index.css";

const App = lazy(() => import("./App"));
const OverlayApp = lazy(() => import("./desktop/OverlayApp"));

const isOverlay = new URLSearchParams(window.location.search).get("view") === "overlay";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <BrowserRouter>
        <ThemeProvider>
          <SettingsProvider>
            <DesktopProvider>
              <RuntimeProvider>
                <Suspense fallback={null}>{isOverlay ? <OverlayApp /> : <App />}</Suspense>
              </RuntimeProvider>
            </DesktopProvider>
          </SettingsProvider>
        </ThemeProvider>
      </BrowserRouter>
    </ErrorBoundary>
  </React.StrictMode>,
);

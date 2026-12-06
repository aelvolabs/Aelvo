import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { SettingsProvider } from "./context/SettingsContext";
import { DesktopProvider } from "./desktop/DesktopContext";
import { ErrorBoundary } from "./components/ErrorBoundary";
import App from "./App";
import OverlayApp from "./desktop/OverlayApp";
import "./index.css";

const overlay = new URLSearchParams(window.location.search).get("view") === "overlay";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <BrowserRouter>
        <SettingsProvider>
          <DesktopProvider>{overlay ? <OverlayApp /> : <App />}</DesktopProvider>
        </SettingsProvider>
      </BrowserRouter>
    </ErrorBoundary>
  </React.StrictMode>,
);

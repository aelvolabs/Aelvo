import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  desktopInvoke,
  isDesktopShell,
  listenForTrayActions,
  type DesktopCapabilities,
  type DesktopConnectionInfo,
  type DesktopStatus,
} from "./tauri";

export interface DesktopContextValue {
  readonly mode: "browser" | "desktop";
  readonly status: DesktopStatus | null;
  readonly capabilities: DesktopCapabilities | null;
  readonly connection: DesktopConnectionInfo | null;
  readonly error: string | null;
  readonly logTail: string;
  readonly trayAction: { id: string; at: number } | null;
  start: () => Promise<void>;
  stop: () => Promise<void>;
  restart: () => Promise<void>;
  openDataDir: () => Promise<void>;
  quit: () => Promise<void>;
  refreshLog: () => Promise<void>;
  dismissTrayAction: () => void;
}

const DesktopContext = createContext<DesktopContextValue | null>(null);

export function DesktopProvider({ children }: { children: ReactNode }) {
  const desktop = isDesktopShell();
  const [status, setStatus] = useState<DesktopStatus | null>(null);
  const [capabilities, setCapabilities] = useState<DesktopCapabilities | null>(null);
  const [connection, setConnection] = useState<DesktopConnectionInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [logTail, setLogTail] = useState("");
  const [trayAction, setTrayAction] = useState<{ id: string; at: number } | null>(null);
  const connectionRef = useRef<DesktopConnectionInfo | null>(null);

  const applyStatus = useCallback(async (next: DesktopStatus) => {
    setStatus(next);
    if (next.state === "running") {
      try {
        const info = await desktopInvoke<DesktopConnectionInfo>("connection_info");
        if (
          connectionRef.current?.url !== info.url ||
          connectionRef.current?.token !== info.token
        ) {
          connectionRef.current = info;
          setConnection(info);
        }
        setError(null);
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : String(failure));
      }
    } else {
      if (next.state === "failed" && next.error) setError(next.error);
      connectionRef.current = null;
      setConnection(null);
    }
  }, []);

  const refresh = useCallback(async () => {
    try {
      const next = await desktopInvoke<DesktopStatus>("backend_status");
      await applyStatus(next);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }, [applyStatus]);

  useEffect(() => {
    if (!desktop) return;
    let cancelled = false;
    void (async () => {
      try {
        const caps = await desktopInvoke<DesktopCapabilities>("desktop_capabilities");
        if (!cancelled) setCapabilities(caps);
        const next = await desktopInvoke<DesktopStatus>("backend_status");
        if (!cancelled) await applyStatus(next);
      } catch (failure) {
        if (!cancelled) setError(failure instanceof Error ? failure.message : String(failure));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [desktop, applyStatus]);

  // Poll only while the runtime is transitional. Idle polling stops once the
  // runtime is running or definitively failed.
  useEffect(() => {
    if (!desktop) return;
    if (status?.state !== "starting") return;
    const timer = window.setInterval(() => {
      void refresh();
    }, 900);
    return () => window.clearInterval(timer);
  }, [desktop, status?.state, refresh]);

  useEffect(() => {
    if (!desktop) return;
    let dispose: (() => void) | undefined;
    let cancelled = false;
    void (async () => {
      const unlisten = await listenForTrayActions((id) => {
        setTrayAction({ id, at: Date.now() });
      });
      if (cancelled) unlisten();
      else dispose = unlisten;
    })();
    return () => {
      cancelled = true;
      dispose?.();
    };
  }, [desktop]);

  const start = useCallback(async () => {
    try {
      const next = await desktopInvoke<DesktopStatus>("backend_start");
      await applyStatus(next);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }, [applyStatus]);

  const stop = useCallback(async () => {
    try {
      const next = await desktopInvoke<DesktopStatus>("backend_stop");
      await applyStatus(next);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }, [applyStatus]);

  const restart = useCallback(async () => {
    try {
      const next = await desktopInvoke<DesktopStatus>("backend_restart");
      await applyStatus(next);
      window.setTimeout(() => void refresh(), 900);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }, [applyStatus, refresh]);

  const openDataDir = useCallback(async () => {
    try {
      await desktopInvoke<void>("open_data_dir");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }, []);

  const quit = useCallback(async () => {
    await desktopInvoke<void>("quit_app");
  }, []);

  const refreshLog = useCallback(async () => {
    try {
      setLogTail(await desktopInvoke<string>("runtime_log"));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }, []);

  const dismissTrayAction = useCallback(() => setTrayAction(null), []);

  return (
    <DesktopContext.Provider
      value={{
        mode: desktop ? "desktop" : "browser",
        status,
        capabilities,
        connection,
        error,
        logTail,
        trayAction,
        start,
        stop,
        restart,
        openDataDir,
        quit,
        refreshLog,
        dismissTrayAction,
      }}
    >
      {children}
    </DesktopContext.Provider>
  );
}

export function useDesktop(): DesktopContextValue {
  const context = useContext(DesktopContext);
  if (!context) {
    throw new Error("useDesktop must be used within a DesktopProvider");
  }
  return context;
}

/** Optional variant for hooks that must also work outside the provider (tests). */
export function useOptionalDesktop(): DesktopContextValue | null {
  return useContext(DesktopContext);
}

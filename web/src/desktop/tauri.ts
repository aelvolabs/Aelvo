/**
 * Desktop bridge helpers.
 *
 * The Tauri modules are imported dynamically so the same bundle runs unchanged
 * in a normal browser. Nothing here stores the bridge token: it is held in
 * memory only and obtained from the Rust shell over the IPC command channel.
 */

export type DesktopBackendState = "stopped" | "starting" | "running" | "failed";

export interface DesktopRuntimePaths {
  runtime_root: string;
  node_path: string;
  entry_path: string;
  data_dir: string;
  workspace: string;
  log_path: string;
  packaged: boolean;
}

export interface DesktopStatus {
  state: DesktopBackendState;
  pid: number | null;
  url: string | null;
  error: string | null;
  paths: DesktopRuntimePaths;
  restart_count: number;
}

export interface DesktopConnectionInfo {
  url: string;
  token: string;
}

export interface DesktopCapabilities {
  platform: string;
  packaged_runtime: boolean;
  tray: boolean;
  window_close_hides: boolean;
  global_shortcuts: string;
  auto_update: boolean;
  external_updater_configured: boolean;
  webview_bridge: string;
}

export function isDesktopShell(): boolean {
  return (
    typeof window !== "undefined" &&
    Object.prototype.hasOwnProperty.call(window, "__TAURI_INTERNALS__")
  );
}

export async function desktopInvoke<T>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  const core = await import("@tauri-apps/api/core");
  return core.invoke<T>(command, args);
}

export async function listenForTrayActions(
  handler: (action: string) => void,
): Promise<() => void> {
  const event = await import("@tauri-apps/api/event");
  const unlisten = await event.listen<string>("tray://action", (payload) => {
    handler(payload.payload);
  });
  return unlisten;
}

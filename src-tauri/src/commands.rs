use crate::backend::{read_log_tail, ConnectionInfo, StatusPayload};
use crate::AppState;
use serde::Serialize;
use std::process::Command;
use tauri::{AppHandle, Manager, State};

#[derive(Serialize)]
pub struct DesktopCapabilities {
    pub platform: String,
    pub packaged_runtime: bool,
    pub tray: bool,
    pub window_close_hides: bool,
    pub global_shortcuts: String,
    pub auto_update: bool,
    pub external_updater_configured: bool,
    pub webview_bridge: String,
}

#[tauri::command]
pub fn backend_status(state: State<'_, AppState>) -> StatusPayload {
    state.backend.status()
}

#[tauri::command]
pub fn backend_start(state: State<'_, AppState>) -> StatusPayload {
    state.backend.start()
}

#[tauri::command]
pub fn backend_stop(state: State<'_, AppState>) -> StatusPayload {
    state.backend.stop()
}

#[tauri::command]
pub fn backend_restart(state: State<'_, AppState>) -> StatusPayload {
    state.backend.stop();
    state.backend.start()
}

/// Returns the loopback URL and the per-launch bridge token. The token is read
/// from the 0600 file the runtime wrote; it is never placed in a URL or log.
#[tauri::command]
pub fn connection_info(state: State<'_, AppState>) -> Result<ConnectionInfo, String> {
    state.backend.connection_info()
}

#[tauri::command]
pub fn runtime_log(state: State<'_, AppState>) -> String {
    read_log_tail(&state.backend.paths().log_path, 12_000)
}

#[tauri::command]
pub fn desktop_capabilities(state: State<'_, AppState>) -> DesktopCapabilities {
    let paths = state.backend.paths();
    DesktopCapabilities {
        platform: std::env::consts::OS.to_string(),
        packaged_runtime: paths.packaged,
        tray: true,
        window_close_hides: true,
        global_shortcuts: "native_worker (M13 hotkeys); Tauri shortcuts disabled".to_string(),
        auto_update: false,
        external_updater_configured: false,
        webview_bridge: "loopback WebSocket with per-launch token; CSP restricted".to_string(),
    }
}

#[tauri::command]
pub fn open_data_dir(state: State<'_, AppState>) -> Result<(), String> {
    let dir = state.backend.paths().data_dir;
    #[cfg(target_os = "windows")]
    let result = Command::new("explorer").arg(&dir).spawn();
    #[cfg(target_os = "macos")]
    let result = Command::new("open").arg(&dir).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let result = Command::new("xdg-open").arg(&dir).spawn();
    result.map(|_| ()).map_err(|error| error.to_string())
}

pub fn ensure_and_show_overlay(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("overlay") {
        let _ = window.show();
        let _ = window.set_focus();
        return;
    }
    let url = tauri::WebviewUrl::App("index.html?view=overlay".into());
    if let Ok(window) = tauri::WebviewWindowBuilder::new(app, "overlay", url)
        .title("AELVO overlay")
        .inner_size(360.0, 210.0)
        .min_inner_size(320.0, 180.0)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .shadow(true)
        .visible(true)
        .build()
    {
        let _ = window.set_focus();
    }
}

#[tauri::command]
pub fn show_overlay(app: AppHandle) {
    ensure_and_show_overlay(&app);
}

#[tauri::command]
pub fn show_main(app: AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[tauri::command]
pub fn hide_overlay(app: AppHandle) {
    if let Some(window) = app.get_webview_window("overlay") {
        let _ = window.close();
    }
}

#[tauri::command]
pub fn quit_app(app: AppHandle, state: State<'_, AppState>) {
    state.backend.stop();
    app.exit(0);
}

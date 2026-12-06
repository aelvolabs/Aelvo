mod backend;
mod commands;

use backend::{acquire_instance_lock, resolve_paths, BackendManager, InstanceLock};
use std::sync::atomic::AtomicBool;
use std::sync::Mutex;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{Emitter, Manager, WindowEvent};

pub struct AppState {
    pub backend: std::sync::Arc<BackendManager>,
    pub _instance: Mutex<Option<InstanceLock>>,
    pub quitting: AtomicBool,
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let resource_dir = app.path().resource_dir().ok();
            let dev_root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .parent()
                .map(|path| path.to_path_buf())
                .unwrap_or_else(|| std::path::PathBuf::from("."));
            let paths = resolve_paths(resource_dir, dev_root);

            // Single instance before any runtime starts, so two shells can never
            // open and mutate the same SQLite state.
            let instance = match acquire_instance_lock(std::path::Path::new(&paths.data_dir)) {
                Ok(lock) => {
                    let handle = app.handle().clone();
                    lock.spawn_activate_listener(move || {
                        if let Some(window) = handle.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.unminimize();
                            let _ = window.set_focus();
                        }
                    });
                    lock
                }
                Err(message) => {
                    eprintln!("{message}");
                    app.handle().exit(0);
                    return Ok(());
                }
            };

            let backend = BackendManager::new(paths);
            app.manage(AppState {
                backend: std::sync::Arc::clone(&backend),
                _instance: Mutex::new(Some(instance)),
                quitting: AtomicBool::new(false),
            });

            let open = MenuItem::with_id(app, "open", "Open AELVO", true, None::<&str>)?;
            let overlay = MenuItem::with_id(app, "overlay", "Show overlay", true, None::<&str>)?;
            let voice_stop =
                MenuItem::with_id(app, "voice.stop", "Stop voice", true, None::<&str>)?;
            let emergency =
                MenuItem::with_id(app, "emergency.stop", "Emergency stop", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit AELVO", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &overlay, &voice_stop, &emergency, &quit])?;

            let icon = app
                .default_window_icon()
                .cloned()
                .ok_or("A desktop icon is required for the tray")?;
            let _tray = TrayIconBuilder::with_id("main")
                .icon(icon)
                .tooltip("AELVO")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "quit" => {
                        if let Some(state) = app.try_state::<AppState>() {
                            state.backend.stop();
                        }
                        app.exit(0);
                    }
                    "open" => {
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                    }
                    "overlay" => {
                        if let Some(window) = app.get_webview_window("overlay") {
                            let _ = window.close();
                        } else {
                            commands::ensure_and_show_overlay(app);
                        }
                    }
                    other => {
                        // Tray actions are performed by the runtime through the
                        // authenticated bridge, never by the Rust shell directly.
                        let _ = app.emit("tray://action", other.to_string());
                    }
                })
                .build(app)?;

            // Clamp main window to the monitor work area so 125%+ scaling does not clip edges (M16-D16).
            if let Some(window) = app.get_webview_window("main") {
                if let Ok(Some(monitor)) = window.current_monitor() {
                    let work = monitor.work_area();
                    if let Ok(size) = window.outer_size() {
                        let target_w = size.width.min(work.size.width.saturating_sub(24));
                        let target_h = size.height.min(work.size.height.saturating_sub(24));
                        if target_w < size.width || target_h < size.height {
                            let _ = window.set_size(tauri::Size::Physical(tauri::PhysicalSize {
                                width: target_w,
                                height: target_h,
                            }));
                            let _ = window.center();
                        }
                    }
                }
            }

            // Cold start: one supervised runtime owned by this shell.
            backend.start();
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    // Closing the main window keeps the assistant available in the tray.
                    // Quit is explicit and stops the owned processes.
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::backend_status,
            commands::backend_start,
            commands::backend_stop,
            commands::backend_restart,
            commands::connection_info,
            commands::runtime_log,
            commands::desktop_capabilities,
            commands::open_data_dir,
            commands::show_overlay,
            commands::show_main,
            commands::hide_overlay,
            commands::quit_app,
        ])
        .run(tauri::generate_context!())
        .expect("AELVO desktop failed to start");
}

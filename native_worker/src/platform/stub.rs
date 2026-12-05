use super::{
    AccessibleElementInfo, ClipboardSnapshot, DiscoveredApp, DisplayInfo, ExtendedOsResources,
    RunningApp, WindowInfo,
};
use serde_json::Value;
use std::io;
use std::sync::{Arc, Mutex};

pub fn discover_applications() -> Result<Vec<DiscoveredApp>, String> {
    Err("Application discovery is not verified on this non-Windows platform".to_string())
}

pub fn list_running_applications() -> Result<Vec<RunningApp>, String> {
    Err("Running application enumeration is not verified on this non-Windows platform".to_string())
}

pub fn launch_application(
    _target: &str,
    _args: &[String],
    _expected_executable: Option<&str>,
) -> Result<Value, String> {
    Err("Application launch is not verified on this non-Windows platform".to_string())
}

pub fn close_application(
    _pid: u32,
    _expected_start_time_100ns: Option<u64>,
    _force: bool,
) -> Result<Value, String> {
    Err("Application closure is not verified on this non-Windows platform".to_string())
}

pub fn open_target(_target: &str) -> Result<Value, String> {
    Err("Target open is not verified on this non-Windows platform".to_string())
}

pub fn list_displays() -> Result<Vec<DisplayInfo>, String> {
    Err("Display enumeration is not verified on this non-Windows platform".to_string())
}

pub fn list_windows(_include_untitled: bool) -> Result<Vec<WindowInfo>, String> {
    Err("Window enumeration is not verified on this non-Windows platform".to_string())
}

pub fn manage_window(
    _hwnd: u64,
    _action: &str,
    _bounds: Option<(i32, i32, i32, i32)>,
) -> Result<Value, String> {
    Err("Window management is not verified on this non-Windows platform".to_string())
}

pub fn clipboard_read(_max_bytes: usize) -> Result<ClipboardSnapshot, String> {
    Err("Clipboard read is not verified on this non-Windows platform".to_string())
}

pub fn clipboard_write(_text: &str, _max_bytes: usize) -> Result<Value, String> {
    Err("Clipboard write is not verified on this non-Windows platform".to_string())
}

pub fn show_notification(_title: &str, _body: &str) -> Result<Value, String> {
    Err("Native notification is not verified on this non-Windows platform".to_string())
}

pub fn observe_extended_resources() -> ExtendedOsResources {
    ExtendedOsResources {
        cpu_percent: None,
        battery_percent: None,
        on_ac_power: None,
        charging: None,
        uptime_seconds: 0,
        disk_total_bytes: None,
        disk_available_bytes: None,
        display_count: 0,
    }
}

pub fn capture_screen(
    _hwnd: Option<u64>,
    _region: Option<(i32, i32, i32, i32)>,
) -> Result<Value, String> {
    Err("Screen capture is not verified on this non-Windows platform".to_string())
}

pub fn inspect_accessibility_tree(
    _hwnd: u64,
    _max_depth: usize,
    _max_nodes: usize,
) -> Result<Vec<AccessibleElementInfo>, String> {
    Err("Accessibility tree inspection is not verified on this non-Windows platform".to_string())
}

pub fn invoke_accessible_element(
    _hwnd: u64,
    _action: &str,
    _value: Option<&str>,
) -> Result<Value, String> {
    Err("Accessibility invocation is not verified on this non-Windows platform".to_string())
}

pub fn send_scoped_input(
    _expected_hwnd: u64,
    _action: &str,
    _x: Option<i32>,
    _y: Option<i32>,
    _text: Option<&str>,
) -> Result<Value, String> {
    Err("Scoped input is not verified on this non-Windows platform".to_string())
}

pub struct HotkeyManager;

impl HotkeyManager {
    pub fn start(_stdout: Arc<Mutex<io::Stdout>>, _generation: u64) -> Self {
        Self
    }
    pub fn register(
        &self,
        _id: String,
        _numeric_id: i32,
        _modifiers: u32,
        _vk: u32,
    ) -> Result<(), String> {
        Err("Global hotkeys are not verified on this non-Windows platform".to_string())
    }
    pub fn unregister(&self, _id: String) -> bool {
        false
    }
    pub fn list(&self) -> Vec<(String, u32, u32)> {
        Vec::new()
    }
    pub fn stop(&mut self) {}
}

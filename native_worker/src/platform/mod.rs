use serde::Serialize;
use std::io;
use std::sync::{Arc, Mutex};

#[cfg(not(target_os = "windows"))]
mod stub;
#[cfg(target_os = "windows")]
mod windows;

#[cfg(not(target_os = "windows"))]
use stub as imp;
#[cfg(target_os = "windows")]
use windows as imp;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredApp {
    pub id: String,
    pub name: String,
    pub launch_target: String,
    pub executable_path: Option<String>,
    pub source: String,
    pub category: String,
    pub available: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunningApp {
    pub pid: u32,
    pub start_time_100ns: u64,
    pub name: String,
    pub executable_path: Option<String>,
    pub window_count: u32,
    pub is_foreground: bool,
    pub is_user_facing: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayBounds {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayInfo {
    pub id: String,
    pub name: String,
    pub bounds: DisplayBounds,
    pub work_area: DisplayBounds,
    pub is_primary: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowInfo {
    pub hwnd: u64,
    pub pid: u32,
    pub title: String,
    pub bounds: DisplayBounds,
    pub visible: bool,
    pub minimized: bool,
    pub maximized: bool,
    pub focused: bool,
    pub display_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardSnapshot {
    pub text: Option<String>,
    pub sequence_number: u32,
    pub byte_length: usize,
    pub truncated: bool,
    pub formats: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtendedOsResources {
    pub cpu_percent: Option<f64>,
    pub battery_percent: Option<u8>,
    pub on_ac_power: Option<bool>,
    pub charging: Option<bool>,
    pub uptime_seconds: u64,
    pub disk_total_bytes: Option<u64>,
    pub disk_available_bytes: Option<u64>,
    pub display_count: usize,
}

pub fn discover_applications() -> Result<Vec<DiscoveredApp>, String> {
    imp::discover_applications()
}

pub fn list_running_applications() -> Result<Vec<RunningApp>, String> {
    imp::list_running_applications()
}

pub fn launch_application(
    target: &str,
    args: &[String],
    expected_executable: Option<&str>,
) -> Result<serde_json::Value, String> {
    imp::launch_application(target, args, expected_executable)
}

pub fn close_application(
    pid: u32,
    expected_start_time_100ns: Option<u64>,
    force: bool,
) -> Result<serde_json::Value, String> {
    imp::close_application(pid, expected_start_time_100ns, force)
}

pub fn open_target(target: &str) -> Result<serde_json::Value, String> {
    imp::open_target(target)
}

pub fn list_displays() -> Result<Vec<DisplayInfo>, String> {
    imp::list_displays()
}

pub fn list_windows(include_untitled: bool) -> Result<Vec<WindowInfo>, String> {
    imp::list_windows(include_untitled)
}

pub fn manage_window(
    hwnd: u64,
    action: &str,
    bounds: Option<(i32, i32, i32, i32)>,
) -> Result<serde_json::Value, String> {
    imp::manage_window(hwnd, action, bounds)
}

pub fn clipboard_read(max_bytes: usize) -> Result<ClipboardSnapshot, String> {
    imp::clipboard_read(max_bytes)
}

pub fn clipboard_write(text: &str, max_bytes: usize) -> Result<serde_json::Value, String> {
    imp::clipboard_write(text, max_bytes)
}

pub fn show_notification(title: &str, body: &str) -> Result<serde_json::Value, String> {
    imp::show_notification(title, body)
}

pub fn observe_extended_resources() -> ExtendedOsResources {
    imp::observe_extended_resources()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessibleElementInfo {
    pub id: String,
    pub parent_id: Option<String>,
    pub hwnd: u64,
    pub class_name: String,
    pub role: String,
    pub name: String,
    pub value: Option<String>,
    pub is_sensitive: bool,
    pub enabled: bool,
    pub visible: bool,
    pub focused: bool,
    pub bounds: DisplayBounds,
    pub supported_actions: Vec<String>,
}

pub fn capture_screen(
    hwnd: Option<u64>,
    region: Option<(i32, i32, i32, i32)>,
) -> Result<serde_json::Value, String> {
    imp::capture_screen(hwnd, region)
}

pub fn inspect_accessibility_tree(
    hwnd: u64,
    max_depth: usize,
    max_nodes: usize,
) -> Result<Vec<AccessibleElementInfo>, String> {
    imp::inspect_accessibility_tree(hwnd, max_depth, max_nodes)
}

pub fn invoke_accessible_element(
    hwnd: u64,
    action: &str,
    value: Option<&str>,
) -> Result<serde_json::Value, String> {
    imp::invoke_accessible_element(hwnd, action, value)
}

pub fn send_scoped_input(
    expected_hwnd: u64,
    action: &str,
    x: Option<i32>,
    y: Option<i32>,
    text: Option<&str>,
) -> Result<serde_json::Value, String> {
    imp::send_scoped_input(expected_hwnd, action, x, y, text)
}

pub use imp::HotkeyManager;

pub fn start_hotkey_manager(stdout: Arc<Mutex<io::Stdout>>, generation: u64) -> HotkeyManager {
    imp::HotkeyManager::start(stdout, generation)
}

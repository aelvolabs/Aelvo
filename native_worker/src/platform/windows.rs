use super::{
    AccessibleElementInfo, ClipboardSnapshot, DiscoveredApp, DisplayBounds, DisplayInfo,
    ExtendedOsResources, RunningApp, WindowInfo,
};
use crate::protocol::{NativeEvent, PROTOCOL_VERSION};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::ffi::c_void;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};

type Handle = *mut c_void;
type Hwnd = isize;
type Hmonitor = isize;
type Hkey = isize;

const MAX_ENUM_ENTRIES: usize = 2000;
const MAX_IMAGE_BYTES: usize = 4 * 1024 * 1024;
const WM_CLOSE: u32 = 0x0010;
const WM_SETTEXT: u32 = 0x000C;
const BM_CLICK: u32 = 0x00F5;
const GWL_STYLE: i32 = -16;
const ES_PASSWORD: i32 = 0x0020;
const SRCCOPY: u32 = 0x00CC_0020;
const BI_RGB: u32 = 0;
const DIB_RGB_COLORS: u32 = 0;
const INPUT_MOUSE: u32 = 0;
const INPUT_KEYBOARD: u32 = 1;
const MOUSEEVENTF_LEFTDOWN: u32 = 0x0002;
const MOUSEEVENTF_LEFTUP: u32 = 0x0004;
const MOUSEEVENTF_MOVE: u32 = 0x0001;
const MOUSEEVENTF_ABSOLUTE: u32 = 0x8000;
const KEYEVENTF_UNICODE: u32 = 0x0004;
const KEYEVENTF_KEYUP: u32 = 0x0002;
const SM_CXSCREEN: i32 = 0;
const SM_CYSCREEN: i32 = 1;
const WM_HOTKEY: u32 = 0x0312;
const WM_QUIT: u32 = 0x0012;
const SW_MINIMIZE: i32 = 6;
const SW_MAXIMIZE: i32 = 3;
const SW_RESTORE: i32 = 9;
const SWP_NOZORDER: u32 = 0x0004;
const SWP_NOACTIVATE: u32 = 0x0010;
const CF_UNICODETEXT: u32 = 13;
const GMEM_MOVEABLE: u32 = 0x0002;
const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;
const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
const PROCESS_TERMINATE: u32 = 0x0001;
const HKEY_LOCAL_MACHINE: Hkey = -2147483646; // 0x80000002
const HKEY_CURRENT_USER: Hkey = -2147483647; // 0x80000001
const KEY_READ: u32 = 0x20019;
const PM_REMOVE: u32 = 0x0001;

#[repr(C)]
struct Rect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

#[repr(C)]
struct MonitorInfoExW {
    cb_size: u32,
    rc_monitor: Rect,
    rc_work: Rect,
    dw_flags: u32,
    sz_device: [u16; 32],
}

#[repr(C)]
struct ProcessEntry32W {
    dw_size: u32,
    cnt_usage: u32,
    th32_process_id: u32,
    th32_default_heap_id: usize,
    th32_module_id: u32,
    cnt_threads: u32,
    th32_parent_process_id: u32,
    pc_pri_class_base: i32,
    dw_flags: u32,
    sz_exe_file: [u16; 260],
}

#[repr(C)]
#[derive(Default)]
struct FileTime {
    dw_low_date_time: u32,
    dw_high_date_time: u32,
}

#[repr(C)]
struct SystemPowerStatus {
    ac_line_status: u8,
    battery_flag: u8,
    battery_life_percent: u8,
    system_status_flag: u8,
    battery_life_time: u32,
    battery_full_life_time: u32,
}

#[repr(C)]
struct Point {
    x: i32,
    y: i32,
}

#[repr(C)]
struct Msg {
    hwnd: Hwnd,
    message: u32,
    w_param: usize,
    l_param: isize,
    time: u32,
    pt: Point,
}

#[repr(C)]
struct BitmapInfoHeader {
    bi_size: u32,
    bi_width: i32,
    bi_height: i32,
    bi_planes: u16,
    bi_bit_count: u16,
    bi_compression: u32,
    bi_size_image: u32,
    bi_x_pels_per_meter: i32,
    bi_y_pels_per_meter: i32,
    bi_clr_used: u32,
    bi_clr_important: u32,
}

#[repr(C)]
struct BitmapInfo {
    bmi_header: BitmapInfoHeader,
    bmi_colors: [u32; 1],
}

#[repr(C)]
#[derive(Clone, Copy)]
struct MouseInput {
    dx: i32,
    dy: i32,
    mouse_data: u32,
    dw_flags: u32,
    time: u32,
    dw_extra_info: usize,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct KeybdInput {
    w_vk: u16,
    w_scan: u16,
    dw_flags: u32,
    time: u32,
    dw_extra_info: usize,
}

#[repr(C)]
union InputUnion {
    mi: MouseInput,
    ki: KeybdInput,
}

#[repr(C)]
struct Input {
    r#type: u32,
    u: InputUnion,
}

#[link(name = "gdi32")]
extern "system" {
    fn CreateCompatibleDC(hdc: isize) -> isize;
    fn DeleteDC(hdc: isize) -> i32;
    fn CreateCompatibleBitmap(hdc: isize, cx: i32, cy: i32) -> isize;
    fn SelectObject(hdc: isize, h: isize) -> isize;
    fn DeleteObject(ho: isize) -> i32;
    fn BitBlt(
        hdc: isize,
        x: i32,
        y: i32,
        cx: i32,
        cy: i32,
        hdc_src: isize,
        x1: i32,
        y1: i32,
        rop: u32,
    ) -> i32;
    fn GetDIBits(
        hdc: isize,
        hbm: isize,
        start: u32,
        c_lines: u32,
        lpv_bits: *mut u8,
        lpbmi: *mut BitmapInfo,
        usage: u32,
    ) -> i32;
}

#[link(name = "user32")]
extern "system" {
    fn GetDC(hwnd: Hwnd) -> isize;
    fn ReleaseDC(hwnd: Hwnd, hdc: isize) -> i32;
    fn PrintWindow(hwnd: Hwnd, hdc_blt: isize, n_flags: u32) -> i32;
    fn EnumChildWindows(
        hwnd_parent: Hwnd,
        lp_enum_func: unsafe extern "system" fn(Hwnd, isize) -> i32,
        l_param: isize,
    ) -> i32;
    fn GetClassNameW(hwnd: Hwnd, lp_class_name: *mut u16, n_max_count: i32) -> i32;
    fn GetWindowLongW(hwnd: Hwnd, n_index: i32) -> i32;
    fn IsWindowEnabled(hwnd: Hwnd) -> i32;
    fn GetParent(hwnd: Hwnd) -> Hwnd;
    fn GetFocus() -> Hwnd;
    fn SendMessageW(hwnd: Hwnd, msg: u32, w_param: usize, l_param: isize) -> isize;
    fn SendInput(c_inputs: u32, p_inputs: *const Input, cb_size: i32) -> u32;
    fn GetSystemMetrics(n_index: i32) -> i32;
    fn EnumWindows(
        lp_enum_func: unsafe extern "system" fn(Hwnd, isize) -> i32,
        l_param: isize,
    ) -> i32;
    fn IsWindow(hwnd: Hwnd) -> i32;
    fn IsWindowVisible(hwnd: Hwnd) -> i32;
    fn IsIconic(hwnd: Hwnd) -> i32;
    fn IsZoomed(hwnd: Hwnd) -> i32;
    fn GetForegroundWindow() -> Hwnd;
    fn SetForegroundWindow(hwnd: Hwnd) -> i32;
    fn ShowWindow(hwnd: Hwnd, n_cmd_show: i32) -> i32;
    fn SetWindowPos(
        hwnd: Hwnd,
        hwnd_after: Hwnd,
        x: i32,
        y: i32,
        cx: i32,
        cy: i32,
        flags: u32,
    ) -> i32;
    fn GetWindowRect(hwnd: Hwnd, lp_rect: *mut Rect) -> i32;
    fn GetWindowTextW(hwnd: Hwnd, lp_string: *mut u16, n_max_count: i32) -> i32;
    fn GetWindowThreadProcessId(hwnd: Hwnd, lpdw_process_id: *mut u32) -> u32;
    fn PostMessageW(hwnd: Hwnd, msg: u32, w_param: usize, l_param: isize) -> i32;
    fn EnumDisplayMonitors(
        hdc: isize,
        lprc_clip: *const Rect,
        lpfn_enum: unsafe extern "system" fn(Hmonitor, isize, *mut Rect, isize) -> i32,
        dw_data: isize,
    ) -> i32;
    fn GetMonitorInfoW(h_monitor: Hmonitor, lpmi: *mut MonitorInfoExW) -> i32;
    fn MonitorFromWindow(hwnd: Hwnd, dw_flags: u32) -> Hmonitor;
    fn OpenClipboard(hwnd_new_owner: Hwnd) -> i32;
    fn CloseClipboard() -> i32;
    fn EmptyClipboard() -> i32;
    fn GetClipboardData(u_format: u32) -> Handle;
    fn SetClipboardData(u_format: u32, h_mem: Handle) -> Handle;
    fn IsClipboardFormatAvailable(format: u32) -> i32;
    fn GetClipboardSequenceNumber() -> u32;
    fn RegisterHotKey(hwnd: Hwnd, id: i32, fs_modifiers: u32, vk: u32) -> i32;
    fn UnregisterHotKey(hwnd: Hwnd, id: i32) -> i32;
    fn PeekMessageW(lp_msg: *mut Msg, hwnd: Hwnd, min_f: u32, max_f: u32, remove: u32) -> i32;
}

#[link(name = "kernel32")]
extern "system" {
    fn CreateToolhelp32Snapshot(dw_flags: u32, th32_process_id: u32) -> Handle;
    fn Process32FirstW(h_snapshot: Handle, lppe: *mut ProcessEntry32W) -> i32;
    fn Process32NextW(h_snapshot: Handle, lppe: *mut ProcessEntry32W) -> i32;
    fn OpenProcess(dw_desired_access: u32, b_inherit_handle: i32, dw_process_id: u32) -> Handle;
    fn TerminateProcess(h_process: Handle, u_exit_code: u32) -> i32;
    fn CloseHandle(h_object: Handle) -> i32;
    fn QueryFullProcessImageNameW(
        h_process: Handle,
        dw_flags: u32,
        lp_exe_name: *mut u16,
        lpdw_size: *mut u32,
    ) -> i32;
    fn GetProcessTimes(
        h_process: Handle,
        lp_creation: *mut FileTime,
        lp_exit: *mut FileTime,
        lp_kernel: *mut FileTime,
        lp_user: *mut FileTime,
    ) -> i32;
    fn GetTickCount64() -> u64;
    fn GetSystemPowerStatus(lp_status: *mut SystemPowerStatus) -> i32;
    fn GetSystemTimes(
        lp_idle_time: *mut FileTime,
        lp_kernel_time: *mut FileTime,
        lp_user_time: *mut FileTime,
    ) -> i32;
    fn GetDiskFreeSpaceExW(
        lp_directory_name: *const u16,
        lp_free_bytes_available: *mut u64,
        lp_total_bytes: *mut u64,
        lp_total_free_bytes: *mut u64,
    ) -> i32;
    fn GlobalAlloc(u_flags: u32, dw_bytes: usize) -> Handle;
    fn GlobalLock(h_mem: Handle) -> *mut c_void;
    fn GlobalUnlock(h_mem: Handle) -> i32;
    fn GlobalSize(h_mem: Handle) -> usize;
    fn GlobalFree(h_mem: Handle) -> Handle;
}

#[link(name = "advapi32")]
extern "system" {
    fn RegOpenKeyExW(
        h_key: Hkey,
        lp_sub_key: *const u16,
        ul_options: u32,
        sam_desired: u32,
        phk_result: *mut Hkey,
    ) -> i32;
    fn RegEnumKeyExW(
        h_key: Hkey,
        dw_index: u32,
        lp_name: *mut u16,
        lpcch_name: *mut u32,
        lp_reserved: *mut u32,
        lp_class: *mut u16,
        lpcch_class: *mut u32,
        lpft_last_write_time: *mut FileTime,
    ) -> i32;
    fn RegQueryValueExW(
        h_key: Hkey,
        lp_value_name: *const u16,
        lp_reserved: *mut u32,
        lp_type: *mut u32,
        lp_data: *mut u8,
        lpcb_data: *mut u32,
    ) -> i32;
    fn RegCloseKey(h_key: Hkey) -> i32;
}

#[link(name = "shell32")]
extern "system" {
    fn ShellExecuteW(
        hwnd: Hwnd,
        lp_operation: *const u16,
        lp_file: *const u16,
        lp_parameters: *const u16,
        lp_directory: *const u16,
        n_show_cmd: i32,
    ) -> isize;
}

fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn from_wide_slice(buf: &[u16]) -> String {
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..end])
}

fn filetime_to_u64(ft: &FileTime) -> u64 {
    ((ft.dw_high_date_time as u64) << 32) | (ft.dw_low_date_time as u64)
}

fn scan_start_menu_dir(
    dir: &Path,
    depth: usize,
    out: &mut Vec<DiscoveredApp>,
    seen: &mut HashSet<String>,
) {
    if depth > 4 || out.len() >= MAX_ENUM_ENTRIES {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if out.len() >= MAX_ENUM_ENTRIES {
            break;
        }
        let path = entry.path();
        if path.is_dir() {
            scan_start_menu_dir(&path, depth + 1, out, seen);
        } else if path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("lnk"))
            .unwrap_or(false)
        {
            let name = path
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("App")
                .to_string();
            let norm = name.to_lowercase();
            if norm.contains("uninstall") || norm.contains("readme") || norm.contains("help") {
                continue;
            }
            let target = path.to_string_lossy().to_string();
            if seen.insert(format!("lnk:{}", norm)) {
                out.push(DiscoveredApp {
                    id: format!("win.lnk.{}", norm.replace(' ', "_")),
                    name,
                    launch_target: target.clone(),
                    executable_path: None,
                    source: "start_menu".to_string(),
                    category: "desktop".to_string(),
                    available: true,
                });
            }
        }
    }
}

fn scan_app_paths_hive(hive: Hkey, out: &mut Vec<DiscoveredApp>, seen: &mut HashSet<String>) {
    let subkey = to_wide_null("SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths");
    let mut root_key: Hkey = 0;
    let rc = unsafe { RegOpenKeyExW(hive, subkey.as_ptr(), 0, KEY_READ, &mut root_key) };
    if rc != 0 {
        return;
    }
    let mut idx: u32 = 0;
    loop {
        if out.len() >= MAX_ENUM_ENTRIES {
            break;
        }
        let mut name_buf = [0u16; 260];
        let mut name_len: u32 = name_buf.len() as u32;
        let er = unsafe {
            RegEnumKeyExW(
                root_key,
                idx,
                name_buf.as_mut_ptr(),
                &mut name_len,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if er != 0 {
            break;
        }
        idx += 1;
        let key_name = from_wide_slice(&name_buf[..name_len as usize]);
        let key_w = to_wide_null(&key_name);
        let mut app_key: Hkey = 0;
        if unsafe { RegOpenKeyExW(root_key, key_w.as_ptr(), 0, KEY_READ, &mut app_key) } == 0 {
            let mut val_buf = [0u8; 1024];
            let mut val_len: u32 = val_buf.len() as u32;
            let mut val_type: u32 = 0;
            let qr = unsafe {
                RegQueryValueExW(
                    app_key,
                    std::ptr::null(),
                    std::ptr::null_mut(),
                    &mut val_type,
                    val_buf.as_mut_ptr(),
                    &mut val_len,
                )
            };
            unsafe { RegCloseKey(app_key) };
            if qr == 0 && val_len >= 2 {
                let u16_slice = unsafe {
                    std::slice::from_raw_parts(
                        val_buf.as_ptr() as *const u16,
                        (val_len / 2) as usize,
                    )
                };
                let exe = from_wide_slice(u16_slice).trim_matches('"').to_string();
                if !exe.is_empty() {
                    let display = key_name
                        .strip_suffix(".exe")
                        .or_else(|| key_name.strip_suffix(".EXE"))
                        .unwrap_or(&key_name)
                        .to_string();
                    let norm = display.to_lowercase();
                    if seen.insert(format!("reg:{}", norm)) {
                        out.push(DiscoveredApp {
                            id: format!("win.reg.{}", norm.replace(' ', "_")),
                            name: display,
                            launch_target: exe.clone(),
                            executable_path: Some(exe),
                            source: "registry_app_paths".to_string(),
                            category: "registered".to_string(),
                            available: true,
                        });
                    }
                }
            }
        }
    }
    unsafe { RegCloseKey(root_key) };
}

pub fn discover_applications() -> Result<Vec<DiscoveredApp>, String> {
    let mut apps = Vec::new();
    let mut seen = HashSet::new();

    // Built-in safe Windows inbox apps
    for (id, name, exe, cat) in [
        ("win.inbox.notepad", "Notepad", "notepad.exe", "editor"),
        ("win.inbox.calc", "Calculator", "calc.exe", "utility"),
        ("win.inbox.mspaint", "Paint", "mspaint.exe", "creative"),
        (
            "win.inbox.explorer",
            "File Explorer",
            "explorer.exe",
            "system",
        ),
    ] {
        seen.insert(format!("inbox:{}", name.to_lowercase()));
        apps.push(DiscoveredApp {
            id: id.to_string(),
            name: name.to_string(),
            launch_target: exe.to_string(),
            executable_path: Some(exe.to_string()),
            source: "windows_inbox".to_string(),
            category: cat.to_string(),
            available: true,
        });
    }

    if let Ok(pd) = std::env::var("ProgramData") {
        scan_start_menu_dir(
            &PathBuf::from(pd).join("Microsoft\\Windows\\Start Menu\\Programs"),
            0,
            &mut apps,
            &mut seen,
        );
    }
    if let Ok(ad) = std::env::var("APPDATA") {
        scan_start_menu_dir(
            &PathBuf::from(ad).join("Microsoft\\Windows\\Start Menu\\Programs"),
            0,
            &mut apps,
            &mut seen,
        );
    }

    scan_app_paths_hive(HKEY_LOCAL_MACHINE, &mut apps, &mut seen);
    scan_app_paths_hive(HKEY_CURRENT_USER, &mut apps, &mut seen);
    Ok(apps)
}

unsafe extern "system" fn enum_display_cb(
    h_mon: Hmonitor,
    _hdc: isize,
    _lprc: *mut Rect,
    dw_data: isize,
) -> i32 {
    let vec = &mut *(dw_data as *mut Vec<DisplayInfo>);
    let mut mi: MonitorInfoExW = std::mem::zeroed();
    mi.cb_size = std::mem::size_of::<MonitorInfoExW>() as u32;
    if GetMonitorInfoW(h_mon, &mut mi) != 0 {
        let idx = vec.len();
        let name = from_wide_slice(&mi.sz_device);
        vec.push(DisplayInfo {
            id: format!("display-{}", idx),
            name: if name.is_empty() {
                format!("DISPLAY{}", idx + 1)
            } else {
                name
            },
            bounds: DisplayBounds {
                x: mi.rc_monitor.left,
                y: mi.rc_monitor.top,
                width: mi.rc_monitor.right - mi.rc_monitor.left,
                height: mi.rc_monitor.bottom - mi.rc_monitor.top,
            },
            work_area: DisplayBounds {
                x: mi.rc_work.left,
                y: mi.rc_work.top,
                width: mi.rc_work.right - mi.rc_work.left,
                height: mi.rc_work.bottom - mi.rc_work.top,
            },
            is_primary: (mi.dw_flags & 1) != 0,
        });
    }
    1
}

pub fn list_displays() -> Result<Vec<DisplayInfo>, String> {
    let mut displays: Vec<DisplayInfo> = Vec::new();
    let ptr = (&mut displays as *mut Vec<DisplayInfo>) as isize;
    unsafe {
        EnumDisplayMonitors(0, std::ptr::null(), enum_display_cb, ptr);
    }
    Ok(displays)
}

struct WindowEnumCtx {
    include_untitled: bool,
    fg_hwnd: Hwnd,
    monitor_map: HashMap<Hmonitor, String>,
    out: Vec<WindowInfo>,
}

unsafe extern "system" fn enum_window_cb(hwnd: Hwnd, l_param: isize) -> i32 {
    let ctx = &mut *(l_param as *mut WindowEnumCtx);
    if ctx.out.len() >= MAX_ENUM_ENTRIES {
        return 0;
    }
    let visible = IsWindowVisible(hwnd) != 0;
    if !visible && !ctx.include_untitled {
        return 1;
    }
    let mut title_buf = [0u16; 512];
    let len = GetWindowTextW(hwnd, title_buf.as_mut_ptr(), title_buf.len() as i32);
    let title = if len > 0 {
        from_wide_slice(&title_buf[..len as usize])
    } else {
        String::new()
    };
    if !ctx.include_untitled && title.trim().is_empty() {
        return 1;
    }
    let mut pid: u32 = 0;
    GetWindowThreadProcessId(hwnd, &mut pid);
    let mut rect = Rect {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    GetWindowRect(hwnd, &mut rect);
    let mon = MonitorFromWindow(hwnd, 2);
    let display_id = ctx
        .monitor_map
        .get(&mon)
        .cloned()
        .unwrap_or_else(|| "display-0".to_string());

    ctx.out.push(WindowInfo {
        hwnd: hwnd as u64,
        pid,
        title,
        bounds: DisplayBounds {
            x: rect.left,
            y: rect.top,
            width: rect.right - rect.left,
            height: rect.bottom - rect.top,
        },
        visible,
        minimized: IsIconic(hwnd) != 0,
        maximized: IsZoomed(hwnd) != 0,
        focused: hwnd == ctx.fg_hwnd,
        display_id,
    });
    1
}

unsafe extern "system" fn collect_mon_handles(
    h_mon: Hmonitor,
    _hdc: isize,
    _lprc: *mut Rect,
    dw_data: isize,
) -> i32 {
    let map = &mut *(dw_data as *mut HashMap<Hmonitor, String>);
    let id = format!("display-{}", map.len());
    map.insert(h_mon, id);
    1
}

pub fn list_windows(include_untitled: bool) -> Result<Vec<WindowInfo>, String> {
    let mut monitor_map: HashMap<Hmonitor, String> = HashMap::new();
    unsafe {
        EnumDisplayMonitors(
            0,
            std::ptr::null(),
            collect_mon_handles,
            (&mut monitor_map as *mut HashMap<Hmonitor, String>) as isize,
        );
    }
    let mut ctx = WindowEnumCtx {
        include_untitled,
        fg_hwnd: unsafe { GetForegroundWindow() },
        monitor_map,
        out: Vec::new(),
    };
    unsafe {
        EnumWindows(enum_window_cb, (&mut ctx as *mut WindowEnumCtx) as isize);
    }
    Ok(ctx.out)
}

pub fn list_running_applications() -> Result<Vec<RunningApp>, String> {
    let windows = list_windows(false).unwrap_or_default();
    let mut win_counts: HashMap<u32, u32> = HashMap::new();
    let mut fg_pid: Option<u32> = None;
    for w in &windows {
        *win_counts.entry(w.pid).or_insert(0) += 1;
        if w.focused {
            fg_pid = Some(w.pid);
        }
    }

    let snap = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snap.is_null() || snap as isize == -1 {
        return Err("CreateToolhelp32Snapshot failed".to_string());
    }

    let mut pe: ProcessEntry32W = unsafe { std::mem::zeroed() };
    pe.dw_size = std::mem::size_of::<ProcessEntry32W>() as u32;
    let mut out = Vec::new();
    let mut ok = unsafe { Process32FirstW(snap, &mut pe) };
    while ok != 0 && out.len() < MAX_ENUM_ENTRIES {
        let pid = pe.th32_process_id;
        let name = from_wide_slice(&pe.sz_exe_file);
        let mut start_time_100ns = 0u64;
        let mut exe_path = None;
        if pid > 4 {
            let h = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
            if !h.is_null() {
                let mut c = FileTime::default();
                let mut e = FileTime::default();
                let mut k = FileTime::default();
                let mut u = FileTime::default();
                if unsafe { GetProcessTimes(h, &mut c, &mut e, &mut k, &mut u) } != 0 {
                    start_time_100ns = filetime_to_u64(&c);
                }
                let mut pbuf = [0u16; 512];
                let mut plen: u32 = pbuf.len() as u32;
                if unsafe { QueryFullProcessImageNameW(h, 0, pbuf.as_mut_ptr(), &mut plen) } != 0 {
                    exe_path = Some(from_wide_slice(&pbuf[..plen as usize]));
                }
                unsafe { CloseHandle(h) };
            }
        }
        let wc = *win_counts.get(&pid).unwrap_or(&0);
        out.push(RunningApp {
            pid,
            start_time_100ns,
            name,
            executable_path: exe_path,
            window_count: wc,
            is_foreground: fg_pid == Some(pid),
            is_user_facing: wc > 0,
        });
        ok = unsafe { Process32NextW(snap, &mut pe) };
    }
    unsafe { CloseHandle(snap) };
    Ok(out)
}

fn is_forbidden_shell_target(target: &str) -> bool {
    let lower = Path::new(target)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(target)
        .to_lowercase();
    matches!(
        lower.as_str(),
        "cmd"
            | "cmd.exe"
            | "powershell"
            | "powershell.exe"
            | "pwsh"
            | "pwsh.exe"
            | "sh"
            | "bash"
            | "wsl"
            | "wsl.exe"
            | "wscript"
            | "wscript.exe"
            | "cscript"
            | "cscript.exe"
            | "mshta"
            | "mshta.exe"
            | "rundll32"
            | "rundll32.exe"
            | "regsvr32"
            | "regsvr32.exe"
            | "certutil"
            | "certutil.exe"
    )
}

fn is_allowed_inbox_app(target: &str) -> bool {
    matches!(
        target.to_lowercase().as_str(),
        "notepad.exe" | "calc.exe" | "mspaint.exe" | "explorer.exe"
    )
}

pub fn launch_application(
    target: &str,
    args: &[String],
    expected_executable: Option<&str>,
) -> Result<Value, String> {
    let trimmed = target.trim();
    if trimmed.is_empty() {
        return Err("Empty launch target".to_string());
    }
    if is_forbidden_shell_target(trimmed) {
        return Err(format!(
            "Shell/interpreter launch '{}' is denied by OS policy",
            trimmed
        ));
    }
    if let Some(expected) = expected_executable {
        if !trimmed.eq_ignore_ascii_case(expected.trim()) {
            return Err(format!(
                "Executable mismatch: expected '{}', got '{}'",
                expected, trimmed
            ));
        }
    }
    let target_path = Path::new(trimmed);
    if !is_allowed_inbox_app(trimmed) && (!target_path.is_absolute() || !target_path.exists()) {
        return Err(format!(
            "Launch target '{}' must be a verified absolute path or inbox application",
            trimmed
        ));
    }

    // If launching a .lnk shortcut, use ShellExecuteW with no arbitrary args
    if trimmed.to_lowercase().ends_with(".lnk") {
        let op = to_wide_null("open");
        let file = to_wide_null(trimmed);
        let rc = unsafe {
            ShellExecuteW(
                0,
                op.as_ptr(),
                file.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                1,
            )
        };
        if rc <= 32 {
            return Err(format!(
                "ShellExecuteW failed for '{}' (code={})",
                trimmed, rc
            ));
        }
        return Ok(json!({ "launched": true, "via": "shell_execute", "target": trimmed }));
    }

    let child = Command::new(trimmed)
        .args(args)
        .spawn()
        .map_err(|e| format!("Failed to launch '{}': {}", trimmed, e))?;
    Ok(json!({
        "launched": true,
        "via": "direct_spawn",
        "pid": child.id(),
        "target": trimmed
    }))
}

pub fn open_target(target: &str) -> Result<Value, String> {
    let trimmed = target.trim();
    if trimmed.is_empty() {
        return Err("Empty target".to_string());
    }
    let op = to_wide_null("open");
    let file = to_wide_null(trimmed);
    let rc = unsafe {
        ShellExecuteW(
            0,
            op.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            1,
        )
    };
    if rc <= 32 {
        return Err(format!(
            "ShellExecuteW failed for '{}' (code={})",
            trimmed, rc
        ));
    }
    Ok(json!({ "opened": true, "target": trimmed }))
}

pub fn close_application(
    pid: u32,
    expected_start_time_100ns: Option<u64>,
    force: bool,
) -> Result<Value, String> {
    if pid <= 4 || pid == std::process::id() {
        return Err(format!("Refusing to close protected PID {}", pid));
    }
    let running = list_running_applications().unwrap_or_default();
    if let Some(proc_info) = running.iter().find(|p| p.pid == pid) {
        if let Some(expected_st) = expected_start_time_100ns {
            if proc_info.start_time_100ns != expected_st {
                return Err(format!(
                    "PID {} start-time mismatch (possible PID reuse)",
                    pid
                ));
            }
        }
        let lower = proc_info.name.to_lowercase();
        let is_core_protected = matches!(
            lower.as_str(),
            "csrss.exe"
                | "lsass.exe"
                | "wininit.exe"
                | "services.exe"
                | "smss.exe"
                | "svchost.exe"
                | "winlogon.exe"
                | "dwm.exe"
                | "fontdrvhost.exe"
                | "audiodg.exe"
                | "spoolsv.exe"
        );
        if is_core_protected || (force && lower == "explorer.exe") {
            return Err(format!(
                "Refusing to close protected system process '{}'",
                proc_info.name
            ));
        }
    }

    if !force {
        let windows = list_windows(true).unwrap_or_default();
        let mut posted = 0u32;
        for w in windows.iter().filter(|w| w.pid == pid) {
            if unsafe { PostMessageW(w.hwnd as Hwnd, WM_CLOSE, 0, 0) } != 0 {
                posted += 1;
            }
        }
        return Ok(
            json!({ "requested": true, "graceful": true, "windowsSignaled": posted, "pid": pid }),
        );
    }

    let h = unsafe { OpenProcess(PROCESS_TERMINATE, 0, pid) };
    if h.is_null() {
        return Err(format!(
            "OpenProcess(PROCESS_TERMINATE) failed for PID {}",
            pid
        ));
    }
    let ok = unsafe { TerminateProcess(h, 1) } != 0;
    unsafe { CloseHandle(h) };
    if !ok {
        return Err(format!("TerminateProcess failed for PID {}", pid));
    }
    Ok(json!({ "terminated": true, "graceful": false, "pid": pid }))
}

pub fn manage_window(
    hwnd_u64: u64,
    action: &str,
    bounds: Option<(i32, i32, i32, i32)>,
) -> Result<Value, String> {
    let hwnd = hwnd_u64 as Hwnd;
    if unsafe { IsWindow(hwnd) } == 0 {
        return Err(format!("Stale or invalid window handle {}", hwnd_u64));
    }
    match action {
        "focus" => {
            if unsafe { IsIconic(hwnd) } != 0 {
                unsafe { ShowWindow(hwnd, SW_RESTORE) };
            }
            let set_ok = unsafe { SetForegroundWindow(hwnd) } != 0;
            let fg_now = unsafe { GetForegroundWindow() } == hwnd;
            Ok(
                json!({ "hwnd": hwnd_u64, "action": "focus", "apiReturned": set_ok, "focused": fg_now }),
            )
        }
        "minimize" => {
            unsafe { ShowWindow(hwnd, SW_MINIMIZE) };
            Ok(
                json!({ "hwnd": hwnd_u64, "action": "minimize", "minimized": unsafe { IsIconic(hwnd) } != 0 }),
            )
        }
        "maximize" => {
            unsafe { ShowWindow(hwnd, SW_MAXIMIZE) };
            Ok(
                json!({ "hwnd": hwnd_u64, "action": "maximize", "maximized": unsafe { IsZoomed(hwnd) } != 0 }),
            )
        }
        "restore" => {
            unsafe { ShowWindow(hwnd, SW_RESTORE) };
            Ok(json!({ "hwnd": hwnd_u64, "action": "restore" }))
        }
        "move_resize" => {
            let (x, y, w, h) = bounds.ok_or_else(|| "move_resize requires bounds".to_string())?;
            let ok = unsafe {
                SetWindowPos(
                    hwnd,
                    0,
                    x,
                    y,
                    w.max(80),
                    h.max(60),
                    SWP_NOZORDER | SWP_NOACTIVATE,
                )
            } != 0;
            let mut r = Rect {
                left: 0,
                top: 0,
                right: 0,
                bottom: 0,
            };
            unsafe { GetWindowRect(hwnd, &mut r) };
            Ok(json!({
                "hwnd": hwnd_u64,
                "action": "move_resize",
                "ok": ok,
                "actualBounds": { "x": r.left, "y": r.top, "width": r.right - r.left, "height": r.bottom - r.top }
            }))
        }
        other => Err(format!("Unsupported window action '{}'", other)),
    }
}

pub fn clipboard_read(max_bytes: usize) -> Result<ClipboardSnapshot, String> {
    let seq = unsafe { GetClipboardSequenceNumber() };
    let mut formats = Vec::new();
    let has_text = unsafe { IsClipboardFormatAvailable(CF_UNICODETEXT) } != 0;
    if has_text {
        formats.push("text/plain".to_string());
    }
    if !has_text {
        return Ok(ClipboardSnapshot {
            text: None,
            sequence_number: seq,
            byte_length: 0,
            truncated: false,
            formats,
        });
    }
    if unsafe { OpenClipboard(0) } == 0 {
        return Err("Clipboard temporarily unavailable (OpenClipboard failed)".to_string());
    }
    let result = (|| {
        let h_data = unsafe { GetClipboardData(CF_UNICODETEXT) };
        if h_data.is_null() {
            return Ok(ClipboardSnapshot {
                text: None,
                sequence_number: seq,
                byte_length: 0,
                truncated: false,
                formats: formats.clone(),
            });
        }
        let ptr = unsafe { GlobalLock(h_data) } as *const u16;
        if ptr.is_null() {
            return Err("GlobalLock failed reading clipboard".to_string());
        }
        let byte_size = unsafe { GlobalSize(h_data) };
        let max_u16 = (byte_size / 2).min(max_bytes);
        let slice = unsafe { std::slice::from_raw_parts(ptr, max_u16) };
        let full = from_wide_slice(slice);
        unsafe { GlobalUnlock(h_data) };
        let raw_bytes = full.len();
        let mut truncated = false;
        let text = if raw_bytes > max_bytes {
            truncated = true;
            let mut end = max_bytes;
            while !full.is_char_boundary(end) && end > 0 {
                end -= 1;
            }
            full[..end].to_string()
        } else {
            full
        };
        Ok(ClipboardSnapshot {
            byte_length: text.len(),
            text: Some(text),
            sequence_number: unsafe { GetClipboardSequenceNumber() },
            truncated,
            formats: formats.clone(),
        })
    })();
    unsafe { CloseClipboard() };
    result
}

pub fn clipboard_write(text: &str, max_bytes: usize) -> Result<Value, String> {
    if text.len() > max_bytes {
        return Err(format!(
            "Clipboard payload {} bytes exceeds max {} bytes",
            text.len(),
            max_bytes
        ));
    }
    let wide = to_wide_null(text);
    let byte_len = wide.len() * 2;
    let h_mem = unsafe { GlobalAlloc(GMEM_MOVEABLE, byte_len) };
    if h_mem.is_null() {
        return Err("GlobalAlloc failed for clipboard write".to_string());
    }
    let dst = unsafe { GlobalLock(h_mem) } as *mut u16;
    if dst.is_null() {
        unsafe { GlobalFree(h_mem) };
        return Err("GlobalLock failed for clipboard write".to_string());
    }
    unsafe {
        std::ptr::copy_nonoverlapping(wide.as_ptr(), dst, wide.len());
        GlobalUnlock(h_mem);
    }
    if unsafe { OpenClipboard(0) } == 0 {
        unsafe { GlobalFree(h_mem) };
        return Err("OpenClipboard failed".to_string());
    }
    unsafe { EmptyClipboard() };
    let set_res = unsafe { SetClipboardData(CF_UNICODETEXT, h_mem) };
    unsafe { CloseClipboard() };
    if set_res.is_null() {
        unsafe { GlobalFree(h_mem) };
        return Err("SetClipboardData failed".to_string());
    }
    let seq = unsafe { GetClipboardSequenceNumber() };
    Ok(json!({ "written": true, "byteLength": text.len(), "sequenceNumber": seq }))
}

pub fn show_notification(title: &str, body: &str) -> Result<Value, String> {
    let script = r#"
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$t = [System.Security.SecurityElement]::Escape($env:AELVO_TOAST_TITLE)
$b = [System.Security.SecurityElement]::Escape($env:AELVO_TOAST_BODY)
$xml.LoadXml("<toast><visual><binding template='ToastGeneric'><text>$t</text><text>$b</text></binding></visual></toast>")
$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('AELVO').Show($toast)
"#;
    let status = Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-Command",
            script,
        ])
        .env("AELVO_TOAST_TITLE", title)
        .env("AELVO_TOAST_BODY", body)
        .status()
        .map_err(|e| format!("Failed to invoke Windows Toast notification: {}", e))?;
    Ok(json!({
        "submitted": status.success(),
        "backend": "winrt_toast",
        "exitCode": status.code()
    }))
}

pub fn observe_extended_resources() -> ExtendedOsResources {
    let mut idle1 = FileTime::default();
    let mut kern1 = FileTime::default();
    let mut user1 = FileTime::default();
    let mut cpu_percent = None;
    if unsafe { GetSystemTimes(&mut idle1, &mut kern1, &mut user1) } != 0 {
        std::thread::sleep(std::time::Duration::from_millis(25));
        let mut idle2 = FileTime::default();
        let mut kern2 = FileTime::default();
        let mut user2 = FileTime::default();
        if unsafe { GetSystemTimes(&mut idle2, &mut kern2, &mut user2) } != 0 {
            let idle_d = filetime_to_u64(&idle2).saturating_sub(filetime_to_u64(&idle1));
            let kern_d = filetime_to_u64(&kern2).saturating_sub(filetime_to_u64(&kern1));
            let user_d = filetime_to_u64(&user2).saturating_sub(filetime_to_u64(&user1));
            let total = kern_d + user_d;
            if total > 0 {
                let busy = total.saturating_sub(idle_d);
                cpu_percent = Some(((busy as f64) * 100.0 / (total as f64)).clamp(0.0, 100.0));
            }
        }
    }

    let mut pwr = SystemPowerStatus {
        ac_line_status: 255,
        battery_flag: 255,
        battery_life_percent: 255,
        system_status_flag: 0,
        battery_life_time: 0,
        battery_full_life_time: 0,
    };
    let mut battery_percent = None;
    let mut on_ac_power = None;
    let mut charging = None;
    if unsafe { GetSystemPowerStatus(&mut pwr) } != 0 {
        if pwr.ac_line_status <= 1 {
            on_ac_power = Some(pwr.ac_line_status == 1);
        }
        if pwr.battery_life_percent <= 100 && pwr.battery_flag != 128 {
            battery_percent = Some(pwr.battery_life_percent);
            charging = Some((pwr.battery_flag & 8) != 0);
        }
    }

    let mut avail_bytes: u64 = 0;
    let mut total_bytes: u64 = 0;
    let mut free_bytes: u64 = 0;
    let root_w = to_wide_null("C:\\");
    let (disk_total_bytes, disk_available_bytes) = if unsafe {
        GetDiskFreeSpaceExW(
            root_w.as_ptr(),
            &mut avail_bytes,
            &mut total_bytes,
            &mut free_bytes,
        )
    } != 0
    {
        (Some(total_bytes), Some(avail_bytes))
    } else {
        (None, None)
    };

    let display_count = list_displays().map(|d| d.len()).unwrap_or(0);
    let uptime_seconds = unsafe { GetTickCount64() } / 1000;

    ExtendedOsResources {
        cpu_percent,
        battery_percent,
        on_ac_power,
        charging,
        uptime_seconds,
        disk_total_bytes,
        disk_available_bytes,
        display_count,
    }
}

enum HotkeyCmd {
    Register {
        id: String,
        numeric_id: i32,
        modifiers: u32,
        vk: u32,
        reply: Sender<Result<(), String>>,
    },
    Unregister {
        id: String,
        reply: Sender<bool>,
    },
    List {
        reply: Sender<Vec<(String, u32, u32)>>,
    },
    Shutdown,
}

pub struct HotkeyManager {
    stop_flag: Arc<AtomicBool>,
    tx: Sender<HotkeyCmd>,
    handle: Option<JoinHandle<()>>,
}

impl HotkeyManager {
    pub fn start(stdout: Arc<Mutex<io::Stdout>>, generation: u64) -> Self {
        let stop_flag = Arc::new(AtomicBool::new(false));
        let stop_clone = Arc::clone(&stop_flag);
        let (tx, rx) = mpsc::channel::<HotkeyCmd>();

        let handle = thread::spawn(move || {
            let mut active: HashMap<i32, (String, u32, u32)> = HashMap::new();
            let mut name_to_num: HashMap<String, i32> = HashMap::new();
            let mut msg = Msg {
                hwnd: 0,
                message: 0,
                w_param: 0,
                l_param: 0,
                time: 0,
                pt: Point { x: 0, y: 0 },
            };

            while !stop_clone.load(Ordering::Relaxed) {
                while let Ok(cmd) = rx.try_recv() {
                    match cmd {
                        HotkeyCmd::Register {
                            id,
                            numeric_id,
                            modifiers,
                            vk,
                            reply,
                        } => {
                            if name_to_num.contains_key(&id) {
                                let _ =
                                    reply.send(Err(format!("Hotkey '{}' already registered", id)));
                                continue;
                            }
                            let ok = unsafe { RegisterHotKey(0, numeric_id, modifiers, vk) } != 0;
                            if ok {
                                active.insert(numeric_id, (id.clone(), modifiers, vk));
                                name_to_num.insert(id, numeric_id);
                                let _ = reply.send(Ok(()));
                            } else {
                                let _ = reply.send(Err(format!(
                                    "RegisterHotKey failed (conflict or unsupported key mod={} vk={})",
                                    modifiers, vk
                                )));
                            }
                        }
                        HotkeyCmd::Unregister { id, reply } => {
                            if let Some(num) = name_to_num.remove(&id) {
                                unsafe { UnregisterHotKey(0, num) };
                                active.remove(&num);
                                let _ = reply.send(true);
                            } else {
                                let _ = reply.send(false);
                            }
                        }
                        HotkeyCmd::List { reply } => {
                            let list = active
                                .values()
                                .map(|(s, m, v)| (s.clone(), *m, *v))
                                .collect();
                            let _ = reply.send(list);
                        }
                        HotkeyCmd::Shutdown => {
                            stop_clone.store(true, Ordering::Relaxed);
                            break;
                        }
                    }
                }

                while unsafe { PeekMessageW(&mut msg, 0, 0, 0, PM_REMOVE) } != 0 {
                    if msg.message == WM_QUIT {
                        stop_clone.store(true, Ordering::Relaxed);
                        break;
                    }
                    if msg.message == WM_HOTKEY {
                        let num = msg.w_param as i32;
                        if let Some((id, modifiers, vk)) = active.get(&num) {
                            let ev = NativeEvent {
                                protocol_version: PROTOCOL_VERSION,
                                kind: "event",
                                generation,
                                event: "hotkey.triggered".to_string(),
                                payload: json!({ "id": id, "modifiers": modifiers, "vk": vk }),
                            };
                            if let Ok(line) = serde_json::to_string(&ev) {
                                if let Ok(mut out) = stdout.lock() {
                                    let _ = writeln!(out, "{}", line);
                                    let _ = out.flush();
                                }
                            }
                        }
                    }
                }

                thread::sleep(std::time::Duration::from_millis(15));
            }

            for num in active.keys() {
                unsafe { UnregisterHotKey(0, *num) };
            }
        });

        Self {
            stop_flag,
            tx,
            handle: Some(handle),
        }
    }

    pub fn register(
        &self,
        id: String,
        numeric_id: i32,
        modifiers: u32,
        vk: u32,
    ) -> Result<(), String> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.tx
            .send(HotkeyCmd::Register {
                id,
                numeric_id,
                modifiers,
                vk,
                reply: reply_tx,
            })
            .map_err(|_| "Hotkey thread unavailable".to_string())?;
        reply_rx
            .recv()
            .map_err(|_| "Hotkey thread dropped reply".to_string())?
    }

    pub fn unregister(&self, id: String) -> bool {
        let (reply_tx, reply_rx) = mpsc::channel();
        if self
            .tx
            .send(HotkeyCmd::Unregister {
                id,
                reply: reply_tx,
            })
            .is_err()
        {
            return false;
        }
        reply_rx.recv().unwrap_or(false)
    }

    pub fn list(&self) -> Vec<(String, u32, u32)> {
        let (reply_tx, reply_rx) = mpsc::channel();
        if self.tx.send(HotkeyCmd::List { reply: reply_tx }).is_err() {
            return Vec::new();
        }
        reply_rx.recv().unwrap_or_default()
    }

    pub fn stop(&mut self) {
        self.stop_flag.store(true, Ordering::Relaxed);
        let _ = self.tx.send(HotkeyCmd::Shutdown);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

fn encode_base64(input: &[u8]) -> String {
    const CHARS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as usize;
        let b1 = if chunk.len() > 1 {
            chunk[1] as usize
        } else {
            0
        };
        let b2 = if chunk.len() > 2 {
            chunk[2] as usize
        } else {
            0
        };
        out.push(CHARS[b0 >> 2] as char);
        out.push(CHARS[((b0 & 0x03) << 4) | (b1 >> 4)] as char);
        out.push(if chunk.len() > 1 {
            CHARS[((b1 & 0x0f) << 2) | (b2 >> 6)] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            CHARS[b2 & 0x3f] as char
        } else {
            '='
        });
    }
    out
}

pub fn capture_screen(
    hwnd_opt: Option<u64>,
    region_opt: Option<(i32, i32, i32, i32)>,
) -> Result<Value, String> {
    let (src_hwnd, src_x, src_y, width, height, target_type) = if let Some(hwnd_u64) = hwnd_opt {
        let hwnd = hwnd_u64 as Hwnd;
        if unsafe { IsWindow(hwnd) } == 0 {
            return Err(format!("Stale or invalid window handle {}", hwnd_u64));
        }
        let mut r = Rect {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };
        unsafe { GetWindowRect(hwnd, &mut r) };
        let w = (r.right - r.left).max(1);
        let h = (r.bottom - r.top).max(1);
        (hwnd, r.left, r.top, w, h, "window")
    } else if let Some((x, y, w, h)) = region_opt {
        if w <= 0 || h <= 0 {
            return Err("Invalid capture region dimensions".to_string());
        }
        (0, x, y, w, h, "region")
    } else {
        return Err("Explicit hwnd or region is required for capture_screen".to_string());
    };

    // Cap dimensions so raw 24-bit BMP never exceeds MAX_IMAGE_BYTES (4 MiB)
    let row_stride = (width as usize * 3).div_ceil(4) * 4;
    let pixel_bytes = row_stride.saturating_mul(height as usize);
    if pixel_bytes + 54 > MAX_IMAGE_BYTES {
        return Err(format!(
            "Capture dimensions {}x{} ({} bytes) exceed max {} bytes",
            width,
            height,
            pixel_bytes + 54,
            MAX_IMAGE_BYTES
        ));
    }

    let hdc_screen = unsafe { GetDC(0) };
    if hdc_screen == 0 {
        return Err("GetDC(0) failed".to_string());
    }
    let hdc_mem = unsafe { CreateCompatibleDC(hdc_screen) };
    let hbm = unsafe { CreateCompatibleBitmap(hdc_screen, width, height) };
    if hdc_mem == 0 || hbm == 0 {
        if hbm != 0 {
            unsafe { DeleteObject(hbm) };
        }
        if hdc_mem != 0 {
            unsafe { DeleteDC(hdc_mem) };
        }
        unsafe { ReleaseDC(0, hdc_screen) };
        return Err("CreateCompatibleDC/Bitmap failed".to_string());
    }

    let old = unsafe { SelectObject(hdc_mem, hbm) };
    let captured_ok = if src_hwnd != 0 {
        // Prefer PrintWindow (PW_RENDERFULLCONTENT = 2) for window-scoped capture, fallback to BitBlt
        let pw = unsafe { PrintWindow(src_hwnd, hdc_mem, 2) };
        if pw != 0 {
            true
        } else {
            unsafe {
                BitBlt(
                    hdc_mem, 0, 0, width, height, hdc_screen, src_x, src_y, SRCCOPY,
                ) != 0
            }
        }
    } else {
        unsafe {
            BitBlt(
                hdc_mem, 0, 0, width, height, hdc_screen, src_x, src_y, SRCCOPY,
            ) != 0
        }
    };

    let mut bmi = BitmapInfo {
        bmi_header: BitmapInfoHeader {
            bi_size: std::mem::size_of::<BitmapInfoHeader>() as u32,
            bi_width: width,
            bi_height: height, // bottom-up standard BMP
            bi_planes: 1,
            bi_bit_count: 24,
            bi_compression: BI_RGB,
            bi_size_image: pixel_bytes as u32,
            bi_x_pels_per_meter: 0,
            bi_y_pels_per_meter: 0,
            bi_clr_used: 0,
            bi_clr_important: 0,
        },
        bmi_colors: [0],
    };

    unsafe { SelectObject(hdc_mem, old) };
    let mut pixels = vec![0u8; pixel_bytes];
    let lines = if captured_ok {
        unsafe {
            GetDIBits(
                hdc_mem,
                hbm,
                0,
                height as u32,
                pixels.as_mut_ptr(),
                &mut bmi,
                DIB_RGB_COLORS,
            )
        }
    } else {
        0
    };

    unsafe {
        DeleteObject(hbm);
        DeleteDC(hdc_mem);
        ReleaseDC(0, hdc_screen);
    }

    if !captured_ok || lines == 0 {
        return Err("Screen capture failed (BitBlt/PrintWindow/GetDIBits returned 0)".to_string());
    }

    let file_size = (54 + pixel_bytes) as u32;
    let mut bmp = Vec::with_capacity(file_size as usize);
    bmp.extend_from_slice(b"BM");
    bmp.extend_from_slice(&file_size.to_le_bytes());
    bmp.extend_from_slice(&0u32.to_le_bytes());
    bmp.extend_from_slice(&54u32.to_le_bytes());
    bmp.extend_from_slice(&(bmi.bmi_header.bi_size).to_le_bytes());
    bmp.extend_from_slice(&width.to_le_bytes());
    bmp.extend_from_slice(&height.to_le_bytes());
    bmp.extend_from_slice(&1u16.to_le_bytes());
    bmp.extend_from_slice(&24u16.to_le_bytes());
    bmp.extend_from_slice(&BI_RGB.to_le_bytes());
    bmp.extend_from_slice(&(pixel_bytes as u32).to_le_bytes());
    bmp.extend_from_slice(&0i32.to_le_bytes());
    bmp.extend_from_slice(&0i32.to_le_bytes());
    bmp.extend_from_slice(&0u32.to_le_bytes());
    bmp.extend_from_slice(&0u32.to_le_bytes());
    bmp.extend_from_slice(&pixels);

    Ok(json!({
        "targetType": target_type,
        "hwnd": hwnd_opt,
        "bounds": { "x": src_x, "y": src_y, "width": width, "height": height },
        "mimeType": "image/bmp",
        "byteLength": bmp.len(),
        "dataBase64": encode_base64(&bmp),
    }))
}

fn infer_role_from_class(class_name: &str) -> (&'static str, Vec<String>) {
    let lower = class_name.to_lowercase();
    if lower.contains("button") {
        ("button", vec!["invoke".to_string(), "focus".to_string()])
    } else if lower.contains("edit") || lower.contains("richedit") {
        (
            "textbox",
            vec!["set_value".to_string(), "focus".to_string()],
        )
    } else if lower.contains("combobox") {
        ("combobox", vec!["focus".to_string(), "expand".to_string()])
    } else if lower.contains("listbox") || lower.contains("listview") {
        ("list", vec!["focus".to_string()])
    } else if lower.contains("treeview") {
        ("tree", vec!["focus".to_string()])
    } else if lower.contains("static") {
        ("text", vec![])
    } else if lower.contains("scrollbar") {
        ("scrollbar", vec![])
    } else {
        ("pane", vec!["focus".to_string()])
    }
}

struct A11yEnumCtx {
    root_hwnd: Hwnd,
    max_nodes: usize,
    focus_hwnd: Hwnd,
    out: Vec<AccessibleElementInfo>,
}

unsafe extern "system" fn enum_child_a11y_cb(hwnd: Hwnd, l_param: isize) -> i32 {
    let ctx = &mut *(l_param as *mut A11yEnumCtx);
    if ctx.out.len() >= ctx.max_nodes {
        return 0;
    }
    let mut cls_buf = [0u16; 128];
    let cls_len = GetClassNameW(hwnd, cls_buf.as_mut_ptr(), cls_buf.len() as i32);
    let class_name = if cls_len > 0 {
        from_wide_slice(&cls_buf[..cls_len as usize])
    } else {
        "Unknown".to_string()
    };
    let style = GetWindowLongW(hwnd, GWL_STYLE);
    let (role, actions) = infer_role_from_class(&class_name);
    let is_sensitive = role == "textbox" && (style & ES_PASSWORD) != 0;

    let mut text_buf = [0u16; 256];
    let txt_len = GetWindowTextW(hwnd, text_buf.as_mut_ptr(), text_buf.len() as i32);
    let raw_text = if txt_len > 0 {
        from_wide_slice(&text_buf[..txt_len as usize])
    } else {
        String::new()
    };

    let mut r = Rect {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    GetWindowRect(hwnd, &mut r);
    let parent = GetParent(hwnd);
    let parent_id = if parent == 0 || parent == ctx.root_hwnd {
        Some(format!("hwnd:{}", ctx.root_hwnd as u64))
    } else {
        Some(format!("hwnd:{}", parent as u64))
    };

    ctx.out.push(AccessibleElementInfo {
        id: format!("hwnd:{}", hwnd as u64),
        parent_id,
        hwnd: hwnd as u64,
        class_name,
        role: role.to_string(),
        name: if is_sensitive {
            "[REDACTED_PASSWORD_FIELD]".to_string()
        } else {
            raw_text.clone()
        },
        value: if is_sensitive || role != "textbox" {
            None
        } else {
            Some(raw_text)
        },
        is_sensitive,
        enabled: IsWindowEnabled(hwnd) != 0,
        visible: IsWindowVisible(hwnd) != 0,
        focused: hwnd == ctx.focus_hwnd,
        bounds: DisplayBounds {
            x: r.left,
            y: r.top,
            width: r.right - r.left,
            height: r.bottom - r.top,
        },
        supported_actions: if is_sensitive { vec![] } else { actions },
    });
    1
}

pub fn inspect_accessibility_tree(
    hwnd_u64: u64,
    _max_depth: usize,
    max_nodes: usize,
) -> Result<Vec<AccessibleElementInfo>, String> {
    let hwnd = hwnd_u64 as Hwnd;
    if unsafe { IsWindow(hwnd) } == 0 {
        return Err(format!("Stale or invalid window handle {}", hwnd_u64));
    }
    let mut r = Rect {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    unsafe { GetWindowRect(hwnd, &mut r) };
    let mut title_buf = [0u16; 256];
    let t_len = unsafe { GetWindowTextW(hwnd, title_buf.as_mut_ptr(), title_buf.len() as i32) };
    let title = if t_len > 0 {
        from_wide_slice(&title_buf[..t_len as usize])
    } else {
        String::new()
    };

    let root = AccessibleElementInfo {
        id: format!("hwnd:{}", hwnd_u64),
        parent_id: None,
        hwnd: hwnd_u64,
        class_name: "Window".to_string(),
        role: "window".to_string(),
        name: title,
        value: None,
        is_sensitive: false,
        enabled: unsafe { IsWindowEnabled(hwnd) != 0 },
        visible: unsafe { IsWindowVisible(hwnd) != 0 },
        focused: unsafe { GetForegroundWindow() == hwnd },
        bounds: DisplayBounds {
            x: r.left,
            y: r.top,
            width: r.right - r.left,
            height: r.bottom - r.top,
        },
        supported_actions: vec!["focus".to_string()],
    };

    let mut ctx = A11yEnumCtx {
        root_hwnd: hwnd,
        max_nodes: max_nodes.clamp(1, 500),
        focus_hwnd: unsafe { GetFocus() },
        out: vec![root],
    };
    unsafe {
        EnumChildWindows(
            hwnd,
            enum_child_a11y_cb,
            (&mut ctx as *mut A11yEnumCtx) as isize,
        );
    }
    Ok(ctx.out)
}

pub fn invoke_accessible_element(
    hwnd_u64: u64,
    action: &str,
    value: Option<&str>,
) -> Result<Value, String> {
    let hwnd = hwnd_u64 as Hwnd;
    if unsafe { IsWindow(hwnd) } == 0 {
        return Err(format!("Stale or invalid element handle {}", hwnd_u64));
    }
    let style = unsafe { GetWindowLongW(hwnd, GWL_STYLE) };
    if (style & ES_PASSWORD) != 0 {
        return Err("Refusing accessibility interaction on password input control".to_string());
    }
    match action {
        "invoke" => {
            unsafe { SendMessageW(hwnd, BM_CLICK, 0, 0) };
            Ok(json!({ "invoked": true, "hwnd": hwnd_u64, "action": "invoke" }))
        }
        "focus" => {
            let ok = unsafe { SetForegroundWindow(hwnd) != 0 };
            Ok(json!({ "focused": ok, "hwnd": hwnd_u64, "action": "focus" }))
        }
        "set_value" => {
            let text = value.ok_or_else(|| "set_value requires value".to_string())?;
            let wide = to_wide_null(text);
            let res = unsafe { SendMessageW(hwnd, WM_SETTEXT, 0, wide.as_ptr() as isize) };
            Ok(json!({ "set": res != 0, "hwnd": hwnd_u64, "action": "set_value" }))
        }
        other => Err(format!("Unsupported accessibility action '{}'", other)),
    }
}

pub fn send_scoped_input(
    expected_hwnd_u64: u64,
    action: &str,
    x_opt: Option<i32>,
    y_opt: Option<i32>,
    text_opt: Option<&str>,
) -> Result<Value, String> {
    let expected_hwnd = expected_hwnd_u64 as Hwnd;
    if unsafe { IsWindow(expected_hwnd) } == 0 {
        return Err(format!("Stale target window handle {}", expected_hwnd_u64));
    }
    if unsafe { GetForegroundWindow() } != expected_hwnd {
        return Err("Target window is not foreground; refusing blind input injection".to_string());
    }
    let mut r = Rect {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    unsafe { GetWindowRect(expected_hwnd, &mut r) };

    match action {
        "click" => {
            let x = x_opt.ok_or_else(|| "click requires x coordinate".to_string())?;
            let y = y_opt.ok_or_else(|| "click requires y coordinate".to_string())?;
            if x < r.left || x > r.right || y < r.top || y > r.bottom {
                return Err(format!(
                    "Click coordinate ({}, {}) is outside target window bounds",
                    x, y
                ));
            }
            let sw = unsafe { GetSystemMetrics(SM_CXSCREEN) }.max(1);
            let sh = unsafe { GetSystemMetrics(SM_CYSCREEN) }.max(1);
            let abs_x = ((x as i64) * 65535 / (sw as i64)) as i32;
            let abs_y = ((y as i64) * 65535 / (sh as i64)) as i32;
            let inputs = [
                Input {
                    r#type: INPUT_MOUSE,
                    u: InputUnion {
                        mi: MouseInput {
                            dx: abs_x,
                            dy: abs_y,
                            mouse_data: 0,
                            dw_flags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE,
                            time: 0,
                            dw_extra_info: 0,
                        },
                    },
                },
                Input {
                    r#type: INPUT_MOUSE,
                    u: InputUnion {
                        mi: MouseInput {
                            dx: abs_x,
                            dy: abs_y,
                            mouse_data: 0,
                            dw_flags: MOUSEEVENTF_LEFTDOWN,
                            time: 0,
                            dw_extra_info: 0,
                        },
                    },
                },
                Input {
                    r#type: INPUT_MOUSE,
                    u: InputUnion {
                        mi: MouseInput {
                            dx: abs_x,
                            dy: abs_y,
                            mouse_data: 0,
                            dw_flags: MOUSEEVENTF_LEFTUP,
                            time: 0,
                            dw_extra_info: 0,
                        },
                    },
                },
            ];
            let sent =
                unsafe { SendInput(3, inputs.as_ptr(), std::mem::size_of::<Input>() as i32) };
            Ok(json!({ "clicked": sent == 3, "x": x, "y": y, "hwnd": expected_hwnd_u64 }))
        }
        "type_text" => {
            let text = text_opt.ok_or_else(|| "type_text requires text".to_string())?;
            if text.len() > 1024 {
                return Err("Scoped type_text exceeds 1024 byte limit".to_string());
            }
            let mut inputs = Vec::with_capacity(text.len() * 2);
            for ch in text.encode_utf16() {
                inputs.push(Input {
                    r#type: INPUT_KEYBOARD,
                    u: InputUnion {
                        ki: KeybdInput {
                            w_vk: 0,
                            w_scan: ch,
                            dw_flags: KEYEVENTF_UNICODE,
                            time: 0,
                            dw_extra_info: 0,
                        },
                    },
                });
                inputs.push(Input {
                    r#type: INPUT_KEYBOARD,
                    u: InputUnion {
                        ki: KeybdInput {
                            w_vk: 0,
                            w_scan: ch,
                            dw_flags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
                            time: 0,
                            dw_extra_info: 0,
                        },
                    },
                });
            }
            let sent = unsafe {
                SendInput(
                    inputs.len() as u32,
                    inputs.as_ptr(),
                    std::mem::size_of::<Input>() as i32,
                )
            };
            Ok(json!({ "typed": sent as usize == inputs.len(), "hwnd": expected_hwnd_u64 }))
        }
        other => Err(format!("Unsupported scoped input action '{}'", other)),
    }
}

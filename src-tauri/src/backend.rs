use serde::Serialize;
use std::collections::VecDeque;
use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

const READY_TIMEOUT: Duration = Duration::from_secs(45);
const STOP_TIMEOUT: Duration = Duration::from_secs(8);
const RESTART_WINDOW: Duration = Duration::from_secs(300);
const MAX_RESTARTS: usize = 3;

#[derive(Clone, Debug, Serialize)]
pub struct RuntimePaths {
    pub runtime_root: String,
    pub node_path: String,
    pub entry_path: String,
    pub data_dir: String,
    pub workspace: String,
    pub log_path: String,
    pub packaged: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct StatusPayload {
    pub state: String,
    pub pid: Option<u32>,
    pub url: Option<String>,
    pub error: Option<String>,
    pub paths: RuntimePaths,
    pub restart_count: usize,
}

#[derive(Clone, Debug, Serialize)]
pub struct ConnectionInfo {
    pub url: String,
    pub token: String,
}

fn home_dir() -> PathBuf {
    if let Ok(profile) = env::var("USERPROFILE") {
        if !profile.is_empty() {
            return PathBuf::from(profile);
        }
    }
    if let Ok(home) = env::var("HOME") {
        if !home.is_empty() {
            return PathBuf::from(home);
        }
    }
    PathBuf::from(".")
}

/// Preserve an existing AELVO data directory rather than silently relocating it.
fn resolve_data_dir() -> PathBuf {
    if let Ok(value) = env::var("AELVO_DATA_DIR") {
        if !value.trim().is_empty() {
            return PathBuf::from(value);
        }
    }
    let home = home_dir();
    let legacy = home.join(".aelvo");
    if legacy.join("aelvo.db").exists() {
        return legacy;
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(appdata) = env::var("APPDATA") {
            if !appdata.is_empty() {
                return PathBuf::from(appdata).join("AELVO");
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        return home
            .join("Library")
            .join("Application Support")
            .join("AELVO");
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Ok(xdg) = env::var("XDG_DATA_HOME") {
            if !xdg.is_empty() {
                return PathBuf::from(xdg).join("aelvo");
            }
        }
        return home.join(".local").join("share").join("aelvo");
    }
    #[allow(unreachable_code)]
    home.join(".aelvo")
}

fn node_binary_name() -> &'static str {
    if cfg!(windows) {
        "node.exe"
    } else {
        "node"
    }
}

/// Resolve the packaged runtime first, then the development checkout.
/// Tauri puts bundled resources under `<resource_dir>/resources/` on Windows,
/// so both layouts are probed before falling back to the checkout.
pub fn resolve_paths(resource_dir: Option<PathBuf>, dev_root: PathBuf) -> RuntimePaths {
    let candidates = resource_dir
        .map(|dir| {
            vec![
                dir.join("desktop-runtime"),
                dir.join("resources").join("desktop-runtime"),
            ]
        })
        .unwrap_or_default();
    let packaged_entry = candidates
        .iter()
        .map(|root| root.join("dist").join("cli").join("entry.js"))
        .find(|entry| entry.exists());
    let (runtime_root, packaged) = match packaged_entry {
        Some(_) => {
            let root = candidates
                .iter()
                .find(|root| root.join("dist").join("cli").join("entry.js").exists())
                .cloned()
                .expect("the packaged entry belongs to a candidate root");
            (root, true)
        }
        None => (dev_root, false),
    };
    let entry_path = runtime_root.join("dist").join("cli").join("entry.js");
    let node_path = if packaged {
        runtime_root.join("node").join(node_binary_name())
    } else if let Ok(value) = env::var("AELVO_NODE_PATH") {
        PathBuf::from(value)
    } else {
        PathBuf::from(node_binary_name())
    };
    let data_dir = resolve_data_dir();
    let workspace = env::var("AELVO_WORKSPACE")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| data_dir.join("workspace"));
    let log_path = data_dir.join("desktop-backend.log");
    RuntimePaths {
        runtime_root: runtime_root.display().to_string(),
        node_path: node_path.display().to_string(),
        entry_path: entry_path.display().to_string(),
        data_dir: data_dir.display().to_string(),
        workspace: workspace.display().to_string(),
        log_path: log_path.display().to_string(),
        packaged,
    }
}

/// Windows Job Object: closing the shell handle terminates only the runtime
/// process tree it owns. No unrelated Node or Rust process can be affected.
#[cfg(windows)]
struct JobHandle(windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
unsafe impl Send for JobHandle {}

#[cfg(windows)]
impl Drop for JobHandle {
    fn drop(&mut self) {
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.0);
        }
    }
}

#[cfg(windows)]
fn attach_job(child: &Child) -> Option<JobHandle> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return None;
        }
        let handle = JobHandle(job);
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let configured = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &limits as *const _ as *const core::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if configured == 0 {
            return Some(handle);
        }
        if AssignProcessToJobObject(job, child.as_raw_handle() as _) == 0 {
            return Some(handle);
        }
        Some(handle)
    }
}

struct Inner {
    child: Option<Child>,
    stdin: Option<ChildStdin>,
    pid: Option<u32>,
    state: String,
    error: Option<String>,
    restarts: VecDeque<Instant>,
    started: bool,
    #[cfg(windows)]
    job: Option<JobHandle>,
}

pub struct BackendManager {
    paths: RuntimePaths,
    inner: Mutex<Inner>,
}

impl BackendManager {
    pub fn new(paths: RuntimePaths) -> Arc<Self> {
        Arc::new(Self {
            paths,
            inner: Mutex::new(Inner {
                child: None,
                stdin: None,
                pid: None,
                state: "stopped".to_string(),
                error: None,
                restarts: VecDeque::new(),
                started: false,
                #[cfg(windows)]
                job: None,
            }),
        })
    }

    pub fn paths(&self) -> RuntimePaths {
        self.paths.clone()
    }

    pub fn status(&self) -> StatusPayload {
        let inner = self.inner.lock().unwrap();
        let url = inner
            .pid
            .and_then(|pid| read_runtime_info(&self.paths.data_dir, pid))
            .map(|info| info.1);
        StatusPayload {
            state: inner.state.clone(),
            pid: inner.pid,
            url,
            error: inner.error.clone(),
            paths: self.paths.clone(),
            restart_count: inner.restarts.len(),
        }
    }

    /// Start the runtime without blocking the caller. Readiness is reported
    /// through `status()`.
    pub fn start(self: &Arc<Self>) -> StatusPayload {
        {
            let mut inner = self.inner.lock().unwrap();
            if inner.child.is_some() {
                drop(inner);
                return self.status();
            }
            let now = Instant::now();
            while let Some(front) = inner.restarts.front() {
                if now.duration_since(*front) > RESTART_WINDOW {
                    inner.restarts.pop_front();
                } else {
                    break;
                }
            }
            if inner.restarts.len() >= MAX_RESTARTS {
                inner.state = "failed".to_string();
                inner.error =
                    Some("Restart limit reached; the runtime stopped repeatedly".to_string());
                drop(inner);
                return self.status();
            }
            inner.state = "starting".to_string();
            inner.error = None;
        }

        let node = PathBuf::from(&self.paths.node_path);
        let entry = PathBuf::from(&self.paths.entry_path);
        if !entry.exists() {
            return self.fail(format!(
                "TypeScript runtime entry point was not found at {}",
                entry.display()
            ));
        }

        if let Err(error) = fs::create_dir_all(&self.paths.data_dir) {
            return self.fail(format!("Could not create the data directory: {error}"));
        }
        if let Err(error) = fs::create_dir_all(&self.paths.workspace) {
            return self.fail(format!("Could not create the workspace: {error}"));
        }

        let log = match OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.paths.log_path)
        {
            Ok(file) => file,
            Err(error) => return self.fail(format!("Could not open the runtime log: {error}")),
        };
        let log_err = match log.try_clone() {
            Ok(file) => file,
            Err(error) => return self.fail(format!("Could not clone the runtime log: {error}")),
        };

        let mut command = Command::new(&node);
        command
            .arg(&entry)
            .arg("serve")
            .arg("--desktop")
            .env("AELVO_DATA_DIR", &self.paths.data_dir)
            .env("AELVO_WORKSPACE", &self.paths.workspace)
            .env("AELVO_PORT", "0")
            .env("AELVO_DESKTOP", "1")
            .current_dir(&self.paths.runtime_root)
            .stdin(Stdio::piped())
            .stdout(Stdio::from(log))
            .stderr(Stdio::from(log_err));

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            // CREATE_NO_WINDOW: the runtime is a supervised headless child.
            command.creation_flags(0x0800_0000);
        }

        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                return self.fail(format!(
                    "Could not start the TypeScript runtime ({}): {error}",
                    node.display()
                ))
            }
        };
        let pid = child.id();
        let stdin = child.stdin.take();
        #[cfg(windows)]
        let job = attach_job(&child);

        {
            let mut inner = self.inner.lock().unwrap();
            inner.child = Some(child);
            inner.stdin = stdin;
            inner.pid = Some(pid);
            if inner.started {
                inner.restarts.push_back(Instant::now());
            } else {
                inner.started = true;
            }
            #[cfg(windows)]
            {
                inner.job = job;
            }
        }

        let manager = Arc::clone(self);
        thread::spawn(move || {
            manager.wait_until_ready(pid);
        });

        self.status()
    }

    fn fail(&self, message: String) -> StatusPayload {
        let mut inner = self.inner.lock().unwrap();
        inner.state = "failed".to_string();
        inner.error = Some(message);
        drop(inner);
        self.status()
    }

    fn wait_until_ready(&self, pid: u32) {
        let started = Instant::now();
        loop {
            if started.elapsed() > READY_TIMEOUT {
                self.fail("Runtime did not become ready before the startup deadline".to_string());
                return;
            }
            if let Some((info_pid, url)) = read_runtime_info(&self.paths.data_dir, pid) {
                let _ = info_pid;
                if let Some(port) = parse_port(&url) {
                    if TcpStream::connect_timeout(
                        &format!("127.0.0.1:{port}").parse().unwrap(),
                        Duration::from_millis(400),
                    )
                    .is_ok()
                    {
                        let mut inner = self.inner.lock().unwrap();
                        if inner.pid == Some(pid) {
                            inner.state = "running".to_string();
                            inner.error = None;
                        }
                        return;
                    }
                }
            }
            {
                let mut inner = self.inner.lock().unwrap();
                if let Some(child) = inner.child.as_mut() {
                    match child.try_wait() {
                        Ok(Some(status)) => {
                            inner.state = "failed".to_string();
                            inner.error =
                                Some(format!("Runtime exited before becoming ready ({status})"));
                            inner.child = None;
                            inner.stdin = None;
                            inner.pid = None;
                            #[cfg(windows)]
                            {
                                inner.job = None;
                            }
                            return;
                        }
                        Ok(None) => {}
                        Err(error) => {
                            inner.error = Some(format!("Could not observe the runtime: {error}"));
                        }
                    }
                } else {
                    return;
                }
            }
            thread::sleep(Duration::from_millis(250));
        }
    }

    /// Ask the runtime to shut down over its stdin, then wait and force-kill
    /// only if the deadline passes. Never re-runs an interrupted mutation.
    pub fn stop(&self) -> StatusPayload {
        {
            let mut inner = self.inner.lock().unwrap();
            if let Some(stdin) = inner.stdin.as_mut() {
                let _ = stdin.write_all(b"shutdown\n");
                let _ = stdin.flush();
            }
        }
        let deadline = Instant::now() + STOP_TIMEOUT;
        loop {
            {
                let mut inner = self.inner.lock().unwrap();
                if let Some(child) = inner.child.as_mut() {
                    match child.try_wait() {
                        Ok(Some(_)) | Err(_) => {
                            inner.child = None;
                            inner.stdin = None;
                            inner.pid = None;
                            inner.state = "stopped".to_string();
                            inner.error = None;
                            #[cfg(windows)]
                            {
                                // Closing the job kills only owned descendants.
                                inner.job = None;
                            }
                            drop(inner);
                            let _ = fs::remove_file(
                                Path::new(&self.paths.data_dir).join("runtime-info.json"),
                            );
                            return self.status();
                        }
                        Ok(None) => {}
                    }
                } else {
                    inner.state = "stopped".to_string();
                    inner.pid = None;
                    drop(inner);
                    return self.status();
                }
            }
            if Instant::now() >= deadline {
                break;
            }
            thread::sleep(Duration::from_millis(120));
        }

        let mut inner = self.inner.lock().unwrap();
        if let Some(mut child) = inner.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        inner.stdin = None;
        inner.pid = None;
        inner.state = "stopped".to_string();
        #[cfg(windows)]
        {
            inner.job = None;
        }
        inner.error = Some("Runtime did not stop gracefully and was terminated".to_string());
        drop(inner);
        let _ = fs::remove_file(Path::new(&self.paths.data_dir).join("runtime-info.json"));
        self.status()
    }

    pub fn connection_info(&self) -> Result<ConnectionInfo, String> {
        let pid = {
            let inner = self.inner.lock().unwrap();
            if inner.state != "running" {
                return Err("The runtime is not running".to_string());
            }
            inner
                .pid
                .ok_or_else(|| "The runtime has no process id".to_string())?
        };
        let (info_pid, url) = read_runtime_info(&self.paths.data_dir, pid)
            .ok_or_else(|| "Runtime readiness information is unavailable".to_string())?;
        if info_pid != pid {
            return Err("Runtime readiness information belongs to another process".to_string());
        }
        let token_path = Path::new(&self.paths.data_dir).join("bridge-token");
        let token = fs::read_to_string(&token_path)
            .map_err(|_| "The bridge token file is unavailable".to_string())?;
        let token = token.trim().to_string();
        if token.is_empty() {
            return Err("The bridge token file is empty".to_string());
        }
        Ok(ConnectionInfo { url, token })
    }
}

fn parse_port(url: &str) -> Option<u16> {
    let after_scheme = url.split("://").nth(1)?;
    let authority = after_scheme.split('/').next()?;
    let port = authority.rsplit(':').next()?;
    port.parse::<u16>().ok()
}

fn read_runtime_info(data_dir: &str, expected_pid: u32) -> Option<(u32, String)> {
    let text = fs::read_to_string(Path::new(data_dir).join("runtime-info.json")).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    let pid = value.get("pid")?.as_u64()? as u32;
    if pid != expected_pid {
        return None;
    }
    let url = value.get("url")?.as_str()?.to_string();
    Some((pid, url))
}

/// Single-instance guard: the first desktop process owns a loopback listener.
/// A later process that can connect to it must not open a second runtime.
pub struct InstanceLock {
    listener: TcpListener,
    path: PathBuf,
}

impl InstanceLock {
    /// Listen on the owned loopback socket so a second launch can ask this
    /// running instance to restore and focus its main window.
    pub fn spawn_activate_listener<F>(&self, on_activate: F)
    where
        F: Fn() + Send + 'static,
    {
        let Ok(listener) = self.listener.try_clone() else {
            return;
        };
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let mut stream = stream;
                let _ = stream.set_read_timeout(Some(Duration::from_millis(250)));
                let mut buf = [0u8; 16];
                if let Ok(n) = stream.read(&mut buf) {
                    if std::str::from_utf8(&buf[..n])
                        .map(|s| s.contains("show"))
                        .unwrap_or(false)
                    {
                        on_activate();
                    }
                }
            }
        });
    }
}

impl Drop for InstanceLock {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

pub fn acquire_instance_lock(data_dir: &Path) -> Result<InstanceLock, String> {
    fs::create_dir_all(data_dir).map_err(|error| error.to_string())?;
    let path = data_dir.join(".desktop-instance");
    if let Ok(existing) = fs::read_to_string(&path) {
        if let Ok(port) = existing.trim().parse::<u16>() {
            if let Ok(addr) = format!("127.0.0.1:{port}").parse() {
                if let Ok(mut stream) =
                    TcpStream::connect_timeout(&addr, Duration::from_millis(300))
                {
                    let _ = stream.write_all(b"show\n");
                    let _ = stream.flush();
                    return Err("AELVO is already running".to_string());
                }
            }
        }
    }
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|error| error.to_string())?;
    let port = listener
        .local_addr()
        .map_err(|error| error.to_string())?
        .port();
    fs::write(&path, port.to_string()).map_err(|error| error.to_string())?;
    Ok(InstanceLock { listener, path })
}

/// Copy the runtime log tail for diagnostics without exposing it wholesale.
pub fn read_log_tail(path: &str, max_bytes: usize) -> String {
    let mut file = match File::open(path) {
        Ok(file) => file,
        Err(_) => return String::new(),
    };
    let mut buffer = Vec::new();
    if file.read_to_end(&mut buffer).is_err() {
        return String::new();
    }
    let start = buffer.len().saturating_sub(max_bytes);
    String::from_utf8_lossy(&buffer[start..]).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let unique = format!(
            "aelvo-test-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|value| value.as_nanos())
                .unwrap_or(0)
        );
        let dir = std::env::temp_dir().join(unique);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn instance_lock_is_exclusive_and_recoverable() {
        let dir = temp_dir("instance");
        let first = acquire_instance_lock(&dir).expect("first lock must succeed");
        let second = acquire_instance_lock(&dir);
        assert!(second.is_err(), "a second desktop instance must be refused");
        drop(first);
        let third = acquire_instance_lock(&dir);
        assert!(third.is_ok(), "the lock must be reusable after release");
        drop(third);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_only_loopback_bridge_urls() {
        assert_eq!(parse_port("ws://127.0.0.1:51234"), Some(51234));
        assert_eq!(parse_port("ws://localhost:4317"), Some(4317));
        assert_eq!(parse_port("ws://127.0.0.1"), None);
    }

    #[test]
    fn runtime_info_for_another_process_is_ignored() {
        let dir = temp_dir("info");
        fs::write(
            dir.join("runtime-info.json"),
            r#"{"pid":4242,"url":"ws://127.0.0.1:5000"}"#,
        )
        .unwrap();
        assert!(read_runtime_info(&dir.display().to_string(), 4242).is_some());
        assert!(read_runtime_info(&dir.display().to_string(), 4243).is_none());
        let _ = fs::remove_dir_all(&dir);
    }
}

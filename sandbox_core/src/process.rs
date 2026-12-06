use serde_json::json;
use std::collections::HashMap;
use std::io::Read;
use std::process::{Child, Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use crate::resource::{self, Limits, ResourceGovernorImpl, ResourceKind};
use crate::{audit::Auditor, fs_jail::FsJail, policy::PolicyEngine, Request, RunResult};

const DEFAULT_MAX_OUTPUT_BYTES: usize = 256 * 1024;
const HARD_MAX_OUTPUT_BYTES: usize = 10 * 1024 * 1024;
const POLL_INTERVAL_MS: u64 = 25;
const HANDLE_CHECK_INTERVAL_MS: u64 = 500;
const HANDLE_VIOLATION_THRESHOLD: u32 = 2;

#[cfg(target_os = "windows")]
const CREATE_SUSPENDED: u32 = 0x0000_0004;
#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn child_processes() -> &'static Mutex<Vec<u32>> {
    static PROCESSES: OnceLock<Mutex<Vec<u32>>> = OnceLock::new();
    PROCESSES.get_or_init(|| Mutex::new(Vec::new()))
}

pub fn track_child(pid: u32) {
    if let Ok(mut children) = child_processes().lock() {
        children.push(pid);
    }
}

pub fn untrack_child(pid: u32) {
    if let Ok(mut children) = child_processes().lock() {
        children.retain(|&p| p != pid);
    }
}

pub fn cleanup_all_children() {
    if let Ok(mut children) = child_processes().lock() {
        let pids: Vec<u32> = children.drain(..).collect();
        for pid in pids {
            kill_process_tree(pid);
        }
    }
}

fn kill_process_tree(pid: u32) {
    #[cfg(target_os = "windows")]
    {
        let _ = Command::new("taskkill")
            .args(["/F", "/T", "/PID", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }

    #[cfg(not(target_os = "windows"))]
    {
        unsafe {
            if libc::kill(-(pid as i32), libc::SIGKILL) != 0 {
                let _ = libc::kill(pid as i32, libc::SIGKILL);
            }
        }
    }
}

fn is_secret_env_key(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    upper.contains("API_KEY")
        || upper.contains("SECRET")
        || upper.contains("TOKEN")
        || upper.contains("PASSWORD")
        || upper.contains("CREDENTIAL")
        || upper.contains("PRIVATE_KEY")
        || upper == "GEMINI_API_KEY"
        || upper == "GOOGLE_API_KEY"
}

fn build_safe_child_env(extra: Option<&HashMap<String, String>>) -> Vec<(String, String)> {
    let allow_host_keys: &[&str] = if cfg!(windows) {
        &[
            "PATH",
            "SYSTEMROOT",
            "WINDIR",
            "COMSPEC",
            "PATHEXT",
            "OS",
            "TEMP",
            "TMP",
            "NUMBER_OF_PROCESSORS",
            "PROCESSOR_ARCHITECTURE",
        ]
    } else {
        &["PATH", "LANG", "LC_ALL", "TMPDIR"]
    };

    let mut env_map: HashMap<String, String> = HashMap::new();
    for &key in allow_host_keys {
        if let Ok(val) = std::env::var(key) {
            if !is_secret_env_key(key) {
                env_map.insert(key.to_string(), val);
            }
        }
    }
    if let Some(caller_env) = extra {
        for (k, v) in caller_env {
            if !k.trim().is_empty()
                && !k.contains('\0')
                && !v.contains('\0')
                && !is_secret_env_key(k)
            {
                env_map.insert(k.clone(), v.clone());
            }
        }
    }
    env_map.into_iter().collect()
}

struct PipeCapture {
    text: String,
    truncated: bool,
    total_bytes: usize,
}

fn read_bounded_pipe<R: Read + Send + 'static>(
    mut reader: R,
    max_bytes: usize,
) -> thread::JoinHandle<PipeCapture> {
    thread::spawn(move || {
        let mut kept: Vec<u8> = Vec::with_capacity(max_bytes.min(64 * 1024));
        let mut truncated = false;
        let mut total_bytes: usize = 0;
        let mut chunk = [0u8; 8192];
        loop {
            match reader.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    total_bytes = total_bytes.saturating_add(n);
                    if kept.len() < max_bytes {
                        let remaining = max_bytes - kept.len();
                        let take = remaining.min(n);
                        kept.extend_from_slice(&chunk[..take]);
                        if take < n {
                            truncated = true;
                        }
                    } else {
                        truncated = true;
                    }
                }
                Err(_) => break,
            }
        }
        let mut text = String::from_utf8_lossy(&kept).to_string();
        if truncated {
            text.push_str(&format!("\n\n[OUTPUT TRUNCATED at {} bytes]", max_bytes));
        }
        PipeCapture {
            text,
            truncated,
            total_bytes,
        }
    })
}

/// Execute an explicit, structured native child process (`shell: false`),
/// with stripped minimal environment, bounded stdout/stderr, deadline enforcement,
/// and pre-execution Windows Job Object attachment (`CREATE_SUSPENDED`) or Unix `setpgid` + `setrlimit`.
pub fn execute_process(
    req: &Request,
    jail: &FsJail,
    auditor: &mut Auditor,
    policy: &PolicyEngine,
) -> Result<RunResult, String> {
    let executable = req
        .params
        .get("executable")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Missing required 'executable' parameter".to_string())?
        .trim()
        .to_string();

    if executable.is_empty() {
        return Err("Empty executable is not allowed.".into());
    }

    let args: Vec<String> = match req.params.get("args") {
        None => Vec::new(),
        Some(v) => {
            let arr = v
                .as_array()
                .ok_or_else(|| "'args' must be an array of strings".to_string())?;
            let mut parsed = Vec::with_capacity(arr.len());
            for item in arr {
                let s = item
                    .as_str()
                    .ok_or_else(|| "All 'args' items must be strings".to_string())?;
                parsed.push(s.to_string());
            }
            parsed
        }
    };

    let cwd_resolved = match req.params.get("cwd").and_then(|v| v.as_str()) {
        Some(cwd) if !cwd.trim().is_empty() => {
            let p = jail.resolve_and_verify(cwd)?;
            if !p.is_dir() {
                return Err(format!(
                    "Working directory is not a valid directory: {}",
                    p.display()
                ));
            }
            p
        }
        _ => jail.workspace_root().to_path_buf(),
    };

    let caller_env: Option<HashMap<String, String>> = req
        .params
        .get("env")
        .and_then(|v| v.as_object())
        .map(|obj| {
            obj.iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                .collect()
        });

    let display_cmd = if args.is_empty() {
        executable.clone()
    } else {
        format!("{} {}", executable, args.join(" "))
    };

    // Policy check (fail-closed)
    let decision =
        policy.evaluate_process_exec(&executable, &args, req.allowed_executables.as_deref());
    if !decision.is_allowed() {
        auditor.log_command(
            &display_cmd,
            &format!("POLICY_DENIED: {}", decision.reason()),
            None,
        );
        return Err(format!(
            "Process blocked by security policy: {}",
            decision.reason()
        ));
    }
    auditor.log_command(&display_cmd, "POLICY_ALLOWED", None);

    // Timeout & resource limits
    let timeout_ms = req
        .deadline_ms
        .or_else(|| req.params.get("timeout_ms").and_then(|v| v.as_u64()))
        .or_else(|| {
            req.params
                .get("timeout_seconds")
                .and_then(|v| v.as_u64())
                .map(|s| s.saturating_mul(1_000))
        })
        .unwrap_or(30_000)
        .clamp(50, 300_000);

    let max_output_bytes = req
        .limits
        .as_ref()
        .and_then(|l| l.max_output_bytes)
        .unwrap_or(DEFAULT_MAX_OUTPUT_BYTES)
        .clamp(1_024, HARD_MAX_OUTPUT_BYTES);

    let mut limits = Limits {
        cpu_time_seconds: req
            .limits
            .as_ref()
            .and_then(|l| l.cpu_time_seconds)
            .unwrap_or(timeout_ms.div_ceil(1_000).max(1))
            .min(300),
        memory_bytes: req
            .limits
            .as_ref()
            .and_then(|l| l.memory_bytes)
            .unwrap_or(512 * 1024 * 1024),
        max_processes: req
            .limits
            .as_ref()
            .and_then(|l| l.max_processes)
            .unwrap_or(10),
        max_handles: req
            .limits
            .as_ref()
            .and_then(|l| l.max_handles)
            .unwrap_or(2000),
    };
    limits.clamp();

    let governor = resource::create_governor(Some(limits))
        .map_err(|e| format!("Resource governor setup failed: {}", e))?;

    // Construct explicit direct process without any shell interpreter.
    let mut cmd = Command::new(&executable);
    cmd.args(&args)
        .current_dir(&cwd_resolved)
        .env_clear()
        .envs(build_safe_child_env(caller_env.as_ref()))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_SUSPENDED | CREATE_NO_WINDOW);
    }

    #[cfg(not(target_os = "windows"))]
    {
        use std::os::unix::process::CommandExt;
        let lims = *governor.limits();
        unsafe {
            cmd.pre_exec(move || {
                if libc::setpgid(0, 0) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
                let _ = libc::setrlimit(
                    libc::RLIMIT_CPU,
                    &libc::rlimit {
                        rlim_cur: lims.cpu_time_seconds as libc::rlim_t,
                        rlim_max: lims.cpu_time_seconds as libc::rlim_t,
                    },
                );
                let _ = libc::setrlimit(
                    libc::RLIMIT_AS,
                    &libc::rlimit {
                        rlim_cur: lims.memory_bytes as libc::rlim_t,
                        rlim_max: lims.memory_bytes as libc::rlim_t,
                    },
                );
                let _ = libc::setrlimit(
                    libc::RLIMIT_NPROC,
                    &libc::rlimit {
                        rlim_cur: lims.max_processes as libc::rlim_t,
                        rlim_max: lims.max_processes as libc::rlim_t,
                    },
                );
                let _ = libc::setrlimit(
                    libc::RLIMIT_NOFILE,
                    &libc::rlimit {
                        rlim_cur: lims.max_handles as libc::rlim_t,
                        rlim_max: lims.max_handles as libc::rlim_t,
                    },
                );
                Ok(())
            });
        }
    }

    let mut child: Child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn executable '{}': {}", executable, e))?;

    let child_pid = child.id();
    track_child(child_pid);

    // Attach supervision BEFORE suspended child resumes on Windows.
    if let Err(e) = governor.enforce(child_pid) {
        let _ = child.kill();
        let _ = child.wait();
        untrack_child(child_pid);
        auditor.log_policy_violation(
            "resource_enforce",
            &format!("Job assignment failed for PID {}: {}", child_pid, e),
        );
        return Err(format!(
            "Failed to attach process supervision before execution: {}",
            e
        ));
    }

    #[cfg(target_os = "windows")]
    if let Err(e) = resource::resume_process_threads(child_pid) {
        let _ = governor.terminate_all(child_pid);
        let _ = child.kill();
        let _ = child.wait();
        untrack_child(child_pid);
        return Err(format!("Failed to resume supervised child process: {}", e));
    }

    let stdout_pipe = child
        .stdout
        .take()
        .ok_or_else(|| "Missing child stdout pipe".to_string())?;
    let stderr_pipe = child
        .stderr
        .take()
        .ok_or_else(|| "Missing child stderr pipe".to_string())?;
    let out_thread = read_bounded_pipe(stdout_pipe, max_output_bytes);
    let err_thread = read_bounded_pipe(stderr_pipe, max_output_bytes);

    let start = Instant::now();
    let deadline = Duration::from_millis(timeout_ms);
    let poll_interval = Duration::from_millis(POLL_INTERVAL_MS);
    let handle_check_interval = Duration::from_millis(HANDLE_CHECK_INTERVAL_MS);
    let mut last_handle_check = Instant::now();
    let mut handle_violations = 0u32;

    loop {
        if start.elapsed() > deadline {
            if governor.terminate_all(child_pid).is_err() {
                kill_process_tree(child_pid);
            }
            let _ = child.kill();
            let _ = child.wait();
            untrack_child(child_pid);
            let _ = out_thread.join();
            let _ = err_thread.join();
            auditor.log_command(&display_cmd, "TIMEOUT", Some(-1));
            return Err(format!("PROCESS_TIMEOUT: Process exceeded {}ms deadline and descendant tree was terminated", timeout_ms));
        }

        if last_handle_check.elapsed() >= handle_check_interval {
            last_handle_check = Instant::now();
            if let Ok((true, current, max)) = governor.check_handle_limit(child_pid) {
                handle_violations += 1;
                if handle_violations >= HANDLE_VIOLATION_THRESHOLD {
                    if governor.terminate_all(child_pid).is_err() {
                        kill_process_tree(child_pid);
                    }
                    let _ = child.kill();
                    let _ = child.wait();
                    untrack_child(child_pid);
                    let _ = out_thread.join();
                    let _ = err_thread.join();
                    auditor.log_resource_limit(
                        ResourceKind::HandleCount,
                        max as u64,
                        current as u64,
                    );
                    auditor.log_command(&display_cmd, "HANDLE_LIMIT_EXCEEDED", Some(-1));
                    return Err(format!(
                        "RESOURCE_LIMIT_EXCEEDED: handle count {} exceeded max {}",
                        current, max
                    ));
                }
            } else {
                handle_violations = 0;
            }
        }

        match child.try_wait() {
            Ok(Some(status)) => {
                untrack_child(child_pid);
                let out_cap = out_thread.join().unwrap_or(PipeCapture {
                    text: String::new(),
                    truncated: false,
                    total_bytes: 0,
                });
                let err_cap = err_thread.join().unwrap_or(PipeCapture {
                    text: String::new(),
                    truncated: false,
                    total_bytes: 0,
                });
                let exit_code = status.code().unwrap_or(-1);
                let exit_reason = if exit_code == -1073740790i32 {
                    "RESOURCE_LIMIT"
                } else if exit_code > 128 && exit_code < 160 {
                    "SIGNAL"
                } else if exit_code == 0 {
                    "SUCCESS"
                } else {
                    "FAILED"
                };

                let stdout = auditor.redact_string(&out_cap.text);
                let stderr = auditor.redact_string(&err_cap.text);
                auditor.log_command(&display_cmd, exit_reason, Some(exit_code));

                return Ok(RunResult {
                    data: Some(json!({
                        "stdout": stdout,
                        "stderr": stderr,
                        "exit_code": exit_code,
                        "pid": child_pid,
                        "output_truncated": out_cap.truncated || err_cap.truncated,
                        "stdout_bytes": out_cap.total_bytes,
                        "stderr_bytes": err_cap.total_bytes,
                        "duration_ms": start.elapsed().as_millis() as u64,
                        "supervision_mechanism": if cfg!(windows) {
                            "win32_job_object_suspended_attach"
                        } else {
                            "unix_pgid_rlimit"
                        },
                    })),
                    logs: format!("Process '{}' exited with code {}", executable, exit_code),
                    audit: Some(json!({
                        "exit_code": exit_code,
                        "pid": child_pid,
                        "command_redacted": auditor.redact_string(&display_cmd),
                        "output_truncated": out_cap.truncated || err_cap.truncated,
                    })),
                });
            }
            Ok(None) => thread::sleep(poll_interval),
            Err(e) => {
                let _ = governor.terminate_all(child_pid);
                let _ = child.kill();
                let _ = child.wait();
                untrack_child(child_pid);
                let _ = out_thread.join();
                let _ = err_thread.join();
                return Err(format!("Process wait error: {}", e));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    struct TestEnv {
        jail: FsJail,
        auditor: Auditor,
        root: PathBuf,
    }

    impl Drop for TestEnv {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    fn make_env() -> TestEnv {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        let root =
            std::env::temp_dir().join(format!("aelvo_proc_test_{}_{}", std::process::id(), seq));
        std::fs::create_dir_all(&root).expect("create temp workspace");
        let root_str = root.to_str().expect("utf8 temp path");
        let jail = FsJail::new(root_str, root_str).expect("jail construction");
        let auditor = Auditor::new_with_dir(None);
        TestEnv {
            jail,
            auditor,
            root,
        }
    }

    fn proc_request(executable: &str, args: Vec<&str>, allowed: Option<Vec<&str>>) -> Request {
        Request {
            protocol_version: 1,
            request_id: "req_test".into(),
            execution_id: "exec_test".into(),
            action: "execute_process".into(),
            workspace_root: String::new(),
            repo_root: String::new(),
            approved_directories: Vec::new(),
            state_dir: None,
            write_mode: false,
            deadline_ms: Some(5_000),
            limits: None,
            allowed_executables: allowed.map(|v| v.into_iter().map(String::from).collect()),
            params: json!({
                "executable": executable,
                "args": args,
            }),
        }
    }

    #[test]
    fn execute_process_runs_explicit_allowed_binary_with_clean_env() {
        let mut env = make_env();
        let policy = PolicyEngine::new();
        std::env::set_var("GEMINI_API_KEY", "AIzaSyTestDoNotLeakIntoChildProcess9999");

        #[cfg(windows)]
        let req = proc_request("whoami", vec![], Some(vec!["whoami"]));
        #[cfg(not(windows))]
        let req = proc_request("uname", vec!["-s"], Some(vec!["uname"]));

        let res = execute_process(&req, &env.jail, &mut env.auditor, &policy)
            .expect("explicit harmless executable should run");
        let data = res.data.expect("result data");
        assert_eq!(data["exit_code"].as_i64(), Some(0));
        assert!(!data["stdout"].as_str().unwrap_or("").contains("AIzaSyTest"));
    }

    #[test]
    fn execute_process_rejects_shell_interpreters() {
        let mut env = make_env();
        let policy = PolicyEngine::new();
        let shell = if cfg!(windows) { "cmd" } else { "sh" };
        let err = execute_process(
            &proc_request(shell, vec!["/C", "echo hi"], Some(vec![shell])),
            &env.jail,
            &mut env.auditor,
            &policy,
        )
        .err()
        .expect("shell interpreter must be blocked");
        assert!(err.contains("Shell interpreter"));
    }

    #[test]
    fn execute_process_strips_secrets_from_safe_child_env() {
        std::env::set_var("GEMINI_API_KEY", "AIzaSySecretKeyNeverLeakToSubprocess999");
        std::env::set_var("MY_APP_TOKEN", "tok_secret_value");
        let safe = build_safe_child_env(None);
        for (k, _) in &safe {
            assert!(
                !is_secret_env_key(k),
                "secret key leaked into child env: {k}"
            );
        }
    }

    #[test]
    fn track_and_cleanup_children_is_safe() {
        track_child(999_999);
        cleanup_all_children();
        cleanup_all_children();
    }
}

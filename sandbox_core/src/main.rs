use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{self, Read};
use std::time::Instant;

pub mod audit;
pub mod checkpoint;
pub mod fs_jail;
pub mod policy;
pub mod process;
pub mod resource;
pub mod threat_detection;
pub mod workspace_intelligence;

pub const PROTOCOL_VERSION: u32 = 1;
const MAX_STDIN_BYTES: u64 = 2 * 1024 * 1024;

#[derive(Deserialize, Debug, Clone)]
pub struct LimitsParam {
    pub cpu_time_seconds: Option<u64>,
    pub memory_bytes: Option<u64>,
    pub max_processes: Option<u32>,
    pub max_handles: Option<u32>,
    pub max_output_bytes: Option<usize>,
}

/// Incoming versioned JSON request from the TypeScript SandboxBridge.
#[derive(Deserialize, Debug)]
pub struct Request {
    #[serde(default)]
    pub protocol_version: u32,
    #[serde(default)]
    pub request_id: String,
    #[serde(default)]
    pub execution_id: String,
    pub action: String,
    pub workspace_root: String,
    #[serde(default)]
    pub repo_root: String,
    #[serde(default)]
    pub approved_directories: Vec<String>,
    pub state_dir: Option<String>,
    #[serde(default)]
    pub write_mode: bool,
    pub deadline_ms: Option<u64>,
    pub limits: Option<LimitsParam>,
    pub allowed_executables: Option<Vec<String>>,
    #[serde(default)]
    pub params: Value,
}

#[derive(Serialize)]
struct EnforcementMeta {
    platform: &'static str,
    arch: &'static str,
    filesystem_mediated: bool,
    handle_validated: bool,
    process_supervised: bool,
    supervision_mechanism: &'static str,
    arbitrary_fs_isolated: bool,
    arbitrary_network_isolated: bool,
    duration_ms: u64,
}

#[derive(Serialize)]
struct Response {
    protocol_version: u32,
    request_id: String,
    execution_id: String,
    status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_code: Option<String>,
    data: Option<Value>,
    logs: String,
    audit: Option<Value>,
    enforcement: EnforcementMeta,
    success: bool,
}

pub struct RunResult {
    pub data: Option<Value>,
    pub logs: String,
    pub audit: Option<Value>,
}

fn current_platform() -> &'static str {
    if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "linux"
    }
}

fn current_arch() -> &'static str {
    std::env::consts::ARCH
}

fn default_supervision_mechanism() -> &'static str {
    if cfg!(target_os = "windows") {
        "win32_job_object_suspended_attach"
    } else {
        "unix_pgid_rlimit"
    }
}

fn probe_payload() -> RunResult {
    RunResult {
        data: Some(json!({
            "protocol_version": PROTOCOL_VERSION,
            "platform": current_platform(),
            "arch": current_arch(),
            "supported_actions": [
                "probe",
                "resolve_path",
                "read_file",
                "read_file_range",
                "write_atomic",
                "edit_file_block",
                "delete_file",
                "list_directory",
                "grep_file",
                "search_code",
                "find_files",
                "project_tree",
                "execute_process"
            ],
            "security_capabilities": {
                "filesystem_mediation": true,
                "handle_reparse_checks": true,
                "hard_link_rejection": true,
                "process_supervision": true,
                "descendant_termination": if cfg!(windows) { "job_object" } else { "process_group" },
                "cpu_time_limit": true,
                "memory_limit": true,
                "output_limit": true,
                "arbitrary_subproc_fs_isolation": false,
                "arbitrary_subproc_network_isolation": false
            }
        })),
        logs: format!(
            "sandbox_core protocol v{} ({}/{})",
            PROTOCOL_VERSION,
            current_platform(),
            current_arch()
        ),
        audit: Some(json!({ "probed": true })),
    }
}

fn classify_error_code(msg: &str) -> &'static str {
    if msg.starts_with("UNSUPPORTED_PROTOCOL_VERSION") {
        "UNSUPPORTED_PROTOCOL_VERSION"
    } else if msg.starts_with("UNSUPPORTED_ACTION")
        || msg.starts_with("Unknown action")
        || msg.starts_with("Unknown or unsupported action")
    {
        "UNSUPPORTED_ACTION"
    } else if msg.starts_with("OVERSIZED_REQUEST") {
        "OVERSIZED_REQUEST"
    } else if msg.starts_with("PROCESS_TIMEOUT") || msg.contains("timed out") {
        "PROCESS_TIMEOUT"
    } else if msg.starts_with("RESOURCE_LIMIT_EXCEEDED") {
        "RESOURCE_LIMIT_EXCEEDED"
    } else if msg.contains("Protected") || msg.contains("protected") || msg.contains("credential") {
        "PATH_PROTECTED"
    } else if msg.contains("Jail boundary")
        || msg.contains("escapes workspace")
        || msg.contains("traversal")
    {
        "PATH_OUTSIDE_WORKSPACE"
    } else if msg.contains("Reserved Windows")
        || msg.contains("Alternate data stream")
        || msg.contains("UNC")
        || msg.contains("control characters")
        || msg.contains("Hard link")
        || msg.contains("symlink")
        || msg.contains("Symbolic link")
        || msg.contains("reparse")
    {
        "PATH_INVALID"
    } else if msg.contains("Policy denied")
        || msg.contains("blocked by security policy")
        || msg.contains("Shell interpreter")
    {
        "POLICY_DENIED"
    } else {
        "EXECUTION_FAILED"
    }
}

fn main() {
    let started = Instant::now();

    let mut buf = Vec::new();
    if let Err(e) = io::stdin().take(MAX_STDIN_BYTES + 1).read_to_end(&mut buf) {
        respond_error(
            "",
            "",
            "INVALID_REQUEST",
            &format!("Failed to read stdin: {}", e),
            started,
        );
        return;
    }
    if (buf.len() as u64) > MAX_STDIN_BYTES {
        respond_error(
            "",
            "",
            "OVERSIZED_REQUEST",
            &format!(
                "OVERSIZED_REQUEST: payload exceeded {} bytes",
                MAX_STDIN_BYTES
            ),
            started,
        );
        return;
    }
    let input = match String::from_utf8(buf) {
        Ok(s) => s,
        Err(e) => {
            respond_error(
                "",
                "",
                "INVALID_REQUEST",
                &format!("Request stdin must be valid UTF-8: {}", e),
                started,
            );
            return;
        }
    };

    let req: Request = match serde_json::from_str(&input) {
        Ok(r) => r,
        Err(e) => {
            respond_error(
                "",
                "",
                "INVALID_REQUEST",
                &format!("Invalid JSON request: {}", e),
                started,
            );
            return;
        }
    };

    if req.protocol_version != PROTOCOL_VERSION {
        respond_error(
            &req.request_id,
            &req.execution_id,
            "UNSUPPORTED_PROTOCOL_VERSION",
            &format!(
                "UNSUPPORTED_PROTOCOL_VERSION: expected {}, received {}",
                PROTOCOL_VERSION, req.protocol_version
            ),
            started,
        );
        return;
    }

    if req.request_id.trim().is_empty() || req.execution_id.trim().is_empty() {
        respond_error(
            &req.request_id,
            &req.execution_id,
            "INVALID_REQUEST",
            "request_id and execution_id must be non-empty strings",
            started,
        );
        return;
    }

    if req.action == "probe" {
        respond_success(&req, probe_payload(), false, false, started);
        return;
    }

    match handle_request(&req) {
        Ok(res) => {
            let is_proc = req.action == "execute_process";
            let is_handle = matches!(
                req.action.as_str(),
                "read_file" | "read_file_range" | "edit_file_block"
            );
            respond_success(&req, res, is_proc, is_handle, started);
        }
        Err(e) => {
            let code = classify_error_code(&e);
            respond_error(&req.request_id, &req.execution_id, code, &e, started);
        }
    }
}

fn handle_request(req: &Request) -> Result<RunResult, String> {
    let repo_root = if req.repo_root.trim().is_empty() {
        &req.workspace_root
    } else {
        &req.repo_root
    };
    let jail = fs_jail::FsJail::new_with_options(
        &req.workspace_root,
        repo_root,
        &req.approved_directories,
        req.state_dir.as_deref(),
    )?;

    let mut auditor = audit::Auditor::new_with_dir(req.state_dir.as_deref());
    auditor.log_start(&req.action, &req.params);

    let policy = policy::PolicyEngine::new();
    let threat_detector = threat_detection::ThreatDetector::new();

    let mut workspace_intel =
        workspace_intelligence::WorkspaceIntelligence::new(&req.workspace_root)
            .map_err(|e| format!("Workspace intelligence init failed: {}", e))?;
    for approved in &req.approved_directories {
        if let Ok(canonical) = std::fs::canonicalize(approved) {
            workspace_intel.add_zone(workspace_intelligence::Zone {
                path: canonical,
                access: workspace_intelligence::ZoneAccess::ReadOnly,
                description: "Approved directory (read-only by default)".to_string(),
                immutable_files: false,
            });
        }
    }

    let mut checkpoint_mgr = req
        .state_dir
        .as_deref()
        .map(|sd| {
            let cp_dir = std::path::Path::new(sd).join("checkpoints");
            checkpoint::CheckpointManager::new(&req.workspace_root, cp_dir.to_str())
        })
        .transpose()
        .map_err(|e| format!("Checkpoint manager init failed: {}", e))?;

    let decision = policy.evaluate(req, &jail);
    auditor.log_policy_decision(&req.action, decision.is_allowed(), decision.reason());
    if !decision.is_allowed() {
        auditor.emit_security_event(
            audit::SecurityEvent::PolicyViolation,
            &req.action,
            &format!("Policy denied: {}", decision.reason()),
        );
        return Err(format!("Policy denied: {}", decision.reason()));
    }

    if req.action == "execute_process" {
        let executable = req
            .params
            .get("executable")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let args: Vec<String> = req
            .params
            .get("args")
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        let full_cmd = if args.is_empty() {
            executable.to_string()
        } else {
            format!("{} {}", executable, args.join(" "))
        };
        let threat_findings = threat_detector.analyze_command(&full_cmd);
        if !threat_findings.is_empty() {
            let (blocked, severity, summary) =
                threat_detection::ThreatDetector::summarize_threats(&threat_findings);
            auditor.emit_security_event(
                audit::SecurityEvent::PolicyViolation,
                "execute_process/threat_detection",
                &summary,
            );
            if blocked {
                return Err(format!(
                    "Policy denied [threat={}]: {}",
                    severity.as_str(),
                    summary
                ));
            }
        }
    }

    if let Some(path) = req.params.get("path").and_then(|v| v.as_str()) {
        match req.action.as_str() {
            "write_atomic" | "edit_file_block" | "delete_file" => {
                let (allowed, reason) = workspace_intel.can_write(path);
                if !allowed {
                    auditor.emit_security_event(
                        audit::SecurityEvent::WorkspaceEscapeAttempt,
                        &req.action,
                        &reason,
                    );
                    return Err(format!("Workspace intelligence blocked write: {}", reason));
                }
            }
            "read_file" | "read_file_range" => {
                let (allowed, reason) = workspace_intel.can_read(path);
                if !allowed {
                    auditor.emit_security_event(
                        audit::SecurityEvent::WorkspaceEscapeAttempt,
                        &req.action,
                        &reason,
                    );
                    return Err(format!("Workspace intelligence blocked read: {}", reason));
                }
            }
            _ => {}
        }
    }

    let is_write = matches!(
        req.action.as_str(),
        "write_atomic" | "edit_file_block" | "delete_file"
    );
    if is_write {
        if let Some(ref mut cm) = checkpoint_mgr {
            if !cm.has_active_checkpoint() {
                let _ = cm.create_checkpoint(&format!("auto_{}", req.action));
            }
        }
    }

    let result = match req.action.as_str() {
        "resolve_path" => fs_jail::resolve_path(req, &jail),
        "read_file" => fs_jail::read_file(req, &jail),
        "read_file_range" => fs_jail::read_range(req, &jail),
        "write_atomic" => fs_jail::write_file(req, &jail),
        "edit_file_block" => fs_jail::edit_file_block(req, &jail),
        "delete_file" => fs_jail::delete_file(req, &jail),
        "list_directory" => fs_jail::list_directory(req, &jail),
        "grep_file" => fs_jail::grep_file(req, &jail),
        "search_code" => fs_jail::search_code(req, &jail),
        "find_files" => fs_jail::find_files(req, &jail),
        "project_tree" => fs_jail::project_tree(req, &jail),
        "execute_process" => process::execute_process(req, &jail, &mut auditor, &policy),
        _ => Err(format!("UNSUPPORTED_ACTION: '{}'", req.action)),
    };

    auditor.log_complete(&result);
    result.map(|mut r| {
        let mut audit_obj = r.audit.take().unwrap_or_else(|| json!({}));
        if let Some(map) = audit_obj.as_object_mut() {
            map.insert("events".into(), json!(auditor.events()));
        }
        r.audit = Some(audit_obj);
        r
    })
}

fn render_serializable<T: serde::Serialize>(value: &T) -> String {
    match serde_json::to_string(value) {
        Ok(json) => json,
        Err(_) => serde_json::json!({
            "protocol_version": PROTOCOL_VERSION,
            "request_id": "",
            "execution_id": "",
            "status": "error",
            "error_code": "SERIALIZATION_FAILED",
            "data": null,
            "logs": "response serialization failed",
            "audit": null,
            "enforcement": {
                "platform": current_platform(),
                "arch": current_arch(),
                "filesystem_mediated": false,
                "handle_validated": false,
                "process_supervised": false,
                "supervision_mechanism": "none",
                "arbitrary_fs_isolated": false,
                "arbitrary_network_isolated": false,
                "duration_ms": 0
            },
            "success": false
        })
        .to_string(),
    }
}

fn respond_error(
    request_id: &str,
    execution_id: &str,
    error_code: &str,
    msg: &str,
    started: Instant,
) {
    let status = if error_code == "PROCESS_TIMEOUT" {
        "timeout"
    } else if matches!(
        error_code,
        "POLICY_DENIED" | "PATH_PROTECTED" | "PATH_OUTSIDE_WORKSPACE" | "PATH_INVALID"
    ) {
        "denied"
    } else {
        "error"
    };
    let res = Response {
        protocol_version: PROTOCOL_VERSION,
        request_id: request_id.to_string(),
        execution_id: execution_id.to_string(),
        status: status.to_string(),
        error_code: Some(error_code.to_string()),
        data: None,
        logs: msg.to_string(),
        audit: None,
        enforcement: EnforcementMeta {
            platform: current_platform(),
            arch: current_arch(),
            filesystem_mediated: false,
            handle_validated: false,
            process_supervised: false,
            supervision_mechanism: "none",
            arbitrary_fs_isolated: false,
            arbitrary_network_isolated: false,
            duration_ms: started.elapsed().as_millis() as u64,
        },
        success: false,
    };
    println!("{}", render_serializable(&res));
}

fn respond_success(
    req: &Request,
    res: RunResult,
    process_supervised: bool,
    handle_validated: bool,
    started: Instant,
) {
    let resp = Response {
        protocol_version: PROTOCOL_VERSION,
        request_id: req.request_id.clone(),
        execution_id: req.execution_id.clone(),
        status: "success".to_string(),
        error_code: None,
        data: res.data,
        logs: res.logs,
        audit: res.audit,
        enforcement: EnforcementMeta {
            platform: current_platform(),
            arch: current_arch(),
            filesystem_mediated: req.action != "probe",
            handle_validated,
            process_supervised,
            supervision_mechanism: if process_supervised {
                default_supervision_mechanism()
            } else {
                "none"
            },
            arbitrary_fs_isolated: false,
            arbitrary_network_isolated: false,
            duration_ms: started.elapsed().as_millis() as u64,
        },
        success: true,
    };
    println!("{}", render_serializable(&resp));
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::ser::Error as _;

    #[test]
    fn render_serializable_emits_valid_json_for_success() {
        let res = Response {
            protocol_version: PROTOCOL_VERSION,
            request_id: "r1".into(),
            execution_id: "e1".into(),
            status: "success".into(),
            error_code: None,
            data: Some(serde_json::json!({"ok": true})),
            logs: "done".into(),
            audit: None,
            enforcement: EnforcementMeta {
                platform: current_platform(),
                arch: current_arch(),
                filesystem_mediated: true,
                handle_validated: true,
                process_supervised: false,
                supervision_mechanism: "none",
                arbitrary_fs_isolated: false,
                arbitrary_network_isolated: false,
                duration_ms: 1,
            },
            success: true,
        };
        let line = render_serializable(&res);
        let v: Value = serde_json::from_str(&line).expect("must be valid JSON");
        assert_eq!(v["protocol_version"], 1);
        assert_eq!(v["status"], "success");
        assert_eq!(v["success"], true);
    }

    struct AlwaysFailsToSerialize;
    impl serde::Serialize for AlwaysFailsToSerialize {
        fn serialize<S: serde::Serializer>(&self, _serializer: S) -> Result<S::Ok, S::Error> {
            Err(S::Error::custom("intentional failure"))
        }
    }

    #[test]
    fn render_serializable_falls_back_to_valid_error_json_on_failure() {
        let line = render_serializable(&AlwaysFailsToSerialize);
        let v: Value = serde_json::from_str(&line).expect("fallback must be valid JSON");
        assert_eq!(v["status"], "error");
        assert_eq!(v["error_code"], "SERIALIZATION_FAILED");
        assert_eq!(v["success"], false);
    }
}

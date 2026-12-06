use regex::Regex;
use std::collections::HashSet;

use crate::{fs_jail::FsJail, Request};

// ═══════════════════════════════════════════════════════════════════════
// Policy Decision
// ═══════════════════════════════════════════════════════════════════════

#[derive(Debug, Clone, PartialEq)]
pub enum PolicyDecision {
    /// Action is explicitly allowed
    Allowed,
    /// Action is denied with an explanation
    Denied(String),
}

impl PolicyDecision {
    pub fn is_allowed(&self) -> bool {
        matches!(self, PolicyDecision::Allowed)
    }

    pub fn reason(&self) -> &str {
        match self {
            PolicyDecision::Allowed => "allowed",
            PolicyDecision::Denied(reason) => reason.as_str(),
        }
    }
}

// ═══════════════════════════════════════════════════════════════════════
// Policy Engine
// ═══════════════════════════════════════════════════════════════════════

/// Default set of explicitly allowed command base names.
/// Only commands whose base name is in this set may be executed.
/// Shell interpreters (cmd, sh, bash, powershell) are intentionally excluded
/// to prevent arbitrary shell-command smuggling.
const DEFAULT_ALLOWED_COMMANDS: &[&str] = &[
    // Safe non-shell inspection & utilities
    "echo", "cat", "type", "more", "sort", "find", "findstr", "where", "which", "head", "tail",
    "wc", "tee", "hostname", "whoami", // Navigation and inspection
    "ls", "pwd", // Development tools
    "python", "python3", "node", "npm", "npx", "pnpm", "yarn", "cargo", "rustc", "rustup", "gcc",
    "g++", "clang", "make", "cmake", "go", "deno", "bun", "pip", "pip3", "poetry",
    // Version control
    "git", // Text processing
    "grep", "awk", "sed",
    // Network (explicit binary invocation only when policy permits)
    "ping", "curl", "wget", "nslookup", // Process inspection
    "ps", "tasklist", // File content search
    "rg", "ripgrep",
];

/// Command patterns that are always blocked regardless of the allowlist.
/// These patterns match command *content* (substrings in the full command string).
const BLOCKED_COMMAND_PATTERNS: &[&str] = &[
    r"rm\s+-rf\s+/", // Recursive delete from root
    r"rm\s+-rf\s+--no-preserve-root",
    r"mkfs\.",                       // Format filesystem
    r"dd\s+if=",                     // Dangerous dd operations
    r":\(\)\s*\{",                   // Fork bomb
    r">\s*/dev/sda",                 // Direct device writes
    r"format\s+\w:\s*\/q",           // Windows format with quiet
    r"del\s+/[fFsS].*\\\*\.\*",      // Dangerous recursive delete on Windows
    r"rd\s+/[sSqQ]\s+\\\\",          // Dangerous rmdir on Windows
    r"shutdown\s+/[rsp]",            // Shutdown/restart
    r"taskkill\s+/[fF]\s+/[iI][mM]", // Force kill by image name
    r"reg\s+(delete|add)\s+",        // Registry modification
    r"chmod\s+777\s+/",              // World-writable root
    r"chown\s+-[Rr]\s+",             // Recursive chown
];

/// Common dangerous shell metacharacters and constructs that may indicate injection.
const SHELL_INJECTION_PATTERNS: &[&str] = &[
    r"\$\(.*\)",    // Command substitution
    r"`[^`]+`",     // Backtick command substitution
    r";\s*rm\s",    // Semicolon + rm
    r"\|\s*sh\b",   // Pipe to shell
    r"\|\s*bash\b", // Pipe to bash
    r"\|\s*zsh\b",  // Pipe to zsh
    r">>\s*/etc/",  // Append to system files
    r">\s*/etc/",   // Write to system files
];

pub struct PolicyEngine {
    /// Set of explicitly allowed command base names.
    allowed_commands: HashSet<String>,
    /// Compiled regex patterns for blocked commands.
    blocked_patterns: Vec<Regex>,
    /// Compiled regex patterns for shell injection detection.
    injection_patterns: Vec<Regex>,
}

impl PolicyEngine {
    pub fn new() -> Self {
        let allowed: HashSet<String> = DEFAULT_ALLOWED_COMMANDS
            .iter()
            .map(|s| s.to_lowercase())
            .collect();

        let blocked: Vec<Regex> = BLOCKED_COMMAND_PATTERNS
            .iter()
            .map(|p| Regex::new(p).expect("Invalid blocked command pattern"))
            .collect();

        let injection: Vec<Regex> = SHELL_INJECTION_PATTERNS
            .iter()
            .map(|p| Regex::new(p).expect("Invalid injection pattern"))
            .collect();

        PolicyEngine {
            allowed_commands: allowed,
            blocked_patterns: blocked,
            injection_patterns: injection,
        }
    }

    /// Extend the allowlist with additional commands (called from Python layer).
    pub fn add_allowed_command(&mut self, cmd: &str) {
        self.allowed_commands.insert(cmd.to_lowercase());
    }

    /// Evaluate a complete action request against policy.
    pub fn evaluate(&self, req: &Request, jail: &FsJail) -> PolicyDecision {
        match req.action.as_str() {
            "probe" => PolicyDecision::Allowed,
            "read_file" | "read_file_range" | "grep_file" | "resolve_path" | "list_directory" => {
                let path = req
                    .params
                    .get("path")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                self.evaluate_path_operation(path, jail, false)
            }
            "search_code" | "find_files" | "project_tree" => PolicyDecision::Allowed,
            "write_atomic" | "edit_file_block" | "delete_file" => {
                if !req.write_mode {
                    return PolicyDecision::Denied("Write mode is disabled by the caller. Set write_mode=true to enable writes.".into());
                }
                let path = req
                    .params
                    .get("path")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                self.evaluate_path_operation(path, jail, true)
            }
            "execute_process" => {
                let executable = req
                    .params
                    .get("executable")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let args: Vec<String> = req
                    .params
                    .get("args")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|x| x.as_str().map(String::from))
                            .collect()
                    })
                    .unwrap_or_default();
                let caller_allowed = req.allowed_executables.as_deref();
                self.evaluate_process_exec(executable, &args, caller_allowed)
            }
            _ => PolicyDecision::Denied(format!(
                "Unknown or unsupported action '{}'. No policy rule applies.",
                req.action
            )),
        }
    }

    /// Validate structured process execution (`executable` + explicit `args`, no shell).
    pub fn evaluate_process_exec(
        &self,
        executable: &str,
        args: &[String],
        caller_allowed: Option<&[String]>,
    ) -> PolicyDecision {
        let trimmed = executable.trim();
        if trimmed.is_empty() {
            return PolicyDecision::Denied("Executable must not be empty.".into());
        }
        if trimmed.contains('\0') || trimmed.chars().any(|c| c.is_control()) {
            return PolicyDecision::Denied("Executable contains control characters.".into());
        }
        if trimmed.contains("..") {
            return PolicyDecision::Denied(
                "Executable path must not contain traversal ('..').".into(),
            );
        }
        if args.iter().any(|a| a.contains('\0')) {
            return PolicyDecision::Denied("Process argument contains null byte.".into());
        }

        let base_name = std::path::Path::new(trimmed)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or(trimmed)
            .to_lowercase();

        // Never auto-allow shell interpreters without explicit caller authorization.
        if matches!(
            base_name.as_str(),
            "cmd"
                | "sh"
                | "bash"
                | "zsh"
                | "fish"
                | "powershell"
                | "pwsh"
                | "wscript"
                | "cscript"
                | "mshta"
        ) {
            return PolicyDecision::Denied(format!(
                "Shell interpreter '{}' is blocked in native sandbox execution.",
                base_name
            ));
        }

        // Check full command + args against blocked destructive/injection patterns.
        let joined = if args.is_empty() {
            trimmed.to_string()
        } else {
            format!("{} {}", trimmed, args.join(" "))
        };
        for pattern in &self.blocked_patterns {
            if pattern.is_match(&joined) {
                return PolicyDecision::Denied(format!(
                    "Process invocation contains blocked pattern: '{}'",
                    pattern.as_str()
                ));
            }
        }

        // If caller provided an explicit allowlist, it overrides (narrowed) default set cleanly.
        if let Some(allowed) = caller_allowed {
            let allowed_set: HashSet<String> = allowed.iter().map(|s| s.to_lowercase()).collect();
            let file_name = std::path::Path::new(trimmed)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(trimmed)
                .to_lowercase();
            if allowed_set.contains(&trimmed.to_lowercase())
                || allowed_set.contains(&file_name)
                || allowed_set.contains(&base_name)
            {
                return PolicyDecision::Allowed;
            }
            return PolicyDecision::Denied(format!(
                "Executable '{}' is not in the caller-approved executable list.",
                trimmed
            ));
        }

        if self.allowed_commands.contains(&base_name) {
            PolicyDecision::Allowed
        } else {
            PolicyDecision::Denied(format!(
                "Executable '{}' is not in the allowed command list.",
                base_name
            ))
        }
    }

    /// Evaluate a command string against the command allowlist and blocklist.
    pub fn evaluate_command(&self, command: &str) -> PolicyDecision {
        if command.is_empty() {
            return PolicyDecision::Denied("Empty command is not allowed.".into());
        }

        // Check against blocked patterns first
        for pattern in &self.blocked_patterns {
            if pattern.is_match(command) {
                return PolicyDecision::Denied(format!(
                    "Command contains blocked pattern: '{}'",
                    pattern.as_str()
                ));
            }
        }

        // Check for shell injection indicators
        for pattern in &self.injection_patterns {
            if pattern.is_match(command) {
                return PolicyDecision::Denied(format!(
                    "Command contains shell injection indicator: '{}'",
                    pattern.as_str()
                ));
            }
        }

        // Extract the command base name (first word, stripping path prefixes)
        let trimmed = command.trim();
        let first_word = trimmed.split_whitespace().next().unwrap_or("");
        let base_name = std::path::Path::new(first_word)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or(first_word)
            .to_lowercase();

        // Allowlist check
        if self.allowed_commands.contains(&base_name) {
            PolicyDecision::Allowed
        } else {
            PolicyDecision::Denied(format!(
                "Command '{}' is not in the allowed command list. Base name: '{}'.",
                command, base_name
            ))
        }
    }

    /// Evaluate a path operation against jail boundaries and permissions.
    pub fn evaluate_path_operation(
        &self,
        path: &str,
        jail: &FsJail,
        _is_write: bool,
    ) -> PolicyDecision {
        if path.is_empty() {
            return PolicyDecision::Denied("Path is empty.".into());
        }

        // Trim leading/trailing whitespace and normalize
        let trimmed = path.trim();
        if trimmed.is_empty() {
            return PolicyDecision::Denied("Path is empty after trimming.".into());
        }

        // Check for path traversal segments (allow legitimate filenames like a..b.txt)
        let lower = trimmed.to_lowercase();
        let has_parent_segment = lower.split(['/', '\\']).any(|seg| seg == "..");
        if has_parent_segment || lower.contains("%2e%2e") {
            return PolicyDecision::Denied(
                "Path traversal detected ('..' component in path).".into(),
            );
        }

        // Check for null bytes (injection attempt)
        if trimmed.contains('\0') {
            return PolicyDecision::Denied("Path contains null byte (injection attempt).".into());
        }

        // Try to resolve and verify the path is within the jail
        match jail.resolve_and_verify(trimmed) {
            Ok(_resolved) => {
                // Path resolved successfully and is within jail
                PolicyDecision::Allowed
            }
            Err(e) => PolicyDecision::Denied(e),
        }
    }
}

impl Default for PolicyEngine {
    fn default() -> Self {
        Self::new()
    }
}

/// Standalone evaluate function (backward compatibility).
/// Evaluates the request against a default policy engine and the filesystem jail.
pub fn evaluate(req: &Request, jail: &FsJail) -> Result<(), String> {
    let engine = PolicyEngine::new();
    match engine.evaluate(req, jail) {
        PolicyDecision::Allowed => Ok(()),
        PolicyDecision::Denied(reason) => Err(reason),
    }
}

// ═══════════════════════════════════════════════════════════════════════
// Tests
// ═══════════════════════════════════════════════════════════════════════

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn engine() -> PolicyEngine {
        PolicyEngine::new()
    }

    /// RAII guard: holds the jail plus its temp root, removed on drop so
    /// repeated test runs don't litter the system temp directory.
    struct TestJail {
        jail: FsJail,
        root: PathBuf,
    }

    impl Drop for TestJail {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    /// Build an isolated FsJail over a fresh temp directory.
    fn make_jail() -> TestJail {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        let root =
            std::env::temp_dir().join(format!("aelvo_policy_test_{}_{}", std::process::id(), seq));
        std::fs::create_dir_all(&root).expect("create temp workspace");
        let root_str = root.to_str().expect("utf8 temp path");
        let jail = FsJail::new(root_str, root_str).expect("jail construction");
        TestJail { jail, root }
    }

    #[test]
    fn policy_decision_api() {
        assert!(PolicyDecision::Allowed.is_allowed());
        assert_eq!(PolicyDecision::Allowed.reason(), "allowed");
        let denied = PolicyDecision::Denied("nope".to_string());
        assert!(!denied.is_allowed());
        assert_eq!(denied.reason(), "nope");
    }

    #[test]
    fn empty_command_is_denied() {
        assert!(!engine().evaluate_command("").is_allowed());
        assert!(!engine().evaluate_command("   ").is_allowed());
    }

    #[test]
    fn allowlisted_commands_are_allowed() {
        let e = engine();
        for cmd in [
            "echo hello",
            "ls -la",
            "git status",
            "python script.py",
            "curl https://api.example.com",
            "grep -r foo src/",
        ] {
            assert!(
                e.evaluate_command(cmd).is_allowed(),
                "expected allowed: {cmd}"
            );
        }
    }

    #[test]
    fn allowlist_is_case_insensitive() {
        let e = engine();
        assert!(e.evaluate_command("ECHO hi").is_allowed());
        assert!(e.evaluate_command("Git status").is_allowed());
    }

    #[test]
    fn unknown_commands_are_denied() {
        let e = engine();
        let d = e.evaluate_command("evilbinary --flag");
        assert!(!d.is_allowed());
        assert!(d.reason().contains("not in the allowed command list"));
    }

    #[test]
    fn blocked_patterns_are_denied() {
        let e = engine();
        for cmd in [
            "rm -rf /",
            "rm -rf --no-preserve-root /etc",
            "mkfs.ext4 /dev/sda1",
            "dd if=/dev/zero of=/dev/sda",
            ":(){ :|:& };:",
            "chmod 777 /etc/passwd",
            "shutdown /r",
        ] {
            let d = e.evaluate_command(cmd);
            assert!(!d.is_allowed(), "expected blocked: {cmd}");
            assert!(
                d.reason().contains("blocked pattern"),
                "reason: {}",
                d.reason()
            );
        }
    }

    #[test]
    fn shell_injection_indicators_are_denied() {
        let e = engine();
        for cmd in [
            "echo $(whoami)",
            "echo `whoami`",
            "cat /etc/passwd; rm -rf /",
            "ls | sh",
            "echo >> /etc/hosts",
        ] {
            let d = e.evaluate_command(cmd);
            assert!(!d.is_allowed(), "expected injection denied: {cmd}");
        }
    }

    #[test]
    fn add_allowed_command_extends_allowlist() {
        let mut e = engine();
        assert!(!e.evaluate_command("mycustomtool --x").is_allowed());
        e.add_allowed_command("mycustomtool");
        assert!(e.evaluate_command("mycustomtool --x").is_allowed());
    }

    #[test]
    fn path_traversal_is_denied() {
        let tj = make_jail();
        let jail = &tj.jail;
        let e = engine();
        for p in [
            "../etc/passwd",
            "..\\..\\windows\\system32",
            "%2e%2e/etc/passwd",
        ] {
            let d = e.evaluate_path_operation(p, jail, false);
            assert!(!d.is_allowed(), "expected traversal denied: {p}");
        }
    }

    #[test]
    fn empty_and_null_paths_are_denied() {
        let tj = make_jail();
        let jail = &tj.jail;
        let e = engine();
        assert!(!e.evaluate_path_operation("", jail, false).is_allowed());
        assert!(!e.evaluate_path_operation("  ", jail, false).is_allowed());
        assert!(!e
            .evaluate_path_operation("file\0name", jail, false)
            .is_allowed());
    }

    #[test]
    fn in_jail_path_is_allowed_outside_is_denied() {
        let tj = make_jail();
        let jail = &tj.jail;
        let e = engine();
        // Non-existent in-jail relative path resolves to workspace_root/name.
        assert!(e
            .evaluate_path_operation("notes.txt", jail, false)
            .is_allowed());
        // A path in the parent dir is genuinely outside the jail on every
        // platform (unlike a Windows drive path, which is relative on Unix).
        let outside = jail
            .workspace_root()
            .parent()
            .expect("temp root has a parent")
            .join("evil.exe");
        let d = e.evaluate_path_operation(outside.to_str().unwrap(), jail, false);
        assert!(!d.is_allowed(), "outside path must be denied");
    }

    #[test]
    fn resolve_path_and_list_directory_are_allowed_in_jail() {
        let tj = make_jail();
        let jail = &tj.jail;
        let e = engine();
        for action in ["resolve_path", "list_directory"] {
            let req = crate::Request {
                protocol_version: 1,
                request_id: "req_1".to_string(),
                execution_id: "exec_1".to_string(),
                action: action.to_string(),
                workspace_root: jail.workspace_root().to_string_lossy().to_string(),
                repo_root: jail.workspace_root().to_string_lossy().to_string(),
                approved_directories: Vec::new(),
                state_dir: None,
                write_mode: false,
                deadline_ms: None,
                limits: None,
                allowed_executables: None,
                params: serde_json::json!({ "path": "." }),
            };
            let d = e.evaluate(&req, jail);
            assert!(
                d.is_allowed(),
                "expected {action} allowed for in-jail path: {}",
                d.reason()
            );
        }
    }

    #[test]
    fn resolve_path_rejects_traversal() {
        let tj = make_jail();
        let jail = &tj.jail;
        let e = engine();
        let req = crate::Request {
            protocol_version: 1,
            request_id: "req_2".to_string(),
            execution_id: "exec_2".to_string(),
            action: "resolve_path".to_string(),
            workspace_root: jail.workspace_root().to_string_lossy().to_string(),
            repo_root: jail.workspace_root().to_string_lossy().to_string(),
            approved_directories: Vec::new(),
            state_dir: None,
            write_mode: false,
            deadline_ms: None,
            limits: None,
            allowed_executables: None,
            params: serde_json::json!({ "path": "../etc/passwd" }),
        };
        let d = e.evaluate(&req, jail);
        assert!(!d.is_allowed(), "resolve_path traversal must be denied");
    }

    #[test]
    fn shell_interpreters_are_blocked_in_process_exec() {
        let e = engine();
        for shell in ["cmd", "cmd.exe", "sh", "bash", "powershell", "pwsh"] {
            let d = e.evaluate_process_exec(shell, &["--help".into()], None);
            assert!(!d.is_allowed(), "shell must be blocked: {shell}");
        }
    }
}

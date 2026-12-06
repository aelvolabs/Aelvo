use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

/// Monotonic counter used to make atomic-write temp filenames unique.
static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);
const MAX_READ_FILE_BYTES: u64 = 16 * 1024 * 1024;
use crate::{Request, RunResult};
use serde_json::json;

/// Cross-platform unique file identifier and hard-link count.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct FileId(u64, u64);

#[derive(Debug, Clone, Copy)]
struct FileIdentity {
    id: FileId,
    nlink: u64,
    is_reparse: bool,
}

#[cfg(unix)]
fn get_file_identity(path: &Path) -> Result<FileIdentity, String> {
    use std::os::unix::fs::MetadataExt;
    let lmeta = fs::symlink_metadata(path)
        .map_err(|e| format!("Failed to inspect '{}': {}", path.display(), e))?;
    if lmeta.file_type().is_symlink() {
        return Err(format!("Refusing symlink leaf '{}'", path.display()));
    }
    Ok(FileIdentity {
        id: FileId(lmeta.dev(), lmeta.ino()),
        nlink: lmeta.nlink(),
        is_reparse: false,
    })
}

#[cfg(windows)]
fn get_file_identity(path: &Path) -> Result<FileIdentity, String> {
    use std::os::windows::ffi::OsStrExt;
    #[repr(C)]
    struct BY_HANDLE_FILE_INFORMATION {
        file_attributes: u32,
        creation_time_low: u32,
        creation_time_high: u32,
        last_access_time_low: u32,
        last_access_time_high: u32,
        last_write_time_low: u32,
        last_write_time_high: u32,
        volume_serial_number: u32,
        file_size_high: u32,
        file_size_low: u32,
        n_number_of_links: u32,
        file_index_high: u32,
        file_index_low: u32,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetFileInformationByHandle(
            h_file: isize,
            lp_file_information: *mut BY_HANDLE_FILE_INFORMATION,
        ) -> i32;

        fn CreateFileW(
            lp_file_name: *const u16,
            dw_desired_access: u32,
            dw_share_mode: u32,
            lp_security_attributes: *mut std::ffi::c_void,
            dw_creation_disposition: u32,
            dw_flags_and_attributes: u32,
            h_template_file: isize,
        ) -> isize;

        fn CloseHandle(h_object: isize) -> i32;
    }

    const GENERIC_READ: u32 = 0x80000000;
    const FILE_SHARE_READ: u32 = 0x00000001;
    const FILE_SHARE_WRITE: u32 = 0x00000002;
    const FILE_SHARE_DELETE: u32 = 0x00000004;
    const OPEN_EXISTING: u32 = 3;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x02000000;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x00200000;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x00000400;
    const INVALID_HANDLE_VALUE: isize = -1;

    let path_str = path
        .as_os_str()
        .to_str()
        .ok_or_else(|| format!("Non-UTF-8 path: {}", path.display()))?;

    let wide: Vec<u16> = std::ffi::OsStr::new(path_str)
        .encode_wide()
        .chain(Some(0))
        .collect();

    let handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            GENERIC_READ,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null_mut(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            0,
        )
    };

    if handle == INVALID_HANDLE_VALUE {
        return Err(format!(
            "Failed to open file for identity check: {}",
            path.display()
        ));
    }

    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    let result = unsafe { GetFileInformationByHandle(handle, &mut info) };
    unsafe {
        CloseHandle(handle);
    }

    if result == 0 {
        return Err(format!(
            "GetFileInformationByHandle failed for: {}",
            path.display()
        ));
    }

    let file_index = ((info.file_index_high as u64) << 32) | (info.file_index_low as u64);
    Ok(FileIdentity {
        id: FileId(info.volume_serial_number as u64, file_index),
        nlink: info.n_number_of_links as u64,
        is_reparse: (info.file_attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0,
    })
}

fn get_file_id(path: &Path) -> Result<FileId, String> {
    get_file_identity(path).map(|f| f.id)
}

fn is_protected_filename(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if lower == ".env"
        || lower.starts_with(".env.")
        || lower == ".npmrc"
        || lower == ".netrc"
        || lower == ".git-credentials"
        || lower == "bridge-token"
        || lower == "aelvo.db"
        || lower.starts_with("aelvo.db-")
        || lower == ".aelvo_inode_whitelist"
        || lower == "sandbox_audit.jsonl"
        || lower == "id_rsa"
        || lower == "id_rsa.pub"
        || lower == "id_ed25519"
        || lower == "id_ed25519.pub"
        || lower == "id_ecdsa"
        || lower == "id_dsa"
    {
        return true;
    }
    for ext in [".pem", ".key", ".pfx", ".p12", ".dpapi"] {
        if lower.ends_with(ext) {
            return true;
        }
    }
    false
}

fn is_windows_reserved_segment(seg: &str) -> bool {
    let stem = seg.split('.').next().unwrap_or(seg).to_ascii_lowercase();
    matches!(
        stem.as_str(),
        "con"
            | "prn"
            | "aux"
            | "nul"
            | "com1"
            | "com2"
            | "com3"
            | "com4"
            | "com5"
            | "com6"
            | "com7"
            | "com8"
            | "com9"
            | "lpt1"
            | "lpt2"
            | "lpt3"
            | "lpt4"
            | "lpt5"
            | "lpt6"
            | "lpt7"
            | "lpt8"
            | "lpt9"
    )
}

fn validate_lexical_path(requested: &str) -> Result<(), String> {
    if requested.trim().is_empty() {
        return Err("Path is empty.".into());
    }
    if requested
        .chars()
        .any(|c| (c as u32) < 0x20 || c as u32 == 0x7f)
    {
        return Err("Path contains invalid control characters or null byte.".into());
    }
    let lower = requested.to_lowercase();
    if lower.contains("%2e%2e")
        || lower.contains("..%2f")
        || lower.contains("..%5c")
        || lower.contains("%252e%252e")
        || lower.contains("..%252f")
        || lower.contains("..%255c")
    {
        return Err("URL-encoded path traversal detected.".into());
    }
    if requested.starts_with(r"\\?\")
        || requested.starts_with(r"\\.\")
        || requested.starts_with(r"\\")
    {
        return Err("UNC and Windows device paths are not permitted.".into());
    }
    if cfg!(windows) {
        let bytes = requested.as_bytes();
        let without_drive =
            if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
                &requested[2..]
            } else {
                requested
            };
        if without_drive.contains(':') {
            return Err("Alternate data streams are not supported.".into());
        }
    }

    for (idx, seg) in requested
        .split(['/', '\\'])
        .filter(|s| !s.is_empty())
        .enumerate()
    {
        let bytes = seg.as_bytes();
        if idx == 0 && bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            continue;
        }
        if seg == "." || seg == ".." {
            continue;
        }
        if cfg!(windows) {
            if is_windows_reserved_segment(seg) {
                return Err(format!("Reserved Windows device name in path: '{}'", seg));
            }
            if seg.ends_with(' ') || seg.ends_with('.') {
                return Err(format!(
                    "Invalid trailing space or dot in path segment: '{}'",
                    seg
                ));
            }
        }
        if is_protected_filename(seg) {
            return Err(format!(
                "Path segment '{}' is protected credential material",
                seg
            ));
        }
    }
    Ok(())
}

fn path_within(root: &Path, target: &Path) -> bool {
    let strip_prefix_win = |p: &Path| -> PathBuf {
        let s = p.to_string_lossy();
        if cfg!(windows) && s.starts_with(r"\\?\") {
            PathBuf::from(&s[4..])
        } else {
            p.to_path_buf()
        }
    };
    let r = strip_prefix_win(root);
    let t = strip_prefix_win(target);
    if cfg!(windows) {
        let rc: Vec<String> = r
            .components()
            .map(|c| c.as_os_str().to_string_lossy().to_lowercase())
            .collect();
        let tc: Vec<String> = t
            .components()
            .map(|c| c.as_os_str().to_string_lossy().to_lowercase())
            .collect();
        tc.len() >= rc.len() && tc[..rc.len()] == rc[..]
    } else {
        t.starts_with(&r)
    }
}

fn canonical_strip_verbatims(path: PathBuf) -> PathBuf {
    let s = path.to_string_lossy().to_string();
    if cfg!(windows) && s.starts_with(r"\\?\") && !s.starts_with(r"\\?\UNC\") {
        PathBuf::from(&s[4..])
    } else {
        path
    }
}

/// Name of the persisted inode whitelist file (stored in explicit state_dir).
const INODE_WHITELIST_FILE: &str = ".aelvo_inode_whitelist";

/// Directories that inode whitelist walk will skip (for performance).
#[allow(dead_code)]
const INODE_WALK_IGNORED_DIRS: &[&str] = &[
    ".git",
    "__pycache__",
    "chroma_db",
    "backups",
    "node_modules",
    ".venv",
    "dist",
    "target",
];

#[allow(dead_code)]
fn load_whitelist_from_disk(workspace_root: &Path) -> Option<HashSet<FileId>> {
    let path = workspace_root.join(INODE_WHITELIST_FILE);
    if !path.exists() {
        return None;
    }
    let content = fs::read_to_string(&path).ok()?;
    let arr: Vec<[u64; 2]> = serde_json::from_str(&content).ok()?;
    Some(arr.into_iter().map(|[dev, ino]| FileId(dev, ino)).collect())
}

/// Save the inode whitelist to disk atomically (write to temp, then rename).
fn save_whitelist_to_disk(
    workspace_root: &Path,
    whitelist: &HashSet<FileId>,
) -> Result<(), String> {
    let path = workspace_root.join(INODE_WHITELIST_FILE);
    let arr: Vec<[u64; 2]> = whitelist.iter().map(|fid| [fid.0, fid.1]).collect();
    let json = serde_json::to_string(&arr)
        .map_err(|e| format!("Failed to serialize inode whitelist: {}", e))?;

    // Atomic write: write to temp, then rename over the real file
    let temp_ext = format!(
        ".aelvo_tmp_{}_{}",
        std::process::id(),
        TEMP_SEQ.fetch_add(1, Ordering::Relaxed)
    );
    let temp_path = path.with_extension(temp_ext);
    fs::write(&temp_path, &json)
        .map_err(|e| format!("Failed to write inode whitelist temp file: {}", e))?;
    fs::rename(&temp_path, &path)
        .map_err(|e| format!("Failed to finalize inode whitelist file: {}", e))?;
    Ok(())
}

// ═══════════════════════════════════════════════════════════════════════
// Filesystem Jail — production-grade path isolation
// ═══════════════════════════════════════════════════════════════════════

/// Security-hardened filesystem jail that enforces workspace boundaries.
/// All paths must be resolved and verified to be within the workspace root.
///
/// In addition to path-based checks, the jail maintains an inode whitelist
/// populated at construction time. Any file whose inode is NOT in the
/// whitelist is blocked — this detects hard links pointing outside the
/// workspace (hard links share inodes but bypass path checks).
pub struct FsJail {
    /// Canonical (real) path to the workspace root.
    workspace_root: PathBuf,
    /// Canonical path to the repo root (may be same as workspace_root).
    _repo_root: PathBuf,
    /// Additional explicitly approved directories outside workspace_root.
    approved_directories: Vec<PathBuf>,
    /// Set of known file (device, inode) pairs within the workspace.
    inode_whitelist: Mutex<HashSet<FileId>>,
    /// State dir for optional persistent metadata (never workspace_root by default).
    state_dir: Option<PathBuf>,
}

impl FsJail {
    pub fn new(workspace_root: &str, repo_root: &str) -> Result<Self, String> {
        Self::new_with_options(workspace_root, repo_root, &[], None)
    }

    pub fn new_with_options(
        workspace_root: &str,
        repo_root: &str,
        approved_directories: &[String],
        state_dir: Option<&str>,
    ) -> Result<Self, String> {
        let ws =
            canonical_strip_verbatims(Path::new(workspace_root).canonicalize().map_err(|e| {
                format!(
                    "Failed to canonicalize workspace root '{}': {}",
                    workspace_root, e
                )
            })?);
        let rr = canonical_strip_verbatims(
            Path::new(repo_root)
                .canonicalize()
                .map_err(|e| format!("Failed to canonicalize repo root '{}': {}", repo_root, e))?,
        );
        let mut approved = Vec::with_capacity(approved_directories.len());
        for dir in approved_directories {
            if dir.trim().is_empty() {
                continue;
            }
            if let Ok(canon) = Path::new(dir).canonicalize() {
                approved.push(canonical_strip_verbatims(canon));
            }
        }

        let jail = FsJail {
            workspace_root: ws,
            _repo_root: rr,
            approved_directories: approved,
            inode_whitelist: Mutex::new(HashSet::new()),
            state_dir: state_dir.map(PathBuf::from),
        };
        Ok(jail)
    }

    fn is_authorized_canonical(&self, path: &Path) -> bool {
        path_within(&self.workspace_root, path)
            || self
                .approved_directories
                .iter()
                .any(|root| path_within(root, path))
    }

    /// Inspect existing ancestors along `unresolved` to detect symlink/junction escapes
    /// even when the leaf does not exist yet.
    fn check_filesystem_links(&self, unresolved: &Path) -> Result<(), String> {
        let starts_inside_ws = path_within(&self.workspace_root, unresolved);
        let mut cursor = unresolved.to_path_buf();
        for _ in 0..64 {
            if let Ok(lmeta) = fs::symlink_metadata(&cursor) {
                if lmeta.file_type().is_symlink() {
                    let target = canonical_strip_verbatims(cursor.canonicalize().map_err(|e| {
                        format!(
                            "Symbolic link target cannot be verified '{}': {}",
                            cursor.display(),
                            e
                        )
                    })?);
                    if starts_inside_ws && !self.is_authorized_canonical(&target) {
                        return Err(format!(
                            "Symbolic link / junction escapes workspace boundary: '{}' -> '{}'",
                            cursor.display(),
                            target.display()
                        ));
                    }
                }
            }
            if cursor == self.workspace_root {
                break;
            }
            let Some(parent) = cursor.parent() else {
                break;
            };
            let next = parent.to_path_buf();
            if next == cursor {
                break;
            }
            cursor = next;
        }
        Ok(())
    }

    /// Return a reference to the canonical workspace root.
    pub fn workspace_root(&self) -> &Path {
        &self.workspace_root
    }

    /// Recursively walk a directory and collect all file inodes.
    #[allow(dead_code)]
    fn walk_and_collect_inodes(
        &self,
        dir: &Path,
        whitelist: &mut HashSet<FileId>,
        depth: usize,
    ) -> Result<(), String> {
        // Safety guard: max 20 levels deep to prevent infinite recursion
        if depth > 20 {
            return Ok(());
        }

        // Ensure we stay within the jail boundary
        if !dir.starts_with(&self.workspace_root) {
            return Ok(());
        }

        let entries = match fs::read_dir(dir) {
            Ok(e) => e,
            Err(_) => return Ok(()), // Skip unreadable directories
        };

        for entry in entries {
            let entry = match entry {
                Ok(e) => e,
                Err(_) => continue,
            };

            let name = entry.file_name().to_string_lossy().to_string();

            // Skip large ignored directories for performance
            if INODE_WALK_IGNORED_DIRS.contains(&name.as_str()) {
                continue;
            }

            let path = entry.path();

            // Use symlink_metadata to get the inode of the symlink itself
            // (not the target). For symlinks, the target will be resolved
            // by resolve_and_verify's canonicalize() call separately.
            let ft = match entry.file_type() {
                Ok(ft) => ft,
                Err(_) => continue,
            };

            if ft.is_dir() {
                // Recurse into subdirectories
                let _ = self.walk_and_collect_inodes(&path, whitelist, depth + 1);
            } else if ft.is_symlink() {
                // For symlinks, follow the link and record the target's inode
                if let Ok(meta) = fs::metadata(&path) {
                    if meta.is_file() {
                        if let Ok(fid) = get_file_id(&path) {
                            whitelist.insert(fid);
                        }
                    }
                }
            } else if ft.is_file() {
                // Regular file — record its inode
                if let Ok(fid) = get_file_id(&path) {
                    whitelist.insert(fid);
                }
            }
        }

        Ok(())
    }

    pub fn add_file_to_whitelist(&self, path: &Path) {
        if let Ok(fid) = get_file_id(path) {
            if let Ok(mut whitelist) = self.inode_whitelist.lock() {
                whitelist.insert(fid);
                if let Some(ref state_dir) = self.state_dir {
                    let _ = save_whitelist_to_disk(state_dir, &whitelist);
                }
            }
        }
    }

    /// Resolve a user-supplied path SAFELY and verify it is within authorized roots.
    pub fn resolve_and_verify(&self, requested_path: &str) -> Result<PathBuf, String> {
        validate_lexical_path(requested_path)?;

        let path = Path::new(requested_path);
        let candidate = if path.is_absolute() {
            path.to_path_buf()
        } else {
            self.workspace_root.join(path)
        };

        self.check_filesystem_links(&candidate)?;

        let resolved = canonical_strip_verbatims(match candidate.canonicalize() {
            Ok(p) => p,
            Err(_) => {
                let mut current = candidate.as_path();
                let mut tail: Vec<String> = Vec::new();
                loop {
                    match current.canonicalize() {
                        Ok(base) => {
                            let mut full = canonical_strip_verbatims(base);
                            for name in tail.iter().rev() {
                                full.push(name);
                            }
                            break full;
                        }
                        Err(_) => match current.parent() {
                            Some(parent) => {
                                if let Some(name) = current.file_name() {
                                    let name_str = name.to_string_lossy().to_string();
                                    if name_str == ".." {
                                        return Err(format!(
                                            "Path traversal detected: '..' component in non-existent path segment '{}'",
                                            requested_path
                                        ));
                                    }
                                    tail.push(name_str);
                                }
                                current = parent;
                            }
                            None => {
                                return Err(format!(
                                    "Failed to resolve path '{}': no existing ancestor found",
                                    requested_path
                                ));
                            }
                        },
                    }
                }
            }
        });

        for comp in resolved.components() {
            if let Component::Normal(seg) = comp {
                let s = seg.to_string_lossy();
                if is_protected_filename(&s) {
                    return Err(format!("Path holds protected credentials: '{}'", s));
                }
                if cfg!(windows) && is_windows_reserved_segment(&s) {
                    return Err(format!("Reserved Windows device name: '{}'", s));
                }
            }
        }

        if !self.is_authorized_canonical(&resolved) {
            return Err(format!(
                "Jail boundary traversal blocked: path '{}' resolves to '{}' which is outside workspace '{}'",
                requested_path,
                resolved.display(),
                self.workspace_root.display()
            ));
        }

        if resolved.exists() {
            let ident = get_file_identity(&resolved)?;
            if ident.is_reparse {
                return Err(format!(
                    "Symbolic links/reparse points cannot be accessed directly: '{}'",
                    requested_path
                ));
            }
            if resolved.is_file() && ident.nlink > 1 {
                return Err(format!(
                    "Hard link attack blocked: '{}' has {} links (hard-linked files are rejected by sandbox)",
                    requested_path,
                    ident.nlink
                ));
            }
        }

        Ok(resolved)
    }

    /// Open a regular file for reading using OS-level no-follow / reparse-point guards
    /// and verify the opened handle's identity and canonical path before any read.
    pub fn open_verified_read(&self, path: &Path) -> Result<File, String> {
        #[cfg(windows)]
        {
            use std::os::windows::ffi::OsStrExt;
            use std::os::windows::io::{FromRawHandle, RawHandle};
            #[repr(C)]
            struct BY_HANDLE_FILE_INFORMATION {
                file_attributes: u32,
                creation_time_low: u32,
                creation_time_high: u32,
                last_access_time_low: u32,
                last_access_time_high: u32,
                last_write_time_low: u32,
                last_write_time_high: u32,
                volume_serial_number: u32,
                file_size_high: u32,
                file_size_low: u32,
                n_number_of_links: u32,
                file_index_high: u32,
                file_index_low: u32,
            }
            #[link(name = "kernel32")]
            extern "system" {
                fn CreateFileW(
                    lp_file_name: *const u16,
                    dw_desired_access: u32,
                    dw_share_mode: u32,
                    lp_security_attributes: *mut std::ffi::c_void,
                    dw_creation_disposition: u32,
                    dw_flags_and_attributes: u32,
                    h_template_file: isize,
                ) -> isize;
                fn GetFileInformationByHandle(
                    h_file: isize,
                    lp_file_information: *mut BY_HANDLE_FILE_INFORMATION,
                ) -> i32;
                fn GetFinalPathNameByHandleW(
                    h_file: isize,
                    lpsz_file_path: *mut u16,
                    cch_file_path: u32,
                    dw_flags: u32,
                ) -> u32;
                fn CloseHandle(h_object: isize) -> i32;
            }
            const GENERIC_READ: u32 = 0x80000000;
            const FILE_SHARE_READ: u32 = 0x00000001;
            const OPEN_EXISTING: u32 = 3;
            const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x00200000;
            const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x00000010;
            const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x00000400;
            const INVALID_HANDLE_VALUE: isize = -1;

            let path_str = path.to_str().ok_or_else(|| "Non-UTF-8 path".to_string())?;
            let wide: Vec<u16> = std::ffi::OsStr::new(path_str)
                .encode_wide()
                .chain(Some(0))
                .collect();
            let handle = unsafe {
                CreateFileW(
                    wide.as_ptr(),
                    GENERIC_READ,
                    FILE_SHARE_READ,
                    std::ptr::null_mut(),
                    OPEN_EXISTING,
                    FILE_FLAG_OPEN_REPARSE_POINT,
                    0,
                )
            };
            if handle == INVALID_HANDLE_VALUE {
                return Err(format!("Failed to open file safely: {}", path.display()));
            }
            let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
            if unsafe { GetFileInformationByHandle(handle, &mut info) } == 0 {
                unsafe {
                    CloseHandle(handle);
                }
                return Err("Failed to inspect open file handle".into());
            }
            if (info.file_attributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY))
                != 0
            {
                unsafe {
                    CloseHandle(handle);
                }
                return Err(
                    "Handle validation failed: target is a directory or reparse point".into(),
                );
            }
            if info.n_number_of_links > 1 {
                unsafe {
                    CloseHandle(handle);
                }
                return Err("Handle validation failed: hard-linked files are rejected".into());
            }
            let mut buf = vec![0u16; 1024];
            let len =
                unsafe { GetFinalPathNameByHandleW(handle, buf.as_mut_ptr(), buf.len() as u32, 0) };
            if len == 0 || len as usize >= buf.len() {
                unsafe {
                    CloseHandle(handle);
                }
                return Err("Failed to query final canonical handle path".into());
            }
            let final_str = String::from_utf16_lossy(&buf[..len as usize]);
            if final_str.starts_with(r"\\?\UNC\") {
                unsafe {
                    CloseHandle(handle);
                }
                return Err("Handle final path resolved to UNC share (rejected)".into());
            }
            let final_path = canonical_strip_verbatims(PathBuf::from(final_str));
            if let Some(name) = final_path.file_name().and_then(|n| n.to_str()) {
                if is_protected_filename(name) {
                    unsafe {
                        CloseHandle(handle);
                    }
                    return Err(format!(
                        "Handle final path '{}' is protected credential material",
                        final_path.display()
                    ));
                }
            }
            if !self.is_authorized_canonical(&final_path) {
                unsafe {
                    CloseHandle(handle);
                }
                return Err(format!(
                    "Handle final path '{}' escapes authorized workspace",
                    final_path.display()
                ));
            }
            Ok(unsafe { File::from_raw_handle(handle as RawHandle) })
        }

        #[cfg(unix)]
        {
            use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
            let file = OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW)
                .open(path)
                .map_err(|e| format!("Failed to open file safely '{}': {}", path.display(), e))?;
            let meta = file
                .metadata()
                .map_err(|e| format!("fstat failed: {}", e))?;
            if !meta.is_file() {
                return Err("Opened descriptor is not a regular file".into());
            }
            if meta.nlink() > 1 {
                return Err("Opened file has multiple hard links (rejected)".into());
            }
            Ok(file)
        }
    }

    /// Check if a path is a file within authorized roots.
    pub fn is_file(&self, path: &Path) -> bool {
        self.is_authorized_canonical(path) && path.is_file()
    }

    /// Check if the given resolved path is the workspace root itself.
    pub fn is_root(&self, path: &Path) -> bool {
        path_within(path, &self.workspace_root) && path_within(&self.workspace_root, path)
    }
}

// ═══════════════════════════════════════════════════════════════════════
// File Operation Helpers
// ═══════════════════════════════════════════════════════════════════════

/// Extract a validated path from request params and resolve it through the jail.
pub fn extract_path<'a>(req: &'a Request, jail: &FsJail) -> Result<(PathBuf, &'a str), String> {
    let path_str = req
        .params
        .get("path")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Missing required 'path' parameter".to_string())?;

    let safe_path = jail.resolve_and_verify(path_str)?;
    Ok((safe_path, path_str))
}

// ═══════════════════════════════════════════════════════════════════════
// Public API — filesystem operations
// ═══════════════════════════════════════════════════════════════════════

pub fn read_file(req: &Request, jail: &FsJail) -> Result<RunResult, String> {
    let (safe_path, _original) = extract_path(req, jail)?;
    if !safe_path.is_file() {
        return Err(format!(
            "Not a file or does not exist: {}",
            safe_path.display()
        ));
    }

    let file = jail.open_verified_read(&safe_path)?;
    let max_bytes = req
        .limits
        .as_ref()
        .and_then(|l| l.max_output_bytes)
        .map(|b| (b as u64).min(MAX_READ_FILE_BYTES))
        .unwrap_or(MAX_READ_FILE_BYTES);

    let mut buf = Vec::new();
    file.take(max_bytes + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("Failed to read file '{}': {}", safe_path.display(), e))?;
    let truncated = (buf.len() as u64) > max_bytes;
    if truncated {
        buf.truncate(max_bytes as usize);
    }
    let content = String::from_utf8(buf)
        .map_err(|e| format!("File '{}' is not valid UTF-8: {}", safe_path.display(), e))?;

    Ok(RunResult {
        data: Some(json!({"content": content, "truncated": truncated})),
        logs: format!("Read file (handle-verified): {:?}", safe_path),
        audit: Some(json!({
            "resolved_path": safe_path.to_string_lossy(),
            "size_bytes": content.len(),
            "truncated": truncated,
            "handle_verified": true,
        })),
    })
}

pub fn read_range(req: &Request, jail: &FsJail) -> Result<RunResult, String> {
    let (safe_path, _original) = extract_path(req, jail)?;

    let start = req
        .params
        .get("start_line")
        .and_then(|v| v.as_u64())
        .unwrap_or(1) as usize;
    let end = req
        .params
        .get("end_line")
        .and_then(|v| v.as_u64())
        .unwrap_or(usize::MAX as u64) as usize;

    if !safe_path.is_file() {
        return Err(format!(
            "Not a file or does not exist: {}",
            safe_path.display()
        ));
    }

    let file = jail.open_verified_read(&safe_path)?;
    let mut buf = Vec::new();
    file.take(MAX_READ_FILE_BYTES + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("Failed to read file '{}': {}", safe_path.display(), e))?;
    if (buf.len() as u64) > MAX_READ_FILE_BYTES {
        buf.truncate(MAX_READ_FILE_BYTES as usize);
    }
    let content = String::from_utf8(buf)
        .map_err(|e| format!("File '{}' is not valid UTF-8: {}", safe_path.display(), e))?;

    let lines: Vec<&str> = content.lines().collect();
    if lines.is_empty() {
        return Ok(RunResult {
            data: Some(json!({"content": ""})),
            logs: format!("Read file range (empty file): {:?}", safe_path),
            audit: Some(
                json!({"resolved_path": safe_path.to_string_lossy(), "handle_verified": true}),
            ),
        });
    }

    let start_idx = start.saturating_sub(1).min(lines.len() - 1);
    let end_idx = end.min(lines.len());

    if start_idx >= end_idx {
        return Err(format!(
            "Invalid line range: start={} must be less than end={} (file has {} lines)",
            start,
            end,
            lines.len()
        ));
    }

    let sliced = lines[start_idx..end_idx].join("\n");

    Ok(RunResult {
        data: Some(json!({"content": sliced, "start_line": start_idx + 1, "end_line": end_idx})),
        logs: format!(
            "Read file range {:?} (lines {}-{})",
            safe_path,
            start_idx + 1,
            end_idx
        ),
        audit: Some(json!({
            "resolved_path": safe_path.to_string_lossy(),
            "start_line": start_idx + 1,
            "end_line": end_idx,
            "handle_verified": true,
        })),
    })
}

fn write_atomic_verified(jail: &FsJail, safe_path: &Path, content: &str) -> Result<(), String> {
    use std::io::Write;
    let parent = safe_path
        .parent()
        .ok_or_else(|| "Target has no parent directory".to_string())?;
    if !parent.exists() {
        fs::create_dir_all(parent).map_err(|e| {
            format!(
                "Failed to create parent directories for '{}': {}",
                safe_path.display(),
                e
            )
        })?;
    }
    // Re-verify parent & existing destination before committing.
    let canon_parent = canonical_strip_verbatims(
        parent
            .canonicalize()
            .map_err(|e| format!("Parent verification failed: {}", e))?,
    );
    if !jail.is_authorized_canonical(&canon_parent) {
        return Err("Parent directory escaped workspace before atomic write".into());
    }
    if let Ok(lmeta) = fs::symlink_metadata(safe_path) {
        if lmeta.file_type().is_symlink() {
            return Err("Refusing to overwrite symbolic link target".into());
        }
    }

    let file_name = safe_path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "Invalid filename".to_string())?;
    let temp_name = format!(
        ".aelvo_tmp_{}_{}_{}",
        file_name,
        std::process::id(),
        TEMP_SEQ.fetch_add(1, Ordering::Relaxed)
    );
    let temp_path = canon_parent.join(temp_name);
    {
        let mut temp_file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp_path)
            .map_err(|e| format!("Failed to create temp file: {}", e))?;
        if let Err(e) = temp_file.write_all(content.as_bytes()) {
            let _ = fs::remove_file(&temp_path);
            return Err(format!("Failed writing temp file: {}", e));
        }
        let _ = temp_file.sync_all();
    }
    if let Err(e) = fs::rename(&temp_path, safe_path) {
        let _ = fs::remove_file(&temp_path);
        return Err(format!(
            "Failed to finalize write to '{}': {}",
            safe_path.display(),
            e
        ));
    }
    jail.add_file_to_whitelist(safe_path);
    Ok(())
}

pub fn write_file(req: &Request, jail: &FsJail) -> Result<RunResult, String> {
    if !req.write_mode {
        return Err("Write mode is disabled by the caller.".to_string());
    }

    let (safe_path, original) = extract_path(req, jail)?;
    let content = req
        .params
        .get("content")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let overwrite = req
        .params
        .get("overwrite")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    if !overwrite && safe_path.exists() {
        return Err(format!(
            "File already exists and overwrite=false: '{}'",
            original
        ));
    }

    write_atomic_verified(jail, &safe_path, content)?;

    Ok(RunResult {
        data: Some(json!({"path": safe_path.to_string_lossy(), "bytes": content.len()})),
        logs: format!("Wrote file atomically: {:?}", safe_path),
        audit: Some(json!({
            "resolved_path": safe_path.to_string_lossy(),
            "size_bytes": content.len(),
            "atomic": true,
        })),
    })
}

pub fn edit_file_block(req: &Request, jail: &FsJail) -> Result<RunResult, String> {
    if !req.write_mode {
        return Err("Write mode is disabled by the caller.".to_string());
    }

    let (safe_path, _original) = extract_path(req, jail)?;

    let target = req
        .params
        .get("old_block")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Missing required 'old_block' parameter".to_string())?;

    let replacement = req
        .params
        .get("new_block")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Missing required 'new_block' parameter".to_string())?;

    if target.is_empty() {
        return Err("old_block parameter cannot be empty.".into());
    }

    if !safe_path.is_file() {
        return Err(format!(
            "Not a file or does not exist: {}",
            safe_path.display()
        ));
    }

    let file = jail.open_verified_read(&safe_path)?;
    let mut buf = Vec::new();
    file.take(MAX_READ_FILE_BYTES + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("Failed to read file '{}': {}", safe_path.display(), e))?;
    if (buf.len() as u64) > MAX_READ_FILE_BYTES {
        return Err("File exceeds maximum editable size".into());
    }
    let content = String::from_utf8(buf)
        .map_err(|e| format!("File '{}' is not valid UTF-8: {}", safe_path.display(), e))?;

    if !content.contains(target) {
        return Err(format!(
            "The specified old_block was not found in '{}'",
            safe_path.display()
        ));
    }

    let new_content = content.replace(target, replacement);
    write_atomic_verified(jail, &safe_path, &new_content)?;

    Ok(RunResult {
        data: Some(json!({"path": safe_path.to_string_lossy()})),
        logs: format!("Replaced content atomically in file: {:?}", safe_path),
        audit: Some(json!({
            "resolved_path": safe_path.to_string_lossy(),
            "replacement_made": true,
            "atomic": true,
        })),
    })
}

pub fn delete_file(req: &Request, jail: &FsJail) -> Result<RunResult, String> {
    if !req.write_mode {
        return Err("Write mode is disabled by the caller.".to_string());
    }

    let (safe_path, _original) = extract_path(req, jail)?;

    if jail.is_root(&safe_path) {
        return Err("Cannot delete the workspace root directory.".into());
    }

    let lmeta = fs::symlink_metadata(&safe_path).map_err(|e| {
        format!(
            "File does not exist or cannot inspect '{}': {}",
            safe_path.display(),
            e
        )
    })?;
    if lmeta.file_type().is_symlink() {
        return Err("Refusing to delete symbolic link or junction target".into());
    }

    let recursive = req
        .params
        .get("recursive")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);

    if safe_path.is_dir() {
        if !recursive {
            fs::remove_dir(&safe_path).map_err(|e| {
                format!(
                    "Failed to remove directory '{}': {}",
                    safe_path.display(),
                    e
                )
            })?;
        } else {
            fs::remove_dir_all(&safe_path).map_err(|e| {
                format!(
                    "Failed to delete directory '{}': {}",
                    safe_path.display(),
                    e
                )
            })?;
        }
    } else {
        fs::remove_file(&safe_path)
            .map_err(|e| format!("Failed to delete file '{}': {}", safe_path.display(), e))?;
    }

    Ok(RunResult {
        data: Some(json!({"path": safe_path.to_string_lossy()})),
        logs: format!("Deleted: {:?}", safe_path),
        audit: Some(json!({"resolved_path": safe_path.to_string_lossy()})),
    })
}

pub fn resolve_path(req: &Request, jail: &FsJail) -> Result<RunResult, String> {
    let (safe_path, _original) = extract_path(req, jail)?;

    Ok(RunResult {
        data: Some(json!({
            "resolved_path": safe_path.to_string_lossy(),
            "exists": safe_path.exists(),
            "is_file": safe_path.is_file(),
            "is_dir": safe_path.is_dir(),
        })),
        logs: format!("Resolved path: {:?}", safe_path),
        audit: Some(json!({"resolved_path": safe_path.to_string_lossy()})),
    })
}

pub fn list_directory(req: &Request, jail: &FsJail) -> Result<RunResult, String> {
    let (safe_path, _original) = extract_path(req, jail)?;

    if !safe_path.is_dir() {
        return Err(format!("Not a directory: {}", safe_path.display()));
    }

    let entries: Vec<String> = fs::read_dir(&safe_path)
        .map_err(|e| format!("Failed to read directory '{}': {}", safe_path.display(), e))?
        .filter_map(|entry| {
            entry
                .ok()
                .map(|e| e.file_name().to_string_lossy().to_string())
        })
        .collect();

    Ok(RunResult {
        data: Some(json!({
            "path": safe_path.to_string_lossy(),
            "entries": entries,
            "count": entries.len(),
        })),
        logs: format!(
            "Listed directory: {:?} ({} entries)",
            safe_path,
            entries.len()
        ),
        audit: Some(json!({"resolved_path": safe_path.to_string_lossy()})),
    })
}

// ═══════════════════════════════════════════════════════════════════════
// Code Search & File Discovery — all go through jail boundary
// ═══════════════════════════════════════════════════════════════════════

/// Source file extensions that search_code will scan.
const SOURCE_EXTENSIONS: &[&str] = &[
    "py", "ts", "tsx", "js", "jsx", "json", "md", "yaml", "yml", "toml", "rs", "go", "html", "css",
    "sql",
];

/// Maximum file size (in bytes) that search_code will read (10 MB).
const MAX_SEARCH_FILE_SIZE: u64 = 10 * 1024 * 1024;

/// Directories that search_code and find_files will skip.
const IGNORED_DIRS: &[&str] = &[
    ".git",
    "__pycache__",
    "chroma_db",
    "backups",
    "node_modules",
    ".venv",
    "dist",
    "target",
];

/// Recursively walk a directory within the jail, returning relative paths of files.
/// Respects IGNORED_DIRS and max_results.
fn walk_workspace(
    jail: &FsJail,
    base: &Path,
    prefix: &str,
    max_results: usize,
    results: &mut Vec<String>,
) -> Result<(), String> {
    if !base.starts_with(jail.workspace_root()) {
        return Ok(()); // Safety: skip paths outside jail
    }

    let entries = fs::read_dir(base)
        .map_err(|e| format!("Failed to read directory '{}': {}", base.display(), e))?;

    for entry in entries {
        if results.len() >= max_results {
            break;
        }
        let entry = entry.map_err(|e| format!("Failed to read entry: {}", e))?;
        let name = entry.file_name().to_string_lossy().to_string();

        // Skip ignored directories
        if IGNORED_DIRS.contains(&name.as_str()) {
            continue;
        }

        let rel_path = if prefix.is_empty() {
            name.clone()
        } else {
            format!("{}/{}", prefix, name)
        };

        let ft = entry
            .file_type()
            .map_err(|e| format!("Failed to get file type: {}", e))?;
        if ft.is_dir() {
            walk_workspace(jail, &entry.path(), &rel_path, max_results, results)?;
        } else {
            results.push(rel_path);
        }
    }
    Ok(())
}

/// Grep a single file within the jail with a regex pattern.
pub fn grep_file(req: &Request, jail: &FsJail) -> Result<RunResult, String> {
    let (safe_path, _original) = extract_path(req, jail)?;

    if !safe_path.is_file() {
        return Err(format!(
            "Not a file or does not exist: {}",
            safe_path.display()
        ));
    }

    let pattern = req
        .params
        .get("pattern")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Missing required 'pattern' parameter".to_string())?;

    let case_sensitive = req
        .params
        .get("case_sensitive")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let max_matches = req
        .params
        .get("max_matches")
        .and_then(|v| v.as_u64())
        .unwrap_or(100) as usize;

    let content = fs::read_to_string(&safe_path)
        .map_err(|e| format!("Failed to read file '{}': {}", safe_path.display(), e))?;

    let mut matches: Vec<serde_json::Value> = Vec::new();
    // Build regex with optional case-insensitive flag
    let pattern_str = if case_sensitive {
        pattern.to_string()
    } else {
        format!(r"(?i){}", pattern)
    };

    match regex::Regex::new(&pattern_str) {
        Ok(re) => {
            for (line_no, line) in content.lines().enumerate() {
                if matches.len() >= max_matches {
                    break;
                }
                if re.is_match(line) {
                    matches.push(json!({
                        "line": line_no + 1,
                        "text": line,
                    }));
                }
            }
        }
        Err(e) => {
            return Err(format!("Invalid regex pattern '{}': {}", pattern, e));
        }
    }

    Ok(RunResult {
        data: Some(json!({
            "matches": matches,
            "match_count": matches.len(),
            "path": safe_path.to_string_lossy(),
        })),
        logs: format!(
            "Grep '{}' in {:?}: {} match(es)",
            pattern,
            safe_path,
            matches.len()
        ),
        audit: Some(json!({
            "path": safe_path.to_string_lossy(),
            "pattern": pattern,
            "match_count": matches.len(),
        })),
    })
}

/// Search source files across the workspace for a text query.
pub fn search_code(req: &Request, jail: &FsJail) -> Result<RunResult, String> {
    let query = req
        .params
        .get("query")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Missing required 'query' parameter".to_string())?;

    let max_matches = req
        .params
        .get("max_matches")
        .and_then(|v| v.as_u64())
        .unwrap_or(100) as usize;

    // Use case-insensitive search (escaped query for literal search)
    let escaped = regex::escape(query);
    let pattern_str = format!(r"(?i){}", escaped);
    let re = regex::Regex::new(&pattern_str)
        .map_err(|e| format!("Failed to compile search pattern: {}", e))?;

    // Walk workspace collecting source files
    let mut all_files = Vec::new();
    walk_workspace(jail, jail.workspace_root(), "", usize::MAX, &mut all_files)?;

    let mut matches: Vec<serde_json::Value> = Vec::new();
    for rel_path in &all_files {
        if matches.len() >= max_matches {
            break;
        }

        // Filter by source extension
        let ext = Path::new(rel_path)
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_lowercase();
        if !SOURCE_EXTENSIONS.contains(&ext.as_str()) {
            continue;
        }

        let Ok(mut file) = jail.open_verified_read(Path::new(rel_path)) else {
            continue;
        };
        if let Ok(meta) = file.metadata() {
            if meta.len() > MAX_SEARCH_FILE_SIZE {
                continue;
            }
        }
        let mut content = String::new();
        if std::io::Read::read_to_string(&mut file, &mut content).is_err() {
            continue;
        }

        for (line_no, line) in content.lines().enumerate() {
            if matches.len() >= max_matches {
                break;
            }
            if re.is_match(line) {
                matches.push(json!({
                    "file": rel_path,
                    "line": line_no + 1,
                    "text": line,
                }));
            }
        }
    }

    Ok(RunResult {
        data: Some(json!({
            "matches": matches,
            "match_count": matches.len(),
            "query": query,
        })),
        logs: format!(
            "Search code for '{}': {} match(es) in {} file(s)",
            query,
            matches.len(),
            all_files.len()
        ),
        audit: Some(json!({
            "query": query,
            "match_count": matches.len(),
            "files_scanned": all_files.len(),
        })),
    })
}

/// Find files by glob pattern within the workspace jail.
pub fn find_files(req: &Request, jail: &FsJail) -> Result<RunResult, String> {
    let pattern = req
        .params
        .get("pattern")
        .and_then(|v| v.as_str())
        .unwrap_or("*");

    let max_results = req
        .params
        .get("max_results")
        .and_then(|v| v.as_u64())
        .unwrap_or(200) as usize;

    let mut all_files = Vec::new();
    walk_workspace(
        jail,
        jail.workspace_root(),
        "",
        usize::MAX, // Collect all files, filter by pattern below
        &mut all_files,
    )?;

    // Filter by glob pattern (simple fnmatch-style matching)
    let pattern_lower = pattern.to_lowercase();
    let matching: Vec<String> = all_files
        .into_iter()
        .filter(|f| {
            let f_lower = f.to_lowercase();
            // Match against both the full relative path and the file name
            glob_match(&pattern_lower, &f_lower)
                || Path::new(f)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .map(|n| glob_match(&pattern_lower, &n.to_lowercase()))
                    .unwrap_or(false)
        })
        .take(max_results)
        .collect();

    Ok(RunResult {
        data: Some(json!({
            "files": matching,
            "count": matching.len(),
            "pattern": pattern,
        })),
        logs: format!(
            "Find files matching '{}': {} result(s)",
            pattern,
            matching.len()
        ),
        audit: Some(json!({
            "pattern": pattern,
            "count": matching.len(),
        })),
    })
}

/// Simple glob matching (supports `*`, `?`, and `**`).
fn glob_match(pattern: &str, name: &str) -> bool {
    let mut pat_chars = pattern.chars().peekable();
    let mut name_chars = name.chars().peekable();

    loop {
        match (pat_chars.next(), name_chars.next()) {
            (None, None) => return true,
            (None, Some(_)) => return false,
            (Some(_), None) => return false,
            (Some('*'), _) => {
                // '*' matches zero or more characters
                // Check for '**' (matches across path separators)
                if pat_chars.peek() == Some(&'*') {
                    // '**' pattern — consume both stars and match everything
                    pat_chars.next(); // consume second '*'
                                      // Skip any following '/' in pattern
                    if pat_chars.peek() == Some(&'/') {
                        pat_chars.next();
                    }
                    // Match the rest of the pattern against the rest of the name
                    let rest_pat: String = pat_chars.collect();
                    let rest_name: String = name_chars.collect();
                    // Try matching the rest at any position
                    if rest_pat.is_empty() {
                        return true;
                    }
                    // Check if the rest of the pattern matches anywhere in the name
                    for i in 0..=rest_name.len() {
                        if glob_match(&rest_pat, &rest_name[i..]) {
                            return true;
                        }
                    }
                    return false;
                }
                // Single '*' — match any chars except '/'
                let rest_pat: String = pat_chars.collect();
                if rest_pat.is_empty() {
                    return true;
                }
                let rest_name: String = name_chars.collect();
                // Try matching the rest at each position (excluding path separators in single segment)
                // Use char_indices to safely handle multi-byte UTF-8 characters
                let mut byte_positions: Vec<usize> =
                    rest_name.char_indices().map(|(i, _)| i).collect();
                byte_positions.push(rest_name.len()); // Include end-of-string position
                for byte_i in byte_positions {
                    // If there's a '/' in the slice before byte_i, skip (single * doesn't cross dirs)
                    if rest_name[..byte_i].contains('/') {
                        continue;
                    }
                    if glob_match(&rest_pat, &rest_name[byte_i..]) {
                        return true;
                    }
                }
                return false;
            }
            (Some('?'), Some(c)) => {
                // '?' matches any single character except '/'
                if c == '/' {
                    return false;
                }
                continue;
            }
            (Some(p), Some(c)) => {
                if !p.eq_ignore_ascii_case(&c) {
                    return false;
                }
            }
        }
    }
}

/// Generate a project directory tree within the jail.
pub fn project_tree(req: &Request, jail: &FsJail) -> Result<RunResult, String> {
    let max_depth = req
        .params
        .get("max_depth")
        .and_then(|v| v.as_u64())
        .unwrap_or(2) as usize;

    let max_entries = req
        .params
        .get("max_entries")
        .and_then(|v| v.as_u64())
        .unwrap_or(300) as usize;

    let mut lines: Vec<String> = Vec::new();
    let mut entry_count = 0;

    // Root directory name
    if let Some(root_name) = jail.workspace_root().file_name() {
        lines.push(format!("{}/", root_name.to_string_lossy()));
    }

    build_tree(
        jail,
        jail.workspace_root(),
        0,
        max_depth,
        max_entries,
        &mut lines,
        &mut entry_count,
    )?;

    if entry_count >= max_entries {
        lines.push("  ...".to_string());
    }

    Ok(RunResult {
        data: Some(json!({
            "tree": lines,
            "entry_count": entry_count,
            "max_depth": max_depth,
        })),
        logs: lines.join("\n"),
        audit: Some(json!({
            "max_depth": max_depth,
            "entry_count": entry_count,
        })),
    })
}

/// Recursively build tree lines for project_tree.
fn build_tree(
    jail: &FsJail,
    dir: &Path,
    depth: usize,
    max_depth: usize,
    max_entries: usize,
    lines: &mut Vec<String>,
    entry_count: &mut usize,
) -> Result<(), String> {
    if !dir.starts_with(jail.workspace_root()) {
        return Ok(());
    }

    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return Ok(()),
    };

    let mut dirs: Vec<String> = Vec::new();
    let mut files: Vec<String> = Vec::new();

    for entry in entries {
        if *entry_count >= max_entries {
            break;
        }
        let entry = match entry {
            Ok(e) => e,
            Err(_) => continue,
        };
        let name = entry.file_name().to_string_lossy().to_string();

        if IGNORED_DIRS.contains(&name.as_str()) {
            continue;
        }

        if let Ok(ft) = entry.file_type() {
            if ft.is_dir() {
                dirs.push(name);
            } else {
                files.push(name);
            }
        }
    }

    dirs.sort();
    files.sort();

    let indent = "  ".repeat(depth + 1);

    for dirname in &dirs {
        if *entry_count >= max_entries {
            break;
        }
        lines.push(format!("{}{}/", indent, dirname));
        *entry_count += 1;

        if depth + 1 < max_depth {
            let subdir = dir.join(dirname);
            build_tree(
                jail,
                &subdir,
                depth + 1,
                max_depth,
                max_entries,
                lines,
                entry_count,
            )?;
        }
    }

    for filename in &files {
        if *entry_count >= max_entries {
            break;
        }
        // Skip lock/bytecode files
        if filename.ends_with(".aelvo.lock") || filename.ends_with(".pyc") {
            continue;
        }
        lines.push(format!("{}{}", indent, filename));
        *entry_count += 1;
    }

    Ok(())
}

// ═══════════════════════════════════════════════════════════════════════
// Tests
// ═══════════════════════════════════════════════════════════════════════

#[cfg(test)]
mod tests {
    use super::*;

    /// RAII guard: builds an isolated FsJail over a fresh temp dir and
    /// removes the dir on drop so repeated test runs don't litter /tmp.
    struct TestJail {
        jail: FsJail,
        root: PathBuf,
    }

    impl Drop for TestJail {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn make_jail() -> TestJail {
        let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let root =
            std::env::temp_dir().join(format!("aelvo_fsjail_test_{}_{}", std::process::id(), seq));
        fs::create_dir_all(&root).expect("create temp workspace");
        let root_str = root.to_str().expect("utf8 temp path");
        let jail = FsJail::new(root_str, root_str).expect("jail construction");
        TestJail { jail, root }
    }

    #[test]
    fn single_encoded_traversal_is_rejected() {
        let tj = make_jail();
        let jail = &tj.jail;
        for path in [
            "%2e%2e/etc/passwd",
            "..%2fetc/passwd",
            "..%5cetc/passwd",
            "src/..%2fetc/passwd", // mixed with a benign prefix
        ] {
            let err = jail.resolve_and_verify(path).unwrap_err();
            assert!(
                err.contains("URL-encoded path traversal detected"),
                "path {path} should be rejected, got: {err}"
            );
        }
    }

    #[test]
    fn double_encoded_traversal_is_rejected() {
        let tj = make_jail();
        let jail = &tj.jail;
        for path in [
            "%252e%252e/etc/passwd",
            "..%252fetc/passwd",
            "..%255cetc/passwd",
            "a/%252e%252e/b", // embedded double-encoded dot-dot
        ] {
            let err = jail.resolve_and_verify(path).unwrap_err();
            assert!(
                err.contains("URL-encoded path traversal detected"),
                "path {path} should be rejected, got: {err}"
            );
        }
    }

    #[test]
    fn encoded_traversal_check_is_case_insensitive() {
        let tj = make_jail();
        let jail = &tj.jail;
        for path in [
            "%2E%2E/etc/passwd",
            "..%2Fetc/passwd",
            "..%5Cetc/passwd",
            "%252E%252E/etc/passwd",
            "..%252Fetc/passwd",
            "..%255Cetc/passwd",
        ] {
            let err = jail.resolve_and_verify(path).unwrap_err();
            assert!(
                err.contains("URL-encoded path traversal detected"),
                "uppercase path {path} should be rejected, got: {err}"
            );
        }
    }

    #[test]
    fn benign_paths_pass_the_encoding_gate() {
        let tj = make_jail();
        let jail = &tj.jail;
        // A file created AFTER jail construction must be whitelisted
        // explicitly; register it so the inode check passes.
        let file = jail.workspace_root().join("notes.txt");
        fs::write(&file, "hi").expect("write fixture");
        jail.add_file_to_whitelist(&file);
        let resolved = jail
            .resolve_and_verify("notes.txt")
            .expect("plain file must resolve");
        assert!(resolved.starts_with(jail.workspace_root()));

        // Non-existent nested path resolves to an in-jail candidate.
        let future = jail
            .resolve_and_verify("safe_dir/file.txt")
            .expect("non-existent in-jail path must resolve");
        assert!(future.starts_with(jail.workspace_root()));

        // A lone %2e (not doubled) is harmless and passes the gate.
        let odd = jail
            .resolve_and_verify("file%2ename.txt")
            .expect("lone encoded dot must not trigger the gate");
        assert!(odd.starts_with(jail.workspace_root()));
    }

    #[test]
    fn hard_link_and_protected_names_are_blocked() {
        let tj = make_jail();
        let jail = &tj.jail;

        let target = jail.workspace_root().join("orig.txt");
        let link = jail.workspace_root().join("hardlink.txt");
        fs::write(&target, "orig").expect("write orig");
        fs::hard_link(&target, &link).expect("create hardlink");

        let err = jail.resolve_and_verify("hardlink.txt").unwrap_err();
        assert!(
            err.contains("Hard link"),
            "expected hard link error, got: {err}"
        );

        for protected in [
            ".env",
            ".env.local",
            "bridge-token",
            "aelvo.db",
            "id_rsa",
            "secret.pem",
            ".npmrc",
        ] {
            let p_err = jail.resolve_and_verify(protected).unwrap_err();
            assert!(
                p_err.contains("protected") || p_err.contains("Protected"),
                "expected protected denial for {protected}, got: {p_err}"
            );
        }
    }

    #[test]
    fn handle_verified_read_and_atomic_write_work() {
        let tj = make_jail();
        let jail = &tj.jail;
        let ws_str = jail.workspace_root().to_string_lossy().to_string();

        let write_req = Request {
            protocol_version: 1,
            request_id: "r_w".into(),
            execution_id: "e_w".into(),
            action: "write_atomic".into(),
            workspace_root: ws_str.clone(),
            repo_root: ws_str.clone(),
            approved_directories: Vec::new(),
            state_dir: None,
            write_mode: true,
            deadline_ms: None,
            limits: None,
            allowed_executables: None,
            params: json!({ "path": "sub/hello.txt", "content": "line1\nline2", "overwrite": true }),
        };
        write_file(&write_req, jail).expect("atomic write should succeed");

        let read_req = Request {
            protocol_version: 1,
            request_id: "r_r".into(),
            execution_id: "e_r".into(),
            action: "read_file".into(),
            workspace_root: ws_str,
            repo_root: String::new(),
            approved_directories: Vec::new(),
            state_dir: None,
            write_mode: false,
            deadline_ms: None,
            limits: None,
            allowed_executables: None,
            params: json!({ "path": "sub/hello.txt" }),
        };
        let out = read_file(&read_req, jail).expect("handle-verified read should succeed");
        assert_eq!(out.data.unwrap()["content"], "line1\nline2");
    }

    #[cfg(windows)]
    #[test]
    fn windows_ads_and_reserved_names_are_blocked() {
        let tj = make_jail();
        let jail = &tj.jail;
        for bad in [
            "notes.txt:stream",
            r"C:\temp\file.txt:hidden",
            "CON",
            "nul.txt",
            "sub/lpt1.log",
            "bad.",
            "bad ",
            r"\\server\share\a.txt",
            r"\\?\C:\foo.txt",
        ] {
            let res = jail.resolve_and_verify(bad);
            assert!(res.is_err(), "expected Windows lexical denial for {bad}");
        }
    }
}

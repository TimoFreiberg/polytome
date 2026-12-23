//! Safe `jj diff --git` execution and deterministic unified-diff parsing.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use pt_bridge::{
    DiffFileStatus, DiffLineKind, JjDiffDocument, JjDiffFile, JjDiffHunk, JjDiffLine, JjDiffSide,
    JjDiffSpec, JjFileLinesResponse,
};

/// Maximum number of lines returned by a single `jj_file_lines` request.
pub const MAX_JJ_FILE_LINES_PER_REQUEST: u32 = 200;

/// Maximum diff stdout size (4 MiB) before returning `FleetError::DiffTooLarge`.
pub const MAX_DIFF_BYTES: usize = 4 * 1024 * 1024;
const MAX_DIFF_STDERR_BYTES: usize = 256 * 1024;

/// Git's well-known empty tree SHA-1, used when JJ's virtual root commit (`0000...`) is the diff base.
const GIT_EMPTY_TREE_OID: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const MAX_TEMP_DIFF_DIR_ATTEMPTS: usize = 64;

static TEMP_DIFF_COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDiffDir(PathBuf);

impl TempDiffDir {
    fn new() -> Result<Self, FleetError> {
        let base = std::env::temp_dir();
        let pid = std::process::id();
        Self::create_in(&base, || {
            let n = TEMP_DIFF_COUNTER.fetch_add(1, Ordering::Relaxed);
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            format!(
                "pt-jj-ro-diff-{pid}-{n}-{nanos}-{}",
                uuid::Uuid::new_v4().simple()
            )
        })
    }

    fn create_in<F>(base: &Path, mut next_name: F) -> Result<Self, FleetError>
    where
        F: FnMut() -> String,
    {
        let mut builder = std::fs::DirBuilder::new();
        builder.recursive(false);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }

        for _ in 0..MAX_TEMP_DIFF_DIR_ATTEMPTS {
            let candidate = base.join(next_name());
            match builder.create(&candidate) {
                Ok(()) => return Ok(Self(candidate)),
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(err) => {
                    return Err(FleetError::Spawn(format!(
                        "create temp diff dir {}: {err}",
                        candidate.display()
                    )));
                }
            }
        }

        Err(FleetError::Spawn(format!(
            "create temp diff dir: failed after {MAX_TEMP_DIFF_DIR_ATTEMPTS} collisions in {}",
            base.display()
        )))
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDiffDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

use crate::env::{apply_augmented_path, resolve_executable, REMOTE_PATH_EXPORT_PREFIX};
use crate::error::FleetError;
use crate::ssh::SshRunner;

pub(crate) fn shell_quote(value: &str) -> String {
    if value.is_empty() {
        return "''".to_string();
    }
    let mut quoted = String::with_capacity(value.len() + 2);
    quoted.push('\'');
    for ch in value.chars() {
        if ch == '\'' {
            quoted.push_str("'\\''");
        } else {
            quoted.push(ch);
        }
    }
    quoted.push('\'');
    quoted
}

fn validate_operand(value: &str, label: &str) -> Result<String, FleetError> {
    if value.is_empty() {
        return Err(FleetError::InvalidArgument(format!(
            "{label} must not be empty"
        )));
    }
    if value.contains('\0') {
        return Err(FleetError::InvalidArgument(format!(
            "{label} must not contain NUL bytes"
        )));
    }
    if value.starts_with('-') {
        return Err(FleetError::InvalidArgument(format!(
            "{label} must not start with '-'"
        )));
    }
    Ok(value.to_string())
}

/// Validate a single `.workspaces/<name>` path component.
pub fn validate_workspace_name(name: &str) -> Result<String, FleetError> {
    if name.is_empty() {
        return Err(FleetError::InvalidArgument(
            "workspace name must not be empty".to_string(),
        ));
    }
    if name.contains('\0') || name.contains('\n') || name.contains('\r') {
        return Err(FleetError::InvalidArgument(
            "workspace name contains control bytes".to_string(),
        ));
    }
    if name.starts_with('-') {
        return Err(FleetError::InvalidArgument(
            "workspace name must not start with '-'".to_string(),
        ));
    }
    if name == "." || name == ".." || name.contains('/') || name.contains('\\') {
        return Err(FleetError::InvalidArgument(format!(
            "invalid workspace name: {name}"
        )));
    }
    let mut components = Path::new(name).components();
    match (components.next(), components.next()) {
        (Some(std::path::Component::Normal(_)), None) => Ok(name.to_string()),
        _ => Err(FleetError::InvalidArgument(format!(
            "invalid workspace name: {name}"
        ))),
    }
}

/// Resolve the local repository directory for `jj -R`, optionally scoped to `.workspaces/<name>`.
pub fn resolve_local_jj_workspace(
    repo_cwd: impl AsRef<Path>,
    workspace: Option<&str>,
) -> Result<PathBuf, FleetError> {
    let repo_root = repo_cwd.as_ref();
    let Some(name) = workspace else {
        return Ok(repo_root.to_path_buf());
    };
    let valid_name = validate_workspace_name(name)?;
    let canonical_repo = std::fs::canonicalize(repo_root).map_err(|_| {
        FleetError::InvalidArgument("repository root does not exist".to_string())
    })?;
    let workspaces_root = repo_root.join(".workspaces");
    let canonical_root = std::fs::canonicalize(&workspaces_root).map_err(|_| {
        FleetError::InvalidArgument(format!("workspace '.workspaces/{valid_name}' does not exist"))
    })?;
    if !canonical_root.starts_with(&canonical_repo) || canonical_root == canonical_repo {
        return Err(FleetError::InvalidArgument(format!(
            "workspace '.workspaces/{valid_name}' escapes repository root"
        )));
    }
    let candidate = canonical_root.join(&valid_name);
    let canonical_candidate = std::fs::canonicalize(&candidate).map_err(|_| {
        FleetError::InvalidArgument(format!("workspace '.workspaces/{valid_name}' does not exist"))
    })?;
    if !canonical_candidate.starts_with(&canonical_root) || canonical_candidate == canonical_root {
        return Err(FleetError::InvalidArgument(format!(
            "workspace '.workspaces/{valid_name}' escapes repository .workspaces directory"
        )));
    }
    if !canonical_candidate.is_dir() {
        return Err(FleetError::InvalidArgument(format!(
            "workspace '.workspaces/{valid_name}' is not a directory"
        )));
    }
    Ok(canonical_candidate)
}

/// Build a remote POSIX shell command that runs `jj --no-pager --ignore-working-copy` with
/// symlink containment enforced on the remote host when `workspace` is `Some`.
pub fn build_remote_jj_command(
    repo_cwd: &str,
    workspace: Option<&str>,
    jj_subcommand_args: &[String],
) -> Result<String, FleetError> {
    let repo = validate_operand(repo_cwd, "repository path")?;
    let mut command = String::from(REMOTE_PATH_EXPORT_PREFIX);
    if let Some(ws) = workspace {
        let valid_ws = validate_workspace_name(ws)?;
        let repo_q = shell_quote(&repo);
        let ws_q = shell_quote(&valid_ws);
        let missing_msg = shell_quote(&format!("workspace '.workspaces/{valid_ws}' does not exist"));
        let escape_repo_msg =
            shell_quote(&format!("workspace '.workspaces/{valid_ws}' escapes repository root"));
        let escape_ws_msg = shell_quote(&format!(
            "workspace '.workspaces/{valid_ws}' escapes repository .workspaces directory"
        ));
        command.push_str(&format!(
            "repo_root=$(cd -P -- {repo_q} && pwd -P) || {{ echo 'repository root does not exist' >&2; exit 1; }}; \
             ws_root=$(cd -P -- \"$repo_root/.workspaces\" && pwd -P) || {{ echo {missing_msg} >&2; exit 1; }}; \
             case \"$ws_root\" in \"$repo_root\"/*) ;; *) echo {escape_repo_msg} >&2; exit 1 ;; esac; \
             ws_dir=$(cd -P -- \"$ws_root/\"{ws_q} && pwd -P) || {{ echo {missing_msg} >&2; exit 1; }}; \
             case \"$ws_dir\" in \"$ws_root\"/*) ;; *) echo {escape_ws_msg} >&2; exit 1 ;; esac; \
             jj '--no-pager' '--ignore-working-copy' '-R' \"$ws_dir\""
        ));
    } else {
        command.push_str("jj '--no-pager' '--ignore-working-copy' '-R' ");
        command.push_str(&shell_quote(&repo));
    }
    for arg in jj_subcommand_args {
        command.push(' ');
        command.push_str(&shell_quote(arg));
    }
    Ok(command)
}

/// Resolve a remote repository directory for `jj -R`, optionally scoped to `.workspaces/<name>`.
pub fn resolve_remote_jj_workspace(
    repo_cwd: &str,
    workspace: Option<&str>,
) -> Result<String, FleetError> {
    let base = validate_operand(repo_cwd, "repository path")?;
    let Some(name) = workspace else {
        return Ok(base);
    };
    let valid_name = validate_workspace_name(name)?;
    let trimmed = base.trim_end_matches('/');
    if trimmed.is_empty() {
        Ok(format!("/.workspaces/{valid_name}"))
    } else {
        Ok(format!("{trimmed}/.workspaces/{valid_name}"))
    }
}

fn spec_label(spec: &JjDiffSpec) -> String {
    match spec {
        JjDiffSpec::WorkingCopy => "working copy (@)".to_string(),
        JjDiffSpec::Revision { rev } => rev.clone(),
        JjDiffSpec::Range { from, to } => format!("{from}..{to}"),
    }
}

fn spec_references_working_copy(spec: &JjDiffSpec) -> bool {
    match spec {
        JjDiffSpec::WorkingCopy => true,
        JjDiffSpec::Revision { rev } => rev.trim() == "@",
        JjDiffSpec::Range { from, to } => from.trim() == "@" || to.trim() == "@",
    }
}

fn snapshot_spec_label(spec: &JjDiffSpec) -> String {
    let base = spec_label(spec);
    if spec_references_working_copy(spec) {
        format!("{base} · last JJ snapshot")
    } else {
        base
    }
}

fn build_diff_subcommand_args(
    spec: &JjDiffSpec,
    paths: Option<&[String]>,
) -> Result<Vec<String>, FleetError> {
    let mut args = vec!["diff".to_string(), "--git".to_string()];
    match spec {
        JjDiffSpec::WorkingCopy => {
            args.push("-r".to_string());
            args.push("@".to_string());
        }
        JjDiffSpec::Revision { rev } => {
            args.push("-r".to_string());
            args.push(validate_operand(rev, "revision")?);
        }
        JjDiffSpec::Range { from, to } => {
            args.push("--from".to_string());
            args.push(validate_operand(from, "range start revision")?);
            args.push("--to".to_string());
            args.push(validate_operand(to, "range end revision")?);
        }
    }
    if let Some(paths) = paths {
        if !paths.is_empty() {
            args.push("--".to_string());
            for path in paths {
                args.push(validate_operand(path, "path")?);
            }
        }
    }
    Ok(args)
}

fn build_diff_args(
    repo_cwd: &str,
    spec: &JjDiffSpec,
    paths: Option<&[String]>,
) -> Result<Vec<String>, FleetError> {
    let repo = validate_operand(repo_cwd, "repository path")?;
    let mut args = vec![
        "--no-pager".to_string(),
        "--ignore-working-copy".to_string(),
        "-R".to_string(),
        repo,
    ];
    args.extend(build_diff_subcommand_args(spec, paths)?);
    Ok(args)
}

fn decode_git_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        let inner = &trimmed[1..trimmed.len() - 1];
        let mut out = Vec::with_capacity(inner.len());
        let mut chars = inner.chars().peekable();
        let mut utf8_buf = [0u8; 4];
        while let Some(ch) = chars.next() {
            if ch != '\\' {
                out.extend_from_slice(ch.encode_utf8(&mut utf8_buf).as_bytes());
                continue;
            }
            match chars.next() {
                Some('n') => out.push(b'\n'),
                Some('t') => out.push(b'\t'),
                Some('r') => out.push(b'\r'),
                Some('\\') => out.push(b'\\'),
                Some('"') => out.push(b'"'),
                Some('a') => out.push(0x07),
                Some('b') => out.push(0x08),
                Some('f') => out.push(0x0c),
                Some('v') => out.push(0x0b),
                Some(first @ '0'..='7') => {
                    let mut digits = String::new();
                    digits.push(first);
                    for _ in 0..2 {
                        if let Some(next @ '0'..='7') = chars.peek().copied() {
                            digits.push(next);
                            chars.next();
                        } else {
                            break;
                        }
                    }
                    if let Ok(byte) = u8::from_str_radix(&digits, 8) {
                        out.push(byte);
                    }
                }
                Some(other) => {
                    out.extend_from_slice(other.encode_utf8(&mut utf8_buf).as_bytes());
                }
                None => break,
            }
        }
        String::from_utf8_lossy(&out).into_owned()
    } else {
        trimmed.to_string()
    }
}

fn split_git_paths(rest: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut escaping = false;
    let mut started = false;
    for ch in rest.chars() {
        if !started && ch.is_whitespace() {
            continue;
        }
        started = true;
        if in_quotes {
            current.push(ch);
            if escaping {
                escaping = false;
            } else if ch == '\\' {
                escaping = true;
            } else if ch == '"' {
                in_quotes = false;
            }
            continue;
        }
        if ch == '"' {
            in_quotes = true;
            current.push(ch);
            continue;
        }
        if ch.is_whitespace() {
            if !current.is_empty() {
                tokens.push(current.clone());
                current.clear();
                started = false;
            }
            continue;
        }
        current.push(ch);
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

fn strip_a_prefix(path: &str) -> String {
    path.strip_prefix("a/").unwrap_or(path).to_string()
}

fn strip_b_prefix(path: &str) -> String {
    path.strip_prefix("b/").unwrap_or(path).to_string()
}

fn parse_hunk_header(line: &str) -> Option<(u32, u32)> {
    let rest = line.strip_prefix("@@ ")?;
    let mut parts = rest.split(' ');
    let old_part = parts.next()?;
    let new_part = parts.next()?;
    let old = old_part.strip_prefix('-')?;
    let new = new_part.strip_prefix('+')?;
    let old_start = old.split(',').next()?.parse::<u32>().ok()?;
    let new_start = new.split(',').next()?.parse::<u32>().ok()?;
    Some((old_start, new_start))
}

#[derive(Default)]
struct FileBuilder {
    path: String,
    old_path: Option<String>,
    status: Option<DiffFileStatus>,
    additions: u32,
    deletions: u32,
    is_binary: bool,
    hunks: Vec<JjDiffHunk>,
}

struct HunkBuilder {
    header: String,
    lines: Vec<JjDiffLine>,
    old_line: u32,
    new_line: u32,
}

fn flush_hunk(file: &mut FileBuilder, hunk: &mut Option<HunkBuilder>) {
    if let Some(hunk) = hunk.take() {
        file.hunks.push(JjDiffHunk {
            header: hunk.header,
            lines: hunk.lines,
        });
    }
}

fn flush_file(
    files: &mut Vec<JjDiffFile>,
    file: &mut Option<FileBuilder>,
    hunk: &mut Option<HunkBuilder>,
) {
    if let Some(mut builder) = file.take() {
        flush_hunk(&mut builder, hunk);
        let status = builder.status.unwrap_or(DiffFileStatus::Modified);
        files.push(JjDiffFile {
            path: builder.path,
            old_path: builder.old_path,
            status,
            additions: builder.additions,
            deletions: builder.deletions,
            is_binary: builder.is_binary,
            hunks: builder.hunks,
        });
    }
}

/// Parse a `git diff --git` style unified diff into the bridge diff document shape.
pub fn parse_git_unified_diff(spec_label: impl Into<String>, raw_diff: &str) -> JjDiffDocument {
    let mut files: Vec<JjDiffFile> = Vec::new();
    let mut current_file: Option<FileBuilder> = None;
    let mut current_hunk: Option<HunkBuilder> = None;

    for raw_line in raw_diff.lines() {
        let line = raw_line.trim_end_matches('\r');
        if let Some(rest) = line.strip_prefix("diff --git ") {
            if let Some(file) = current_file.as_mut() {
                flush_hunk(file, &mut current_hunk);
            }
            flush_file(&mut files, &mut current_file, &mut current_hunk);
            let tokens = split_git_paths(rest);
            let mut path = String::new();
            let mut old_path = None;
            if tokens.len() >= 2 {
                let raw_a = decode_git_path(&tokens[0]);
                let raw_b = decode_git_path(&tokens[1]);
                let a_path = strip_a_prefix(&raw_a);
                let b_path = strip_b_prefix(&raw_b);
                path = b_path.clone();
                if a_path != b_path {
                    old_path = Some(a_path);
                }
            } else if let Some(token) = tokens.first() {
                path = strip_b_prefix(&decode_git_path(token));
            }
            let status = if old_path.is_some() {
                Some(DiffFileStatus::Renamed)
            } else {
                None
            };
            current_file = Some(FileBuilder {
                path,
                old_path,
                status,
                ..FileBuilder::default()
            });
            continue;
        }
        let Some(file) = current_file.as_mut() else {
            continue;
        };
        if let Some(hunk) = current_hunk.as_mut() {
            if line.starts_with("@@") {
                if let Some((old_start, new_start)) = parse_hunk_header(line) {
                    flush_hunk(file, &mut current_hunk);
                    current_hunk = Some(HunkBuilder {
                        header: line.to_string(),
                        lines: Vec::new(),
                        old_line: old_start,
                        new_line: new_start,
                    });
                    continue;
                }
            }
            if line.starts_with('\\') || line.is_empty() {
                continue;
            }
            let mut chars = line.chars();
            let Some(prefix) = chars.next() else {
                continue;
            };
            let text = chars.as_str().to_string();
            match prefix {
                ' ' => {
                    hunk.lines.push(JjDiffLine {
                        kind: DiffLineKind::Context,
                        old_line: Some(hunk.old_line),
                        new_line: Some(hunk.new_line),
                        text,
                    });
                    hunk.old_line += 1;
                    hunk.new_line += 1;
                }
                '+' => {
                    hunk.lines.push(JjDiffLine {
                        kind: DiffLineKind::Add,
                        old_line: None,
                        new_line: Some(hunk.new_line),
                        text,
                    });
                    hunk.new_line += 1;
                    file.additions += 1;
                }
                '-' => {
                    hunk.lines.push(JjDiffLine {
                        kind: DiffLineKind::Del,
                        old_line: Some(hunk.old_line),
                        new_line: None,
                        text,
                    });
                    hunk.old_line += 1;
                    file.deletions += 1;
                }
                _ => {}
            }
            continue;
        }

        if line.starts_with("@@") {
            if let Some((old_start, new_start)) = parse_hunk_header(line) {
                current_hunk = Some(HunkBuilder {
                    header: line.to_string(),
                    lines: Vec::new(),
                    old_line: old_start,
                    new_line: new_start,
                });
            }
        } else if line.starts_with("new file mode") {
            file.status = Some(DiffFileStatus::Added);
        } else if line.starts_with("deleted file mode") {
            file.status = Some(DiffFileStatus::Deleted);
        } else if let Some(old) = line.strip_prefix("rename from ") {
            file.old_path = Some(decode_git_path(old.trim()));
            file.status = Some(DiffFileStatus::Renamed);
        } else if let Some(new) = line.strip_prefix("rename to ") {
            file.path = decode_git_path(new.trim());
            file.status = Some(DiffFileStatus::Renamed);
        } else if let Some(old) = line.strip_prefix("copy from ") {
            file.old_path = Some(decode_git_path(old.trim()));
            file.status = Some(DiffFileStatus::Renamed);
        } else if let Some(new) = line.strip_prefix("copy to ") {
            file.path = decode_git_path(new.trim());
            file.status = Some(DiffFileStatus::Renamed);
        } else if (line.starts_with("Binary files ") && line.ends_with(" differ"))
            || line == "GIT binary patch"
        {
            file.is_binary = true;
        } else if let Some(path_part) = line.strip_prefix("--- ") {
            let path = decode_git_path(path_part.trim());
            if path == "/dev/null" {
                file.status.get_or_insert(DiffFileStatus::Added);
            }
        } else if let Some(path_part) = line.strip_prefix("+++ ") {
            let path = decode_git_path(path_part.trim());
            if path == "/dev/null" {
                file.status.get_or_insert(DiffFileStatus::Deleted);
            } else if !matches!(file.status, Some(DiffFileStatus::Renamed)) {
                let stripped = strip_b_prefix(&path);
                if !stripped.is_empty() {
                    file.path = stripped;
                }
            }
        }
    }
    if let Some(file) = current_file.as_mut() {
        flush_hunk(file, &mut current_hunk);
    }
    flush_file(&mut files, &mut current_file, &mut current_hunk);

    JjDiffDocument {
        spec_label: spec_label.into(),
        resolved_from_commit: None,
        resolved_to_commit: None,
        snapshot_only: false,
        files,
    }
}

enum WorkingCopyDiffMode {
    EmptySelf,
    ToWorkingCopy { from_rev: String },
    FromWorkingCopy { to_rev: String },
}

fn working_copy_diff_mode(spec: &JjDiffSpec) -> Option<WorkingCopyDiffMode> {
    match spec {
        JjDiffSpec::WorkingCopy => Some(WorkingCopyDiffMode::ToWorkingCopy {
            from_rev: "@-".to_string(),
        }),
        JjDiffSpec::Revision { rev } if rev.trim() == "@" => {
            Some(WorkingCopyDiffMode::ToWorkingCopy {
                from_rev: "@-".to_string(),
            })
        }
        JjDiffSpec::Range { from, to } => {
            let from_is_wc = from.trim() == "@";
            let to_is_wc = to.trim() == "@";
            match (from_is_wc, to_is_wc) {
                (true, true) => Some(WorkingCopyDiffMode::EmptySelf),
                (false, true) => Some(WorkingCopyDiffMode::ToWorkingCopy {
                    from_rev: from.clone(),
                }),
                (true, false) => Some(WorkingCopyDiffMode::FromWorkingCopy {
                    to_rev: to.clone(),
                }),
                (false, false) => None,
            }
        }
        _ => None,
    }
}

pub(crate) async fn run_command_stdout_bounded(
    command: &mut tokio::process::Command,
    label: &str,
    max_stdout_bytes: usize,
) -> Result<std::process::Output, FleetError> {
    use std::process::Stdio;
    use tokio::io::AsyncReadExt;

    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = command
        .spawn()
        .map_err(|error| FleetError::Spawn(format!("{label}: {error}")))?;
    let mut stdout_pipe = child
        .stdout
        .take()
        .ok_or_else(|| FleetError::Spawn(format!("{label}: stdout pipe unavailable")))?;
    let mut stderr_pipe = child
        .stderr
        .take()
        .ok_or_else(|| FleetError::Spawn(format!("{label}: stderr pipe unavailable")))?;

    let stderr_task = tokio::spawn(async move {
        let mut stderr = Vec::new();
        let mut chunk = [0u8; 8192];
        loop {
            match stderr_pipe.read(&mut chunk).await {
                Ok(0) => break,
                Ok(n) => {
                    if stderr.len() < MAX_DIFF_STDERR_BYTES {
                        let remaining = MAX_DIFF_STDERR_BYTES - stderr.len();
                        stderr.extend_from_slice(&chunk[..n.min(remaining)]);
                    }
                }
                Err(_) => break,
            }
        }
        stderr
    });

    let mut stdout = Vec::new();
    let mut chunk = [0u8; 32 * 1024];
    let mut total_read: usize = 0;
    let mut exceeded = false;
    loop {
        match stdout_pipe.read(&mut chunk).await {
            Ok(0) => break,
            Ok(n) => {
                total_read = total_read.saturating_add(n);
                if total_read > max_stdout_bytes {
                    exceeded = true;
                    break;
                }
                stdout.extend_from_slice(&chunk[..n]);
            }
            Err(err) => {
                stderr_task.abort();
                let _ = child.kill().await;
                let _ = child.wait().await;
                return Err(FleetError::Io(err));
            }
        }
    }

    if exceeded {
        drop(stdout_pipe);
        let _ = child.kill().await;
        let _ = child.wait().await;
        stderr_task.abort();
        return Err(FleetError::DiffTooLarge {
            bytes: total_read,
            limit_bytes: max_stdout_bytes,
        });
    }

    let status = child.wait().await.map_err(FleetError::Io)?;
    let stderr = stderr_task.await.unwrap_or_default();
    Ok(std::process::Output {
        status,
        stdout,
        stderr,
    })
}

async fn run_jj_ro(repo_path: &Path, args: &[String]) -> Result<std::process::Output, FleetError> {
    let jj_bin = resolve_executable(Path::new("jj"), "jj");
    let mut command = tokio::process::Command::new(&jj_bin);
    apply_augmented_path(&mut command);
    command
        .args(args)
        .current_dir(repo_path)
        .output()
        .await
        .map_err(|error| FleetError::Spawn(format!("jj: {error}")))
}

async fn run_jj_ro_bounded(
    repo_path: &Path,
    args: &[String],
    max_stdout_bytes: usize,
) -> Result<std::process::Output, FleetError> {
    let jj_bin = resolve_executable(Path::new("jj"), "jj");
    let mut command = tokio::process::Command::new(&jj_bin);
    apply_augmented_path(&mut command);
    command.args(args).current_dir(repo_path);
    run_command_stdout_bounded(&mut command, "jj", max_stdout_bytes).await
}

fn git_command_failed(args: &[&str], out: &std::process::Output) -> FleetError {
    FleetError::CommandFailed {
        command: format!("git {}", args.join(" ")),
        status: out.status.code(),
        stderr: String::from_utf8_lossy(&out.stderr).trim().to_string(),
    }
}

async fn resolve_effective_excludes_file(
    git_bin: &Path,
    repo_path: &Path,
    real_git_dir: &Path,
) -> Option<PathBuf> {
    let mut cmd = tokio::process::Command::new(git_bin);
    apply_augmented_path(&mut cmd);
    let configured = cmd
        .arg("--git-dir")
        .arg(real_git_dir)
        .args(["config", "--path", "--get", "core.excludesFile"])
        .current_dir(repo_path)
        .output()
        .await
        .ok()
        .filter(|out| out.status.success())
        .map(|out| {
            String::from_utf8_lossy(&out.stdout)
                .trim_end_matches(['\r', '\n'])
                .to_string()
        })
        .filter(|s| !s.is_empty());

    let candidate = if let Some(path_str) = configured {
        let path = PathBuf::from(path_str);
        if path.is_relative() {
            repo_path.join(path)
        } else {
            path
        }
    } else {
        std::env::var_os("XDG_CONFIG_HOME")
            .filter(|v| !v.is_empty())
            .map(|xdg| PathBuf::from(xdg).join("git").join("ignore"))
            .or_else(|| {
                std::env::var_os("HOME")
                    .filter(|v| !v.is_empty())
                    .map(|home| PathBuf::from(home).join(".config").join("git").join("ignore"))
            })?
    };

    if candidate.is_file() && std::fs::File::open(&candidate).is_ok() {
        Some(candidate)
    } else {
        None
    }
}

async fn is_full_sparse_working_copy(repo_path: &Path, repo_str: &str) -> Result<bool, FleetError> {
    let sparse_args = vec![
        "--no-pager".to_string(),
        "--ignore-working-copy".to_string(),
        "-R".to_string(),
        repo_str.to_string(),
        "sparse".to_string(),
        "list".to_string(),
    ];
    let sparse_out = run_jj_ro(repo_path, &sparse_args).await?;
    if !sparse_out.status.success() {
        return Ok(false);
    }
    let stdout = std::str::from_utf8(&sparse_out.stdout).unwrap_or("");
    Ok(stdout == ".\n" || stdout == ".\r\n" || stdout == ".")
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
async fn run_isolated_working_copy_git_diff_with_bin(
    git_bin: &Path,
    repo_path: &Path,
    real_git_dir: &Path,
    base_oid: &str,
    wc_snapshot_oid: &str,
    reverse: bool,
    paths: Option<&[String]>,
) -> Result<String, FleetError> {
    run_isolated_working_copy_git_diff_with_limit(
        git_bin,
        repo_path,
        real_git_dir,
        base_oid,
        wc_snapshot_oid,
        reverse,
        paths,
        MAX_DIFF_BYTES,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn run_isolated_working_copy_git_diff_with_limit(
    git_bin: &Path,
    repo_path: &Path,
    real_git_dir: &Path,
    base_oid: &str,
    wc_snapshot_oid: &str,
    reverse: bool,
    paths: Option<&[String]>,
    max_diff_bytes: usize,
) -> Result<String, FleetError> {
    // Diff `base_oid` against the live working tree (seeded from `wc_snapshot_oid`, i.e. `@`,
    // NOT `base_oid`) using a fully isolated temp GIT_DIR (empty config, alternates pointing
    // read-only at real objects, info/attributes disabling filters/diff drivers/textconv) so
    // neither `.jj`, `.git`, repo `.git/config`, hooks, nor clean/smudge/diff filters can ever
    // execute or be mutated, and ignored files removed since `base_oid` are never re-tracked.
    let temp = TempDiffDir::new()?;
    let temp_git_dir = temp.path().join("gitdir");
    let temp_objects_info = temp_git_dir.join("objects").join("info");
    let temp_info = temp_git_dir.join("info");
    let temp_refs = temp_git_dir.join("refs");
    let tmp_index = temp.path().join("index");
    std::fs::create_dir_all(&temp_objects_info)
        .map_err(|err| FleetError::Spawn(format!("create temp git objects/info dir: {err}")))?;
    std::fs::create_dir_all(&temp_info)
        .map_err(|err| FleetError::Spawn(format!("create temp git info dir: {err}")))?;
    std::fs::create_dir_all(&temp_refs)
        .map_err(|err| FleetError::Spawn(format!("create temp git refs dir: {err}")))?;

    std::fs::write(temp_git_dir.join("HEAD"), "ref: refs/heads/main\n")
        .map_err(|err| FleetError::Spawn(format!("write temp git HEAD: {err}")))?;
    std::fs::write(
        temp_git_dir.join("config"),
        "[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\thooksPath = /dev/null\n\tfsmonitor = false\n",
    )
    .map_err(|err| FleetError::Spawn(format!("write temp git config: {err}")))?;

    let raw_alt_objects = real_git_dir.join("objects");
    let alt_objects = std::fs::canonicalize(&raw_alt_objects).unwrap_or(raw_alt_objects);
    std::fs::write(
        temp_objects_info.join("alternates"),
        format!("{}\n", alt_objects.display()),
    )
    .map_err(|err| FleetError::Spawn(format!("write temp git alternates: {err}")))?;

    let temp_attributes = temp_info.join("attributes");
    // `-filter` disables clean/smudge filters, `!diff` clears any custom diff driver without
    // marking text files binary (`-diff` would suppress textual hunks), and `-text` avoids EOL
    // rewriting.
    std::fs::write(&temp_attributes, "* -filter !diff -text\n")
        .map_err(|err| FleetError::Spawn(format!("write temp git attributes: {err}")))?;

    let temp_exclude = temp_info.join("exclude");
    let real_exclude = real_git_dir.join("info").join("exclude");
    if real_exclude.is_file() {
        let exclude_bytes = std::fs::read(&real_exclude)
            .map_err(|err| FleetError::Spawn(format!("read git info/exclude: {err}")))?;
        if !exclude_bytes.is_empty() {
            std::fs::write(&temp_exclude, &exclude_bytes)
                .map_err(|err| FleetError::Spawn(format!("write temp git info/exclude: {err}")))?;
        }
    }

    let excludes_config: Option<std::ffi::OsString> =
        resolve_effective_excludes_file(git_bin, repo_path, real_git_dir)
            .await
            .map(|path| {
                let mut val = std::ffi::OsString::from("core.excludesFile=");
                val.push(path.as_os_str());
                val
            });

    let mut attr_config = std::ffi::OsString::from("core.attributesFile=");
    attr_config.push(temp_attributes.as_os_str());
    let build_git_cmd = |git_args: &[&str]| {
        let mut cmd = tokio::process::Command::new(git_bin);
        apply_augmented_path(&mut cmd);
        cmd.arg("-c")
            .arg("core.hooksPath=/dev/null")
            .arg("-c")
            .arg("core.fsmonitor=false")
            .arg("-c")
            .arg("core.quotePath=false")
            .arg("-c")
            .arg(&attr_config);
        if let Some(excludes) = excludes_config.as_ref() {
            cmd.arg("-c").arg(excludes);
        }
        cmd.args(git_args)
            .env("GIT_DIR", &temp_git_dir)
            .env("GIT_WORK_TREE", repo_path)
            .env("GIT_INDEX_FILE", &tmp_index)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .current_dir(repo_path);
        cmd
    };
    let run_git = |git_args: &[&str]| {
        let mut cmd = build_git_cmd(git_args);
        async move { cmd.output().await }
    };

    // Discover nested JJ workspaces so `git add -A` excludes them via `:(top,literal,exclude)`
    // pathspecs (which override `.gitignore` negations such as `!nested-ws/empty/`).
    // Only skip descending into `node_modules`/`target` when already ignored by Git so ignored
    // build trees stay fast while unignored `target/<ws>` workspaces are still discovered.
    let mut nested_workspaces = Vec::new();
    let mut stack = vec![String::new()];
    while let Some(rel_prefix) = stack.pop() {
        let dir = if rel_prefix.is_empty() {
            repo_path.to_path_buf()
        } else {
            repo_path.join(&rel_prefix)
        };
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            // `DirEntry::file_type` does not follow symlinks, so this skips files and symlinks.
            if !file_type.is_dir() {
                continue;
            }
            let os_name = entry.file_name();
            let Some(name) = os_name.to_str() else {
                continue;
            };
            if matches!(name, ".jj" | ".git") {
                continue;
            }
            let child_rel = if rel_prefix.is_empty() {
                name.to_string()
            } else {
                format!("{rel_prefix}/{name}")
            };
            if std::fs::symlink_metadata(entry.path().join(".jj")).is_ok() {
                nested_workspaces.push(child_rel);
                continue;
            }
            if matches!(name, "node_modules" | "target") {
                let ignored = run_git(&["check-ignore", "-q", "--", &child_rel])
                    .await
                    .map(|out| out.status.success())
                    .unwrap_or(false);
                if ignored {
                    continue;
                }
            }
            stack.push(child_rel);
        }
    }
    nested_workspaces.sort();

    // Seed the temp index from the current workspace snapshot (`@`), never from `base_oid`.
    let read_tree_args = ["read-tree", wc_snapshot_oid];
    let read_tree = run_git(&read_tree_args)
        .await
        .map_err(|err| FleetError::Spawn(format!("git: {err}")))?;
    if !read_tree.status.success() {
        return Err(git_command_failed(&read_tree_args, &read_tree));
    }

    // Stage live working-tree changes against `@` and materialize a temporary tree object
    // respecting current `.gitignore`, `.git/info/exclude`, and excluded nested JJ workspaces.
    // Only pass `:(top,literal,exclude)<path>` for paths not already ignored by Git, because
    // `git add` exits 1 if an explicit pathspec matches an ignored path.
    let mut exclude_specs = Vec::new();
    let jj_ignored = run_git(&["check-ignore", "-q", "--", ".jj"])
        .await
        .map(|out| out.status.success())
        .unwrap_or(false);
    if !jj_ignored {
        exclude_specs.push(":(top,literal,exclude).jj".to_string());
    }
    for rel in &nested_workspaces {
        let ignored = run_git(&["check-ignore", "-q", "--", rel])
            .await
            .map(|out| out.status.success())
            .unwrap_or(false);
        if !ignored {
            exclude_specs.push(format!(":(top,literal,exclude){rel}"));
        }
    }
    let mut add_args: Vec<&str> = vec!["add", "-A", "--", "."];
    for spec in &exclude_specs {
        add_args.push(spec.as_str());
    }
    let add_all = run_git(&add_args)
        .await
        .map_err(|err| FleetError::Spawn(format!("git: {err}")))?;
    if !add_all.status.success() {
        return Err(git_command_failed(&add_args, &add_all));
    }
    let write_tree_args = ["write-tree"];
    let write_tree = run_git(&write_tree_args)
        .await
        .map_err(|err| FleetError::Spawn(format!("git: {err}")))?;
    if !write_tree.status.success() {
        return Err(git_command_failed(&write_tree_args, &write_tree));
    }
    let wc_live_tree = String::from_utf8_lossy(&write_tree.stdout)
        .trim()
        .to_string();
    if wc_live_tree.is_empty() {
        return Err(FleetError::CommandFailed {
            command: "git write-tree".to_string(),
            status: write_tree.status.code(),
            stderr: "git write-tree produced empty tree OID".to_string(),
        });
    }

    let mut diff_args: Vec<&str> = vec!["diff", "--no-ext-diff", "--no-textconv", "-M"];
    if reverse {
        diff_args.push(wc_live_tree.as_str());
        diff_args.push(base_oid);
    } else {
        diff_args.push(base_oid);
        diff_args.push(wc_live_tree.as_str());
    }
    diff_args.push("--");
    if let Some(filter_paths) = paths.filter(|p| !p.is_empty()) {
        for p in filter_paths {
            diff_args.push(p.as_str());
        }
    } else {
        diff_args.push(".");
        diff_args.push(":(exclude).jj");
    }

    let mut diff_cmd = build_git_cmd(&diff_args);
    let diff_out = run_command_stdout_bounded(&mut diff_cmd, "git", max_diff_bytes).await?;
    if !diff_out.status.success() {
        return Err(git_command_failed(&diff_args, &diff_out));
    }
    let raw = String::from_utf8_lossy(&diff_out.stdout);
    Ok(normalize_git_hunk_headers(&raw))
}

async fn resolve_single_commit_tree_ish(
    repo_path: &Path,
    repo_str: &str,
    rev: &str,
) -> Result<Option<String>, FleetError> {
    let log_args = vec![
        "--no-pager".to_string(),
        "--ignore-working-copy".to_string(),
        "-R".to_string(),
        repo_str.to_string(),
        "log".to_string(),
        "--no-graph".to_string(),
        "-r".to_string(),
        rev.to_string(),
        "-T".to_string(),
        "commit_id ++ \"\\n\"".to_string(),
    ];
    let log_out = run_jj_ro(repo_path, &log_args).await?;
    if !log_out.status.success() {
        return Err(FleetError::CommandFailed {
            command: format!("jj {}", log_args.join(" ")),
            status: log_out.status.code(),
            stderr: String::from_utf8_lossy(&log_out.stderr).trim().to_string(),
        });
    }
    let commit_ids: Vec<&str> = std::str::from_utf8(&log_out.stdout)
        .unwrap_or("")
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    if commit_ids.len() != 1 {
        return Ok(None);
    }
    let raw_cid = commit_ids[0];
    if raw_cid.bytes().all(|b| b == b'0') {
        Ok(Some(GIT_EMPTY_TREE_OID.to_string()))
    } else {
        Ok(Some(raw_cid.to_string()))
    }
}

async fn try_readonly_working_copy_git_diff(
    repo_path: &Path,
    repo_str: &str,
    other_rev: &str,
    reverse: bool,
    paths: Option<&[String]>,
    max_diff_bytes: usize,
) -> Result<Option<String>, FleetError> {
    // 1. Resolve both the comparison endpoint (`other_rev`) and the current workspace
    //    snapshot (`@`) without snapshotting the working copy.
    //    Multi-parent merges or empty revsets return Ok(None) so `get_jj_diff` falls back
    //    to `jj --ignore-working-copy diff` (labeled explicitly as `last JJ snapshot`).
    let Some(base_oid) = resolve_single_commit_tree_ish(repo_path, repo_str, other_rev).await?
    else {
        return Ok(None);
    };
    let Some(wc_snapshot_oid) = resolve_single_commit_tree_ish(repo_path, repo_str, "@").await?
    else {
        return Ok(None);
    };

    // 2. If the JJ workspace has sparse checkout patterns active (anything other than `["."]`),
    //    files outside the sparse patterns are absent on disk and `git add -A` against the full
    //    `@` tree would falsely mark them deleted. Fall back cleanly to `last JJ snapshot`.
    if !is_full_sparse_working_copy(repo_path, repo_str).await? {
        return Ok(None);
    }

    // 3. Locate the backing Git object store (works for colocated, non-colocated, and JJ workspaces).
    //    If the repo genuinely has no Git backend, return Ok(None) so `get_jj_diff` falls back
    //    to `jj --ignore-working-copy diff` with an explicit `last JJ snapshot` label.
    let git_root_args = vec![
        "--no-pager".to_string(),
        "--ignore-working-copy".to_string(),
        "-R".to_string(),
        repo_str.to_string(),
        "git".to_string(),
        "root".to_string(),
    ];
    let git_root_out = run_jj_ro(repo_path, &git_root_args).await?;
    if !git_root_out.status.success() {
        return Ok(None);
    }
    let git_dir = String::from_utf8_lossy(&git_root_out.stdout)
        .trim()
        .to_string();
    if git_dir.is_empty() {
        return Ok(None);
    }

    // 3. Once a Git backend is confirmed, any staging/diff failure surfaces directly as an error
    //    rather than silently falling back to a stale JJ snapshot.
    let git_bin = resolve_executable(Path::new("git"), "git");
    let raw = run_isolated_working_copy_git_diff_with_limit(
        &git_bin,
        repo_path,
        Path::new(&git_dir),
        &base_oid,
        &wc_snapshot_oid,
        reverse,
        paths,
        max_diff_bytes,
    )
    .await?;
    Ok(Some(raw))
}

fn normalize_git_hunk_headers(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for line in raw.split_inclusive('\n') {
        if let Some(rest) = line.strip_prefix("@@ ") {
            if let Some(end_idx) = rest.find(" @@") {
                let range_part = &rest[..end_idx];
                let mut parts = range_part.split(' ');
                if let (Some(old), Some(new), None) = (parts.next(), parts.next(), parts.next()) {
                    if old.starts_with('-') && new.starts_with('+') {
                        out.push_str("@@ ");
                        out.push_str(old);
                        if !old.contains(',') {
                            out.push_str(",1");
                        }
                        out.push(' ');
                        out.push_str(new);
                        if !new.contains(',') {
                            out.push_str(",1");
                        }
                        out.push_str(&rest[end_idx..]);
                        continue;
                    }
                }
            }
        }
        out.push_str(line);
    }
    out
}

/// Run a read-only diff locally without mutating `.jj` (never snapshots the working copy).
pub async fn get_jj_diff(
    repo_cwd: impl AsRef<Path>,
    spec: &JjDiffSpec,
    paths: Option<&[String]>,
) -> Result<JjDiffDocument, FleetError> {
    get_jj_diff_with_limit(repo_cwd, spec, paths, MAX_DIFF_BYTES).await
}

async fn get_jj_diff_with_limit(
    repo_cwd: impl AsRef<Path>,
    spec: &JjDiffSpec,
    paths: Option<&[String]>,
    max_diff_bytes: usize,
) -> Result<JjDiffDocument, FleetError> {
    let repo_path = repo_cwd.as_ref();
    let repo_str = repo_path
        .to_str()
        .ok_or_else(|| FleetError::InvalidArgument("repository path is not UTF-8".to_string()))?;
    // Validate all operands up front (even when using the read-only working-tree git diff path).
    let args = build_diff_args(repo_str, spec, paths)?;
    match working_copy_diff_mode(spec) {
        Some(WorkingCopyDiffMode::EmptySelf) => {
            return Ok(parse_git_unified_diff(spec_label(spec), ""));
        }
        Some(WorkingCopyDiffMode::ToWorkingCopy { from_rev }) => {
            if let Some(raw_diff) = try_readonly_working_copy_git_diff(
                repo_path,
                repo_str,
                &from_rev,
                false,
                paths,
                max_diff_bytes,
            )
            .await?
            {
                return Ok(parse_git_unified_diff(spec_label(spec), &raw_diff));
            }
        }
        Some(WorkingCopyDiffMode::FromWorkingCopy { to_rev }) => {
            if let Some(raw_diff) = try_readonly_working_copy_git_diff(
                repo_path,
                repo_str,
                &to_rev,
                true,
                paths,
                max_diff_bytes,
            )
            .await?
            {
                return Ok(parse_git_unified_diff(spec_label(spec), &raw_diff));
            }
        }
        None => {}
    }
    let output = run_jj_ro_bounded(repo_path, &args, max_diff_bytes).await?;
    if !output.status.success() {
        return Err(FleetError::CommandFailed {
            command: format!("jj {}", args.join(" ")),
            status: output.status.code(),
            stderr: String::from_utf8_lossy(&output.stderr).trim().to_string(),
        });
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut doc = parse_git_unified_diff(snapshot_spec_label(spec), &stdout);
    doc.snapshot_only = spec_references_working_copy(spec);
    Ok(doc)
}

/// Run `jj --no-pager --ignore-working-copy -R <repo> diff --git` on a remote host through [`SshRunner`].
pub async fn get_jj_diff_remote(
    runner: &dyn SshRunner,
    alias: &str,
    repo_cwd: &str,
    workspace: Option<&str>,
    spec: &JjDiffSpec,
    paths: Option<&[String]>,
) -> Result<JjDiffDocument, FleetError> {
    get_jj_diff_remote_with_limit(
        runner,
        alias,
        repo_cwd,
        workspace,
        spec,
        paths,
        MAX_DIFF_BYTES,
    )
    .await
}

async fn get_jj_diff_remote_with_limit(
    runner: &dyn SshRunner,
    alias: &str,
    repo_cwd: &str,
    workspace: Option<&str>,
    spec: &JjDiffSpec,
    paths: Option<&[String]>,
    max_diff_bytes: usize,
) -> Result<JjDiffDocument, FleetError> {
    let sub_args = build_diff_subcommand_args(spec, paths)?;
    let command = build_remote_jj_command(repo_cwd, workspace, &sub_args)?;
    let output = runner
        .run_command_bounded(alias, &command, max_diff_bytes)
        .await?;
    if output.status != Some(0) {
        return Err(FleetError::CommandFailed {
            command: format!("ssh {alias} jj diff"),
            status: output.status,
            stderr: output.stderr.trim().to_string(),
        });
    }
    if output.stdout.len() > max_diff_bytes {
        return Err(FleetError::DiffTooLarge {
            bytes: output.stdout.len(),
            limit_bytes: max_diff_bytes,
        });
    }
    let mut doc = parse_git_unified_diff(snapshot_spec_label(spec), &output.stdout);
    doc.snapshot_only = spec_references_working_copy(spec);
    Ok(doc)
}

fn validate_repo_rel_path(path: &str) -> Result<String, FleetError> {
    let path = validate_operand(path, "file path")?;
    if path.starts_with('/') || path.starts_with('\\') {
        return Err(FleetError::InvalidArgument(
            "file path must be repository-relative".to_string(),
        ));
    }
    let mut has_normal = false;
    for component in Path::new(&path).components() {
        match component {
            std::path::Component::Normal(_) => has_normal = true,
            std::path::Component::ParentDir
            | std::path::Component::RootDir
            | std::path::Component::Prefix(_)
            | std::path::Component::CurDir => {
                return Err(FleetError::InvalidArgument(
                    "file path must not contain traversal or absolute components".to_string(),
                ));
            }
        }
    }
    if !has_normal {
        return Err(FleetError::InvalidArgument(
            "file path must not be empty".to_string(),
        ));
    }
    Ok(path)
}

fn resolve_file_show_rev(spec: &JjDiffSpec, side: JjDiffSide) -> Result<String, FleetError> {
    match (spec, side) {
        (JjDiffSpec::WorkingCopy, JjDiffSide::New) => Ok("@".to_string()),
        (JjDiffSpec::WorkingCopy, JjDiffSide::Old) => Ok("@-".to_string()),
        (JjDiffSpec::Revision { rev }, JjDiffSide::New) => {
            let valid = validate_operand(rev, "revision")?;
            if valid.trim() == "@" {
                Ok("@".to_string())
            } else {
                Ok(format!("heads({valid})"))
            }
        }
        (JjDiffSpec::Revision { rev }, JjDiffSide::Old) => {
            let valid = validate_operand(rev, "revision")?;
            Ok(format!("parents(roots({valid}))"))
        }
        (JjDiffSpec::Range { to, .. }, JjDiffSide::New) => {
            validate_operand(to, "range end revision")
        }
        (JjDiffSpec::Range { from, .. }, JjDiffSide::Old) => {
            validate_operand(from, "range start revision")
        }
    }
}

fn build_file_show_subcommand_args(
    spec: &JjDiffSpec,
    side: JjDiffSide,
    path: &str,
) -> Result<(Vec<String>, String, String), FleetError> {
    let rev = resolve_file_show_rev(spec, side)?;
    let rel_path = validate_repo_rel_path(path)?;
    let args = vec![
        "file".to_string(),
        "show".to_string(),
        "-r".to_string(),
        rev.clone(),
        "--".to_string(),
        rel_path.clone(),
    ];
    Ok((args, rel_path, rev))
}

fn build_file_show_args(
    repo_cwd: &str,
    spec: &JjDiffSpec,
    side: JjDiffSide,
    path: &str,
) -> Result<(Vec<String>, String, String), FleetError> {
    let repo = validate_operand(repo_cwd, "repository path")?;
    let (sub_args, rel_path, rev) = build_file_show_subcommand_args(spec, side, path)?;
    let mut args = vec![
        "--no-pager".to_string(),
        "--ignore-working-copy".to_string(),
        "-R".to_string(),
        repo,
    ];
    args.extend(sub_args);
    Ok((args, rel_path, rev))
}

fn slice_file_lines(
    path: String,
    content: &str,
    start_line: u32,
    end_line: u32,
) -> Result<JjFileLinesResponse, FleetError> {
    if start_line == 0 || end_line == 0 || end_line < start_line {
        return Err(FleetError::InvalidArgument(format!(
            "invalid line range {start_line}..={end_line}"
        )));
    }
    let all_lines: Vec<String> = content
        .lines()
        .map(|line| line.trim_end_matches('\r').to_string())
        .collect();
    let total_lines = u32::try_from(all_lines.len()).unwrap_or(u32::MAX);
    if total_lines == 0 || start_line > total_lines {
        return Ok(JjFileLinesResponse {
            path,
            start_line,
            end_line: start_line.saturating_sub(1),
            lines: Vec::new(),
            total_lines,
            truncated: false,
            has_more: false,
        });
    }
    let effective_end = start_line
        .saturating_add(MAX_JJ_FILE_LINES_PER_REQUEST - 1)
        .min(end_line);
    let clamped_end = effective_end.min(total_lines);
    let lines = all_lines[(start_line - 1) as usize..clamped_end as usize].to_vec();
    let truncated = effective_end < end_line && clamped_end < total_lines;
    let has_more = clamped_end < total_lines;
    Ok(JjFileLinesResponse {
        path,
        start_line,
        end_line: clamped_end,
        lines,
        total_lines,
        truncated,
        has_more,
    })
}

/// Read a bounded 1-based inclusive line slice of a file without mutating `.jj`.
pub async fn jj_file_lines(
    repo_cwd: impl AsRef<Path>,
    spec: &JjDiffSpec,
    side: JjDiffSide,
    path: &str,
    start_line: u32,
    end_line: u32,
    snapshot_only: bool,
) -> Result<JjFileLinesResponse, FleetError> {
    if start_line == 0 || end_line == 0 || end_line < start_line {
        return Err(FleetError::InvalidArgument(format!(
            "invalid line range {start_line}..={end_line}"
        )));
    }
    let repo_path = repo_cwd.as_ref();
    let repo_str = repo_path
        .to_str()
        .ok_or_else(|| FleetError::InvalidArgument("repository path is not UTF-8".to_string()))?;
    let (args, rel_path, rev) = build_file_show_args(repo_str, spec, side, path)?;
    if !snapshot_only && rev.trim() == "@" {
        let canonical_repo = std::fs::canonicalize(repo_path).map_err(|err| {
            FleetError::CommandFailed {
                command: format!("jj file show -r @ -- {rel_path}"),
                status: Some(1),
                stderr: format!("repository root does not exist: {err}"),
            }
        })?;
        let candidate = repo_path.join(&rel_path);
        let canonical_file =
            std::fs::canonicalize(&candidate).map_err(|err| FleetError::CommandFailed {
                command: format!("jj file show -r @ -- {rel_path}"),
                status: Some(1),
                stderr: format!("No such path: {rel_path} ({err})"),
            })?;
        if !canonical_file.starts_with(&canonical_repo) {
            return Err(FleetError::InvalidArgument(format!(
                "file path '{rel_path}' escapes repository root"
            )));
        }
        let bytes = tokio::fs::read(&canonical_file)
            .await
            .map_err(|err| FleetError::CommandFailed {
                command: format!("jj file show -r @ -- {rel_path}"),
                status: Some(1),
                stderr: err.to_string(),
            })?;
        let content = String::from_utf8_lossy(&bytes);
        return slice_file_lines(rel_path, &content, start_line, end_line);
    }
    let output = run_jj_ro(repo_path, &args).await?;
    if !output.status.success() {
        return Err(FleetError::CommandFailed {
            command: format!("jj {}", args.join(" ")),
            status: output.status.code(),
            stderr: String::from_utf8_lossy(&output.stderr).trim().to_string(),
        });
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    slice_file_lines(rel_path, &stdout, start_line, end_line)
}

/// Read a bounded 1-based inclusive line slice of a file on a remote host via [`SshRunner`].
#[allow(clippy::too_many_arguments)]
pub async fn jj_file_lines_remote(
    runner: &dyn SshRunner,
    alias: &str,
    repo_cwd: &str,
    workspace: Option<&str>,
    spec: &JjDiffSpec,
    side: JjDiffSide,
    path: &str,
    line_range: std::ops::RangeInclusive<u32>,
) -> Result<JjFileLinesResponse, FleetError> {
    let (start_line, end_line) = (*line_range.start(), *line_range.end());
    if start_line == 0 || end_line == 0 || end_line < start_line {
        return Err(FleetError::InvalidArgument(format!(
            "invalid line range {start_line}..={end_line}"
        )));
    }
    let (sub_args, rel_path, _rev) = build_file_show_subcommand_args(spec, side, path)?;
    let command = build_remote_jj_command(repo_cwd, workspace, &sub_args)?;
    let output = runner.run_command(alias, &command).await?;
    if output.status != Some(0) {
        return Err(FleetError::CommandFailed {
            command: format!("ssh {alias} jj file show"),
            status: output.status,
            stderr: output.stderr.trim().to_string(),
        });
    }
    slice_file_lines(rel_path, &output.stdout, start_line, end_line)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ssh::{BoxFuture, SshOutput, TunnelStream};

    struct StubSshRunner;

    impl SshRunner for StubSshRunner {
        fn run_command<'a>(
            &'a self,
            _alias: &'a str,
            _command: &'a str,
        ) -> BoxFuture<'a, Result<SshOutput, FleetError>> {
            Box::pin(async {
                Ok(SshOutput {
                    status: Some(0),
                    stdout: String::new(),
                    stderr: String::new(),
                })
            })
        }

        fn open_tunnel<'a>(
            &'a self,
            _alias: &'a str,
            _remote_port: u16,
        ) -> BoxFuture<'a, Result<Box<dyn TunnelStream>, FleetError>> {
            Box::pin(async { Err(FleetError::InvalidArgument("stub".to_string())) })
        }
    }

    #[tokio::test]
    async fn remote_diff_labels_working_copy_specs_as_last_jj_snapshot() {
        let runner = StubSshRunner;

        for spec in [
            JjDiffSpec::WorkingCopy,
            JjDiffSpec::Revision {
                rev: "@".to_string(),
            },
            JjDiffSpec::Range {
                from: "@-".to_string(),
                to: "@".to_string(),
            },
            JjDiffSpec::Range {
                from: "@".to_string(),
                to: "@-".to_string(),
            },
        ] {
            let doc = get_jj_diff_remote(&runner, "remote-box", "/srv/repo", None, &spec, None)
                .await
                .expect("remote working-copy diff");
            assert!(
                doc.spec_label.contains("last JJ snapshot"),
                "expected snapshot-only label for {spec:?}, got {:?}",
                doc.spec_label
            );
            assert!(
                doc.snapshot_only,
                "expected snapshot_only=true for remote working-copy spec {spec:?}"
            );
        }

        for (spec, expected) in [
            (
                JjDiffSpec::Range {
                    from: "@-".to_string(),
                    to: "@-".to_string(),
                },
                "@-..@-",
            ),
            (
                JjDiffSpec::Revision {
                    rev: "@-".to_string(),
                },
                "@-",
            ),
        ] {
            let doc = get_jj_diff_remote(&runner, "remote-box", "/srv/repo", None, &spec, None)
                .await
                .expect("remote non-working-copy diff");
            assert_eq!(doc.spec_label, expected);
            assert!(!doc.spec_label.contains("last JJ snapshot"));
            assert!(!doc.snapshot_only);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn isolated_git_diff_propagates_staging_and_diff_failures_both_directions() {
        use std::os::unix::fs::PermissionsExt;

        let temp = TempDiffDir::new().expect("temp dir");
        let repo = temp.path().join("repo");
        let real_git_objects = temp.path().join("real-git").join("objects");
        std::fs::create_dir_all(&repo).expect("repo dir");
        std::fs::create_dir_all(&real_git_objects).expect("real objects dir");
        let real_git_dir = temp.path().join("real-git");

        let make_stub_git = |name: &str, fail_cmd: &str| -> PathBuf {
            let script_path = temp.path().join(name);
            let script = format!(
                "#!/bin/sh\n\
                 while [ \"$#\" -gt 0 ]; do\n\
                   case \"$1\" in\n\
                     -c) shift 2 ;;\n\
                     *) break ;;\n\
                   esac\n\
                 done\n\
                 subcmd=\"$1\"\n\
                 if [ \"$subcmd\" = \"{fail_cmd}\" ]; then\n\
                   echo \"simulated {fail_cmd} failure\" >&2\n\
                   exit 42\n\
                 fi\n\
                 if [ \"$subcmd\" = \"write-tree\" ]; then\n\
                   echo \"{GIT_EMPTY_TREE_OID}\"\n\
                 fi\n\
                 exit 0\n"
            );
            std::fs::write(&script_path, script).expect("write stub git");
            std::fs::set_permissions(&script_path, std::fs::Permissions::from_mode(0o755))
                .expect("chmod stub git");
            script_path
        };

        let cases = [
            ("fail-read-tree-fwd", "read-tree", false),
            ("fail-add-fwd", "add", false),
            ("fail-write-tree-fwd", "write-tree", false),
            ("fail-diff-fwd", "diff", false),
            ("fail-read-tree-rev", "read-tree", true),
            ("fail-add-rev", "add", true),
            ("fail-write-tree-rev", "write-tree", true),
            ("fail-diff-rev", "diff", true),
        ];

        for (name, fail_cmd, reverse) in cases {
            let stub = make_stub_git(name, fail_cmd);
            let err = run_isolated_working_copy_git_diff_with_bin(
                &stub,
                &repo,
                &real_git_dir,
                GIT_EMPTY_TREE_OID,
                GIT_EMPTY_TREE_OID,
                reverse,
                None,
            )
            .await
            .expect_err(&format!(
                "expected CommandFailed when git {fail_cmd} fails (reverse={reverse})"
            ));
            match err {
                FleetError::CommandFailed {
                    command,
                    status,
                    stderr,
                } => {
                    assert!(
                        command.contains(fail_cmd),
                        "expected command to mention {fail_cmd}, got {command:?}"
                    );
                    assert_eq!(status, Some(42));
                    assert!(
                        stderr.contains(&format!("simulated {fail_cmd} failure")),
                        "expected stderr to propagate failure detail, got {stderr:?}"
                    );
                }
                other => panic!("expected FleetError::CommandFailed, got {other:?}"),
            }
        }
    }

    #[test]
    fn decode_git_path_decodes_octal_escaped_utf8_without_mojibake() {
        assert_eq!(
            decode_git_path("\"a/\\346\\227\\245\\346\\234\\254\\350\\252\\236.txt\""),
            "a/日本語.txt"
        );
        assert_eq!(
            decode_git_path("\"b/dir/\\346\\227\\245\\346\\234\\254\\350\\252\\236\\tfile.txt\""),
            "b/dir/日本語\tfile.txt"
        );
        assert_eq!(decode_git_path("a/日本語.txt"), "a/日本語.txt");
    }

    #[test]
    fn temp_diff_dir_retries_past_collision_preserves_existing_and_is_private() {
        let parent = TempDiffDir::new().expect("parent temp dir");
        let colliding_name = "pt-jj-ro-diff-collision-0";
        let fresh_name = "pt-jj-ro-diff-fresh-1";
        let colliding_dir = parent.path().join(colliding_name);
        std::fs::create_dir(&colliding_dir).expect("pre-create colliding dir");
        let sentinel = colliding_dir.join("sentinel.txt");
        std::fs::write(&sentinel, "do-not-touch").expect("write sentinel");

        let mut attempt = 0usize;
        let created_path = {
            let guard = TempDiffDir::create_in(parent.path(), || {
                attempt += 1;
                if attempt == 1 {
                    colliding_name.to_string()
                } else {
                    fresh_name.to_string()
                }
            })
            .expect("create_in should retry past pre-existing directory");

            assert_eq!(attempt, 2, "expected exactly one collision retry");
            assert_eq!(guard.path(), parent.path().join(fresh_name));
            assert_ne!(guard.path(), colliding_dir);

            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = std::fs::metadata(guard.path())
                    .expect("stat temp dir")
                    .permissions()
                    .mode()
                    & 0o777;
                assert_eq!(
                    mode, 0o700,
                    "expected private 0o700 permissions on temp diff dir, got {mode:o}"
                );
            }

            guard.path().to_path_buf()
        };

        assert!(
            !created_path.exists(),
            "exclusively created temp diff dir must be removed on Drop"
        );
        assert!(
            colliding_dir.is_dir(),
            "pre-existing colliding directory must remain untouched after Drop"
        );
        assert_eq!(
            std::fs::read_to_string(&sentinel).expect("read sentinel"),
            "do-not-touch",
            "sentinel file inside pre-existing directory must remain untouched"
        );
    }

    #[test]
    fn parse_git_unified_diff_detects_binary_files_and_git_binary_patch() {
        let raw = "\
diff --git a/assets/logo.png b/assets/logo.png
new file mode 100644
index 0000000..1111111
Binary files /dev/null and b/assets/logo.png differ
diff --git a/assets/icon.ico b/assets/icon.ico
index 2222222..3333333 100644
GIT binary patch
literal 4
LcmZQzU|<0R00031

literal 0
HcmV?d00001

diff --git a/src/app.ts b/src/app.ts
index 4444444..5555555 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -1,1 +1,1 @@
-const oldVal = 1;
+const newVal = 2;
";
        let doc = parse_git_unified_diff("working copy (@)", raw);
        assert_eq!(doc.files.len(), 3);

        let logo = &doc.files[0];
        assert_eq!(logo.path, "assets/logo.png");
        assert_eq!(logo.status, DiffFileStatus::Added);
        assert!(logo.is_binary, "Binary files ... differ must set is_binary");
        assert!(logo.hunks.is_empty());

        let icon = &doc.files[1];
        assert_eq!(icon.path, "assets/icon.ico");
        assert_eq!(icon.status, DiffFileStatus::Modified);
        assert!(icon.is_binary, "GIT binary patch must set is_binary");
        assert!(icon.hunks.is_empty());

        let text = &doc.files[2];
        assert_eq!(text.path, "src/app.ts");
        assert!(!text.is_binary, "text diff must have is_binary=false");
        assert_eq!(text.additions, 1);
        assert_eq!(text.deletions, 1);
    }

    #[tokio::test]
    async fn remote_diff_enforces_byte_ceiling() {
        struct LargeStdoutRunner(String);

        impl SshRunner for LargeStdoutRunner {
            fn run_command<'a>(
                &'a self,
                _alias: &'a str,
                _command: &'a str,
            ) -> BoxFuture<'a, Result<SshOutput, FleetError>> {
                let stdout = self.0.clone();
                Box::pin(async move {
                    Ok(SshOutput {
                        status: Some(0),
                        stdout,
                        stderr: String::new(),
                    })
                })
            }

            fn open_tunnel<'a>(
                &'a self,
                _alias: &'a str,
                _remote_port: u16,
            ) -> BoxFuture<'a, Result<Box<dyn TunnelStream>, FleetError>> {
                Box::pin(async { Err(FleetError::InvalidArgument("stub".to_string())) })
            }
        }

        let runner = LargeStdoutRunner("x".repeat(2048));
        let err = get_jj_diff_remote_with_limit(
            &runner,
            "remote-box",
            "/srv/repo",
            None,
            &JjDiffSpec::WorkingCopy,
            None,
            1024,
        )
        .await
        .expect_err("expected DiffTooLarge when remote diff exceeds limit");
        match err {
            FleetError::DiffTooLarge { bytes, limit_bytes } => {
                assert_eq!(bytes, 2048);
                assert_eq!(limit_bytes, 1024);
            }
            other => panic!("expected FleetError::DiffTooLarge, got {other:?}"),
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn isolated_git_diff_enforces_bounded_stdout_ceiling() {
        use std::os::unix::fs::PermissionsExt;

        let temp = TempDiffDir::new().expect("temp dir");
        let repo = temp.path().join("repo");
        let real_git_objects = temp.path().join("real-git").join("objects");
        std::fs::create_dir_all(&repo).expect("repo dir");
        std::fs::create_dir_all(&real_git_objects).expect("real objects dir");
        let real_git_dir = temp.path().join("real-git");

        let stub = temp.path().join("huge-diff-git");
        let script = format!(
            "#!/bin/sh\n\
             while [ \"$#\" -gt 0 ]; do\n\
               case \"$1\" in\n\
                 -c) shift 2 ;;\n\
                 *) break ;;\n\
               esac\n\
             done\n\
             subcmd=\"$1\"\n\
             if [ \"$subcmd\" = \"write-tree\" ]; then\n\
               echo \"{GIT_EMPTY_TREE_OID}\"\n\
               exit 0\n\
             fi\n\
             if [ \"$subcmd\" = \"diff\" ]; then\n\
               head -c 65536 /dev/zero | tr '\\0' 'a'\n\
               exit 0\n\
             fi\n\
             exit 0\n"
        );
        std::fs::write(&stub, script).expect("write stub git");
        std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755))
            .expect("chmod stub git");

        let err = run_isolated_working_copy_git_diff_with_limit(
            &stub,
            &repo,
            &real_git_dir,
            GIT_EMPTY_TREE_OID,
            GIT_EMPTY_TREE_OID,
            false,
            None,
            1024,
        )
        .await
        .expect_err("expected DiffTooLarge when git diff stdout exceeds limit");
        match err {
            FleetError::DiffTooLarge { bytes, limit_bytes } => {
                assert!(bytes > 1024, "expected observed bytes > 1024, got {bytes}");
                assert_eq!(limit_bytes, 1024);
            }
            other => panic!("expected FleetError::DiffTooLarge, got {other:?}"),
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn remote_ssh_diff_streams_and_terminates_child_on_byte_ceiling() {
        use std::os::unix::fs::PermissionsExt;
        use std::time::Duration;

        struct ScriptSshRunner(PathBuf);

        impl SshRunner for ScriptSshRunner {
            fn run_command<'a>(
                &'a self,
                _alias: &'a str,
                _command: &'a str,
            ) -> BoxFuture<'a, Result<SshOutput, FleetError>> {
                Box::pin(async {
                    panic!("get_jj_diff_remote_with_limit must use run_command_bounded");
                })
            }

            fn run_command_bounded<'a>(
                &'a self,
                alias: &'a str,
                command: &'a str,
                max_stdout_bytes: usize,
            ) -> BoxFuture<'a, Result<SshOutput, FleetError>> {
                let bin = self.0.clone();
                Box::pin(async move {
                    crate::ssh::run_ssh_command_bounded(&bin, alias, command, max_stdout_bytes)
                        .await
                })
            }

            fn open_tunnel<'a>(
                &'a self,
                _alias: &'a str,
                _remote_port: u16,
            ) -> BoxFuture<'a, Result<Box<dyn TunnelStream>, FleetError>> {
                Box::pin(async { Err(FleetError::InvalidArgument("stub".to_string())) })
            }
        }

        let temp = TempDiffDir::new().expect("temp dir");
        let pid_file = temp.path().join("ssh.pid");
        let fake_ssh = temp.path().join("fake-ssh");
        let chunk = "a".repeat(256);
        let script = format!(
            "#!/bin/sh\n\
             echo $$ > '{}'\n\
             printf 'stderr noise\\n' >&2\n\
             while :; do\n\
               printf '{chunk}\\n'\n\
             done\n",
            pid_file.display()
        );
        std::fs::write(&fake_ssh, script).expect("write fake ssh");
        std::fs::set_permissions(&fake_ssh, std::fs::Permissions::from_mode(0o755))
            .expect("chmod fake ssh");

        let runner = ScriptSshRunner(fake_ssh);
        let res = tokio::time::timeout(
            Duration::from_secs(5),
            get_jj_diff_remote_with_limit(
                &runner,
                "remote-box",
                "/srv/repo",
                None,
                &JjDiffSpec::WorkingCopy,
                None,
                1024,
            ),
        )
        .await
        .expect("bounded remote SSH diff must return promptly instead of hanging");

        match res.expect_err("expected DiffTooLarge when remote SSH stdout exceeds limit") {
            FleetError::DiffTooLarge { bytes, limit_bytes } => {
                assert!(bytes > 1024, "expected observed bytes > 1024, got {bytes}");
                assert_eq!(limit_bytes, 1024);
            }
            other => panic!("expected FleetError::DiffTooLarge, got {other:?}"),
        }

        let pid_str = std::fs::read_to_string(&pid_file)
            .expect("fake ssh should have written its pid")
            .trim()
            .to_string();
        assert!(!pid_str.is_empty(), "pid file must not be empty");
        let alive = std::process::Command::new("kill")
            .args(["-0", &pid_str])
            .status()
            .expect("run kill -0")
            .success();
        assert!(
            !alive,
            "fake ssh child pid {pid_str} must be terminated and reaped after exceeding limit"
        );
    }
}

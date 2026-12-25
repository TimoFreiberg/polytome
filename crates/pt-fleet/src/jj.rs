//! Safe `jj diff --git` execution and deterministic unified-diff parsing.
use pt_bridge::{
    DiffFileStatus, DiffLineKind, VcsCommitSummary, VcsDiffDocument, VcsDiffFile, VcsDiffHunk,
    VcsDiffLine, VcsDiffSide, VcsDiffSpec, VcsFileStatus, VcsStatusEntry, VcsStatusResponse,
};
use crate::vcs::{Repo,validate_operand};
use std::path::{Path,PathBuf};
use crate::env::REMOTE_PATH_EXPORT_PREFIX;
use crate::error::FleetError;
use pt_bridge::VcsSnapshot;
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
    // Git leaves spaces unquoted. Prefer equal paths if the name itself contains " b/".
    if let Some(a) = rest.strip_prefix("a/") {
        let mid = a.len().saturating_sub(3) / 2;
        if let Some(left) = a.get(..mid) {
            if a.get(mid..).and_then(|s| s.strip_prefix(" b/")) == Some(left) {
                return vec![format!("a/{left}"),format!("b/{left}")];
            }
        }
    }
    let mut quoted = false;
    let mut escaped = false;
    for (i,c) in rest.char_indices() {
        if escaped { escaped=false; continue; }
        if quoted && c=='\\' { escaped=true; }
        if c == '"' {
            quoted = !quoted;
        }
        if !quoted && c==' ' && (rest[i..].starts_with(" b/") || rest[i..].starts_with(" \"b/")) {
            return vec![rest[..i].into(),rest[i+1..].into()];
        }
    }
    vec![rest.into()]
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
    mode_changed: bool,
    truncated_reason: Option<String>,
    hunks: Vec<VcsDiffHunk>,
}

struct HunkBuilder {
    header: String,
    lines: Vec<VcsDiffLine>,
    old_line: u32,
    new_line: u32,
}

fn flush_hunk(file: &mut FileBuilder, hunk: &mut Option<HunkBuilder>) {
    if let Some(hunk) = hunk.take() {
        file.hunks.push(VcsDiffHunk {
            header: hunk.header,
            lines: hunk.lines,
        });
    }
}

fn flush_file(
    files: &mut Vec<VcsDiffFile>,
    file: &mut Option<FileBuilder>,
    hunk: &mut Option<HunkBuilder>,
) {
    if let Some(mut builder) = file.take() {
        flush_hunk(&mut builder, hunk);
        let status = builder.status.unwrap_or(DiffFileStatus::Modified);
        files.push(VcsDiffFile {
            path: builder.path,
            old_path: builder.old_path,
            status,
            additions: builder.additions,
            deletions: builder.deletions,
            is_binary: builder.is_binary,
            mode_changed: builder.mode_changed,
            truncated_reason: builder.truncated_reason,
            hunks: builder.hunks,
        });
    }
}

/// Parse a `git diff --git` style unified diff into the bridge diff document shape.
pub fn parse_git_unified_diff(spec_label: impl Into<String>, raw_diff: &str) -> VcsDiffDocument {
    let mut preview=Preview::default();
    preview.push(raw_diff.as_bytes());
    preview.finish(spec_label.into())
}

pub(crate) fn parse_preview(spec_label:String, raw_diff:&str)->VcsDiffDocument {
    let mut files: Vec<VcsDiffFile> = Vec::new();
    let mut current_file: Option<FileBuilder> = None;
    let mut current_hunk: Option<HunkBuilder> = None;
    let mut doc_truncated_reason: Option<String> = None;

    for raw_line in raw_diff.lines() {
        let line = raw_line.trim_end_matches('\r');
        if let Some(reason) = line.strip_prefix("pt-doc-truncated ") {
            doc_truncated_reason = Some(reason.into());
            if let Some(file) = current_file.as_mut() {
                file.truncated_reason.get_or_insert_with(|| reason.into());
            }
            continue;
        }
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
        if let Some(reason) = line.strip_prefix("pt-truncated ") {
            file.truncated_reason=Some(reason.into());
            continue;
        }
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
                    hunk.lines.push(VcsDiffLine {
                        kind: DiffLineKind::Context,
                        old_line: Some(hunk.old_line),
                        new_line: Some(hunk.new_line),
                        text,
                    });
                    hunk.old_line += 1;
                    hunk.new_line += 1;
                }
                '+' => {
                    hunk.lines.push(VcsDiffLine {
                        kind: DiffLineKind::Add,
                        old_line: None,
                        new_line: Some(hunk.new_line),
                        text,
                    });
                    hunk.new_line += 1;
                    file.additions += 1;
                }
                '-' => {
                    hunk.lines.push(VcsDiffLine {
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
            file.status = Some(DiffFileStatus::Copied);
        } else if let Some(new) = line.strip_prefix("copy to ") {
            file.path = decode_git_path(new.trim());
            file.status = Some(DiffFileStatus::Copied);
         } else if line.starts_with("old mode ") || line.starts_with("new mode ") {
            file.mode_changed=true;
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

    VcsDiffDocument {
        spec_label,
        snapshot: VcsSnapshot::default(),
        snapshot_only: false,
        truncated_reason: doc_truncated_reason,
        commits: Vec::new(),
        files,
    }
}

const MAX_DIFF_STDERR_BYTES:usize=256*1024;
const MAX_DIFF_TOTAL_BYTES:usize=4*1024*1024;
const MAX_FILE_BYTES:usize=256*1024;
const MAX_FILE_LINES:usize=5000;
const DOC_TRUNCATED_MARKER: &[u8] = b"pt-doc-truncated Preview limited to 4 MiB total.\n";

/// Drain the process even after truncation. Retain at most one bounded
/// partial line while looking for the next file header.
#[derive(Default)]
struct Preview {
    output: Vec<u8>,
    line: Vec<u8>,
    bytes:usize,
    lines:usize,
    truncated:bool,
    doc_truncated:bool,
}
impl Preview {
    fn push(&mut self,chunk:&[u8]) {
        if self.doc_truncated {
            return;
        }
        for part in chunk.split_inclusive(|&c|c==b'\n') {
            if self.doc_truncated {
                break;
            }
            let remaining=(MAX_FILE_BYTES+1).saturating_sub(self.line.len());
            self.line.extend_from_slice(&part[..remaining.min(part.len())]);
            if part.ends_with(b"\n") { self.flush(); }
        }
    }
    fn append_bounded(&mut self, slice: &[u8]) {
        if self.output.len().saturating_add(slice.len()) > MAX_DIFF_TOTAL_BYTES {
            self.doc_truncated = true;
            self.output.extend_from_slice(DOC_TRUNCATED_MARKER);
        } else {
            self.output.extend_from_slice(slice);
        }
    }
    fn flush(&mut self) {
        if self.doc_truncated {
            self.line.clear();
            return;
        }
        if self.line.starts_with(b"pt-doc-truncated ") {
            self.doc_truncated = true;
            self.output.extend_from_slice(&self.line);
            self.line.clear();
            return;
        }
        if self.line.starts_with(b"diff --git ") {
            self.bytes=0;
            self.lines=0;
            self.truncated=false;
        }
        if !self.truncated {
            self.bytes+=self.line.len();
            self.lines+=1;
            if self.bytes>MAX_FILE_BYTES || self.lines>MAX_FILE_LINES {
                self.truncated=true;
                let limit=if self.bytes>MAX_FILE_BYTES {"256 KiB"} else {"5,000 lines"};
                let msg = format!("pt-truncated Preview limited to {limit} per file.\n");
                self.append_bounded(msg.as_bytes());
            } else {
                let line = std::mem::take(&mut self.line);
                self.append_bounded(&line);
                return;
            }
        }
        self.line.clear();
    }
    fn bytes(mut self)->Vec<u8> {
        if !self.line.is_empty(){self.flush();}
        self.output
    }
    fn finish(self,label:String)->VcsDiffDocument {
        parse_preview(label,&String::from_utf8_lossy(&self.bytes()))
    }
}
pub(crate) async fn run_diff(
    command: &mut tokio::process::Command,
) -> Result<std::process::Output, FleetError> {
    run_diff_with_stdin(command, None).await
}

pub(crate) async fn run_diff_with_stdin(
    command: &mut tokio::process::Command,
    stdin_data: Option<Vec<u8>>,
) -> Result<std::process::Output, FleetError> {
    let label = "diff";
    use std::process::Stdio;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    command
        .stdin(if stdin_data.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = command
        .spawn()
        .map_err(|error| FleetError::Spawn(format!("{label}: {error}")))?;
    let stdin_pipe = if stdin_data.is_some() {
        Some(
            child
                .stdin
                .take()
                .ok_or_else(|| FleetError::Spawn(format!("{label}: stdin pipe unavailable")))?,
        )
    } else {
        None
    };
    let mut stdout_pipe = child
        .stdout
        .take()
        .ok_or_else(|| FleetError::Spawn(format!("{label}: stdout pipe unavailable")))?;
    let mut stderr_pipe = child
        .stderr
        .take()
        .ok_or_else(|| FleetError::Spawn(format!("{label}: stderr pipe unavailable")))?;

    let stdin_fut = async move {
        if let (Some(mut stdin), Some(data)) = (stdin_pipe, stdin_data) {
            match stdin.write_all(&data).await {
                Ok(()) => {}
                Err(err) if err.kind() == std::io::ErrorKind::BrokenPipe => return Ok(()),
                Err(err) => return Err(err),
            }
            match stdin.shutdown().await {
                Ok(()) => Ok(()),
                Err(err) if err.kind() == std::io::ErrorKind::BrokenPipe => Ok(()),
                Err(err) => Err(err),
            }
        } else {
            Ok(())
        }
    };

    let stderr_fut = async move {
        let mut stderr = Vec::new();
        let mut chunk = vec![0u8; 8192];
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
    };

    let stdout_fut = async move {
        let mut preview = Preview::default();
        let mut chunk = vec![0; 32768];
        loop {
            let n = stdout_pipe.read(&mut chunk).await?;
            if n == 0 {
                break;
            }
            preview.push(&chunk[..n]);
        }
        Ok::<Vec<u8>, std::io::Error>(preview.bytes())
    };

    let (stdin_res, stdout_res, stderr) = tokio::join!(stdin_fut, stdout_fut, stderr_fut);
    stdin_res?;
    let stdout = stdout_res?;
    let status = child.wait().await?;
    Ok(std::process::Output {
        status,
        stdout,
        stderr,
    })
}

pub(crate) async fn run_stream<F>(
    command: &mut tokio::process::Command,
    label: &str,
    mut on_chunk: F,
) -> Result<(Option<i32>, Vec<u8>), FleetError>
where
    F: FnMut(&[u8]) -> Result<(), FleetError>,
{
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
        let mut chunk = vec![0u8; 8192];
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

    let mut chunk = vec![0u8; 32768];
    loop {
        let n = stdout_pipe.read(&mut chunk).await?;
        if n == 0 {
            break;
        }
        if let Err(err) = on_chunk(&chunk[..n]) {
            let _ = child.kill().await;
            stderr_task.abort();
            return Err(err);
        }
    }
    let status = child.wait().await?;
    Ok((status.code(), stderr_task.await.unwrap_or_default()))
}

fn revset_references_working_copy(expr: &str) -> bool {
    let mut chars = expr.chars().peekable();
    let mut quote: Option<char> = None;
    let mut escaped = false;
    while let Some(ch) = chars.next() {
        if let Some(q) = quote {
            if escaped {
                escaped = false;
            } else if ch == '\\' && q == '"' {
                escaped = true;
            } else if ch == q {
                quote = None;
            }
            continue;
        }
        if ch == '"' || ch == '\'' {
            quote = Some(ch);
            continue;
        }
        if ch == '@' {
            match chars.peek().copied() {
                // `@-` refers to a parent commit, not the live working copy.
                // `name@remote` has a remote identifier immediately after `@`.
                Some('-') | Some('"') | Some('\'') => continue,
                Some(next) if next.is_alphanumeric() || next == '_' => continue,
                _ => return true,
            }
        }
    }
    false
}

fn spec_references_working_copy(spec: &VcsDiffSpec) -> bool {
    match spec {
        VcsDiffSpec::WorkingCopy | VcsDiffSpec::Branch => true,
        VcsDiffSpec::Revision { rev } => revset_references_working_copy(rev),
        VcsDiffSpec::Range { from, to } => {
            if from.trim() == "@" && to.trim() == "@" {
                false
            } else {
                revset_references_working_copy(from) || revset_references_working_copy(to)
            }
        }
    }
}

fn spec_label(spec: &VcsDiffSpec) -> String {
    match spec {
        VcsDiffSpec::WorkingCopy => "working copy (@)".to_string(),
        VcsDiffSpec::Branch => "fork_point(trunk() | @)..@".to_string(),
        VcsDiffSpec::Range { from, to } => {
            format!("--from {} --to {}", from.trim(), to.trim())
        }
        VcsDiffSpec::Revision { rev } => format!("-r {}", rev.trim()),
    }
}

// A merge's parent tree and a multi-head revset have no single commit ID.
// Preserve jj's native diff semantics and leave that side unavailable for expansion.
async fn unique(repo: &Repo<'_>, op: &str, rev: &str) -> Result<Option<String>, FleetError> {
    let ids = repo
        .jj(
            Some(op),
            &["log", "--no-graph", "--limit", "2", "-r", rev, "-T", r#"commit_id ++ "\n""#],
        )
        .await?;
    let mut ids = ids.lines();
    Ok(ids.next().filter(|_| ids.next().is_none()).map(str::to_owned))
}

#[derive(serde::Deserialize)]
struct JjStatusRecord {
    status: String,
    path: String,
}

pub(crate) fn parse_jj_status_json(raw: &str) -> Vec<VcsStatusEntry> {
    let mut entries = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(rec) = serde_json::from_str::<JjStatusRecord>(trimmed) else {
            continue;
        };
        if rec.path.is_empty() || rec.path == ".jj" || rec.path.starts_with(".jj/") {
            continue;
        }
        let status = match rec.status.to_ascii_lowercase().as_str() {
            "added" => VcsFileStatus::Added,
            "removed" | "deleted" => VcsFileStatus::Deleted,
            "renamed" => VcsFileStatus::Renamed,
            "copied" => VcsFileStatus::Copied,
            "untracked" => VcsFileStatus::Untracked,
            _ => VcsFileStatus::Modified,
        };
        entries.push(VcsStatusEntry {
            path: rec.path,
            status,
        });
    }
    entries
}

enum LiveTarget {
    /// Local, non-sparse, Git-backed JJ workspace.
    /// Unexpected probe or live overlay errors must be propagated rather than
    /// falling back to a stale `@` snapshot.
    Supported { git_dir: PathBuf },
    /// Explicitly unsupported for local live Git overlay (remote SSH, sparse
    /// checkout, multi-parent/merge revision, or non-Git-backed JJ repo).
    Unsupported,
}

async fn resolve_live_target(repo: &Repo<'_>, op: &str) -> Result<LiveTarget, FleetError> {
    if repo.remote.is_some() {
        return Ok(LiveTarget::Unsupported);
    }
    let sparse = repo.jj(Some(op), &["sparse", "list"]).await?;
    if sparse.trim_end_matches(['\r', '\n']) != "." {
        return Ok(LiveTarget::Unsupported);
    }
    match repo.jj(Some(op), &["git", "root"]).await {
        Ok(dir) => {
            let trimmed = dir.trim_end();
            if trimmed.is_empty() {
                return Ok(LiveTarget::Unsupported);
            }
            Ok(LiveTarget::Supported {
                git_dir: PathBuf::from(trimmed),
            })
        }
        Err(FleetError::CommandFailed { stderr, .. })
            if stderr.to_ascii_lowercase().contains("not backed by a git")
                || stderr.to_ascii_lowercase().contains("no git repo")
                || stderr.to_ascii_lowercase().contains("not a git") =>
        {
            Ok(LiveTarget::Unsupported)
        }
        Err(err) => Err(err),
    }
}

pub(crate) async fn status(repo: &Repo<'_>) -> Result<VcsStatusResponse, FleetError> {
    if repo.remote.is_none() {
        let operation = repo
            .jj(None, &["op", "log", "--no-graph", "--limit", "1", "-T", "id"])
            .await?;
        let op = operation.trim();
        let base_oid = unique(repo, op, "parents(@)").await?;
        let wc_snapshot_oid = unique(repo, op, "@").await?;
        if let (Some(base_oid), Some(wc_snapshot_oid)) = (base_oid, wc_snapshot_oid) {
            if let LiveTarget::Supported { git_dir } = resolve_live_target(repo, op).await? {
                let files =
                    crate::git::local_live_status(repo, &git_dir, &base_oid, &wc_snapshot_oid)
                        .await?;
                return Ok(VcsStatusResponse { files });
            }
        }
    }
    const TEMPLATE: &str = r#"diff.files().map(|e| "{\"status\":" ++ json(e.status()) ++ ",\"path\":" ++ json(e.path().display()) ++ "}\n").join("")"#;
    let raw = repo
        .jj(None, &["log", "--no-graph", "-r", "@", "-T", TEMPLATE])
        .await?;
    Ok(VcsStatusResponse {
        files: parse_jj_status_json(&raw),
    })
}

pub(crate) async fn diff(
    repo: &Repo<'_>,
    spec: &VcsDiffSpec,
    paths: Option<&[String]>,
) -> Result<VcsDiffDocument, FleetError> {
    let operation = repo
        .jj(None, &["op", "log", "--no-graph", "--limit", "1", "-T", "id"])
        .await?;
    let op = operation.trim();
    let label = spec_label(spec);
    let references_wc = spec_references_working_copy(spec);
    let (rev, from, to) = match spec {
        VcsDiffSpec::WorkingCopy => (Some("@"), "@-", "@"),
        VcsDiffSpec::Branch => (None, "fork_point(trunk() | @)", "@"),
        VcsDiffSpec::Range { from, to } => (None, from.trim(), to.trim()),
        VcsDiffSpec::Revision { rev } => {
            if let Some((a, b)) = rev.split_once("...") {
                let base = format!("fork_point(({a}) | ({b}))");
                return compare(repo, op, label, None, (&base, b.trim()), paths, references_wc)
                    .await;
            }
            (Some(rev.trim()), "@-", "@")
        }
    };
    compare(repo, op, label, rev, (from, to), paths, references_wc).await
}

async fn list_commits(repo: &Repo<'_>, op: &str, revset: &str) -> Vec<VcsCommitSummary> {
    const TEMPLATE: &str = r#""{\"commit_id\":" ++ json(commit_id) ++ ",\"change_id\":" ++ json(change_id.short(8)) ++ ",\"short_id\":" ++ json(commit_id.short(8)) ++ ",\"author\":" ++ json(author.name()) ++ ",\"subject\":" ++ json(description.first_line()) ++ ",\"description\":" ++ json(description) ++ "}\n""#;
    let Ok(raw) = repo
        .jj(
            Some(op),
            &[
                "log",
                "--no-graph",
                "--reversed",
                "--limit",
                "50",
                "-r",
                revset,
                "-T",
                TEMPLATE,
            ],
        )
        .await
    else {
        return Vec::new();
    };
    parse_jj_commits(&raw)
}

#[derive(serde::Deserialize)]
struct JjCommitRecord {
    commit_id: String,
    #[serde(default)]
    change_id: String,
    #[serde(default)]
    short_id: String,
    #[serde(default)]
    author: String,
    #[serde(default)]
    subject: String,
    #[serde(default)]
    description: String,
}

fn is_valid_commit_id(s: &str) -> bool {
    matches!(s.len(), 40 | 64) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn short_commit_id(s: &str) -> String {
    s.chars().take(8).collect()
}

fn parse_jj_commits(raw: &str) -> Vec<VcsCommitSummary> {
    let mut commits = Vec::new();
    for line in raw.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(rec) = serde_json::from_str::<JjCommitRecord>(line) else {
            continue;
        };
        let commit_id = rec.commit_id.trim();
        if !is_valid_commit_id(commit_id) {
            continue;
        }
        let change_id = {
            let trimmed = rec.change_id.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_string())
        };
        let short_id = {
            let trimmed = rec.short_id.trim();
            if trimmed.is_empty() {
                short_commit_id(commit_id)
            } else {
                trimmed.to_string()
            }
        };
        let author = {
            let trimmed = rec.author.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_string())
        };
        let subject = rec.subject.trim().to_string();
        let body = rec
            .description
            .split_once('\n')
            .map(|(_, rest)| rest.trim())
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        commits.push(VcsCommitSummary {
            commit_id: commit_id.to_string(),
            change_id,
            short_id,
            author,
            subject,
            body,
        });
    }
    commits
}

async fn compare(
    repo: &Repo<'_>,
    op: &str,
    label: String,
    rev: Option<&str>,
    endpoints: (&str, &str),
    paths: Option<&[String]>,
    references_wc: bool,
) -> Result<VcsDiffDocument, FleetError> {
    let (from, to) = endpoints;
    let mut args = vec!["diff", "--git"];
    let (old, new, live, commit_revset) = if let Some(rev) = rev {
        args.extend(["-r", rev]);
        let old = unique(repo, op, &format!("parents(roots({rev}))")).await?;
        let new = unique(repo, op, &format!("heads({rev})")).await?;
        (old, new, (rev == "@").then_some(VcsDiffSide::New), rev.to_string())
    } else {
        args.extend(["--from", from, "--to", to]);
        let live = match (from, to) {
            ("@", "@") => None,
            ("@", _) => Some(VcsDiffSide::Old),
            (_, "@") => Some(VcsDiffSide::New),
            _ => None,
        };
        (
            unique(repo, op, from).await?,
            unique(repo, op, to).await?,
            live,
            format!("({from})..({to})"),
        )
    };
    let mut pin = VcsSnapshot {
        resolved_from_commit: old,
        resolved_to_commit: new,
        operation_id: Some(op.into()),
        ..Default::default()
    };
    if let Some(side) = live {
        if pin.resolved_from_commit.is_some() && pin.resolved_to_commit.is_some() {
            if let LiveTarget::Supported { git_dir } = resolve_live_target(repo, op).await? {
                pin.live_side = Some(side);
                let mut doc =
                    crate::git::local_live(repo, &git_dir, pin, label, paths).await?;
                doc.commits = list_commits(repo, op, &commit_revset).await;
                return Ok(doc);
            }
        }
    }
    if let Some(paths) = paths {
        args.push("--");
        args.extend(paths.iter().map(String::as_str));
    }
    let raw = repo.jj(Some(op), &args).await?;
    let snapshot_only = references_wc || live.is_some();
    let label = if snapshot_only {
        format!("{label} · last JJ snapshot")
    } else {
        label
    };
    let mut doc = parse_git_unified_diff(label, &raw);
    doc.snapshot = pin;
    doc.snapshot_only = snapshot_only;
    doc.commits = list_commits(repo, op, &commit_revset).await;
    Ok(doc)
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn spec_label_distinguishes_revsets_from_explicit_endpoints() {
        assert_eq!(
            spec_label(&VcsDiffSpec::Range {
                from: "a".to_string(),
                to: "b".to_string(),
            }),
            "--from a --to b"
        );
        assert_eq!(
            spec_label(&VcsDiffSpec::Revision {
                rev: "a..b".to_string(),
            }),
            "-r a..b"
        );
        assert_eq!(spec_label(&VcsDiffSpec::WorkingCopy), "working copy (@)");
        assert_eq!(
            spec_label(&VcsDiffSpec::Branch),
            "fork_point(trunk() | @)..@"
        );
    }

    #[test]
    fn spec_references_working_copy_detects_at_inside_revsets() {
        assert!(spec_references_working_copy(&VcsDiffSpec::WorkingCopy));
        assert!(spec_references_working_copy(&VcsDiffSpec::Branch));
        assert!(spec_references_working_copy(&VcsDiffSpec::Revision {
            rev: "@".to_string(),
        }));
        assert!(spec_references_working_copy(&VcsDiffSpec::Revision {
            rev: "main..@".to_string(),
        }));
        assert!(spec_references_working_copy(&VcsDiffSpec::Revision {
            rev: "trunk()..@".to_string(),
        }));
        assert!(spec_references_working_copy(&VcsDiffSpec::Revision {
            rev: "@-..@".to_string(),
        }));
        assert!(spec_references_working_copy(&VcsDiffSpec::Revision {
            rev: "default@".to_string(),
        }));
        assert!(!spec_references_working_copy(&VcsDiffSpec::Revision {
            rev: "main..@-".to_string(),
        }));
        assert!(!spec_references_working_copy(&VcsDiffSpec::Revision {
            rev: "main@origin..HEAD".to_string(),
        }));
        assert!(!spec_references_working_copy(&VcsDiffSpec::Revision {
            rev: "description(\"@\")".to_string(),
        }));
        assert!(!spec_references_working_copy(&VcsDiffSpec::Range {
            from: "@".to_string(),
            to: "@".to_string(),
        }));
    }

    #[test]
    fn parse_git_unified_diff_detects_binary_files_and_git_binary_patch() {
        let raw = "\
diff --git a/assets/logo.png b/assets/logo.png
new file mode 100644
index 0000000..1111111
Binary files /dev/null and b/assets/logo.png differ
diff --git a/assets/icon.ico b/assets/icon.ico
index 2222222..3333333
GIT binary patch
literal 4
LcmZQzU|<0R00031

literal 0
HcmV?d00001

diff --git a/src/app.ts b/src/app.ts
index 4444444..5555555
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

    #[test]
    fn parse_jj_commits_preserves_record_separator_and_handles_multibyte_utf8() {
        let sha1 = "abcdef0123456789abcdef0123456789abcdef01";
        let valid_line = serde_json::json!({
            "commit_id": sha1,
            "change_id": "xspxpmrl",
            "short_id": "",
            "author": "佐藤花子",
            "subject": "Fix \x1e framing",
            "description": "Fix \x1e framing\n\nBody containing \x1e and \x1f and 日本語🚀"
        })
        .to_string();
        let invalid_line = serde_json::json!({
            "commit_id": "日本語テスト🚀invalid",
            "change_id": "zzzzzzzz",
            "short_id": "",
            "author": "Bad",
            "subject": "Should be ignored",
            "description": "Should be ignored"
        })
        .to_string();
        let raw = format!("{valid_line}\n{invalid_line}\nnot-json-at-all\n");

        let commits = parse_jj_commits(&raw);
        assert_eq!(commits.len(), 1, "must parse only valid structured JSON commit records");
        assert_eq!(commits[0].commit_id, sha1);
        assert_eq!(commits[0].change_id.as_deref(), Some("xspxpmrl"));
        assert_eq!(commits[0].short_id, "abcdef01");
        assert_eq!(commits[0].author.as_deref(), Some("佐藤花子"));
        assert_eq!(commits[0].subject, "Fix \x1e framing");
        assert_eq!(
            commits[0].body.as_deref(),
            Some("Body containing \x1e and \x1f and 日本語🚀")
        );

        // short_commit_id must never panic on multibyte UTF-8 boundaries.
        assert_eq!(short_commit_id("日本語テスト🚀a余"), "日本語テスト🚀a");
    }

    #[test]
    fn parse_jj_status_json_maps_all_statuses_and_skips_invalid_lines() {
        let raw = concat!(
            "{\"status\":\"added\",\"path\":\"src/new.rs\"}\n",
            "{\"status\":\"modified\",\"path\":\"src/lib.rs\"}\n",
            "{\"status\":\"removed\",\"path\":\"src/old.rs\"}\n",
            "{\"status\":\"renamed\",\"path\":\"src/moved.rs\"}\n",
            "{\"status\":\"copied\",\"path\":\"src/copy.rs\"}\n",
            "{\"status\":\"added\",\"path\":\".jj/internal\"}\n",
            "not-json\n",
        );
        let entries = parse_jj_status_json(raw);
        assert_eq!(
            entries,
            vec![
                VcsStatusEntry {
                    path: "src/new.rs".into(),
                    status: VcsFileStatus::Added,
                },
                VcsStatusEntry {
                    path: "src/lib.rs".into(),
                    status: VcsFileStatus::Modified,
                },
                VcsStatusEntry {
                    path: "src/old.rs".into(),
                    status: VcsFileStatus::Deleted,
                },
                VcsStatusEntry {
                    path: "src/moved.rs".into(),
                    status: VcsFileStatus::Renamed,
                },
                VcsStatusEntry {
                    path: "src/copy.rs".into(),
                    status: VcsFileStatus::Copied,
                },
            ]
        );
    }

    struct IsolatedVcsEnv {
        root: PathBuf,
        repo_dir: PathBuf,
        home: PathBuf,
        xdg_config: PathBuf,
        xdg_data: PathBuf,
        xdg_cache: PathBuf,
        git_config_global: PathBuf,
        jj_config: PathBuf,
    }

    impl IsolatedVcsEnv {
        fn new(prefix: &str) -> Self {
            let root = std::env::temp_dir().join(format!(
                "{prefix}-{}",
                uuid::Uuid::new_v4().simple()
            ));
            let repo_dir = root.join("repo");
            let home = root.join("home");
            let xdg_config = root.join("xdg-config");
            let xdg_data = root.join("xdg-data");
            let xdg_cache = root.join("xdg-cache");
            let git_config_global = root.join("gitconfig");
            let jj_config = root.join("jj-config.toml");

            for dir in [&repo_dir, &home, &xdg_config, &xdg_data, &xdg_cache] {
                std::fs::create_dir_all(dir).expect("create temp isolated dir");
            }
            std::fs::write(&git_config_global, "").expect("write empty gitconfig");
            std::fs::write(
                &jj_config,
                "[user]\nname = \"Test User\"\nemail = \"test@example.com\"\n",
            )
            .expect("write isolated jj config");

            Self {
                root,
                repo_dir,
                home,
                xdg_config,
                xdg_data,
                xdg_cache,
                git_config_global,
                jj_config,
            }
        }

        fn env_overrides(&self) -> Vec<(String, String)> {
            vec![
                ("HOME".into(), self.home.to_string_lossy().into_owned()),
                (
                    "XDG_CONFIG_HOME".into(),
                    self.xdg_config.to_string_lossy().into_owned(),
                ),
                (
                    "XDG_DATA_HOME".into(),
                    self.xdg_data.to_string_lossy().into_owned(),
                ),
                (
                    "XDG_CACHE_HOME".into(),
                    self.xdg_cache.to_string_lossy().into_owned(),
                ),
                (
                    "GIT_CONFIG_GLOBAL".into(),
                    self.git_config_global.to_string_lossy().into_owned(),
                ),
                ("GIT_CONFIG_NOSYSTEM".into(), "1".into()),
                (
                    "JJ_CONFIG".into(),
                    self.jj_config.to_string_lossy().into_owned(),
                ),
            ]
        }

        fn repo(&self) -> Repo<'static> {
            Repo::local_with_env(&self.repo_dir, self.env_overrides())
        }

        fn run_jj(&self, args: &[&str]) -> String {
            let mut cmd = std::process::Command::new("jj");
            cmd.current_dir(&self.repo_dir);
            for (k, v) in self.env_overrides() {
                cmd.env(k, v);
            }
            let out = cmd
                .env("JJ_USER", "Test User")
                .env("JJ_EMAIL", "test@example.com")
                .args(args)
                .output()
                .expect("spawn jj");
            assert!(
                out.status.success(),
                "jj {args:?} failed: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8_lossy(&out.stdout).into_owned()
        }
    }

    impl Drop for IsolatedVcsEnv {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    #[tokio::test]
    async fn jj_status_reflects_live_filesystem_edits_read_only_without_mutating_jj() {
        let env = IsolatedVcsEnv::new("pt-jj-live-status");
        std::fs::create_dir_all(env.repo_dir.join("src")).expect("create src dir");

        env.run_jj(&["git", "init", "--colocate"]);
        std::fs::write(env.repo_dir.join("src/kept.rs"), "v1\n").expect("write kept");
        std::fs::write(env.repo_dir.join("src/gone.rs"), "bye\n").expect("write gone");
        std::fs::write(env.repo_dir.join(".gitignore"), "ignored.log\n").expect("write gitignore");
        env.run_jj(&["commit", "-m", "initial"]);

        // Capture the operation ID before live edits and status query.
        let op_before = env.run_jj(&[
            "--no-pager",
            "--ignore-working-copy",
            "op",
            "log",
            "--no-graph",
            "--limit",
            "1",
            "-T",
            "id",
        ]);

        // Make live filesystem edits WITHOUT running `jj` so `@` snapshot stays stale.
        std::fs::write(env.repo_dir.join("src/kept.rs"), "v2-live\n").expect("modify kept");
        std::fs::remove_file(env.repo_dir.join("src/gone.rs")).expect("delete gone");
        std::fs::write(env.repo_dir.join("src/fresh.rs"), "brand new\n").expect("add fresh");
        std::fs::write(env.repo_dir.join("ignored.log"), "noise\n").expect("write ignored");

        let res = env.repo().status().await.expect("jj status");
        let by_path: std::collections::BTreeMap<_, _> = res
            .files
            .into_iter()
            .map(|e| (e.path, e.status))
            .collect();
        assert_eq!(by_path.get("src/kept.rs"), Some(&VcsFileStatus::Modified));
        assert_eq!(by_path.get("src/gone.rs"), Some(&VcsFileStatus::Deleted));
        assert_eq!(by_path.get("src/fresh.rs"), Some(&VcsFileStatus::Added));
        assert!(
            !by_path.contains_key("ignored.log"),
            "ignored files must not be reported: {by_path:?}"
        );

        let op_after = env.run_jj(&[
            "--no-pager",
            "--ignore-working-copy",
            "op",
            "log",
            "--no-graph",
            "--limit",
            "1",
            "-T",
            "id",
        ]);
        assert_eq!(
            op_before.trim(),
            op_after.trim(),
            "get_vcs_status must remain 100% read-only and never advance the JJ op log"
        );
    }

    #[tokio::test]
    async fn jj_status_and_diff_propagate_live_staging_and_capability_errors() {
        let env = IsolatedVcsEnv::new("pt-jj-live-error");
        std::fs::create_dir_all(env.repo_dir.join("src")).expect("create src dir");

        env.run_jj(&["git", "init", "--colocate"]);
        std::fs::write(env.repo_dir.join("src/kept.rs"), "v1\n").expect("write kept");
        env.run_jj(&["commit", "-m", "initial"]);

        // 1. Deterministic live staging failure after resolve_live_target succeeds:
        //    both status and diff must propagate the exact CommandFailed error rather
        //    than falling back to a stale clean `@` snapshot.
        let mut status_repo = env.repo();
        status_repo.fail_live_staging = Some("fatal: simulated staging failure".to_string());
        match status_repo.status().await {
            Err(FleetError::CommandFailed {
                command,
                status,
                stderr,
            }) => {
                assert_eq!(command, "git add -A");
                assert_eq!(status, Some(128));
                assert_eq!(stderr, "fatal: simulated staging failure");
            }
            other => panic!("expected staging CommandFailed from status, got: {other:?}"),
        }

        let mut diff_repo = env.repo();
        diff_repo.fail_live_staging = Some("fatal: simulated staging failure".to_string());
        match diff_repo.diff(&VcsDiffSpec::WorkingCopy, None).await {
            Err(FleetError::CommandFailed {
                command,
                status,
                stderr,
            }) => {
                assert_eq!(command, "git add -A");
                assert_eq!(status, Some(128));
                assert_eq!(stderr, "fatal: simulated staging failure");
            }
            other => panic!("expected staging CommandFailed from diff, got: {other:?}"),
        }

        // 2. Unexpected `jj sparse list` failure must propagate in BOTH status and diff.
        let mut sparse_status_repo = env.repo();
        sparse_status_repo.fail_jj_subcommand = Some((
            "sparse".to_string(),
            "Internal error: corrupt sparse patterns".to_string(),
        ));
        match sparse_status_repo.status().await {
            Err(FleetError::CommandFailed {
                command, stderr, ..
            }) => {
                assert_eq!(command, "jj sparse");
                assert_eq!(stderr, "Internal error: corrupt sparse patterns");
            }
            other => panic!("expected sparse CommandFailed from status, got: {other:?}"),
        }

        let mut sparse_diff_repo = env.repo();
        sparse_diff_repo.fail_jj_subcommand = Some((
            "sparse".to_string(),
            "Internal error: corrupt sparse patterns".to_string(),
        ));
        match sparse_diff_repo.diff(&VcsDiffSpec::WorkingCopy, None).await {
            Err(FleetError::CommandFailed {
                command, stderr, ..
            }) => {
                assert_eq!(command, "jj sparse");
                assert_eq!(stderr, "Internal error: corrupt sparse patterns");
            }
            other => panic!("expected sparse CommandFailed from diff, got: {other:?}"),
        }

        // 3. Unexpected `jj git root` failure (not a "not backed by git" message)
        //    must propagate in BOTH status and diff.
        let mut git_root_status_repo = env.repo();
        git_root_status_repo.fail_jj_subcommand = Some((
            "git".to_string(),
            "Internal error: failed to open repo config".to_string(),
        ));
        match git_root_status_repo.status().await {
            Err(FleetError::CommandFailed {
                command, stderr, ..
            }) => {
                assert_eq!(command, "jj git");
                assert_eq!(stderr, "Internal error: failed to open repo config");
            }
            other => panic!("expected git CommandFailed from status, got: {other:?}"),
        }

        let mut git_root_diff_repo = env.repo();
        git_root_diff_repo.fail_jj_subcommand = Some((
            "git".to_string(),
            "Internal error: failed to open repo config".to_string(),
        ));
        match git_root_diff_repo.diff(&VcsDiffSpec::WorkingCopy, None).await {
            Err(FleetError::CommandFailed {
                command, stderr, ..
            }) => {
                assert_eq!(command, "jj git");
                assert_eq!(stderr, "Internal error: failed to open repo config");
            }
            other => panic!("expected git CommandFailed from diff, got: {other:?}"),
        }
    }
}

//! Safe `jj diff --git` execution and deterministic unified-diff parsing.

use std::path::Path;

use pt_bridge::{
    DiffFileStatus, DiffLineKind, JjDiffDocument, JjDiffFile, JjDiffHunk, JjDiffLine, JjDiffSide,
    JjDiffSpec, JjFileLinesResponse,
};

/// Maximum number of lines returned by a single `jj_file_lines` request.
pub const MAX_JJ_FILE_LINES_PER_REQUEST: u32 = 200;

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

fn spec_label(spec: &JjDiffSpec) -> String {
    match spec {
        JjDiffSpec::WorkingCopy => "working copy (@)".to_string(),
        JjDiffSpec::Revision { rev } => rev.clone(),
        JjDiffSpec::Range { from, to } => format!("{from}..{to}"),
    }
}

fn build_diff_args(
    repo_cwd: &str,
    spec: &JjDiffSpec,
    paths: Option<&[String]>,
) -> Result<Vec<String>, FleetError> {
    let repo = validate_operand(repo_cwd, "repository path")?;
    let mut args = vec![
        "--no-pager".to_string(),
        "-R".to_string(),
        repo,
        "diff".to_string(),
        "--git".to_string(),
    ];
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

fn decode_git_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        let inner = &trimmed[1..trimmed.len() - 1];
        let mut out = String::new();
        let mut chars = inner.chars().peekable();
        while let Some(ch) = chars.next() {
            if ch != '\\' {
                out.push(ch);
                continue;
            }
            match chars.next() {
                Some('n') => out.push('\n'),
                Some('t') => out.push('\t'),
                Some('r') => out.push('\r'),
                Some('\\') => out.push('\\'),
                Some('"') => out.push('"'),
                Some('a') => out.push('\u{0007}'),
                Some('b') => out.push('\u{0008}'),
                Some('f') => out.push('\u{000c}'),
                Some('v') => out.push('\u{000b}'),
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
                        out.push(byte as char);
                    }
                }
                Some(other) => out.push(other),
                None => break,
            }
        }
        out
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
        files,
    }
}

/// Run `jj --no-pager -R <repo> diff --git` locally in a child process.
pub async fn get_jj_diff(
    repo_cwd: impl AsRef<Path>,
    spec: &JjDiffSpec,
    paths: Option<&[String]>,
) -> Result<JjDiffDocument, FleetError> {
    let repo_path = repo_cwd.as_ref();
    let repo_str = repo_path
        .to_str()
        .ok_or_else(|| FleetError::InvalidArgument("repository path is not UTF-8".to_string()))?;
    let args = build_diff_args(repo_str, spec, paths)?;
    let jj_bin = resolve_executable(Path::new("jj"), "jj");
    let mut command = tokio::process::Command::new(&jj_bin);
    apply_augmented_path(&mut command);
    let output = command
        .args(&args)
        .current_dir(repo_path)
        .output()
        .await
        .map_err(|error| FleetError::Spawn(format!("jj: {error}")))?;
    if !output.status.success() {
        return Err(FleetError::CommandFailed {
            command: format!("jj {}", args.join(" ")),
            status: output.status.code(),
            stderr: String::from_utf8_lossy(&output.stderr).trim().to_string(),
        });
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    Ok(parse_git_unified_diff(spec_label(spec), &stdout))
}

/// Run `jj --no-pager -R <repo> diff --git` on a remote host through [`SshRunner`].
pub async fn get_jj_diff_remote(
    runner: &dyn SshRunner,
    alias: &str,
    repo_cwd: &str,
    spec: &JjDiffSpec,
    paths: Option<&[String]>,
) -> Result<JjDiffDocument, FleetError> {
    let args = build_diff_args(repo_cwd, spec, paths)?;
    let mut command = String::from(REMOTE_PATH_EXPORT_PREFIX);
    command.push_str("jj");
    for arg in &args {
        command.push(' ');
        command.push_str(&shell_quote(arg));
    }
    let output = runner.run_command(alias, &command).await?;
    if output.status != Some(0) {
        return Err(FleetError::CommandFailed {
            command: format!("ssh {alias} jj diff"),
            status: output.status,
            stderr: output.stderr.trim().to_string(),
        });
    }
    Ok(parse_git_unified_diff(spec_label(spec), &output.stdout))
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
        (JjDiffSpec::Revision { rev }, JjDiffSide::New) => validate_operand(rev, "revision"),
        (JjDiffSpec::Revision { rev }, JjDiffSide::Old) => {
            let valid = validate_operand(rev, "revision")?;
            Ok(format!("parents({valid})"))
        }
        (JjDiffSpec::Range { to, .. }, JjDiffSide::New) => {
            validate_operand(to, "range end revision")
        }
        (JjDiffSpec::Range { from, .. }, JjDiffSide::Old) => {
            validate_operand(from, "range start revision")
        }
    }
}

fn build_file_show_args(
    repo_cwd: &str,
    spec: &JjDiffSpec,
    side: JjDiffSide,
    path: &str,
) -> Result<(Vec<String>, String), FleetError> {
    let repo = validate_operand(repo_cwd, "repository path")?;
    let rev = resolve_file_show_rev(spec, side)?;
    let rel_path = validate_repo_rel_path(path)?;
    let args = vec![
        "--no-pager".to_string(),
        "-R".to_string(),
        repo,
        "file".to_string(),
        "show".to_string(),
        "-r".to_string(),
        rev,
        "--".to_string(),
        rel_path.clone(),
    ];
    Ok((args, rel_path))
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

/// Read a bounded 1-based inclusive line slice of a file via `jj file show`.
pub async fn jj_file_lines(
    repo_cwd: impl AsRef<Path>,
    spec: &JjDiffSpec,
    side: JjDiffSide,
    path: &str,
    start_line: u32,
    end_line: u32,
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
    let (args, rel_path) = build_file_show_args(repo_str, spec, side, path)?;
    let jj_bin = resolve_executable(Path::new("jj"), "jj");
    let mut command = tokio::process::Command::new(&jj_bin);
    apply_augmented_path(&mut command);
    let output = command
        .args(&args)
        .current_dir(repo_path)
        .output()
        .await
        .map_err(|error| FleetError::Spawn(format!("jj: {error}")))?;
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
pub async fn jj_file_lines_remote(
    runner: &dyn SshRunner,
    alias: &str,
    repo_cwd: &str,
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
    let (args, rel_path) = build_file_show_args(repo_cwd, spec, side, path)?;
    let mut command = String::from(REMOTE_PATH_EXPORT_PREFIX);
    command.push_str("jj");
    for arg in &args {
        command.push(' ');
        command.push_str(&shell_quote(arg));
    }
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

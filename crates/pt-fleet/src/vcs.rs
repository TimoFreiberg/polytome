
use std::path::{Path, PathBuf};
use pt_bridge::{
    VcsDiffDocument, VcsSnapshot, VcsDiffSide,
    VcsDiffSpec, VcsFileLinesResponse, VcsStatusResponse,
};

/// Maximum number of lines returned by a single `vcs_file_lines` request.
pub const MAX_VCS_FILE_LINES_PER_REQUEST: u32 = 200;
/// Maximum total file bytes scanned when expanding VCS context lines.
pub const MAX_VCS_FILE_BYTES: usize = 8 * 1024 * 1024;
/// Maximum total bytes retained across the returned line slice.
pub const MAX_VCS_SLICE_BYTES: usize = 2 * 1024 * 1024;

use crate::env::{apply_augmented_path, resolve_executable, REMOTE_PATH_EXPORT_PREFIX};
use crate::error::FleetError;
use crate::ssh::SshRunner;
pub(crate) fn validate_operand(value: &str, label: &str) -> Result<String, FleetError> {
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

struct StreamingLineSlicer {
    path: String,
    start_line: u32,
    end_line: u32,
    effective_end: u32,
    max_bytes: usize,
    max_slice_bytes: usize,
    total_bytes: usize,
    slice_bytes: usize,
    decoded_slice_bytes: usize,
    current_line: u32,
    current_line_has_bytes: bool,
    current_buf: Vec<u8>,
    lines: Vec<String>,
    completed_lines: u32,
}

impl StreamingLineSlicer {
    fn new(path: String, start_line: u32, end_line: u32) -> Result<Self, FleetError> {
        Self::with_limits(
            path,
            start_line,
            end_line,
            MAX_VCS_FILE_BYTES,
            MAX_VCS_SLICE_BYTES,
        )
    }

    fn with_limits(
        path: String,
        start_line: u32,
        end_line: u32,
        max_bytes: usize,
        max_slice_bytes: usize,
    ) -> Result<Self, FleetError> {
        if start_line == 0 || end_line == 0 || end_line < start_line {
            return Err(FleetError::InvalidArgument(format!(
                "invalid line range {start_line}..={end_line}"
            )));
        }
        let effective_end = start_line
            .saturating_add(MAX_VCS_FILE_LINES_PER_REQUEST - 1)
            .min(end_line);
        Ok(Self {
            path,
            start_line,
            end_line,
            effective_end,
            max_bytes,
            max_slice_bytes,
            total_bytes: 0,
            slice_bytes: 0,
            decoded_slice_bytes: 0,
            current_line: 1,
            current_line_has_bytes: false,
            current_buf: Vec::new(),
            lines: Vec::new(),
            completed_lines: 0,
        })
    }

    #[inline]
    fn in_range(&self) -> bool {
        self.current_line >= self.start_line && self.current_line <= self.effective_end
    }

    fn flush_in_range_line(&mut self) -> Result<(), FleetError> {
        while self.current_buf.last() == Some(&b'\r') {
            self.current_buf.pop();
        }
        let decoded = String::from_utf8_lossy(&self.current_buf).into_owned();
        self.current_buf.clear();
        self.decoded_slice_bytes = self.decoded_slice_bytes.saturating_add(decoded.len());
        if self.decoded_slice_bytes > self.max_slice_bytes {
            return Err(FleetError::InvalidArgument(format!(
                "requested line slice exceeds maximum size of {} bytes",
                self.max_slice_bytes
            )));
        }
        self.lines.push(decoded);
        Ok(())
    }

    fn push(&mut self, chunk: &[u8]) -> Result<(), FleetError> {
        self.total_bytes = self.total_bytes.saturating_add(chunk.len());
        if self.total_bytes > self.max_bytes {
            return Err(FleetError::InvalidArgument(format!(
                "file exceeds maximum size of {} bytes",
                self.max_bytes
            )));
        }
        let mut rest = chunk;
        while !rest.is_empty() {
            let nl = rest.iter().position(|&b| b == b'\n');
            let segment = match nl {
                Some(idx) => &rest[..idx],
                None => rest,
            };
            if !segment.is_empty() {
                if self.in_range() {
                    self.slice_bytes = self.slice_bytes.saturating_add(segment.len());
                    if self.slice_bytes > self.max_slice_bytes {
                        return Err(FleetError::InvalidArgument(format!(
                            "requested line slice exceeds maximum size of {} bytes",
                            self.max_slice_bytes
                        )));
                    }
                    self.current_buf.extend_from_slice(segment);
                }
                self.current_line_has_bytes = true;
            }
            if let Some(idx) = nl {
                if self.in_range() {
                    self.flush_in_range_line()?;
                }
                self.completed_lines = self.completed_lines.saturating_add(1);
                self.current_line = self.current_line.saturating_add(1);
                self.current_line_has_bytes = false;
                rest = &rest[idx + 1..];
            } else {
                break;
            }
        }
        Ok(())
    }

    fn finish(mut self) -> Result<VcsFileLinesResponse, FleetError> {
        if self.current_line_has_bytes {
            if self.in_range() {
                self.flush_in_range_line()?;
            }
            self.completed_lines = self.completed_lines.saturating_add(1);
        }
        let total_lines = self.completed_lines;
        if total_lines == 0 || self.start_line > total_lines {
            return Ok(VcsFileLinesResponse {
                path: self.path,
                start_line: self.start_line,
                end_line: self.start_line.saturating_sub(1),
                lines: Vec::new(),
                total_lines,
                truncated: false,
                has_more: false,
            });
        }
        let clamped_end = self.effective_end.min(total_lines);
        let truncated = self.effective_end < self.end_line && clamped_end < total_lines;
        let has_more = clamped_end < total_lines;
        Ok(VcsFileLinesResponse {
            path: self.path,
            start_line: self.start_line,
            end_line: clamped_end,
            lines: self.lines,
            total_lines,
            truncated,
            has_more,
        })
    }
}

#[cfg(test)]
fn slice_file_lines(
    path: String,
    content: &str,
    start_line: u32,
    end_line: u32,
) -> Result<VcsFileLinesResponse, FleetError> {
    let mut slicer = StreamingLineSlicer::new(path, start_line, end_line)?;
    slicer.push(content.as_bytes())?;
    slicer.finish()
}

use crate::jj::shell_quote;
use crate::{git,jj};
use std::ops::RangeInclusive;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum VcsKind {
    Jj,
    Git,
}

pub(crate) struct Repo<'a> {
    pub path: PathBuf,
    pub remote: Option<(&'a dyn SshRunner, &'a str)>,
    pub kind: Option<VcsKind>,
    #[cfg(test)]
    pub(crate) env_overrides: Vec<(String, String)>,
    #[cfg(test)]
    pub(crate) fail_jj_subcommand: Option<(String, String)>,
    #[cfg(test)]
    pub(crate) fail_live_staging: Option<String>,
}

impl<'a> Repo<'a> {
    fn local(path: impl AsRef<Path>) -> Self {
        Self {
            path: path.as_ref().into(),
            remote: None,
            kind: None,
            #[cfg(test)]
            env_overrides: Vec::new(),
            #[cfg(test)]
            fail_jj_subcommand: None,
            #[cfg(test)]
            fail_live_staging: None,
        }
    }

    #[cfg(test)]
    pub(crate) fn local_with_env(
        path: impl AsRef<Path>,
        env_overrides: Vec<(String, String)>,
    ) -> Self {
        Self {
            path: path.as_ref().into(),
            remote: None,
            kind: None,
            env_overrides,
            fail_jj_subcommand: None,
            fail_live_staging: None,
        }
    }

    pub fn remote(runner: &'a dyn SshRunner, alias: &'a str, path: &str) -> Self {
        Self {
            path: path.into(),
            remote: Some((runner, alias)),
            kind: None,
            #[cfg(test)]
            env_overrides: Vec::new(),
            #[cfg(test)]
            fail_jj_subcommand: None,
            #[cfg(test)]
            fail_live_staging: None,
        }
    }

    pub(crate) fn env_overrides(&self) -> &[(String, String)] {
        #[cfg(test)]
        {
            &self.env_overrides
        }
        #[cfg(not(test))]
        {
            &[]
        }
    }

    async fn run(&self,bin:&str,args:&[&str],diff:bool)->Result<String,FleetError> {
        let (status,stdout,stderr)=if let Some((runner,alias))=self.remote {
            let path=validate_operand(&self.path.to_string_lossy(),"repository path")?;
            let env_prefix = if bin == "git" {
                git::REMOTE_GIT_ENV_UNSET
            } else {
                ""
            };
            let mut command=format!("{REMOTE_PATH_EXPORT_PREFIX}{env_prefix}cd -P -- {} && {bin}",shell_quote(&path));
            for arg in args {
                command.push(' ');
                command.push_str(&shell_quote(arg));
            }
            let out=if diff { runner.run_diff(alias,&command).await? } else { runner.run_command(alias,&command).await? };
            (out.status,out.stdout,out.stderr)
        } else {
            #[cfg(test)]
            let has_path_override = self.env_overrides.iter().any(|(k, _)| k == "PATH");
            #[cfg(not(test))]
            let has_path_override = false;
            let resolved_bin = if has_path_override {
                PathBuf::from(bin)
            } else {
                resolve_executable(Path::new(bin), bin)
            };
            let mut cmd=tokio::process::Command::new(&resolved_bin);
            apply_augmented_path(&mut cmd);
            if bin == "git" {
                git::clear_inherited_git_env(&mut cmd);
            }
            #[cfg(test)]
            for (k, v) in &self.env_overrides {
                cmd.env(k, v);
            }
            cmd.current_dir(&self.path).args(args).kill_on_drop(true);
            let out=if diff {jj::run_diff(&mut cmd).await?} else {cmd.output().await?};
            (out.status.code(), String::from_utf8_lossy(&out.stdout).into_owned(),String::from_utf8_lossy(&out.stderr).into_owned())
        };
        if status!=Some(0) {
            return Err(FleetError::CommandFailed{command:format!("{bin} {}",args.first().unwrap_or(&"")),status,stderr:stderr.trim().into()});
        }
        Ok(stdout)
    }

    pub async fn jj(&self,op:Option<&str>,args:&[&str])->Result<String,FleetError> {
        #[cfg(test)]
        if let Some((subcmd, stderr)) = &self.fail_jj_subcommand {
            if args.first().copied() == Some(subcmd.as_str()) {
                return Err(FleetError::CommandFailed {
                    command: format!("jj {subcmd}"),
                    status: Some(1),
                    stderr: stderr.clone(),
                });
            }
        }
        let mut flags=vec!["--no-pager","--ignore-working-copy","--color","never"];
        if let Some(id)=op { flags.extend(["--at-operation",id]); }
        flags.extend(args);
        self.run("jj",&flags,args.first()==Some(&"diff")).await
    }

    pub async fn git(&self,args:&[&str])->Result<String,FleetError> {
        let mut flags=vec!["--no-optional-locks","--no-pager","-c","core.fsmonitor=false","-c","core.hooksPath=/dev/null"];
        flags.extend(args);
        self.run("git",&flags,args.first()==Some(&"diff")).await
    }

    pub async fn shell(&self,script:&str,args:&[&str],diff:bool)->Result<String,FleetError> {
        let mut flags=vec!["-c",script,"pt-vcs"];
        flags.extend(args);
        self.run("sh",&flags,diff).await
    }

    async fn run_lines(
        &self,
        bin: &str,
        args: &[&str],
        path: String,
        start_line: u32,
        end_line: u32,
    ) -> Result<VcsFileLinesResponse, FleetError> {
        let mut slicer = StreamingLineSlicer::new(path, start_line, end_line)?;
        let (status, stderr) = if let Some((runner, alias)) = self.remote {
            let repo_path = validate_operand(&self.path.to_string_lossy(), "repository path")?;
            let env_prefix = if bin == "git" {
                git::REMOTE_GIT_ENV_UNSET
            } else {
                ""
            };
            let mut command = format!(
                "{REMOTE_PATH_EXPORT_PREFIX}{env_prefix}cd -P -- {} && {bin}",
                shell_quote(&repo_path)
            );
            for arg in args {
                command.push(' ');
                command.push_str(&shell_quote(arg));
            }
            let out = runner
                .run_command_stream(alias, &command, &mut |chunk| slicer.push(chunk))
                .await?;
            (out.status, out.stderr)
        } else {
            #[cfg(test)]
            let has_path_override = self.env_overrides.iter().any(|(k, _)| k == "PATH");
            #[cfg(not(test))]
            let has_path_override = false;
            let resolved_bin = if has_path_override {
                PathBuf::from(bin)
            } else {
                resolve_executable(Path::new(bin), bin)
            };
            let mut cmd = tokio::process::Command::new(&resolved_bin);
            apply_augmented_path(&mut cmd);
            if bin == "git" {
                git::clear_inherited_git_env(&mut cmd);
            }
            #[cfg(test)]
            for (k, v) in &self.env_overrides {
                cmd.env(k, v);
            }
            cmd.current_dir(&self.path).args(args).kill_on_drop(true);
            let (status, stderr) =
                jj::run_stream(&mut cmd, bin, |chunk| slicer.push(chunk)).await?;
            (status, String::from_utf8_lossy(&stderr).into_owned())
        };
        if status != Some(0) {
            return Err(FleetError::CommandFailed {
                command: format!("{bin} {}", args.first().unwrap_or(&"")),
                status,
                stderr: stderr.trim().into(),
            });
        }
        slicer.finish()
    }

    pub async fn jj_lines(
        &self,
        op: Option<&str>,
        args: &[&str],
        path: String,
        start_line: u32,
        end_line: u32,
    ) -> Result<VcsFileLinesResponse, FleetError> {
        #[cfg(test)]
        if let Some((subcmd, stderr)) = &self.fail_jj_subcommand {
            if args.first().copied() == Some(subcmd.as_str()) {
                return Err(FleetError::CommandFailed {
                    command: format!("jj {subcmd}"),
                    status: Some(1),
                    stderr: stderr.clone(),
                });
            }
        }
        let mut flags = vec!["--no-pager", "--ignore-working-copy", "--color", "never"];
        if let Some(id) = op {
            flags.extend(["--at-operation", id]);
        }
        flags.extend(args);
        self.run_lines("jj", &flags, path, start_line, end_line)
            .await
    }

    pub async fn git_lines(
        &self,
        args: &[&str],
        path: String,
        start_line: u32,
        end_line: u32,
    ) -> Result<VcsFileLinesResponse, FleetError> {
        let mut flags = vec![
            "--no-optional-locks",
            "--no-pager",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.hooksPath=/dev/null",
        ];
        flags.extend(args);
        self.run_lines("git", &flags, path, start_line, end_line)
            .await
    }

    pub async fn shell_lines(
        &self,
        script: &str,
        args: &[&str],
        path: String,
        start_line: u32,
        end_line: u32,
    ) -> Result<VcsFileLinesResponse, FleetError> {
        let mut flags = vec!["-c", script, "pt-vcs"];
        flags.extend(args);
        self.run_lines("sh", &flags, path, start_line, end_line)
            .await
    }

    async fn detect(mut self) -> Result<(Self, VcsKind), FleetError> {
        if let Some(kind) = self.kind {
            return Ok((self, kind));
        }
        let (root, kind) = match self.jj(None, &["root"]).await {
            Ok(root) => (root, VcsKind::Jj),
            Err(err) if should_fallback_to_git(&err, self.remote.is_some()) => (
                self.git(&["rev-parse", "--show-toplevel"]).await?,
                VcsKind::Git,
            ),
            Err(err) => return Err(err),
        };
        self.path = root.trim_end_matches(['\n', '\r']).into();
        self.kind = Some(kind);
        Ok((self, kind))
    }

    async fn registered(self) -> Result<(Self, VcsKind, Vec<(String, PathBuf)>), FleetError> {
        let (repo, kind) = self.detect().await?;
        let raw = match kind {
            VcsKind::Jj => repo.jj(None, &["workspace", "list", "-T", r#"root ++ "\0""#]).await?,
            VcsKind::Git => repo.git(&["worktree", "list", "--porcelain", "-z"]).await?,
        };
        let mut entries = Vec::new();
        for field in raw.split('\0') {
            let root = match kind {
                VcsKind::Jj => field,
                VcsKind::Git => {
                    if let Some(path) = field.strip_prefix("worktree ") {
                        path
                    } else {
                        continue;
                    }
                }
            };
            let path = Path::new(root);
            if !path.is_absolute() || path == repo.path {
                continue;
            }
            if repo.remote.is_none() && !path.is_dir() {
                continue;
            }
            let key = if path.parent() == Some(&repo.path.join(".workspaces")) {
                let name = path.file_name().unwrap().to_string_lossy();
                jj::validate_workspace_name(&name)?
            } else {
                root.into()
            };
            entries.push((key, path.to_owned()));
        }
        entries.sort();
        Ok((repo, kind, entries))
    }

    pub async fn workspaces(self) -> Result<Vec<String>, FleetError> {
        Ok(self.registered().await?.2.into_iter().map(|(key, _)| key).collect())
    }

    pub async fn select(self, workspace: Option<&str>) -> Result<Self, FleetError> {
        let Some(key) = workspace else { return Ok(self) };
        let remote = self.remote;
        let (origin, kind, entries) = self.registered().await?;
        let (_, path) = entries
            .into_iter()
            .find(|(k, _)| k == key)
            .ok_or_else(|| FleetError::InvalidArgument(format!("Unknown workspace: {key}")))?;
        if remote.is_none() {
            if path.to_string_lossy() != key {
                jj::resolve_local_jj_workspace(&origin.path, Some(key))?;
            }
            let canonical = std::fs::canonicalize(&path).map_err(|_| {
                FleetError::InvalidArgument(format!("Workspace path does not exist: {key}"))
            })?;
            if !canonical.is_dir() {
                return Err(FleetError::InvalidArgument(format!(
                    "Workspace is not a directory: {key}"
                )));
            }
            if canonical != path {
                return Err(FleetError::InvalidArgument(format!(
                    "Workspace path redirected: {key}"
                )));
            }
            let repo = Self {
                path: canonical,
                remote: None,
                kind: Some(kind),
                #[cfg(test)]
                env_overrides: origin.env_overrides.clone(),
                #[cfg(test)]
                fail_jj_subcommand: origin.fail_jj_subcommand.clone(),
                #[cfg(test)]
                fail_live_staging: origin.fail_live_staging.clone(),
            };
            verify_local_workspace_belongs_to_origin(&origin, &repo, kind, key).await?;
            return Ok(repo);
        }
        let repo = Self {
            path,
            remote,
            kind: Some(kind),
            #[cfg(test)]
            env_overrides: origin.env_overrides.clone(),
            #[cfg(test)]
            fail_jj_subcommand: origin.fail_jj_subcommand.clone(),
            #[cfg(test)]
            fail_live_staging: origin.fail_live_staging.clone(),
        };
        if repo.shell("pwd -P", &[], false).await?.trim_end() != repo.path.to_string_lossy() {
            return Err(FleetError::InvalidArgument("Workspace path changed".into()));
        }
        verify_remote_workspace_belongs_to_origin(&origin, &repo, kind, key).await?;
        Ok(repo)
    }

    pub async fn status(self) -> Result<VcsStatusResponse, FleetError> {
        let (repo, kind) = self.detect().await?;
        match kind {
            VcsKind::Jj => jj::status(&repo).await,
            VcsKind::Git => git::status(&repo).await,
        }
    }

    pub async fn diff(self, spec: &VcsDiffSpec, paths: Option<&[String]>) -> Result<VcsDiffDocument, FleetError> {
        match spec {
            VcsDiffSpec::Range { from, to } => {
                validate_operand(from, "from")?;
                validate_operand(to, "to")?;
            }
            VcsDiffSpec::Revision { rev } => {
                validate_operand(rev, "revision")?;
            }
            _ => {}
        }
        for path in paths.unwrap_or_default() {
            validate_operand(path, "path")?;
        }
        let (repo, kind) = self.detect().await?;
        match kind {
            VcsKind::Jj => jj::diff(&repo, spec, paths).await,
            VcsKind::Git => git::diff(&repo, spec, paths).await,
        }
    }

    pub async fn lines(
        self,
        pin: &VcsSnapshot,
        side: VcsDiffSide,
        path: &str,
        range: RangeInclusive<u32>,
    ) -> Result<VcsFileLinesResponse, FleetError> {
        let path = validate_repo_rel_path(path)?;
        if *range.start() == 0 || range.is_empty() {
            return Err(FleetError::InvalidArgument("Invalid line range".into()));
        }
        let (repo, kind) = self.detect().await?;
        let id = match side {
            VcsDiffSide::Old => &pin.resolved_from_commit,
            VcsDiffSide::New => &pin.resolved_to_commit,
        };
        let id = id
            .as_deref()
            .ok_or_else(|| FleetError::InvalidArgument("No unique context for a merged tree".into()))?;
        validate_id(id)?;
        let start_line = *range.start();
        let end_line = *range.end();
        if pin.live_side == Some(side) {
            let tree = pin
                .live_tree
                .as_deref()
                .ok_or_else(|| FleetError::InvalidArgument("Missing working tree snapshot".into()))?;
            validate_id(tree)?;
            git::live_file_lines(&repo, tree, id, &path, start_line, end_line).await
        } else if kind == VcsKind::Jj {
            let op = pin
                .operation_id
                .as_deref()
                .ok_or_else(|| FleetError::InvalidArgument("Missing jj operation".into()))?;
            validate_id(op)?;
            let rev_file = format!("root-file:{path}");
            repo.jj_lines(
                Some(op),
                &["file", "show", "-r", id, "--", &rev_file],
                path,
                start_line,
                end_line,
            )
            .await
        } else {
            let spec = format!("{id}:{path}");
            repo.git_lines(&["cat-file", "blob", &spec], path, start_line, end_line)
                .await
        }
    }
}

fn should_fallback_to_git(err: &FleetError, is_remote: bool) -> bool {
    match err {
        FleetError::Io(io_err) => io_err.kind() == std::io::ErrorKind::NotFound,
        FleetError::CommandFailed { status, stderr, .. } => {
            (is_remote && *status == Some(127)) || stderr.contains("There is no jj repo in")
        }
        _ => false,
    }
}

fn resolve_jj_repo_store(ws_root: &Path) -> Result<PathBuf, FleetError> {
    let dot_jj = ws_root.join(".jj");
    let repo_entry = dot_jj.join("repo");
    let meta = std::fs::symlink_metadata(&repo_entry).map_err(|_| {
        FleetError::InvalidArgument(format!(
            "Workspace is missing .jj/repo: {}",
            ws_root.display()
        ))
    })?;
    if meta.file_type().is_dir() {
        return std::fs::canonicalize(&repo_entry).map_err(|_| {
            FleetError::InvalidArgument(format!(
                "Workspace .jj/repo could not be resolved: {}",
                ws_root.display()
            ))
        });
    }
    if meta.file_type().is_file() {
        let raw = std::fs::read_to_string(&repo_entry).map_err(|_| {
            FleetError::InvalidArgument(format!(
                "Workspace .jj/repo pointer could not be read: {}",
                ws_root.display()
            ))
        })?;
        let target = raw.trim_end_matches(['\r', '\n']);
        let target_path = Path::new(target);
        let resolved = if target_path.is_absolute() {
            target_path.to_path_buf()
        } else {
            dot_jj.join(target_path)
        };
        return std::fs::canonicalize(&resolved).map_err(|_| {
            FleetError::InvalidArgument(format!(
                "Workspace .jj/repo pointer is invalid: {}",
                ws_root.display()
            ))
        });
    }
    Err(FleetError::InvalidArgument(format!(
        "Workspace .jj/repo has unexpected file type: {}",
        ws_root.display()
    )))
}

async fn verify_local_workspace_belongs_to_origin(
    origin: &Repo<'_>,
    candidate: &Repo<'_>,
    kind: VcsKind,
    key: &str,
) -> Result<(), FleetError> {
    if kind == VcsKind::Jj {
        let origin_store = resolve_jj_repo_store(&origin.path)?;
        let candidate_store = resolve_jj_repo_store(&candidate.path)?;
        if origin_store != candidate_store {
            return Err(FleetError::InvalidArgument(format!(
                "Workspace does not belong to repository: {key}"
            )));
        }
        let candidate_root = candidate.jj(None, &["root"]).await?;
        let canonical_root = std::fs::canonicalize(candidate_root.trim_end_matches(['\r', '\n']))
            .map_err(|_| {
                FleetError::InvalidArgument(format!(
                    "Workspace root could not be resolved: {key}"
                ))
            })?;
        if canonical_root != candidate.path {
            return Err(FleetError::InvalidArgument(format!(
                "Workspace root does not match selection: {key}"
            )));
        }
    } else {
        let origin_common = origin
            .git(&["rev-parse", "--path-format=absolute", "--git-common-dir"])
            .await?;
        let candidate_common = candidate
            .git(&["rev-parse", "--path-format=absolute", "--git-common-dir"])
            .await?;
        let origin_common =
            std::fs::canonicalize(origin_common.trim_end_matches(['\r', '\n'])).map_err(|_| {
                FleetError::InvalidArgument("Origin repository git common dir invalid".into())
            })?;
        let candidate_common =
            std::fs::canonicalize(candidate_common.trim_end_matches(['\r', '\n'])).map_err(
                |_| {
                    FleetError::InvalidArgument(format!(
                        "Workspace does not belong to repository: {key}"
                    ))
                },
            )?;
        if origin_common != candidate_common {
            return Err(FleetError::InvalidArgument(format!(
                "Workspace does not belong to repository: {key}"
            )));
        }
        let candidate_top = candidate
            .git(&["rev-parse", "--path-format=absolute", "--show-toplevel"])
            .await?;
        let candidate_top =
            std::fs::canonicalize(candidate_top.trim_end_matches(['\r', '\n'])).map_err(|_| {
                FleetError::InvalidArgument(format!(
                    "Workspace root could not be resolved: {key}"
                ))
            })?;
        if candidate_top != candidate.path {
            return Err(FleetError::InvalidArgument(format!(
                "Workspace root does not match selection: {key}"
            )));
        }
    }
    Ok(())
}

async fn verify_remote_workspace_belongs_to_origin(
    origin: &Repo<'_>,
    candidate: &Repo<'_>,
    kind: VcsKind,
    key: &str,
) -> Result<(), FleetError> {
    if kind == VcsKind::Jj {
        let candidate_root = candidate.jj(None, &["root"]).await?;
        if candidate_root.trim_end_matches(['\r', '\n']) != candidate.path.to_string_lossy() {
            return Err(FleetError::InvalidArgument(format!(
                "Workspace root does not match selection: {key}"
            )));
        }
        let ws_list = candidate
            .jj(None, &["workspace", "list", "-T", r#"root ++ "\0""#])
            .await?;
        if !ws_list
            .split('\0')
            .any(|root| root == origin.path.to_string_lossy())
        {
            return Err(FleetError::InvalidArgument(format!(
                "Workspace does not belong to repository: {key}"
            )));
        }
    } else {
        let origin_common = origin
            .git(&["rev-parse", "--path-format=absolute", "--git-common-dir"])
            .await?;
        let candidate_common = candidate
            .git(&["rev-parse", "--path-format=absolute", "--git-common-dir"])
            .await?;
        if origin_common.trim_end_matches(['\r', '\n'])
            != candidate_common.trim_end_matches(['\r', '\n'])
        {
            return Err(FleetError::InvalidArgument(format!(
                "Workspace does not belong to repository: {key}"
            )));
        }
        let candidate_top = candidate
            .git(&["rev-parse", "--path-format=absolute", "--show-toplevel"])
            .await?;
        if candidate_top.trim_end_matches(['\r', '\n']) != candidate.path.to_string_lossy() {
            return Err(FleetError::InvalidArgument(format!(
                "Workspace root does not match selection: {key}"
            )));
        }
    }
    Ok(())
}

fn validate_id(id:&str)->Result<(),FleetError>{
    if !matches!(id.len(),40|64|128) || !id.bytes().all(|b|b.is_ascii_hexdigit()) {
        return Err(FleetError::InvalidArgument("Invalid snapshot ID".into()));
    }
    Ok(())
}

pub async fn list_vcs_workspaces(path:impl AsRef<Path>)->Result<Vec<String>,FleetError>{
    Repo::local(path).workspaces().await
}
pub async fn resolve_vcs_workspace(path:impl AsRef<Path>,workspace:Option<&str>)->Result<PathBuf,FleetError>{
    Ok(Repo::local(path).select(workspace).await?.path)
}
pub async fn get_vcs_status(path:impl AsRef<Path>)->Result<VcsStatusResponse,FleetError>{
    Repo::local(path).status().await
}
pub async fn get_vcs_status_in_workspace(path:impl AsRef<Path>,workspace:Option<&str>)->Result<VcsStatusResponse,FleetError>{
    Repo::local(path).select(workspace).await?.status().await
}
pub async fn get_vcs_diff(path:impl AsRef<Path>,spec:&VcsDiffSpec,paths:Option<&[String]>)->Result<VcsDiffDocument,FleetError>{
    Repo::local(path).diff(spec,paths).await
}
pub async fn get_vcs_diff_in_workspace(path:impl AsRef<Path>,workspace:Option<&str>,spec:&VcsDiffSpec,paths:Option<&[String]>)->Result<VcsDiffDocument,FleetError>{
    Repo::local(path).select(workspace).await?.diff(spec,paths).await
}
pub async fn vcs_file_lines(repo:impl AsRef<Path>,snapshot:&VcsSnapshot,side:VcsDiffSide,path:&str,start:u32,end:u32)->Result<VcsFileLinesResponse,FleetError>{
    Repo::local(repo).lines(snapshot,side,path,start..=end).await
}
pub async fn vcs_file_lines_in_workspace(repo:impl AsRef<Path>,workspace:Option<&str>,snapshot:&VcsSnapshot,side:VcsDiffSide,path:&str,start:u32,end:u32)->Result<VcsFileLinesResponse,FleetError>{
    Repo::local(repo).select(workspace).await?.lines(snapshot,side,path,start..=end).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn should_fallback_to_git_only_for_missing_jj_or_non_jj_repo() {
        let not_found = FleetError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "jj not found",
        ));
        assert!(should_fallback_to_git(&not_found, false));
        assert!(should_fallback_to_git(&not_found, true));

        let perm_denied = FleetError::Io(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "denied",
        ));
        assert!(!should_fallback_to_git(&perm_denied, false));

        let no_jj_repo = FleetError::CommandFailed {
            command: "jj root".into(),
            status: Some(1),
            stderr: "Error: There is no jj repo in \".\"".into(),
        };
        assert!(should_fallback_to_git(&no_jj_repo, false));
        assert!(should_fallback_to_git(&no_jj_repo, true));

        let remote_missing = FleetError::CommandFailed {
            command: "jj root".into(),
            status: Some(127),
            stderr: "sh: jj: command not found".into(),
        };
        assert!(!should_fallback_to_git(&remote_missing, false));
        assert!(should_fallback_to_git(&remote_missing, true));

        let config_error = FleetError::CommandFailed {
            command: "jj root".into(),
            status: Some(1),
            stderr: "Config error: Failed to parse TOML".into(),
        };
        assert!(!should_fallback_to_git(&config_error, false));
        assert!(!should_fallback_to_git(&config_error, true));
    }

    #[test]
    fn slice_file_lines_streams_exact_range_total_lines_and_rejects_oversized_inputs() {
        // Basic range + CRLF + trailing newline + exact total_lines without storing out-of-range lines.
        let content = "line1\r\nline2\nline3\r\nline4\nline5";
        let resp = slice_file_lines("src/lib.rs".into(), content, 2, 4).expect("valid slice");
        assert_eq!(resp.path, "src/lib.rs");
        assert_eq!(resp.start_line, 2);
        assert_eq!(resp.end_line, 4);
        assert_eq!(resp.lines, vec!["line2", "line3", "line4"]);
        assert_eq!(resp.total_lines, 5);
        assert!(!resp.truncated);
        assert!(resp.has_more);

        // Streaming chunk boundaries splitting CRLF and lines must produce identical results.
        let mut slicer = StreamingLineSlicer::new("src/lib.rs".into(), 2, 4).expect("slicer");
        for chunk in content.as_bytes().chunks(3) {
            slicer.push(chunk).expect("push chunk");
        }
        let streamed = slicer.finish().expect("finish streamed slice");
        assert_eq!(streamed.lines, resp.lines);
        assert_eq!(streamed.total_lines, resp.total_lines);
        assert_eq!(streamed.end_line, resp.end_line);
        assert_eq!(streamed.has_more, resp.has_more);

        // Empty input and start_line > total_lines.
        let empty = slice_file_lines("empty.txt".into(), "", 1, 10).expect("empty");
        assert_eq!(empty.total_lines, 0);
        assert!(empty.lines.is_empty());
        assert_eq!(empty.end_line, 0);
        assert!(!empty.has_more);

        let past_end = slice_file_lines("short.txt".into(), "a\nb\n", 5, 10).expect("past end");
        assert_eq!(past_end.total_lines, 2);
        assert!(past_end.lines.is_empty());
        assert_eq!(past_end.end_line, 4);
        assert!(!past_end.has_more);

        // Request exceeding MAX_VCS_FILE_LINES_PER_REQUEST clamps and sets truncated = true.
        let many: String = (1..=250).map(|i| format!("row-{i}\n")).collect();
        let clamped = slice_file_lines("many.txt".into(), &many, 10, 240).expect("clamped");
        assert_eq!(clamped.start_line, 10);
        assert_eq!(clamped.end_line, 10 + MAX_VCS_FILE_LINES_PER_REQUEST - 1);
        assert_eq!(clamped.lines.len(), MAX_VCS_FILE_LINES_PER_REQUEST as usize);
        assert_eq!(clamped.total_lines, 250);
        assert!(clamped.truncated);
        assert!(clamped.has_more);

        // Oversized input exceeding MAX_VCS_FILE_BYTES is rejected cleanly.
        let oversized = "x".repeat(MAX_VCS_FILE_BYTES + 1);
        let err = slice_file_lines("huge.txt".into(), &oversized, 1, 1)
            .expect_err("oversized input must fail");
        assert!(matches!(err, FleetError::InvalidArgument(_)));

        // Oversized retained slice is rejected cleanly while out-of-range bytes are not buffered.
        let mut bounded =
            StreamingLineSlicer::with_limits("bounded.txt".into(), 2, 2, 1024, 16).expect("slicer");
        bounded.push(&vec![b'a'; 100]).expect("out-of-range line 1 ok");
        bounded.push(b"\n").expect("newline");
        let slice_err = bounded
            .push(&vec![b'b'; 32])
            .expect_err("in-range line exceeding max_slice_bytes must fail");
        assert!(matches!(slice_err, FleetError::InvalidArgument(_)));
    }

    #[test]
    fn streaming_line_slicer_enforces_slice_limit_after_lossy_utf8_expansion() {
        // Each invalid 0xFF byte expands to 3 bytes (U+FFFD) under lossy UTF-8 decoding.
        // Using MAX_VCS_SLICE_BYTES / 2 raw bytes stays under the raw limit (1 MiB < 2 MiB)
        // but expands to 3 MiB > MAX_VCS_SLICE_BYTES when decoded.
        let half_limit = MAX_VCS_SLICE_BYTES / 2;
        assert!(half_limit < MAX_VCS_SLICE_BYTES);
        assert!(half_limit * 3 > MAX_VCS_SLICE_BYTES);

        // Case 1: newline-terminated line rejected during push().
        let mut payload_nl = vec![0xFFu8; half_limit];
        payload_nl.push(b'\n');
        let mut slicer = StreamingLineSlicer::new("invalid-nl.bin".into(), 1, 1).expect("slicer");
        let err = slicer
            .push(&payload_nl)
            .expect_err("lossy UTF-8 expansion exceeding MAX_VCS_SLICE_BYTES must fail on push");
        match err {
            FleetError::InvalidArgument(msg) => {
                assert!(
                    msg.contains(&format!("maximum size of {MAX_VCS_SLICE_BYTES} bytes")),
                    "unexpected error message: {msg}"
                );
            }
            other => panic!("expected FleetError::InvalidArgument, got: {other:?}"),
        }

        // Case 2: final line without trailing newline rejected during finish().
        let payload_eof = vec![0xFFu8; half_limit];
        let mut slicer_eof =
            StreamingLineSlicer::new("invalid-eof.bin".into(), 1, 1).expect("slicer");
        slicer_eof
            .push(&payload_eof)
            .expect("raw bytes below MAX_VCS_SLICE_BYTES accepted before finish");
        let err_eof = slicer_eof
            .finish()
            .expect_err("lossy UTF-8 expansion exceeding MAX_VCS_SLICE_BYTES must fail on finish");
        assert!(matches!(err_eof, FleetError::InvalidArgument(_)));

        // Case 3: cumulative decoded bytes across multiple lines exceeding MAX_VCS_SLICE_BYTES.
        // Each line is 1/6 of the limit in raw bytes (1/2 of the limit after 3x lossy expansion):
        // line 1 -> 0.5x (fits), line 2 -> 1.0x (fits), line 3 -> 1.5x (fails, raw total 0.5x).
        let sixth_limit = MAX_VCS_SLICE_BYTES / 6;
        let mut line = vec![0xFFu8; sixth_limit];
        line.push(b'\n');
        let mut slicer_multi =
            StreamingLineSlicer::new("invalid-multi.bin".into(), 1, 3).expect("slicer");
        slicer_multi
            .push(&line)
            .expect("first line decoded size (~0.5x limit) fits");
        slicer_multi
            .push(&line)
            .expect("second line cumulative decoded size (~1.0x limit) fits");
        let err_multi = slicer_multi
            .push(&line)
            .expect_err("third line cumulative decoded size (~1.5x limit) must fail");
        assert!(matches!(err_multi, FleetError::InvalidArgument(_)));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn remote_shell_lines_streams_and_kills_ssh_early_on_oversized_stdout() {
        use std::os::unix::fs::PermissionsExt;
        use std::time::Duration;

        struct FakeSshBinRunner {
            ssh_bin: PathBuf,
        }

        impl SshRunner for FakeSshBinRunner {
            fn run_command<'a>(
                &'a self,
                _alias: &'a str,
                _command: &'a str,
            ) -> crate::ssh::BoxFuture<'a, Result<crate::ssh::SshOutput, FleetError>> {
                Box::pin(async {
                    panic!("shell_lines must use run_command_stream, not buffered run_command")
                })
            }

            fn run_command_stream<'a>(
                &'a self,
                alias: &'a str,
                command: &'a str,
                on_stdout: &'a mut (dyn FnMut(&[u8]) -> Result<(), FleetError> + Send),
            ) -> crate::ssh::BoxFuture<'a, Result<crate::ssh::SshStreamStatus, FleetError>>
            {
                Box::pin(async move {
                    crate::ssh::run_ssh_command_stream(
                        self.ssh_bin.as_os_str(),
                        alias,
                        command,
                        on_stdout,
                    )
                    .await
                })
            }

            fn open_tunnel<'a>(
                &'a self,
                _alias: &'a str,
                _remote_port: u16,
            ) -> crate::ssh::BoxFuture<'a, Result<Box<dyn crate::ssh::TunnelStream>, FleetError>>
            {
                Box::pin(async { Err(FleetError::Ssh("not implemented".to_string())) })
            }
        }

        let dir = std::env::temp_dir().join(format!(
            "pt-fleet-vcs-stream-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let pidfile = dir.join("ssh.pid");
        let pidtmp = dir.join("ssh.pid.tmp");
        let fake_ssh = dir.join("ssh");
        // Emit an unbounded stdout stream so a buffering implementation would hang or OOM.
        let script = format!(
            "#!/bin/sh\nif [ \"$1\" = \"-G\" ]; then exit 0; fi\necho $$ > '{tmp}'\nmv '{tmp}' '{pid}'\nexec yes 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'\n",
            tmp = pidtmp.display(),
            pid = pidfile.display(),
        );
        std::fs::write(&fake_ssh, script).expect("write fake ssh");
        std::fs::set_permissions(&fake_ssh, std::fs::Permissions::from_mode(0o755))
            .expect("chmod fake ssh");

        let runner = FakeSshBinRunner { ssh_bin: fake_ssh };
        let repo = Repo::remote(&runner, "stream-host", "/srv/repo");

        let err = tokio::time::timeout(
            Duration::from_secs(10),
            repo.shell_lines("ignored", &[], "huge.txt".to_string(), 1, 5),
        )
        .await
        .expect("shell_lines must terminate early instead of buffering infinite stdout")
        .expect_err("oversized remote file must return a size-limit error");

        match err {
            FleetError::InvalidArgument(msg) => {
                assert!(
                    msg.contains(&format!("maximum size of {MAX_VCS_FILE_BYTES} bytes")),
                    "unexpected size-limit error message: {msg}"
                );
            }
            other => panic!("expected FleetError::InvalidArgument, got: {other:?}"),
        }

        let pid: i32 = std::fs::read_to_string(&pidfile)
            .expect("fake ssh should have recorded its pid before streaming")
            .trim()
            .parse()
            .expect("valid pid");
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        loop {
            let rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
            let errno = std::io::Error::last_os_error().raw_os_error();
            if rc == -1 && errno == Some(libc::ESRCH) {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "streamed ssh child pid {pid} still alive after early termination"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        let _ = std::fs::remove_dir_all(&dir);
    }
}

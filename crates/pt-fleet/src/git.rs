
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

/// Git's well-known empty tree OIDs, used when JJ's virtual root commit (`0000...`),
/// a Git root commit, or an unborn HEAD is the diff base.
const GIT_EMPTY_TREE_SHA1: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const GIT_EMPTY_TREE_SHA256: &str =
    "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321";

/// Git routing and configuration environment variables that could redirect reads/writes
/// outside the target repository or isolated temporary object store.
pub(crate) const GIT_ENV_OVERRIDES: &[&str] = &[
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_COMMON_DIR",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_CONFIG",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM",
    "GIT_CONFIG_NOSYSTEM",
    "GIT_TEMPLATE_DIR",
    "GIT_NAMESPACE",
    "GIT_SUPER_PREFIX",
    "GIT_PREFIX",
    "GIT_SHALLOW_FILE",
    "GIT_GRAFT_FILE",
    "GIT_REPLACE_REF_BASE",
    "GIT_NO_REPLACE_OBJECTS",
    "GIT_LITERAL_PATHSPECS",
    "GIT_GLOB_PATHSPECS",
    "GIT_NOGLOB_PATHSPECS",
    "GIT_ICASE_PATHSPECS",
];

pub(crate) const REMOTE_GIT_ENV_UNSET: &str = "unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT GIT_CONFIG_GLOBAL GIT_CONFIG_SYSTEM GIT_CONFIG_NOSYSTEM GIT_TEMPLATE_DIR GIT_NAMESPACE GIT_SUPER_PREFIX GIT_PREFIX GIT_SHALLOW_FILE GIT_GRAFT_FILE GIT_REPLACE_REF_BASE GIT_NO_REPLACE_OBJECTS GIT_LITERAL_PATHSPECS GIT_GLOB_PATHSPECS GIT_NOGLOB_PATHSPECS GIT_ICASE_PATHSPECS; ";

pub(crate) fn clear_inherited_git_env(cmd: &mut tokio::process::Command) {
    for var in GIT_ENV_OVERRIDES {
        cmd.env_remove(var);
    }
}

fn empty_tree_oid(object_format: &str) -> Result<&'static str, FleetError> {
    match object_format {
        "sha1" => Ok(GIT_EMPTY_TREE_SHA1),
        "sha256" => Ok(GIT_EMPTY_TREE_SHA256),
        other => Err(FleetError::InvalidArgument(format!(
            "Unsupported Git object format: {other}"
        ))),
    }
}

const MAX_TEMP_DIFF_DIR_ATTEMPTS: usize = 64;

static TEMP_DIFF_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug)]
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

use crate::env::{apply_augmented_path, resolve_executable};
use crate::error::FleetError;
use crate::vcs::Repo;
use pt_bridge::{
    VcsCommitSummary, VcsDiffDocument, VcsDiffSide, VcsDiffSpec, VcsFileStatus, VcsStatusEntry,
    VcsStatusResponse,
};
fn git_command_failed(args: &[&str], out: &std::process::Output) -> FleetError {
    FleetError::CommandFailed {
        command: format!("git {}", args.join(" ")),
        status: out.status.code(),
        stderr: String::from_utf8_lossy(&out.stderr).trim().to_string(),
    }
}

fn lookup_env_override(env_overrides: &[(String, String)], key: &str) -> Option<std::ffi::OsString> {
    if let Some((_, val)) = env_overrides.iter().rev().find(|(k, _)| k == key) {
        return (!val.is_empty()).then(|| std::ffi::OsString::from(val));
    }
    std::env::var_os(key).filter(|v| !v.is_empty())
}

async fn resolve_effective_excludes_file(
    git_bin: &Path,
    repo_path: &Path,
    real_git_dir: &Path,
    env_overrides: &[(String, String)],
) -> Option<PathBuf> {
    let mut cmd = tokio::process::Command::new(git_bin);
    apply_augmented_path(&mut cmd);
    clear_inherited_git_env(&mut cmd);
    for (k, v) in env_overrides {
        cmd.env(k, v);
    }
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
        lookup_env_override(env_overrides, "XDG_CONFIG_HOME")
            .map(|xdg| PathBuf::from(xdg).join("git").join("ignore"))
            .or_else(|| {
                lookup_env_override(env_overrides, "HOME")
                    .map(|home| PathBuf::from(home).join(".config").join("git").join("ignore"))
            })?
    };

    if candidate.is_file() && std::fs::File::open(&candidate).is_ok() {
        Some(candidate)
    } else {
        None
    }
}

struct IsolatedLiveTree {
    temp: TempDiffDir,
    temp_git_dir: PathBuf,
    tmp_index: PathBuf,
    empty_template_dir: PathBuf,
    attr_config: std::ffi::OsString,
    excludes_config: Option<std::ffi::OsString>,
    env_overrides: Vec<(String, String)>,
    wc_live_tree: String,
}

impl IsolatedLiveTree {
    fn build_git_cmd(
        &self,
        git_bin: &Path,
        repo_path: &Path,
        git_args: &[&str],
    ) -> tokio::process::Command {
        let mut cmd = tokio::process::Command::new(git_bin);
        apply_augmented_path(&mut cmd);
        clear_inherited_git_env(&mut cmd);
        for (k, v) in &self.env_overrides {
            cmd.env(k, v);
        }
        let mut template_config = std::ffi::OsString::from("init.templateDir=");
        template_config.push(self.empty_template_dir.as_os_str());
        cmd.arg("-c")
            .arg("core.hooksPath=/dev/null")
            .arg("-c")
            .arg("core.fsmonitor=false")
            .arg("-c")
            .arg("core.quotePath=false")
            .arg("-c")
            .arg(&template_config)
            .arg("-c")
            .arg(&self.attr_config);
        if let Some(excludes) = self.excludes_config.as_ref() {
            cmd.arg("-c").arg(excludes);
        }
        cmd.args(git_args)
            .env("GIT_DIR", &self.temp_git_dir)
            .env("GIT_WORK_TREE", repo_path)
            .env("GIT_INDEX_FILE", &self.tmp_index)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_TEMPLATE_DIR", &self.empty_template_dir)
            .current_dir(repo_path);
        cmd
    }
}

async fn prepare_isolated_live_tree(
    git_bin: &Path,
    repo_path: &Path,
    real_git_dir: &Path,
    object_format: &str,
    wc_snapshot_oid: &str,
    env_overrides: &[(String, String)],
) -> Result<IsolatedLiveTree, FleetError> {
    // Materialize a temporary tree object for the live working tree (seeded from
    // `wc_snapshot_oid`, i.e. `@`, NOT `base_oid`) using a fully isolated temp GIT_DIR
    // (empty config, alternates pointing read-only at real objects, info/attributes disabling
    // filters/diff drivers/textconv) so neither `.jj`, `.git`, repo `.git/config`, hooks, nor
    // clean/smudge/diff filters can ever execute or be mutated.
    let temp = TempDiffDir::new()?;
    let temp_git_dir = temp.path().join("gitdir");
    let temp_objects_info = temp_git_dir.join("objects").join("info");
    let temp_info = temp_git_dir.join("info");
    let temp_refs = temp_git_dir.join("refs");
    let tmp_index = temp.path().join("index");
    let empty_template_dir = temp.path().join("empty-template");
    std::fs::create_dir_all(&temp_objects_info)
        .map_err(|err| FleetError::Spawn(format!("create temp git objects/info dir: {err}")))?;
    std::fs::create_dir_all(&temp_info)
        .map_err(|err| FleetError::Spawn(format!("create temp git info dir: {err}")))?;
    std::fs::create_dir_all(&temp_refs)
        .map_err(|err| FleetError::Spawn(format!("create temp git refs dir: {err}")))?;
    std::fs::create_dir_all(&empty_template_dir)
        .map_err(|err| FleetError::Spawn(format!("create temp git empty template dir: {err}")))?;

    std::fs::write(temp_git_dir.join("HEAD"), "ref: refs/heads/main\n")
        .map_err(|err| FleetError::Spawn(format!("write temp git HEAD: {err}")))?;
    let temp_config = match object_format {
        "sha1" => "[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\thooksPath = /dev/null\n\tfsmonitor = false\n",
        "sha256" => "[core]\n\trepositoryformatversion = 1\n\tfilemode = true\n\tbare = false\n\thooksPath = /dev/null\n\tfsmonitor = false\n[extensions]\n\tobjectformat = sha256\n",
        other => {
            return Err(FleetError::InvalidArgument(format!(
                "Unsupported Git object format: {other}"
            )));
        }
    };
    std::fs::write(temp_git_dir.join("config"), temp_config)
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
        resolve_effective_excludes_file(git_bin, repo_path, real_git_dir, env_overrides)
            .await
            .map(|path| {
                let mut val = std::ffi::OsString::from("core.excludesFile=");
                val.push(path.as_os_str());
                val
            });

    let mut attr_config = std::ffi::OsString::from("core.attributesFile=");
    attr_config.push(temp_attributes.as_os_str());
    let mut isolated = IsolatedLiveTree {
        temp,
        temp_git_dir,
        tmp_index,
        empty_template_dir,
        attr_config,
        excludes_config,
        env_overrides: env_overrides.to_vec(),
        wc_live_tree: String::new(),
    };
    let run_git = |isolated: &IsolatedLiveTree, git_args: &[&str]| {
        let mut cmd = isolated.build_git_cmd(git_bin, repo_path, git_args);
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
                let ignored = run_git(&isolated, &["check-ignore", "-q", "--", &child_rel])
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
    let read_tree = run_git(&isolated, &read_tree_args)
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
    let jj_ignored = run_git(&isolated, &["check-ignore", "-q", "--", ".jj"])
        .await
        .map(|out| out.status.success())
        .unwrap_or(false);
    if !jj_ignored {
        exclude_specs.push(":(top,literal,exclude).jj".to_string());
    }
    for rel in &nested_workspaces {
        let ignored = run_git(&isolated, &["check-ignore", "-q", "--", rel])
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
    let add_all = run_git(&isolated, &add_args)
        .await
        .map_err(|err| FleetError::Spawn(format!("git: {err}")))?;
    if !add_all.status.success() {
        return Err(git_command_failed(&add_args, &add_all));
    }
    let write_tree_args = ["write-tree"];
    let write_tree = run_git(&isolated, &write_tree_args)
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
    isolated.wc_live_tree = wc_live_tree;
    Ok(isolated)
}

#[allow(clippy::too_many_arguments)]
async fn run_isolated_working_copy_git_diff_with_bin(
    git_bin: &Path,
    repo_path: &Path,
    real_git_dir: &Path,
    object_format: &str,
    base_oid: &str,
    wc_snapshot_oid: &str,
    reverse: bool,
    paths: Option<&[String]>,
    env_overrides: &[(String, String)],
) -> Result<(String,String,TempDiffDir), FleetError> {
    let isolated = prepare_isolated_live_tree(
        git_bin,
        repo_path,
        real_git_dir,
        object_format,
        wc_snapshot_oid,
        env_overrides,
    )
    .await?;

    let mut diff_args: Vec<&str> = vec!["diff", "--no-ext-diff", "--no-textconv", "-M","-C","--find-copies-harder"];
    if reverse {
        diff_args.push(isolated.wc_live_tree.as_str());
        diff_args.push(base_oid);
    } else {
        diff_args.push(base_oid);
        diff_args.push(isolated.wc_live_tree.as_str());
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

    let mut diff_cmd = isolated.build_git_cmd(git_bin, repo_path, &diff_args);
    let diff_out = crate::jj::run_diff(&mut diff_cmd).await?;
    if !diff_out.status.success() {
        return Err(git_command_failed(&diff_args, &diff_out));
    }
    let raw = String::from_utf8_lossy(&diff_out.stdout);
    Ok((normalize_git_hunk_headers(&raw), isolated.wc_live_tree, isolated.temp))
}

pub(crate) fn parse_git_name_status_z(raw: &str) -> Vec<VcsStatusEntry> {
    let mut entries = Vec::new();
    let mut parts = raw.split('\0');
    while let Some(code) = parts.next() {
        if code.is_empty() {
            continue;
        }
        let first = code.as_bytes()[0] as char;
        let (status, path) = match first {
            'R' => {
                let _old = parts.next();
                let Some(new_path) = parts.next() else {
                    break;
                };
                (VcsFileStatus::Renamed, new_path)
            }
            'C' => {
                let _old = parts.next();
                let Some(new_path) = parts.next() else {
                    break;
                };
                (VcsFileStatus::Copied, new_path)
            }
            'A' => {
                let Some(p) = parts.next() else { break };
                (VcsFileStatus::Added, p)
            }
            'D' => {
                let Some(p) = parts.next() else { break };
                (VcsFileStatus::Deleted, p)
            }
            _ => {
                let Some(p) = parts.next() else { break };
                (VcsFileStatus::Modified, p)
            }
        };
        if path.is_empty() || path == ".jj" || path.starts_with(".jj/") {
            continue;
        }
        entries.push(VcsStatusEntry {
            path: path.to_string(),
            status,
        });
    }
    entries
}

pub(crate) async fn local_live_status(
    repo: &Repo<'_>,
    dir: &Path,
    base_oid: &str,
    wc_snapshot_oid: &str,
) -> Result<Vec<VcsStatusEntry>, FleetError> {
    #[cfg(test)]
    if let Some(stderr) = &repo.fail_live_staging {
        return Err(FleetError::CommandFailed {
            command: "git add -A".to_string(),
            status: Some(128),
            stderr: stderr.clone(),
        });
    }
    let object_format = detect_object_format(repo, Some(dir)).await?;
    let empty_tree = empty_tree_oid(&object_format)?;
    let base = if base_oid.bytes().all(|b| b == b'0') {
        empty_tree
    } else {
        base_oid
    };
    let bin = resolve_executable(Path::new("git"), "git");
    let isolated = prepare_isolated_live_tree(
        &bin,
        &repo.path,
        dir,
        &object_format,
        wc_snapshot_oid,
        repo.env_overrides(),
    )
    .await?;
    let diff_args = [
        "diff",
        "--name-status",
        "-z",
        "--no-ext-diff",
        "--no-textconv",
        "-M",
        base,
        isolated.wc_live_tree.as_str(),
        "--",
        ".",
        ":(exclude).jj",
    ];
    let mut cmd = isolated.build_git_cmd(&bin, &repo.path, &diff_args);
    let out = cmd
        .output()
        .await
        .map_err(|err| FleetError::Spawn(format!("git: {err}")))?;
    if !out.status.success() {
        return Err(git_command_failed(&diff_args, &out));
    }
    Ok(parse_git_name_status_z(&String::from_utf8_lossy(
        &out.stdout,
    )))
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
use pt_bridge::VcsSnapshot;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

struct LiveTree {
    repo: PathBuf,
    tree: String,
    dir: Arc<TempDiffDir>,
}

// Keep only a small number of private object stores. Expired reviews must
// refresh, never silently read from a newer working copy.
static TREES: Mutex<VecDeque<LiveTree>> = Mutex::new(VecDeque::new());

async fn detect_object_format(repo: &Repo<'_>, git_dir: Option<&Path>) -> Result<String, FleetError> {
    let mut rev_parse_args: Vec<&str> = Vec::new();
    let dir_str = git_dir.and_then(|p| p.to_str());
    if let Some(dir) = dir_str {
        rev_parse_args.extend(["--git-dir", dir]);
    }
    rev_parse_args.extend(["rev-parse", "--show-object-format"]);
    if let Ok(out) = repo.git(&rev_parse_args).await {
        let fmt = out.trim();
        if !fmt.is_empty() {
            return Ok(fmt.to_string());
        }
    }
    let mut cfg_args: Vec<&str> = Vec::new();
    if let Some(dir) = dir_str {
        cfg_args.extend(["--git-dir", dir]);
    }
    cfg_args.extend(["config", "--get", "extensions.objectFormat"]);
    if let Ok(out) = repo.git(&cfg_args).await {
        let fmt = out.trim();
        if !fmt.is_empty() {
            return Ok(fmt.to_string());
        }
    }
    Ok("sha1".to_string())
}

async fn ensure_not_sparse_checkout(repo: &Repo<'_>) -> Result<(), FleetError> {
    if let Ok(out) = repo
        .git(&["config", "--bool", "--get", "core.sparseCheckout"])
        .await
    {
        if out.trim() == "true" {
            return Err(FleetError::InvalidArgument(
                "Live working-copy diff is not supported for Git sparse checkouts. Compare committed revisions instead.".into(),
            ));
        }
    }
    Ok(())
}

pub(crate) async fn local_live(
    repo: &Repo<'_>,
    dir: &Path,
    mut pin: VcsSnapshot,
    label: String,
    paths: Option<&[String]>,
) -> Result<VcsDiffDocument, FleetError> {
    #[cfg(test)]
    if let Some(stderr) = &repo.fail_live_staging {
        return Err(FleetError::CommandFailed {
            command: "git add -A".to_string(),
            status: Some(128),
            stderr: stderr.clone(),
        });
    }
    let object_format = detect_object_format(repo, Some(dir)).await?;
    let empty_tree = empty_tree_oid(&object_format)?;
    let reverse = pin.live_side == Some(VcsDiffSide::Old);
    let mut base = pin.resolved_from_commit.as_deref().unwrap();
    let mut seed = pin.resolved_to_commit.as_deref().unwrap();
    if reverse {
        std::mem::swap(&mut base, &mut seed);
    }
    if base.bytes().all(|b| b == b'0') {
        base = empty_tree;
    }
    let bin = resolve_executable(Path::new("git"), "git");
    let (raw, tree, temp) = run_isolated_working_copy_git_diff_with_bin(
        &bin,
        &repo.path,
        dir,
        &object_format,
        base,
        seed,
        reverse,
        paths,
        repo.env_overrides(),
    )
    .await?;
    let mut doc = crate::jj::parse_git_unified_diff(label, &raw);
    pin.live_tree = Some(tree.clone());
    doc.snapshot = pin;
    let dir = Arc::new(temp);
    let weak = Arc::downgrade(&dir);
    {
        let mut trees = TREES.lock().unwrap();
        trees.push_back(LiveTree {
            repo: repo.path.clone(),
            tree,
            dir,
        });
        if trees.len() > 32 {
            trees.pop_front();
        }
    }
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(1800)).await;
        TREES
            .lock()
            .unwrap()
            .retain(|t| !std::ptr::eq(Arc::as_ptr(&t.dir), weak.as_ptr()));
    });
    Ok(doc)
}

pub(crate) async fn live_file_lines(
    repo: &Repo<'_>,
    tree: &str,
    seed: &str,
    path: &str,
    start_line: u32,
    end_line: u32,
) -> Result<pt_bridge::VcsFileLinesResponse, FleetError> {
    if repo.remote.is_some() {
        return repo
            .shell_lines(REMOTE_LIVE, &[seed, tree, path], path.to_string(), start_line, end_line)
            .await;
    }
    let dir = TREES
        .lock()
        .unwrap()
        .iter()
        .rev()
        .find(|t| t.repo == repo.path && t.tree == tree)
        .map(|t| t.dir.clone())
        .ok_or_else(|| {
            FleetError::InvalidArgument("Snapshot expired. Refresh the diff.".into())
        })?;
    repo.git_lines(
        &[
            "--git-dir",
            dir.path().join("gitdir").to_str().unwrap(),
            "cat-file",
            "blob",
            &format!("{tree}:{path}"),
        ],
        path.to_string(),
        start_line,
        end_line,
    )
    .await
}

async fn commit(repo: &Repo<'_>, rev: &str) -> Result<String, FleetError> {
    crate::vcs::validate_operand(rev, "revision")?;
    let rev = if rev == "@-" { "HEAD" } else { rev };
    Ok(repo
        .git(&[
            "rev-parse",
            "--verify",
            "--end-of-options",
            &format!("{rev}^{{commit}}"),
        ])
        .await?
        .trim()
        .into())
}

async fn trunk(repo: &Repo<'_>) -> Result<String, FleetError> {
    for name in [
        "origin/HEAD",
        "main",
        "master",
        "origin/main",
        "origin/master",
        "@{upstream}",
    ] {
        if let Ok(id) = commit(repo, name).await {
            return Ok(id);
        }
    }
    Err(FleetError::InvalidArgument(
        "No default branch found. Specify comparison endpoints.".into(),
    ))
}

pub(crate) fn parse_git_status_porcelain_z(raw: &str) -> Vec<VcsStatusEntry> {
    let mut entries = Vec::new();
    let mut parts = raw.split('\0');
    while let Some(record) = parts.next() {
        if record.len() < 4 {
            continue;
        }
        let bytes = record.as_bytes();
        if bytes[2] != b' ' {
            continue;
        }
        let x = bytes[0] as char;
        let y = bytes[1] as char;
        let path = &record[3..];
        let is_rename_or_copy = matches!(x, 'R' | 'C') || matches!(y, 'R' | 'C');
        if is_rename_or_copy {
            // In `git status --porcelain=v1 -z`, renames/copies emit
            // `XY <new_path>\0<old_path>\0`; consume the trailing old path.
            let _old_path = parts.next();
        }
        if x == '!' && y == '!' {
            continue;
        }
        if path.is_empty() || path == ".jj" || path.starts_with(".jj/") {
            continue;
        }
        let status = if x == '?' && y == '?' {
            VcsFileStatus::Untracked
        } else if x == 'R' || y == 'R' {
            VcsFileStatus::Renamed
        } else if x == 'C' || y == 'C' {
            VcsFileStatus::Copied
        } else if x == 'D' || y == 'D' {
            VcsFileStatus::Deleted
        } else if x == 'A' || y == 'A' {
            VcsFileStatus::Added
        } else {
            VcsFileStatus::Modified
        };
        entries.push(VcsStatusEntry {
            path: path.to_string(),
            status,
        });
    }
    entries
}

pub(crate) async fn status(repo: &Repo<'_>) -> Result<VcsStatusResponse, FleetError> {
    let raw = repo
        .git(&["status", "--porcelain=v1", "-z", "--untracked-files=all"])
        .await?;
    Ok(VcsStatusResponse {
        files: parse_git_status_porcelain_z(&raw),
    })
}

pub(crate) async fn diff(
    repo: &Repo<'_>,
    spec: &VcsDiffSpec,
    paths: Option<&[String]>,
) -> Result<VcsDiffDocument, FleetError> {
    let object_format = detect_object_format(repo, None).await?;
    let empty_tree = empty_tree_oid(&object_format)?;
    let (label, from, to, merge_base) = match spec {
        VcsDiffSpec::WorkingCopy => ("Working copy".into(), "HEAD", "@", false),
        VcsDiffSpec::Branch => ("Branch since merge base".into(), "", "@", true),
        VcsDiffSpec::Range { from, to } => (format!("{from}..{to}"), from.as_str(), to.as_str(), false),
        VcsDiffSpec::Revision { rev } => {
            if let Some((a, b)) = rev.split_once("...") {
                (rev.clone(), a, b, true)
            } else if let Some((a, b)) = rev.split_once("..") {
                (rev.clone(), a, b, false)
            } else if rev == "@" {
                (rev.clone(), "HEAD", "@", false)
            } else {
                let id = commit(repo, rev).await?;
                let parents = repo.git(&["rev-list", "--parents", "-1", &id]).await?;
                let parent = parents
                    .split_whitespace()
                    .nth(1)
                    .unwrap_or(empty_tree);
                return compare(repo, rev.clone(), parent.into(), id, None, paths).await;
            }
        }
    };
    let live = match (from, to) {
        ("@", "@") => None,
        ("@", _) if !merge_base => Some(VcsDiffSide::Old),
        (_, "@") => Some(VcsDiffSide::New),
        _ => None,
    };
    let head = if matches!(from, "@" | "@-" | "HEAD") || matches!(to, "@" | "@-" | "HEAD") {
        match commit(repo, "HEAD").await {
            Ok(id) => id,
            Err(_)
                if matches!(spec, VcsDiffSpec::WorkingCopy)
                    && repo.git(&["symbolic-ref", "HEAD"]).await.is_ok() =>
            {
                empty_tree.into()
            }
            Err(err) => return Err(err),
        }
    } else {
        String::new()
    };
    let resolve = |rev: &str| match rev {
        "@" | "@-" | "HEAD" => Some(head.clone()),
        _ => None,
    };
    let mut old = if matches!(spec, VcsDiffSpec::Branch) {
        trunk(repo).await?
    } else if let Some(id) = resolve(from) {
        id
    } else {
        commit(repo, from).await?
    };
    let new = if let Some(id) = resolve(to) {
        id
    } else {
        commit(repo, to).await?
    };
    if merge_base {
        old = repo.git(&["merge-base", &old, &new]).await?.trim().into();
    }
    compare(repo, label, old, new, live, paths).await
}

async fn list_commits(repo: &Repo<'_>, old: &str, new: &str) -> Vec<VcsCommitSummary> {
    if old == new || matches!(new, GIT_EMPTY_TREE_SHA1 | GIT_EMPTY_TREE_SHA256) {
        return Vec::new();
    }
    let range = if matches!(old, GIT_EMPTY_TREE_SHA1 | GIT_EMPTY_TREE_SHA256) {
        new.to_string()
    } else {
        format!("{old}..{new}")
    };
    let Ok(raw) = repo
        .git(&[
            "log",
            "-z",
            "--reverse",
            "-n",
            "50",
            "--format=%H%x00%h%x00%an%x00%s%x00%b",
            &range,
        ])
        .await
    else {
        return Vec::new();
    };
    parse_git_commits(&raw)
}

fn is_valid_commit_id(s: &str) -> bool {
    matches!(s.len(), 40 | 64) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn short_commit_id(s: &str) -> String {
    s.chars().take(8).collect()
}

fn parse_git_commits(raw: &str) -> Vec<VcsCommitSummary> {
    let mut commits = Vec::new();
    let mut fields = raw.split('\0');
    while let Some(commit_id_raw) = fields.next() {
        let Some(short_raw) = fields.next() else {
            break;
        };
        let Some(author_raw) = fields.next() else {
            break;
        };
        let Some(subject_raw) = fields.next() else {
            break;
        };
        let Some(body_raw) = fields.next() else {
            break;
        };
        let commit_id = commit_id_raw.trim();
        if !is_valid_commit_id(commit_id) {
            continue;
        }
        let short_id = {
            let trimmed = short_raw.trim();
            if trimmed.is_empty() {
                short_commit_id(commit_id)
            } else {
                trimmed.to_string()
            }
        };
        let author = {
            let trimmed = author_raw.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_string())
        };
        let subject = subject_raw.trim().to_string();
        let body = {
            let trimmed = body_raw.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_string())
        };
        commits.push(VcsCommitSummary {
            commit_id: commit_id.to_string(),
            change_id: None,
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
    label: String,
    old: String,
    new: String,
    live: Option<VcsDiffSide>,
    paths: Option<&[String]>,
) -> Result<VcsDiffDocument, FleetError> {
    let mut pin = VcsSnapshot {
        resolved_from_commit: Some(old.clone()),
        resolved_to_commit: Some(new.clone()),
        live_side: live,
        ..Default::default()
    };
    let raw = if let Some(side) = live {
        ensure_not_sparse_checkout(repo).await?;
        if repo.remote.is_none() {
            let common = repo
                .git(&["rev-parse", "--path-format=absolute", "--git-common-dir"])
                .await?;
            let mut doc =
                local_live(repo, Path::new(common.trim_end()), pin, label, paths).await?;
            doc.commits = list_commits(repo, &old, &new).await;
            return Ok(doc);
        }
        let (seed, base, direction) = if side == VcsDiffSide::New {
            (&new, &old, "forward")
        } else {
            (&old, &new, "reverse")
        };
        let mut args = vec![seed.as_str(), "", base.as_str(), direction];
        args.extend(paths.unwrap_or_default().iter().map(String::as_str));
        let out = repo.shell(REMOTE_LIVE, &args, true).await?;
        let (tree, raw) = out
            .split_once('\n')
            .ok_or_else(|| FleetError::InvalidArgument("Missing Git tree".into()))?;
        pin.live_tree = Some(tree.into());
        raw.to_string()
    } else {
        let mut args = vec![
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            "-M",
            "-C",
            "--find-copies-harder",
            &old,
            &new,
            "--",
        ];
        args.extend(paths.unwrap_or_default().iter().map(String::as_str));
        repo.git(&args).await?
    };
    let mut doc = crate::jj::parse_git_unified_diff(label, &normalize_git_hunk_headers(&raw));
    doc.snapshot = pin;
    doc.commits = list_commits(repo, &old, &new).await;
    Ok(doc)
}

const REMOTE_LIVE: &str = r#"
set -eu
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE \
    GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES \
    GIT_CONFIG GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT \
    GIT_CONFIG_GLOBAL GIT_CONFIG_SYSTEM GIT_CONFIG_NOSYSTEM GIT_TEMPLATE_DIR \
    GIT_NAMESPACE GIT_SUPER_PREFIX GIT_PREFIX \
    GIT_SHALLOW_FILE GIT_GRAFT_FILE GIT_REPLACE_REF_BASE GIT_NO_REPLACE_OBJECTS \
    GIT_LITERAL_PATHSPECS GIT_GLOB_PATHSPECS GIT_NOGLOB_PATHSPECS GIT_ICASE_PATHSPECS
if [ "$(git config --bool --get core.sparseCheckout 2>/dev/null || true)" = "true" ]; then
    echo 'Live working-copy diff is not supported for Git sparse checkouts. Compare committed revisions instead.' >&2
    exit 1
fi
common=$(git rev-parse --path-format=absolute --git-common-dir)
objfmt=$(git rev-parse --show-object-format 2>/dev/null || git config --get extensions.objectFormat 2>/dev/null || echo sha1)
exclude=$(git config --path --get core.excludesFile || true)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export GIT_DIR="$tmp/repo" GIT_WORK_TREE="$PWD" GIT_INDEX_FILE="$tmp/index"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
mkdir -p "$GIT_DIR/objects/info" "$GIT_DIR/refs" "$GIT_DIR/info"
echo 'ref: refs/heads/main' > "$GIT_DIR/HEAD"
if [ "$objfmt" = "sha256" ]; then
    printf '[core]\n\trepositoryformatversion = 1\n\tfilemode = true\n\tbare = false\n\thooksPath = /dev/null\n\tfsmonitor = false\n\tquotePath = false\n[extensions]\n\tobjectformat = sha256\n' > "$GIT_DIR/config"
else
    printf '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\thooksPath = /dev/null\n\tfsmonitor = false\n\tquotePath = false\n' > "$GIT_DIR/config"
fi
printf '%s\n' "$common/objects" > "$GIT_DIR/objects/info/alternates"
echo '* -filter !diff -text' > "$GIT_DIR/info/attributes"
if test -f "$common/info/exclude"; then cp "$common/info/exclude" "$GIT_DIR/info/exclude"; fi
if test -n "$exclude"; then git config core.excludesFile "$exclude"; fi
git read-tree "$1"
stage_live() {
    {
        printf '%s\0' .
        if ! git check-ignore -q -- .jj; then
            printf '%s\0' ':(top,literal,exclude).jj'
        fi
        find . \
            \( -name .git -o -path './.jj' \) -prune -o \
            \( -type d \( -name node_modules -o -name target \) -exec git check-ignore -q -- {} \; -prune \) -o \
            \( -name .jj -prune -exec sh -c '
                for entry do
                    rel=${entry#./}
                    rel=${rel%/.jj}
                    if [ -n "$rel" ] && ! git check-ignore -q -- "$rel"; then
                        printf ":(top,literal,exclude)%s\0" "$rel"
                    fi
                done
            ' sh {} + \) 2>/dev/null || true
    } > "$tmp/pathspecs"
    git add -A --pathspec-from-file="$tmp/pathspecs" --pathspec-file-nul
}
stage_live
tree=$(git write-tree)
if test -n "$2"; then
    test "$tree" = "$2" || { echo 'Working tree changed. Refresh the diff.' >&2; exit 1; }
    git cat-file blob "$tree:$3"
else
    printf '%s\n' "$tree"
    a=$3 b=$tree
    if test "$4" = reverse; then a=$tree b=$3; fi
    shift 4
    if [ "$#" -gt 0 ]; then
        git diff --no-ext-diff --no-textconv -M -C --find-copies-harder "$a" "$b" -- "$@"
    else
        git diff --no-ext-diff --no-textconv -M -C --find-copies-harder "$a" "$b" -- . ':(exclude).jj'
    fi
fi
"#;

#[cfg(test)]
mod tests {
    use super::*;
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
                   echo \"{GIT_EMPTY_TREE_SHA1}\"\n\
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
                "sha1",
                GIT_EMPTY_TREE_SHA1,
                GIT_EMPTY_TREE_SHA1,
                reverse,
                None,
                &[],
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
    fn clear_inherited_git_env_removes_all_routing_and_config_overrides() {
        let mut cmd = tokio::process::Command::new("git");
        clear_inherited_git_env(&mut cmd);
        let removed: std::collections::HashSet<&std::ffi::OsStr> = cmd
            .as_std()
            .get_envs()
            .filter_map(|(k, v)| v.is_none().then_some(k))
            .collect();
        for required in GIT_ENV_OVERRIDES {
            assert!(
                removed.contains(std::ffi::OsStr::new(required)),
                "expected {required} to be explicitly removed"
            );
            assert!(
                REMOTE_GIT_ENV_UNSET.contains(required),
                "expected REMOTE_GIT_ENV_UNSET to unset {required}"
            );
            assert!(
                REMOTE_LIVE.contains(required),
                "expected REMOTE_LIVE to unset {required}"
            );
        }
        for pathspec_var in [
            "GIT_LITERAL_PATHSPECS",
            "GIT_GLOB_PATHSPECS",
            "GIT_NOGLOB_PATHSPECS",
            "GIT_ICASE_PATHSPECS",
        ] {
            assert!(
                removed.contains(std::ffi::OsStr::new(pathspec_var)),
                "expected pathspec override {pathspec_var} to be explicitly removed"
            );
        }
    }

    fn apply_fixture_git_isolation(
        cmd: &mut tokio::process::Command,
        temp_root: &Path,
        repo: &Path,
        args: &[&str],
    ) {
        let home = temp_root.join("fixture-home");
        let xdg_config = temp_root.join("fixture-xdg-config");
        let xdg_data = temp_root.join("fixture-xdg-data");
        let xdg_cache = temp_root.join("fixture-xdg-cache");
        let empty_template = temp_root.join("fixture-empty-template");
        for dir in [&home, &xdg_config, &xdg_data, &xdg_cache, &empty_template] {
            std::fs::create_dir_all(dir).expect("create isolated fixture dir");
        }
        let null_cfg = if cfg!(windows) { "NUL" } else { "/dev/null" };
        let mut template_cfg = std::ffi::OsString::from("init.templateDir=");
        template_cfg.push(empty_template.as_os_str());

        clear_inherited_git_env(cmd);
        cmd.current_dir(repo)
            .env("HOME", &home)
            .env("XDG_CONFIG_HOME", &xdg_config)
            .env("XDG_DATA_HOME", &xdg_data)
            .env("XDG_CACHE_HOME", &xdg_cache)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", null_cfg)
            .env("GIT_TEMPLATE_DIR", &empty_template)
            .env("GIT_AUTHOR_NAME", "Test")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "Test")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .arg("-c")
            .arg(&template_cfg)
            .args(args);
    }

    fn fixture_git_cmd(temp_root: &Path, repo: &Path, args: &[&str]) -> tokio::process::Command {
        let mut cmd = tokio::process::Command::new("git");
        apply_fixture_git_isolation(&mut cmd, temp_root, repo, args);
        cmd
    }

    async fn run_fixture_git(temp_root: &Path, repo: &Path, args: &[&str]) -> String {
        let out = fixture_git_cmd(temp_root, repo, args)
            .output()
            .await
            .expect("spawn fixture git");
        assert!(
            out.status.success(),
            "fixture git {args:?} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).expect("utf8 fixture git stdout")
    }

    #[test]
    fn fixture_git_cmd_clears_inherited_git_env_and_isolates_config_dirs() {
        let temp = TempDiffDir::new().expect("temp dir");
        let repo = temp.path().join("repo");
        std::fs::create_dir_all(&repo).expect("repo dir");

        let cmd = fixture_git_cmd(temp.path(), &repo, &["status"]);
        let envs: std::collections::HashMap<&std::ffi::OsStr, Option<&std::ffi::OsStr>> =
            cmd.as_std().get_envs().collect();

        for var in GIT_ENV_OVERRIDES {
            if matches!(
                *var,
                "GIT_CONFIG_NOSYSTEM" | "GIT_CONFIG_GLOBAL" | "GIT_TEMPLATE_DIR"
            ) {
                continue;
            }
            assert_eq!(
                envs.get(std::ffi::OsStr::new(var)).copied(),
                Some(None),
                "fixture_git_cmd must remove inherited {var}"
            );
        }
        assert_eq!(
            envs.get(std::ffi::OsStr::new("GIT_TEMPLATE_DIR"))
                .copied()
                .flatten(),
            Some(temp.path().join("fixture-empty-template").as_os_str()),
            "fixture_git_cmd must override GIT_TEMPLATE_DIR to an isolated empty dir"
        );
        assert!(
            std::fs::read_dir(temp.path().join("fixture-empty-template"))
                .expect("read fixture-empty-template")
                .next()
                .is_none(),
            "fixture-empty-template must be empty"
        );
        assert_eq!(
            envs.get(std::ffi::OsStr::new("GIT_CONFIG_NOSYSTEM"))
                .copied()
                .flatten(),
            Some(std::ffi::OsStr::new("1"))
        );
        let expected_null = if cfg!(windows) { "NUL" } else { "/dev/null" };
        assert_eq!(
            envs.get(std::ffi::OsStr::new("GIT_CONFIG_GLOBAL"))
                .copied()
                .flatten(),
            Some(std::ffi::OsStr::new(expected_null))
        );
        for (var, subdir) in [
            ("HOME", "fixture-home"),
            ("XDG_CONFIG_HOME", "fixture-xdg-config"),
            ("XDG_DATA_HOME", "fixture-xdg-data"),
            ("XDG_CACHE_HOME", "fixture-xdg-cache"),
        ] {
            assert_eq!(
                envs.get(std::ffi::OsStr::new(var)).copied().flatten(),
                Some(temp.path().join(subdir).as_os_str()),
                "fixture_git_cmd must isolate {var}"
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn remote_live_clears_inherited_git_routing_env_vars() {
        let temp = TempDiffDir::new().expect("temp dir");
        let repo = temp.path().join("repo");
        let poison_obj = temp.path().join("poison-objects");
        std::fs::create_dir_all(&repo).expect("repo dir");
        std::fs::create_dir_all(&poison_obj).expect("poison objects dir");

        run_fixture_git(temp.path(), &repo, &["init", "-b", "main"]).await;
        std::fs::write(repo.join("a.txt"), "base\n").expect("write base");
        run_fixture_git(temp.path(), &repo, &["add", "a.txt"]).await;
        run_fixture_git(temp.path(), &repo, &["commit", "-m", "base"]).await;
        let head = run_fixture_git(temp.path(), &repo, &["rev-parse", "HEAD"])
            .await
            .trim()
            .to_string();
        std::fs::write(repo.join("a.txt"), "changed\n").expect("write changed");
        std::fs::create_dir_all(repo.join(".jj")).expect("create .jj");
        std::fs::write(repo.join(".jj/internal.txt"), "jj-internal\n").expect("write .jj file");
        let newline_ws = repo.join("nested\nws");
        std::fs::create_dir_all(newline_ws.join(".jj")).expect("create newline nested ws");
        std::fs::write(newline_ws.join("secret.txt"), "nested-secret\n")
            .expect("write nested secret");

        let out = tokio::process::Command::new("sh")
            .current_dir(&repo)
            .env("GIT_COMMON_DIR", temp.path().join("poison-common"))
            .env("GIT_OBJECT_DIRECTORY", &poison_obj)
            .env("GIT_DIR", temp.path().join("poison-gitdir"))
            .env("GIT_WORK_TREE", temp.path().join("poison-worktree"))
            .env("GIT_INDEX_FILE", temp.path().join("poison-index"))
            .env("GIT_ALTERNATE_OBJECT_DIRECTORIES", &poison_obj)
            .env("GIT_CONFIG_PARAMETERS", "'core.hooksPath=/nonexistent'")
            .env("GIT_CONFIG_COUNT", "1")
            .env("GIT_LITERAL_PATHSPECS", "1")
            .env("GIT_GLOB_PATHSPECS", "1")
            .env("GIT_NOGLOB_PATHSPECS", "1")
            .env("GIT_ICASE_PATHSPECS", "1")
            .args(["-c", REMOTE_LIVE, "pt-vcs", &head, "", &head, "forward"])
            .output()
            .await
            .expect("run REMOTE_LIVE");
        assert!(
            out.status.success(),
            "REMOTE_LIVE failed under poisoned git env: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert!(stdout.contains("+changed"), "expected diff output, got: {stdout}");
        assert!(
            !stdout.contains("jj-internal"),
            "REMOTE_LIVE must exclude .jj even under GIT_LITERAL_PATHSPECS=1: {stdout}"
        );
        assert!(
            !stdout.contains("nested-secret"),
            "REMOTE_LIVE must exclude nested JJ workspaces with newlines in their name: {stdout}"
        );
        assert!(
            std::fs::read_dir(&poison_obj).expect("read poison").next().is_none(),
            "REMOTE_LIVE must not write objects into inherited GIT_OBJECT_DIRECTORY"
        );
    }

    #[test]
    fn parse_git_commits_preserves_record_separator_and_handles_multibyte_utf8() {
        let sha1 = "0123456789abcdef0123456789abcdef01234567";
        let sha256 = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
        let raw = format!(
            "{sha1}\0\0山田太郎\0Subject with \x1e and 日本語\0Body with \x1e fabricated\x1frecord\0\
             not-a-valid-commit-id-日本語🚀\0\0Bad\0Ignored\0Body\0\
             {sha256}\0fedcba98\0Alice\0Second commit\0\0"
        );
        let commits = parse_git_commits(&raw);
        assert_eq!(commits.len(), 2, "must not fabricate extra commits from \\x1e or accept invalid IDs");
        assert_eq!(commits[0].commit_id, sha1);
        assert_eq!(commits[0].short_id, "01234567");
        assert_eq!(commits[0].author.as_deref(), Some("山田太郎"));
        assert_eq!(commits[0].subject, "Subject with \x1e and 日本語");
        assert_eq!(
            commits[0].body.as_deref(),
            Some("Body with \x1e fabricated\x1frecord")
        );
        assert_eq!(commits[1].commit_id, sha256);
        assert_eq!(commits[1].short_id, "fedcba98");
        assert_eq!(commits[1].body, None);

        // short_commit_id must never panic on multibyte UTF-8 boundaries.
        assert_eq!(short_commit_id("日本語テスト🚀a余"), "日本語テスト🚀a");
    }

    #[test]
    fn parse_git_status_porcelain_z_handles_untracked_renames_copies_and_exclusions() {
        let raw = concat!(
            "?? untracked/new file.txt\0",
            " M src/modified.rs\0",
            "A  src/staged_add.rs\0",
            "D  src/deleted.rs\0",
            "R  src/renamed_new.rs\0src/renamed_old.rs\0",
            "C  src/copied_new.rs\0src/copied_old.rs\0",
            "!! target/ignored.o\0",
            "?? .jj/repo/store\0",
        );
        let entries = parse_git_status_porcelain_z(raw);
        assert_eq!(
            entries,
            vec![
                VcsStatusEntry {
                    path: "untracked/new file.txt".into(),
                    status: VcsFileStatus::Untracked,
                },
                VcsStatusEntry {
                    path: "src/modified.rs".into(),
                    status: VcsFileStatus::Modified,
                },
                VcsStatusEntry {
                    path: "src/staged_add.rs".into(),
                    status: VcsFileStatus::Added,
                },
                VcsStatusEntry {
                    path: "src/deleted.rs".into(),
                    status: VcsFileStatus::Deleted,
                },
                VcsStatusEntry {
                    path: "src/renamed_new.rs".into(),
                    status: VcsFileStatus::Renamed,
                },
                VcsStatusEntry {
                    path: "src/copied_new.rs".into(),
                    status: VcsFileStatus::Copied,
                },
            ]
        );
    }

    #[tokio::test]
    async fn git_working_copy_status_reports_untracked_and_tracked_changes_read_only() {
        let temp = TempDiffDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        std::fs::create_dir_all(repo_dir.join("src")).expect("create src");

        run_fixture_git(temp.path(), &repo_dir, &["init", "-b", "main"]).await;
        std::fs::write(repo_dir.join("src/kept.rs"), "v1\n").expect("write kept");
        std::fs::write(repo_dir.join("src/gone.rs"), "bye\n").expect("write gone");
        run_fixture_git(temp.path(), &repo_dir, &["add", "."]).await;
        run_fixture_git(temp.path(), &repo_dir, &["commit", "-m", "initial"]).await;

        std::fs::write(repo_dir.join("src/kept.rs"), "v2\n").expect("modify kept");
        std::fs::remove_file(repo_dir.join("src/gone.rs")).expect("delete gone");
        std::fs::write(repo_dir.join("src/staged.rs"), "new\n").expect("write staged");
        run_fixture_git(temp.path(), &repo_dir, &["add", "src/staged.rs"]).await;
        std::fs::write(repo_dir.join("src/untracked.rs"), "fresh\n").expect("write untracked");

        let res = crate::get_vcs_status(&repo_dir).await.expect("get_vcs_status");
        let by_path: std::collections::BTreeMap<_, _> = res
            .files
            .into_iter()
            .map(|e| (e.path, e.status))
            .collect();
        assert_eq!(by_path.get("src/kept.rs"), Some(&VcsFileStatus::Modified));
        assert_eq!(by_path.get("src/gone.rs"), Some(&VcsFileStatus::Deleted));
        assert_eq!(by_path.get("src/staged.rs"), Some(&VcsFileStatus::Added));
        assert_eq!(
            by_path.get("src/untracked.rs"),
            Some(&VcsFileStatus::Untracked)
        );
    }

    #[test]
    fn isolated_live_tree_build_git_cmd_applies_env_overrides_without_clobbering_isolation() {
        let temp = TempDiffDir::new().expect("temp dir");
        let temp_git_dir = temp.path().join("gitdir");
        let tmp_index = temp.path().join("index");
        let empty_template_dir = temp.path().join("empty-template");
        std::fs::create_dir_all(&empty_template_dir).expect("empty template dir");
        let repo_path = temp.path().join("repo");
        let fake_home = temp.path().join("fake-home");
        let fake_xdg = temp.path().join("fake-xdg");
        let isolated = IsolatedLiveTree {
            temp,
            temp_git_dir: temp_git_dir.clone(),
            tmp_index: tmp_index.clone(),
            empty_template_dir: empty_template_dir.clone(),
            attr_config: std::ffi::OsString::from("core.attributesFile=/dev/null"),
            excludes_config: None,
            env_overrides: vec![
                ("HOME".into(), fake_home.to_string_lossy().into_owned()),
                (
                    "XDG_CONFIG_HOME".into(),
                    fake_xdg.to_string_lossy().into_owned(),
                ),
                (
                    "GIT_CONFIG_GLOBAL".into(),
                    "/should/be/overridden/by/isolation".into(),
                ),
                (
                    "GIT_TEMPLATE_DIR".into(),
                    "/should/be/overridden/by/empty-template".into(),
                ),
            ],
            wc_live_tree: String::new(),
        };

        let cmd = isolated.build_git_cmd(Path::new("git"), &repo_path, &["status"]);
        let envs: std::collections::HashMap<&std::ffi::OsStr, Option<&std::ffi::OsStr>> =
            cmd.as_std().get_envs().collect();

        assert_eq!(
            envs.get(std::ffi::OsStr::new("HOME")).copied().flatten(),
            Some(fake_home.as_os_str()),
            "build_git_cmd must forward HOME from env_overrides"
        );
        assert_eq!(
            envs.get(std::ffi::OsStr::new("XDG_CONFIG_HOME"))
                .copied()
                .flatten(),
            Some(fake_xdg.as_os_str()),
            "build_git_cmd must forward XDG_CONFIG_HOME from env_overrides"
        );
        assert_eq!(
            envs.get(std::ffi::OsStr::new("GIT_DIR")).copied().flatten(),
            Some(temp_git_dir.as_os_str()),
            "build_git_cmd must keep GIT_DIR isolated"
        );
        assert_eq!(
            envs.get(std::ffi::OsStr::new("GIT_WORK_TREE"))
                .copied()
                .flatten(),
            Some(repo_path.as_os_str()),
            "build_git_cmd must keep GIT_WORK_TREE isolated"
        );
        assert_eq!(
            envs.get(std::ffi::OsStr::new("GIT_INDEX_FILE"))
                .copied()
                .flatten(),
            Some(tmp_index.as_os_str()),
            "build_git_cmd must keep GIT_INDEX_FILE isolated"
        );
        assert_eq!(
            envs.get(std::ffi::OsStr::new("GIT_CONFIG_GLOBAL"))
                .copied()
                .flatten(),
            Some(std::ffi::OsStr::new("/dev/null")),
            "build_git_cmd must keep GIT_CONFIG_GLOBAL=/dev/null even when env_overrides sets it"
        );
        assert_eq!(
            envs.get(std::ffi::OsStr::new("GIT_CONFIG_NOSYSTEM"))
                .copied()
                .flatten(),
            Some(std::ffi::OsStr::new("1")),
            "build_git_cmd must keep GIT_CONFIG_NOSYSTEM=1"
        );
        assert_eq!(
            envs.get(std::ffi::OsStr::new("GIT_TEMPLATE_DIR"))
                .copied()
                .flatten(),
            Some(empty_template_dir.as_os_str()),
            "build_git_cmd must override GIT_TEMPLATE_DIR to empty_template_dir even when env_overrides sets it"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn fixture_git_init_and_commit_ignore_poisoned_template_dir_hooks() {
        use std::os::unix::fs::PermissionsExt;

        let temp = TempDiffDir::new().expect("temp dir");
        let poison_template = temp.path().join("poison-template");
        let poison_hooks = poison_template.join("hooks");
        std::fs::create_dir_all(&poison_hooks).expect("poison hooks dir");
        let hook_marker = temp.path().join("hook-ran");
        let hook_path = poison_hooks.join("pre-commit");
        std::fs::write(
            &hook_path,
            format!("#!/bin/sh\ntouch '{}'\nexit 1\n", hook_marker.display()),
        )
        .expect("write poison pre-commit hook");
        std::fs::set_permissions(&hook_path, std::fs::Permissions::from_mode(0o755))
            .expect("chmod poison hook");

        // 1. Control: without template isolation, pre-seeding GIT_TEMPLATE_DIR onto the
        // command installs the poisoned pre-commit hook and causes `git commit` to run it.
        let control_repo = temp.path().join("control-repo");
        let control_home = temp.path().join("control-home");
        std::fs::create_dir_all(&control_repo).expect("control repo dir");
        std::fs::create_dir_all(&control_home).expect("control home dir");
        let make_control_cmd = |args: &[&str]| {
            let mut cmd = tokio::process::Command::new("git");
            clear_inherited_git_env(&mut cmd);
            cmd.current_dir(&control_repo)
                .env("HOME", &control_home)
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env("GIT_CONFIG_GLOBAL", "/dev/null")
                .env("GIT_TEMPLATE_DIR", &poison_template)
                .env("GIT_AUTHOR_NAME", "Test")
                .env("GIT_AUTHOR_EMAIL", "test@example.com")
                .env("GIT_COMMITTER_NAME", "Test")
                .env("GIT_COMMITTER_EMAIL", "test@example.com")
                .args(args);
            cmd
        };
        let control_init = make_control_cmd(&["init", "-b", "main"])
            .output()
            .await
            .expect("control git init");
        assert!(
            control_init.status.success(),
            "control git init failed: {}",
            String::from_utf8_lossy(&control_init.stderr)
        );
        assert!(
            control_repo.join(".git/hooks/pre-commit").exists(),
            "control git init with poisoned GIT_TEMPLATE_DIR must install pre-commit hook"
        );
        std::fs::write(control_repo.join("file.txt"), "hello\n").expect("write control file");
        let control_add = make_control_cmd(&["add", "file.txt"])
            .output()
            .await
            .expect("control git add");
        assert!(control_add.status.success(), "control git add failed");
        let control_commit = make_control_cmd(&["commit", "-m", "init"])
            .output()
            .await
            .expect("control git commit");
        assert!(
            !control_commit.status.success(),
            "control git commit must fail when poisoned pre-commit hook runs"
        );
        assert!(
            hook_marker.exists(),
            "control git commit must execute poisoned pre-commit hook"
        );
        std::fs::remove_file(&hook_marker).expect("clear hook marker after control");

        // 2. Verify clear_inherited_git_env removes a pre-seeded GIT_TEMPLATE_DIR.
        let mut raw_cmd = tokio::process::Command::new("git");
        raw_cmd.env("GIT_TEMPLATE_DIR", &poison_template);
        clear_inherited_git_env(&mut raw_cmd);
        let removed: std::collections::HashSet<&std::ffi::OsStr> = raw_cmd
            .as_std()
            .get_envs()
            .filter_map(|(k, v)| v.is_none().then_some(k))
            .collect();
        assert!(
            removed.contains(std::ffi::OsStr::new("GIT_TEMPLATE_DIR")),
            "clear_inherited_git_env must remove GIT_TEMPLATE_DIR"
        );

        // 3. Applying fixture isolation to a command pre-seeded with poisoned
        // GIT_TEMPLATE_DIR must prevent the hook from being installed or executed.
        let repo = temp.path().join("repo");
        std::fs::create_dir_all(&repo).expect("repo dir");
        let mut init_cmd = tokio::process::Command::new("git");
        init_cmd.env("GIT_TEMPLATE_DIR", &poison_template);
        apply_fixture_git_isolation(&mut init_cmd, temp.path(), &repo, &["init", "-b", "main"]);
        let init_out = init_cmd.output().await.expect("isolated git init");
        assert!(
            init_out.status.success(),
            "isolated git init failed: {}",
            String::from_utf8_lossy(&init_out.stderr)
        );
        assert!(
            !repo.join(".git/hooks/pre-commit").exists(),
            "isolated git init must not copy hooks from pre-seeded poisoned GIT_TEMPLATE_DIR"
        );

        std::fs::write(repo.join("file.txt"), "hello\n").expect("write file");
        let mut add_cmd = tokio::process::Command::new("git");
        add_cmd.env("GIT_TEMPLATE_DIR", &poison_template);
        apply_fixture_git_isolation(&mut add_cmd, temp.path(), &repo, &["add", "file.txt"]);
        let add_out = add_cmd.output().await.expect("isolated git add");
        assert!(
            add_out.status.success(),
            "isolated git add failed: {}",
            String::from_utf8_lossy(&add_out.stderr)
        );

        let mut commit_cmd = tokio::process::Command::new("git");
        commit_cmd.env("GIT_TEMPLATE_DIR", &poison_template);
        apply_fixture_git_isolation(
            &mut commit_cmd,
            temp.path(),
            &repo,
            &["commit", "-m", "init"],
        );
        let commit_out = commit_cmd.output().await.expect("isolated git commit");
        assert!(
            commit_out.status.success(),
            "isolated git commit failed: {}",
            String::from_utf8_lossy(&commit_out.stderr)
        );
        assert!(
            !hook_marker.exists(),
            "poisoned template pre-commit hook must never run under fixture isolation"
        );
    }
}


use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

/// Git's well-known empty tree SHA-1, used when JJ's virtual root commit (`0000...`) is the diff base.
const GIT_EMPTY_TREE_OID: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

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
use pt_bridge::{VcsDiffDocument,VcsDiffSide,VcsDiffSpec};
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

#[allow(clippy::too_many_arguments)]
async fn run_isolated_working_copy_git_diff_with_bin(
    git_bin: &Path,
    repo_path: &Path,
    real_git_dir: &Path,
    base_oid: &str,
    wc_snapshot_oid: &str,
    reverse: bool,
    paths: Option<&[String]>,

) -> Result<(String,String,TempDiffDir), FleetError> {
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

    let mut diff_args: Vec<&str> = vec!["diff", "--no-ext-diff", "--no-textconv", "-M","-C","--find-copies-harder"];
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
    let diff_out = crate::jj::run_diff(&mut diff_cmd).await?;
    if !diff_out.status.success() {
        return Err(git_command_failed(&diff_args, &diff_out));
    }
    let raw = String::from_utf8_lossy(&diff_out.stdout);
    Ok((normalize_git_hunk_headers(&raw),wc_live_tree,temp))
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

pub(crate) async fn local_live(
    repo: &Repo<'_>,
    dir: &Path,
    mut pin: VcsSnapshot,
    label: String,
    paths: Option<&[String]>,
) -> Result<VcsDiffDocument, FleetError> {
    let reverse = pin.live_side == Some(VcsDiffSide::Old);
    let mut base = pin.resolved_from_commit.as_deref().unwrap();
    let mut seed = pin.resolved_to_commit.as_deref().unwrap();
    if reverse {
        std::mem::swap(&mut base, &mut seed);
    }
    if base.bytes().all(|b| b == b'0') {
        base = GIT_EMPTY_TREE_OID;
    }
    let bin = resolve_executable(Path::new("git"), "git");
    let (raw, tree, temp) = run_isolated_working_copy_git_diff_with_bin(
        &bin,
        &repo.path,
        dir,
        base,
        seed,
        reverse,
        paths,
    )
    .await?;
    let mut doc = crate::jj::parse_preview(label, &raw);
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

pub(crate) async fn live_file(
    repo: &Repo<'_>,
    tree: &str,
    seed: &str,
    path: &str,
) -> Result<String, FleetError> {
    if repo.remote.is_some() {
        return repo.shell(REMOTE_LIVE, &[seed, tree, path], false).await;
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
    repo.git(&[
        "--git-dir",
        dir.path().join("gitdir").to_str().unwrap(),
        "cat-file",
        "blob",
        &format!("{tree}:{path}"),
    ])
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

pub(crate) async fn diff(
    repo: &Repo<'_>,
    spec: &VcsDiffSpec,
    paths: Option<&[String]>,
) -> Result<VcsDiffDocument, FleetError> {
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
                    .unwrap_or(GIT_EMPTY_TREE_OID);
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
                GIT_EMPTY_TREE_OID.into()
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
        if repo.remote.is_none() {
            let common = repo
                .git(&["rev-parse", "--path-format=absolute", "--git-common-dir"])
                .await?;
            return local_live(repo, Path::new(common.trim_end()), pin, label, paths).await;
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
    let mut doc = crate::jj::parse_preview(label, &normalize_git_hunk_headers(&raw));
    doc.snapshot = pin;
    Ok(doc)
}

const REMOTE_LIVE: &str = r#"
set -eu
common=$(git rev-parse --path-format=absolute --git-common-dir)
exclude=$(git config --path --get core.excludesFile || true)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export GIT_DIR="$tmp/repo" GIT_WORK_TREE="$PWD" GIT_INDEX_FILE="$tmp/index"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
mkdir -p "$GIT_DIR/objects/info" "$GIT_DIR/refs" "$GIT_DIR/info"
echo 'ref: refs/heads/main' > "$GIT_DIR/HEAD"
printf '%s\n' "$common/objects" > "$GIT_DIR/objects/info/alternates"
echo '* -filter !diff -text' > "$GIT_DIR/info/attributes"
if test -f "$common/info/exclude"; then cp "$common/info/exclude" "$GIT_DIR/info/exclude"; fi
if test -n "$exclude"; then git config core.excludesFile "$exclude"; fi
git read-tree "$1"
git add -A -- .
tree=$(git write-tree)
if test -n "$2"; then
    test "$tree" = "$2" || { echo 'Working tree changed. Refresh the diff.' >&2; exit 1; }
    git cat-file blob "$tree:$3"
else
    printf '%s\n' "$tree"
    a=$3 b=$tree
    if test "$4" = reverse; then a=$tree b=$3; fi
    shift 4
    git diff --no-ext-diff --no-textconv -M -C --find-copies-harder "$a" "$b" -- "$@"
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
}

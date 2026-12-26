//! Environment and `PATH` hydration for macOS Finder / GUI app launches.

use std::collections::HashSet;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::time::Duration;

#[cfg(all(unix, not(test)))]
use std::sync::OnceLock;

#[cfg(all(unix, not(test)))]
const LOGIN_SHELL_PROBE_TIMEOUT_MS: u64 = 2_500;

#[cfg(unix)]
const LOGIN_PATH_START_SENTINEL: &str = "__PT_PATH_START__";
#[cfg(unix)]
const LOGIN_PATH_END_SENTINEL: &str = "__PT_PATH_END__";

/// Snapshot of process environment inputs used to build `PATH` and locate executables.
#[derive(Debug, Clone, Default)]
struct PathEnv {
    path: Option<OsString>,
    login_shell_path: Vec<PathBuf>,
    home: PathBuf,
    xdg_data_home: Option<OsString>,
    mise_data_dir: Option<OsString>,
}

impl PathEnv {
    fn from_process() -> Self {
        Self {
            path: std::env::var_os("PATH"),
            login_shell_path: cached_login_shell_path().to_vec(),
            home: home_dir(),
            xdg_data_home: std::env::var_os("XDG_DATA_HOME"),
            mise_data_dir: std::env::var_os("MISE_DATA_DIR"),
        }
    }
}

#[cfg(all(unix, not(test)))]
fn default_login_shell() -> PathBuf {
    if let Some(shell) = non_empty_path(std::env::var_os("SHELL").as_ref()) {
        return shell;
    }
    #[cfg(target_os = "macos")]
    {
        PathBuf::from("/bin/zsh")
    }
    #[cfg(not(target_os = "macos"))]
    {
        PathBuf::from("/bin/sh")
    }
}

#[cfg(unix)]
fn parse_login_shell_path_output(raw: &str) -> Vec<PathBuf> {
    let Some(start_idx) = raw.find(LOGIN_PATH_START_SENTINEL) else {
        return Vec::new();
    };
    let after_start = &raw[start_idx + LOGIN_PATH_START_SENTINEL.len()..];
    let Some(end_idx) = after_start.find(LOGIN_PATH_END_SENTINEL) else {
        return Vec::new();
    };
    let path_str = after_start[..end_idx].trim();
    if path_str.is_empty() {
        return Vec::new();
    }
    std::env::split_paths(path_str)
        .filter(|entry| !entry.as_os_str().is_empty())
        .collect()
}

#[cfg(unix)]
fn probe_login_shell_path_with(shell: &Path, timeout: Duration) -> Vec<PathBuf> {
    use std::io::Read;
    use std::process::{Command, Stdio};
    use std::time::Instant;

    const MAX_STDOUT_BYTES: u64 = 256 * 1024;

    let shell_name = shell
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("");
    let is_fish = shell_name == "fish";
    let use_interactive = matches!(shell_name, "zsh" | "bash" | "fish");

    let probe_cmd = if is_fish {
        format!(
            "printf '\\n{LOGIN_PATH_START_SENTINEL}%s{LOGIN_PATH_END_SENTINEL}\\n' (string join : $PATH)"
        )
    } else {
        format!(
            "printf '\\n{LOGIN_PATH_START_SENTINEL}%s{LOGIN_PATH_END_SENTINEL}\\n' \"$PATH\""
        )
    };

    let mut cmd = Command::new(shell);
    if use_interactive {
        cmd.args(["-l", "-i", "-c", &probe_cmd]);
    } else {
        cmd.args(["-l", "-c", &probe_cmd]);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    let Ok(mut child) = cmd.spawn() else {
        return Vec::new();
    };

    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return Vec::new();
    };

    let (tx, rx) = std::sync::mpsc::sync_channel::<Vec<u8>>(1);
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout.take(MAX_STDOUT_BYTES).read_to_end(&mut buf);
        let _ = tx.send(buf);
    });

    let deadline = Instant::now() + timeout;
    let exited = loop {
        match child.try_wait() {
            Ok(Some(_)) => break true,
            Ok(None) => {
                if Instant::now() >= deadline {
                    break false;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => break false,
        }
    };

    if !exited {
        let _ = child.kill();
        let _ = child.wait();
        return Vec::new();
    }

    let remaining = deadline
        .saturating_duration_since(Instant::now())
        .max(Duration::from_millis(50));
    let Ok(bytes) = rx.recv_timeout(remaining) else {
        return Vec::new();
    };

    let output = String::from_utf8_lossy(&bytes);
    parse_login_shell_path_output(&output)
}

fn cached_login_shell_path() -> &'static [PathBuf] {
    #[cfg(any(not(unix), test))]
    {
        &[]
    }
    #[cfg(all(unix, not(test)))]
    {
        static CACHE: OnceLock<Vec<PathBuf>> = OnceLock::new();
        CACHE
            .get_or_init(|| {
                if std::env::var("POLYTOME_DISABLE_LOGIN_SHELL_PATH")
                    .ok()
                    .as_deref()
                    .map(str::trim)
                    == Some("1")
                {
                    return Vec::new();
                }
                let shell = default_login_shell();
                probe_login_shell_path_with(
                    &shell,
                    Duration::from_millis(LOGIN_SHELL_PROBE_TIMEOUT_MS),
                )
            })
            .as_slice()
    }
}

fn non_empty_path(val: Option<&OsString>) -> Option<PathBuf> {
    let raw = val?;
    if raw.is_empty() {
        return None;
    }
    if let Some(s) = raw.to_str() {
        let trimmed = s.trim();
        if trimmed.is_empty() {
            return None;
        }
        return Some(PathBuf::from(trimmed));
    }
    Some(PathBuf::from(raw))
}

fn mise_data_dir_with_env(env: &PathEnv) -> PathBuf {
    if let Some(dir) = non_empty_path(env.mise_data_dir.as_ref()) {
        return dir;
    }
    if let Some(xdg) = non_empty_path(env.xdg_data_home.as_ref()) {
        return xdg.join("mise");
    }
    env.home.join(".local/share/mise")
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Return the user's home directory from `HOME`, falling back to `.`.
pub fn home_dir() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

/// Expand leading `~` or `~/` against the local `HOME` directory.
pub fn expand_tilde_local(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if trimmed == "~" {
        return home_dir();
    }
    if let Some(rest) = trimmed.strip_prefix("~/") {
        return home_dir().join(rest);
    }
    PathBuf::from(trimmed)
}

fn augmented_path_os_with_env(env: &PathEnv) -> OsString {
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();

    if let Some(existing) = env.path.as_ref() {
        for entry in std::env::split_paths(existing) {
            if !entry.as_os_str().is_empty() && seen.insert(entry.clone()) {
                dirs.push(entry);
            }
        }
    }

    for entry in &env.login_shell_path {
        if !entry.as_os_str().is_empty() && seen.insert(entry.clone()) {
            dirs.push(entry.clone());
        }
    }

    let extra = [
        env.home.join(".nix-profile/bin"),
        PathBuf::from("/nix/var/nix/profiles/default/bin"),
        PathBuf::from("/run/current-system/sw/bin"),
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        mise_data_dir_with_env(env).join("shims"),
        env.home.join(".local/bin"),
        env.home.join(".cargo/bin"),
        PathBuf::from("/usr/bin"),
        PathBuf::from("/bin"),
        PathBuf::from("/usr/sbin"),
        PathBuf::from("/sbin"),
    ];

    for candidate in extra {
        if seen.insert(candidate.clone()) {
            dirs.push(candidate);
        }
    }

    std::env::join_paths(dirs).unwrap_or_else(|_| OsString::from("/usr/bin:/bin:/usr/sbin:/sbin"))
}

/// Build an augmented `PATH` containing Nix, Homebrew, mise shims, Cargo, and user-local bin dirs
/// so macOS `.app` bundles launched via Finder (`launchd` minimal PATH) still locate
/// `polytoken`, `jj`, and `ssh`.
pub fn augmented_path_os() -> OsString {
    augmented_path_os_with_env(&PathEnv::from_process())
}

/// Apply the augmented `PATH` to a `tokio::process::Command`.
pub fn apply_augmented_path(command: &mut tokio::process::Command) {
    command.env("PATH", augmented_path_os());
}

fn find_binary_in_version_dir(version_dir: &Path, binary_name: &str) -> Option<PathBuf> {
    let direct = version_dir.join(binary_name);
    if is_executable_file(&direct) {
        return Some(direct);
    }
    let nested = version_dir.join("bin").join(binary_name);
    if is_executable_file(&nested) {
        return Some(nested);
    }
    None
}

fn parse_version_key(name: &str) -> Option<(Vec<u64>, bool)> {
    let trimmed = name.strip_prefix('v').unwrap_or(name);
    let (core, is_stable) = match trimmed.split_once('-') {
        Some((core, _pre)) => (core, false),
        None => (trimmed, true),
    };
    let mut parts = Vec::new();
    for seg in core.split('.') {
        if seg.is_empty() || !seg.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        parts.push(seg.parse::<u64>().ok()?);
    }
    if parts.is_empty() {
        return None;
    }
    Some((parts, is_stable))
}

fn resolve_in_mise_tool_dir(tool_dir: &Path, binary_name: &str) -> Option<PathBuf> {
    for priority_name in ["global", "latest"] {
        let candidate_dir = tool_dir.join(priority_name);
        if candidate_dir.is_dir() {
            if let Some(bin) = find_binary_in_version_dir(&candidate_dir, binary_name) {
                return Some(bin);
            }
        }
    }

    let entries = std::fs::read_dir(tool_dir).ok()?;
    let mut versions: Vec<(Option<(Vec<u64>, bool)>, String, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        if name.starts_with('.') || name == "global" || name == "latest" {
            continue;
        }
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        versions.push((parse_version_key(name), name.to_string(), path));
    }

    versions.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));

    for (_, _, version_dir) in versions {
        if let Some(bin) = find_binary_in_version_dir(&version_dir, binary_name) {
            return Some(bin);
        }
    }

    None
}

fn resolve_in_mise_installs(mise_data_dir: &Path, binary_name: &str) -> Option<PathBuf> {
    if binary_name.is_empty() || binary_name.contains('/') || binary_name.contains('\\') {
        return None;
    }
    let installs_dir = mise_data_dir.join("installs");
    let entries = std::fs::read_dir(&installs_dir).ok()?;
    let suffix = format!("-{binary_name}");

    let mut matching_tools: Vec<(bool, String, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        if name.starts_with('.') {
            continue;
        }
        let exact = name == binary_name;
        if !exact && !name.ends_with(&suffix) {
            continue;
        }
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        matching_tools.push((exact, name.to_string(), path));
    }

    // Prefer exact tool name matches before backend-prefixed names (e.g. `http-polytoken`),
    // then sort deterministically by directory name.
    matching_tools.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));

    for (_, _, tool_dir) in matching_tools {
        if let Some(bin) = resolve_in_mise_tool_dir(&tool_dir, binary_name) {
            return Some(bin);
        }
    }

    None
}

fn resolve_executable_with_env(preferred: &Path, fallback_name: &str, env: &PathEnv) -> PathBuf {
    if preferred.is_absolute() && is_executable_file(preferred) {
        return preferred.to_path_buf();
    }
    if preferred.components().count() > 1 {
        return preferred.to_path_buf();
    }
    let binary_name = preferred
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(fallback_name);
    for dir in std::env::split_paths(&augmented_path_os_with_env(env)) {
        let candidate = dir.join(binary_name);
        if is_executable_file(&candidate) {
            return candidate;
        }
    }
    if let Some(found) = resolve_in_mise_installs(&mise_data_dir_with_env(env), binary_name) {
        return found;
    }
    preferred.to_path_buf()
}

/// Resolve an executable name or fallback path across the augmented `PATH`,
/// falling back to `mise` installs when shims are not configured.
pub fn resolve_executable(preferred: &Path, fallback_name: &str) -> PathBuf {
    resolve_executable_with_env(preferred, fallback_name, &PathEnv::from_process())
}

/// Safe POSIX shell prefix augmenting `PATH` for non-interactive remote SSH commands.
pub const REMOTE_PATH_EXPORT_PREFIX: &str =
    "export PATH=\"$PATH:$HOME/.nix-profile/bin:/nix/var/nix/profiles/default/bin:/run/current-system/sw/bin:/opt/homebrew/bin:/usr/local/bin:${MISE_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/mise}/shims:$HOME/.local/bin:$HOME/.cargo/bin\"; ";

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_test_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "pt-fleet-env-{label}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp test dir");
        dir
    }

    fn write_file_with_mode(path: &Path, executable: bool) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).expect("create parent dirs");
        }
        std::fs::write(path, "#!/bin/sh\necho ok\n").expect("write test binary");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = if executable { 0o755 } else { 0o644 };
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
                .expect("set permissions");
        }
    }

    #[test]
    fn augmented_path_includes_mise_shims_with_standard_precedence() {
        let root = temp_test_dir("mise-precedence");
        let home = root.join("home");
        let xdg = root.join("xdg");
        let mise = root.join("custom-mise");

        // 1. MISE_DATA_DIR wins over XDG_DATA_HOME and HOME.
        let env_mise = PathEnv {
            path: Some(OsString::from("/usr/bin:/bin")),
            login_shell_path: Vec::new(),
            home: home.clone(),
            xdg_data_home: Some(xdg.as_os_str().to_os_string()),
            mise_data_dir: Some(mise.as_os_str().to_os_string()),
        };
        let dirs_mise: Vec<PathBuf> =
            std::env::split_paths(&augmented_path_os_with_env(&env_mise)).collect();
        assert!(dirs_mise.contains(&mise.join("shims")));
        assert!(!dirs_mise.contains(&xdg.join("mise/shims")));
        assert!(!dirs_mise.contains(&home.join(".local/share/mise/shims")));

        // 2. XDG_DATA_HOME/mise wins over HOME when MISE_DATA_DIR is unset or blank.
        let env_xdg = PathEnv {
            path: Some(OsString::from("/usr/bin:/bin")),
            login_shell_path: Vec::new(),
            home: home.clone(),
            xdg_data_home: Some(xdg.as_os_str().to_os_string()),
            mise_data_dir: Some(OsString::from("   ")),
        };
        let dirs_xdg: Vec<PathBuf> =
            std::env::split_paths(&augmented_path_os_with_env(&env_xdg)).collect();
        assert!(dirs_xdg.contains(&xdg.join("mise/shims")));
        assert!(!dirs_xdg.contains(&home.join(".local/share/mise/shims")));

        // 3. HOME/.local/share/mise/shims fallback when both are unset.
        let env_home = PathEnv {
            path: Some(OsString::from("/usr/bin:/bin")),
            login_shell_path: Vec::new(),
            home: home.clone(),
            xdg_data_home: None,
            mise_data_dir: None,
        };
        let dirs_home: Vec<PathBuf> =
            std::env::split_paths(&augmented_path_os_with_env(&env_home)).collect();
        assert!(dirs_home.contains(&home.join(".local/share/mise/shims")));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_executable_finds_mise_shim_under_minimal_path() {
        let root = temp_test_dir("mise-shim");
        let home = root.join("home");
        let shim = home.join(".local/share/mise/shims/polytoken");
        write_file_with_mode(&shim, true);

        let env = PathEnv {
            path: Some(OsString::from("/usr/bin:/bin")),
            login_shell_path: Vec::new(),
            home,
            xdg_data_home: None,
            mise_data_dir: None,
        };
        let resolved = resolve_executable_with_env(Path::new("polytoken"), "polytoken", &env);
        assert_eq!(resolved, shim);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_executable_falls_back_to_mise_installs_and_picks_highest_semver() {
        let root = temp_test_dir("mise-installs-semver");
        let home = root.join("home");
        let tool_dir = home.join(".local/share/mise/installs/http-polytoken");
        let v_old = tool_dir.join("0.10.5/polytoken");
        let v_new = tool_dir.join("0.10.6/polytoken");
        let v_rc = tool_dir.join("0.10.6-rc.1/polytoken");
        write_file_with_mode(&v_old, true);
        write_file_with_mode(&v_new, true);
        write_file_with_mode(&v_rc, true);
        // Dot-file metadata like mise's `.mise.backend.toml` should be ignored.
        std::fs::write(tool_dir.join(".mise.backend.toml"), "backend = 'http'\n")
            .expect("write backend metadata");

        let env = PathEnv {
            path: Some(OsString::from("/usr/bin:/bin")),
            login_shell_path: Vec::new(),
            home: home.clone(),
            xdg_data_home: None,
            mise_data_dir: None,
        };
        let resolved = resolve_executable_with_env(Path::new("polytoken"), "polytoken", &env);
        assert_eq!(resolved, v_new);

        // `latest` symlink/dir takes priority over raw version ordering.
        let v_latest = tool_dir.join("latest/polytoken");
        write_file_with_mode(&v_latest, true);
        let resolved_latest =
            resolve_executable_with_env(Path::new("polytoken"), "polytoken", &env);
        assert_eq!(resolved_latest, v_latest);

        // `global` symlink/dir takes highest priority over `latest`.
        let v_global = tool_dir.join("global/polytoken");
        write_file_with_mode(&v_global, true);
        let resolved_global =
            resolve_executable_with_env(Path::new("polytoken"), "polytoken", &env);
        assert_eq!(resolved_global, v_global);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_executable_finds_mise_installs_bin_subdirectory_layout() {
        let root = temp_test_dir("mise-installs-bin");
        let mise_dir = root.join("mise");
        let bin_path = mise_dir.join("installs/ubi-polytoken/0.11.0/bin/polytoken");
        write_file_with_mode(&bin_path, true);

        let env = PathEnv {
            path: Some(OsString::from("/usr/bin:/bin")),
            login_shell_path: Vec::new(),
            home: root.join("home"),
            xdg_data_home: None,
            mise_data_dir: Some(mise_dir.as_os_str().to_os_string()),
        };
        let resolved = resolve_executable_with_env(Path::new("polytoken"), "polytoken", &env);
        assert_eq!(resolved, bin_path);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn resolve_executable_skips_non_executable_files() {
        let root = temp_test_dir("skip-non-exec");
        let home = root.join("home");
        let non_exec_shim = home.join(".local/share/mise/shims/polytoken");
        write_file_with_mode(&non_exec_shim, false);

        let non_exec_install = home.join(".local/share/mise/installs/http-polytoken/0.11.0/polytoken");
        write_file_with_mode(&non_exec_install, false);

        let exec_install = home.join(".local/share/mise/installs/http-polytoken/0.10.6/polytoken");
        write_file_with_mode(&exec_install, true);

        let env = PathEnv {
            path: Some(OsString::from("/usr/bin:/bin")),
            login_shell_path: Vec::new(),
            home,
            xdg_data_home: None,
            mise_data_dir: None,
        };
        let resolved = resolve_executable_with_env(Path::new("polytoken"), "polytoken", &env);
        assert_eq!(resolved, exec_install);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn augmented_path_merges_process_then_login_shell_then_fallbacks() {
        let root = temp_test_dir("merge-order");
        let home = root.join("home");
        let process_dir = root.join("proc-bin");
        let login_dir = root.join("login-mise-bin");

        let env = PathEnv {
            path: Some(process_dir.as_os_str().to_os_string()),
            login_shell_path: vec![login_dir.clone(), process_dir.clone()],
            home: home.clone(),
            xdg_data_home: None,
            mise_data_dir: None,
        };
        let dirs: Vec<PathBuf> =
            std::env::split_paths(&augmented_path_os_with_env(&env)).collect();

        let proc_idx = dirs.iter().position(|d| d == &process_dir).unwrap();
        let login_idx = dirs.iter().position(|d| d == &login_dir).unwrap();
        let shim_idx = dirs
            .iter()
            .position(|d| d == &home.join(".local/share/mise/shims"))
            .unwrap();
        assert!(proc_idx < login_idx);
        assert!(login_idx < shim_idx);
        // Deduplicated: process_dir appears only once.
        assert_eq!(dirs.iter().filter(|d| *d == &process_dir).count(), 1);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn probe_login_shell_path_ignores_banner_noise_and_handles_fish_and_timeout() {
        use std::os::unix::fs::PermissionsExt;

        let root = temp_test_dir("login-shell-probe");

        // 1. POSIX shell with noisy rc banner before and after the sentinels.
        let fake_zsh = root.join("zsh");
        std::fs::write(
            &fake_zsh,
            "#!/bin/sh\necho 'Welcome to noisy zshrc!'\nprintf '\\n__PT_PATH_START__/opt/custom/bin:/Users/test/.local/share/mise/installs/http-polytoken/0.10.6__PT_PATH_END__\\n'\necho 'trailing rc noise'\n",
        )
        .expect("write fake zsh");
        std::fs::set_permissions(&fake_zsh, std::fs::Permissions::from_mode(0o755))
            .expect("chmod fake zsh");

        let probed = probe_login_shell_path_with(&fake_zsh, Duration::from_secs(2));
        assert_eq!(
            probed,
            vec![
                PathBuf::from("/opt/custom/bin"),
                PathBuf::from("/Users/test/.local/share/mise/installs/http-polytoken/0.10.6"),
            ]
        );

        // 2. Fish shell: verifies probe passes `string join : $PATH` and parses colon-joined output.
        let fake_fish = root.join("fish");
        std::fs::write(
            &fake_fish,
            "#!/bin/sh\nfor arg in \"$@\"; do last=\"$arg\"; done\ncase \"$last\" in\n  *'string join : $PATH'*) printf 'fish banner\\n__PT_PATH_START__/fish/bin:/fish/mise/bin__PT_PATH_END__\\n' ;;\n  *) exit 1 ;;\nesac\n",
        )
        .expect("write fake fish");
        std::fs::set_permissions(&fake_fish, std::fs::Permissions::from_mode(0o755))
            .expect("chmod fake fish");

        let fish_probed = probe_login_shell_path_with(&fake_fish, Duration::from_secs(2));
        assert_eq!(
            fish_probed,
            vec![PathBuf::from("/fish/bin"), PathBuf::from("/fish/mise/bin")]
        );

        // 3. Hanging shell is killed promptly on timeout and returns empty.
        let slow_shell = root.join("slow-sh");
        std::fs::write(&slow_shell, "#!/bin/sh\nsleep 30\n").expect("write slow shell");
        std::fs::set_permissions(&slow_shell, std::fs::Permissions::from_mode(0o755))
            .expect("chmod slow shell");

        let started = std::time::Instant::now();
        let timed_out = probe_login_shell_path_with(&slow_shell, Duration::from_millis(150));
        let elapsed = started.elapsed();
        assert!(timed_out.is_empty());
        assert!(
            elapsed < Duration::from_secs(2),
            "timeout probe took too long: {elapsed:?}"
        );

        let _ = std::fs::remove_dir_all(&root);
    }
}

//! Environment and `PATH` hydration for macOS Finder / GUI app launches.

use std::cmp::Ordering;
use std::collections::HashSet;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
#[cfg(unix)]
use std::sync::{Condvar, Mutex};
#[cfg(unix)]
use std::time::{Duration, Instant};

#[cfg(unix)]
const LOGIN_SHELL_PROBE_TIMEOUT_MS: u64 = 2_500;
#[cfg(unix)]
const LOGIN_SHELL_PROBE_RETRY_COOLDOWN: Duration = Duration::from_secs(30);

#[cfg(unix)]
const LOGIN_PATH_START_SENTINEL: &str = "__PT_PATH_START__";
#[cfg(unix)]
const LOGIN_PATH_END_SENTINEL: &str = "__PT_PATH_END__";

#[cfg(unix)]
static LOGIN_SHELL_PATH_PROBE_ENABLED: AtomicBool = AtomicBool::new(false);

/// Opt in to ambient login-shell `PATH` probing for the current process.
///
/// Desktop and host binaries (`pt-tauri`, `pt-remote-host`, `pt-headless-host`) call this
/// at startup so Finder / LaunchAgent launches inherit tools installed via shell startup
/// files. Library callers and integration tests leave this disabled by default so tests
/// never execute the operator's login shell or startup scripts.
pub fn enable_login_shell_path_probe() {
    #[cfg(unix)]
    LOGIN_SHELL_PATH_PROBE_ENABLED.store(true, AtomicOrdering::Release);
}

#[cfg(unix)]
#[derive(Debug, Clone, PartialEq, Eq)]
enum ProbeOutcome {
    /// Probe succeeded and produced a (possibly empty) list of absolute `PATH` entries.
    Resolved(Vec<PathBuf>),
    /// Probe failed transiently (spawn error, timeout, missing sentinels); retryable after cooldown.
    TransientFailure,
    /// Shell is explicitly unsupported; skip future probes in this process.
    UnsupportedShell,
}

#[cfg(unix)]
struct LoginShellPathState {
    resolved: Option<Vec<PathBuf>>,
    unsupported: bool,
    last_failure: Option<Instant>,
    in_flight: bool,
}

#[cfg(unix)]
struct LoginShellPathCache {
    state: Mutex<LoginShellPathState>,
    cv: Condvar,
}

#[cfg(unix)]
impl LoginShellPathCache {
    const fn new() -> Self {
        Self {
            state: Mutex::new(LoginShellPathState {
                resolved: None,
                unsupported: false,
                last_failure: None,
                in_flight: false,
            }),
            cv: Condvar::new(),
        }
    }

    fn get_or_probe<N, F>(&self, now: N, cooldown: Duration, probe: F) -> Vec<PathBuf>
    where
        N: Fn() -> Instant,
        F: FnOnce() -> ProbeOutcome,
    {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if let Some(paths) = &guard.resolved {
                return paths.clone();
            }
            if guard.unsupported {
                return Vec::new();
            }
            if let Some(failed_at) = guard.last_failure {
                if now().saturating_duration_since(failed_at) < cooldown {
                    return Vec::new();
                }
            }
            if !guard.in_flight {
                guard.in_flight = true;
                break;
            }
            guard = self.cv.wait(guard).unwrap_or_else(|e| e.into_inner());
        }
        drop(guard);

        // Ensure waiters are woken and `in_flight` is cleared even if `probe()` panics.
        struct InFlightGuard<'a>(&'a LoginShellPathCache);
        impl Drop for InFlightGuard<'_> {
            fn drop(&mut self) {
                let mut guard = self.0.state.lock().unwrap_or_else(|e| e.into_inner());
                if guard.in_flight {
                    guard.in_flight = false;
                    self.0.cv.notify_all();
                }
            }
        }
        let in_flight_guard = InFlightGuard(self);

        let outcome = probe();

        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let result = match outcome {
            ProbeOutcome::Resolved(paths) => {
                guard.resolved = Some(paths.clone());
                guard.last_failure = None;
                paths
            }
            ProbeOutcome::UnsupportedShell => {
                if guard.resolved.is_none() {
                    guard.unsupported = true;
                    guard.last_failure = None;
                }
                guard.resolved.clone().unwrap_or_default()
            }
            ProbeOutcome::TransientFailure => {
                if guard.resolved.is_none() {
                    guard.last_failure = Some(now());
                }
                guard.resolved.clone().unwrap_or_default()
            }
        };
        guard.in_flight = false;
        self.cv.notify_all();
        drop(guard);
        std::mem::forget(in_flight_guard);
        result
    }
}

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
            login_shell_path: cached_login_shell_path(),
            home: home_dir(),
            xdg_data_home: std::env::var_os("XDG_DATA_HOME"),
            mise_data_dir: std::env::var_os("MISE_DATA_DIR"),
        }
    }
}

#[cfg(unix)]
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
#[derive(Debug, Clone, PartialEq, Eq)]
struct ShellProbeInvocation {
    args: Vec<String>,
}

#[cfg(unix)]
fn build_login_shell_path_probe_invocation(shell: &Path) -> Option<ShellProbeInvocation> {
    let shell_name = shell
        .file_name()
        .and_then(|name| name.to_str())?
        .to_ascii_lowercase();

    let posix_cmd = format!(
        "printf '\\n{LOGIN_PATH_START_SENTINEL}%s{LOGIN_PATH_END_SENTINEL}\\n' \"$PATH\""
    );

    let args = match shell_name.as_str() {
        "zsh" | "bash" => vec!["-l".into(), "-i".into(), "-c".into(), posix_cmd],
        "sh" | "dash" | "ksh" | "ash" | "mksh" => vec!["-l".into(), "-c".into(), posix_cmd],
        "fish" => vec![
            "-l".into(),
            "-i".into(),
            "-c".into(),
            format!(
                "printf '\\n{LOGIN_PATH_START_SENTINEL}%s{LOGIN_PATH_END_SENTINEL}\\n' (string join : $PATH)"
            ),
        ],
        "nu" => vec![
            "-l".into(),
            "-c".into(),
            format!(
                "print $\"\\n{LOGIN_PATH_START_SENTINEL}($env.PATH | str join (char esep)){LOGIN_PATH_END_SENTINEL}\\n\""
            ),
        ],
        // csh/tcsh reject combining `-l` with `-c`; `-c` reads ~/.cshrc/~/.tcshrc automatically
        // and we source ~/.login when readable.
        "csh" | "tcsh" => vec![
            "-c".into(),
            format!(
                "if ( -r ~/.login ) source ~/.login\nprintf '\\n{LOGIN_PATH_START_SENTINEL}%s{LOGIN_PATH_END_SENTINEL}\\n' \"$PATH\""
            ),
        ],
        _ => return None,
    };

    Some(ShellProbeInvocation { args })
}

#[cfg(unix)]
fn parse_login_shell_path_output(raw: &str) -> Option<Vec<PathBuf>> {
    let start_idx = raw.find(LOGIN_PATH_START_SENTINEL)?;
    let after_start = &raw[start_idx + LOGIN_PATH_START_SENTINEL.len()..];
    let end_idx = after_start.find(LOGIN_PATH_END_SENTINEL)?;
    let path_str = after_start[..end_idx].trim();
    if path_str.is_empty() {
        return Some(Vec::new());
    }
    Some(
        std::env::split_paths(path_str)
            .filter(|entry| !entry.as_os_str().is_empty() && entry.is_absolute())
            .collect(),
    )
}

#[cfg(unix)]
fn bytes_contain(haystack: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty() && haystack.windows(needle.len()).any(|w| w == needle)
}

#[cfg(unix)]
fn probe_login_shell_path_with(shell: &Path, timeout: Duration) -> ProbeOutcome {
    use std::io::Read;
    use std::os::unix::io::AsRawFd;
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};

    const MAX_STDOUT_BYTES: usize = 256 * 1024;

    let Some(invocation) = build_login_shell_path_probe_invocation(shell) else {
        return ProbeOutcome::UnsupportedShell;
    };

    let mut cmd = Command::new(shell);
    cmd.args(&invocation.args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    // Place the probe shell in its own session/process group so we can reliably terminate
    // any background descendants that inherited stdout without affecting the parent process.
    // SAFETY: `setsid` and `setpgid` are async-signal-safe POSIX syscalls.
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() == -1 && libc::setpgid(0, 0) == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }

    let Ok(mut child) = cmd.spawn() else {
        return ProbeOutcome::TransientFailure;
    };

    let pid = child.id() as libc::pid_t;
    let Some(mut stdout) = child.stdout.take() else {
        kill_process_group_and_reap(pid, &mut child);
        return ProbeOutcome::TransientFailure;
    };

    let fd = stdout.as_raw_fd();
    // SAFETY: `fcntl` on a valid open pipe fd owned by `stdout`.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        drop(stdout);
        kill_process_group_and_reap(pid, &mut child);
        return ProbeOutcome::TransientFailure;
    }

    let end_bytes = LOGIN_PATH_END_SENTINEL.as_bytes();
    let mut buf: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 4096];
    let deadline = Instant::now() + timeout;

    'read_loop: loop {
        if bytes_contain(&buf, end_bytes) || buf.len() >= MAX_STDOUT_BYTES {
            break;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        let poll_ms = remaining.as_millis().min(50) as libc::c_int;
        let mut pfd = libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        };
        // SAFETY: `pfd` points to a single valid `pollfd` struct.
        let poll_rc = unsafe { libc::poll(&mut pfd, 1, poll_ms) };
        if poll_rc < 0 {
            let err = std::io::Error::last_os_error();
            if err.kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            break;
        }
        if poll_rc == 0 {
            continue;
        }

        loop {
            let space = MAX_STDOUT_BYTES.saturating_sub(buf.len());
            if space == 0 {
                break 'read_loop;
            }
            let max_read = chunk.len().min(space);
            match stdout.read(&mut chunk[..max_read]) {
                Ok(0) => break 'read_loop,
                Ok(n) => {
                    buf.extend_from_slice(&chunk[..n]);
                    if bytes_contain(&buf, end_bytes) {
                        break 'read_loop;
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => break,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break 'read_loop,
            }
        }
    }

    // Close the read end before terminating the process group and reaping the child so
    // background jobs that inherited stdout are cleaned up and `pid` cannot be recycled
    // before `kill(-pid, SIGKILL)`.
    drop(stdout);
    kill_process_group_and_reap(pid, &mut child);

    let output = String::from_utf8_lossy(&buf);
    match parse_login_shell_path_output(&output) {
        Some(paths) => ProbeOutcome::Resolved(paths),
        None => ProbeOutcome::TransientFailure,
    }
}

#[cfg(unix)]
fn kill_process_group_and_reap(pid: libc::pid_t, child: &mut std::process::Child) {
    if pid > 0 {
        // SAFETY: `child` has not been reaped yet so its process group ID cannot be recycled,
        // and `pre_exec` guaranteed it runs in its own process group distinct from the parent.
        unsafe {
            let _ = libc::kill(-pid, libc::SIGKILL);
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn cached_login_shell_path() -> Vec<PathBuf> {
    #[cfg(not(unix))]
    {
        Vec::new()
    }
    #[cfg(unix)]
    {
        if !LOGIN_SHELL_PATH_PROBE_ENABLED.load(AtomicOrdering::Acquire) {
            return Vec::new();
        }
        if std::env::var("POLYTOME_DISABLE_LOGIN_SHELL_PATH")
            .ok()
            .as_deref()
            .map(str::trim)
            == Some("1")
        {
            return Vec::new();
        }

        static CACHE: LoginShellPathCache = LoginShellPathCache::new();

        CACHE.get_or_probe(Instant::now, LOGIN_SHELL_PROBE_RETRY_COOLDOWN, || {
            let shell = default_login_shell();
            probe_login_shell_path_with(
                &shell,
                Duration::from_millis(LOGIN_SHELL_PROBE_TIMEOUT_MS),
            )
        })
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
            if !entry.as_os_str().is_empty() && entry.is_absolute() && seen.insert(entry.clone()) {
                dirs.push(entry);
            }
        }
    }

    for entry in &env.login_shell_path {
        if !entry.as_os_str().is_empty() && entry.is_absolute() && seen.insert(entry.clone()) {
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
        if candidate.is_absolute() && seen.insert(candidate.clone()) {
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

fn executable_candidates_for_os(binary_name: &str, is_windows: bool) -> Vec<String> {
    if is_windows && Path::new(binary_name).extension().is_none() {
        let mut candidates = Vec::with_capacity(4);
        for ext in [".exe", ".cmd", ".bat"] {
            candidates.push(format!("{binary_name}{ext}"));
        }
        candidates.push(binary_name.to_string());
        candidates
    } else {
        vec![binary_name.to_string()]
    }
}

fn find_binary_in_version_dir_for_os(
    version_dir: &Path,
    binary_name: &str,
    is_windows: bool,
) -> Option<PathBuf> {
    let candidates = executable_candidates_for_os(binary_name, is_windows);
    for candidate_name in &candidates {
        let direct = version_dir.join(candidate_name);
        if is_executable_file(&direct) {
            return Some(direct);
        }
    }
    let bin_dir = version_dir.join("bin");
    for candidate_name in &candidates {
        let nested = bin_dir.join(candidate_name);
        if is_executable_file(&nested) {
            return Some(nested);
        }
    }
    None
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PreReleaseIdent {
    Numeric(u64),
    AlphaNumeric(String),
}

impl Ord for PreReleaseIdent {
    fn cmp(&self, other: &Self) -> Ordering {
        match (self, other) {
            (Self::Numeric(a), Self::Numeric(b)) => a.cmp(b),
            // SemVer 2.0.0 §11.4.3: numeric identifiers always have lower precedence than non-numeric.
            (Self::Numeric(_), Self::AlphaNumeric(_)) => Ordering::Less,
            (Self::AlphaNumeric(_), Self::Numeric(_)) => Ordering::Greater,
            (Self::AlphaNumeric(a), Self::AlphaNumeric(b)) => a.cmp(b),
        }
    }
}

impl PartialOrd for PreReleaseIdent {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedVersion {
    core: Vec<u64>,
    prerelease: Option<Vec<PreReleaseIdent>>,
}

impl Ord for ParsedVersion {
    fn cmp(&self, other: &Self) -> Ordering {
        self.core.cmp(&other.core).then_with(|| {
            match (&self.prerelease, &other.prerelease) {
                (None, None) => Ordering::Equal,
                // Release version has higher precedence than pre-release.
                (None, Some(_)) => Ordering::Greater,
                (Some(_), None) => Ordering::Less,
                (Some(a), Some(b)) => a.cmp(b),
            }
        })
    }
}

impl PartialOrd for ParsedVersion {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

fn parse_version_key(name: &str) -> Option<ParsedVersion> {
    let trimmed = name.strip_prefix('v').unwrap_or(name);
    // SemVer 2.0.0 §10: build metadata (`+...`) is ignored when determining version precedence.
    let without_build = match trimmed.split_once('+') {
        Some((before, _build)) => before,
        None => trimmed,
    };
    let (core_str, pre_str) = match without_build.split_once('-') {
        Some((core, pre)) => (core, Some(pre)),
        None => (without_build, None),
    };

    let mut core = Vec::new();
    for seg in core_str.split('.') {
        if seg.is_empty() || !seg.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        core.push(seg.parse::<u64>().ok()?);
    }
    if core.is_empty() {
        return None;
    }

    let prerelease = match pre_str {
        None => None,
        Some(raw_pre) => {
            if raw_pre.is_empty() {
                return None;
            }
            let mut idents = Vec::new();
            for seg in raw_pre.split('.') {
                if seg.is_empty() {
                    return None;
                }
                if seg.bytes().all(|b| b.is_ascii_digit()) {
                    idents.push(PreReleaseIdent::Numeric(seg.parse::<u64>().ok()?));
                } else {
                    idents.push(PreReleaseIdent::AlphaNumeric(seg.to_string()));
                }
            }
            Some(idents)
        }
    };

    Some(ParsedVersion { core, prerelease })
}

fn resolve_in_mise_tool_dir_for_os(
    tool_dir: &Path,
    binary_name: &str,
    is_windows: bool,
) -> Option<PathBuf> {
    for priority_name in ["global", "latest"] {
        let candidate_dir = tool_dir.join(priority_name);
        if candidate_dir.is_dir() {
            if let Some(bin) =
                find_binary_in_version_dir_for_os(&candidate_dir, binary_name, is_windows)
            {
                return Some(bin);
            }
        }
    }

    let entries = std::fs::read_dir(tool_dir).ok()?;
    let mut versions: Vec<(Option<ParsedVersion>, String, PathBuf)> = Vec::new();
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
        if let Some(bin) = find_binary_in_version_dir_for_os(&version_dir, binary_name, is_windows)
        {
            return Some(bin);
        }
    }

    None
}

fn resolve_in_mise_installs_for_os(
    mise_data_dir: &Path,
    binary_name: &str,
    is_windows: bool,
) -> Option<PathBuf> {
    if !mise_data_dir.is_absolute()
        || binary_name.is_empty()
        || binary_name.contains('/')
        || binary_name.contains('\\')
    {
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
        if let Some(bin) = resolve_in_mise_tool_dir_for_os(&tool_dir, binary_name, is_windows) {
            return Some(bin);
        }
    }

    None
}

fn resolve_executable_with_env_for_os(
    preferred: &Path,
    fallback_name: &str,
    env: &PathEnv,
    is_windows: bool,
) -> PathBuf {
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
    let candidates = executable_candidates_for_os(binary_name, is_windows);
    for dir in std::env::split_paths(&augmented_path_os_with_env(env)) {
        if !dir.is_absolute() {
            continue;
        }
        for candidate_name in &candidates {
            let candidate = dir.join(candidate_name);
            if candidate.is_absolute() && is_executable_file(&candidate) {
                return candidate;
            }
        }
    }
    let mise_dir = mise_data_dir_with_env(env);
    if let Some(found) = resolve_in_mise_installs_for_os(&mise_dir, binary_name, is_windows) {
        if found.is_absolute() {
            return found;
        }
    }
    preferred.to_path_buf()
}

fn resolve_executable_with_env(preferred: &Path, fallback_name: &str, env: &PathEnv) -> PathBuf {
    resolve_executable_with_env_for_os(preferred, fallback_name, env, cfg!(windows))
}

/// Resolve an executable name or fallback path across the augmented `PATH`,
/// falling back to `mise` installs when shims are not configured.
pub fn resolve_executable(preferred: &Path, fallback_name: &str) -> PathBuf {
    resolve_executable_with_env(preferred, fallback_name, &PathEnv::from_process())
}

/// Safe POSIX shell prefix augmenting `PATH` for non-interactive remote SSH commands.
///
/// Strips empty and relative components from the inherited `$PATH` (keeping only absolute
/// entries starting with `/`) before appending trusted fallback directories, so a subsequent
/// `cd` into a reviewed repository never searches the repository before trusted tools.
/// Preserves positional parameters (`$1`, `$@`) and `IFS`.
pub const REMOTE_PATH_EXPORT_PREFIX: &str = "_pt_in=\"${PATH:+$PATH:}$HOME/.nix-profile/bin:/nix/var/nix/profiles/default/bin:/run/current-system/sw/bin:/opt/homebrew/bin:/usr/local/bin:${MISE_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/mise}/shims:$HOME/.local/bin:$HOME/.cargo/bin:/usr/bin:/bin:/usr/sbin:/sbin\"; _pt_out=\"\"; while [ -n \"$_pt_in\" ]; do _pt_d=\"${_pt_in%%:*}\"; case \"$_pt_d\" in /*) _pt_out=\"${_pt_out:+$_pt_out:}$_pt_d\" ;; esac; case \"$_pt_in\" in *:*) _pt_in=\"${_pt_in#*:}\" ;; *) _pt_in=\"\" ;; esac; done; export PATH=\"$_pt_out\"; unset _pt_in _pt_out _pt_d; ";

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
    fn augmented_path_and_resolve_executable_strip_relative_and_empty_entries() {
        let root = temp_test_dir("strip-relative-path");
        let home = root.join("home");
        let trusted_bin = root.join("trusted-bin");
        let trusted_jj = trusted_bin.join("jj");
        write_file_with_mode(&trusted_jj, true);

        let raw_path = std::env::join_paths([
            PathBuf::from(""),
            PathBuf::from("."),
            PathBuf::from("bin"),
            PathBuf::from("./tools"),
            trusted_bin.clone(),
        ])
        .expect("join paths");

        let login_bin = root.join("login-bin");
        let env = PathEnv {
            path: Some(raw_path),
            login_shell_path: vec![
                PathBuf::from("."),
                PathBuf::from("rel/bin"),
                login_bin.clone(),
            ],
            home: PathBuf::from("."), // relative HOME must not leak relative fallback dirs
            xdg_data_home: Some(OsString::from("relative-xdg")),
            mise_data_dir: Some(OsString::from("relative-mise")),
        };

        let dirs: Vec<PathBuf> =
            std::env::split_paths(&augmented_path_os_with_env(&env)).collect();
        assert!(
            dirs.iter().all(|d| d.is_absolute()),
            "augmented PATH must contain only absolute directories, got: {dirs:?}"
        );
        assert!(dirs.contains(&trusted_bin));
        assert!(dirs.contains(&login_bin));
        assert!(!dirs.contains(&PathBuf::from(".")));
        assert!(!dirs.contains(&PathBuf::from("bin")));

        let resolved = resolve_executable_with_env(Path::new("jj"), "jj", &env);
        assert!(resolved.is_absolute());
        assert_eq!(resolved, trusted_jj);

        let _ = std::fs::remove_dir_all(&root);
        let _ = home;
    }

    #[cfg(unix)]
    #[test]
    fn remote_path_export_prefix_strips_empty_and_relative_entries_in_posix_sh() {
        use std::process::Command;

        for (label, input_path) in [
            ("empty", ""),
            ("leading_colon", ":/usr/bin"),
            ("trailing_colon", "/usr/bin:"),
            ("double_colon", "/usr/bin::/bin"),
            ("relative_entries", ".:bin:./tools:/opt/custom/bin"),
        ] {
            let script = format!("{REMOTE_PATH_EXPORT_PREFIX}printf '%s|%s' \"$PATH\" \"$1\"");
            let out = Command::new("/bin/sh")
                .args(["-c", &script, "pt-test", "arg1-preserved"])
                .env("PATH", input_path)
                .env("HOME", "/tmp/pt-remote-home")
                .env_remove("MISE_DATA_DIR")
                .env_remove("XDG_DATA_HOME")
                .output()
                .expect("run /bin/sh");
            assert!(
                out.status.success(),
                "case {label} failed: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            let stdout = String::from_utf8(out.stdout).expect("utf8 stdout");
            let (resulting_path, preserved_arg) =
                stdout.split_once('|').expect("output delimiter");
            assert_eq!(
                preserved_arg, "arg1-preserved",
                "case {label}: positional args must be preserved"
            );
            assert!(
                !resulting_path.is_empty(),
                "case {label}: resulting PATH must not be empty"
            );
            for segment in resulting_path.split(':') {
                assert!(
                    segment.starts_with('/'),
                    "case {label}: found empty or relative PATH entry {segment:?} in {resulting_path:?}"
                );
            }
            assert!(
                resulting_path
                    .split(':')
                    .any(|s| s == "/tmp/pt-remote-home/.local/share/mise/shims"),
                "case {label}: missing mise shims fallback in {resulting_path:?}"
            );
            if label == "relative_entries" {
                assert!(
                    resulting_path.split(':').any(|s| s == "/opt/custom/bin"),
                    "case {label}: absolute entry should be preserved in {resulting_path:?}"
                );
            }
        }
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
    fn parse_version_key_follows_semver_precedence() {
        let rc9 = parse_version_key("1.0.0-rc.9").expect("parse rc.9");
        let rc10 = parse_version_key("1.0.0-rc.10").expect("parse rc.10");
        let release_1 = parse_version_key("1.0.0").expect("parse 1.0.0");
        let build_2 = parse_version_key("2.0.0+build.123").expect("parse 2.0.0+build");
        let pre_alpha = parse_version_key("1.0.0-1").expect("parse numeric pre");
        let pre_beta = parse_version_key("1.0.0-alpha").expect("parse alpha pre");

        assert!(rc10 > rc9, "1.0.0-rc.10 must sort above 1.0.0-rc.9");
        assert!(release_1 > rc10, "1.0.0 must sort above 1.0.0-rc.10");
        assert!(build_2 > release_1, "2.0.0+build must sort above 1.0.0");
        assert!(
            pre_beta > pre_alpha,
            "non-numeric prerelease must sort above numeric prerelease"
        );
        assert!(parse_version_key("1.0.0-").is_none());
        assert!(parse_version_key("not-a-version").is_none());
    }

    #[test]
    fn resolve_executable_falls_back_to_mise_installs_and_picks_highest_semver() {
        let root = temp_test_dir("mise-installs-semver");
        let home = root.join("home");
        let tool_dir = home.join(".local/share/mise/installs/http-polytoken");
        let v_old = tool_dir.join("0.10.5/polytoken");
        let v_rc9 = tool_dir.join("1.0.0-rc.9/polytoken");
        let v_rc10 = tool_dir.join("1.0.0-rc.10/polytoken");
        write_file_with_mode(&v_old, true);
        write_file_with_mode(&v_rc9, true);
        write_file_with_mode(&v_rc10, true);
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
        // 1.0.0-rc.10 beats 1.0.0-rc.9 and 0.10.5.
        assert_eq!(
            resolve_executable_with_env(Path::new("polytoken"), "polytoken", &env),
            v_rc10
        );

        // 1.0.0 release beats 1.0.0-rc.10.
        let v_release = tool_dir.join("1.0.0/polytoken");
        write_file_with_mode(&v_release, true);
        assert_eq!(
            resolve_executable_with_env(Path::new("polytoken"), "polytoken", &env),
            v_release
        );

        // 2.0.0+build beats 1.0.0.
        let v_build = tool_dir.join("2.0.0+build/polytoken");
        write_file_with_mode(&v_build, true);
        assert_eq!(
            resolve_executable_with_env(Path::new("polytoken"), "polytoken", &env),
            v_build
        );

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

    #[test]
    fn windows_executable_candidates_and_mise_resolution() {
        assert_eq!(
            executable_candidates_for_os("polytoken", false),
            vec!["polytoken"]
        );
        assert_eq!(
            executable_candidates_for_os("polytoken", true),
            vec!["polytoken.exe", "polytoken.cmd", "polytoken.bat", "polytoken"]
        );
        assert_eq!(
            executable_candidates_for_os("polytoken.exe", true),
            vec!["polytoken.exe"]
        );

        let root = temp_test_dir("win-mise-exe");
        let mise_dir = root.join("mise");
        let mise_bin_dir = mise_dir.join("installs/http-polytoken/0.11.0/bin");
        let shim_path = mise_bin_dir.join("polytoken");
        let exe_path = mise_bin_dir.join("polytoken.exe");
        write_file_with_mode(&shim_path, true);
        write_file_with_mode(&exe_path, true);

        let env = PathEnv {
            path: Some(OsString::from("/usr/bin:/bin")),
            login_shell_path: Vec::new(),
            home: root.join("home"),
            xdg_data_home: None,
            mise_data_dir: Some(mise_dir.as_os_str().to_os_string()),
        };

        let resolved =
            resolve_executable_with_env_for_os(Path::new("polytoken"), "polytoken", &env, true);
        assert_eq!(resolved, exe_path);

        // Coexisting extensionless shim and `.exe` in a PATH directory also prefer `.exe`.
        let path_bin = root.join("path-bin");
        let path_shim = path_bin.join("polytoken");
        let path_exe = path_bin.join("polytoken.exe");
        write_file_with_mode(&path_shim, true);
        write_file_with_mode(&path_exe, true);

        let env_path = PathEnv {
            path: Some(path_bin.as_os_str().to_os_string()),
            login_shell_path: Vec::new(),
            home: root.join("home"),
            xdg_data_home: None,
            mise_data_dir: None,
        };
        let resolved_path =
            resolve_executable_with_env_for_os(Path::new("polytoken"), "polytoken", &env_path, true);
        assert_eq!(resolved_path, path_exe);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn resolve_executable_skips_non_executable_files() {
        let root = temp_test_dir("skip-non-exec");
        let home = root.join("home");
        let non_exec_shim = home.join(".local/share/mise/shims/polytoken");
        write_file_with_mode(&non_exec_shim, false);

        let non_exec_install =
            home.join(".local/share/mise/installs/http-polytoken/0.11.0/polytoken");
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
    fn shell_probe_invocation_dispatches_by_shell_and_skips_unknown() {
        let zsh = build_login_shell_path_probe_invocation(Path::new("/bin/zsh")).unwrap();
        assert_eq!(&zsh.args[..3], &["-l", "-i", "-c"]);
        assert!(zsh.args[3].contains("\"$PATH\""));

        let bash = build_login_shell_path_probe_invocation(Path::new("/usr/bin/bash")).unwrap();
        assert_eq!(&bash.args[..3], &["-l", "-i", "-c"]);
        assert!(bash.args[3].contains("\"$PATH\""));

        let dash = build_login_shell_path_probe_invocation(Path::new("/bin/dash")).unwrap();
        assert_eq!(&dash.args[..2], &["-l", "-c"]);
        assert!(dash.args[2].contains("\"$PATH\""));

        let fish = build_login_shell_path_probe_invocation(Path::new("/opt/homebrew/bin/fish"))
            .unwrap();
        assert_eq!(&fish.args[..3], &["-l", "-i", "-c"]);
        assert!(fish.args[3].contains("string join : $PATH"));

        let nu = build_login_shell_path_probe_invocation(Path::new("/usr/local/bin/nu")).unwrap();
        assert_eq!(&nu.args[..2], &["-l", "-c"]);
        assert!(nu.args[2].contains("$env.PATH | str join (char esep)"));

        for csh_path in ["/bin/csh", "/bin/tcsh"] {
            let csh = build_login_shell_path_probe_invocation(Path::new(csh_path)).unwrap();
            assert_eq!(csh.args[0], "-c");
            assert!(!csh.args.iter().any(|a| a == "-l"));
            assert!(csh.args[1].contains("~/.login"));
            assert!(csh.args[1].contains("\"$PATH\""));
        }

        assert!(build_login_shell_path_probe_invocation(Path::new("/usr/bin/elvish")).is_none());
        assert!(build_login_shell_path_probe_invocation(Path::new("/usr/bin/nologin")).is_none());
        assert!(build_login_shell_path_probe_invocation(Path::new("")).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn login_shell_path_cache_retries_after_transient_failure_cooldown() {
        use std::cell::Cell;

        let cache = LoginShellPathCache::new();
        let t0 = Instant::now();
        let clock = Cell::new(t0);
        let now = || clock.get();
        let cooldown = Duration::from_secs(30);

        // Simulate a slow probe that takes 5s before failing transiently; the 30s cooldown
        // must be measured from when failure is observed (t0 + 5s), not when the probe started.
        let first = cache.get_or_probe(now, cooldown, || {
            clock.set(t0 + Duration::from_secs(5));
            ProbeOutcome::TransientFailure
        });
        assert!(first.is_empty());

        // Within cooldown measured from completion (t0 + 34s = 29s after failure at t0 + 5s):
        // must not re-probe even though 34s have elapsed since the probe started.
        clock.set(t0 + Duration::from_secs(34));
        let mut called = false;
        let second = cache.get_or_probe(now, cooldown, || {
            called = true;
            ProbeOutcome::Resolved(vec![PathBuf::from("/opt/bin")])
        });
        assert!(!called);
        assert!(second.is_empty());

        // After cooldown measured from completion (t0 + 35s = 30s after failure at t0 + 5s):
        // retries and caches the resolved result.
        clock.set(t0 + Duration::from_secs(35));
        let third = cache.get_or_probe(now, cooldown, || {
            ProbeOutcome::Resolved(vec![PathBuf::from("/opt/bin")])
        });
        assert_eq!(third, vec![PathBuf::from("/opt/bin")]);

        // Subsequent calls return cached result without re-probing.
        clock.set(t0 + Duration::from_secs(100));
        let mut called_again = false;
        let fourth = cache.get_or_probe(now, cooldown, || {
            called_again = true;
            ProbeOutcome::TransientFailure
        });
        assert!(!called_again);
        assert_eq!(fourth, vec![PathBuf::from("/opt/bin")]);
    }

    #[cfg(unix)]
    #[test]
    fn login_shell_path_cache_serializes_concurrent_cold_probes() {
        use std::sync::atomic::AtomicUsize;
        use std::sync::{Arc, Barrier};

        let cache = Arc::new(LoginShellPathCache::new());
        let probe_calls = Arc::new(AtomicUsize::new(0));
        let expected = vec![PathBuf::from("/opt/concurrent/bin")];
        let threads = 8;
        let barrier = Arc::new(Barrier::new(threads));
        let t0 = Instant::now();
        let cooldown = Duration::from_secs(30);

        let handles: Vec<_> = (0..threads)
            .map(|_| {
                let cache = Arc::clone(&cache);
                let probe_calls = Arc::clone(&probe_calls);
                let expected = expected.clone();
                let barrier = Arc::clone(&barrier);
                std::thread::spawn(move || {
                    barrier.wait();
                    cache.get_or_probe(|| t0, cooldown, || {
                        probe_calls.fetch_add(1, AtomicOrdering::SeqCst);
                        std::thread::sleep(Duration::from_millis(50));
                        ProbeOutcome::Resolved(expected)
                    })
                })
            })
            .collect();

        for handle in handles {
            let result = handle.join().expect("join racing thread");
            assert_eq!(result, expected);
        }
        assert_eq!(
            probe_calls.load(AtomicOrdering::SeqCst),
            1,
            "concurrent cold lookups must run only a single probe"
        );
    }

    #[cfg(unix)]
    #[test]
    fn probe_login_shell_path_ignores_banner_noise_handles_fish_bg_jobs_and_timeout() {
        use std::os::unix::fs::PermissionsExt;

        let root = temp_test_dir("login-shell-probe");

        // 1. POSIX shell with noisy rc banner before and after the sentinels, plus a relative entry.
        let fake_zsh = root.join("zsh");
        std::fs::write(
            &fake_zsh,
            "#!/bin/sh\necho 'Welcome to noisy zshrc!'\nprintf '\\n__PT_PATH_START__.:rel/bin:/opt/custom/bin:/Users/test/.local/share/mise/installs/http-polytoken/0.10.6__PT_PATH_END__\\n'\necho 'trailing rc noise'\n",
        )
        .expect("write fake zsh");
        std::fs::set_permissions(&fake_zsh, std::fs::Permissions::from_mode(0o755))
            .expect("chmod fake zsh");

        let probed = probe_login_shell_path_with(&fake_zsh, Duration::from_secs(2));
        assert_eq!(
            probed,
            ProbeOutcome::Resolved(vec![
                PathBuf::from("/opt/custom/bin"),
                PathBuf::from("/Users/test/.local/share/mise/installs/http-polytoken/0.10.6"),
            ])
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
            ProbeOutcome::Resolved(vec![
                PathBuf::from("/fish/bin"),
                PathBuf::from("/fish/mise/bin"),
            ])
        );

        // 3. Background job inheriting stdout must NOT cause a timeout or survive cleanup.
        // Keep the grandchild's stdout inherited from the probe pipe (so stdout does NOT
        // reach EOF when the shell exits) while also holding a fixture-owned FIFO write end
        // on fd 3: EOF on the FIFO read end proves the grandchild terminated even in
        // containers where PID 1 does not reap orphaned zombies.
        let bg_fifo = root.join("bg.fifo");
        let bg_fifo_c = std::ffi::CString::new(bg_fifo.as_os_str().as_encoded_bytes())
            .expect("fifo path cstring");
        let mkfifo_rc = unsafe { libc::mkfifo(bg_fifo_c.as_ptr(), 0o600) };
        assert_eq!(
            mkfifo_rc,
            0,
            "mkfifo failed: {}",
            std::io::Error::last_os_error()
        );
        let fifo_fd = unsafe { libc::open(bg_fifo_c.as_ptr(), libc::O_RDONLY | libc::O_NONBLOCK) };
        assert!(
            fifo_fd >= 0,
            "open fifo read end failed: {}",
            std::io::Error::last_os_error()
        );
        let mut fifo_reader = unsafe {
            use std::os::unix::io::FromRawFd;
            std::fs::File::from_raw_fd(fifo_fd)
        };

        let fake_bg_bash = root.join("bash");
        std::fs::write(
            &fake_bg_bash,
            format!(
                "#!/bin/sh\nexec 3>'{}'\nprintf 'x' >&3\nsleep 30 <&- 3>&3 &\nexec 3>&-\nprintf '\\n__PT_PATH_START__/bg/ok/bin__PT_PATH_END__\\n'\nexit 0\n",
                bg_fifo.display()
            ),
        )
        .expect("write fake bg bash");
        std::fs::set_permissions(&fake_bg_bash, std::fs::Permissions::from_mode(0o755))
            .expect("chmod fake bg bash");

        let started_bg = Instant::now();
        let bg_probed = probe_login_shell_path_with(&fake_bg_bash, Duration::from_secs(3));
        let bg_elapsed = started_bg.elapsed();
        assert_eq!(
            bg_probed,
            ProbeOutcome::Resolved(vec![PathBuf::from("/bg/ok/bin")])
        );
        assert!(
            bg_elapsed < Duration::from_secs(2),
            "background-job probe should return promptly upon end marker, took: {bg_elapsed:?}"
        );

        // Drain the sentinel byte and assert EOF arrives promptly once the process group is killed.
        let mut saw_marker = false;
        let mut saw_eof = false;
        let mut byte = [0u8; 16];
        let eof_deadline = Instant::now() + Duration::from_secs(1);
        while Instant::now() < eof_deadline {
            use std::io::Read;
            match fifo_reader.read(&mut byte) {
                Ok(0) => {
                    saw_eof = true;
                    break;
                }
                Ok(n) => {
                    if byte[..n].contains(&b'x') {
                        saw_marker = true;
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) => panic!("unexpected error reading bg fifo: {e}"),
            }
        }
        assert!(
            saw_marker,
            "background job fixture should have opened the FIFO and written sentinel byte"
        );
        assert!(
            saw_eof,
            "background descendant should have been terminated and released its FIFO write end"
        );

        // 4. Hanging shell is killed promptly on timeout and returns TransientFailure.
        let slow_shell = root.join("sh");
        std::fs::write(&slow_shell, "#!/bin/sh\nsleep 30\n").expect("write slow shell");
        std::fs::set_permissions(&slow_shell, std::fs::Permissions::from_mode(0o755))
            .expect("chmod slow shell");

        let started = Instant::now();
        let timed_out = probe_login_shell_path_with(&slow_shell, Duration::from_millis(150));
        let elapsed = started.elapsed();
        assert_eq!(timed_out, ProbeOutcome::TransientFailure);
        assert!(
            elapsed < Duration::from_secs(2),
            "timeout probe took too long: {elapsed:?}"
        );

        let _ = std::fs::remove_dir_all(&root);
    }
}

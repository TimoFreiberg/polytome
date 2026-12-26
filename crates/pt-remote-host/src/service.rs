use anyhow::{anyhow, bail, ensure, Context, Result};
use std::{
    env, fs,
    io::Write,
    path::{Path, PathBuf},
    process::Command,
};
use uuid::Uuid;

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub const LAUNCHD_LABEL: &str = "dev.polytome.remote-host";
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub const SYSTEMD_UNIT: &str = "pt-remote-host.service";

pub struct InstalledService {
    pub path: PathBuf,
    pub previous_unit: Option<String>,
    pub previous_was_running: bool,
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    pub previous_was_enabled: bool,
}

/// Per-user lock anchored next to the global per-user service unit, serializing `setup` and
/// `uninstall` across all invocations regardless of `XDG_STATE_HOME`.
pub struct LifecycleLock {
    _file: fs::File,
}

impl LifecycleLock {
    pub fn acquire() -> Result<Self> {
        #[cfg(target_os = "macos")]
        let lock_dir = home_dir()?.join("Library/LaunchAgents");
        #[cfg(target_os = "linux")]
        let lock_dir = home_dir()?.join(".config/systemd/user");
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        let lock_dir = home_dir()?.join(".local/state");

        fs::create_dir_all(&lock_dir)?;
        let lock_path = lock_dir.join(".pt-remote-host.lifecycle.lock");
        if let Ok(meta) = fs::symlink_metadata(&lock_path) {
            ensure!(
                !meta.file_type().is_symlink() && meta.is_file(),
                "Lifecycle lock {} must be a regular file",
                lock_path.display()
            );
        }
        let mut opts = fs::OpenOptions::new();
        opts.read(true).write(true).create(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
            opts.custom_flags(libc::O_NOFOLLOW);
        }
        let file = opts
            .open(&lock_path)
            .with_context(|| format!("Failed to open {}", lock_path.display()))?;
        match file.try_lock() {
            Ok(()) => Ok(Self { _file: file }),
            Err(fs::TryLockError::WouldBlock) => {
                bail!("Another pt-remote-host setup or uninstall is already in progress")
            }
            Err(fs::TryLockError::Error(e)) => {
                Err(e).with_context(|| format!("Failed to lock {}", lock_path.display()))
            }
        }
    }
}

fn ensure_no_control_chars(label: &str, value: &str) -> Result<()> {
    ensure!(
        !value.bytes().any(|b| b < 0x20 || b == 0x7f),
        "{label} contains control characters and cannot be written to a service unit"
    );
    Ok(())
}

fn validated_canonical_path_dir(entry: &str) -> Option<String> {
    if entry.is_empty()
        || !entry.starts_with('/')
        || entry.bytes().any(|b| {
            b < 0x20 || b == 0x7f || b == b'"' || b == b'\'' || b == b'%' || b == b'$'
        })
    {
        return None;
    }
    let canon = fs::canonicalize(entry).ok()?;
    let canon_str = canon.to_str()?;
    if canon_str.contains(':')
        || canon_str.bytes().any(|b| {
            b < 0x20 || b == 0x7f || b == b'"' || b == b'\'' || b == b'%' || b == b'$'
        })
    {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let euid = unsafe { libc::geteuid() };
        let mut cur = Some(canon.as_path());
        while let Some(dir) = cur {
            let meta = fs::symlink_metadata(dir).ok()?;
            if !meta.is_dir() {
                return None;
            }
            if (meta.uid() != 0 && meta.uid() != euid) || (meta.mode() & 0o022) != 0 {
                return None;
            }
            cur = dir.parent();
        }
    }
    Some(canon_str.to_string())
}

/// Filters PATH down to canonical, owner-trusted, non-group/world-writable absolute directories.
/// Fails explicitly if no trusted directory remains.
pub fn sanitize_path_env(raw: &str) -> Result<String> {
    let mut out: Vec<String> = Vec::new();
    for entry in raw.split(':') {
        if let Some(canon) = validated_canonical_path_dir(entry) {
            if !out.contains(&canon) {
                out.push(canon);
            }
        }
    }
    if !out.is_empty() {
        return Ok(out.join(":"));
    }
    for entry in ["/usr/local/bin", "/usr/bin", "/bin"] {
        if let Some(canon) = validated_canonical_path_dir(entry) {
            if !out.contains(&canon) {
                out.push(canon);
            }
        }
    }
    ensure!(
        !out.is_empty(),
        "No trusted, non-group/world-writable directories found in PATH or standard system paths"
    );
    Ok(out.join(":"))
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn render_launchd_plist(
    exe: &Path,
    state_dir: &Path,
    path_env: &str,
    home_env: &str,
) -> Result<String> {
    let exe_str = exe.display().to_string();
    let state_str = state_dir.display().to_string();
    let log_str = state_dir.join("remote-host.log").display().to_string();
    let safe_path = sanitize_path_env(path_env)?;

    ensure_no_control_chars("executable path", &exe_str)?;
    ensure_no_control_chars("state dir", &state_str)?;
    ensure_no_control_chars("HOME", home_env)?;

    Ok(format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>{exe}</string>
    <string>--state-dir</string>
    <string>{state_dir}</string>
    <string>--service</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>{path_env}</string>
    <key>HOME</key>
    <string>{home_env}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>{log_path}</string>
  <key>StandardErrorPath</key>
  <string>{log_path}</string>
</dict>
</plist>
"#,
        label = LAUNCHD_LABEL,
        exe = xml_escape(&exe_str),
        state_dir = xml_escape(&state_str),
        path_env = xml_escape(&safe_path),
        home_env = xml_escape(home_env),
        log_path = xml_escape(&log_str),
    ))
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn systemd_escape_and_quote(s: &str) -> String {
    let escaped = s
        .replace('%', "%%")
        .replace('$', "$$")
        .replace('\\', "\\\\")
        .replace('"', "\\\"");
    format!("\"{escaped}\"")
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn render_systemd_unit(exe: &Path, state_dir: &Path, path_env: &str) -> Result<String> {
    let exe_str = exe.display().to_string();
    let state_str = state_dir.display().to_string();
    let safe_path = sanitize_path_env(path_env)?;

    ensure_no_control_chars("executable path", &exe_str)?;
    ensure_no_control_chars("state dir", &state_str)?;

    let env_assignment = format!("PATH={safe_path}");
    Ok(format!(
        r#"[Unit]
Description=Polytome Remote Host (Tailnet Phone PWA)
After=network-online.target tailscaled.service

[Service]
Type=simple
ExecStart={exe} --state-dir {state_dir} --service
Environment={env_assignment}
Restart=always
RestartSec=2

[Install]
WantedBy=default.target
"#,
        exe = systemd_escape_and_quote(&exe_str),
        state_dir = systemd_escape_and_quote(&state_str),
        env_assignment = systemd_escape_and_quote(&env_assignment),
    ))
}

/// Checks whether a rendered launchd plist or systemd unit targets `expected_state_dir`.
pub fn unit_matches_state_dir(contents: &str, expected_state_dir: &Path) -> bool {
    let state_str = expected_state_dir.display().to_string();
    let plist_marker = format!(
        "<string>--state-dir</string>\n    <string>{}</string>",
        xml_escape(&state_str)
    );
    let systemd_marker = format!("--state-dir {}", systemd_escape_and_quote(&state_str));
    contents.contains(&plist_marker) || contents.contains(&systemd_marker)
}

pub fn diagnostic_hint(state_dir: &Path) -> String {
    #[cfg(target_os = "macos")]
    {
        format!(
            "Check {} and run `pt-remote-host pair --state-dir {}`.",
            state_dir.join("remote-host.log").display(),
            state_dir.display()
        )
    }
    #[cfg(target_os = "linux")]
    {
        format!(
            "Check `journalctl --user -u {SYSTEMD_UNIT}` and run `pt-remote-host pair --state-dir {}`.",
            state_dir.display()
        )
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        format!(
            "Run `pt-remote-host pair --state-dir {}`.",
            state_dir.display()
        )
    }
}

fn atomic_write_service_file(path: &Path, body: &str) -> Result<()> {
    if let Ok(meta) = fs::symlink_metadata(path) {
        ensure!(
            !meta.file_type().is_symlink() && meta.is_file(),
            "Refusing to overwrite non-regular file or symlink at {}",
            path.display()
        );
    }
    let parent = path
        .parent()
        .ok_or_else(|| anyhow!("Service path {} has no parent", path.display()))?;
    fs::create_dir_all(parent)?;
    let tmp = parent.join(format!(
        ".{}.{}.tmp",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("service"),
        Uuid::new_v4().simple()
    ));
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts
        .open(&tmp)
        .with_context(|| format!("Failed to create {}", tmp.display()))?;
    f.write_all(body.as_bytes())
        .and_then(|_| f.sync_all())
        .with_context(|| format!("Failed to write {}", tmp.display()))?;
    drop(f);
    fs::rename(&tmp, path).with_context(|| {
        let _ = fs::remove_file(&tmp);
        format!("Failed to install {}", path.display())
    })?;
    Ok(())
}

/// Checks if an existing service file is present, refusing symlinks or services owned by another state dir.
fn read_existing_owned_unit(path: &Path, expected_state_dir: &Path) -> Result<Option<String>> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e).with_context(|| format!("Failed to stat {}", path.display())),
        Ok(meta) => {
            ensure!(
                !meta.file_type().is_symlink() && meta.is_file(),
                "Service unit {} must be a regular file, not a symlink",
                path.display()
            );
            let contents = fs::read_to_string(path)
                .with_context(|| format!("Failed to read {}", path.display()))?;
            ensure!(
                unit_matches_state_dir(&contents, expected_state_dir),
                "Existing service {} belongs to a different --state-dir (not {}); uninstall it first or use the same --state-dir",
                path.display(),
                expected_state_dir.display()
            );
            Ok(Some(contents))
        }
    }
}

fn home_dir() -> Result<PathBuf> {
    env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| anyhow!("HOME environment variable is not set"))
}

#[cfg(target_os = "macos")]
fn launchd_plist_path() -> Result<PathBuf> {
    Ok(home_dir()?
        .join("Library/LaunchAgents")
        .join(format!("{LAUNCHD_LABEL}.plist")))
}

#[cfg(target_os = "macos")]
fn current_uid() -> Result<String> {
    let out = Command::new("id")
        .arg("-u")
        .output()
        .context("Failed to run `id -u`")?;
    if !out.status.success() {
        bail!("`id -u` failed");
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

#[cfg(target_os = "linux")]
fn systemd_unit_path() -> Result<PathBuf> {
    Ok(home_dir()?.join(".config/systemd/user").join(SYSTEMD_UNIT))
}

#[cfg(target_os = "macos")]
fn reload_launchd(plist_path: &Path) -> Result<()> {
    let uid = current_uid()?;
    let domain = format!("gui/{uid}");
    let service_target = format!("{domain}/{LAUNCHD_LABEL}");
    let _ = Command::new("launchctl")
        .args(["bootout", &service_target])
        .output();
    let out = Command::new("launchctl")
        .args(["bootstrap", &domain, &plist_path.display().to_string()])
        .output()
        .context("Failed to run `launchctl bootstrap`")?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        bail!("`launchctl bootstrap` failed: {}", stderr.trim());
    }
    let _ = Command::new("launchctl")
        .args(["kickstart", "-k", &service_target])
        .output();
    Ok(())
}

#[cfg(target_os = "linux")]
fn reload_systemd() -> Result<()> {
    for args in [
        vec!["--user", "daemon-reload"],
        vec!["--user", "enable", "--now", SYSTEMD_UNIT],
        vec!["--user", "restart", SYSTEMD_UNIT],
    ] {
        let out = Command::new("systemctl")
            .args(&args)
            .output()
            .with_context(|| format!("Failed to run `systemctl {}`", args.join(" ")))?;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr);
            bail!("`systemctl {}` failed: {}", args.join(" "), stderr.trim());
        }
    }
    Ok(())
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum LaunchdState {
    Loaded { pid: Option<u32> },
    NotLoaded,
    Indeterminate(String),
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn classify_launchctl_print_output(
    output: std::io::Result<std::process::Output>,
) -> LaunchdState {
    let out = match output {
        Ok(o) => o,
        Err(e) => {
            return LaunchdState::Indeterminate(format!(
                "failed to execute `launchctl print`: {e}"
            ));
        }
    };
    if out.status.success() {
        let stdout = String::from_utf8_lossy(&out.stdout);
        let pid = stdout.lines().find_map(|l| {
            l.trim()
                .strip_prefix("pid = ")
                .and_then(|rest| rest.trim().parse::<u32>().ok())
                .filter(|&pid| pid > 0)
        });
        return LaunchdState::Loaded { pid };
    }
    let stderr = String::from_utf8_lossy(&out.stderr);
    if stderr.contains("Could not find service") || out.status.code() == Some(113) {
        return LaunchdState::NotLoaded;
    }
    let detail = stderr.trim();
    if detail.is_empty() {
        LaunchdState::Indeterminate(format!("`launchctl print` exited with {}", out.status))
    } else {
        LaunchdState::Indeterminate(format!(
            "`launchctl print` exited with {}: {detail}",
            out.status
        ))
    }
}

#[cfg(target_os = "macos")]
fn query_launchd_state(service_target: &str) -> LaunchdState {
    classify_launchctl_print_output(
        Command::new("launchctl")
            .args(["print", service_target])
            .output(),
    )
}

#[cfg(target_os = "macos")]
fn run_launchctl_bootout(service_target: &str) -> Result<()> {
    let out = Command::new("launchctl")
        .args(["bootout", service_target])
        .output()
        .context("Failed to run `launchctl bootout`")?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        bail!(
            "`launchctl bootout {service_target}` failed: {}",
            stderr.trim()
        );
    }
    Ok(())
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn bootout_launchd_if_loaded<Q, B>(
    service_target: &str,
    query_state: Q,
    mut bootout: B,
) -> Result<()>
where
    Q: FnOnce(&str) -> LaunchdState,
    B: FnMut(&str) -> Result<()>,
{
    match query_state(service_target) {
        LaunchdState::Loaded { .. } => bootout(service_target),
        LaunchdState::NotLoaded => Ok(()),
        LaunchdState::Indeterminate(reason) => bail!(
            "Could not determine launchd state for {service_target} ({reason}); refusing to assume service is unloaded"
        ),
    }
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn uninstall_launchd_with<Q, B>(
    plist_path: &Path,
    expected_state_dir: &Path,
    service_target: &str,
    query_state: Q,
    bootout: B,
) -> Result<Option<PathBuf>>
where
    Q: FnOnce(&str) -> LaunchdState,
    B: FnMut(&str) -> Result<()>,
{
    if read_existing_owned_unit(plist_path, expected_state_dir)?.is_none() {
        return Ok(None);
    }
    bootout_launchd_if_loaded(service_target, query_state, bootout).with_context(|| {
        format!(
            "Preserving {} because launchd unload did not complete cleanly",
            plist_path.display()
        )
    })?;
    fs::remove_file(plist_path)
        .with_context(|| format!("Failed to remove {}", plist_path.display()))?;
    Ok(Some(plist_path.to_path_buf()))
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn restore_launchd_with<R, Q, B>(
    installed: &InstalledService,
    expected_state_dir: &Path,
    service_target: &str,
    reload: R,
    query_state: Q,
    bootout: B,
) -> Result<()>
where
    R: FnOnce(&Path) -> Result<()>,
    Q: FnOnce(&str) -> LaunchdState,
    B: FnMut(&str) -> Result<()>,
{
    match installed.previous_unit.as_deref() {
        Some(prev) => {
            atomic_write_service_file(&installed.path, prev)?;
            if installed.previous_was_running {
                reload(&installed.path)?;
            } else {
                bootout_launchd_if_loaded(service_target, query_state, bootout).with_context(
                    || {
                        format!(
                            "Preserving {} because launchd rollback unload did not complete cleanly",
                            installed.path.display()
                        )
                    },
                )?;
            }
            Ok(())
        }
        None => {
            let _ = uninstall_launchd_with(
                &installed.path,
                expected_state_dir,
                service_target,
                query_state,
                bootout,
            )?;
            Ok(())
        }
    }
}

/// Returns the PID of the currently running managed service, if detectable.
pub fn running_service_pid() -> Option<u32> {
    #[cfg(target_os = "macos")]
    {
        let uid = current_uid().ok()?;
        let service_target = format!("gui/{uid}/{LAUNCHD_LABEL}");
        match query_launchd_state(&service_target) {
            LaunchdState::Loaded { pid } => pid,
            LaunchdState::NotLoaded | LaunchdState::Indeterminate(_) => None,
        }
    }
    #[cfg(target_os = "linux")]
    {
        let out = Command::new("systemctl")
            .args(["--user", "show", "-p", "MainPID", "--value", SYSTEMD_UNIT])
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        String::from_utf8_lossy(&out.stdout)
            .trim()
            .parse::<u32>()
            .ok()
            .filter(|&pid| pid > 0)
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        None
    }
}

#[cfg(target_os = "macos")]
fn query_launchd_running() -> Result<bool> {
    let uid = current_uid()?;
    let service_target = format!("gui/{uid}/{LAUNCHD_LABEL}");
    match query_launchd_state(&service_target) {
        LaunchdState::Loaded { pid } => Ok(pid.is_some()),
        LaunchdState::NotLoaded => Ok(false),
        LaunchdState::Indeterminate(reason) => bail!(
            "Could not determine launchd service state for {service_target}: {reason}"
        ),
    }
}

#[cfg(target_os = "linux")]
fn query_systemd_enabled() -> Result<bool> {
    let out = Command::new("systemctl")
        .args(["--user", "is-enabled", SYSTEMD_UNIT])
        .output()
        .context("Failed to execute `systemctl --user is-enabled`")?;
    let state = String::from_utf8_lossy(&out.stdout).trim().to_string();
    match state.as_str() {
        "enabled" | "enabled-runtime" => Ok(true),
        "disabled" | "static" | "indirect" | "masked" | "not-found" => Ok(false),
        _ => {
            let stderr = String::from_utf8_lossy(&out.stderr);
            bail!(
                "Could not determine systemd enabled state for {SYSTEMD_UNIT} (stdout={state:?}, stderr={:?})",
                stderr.trim()
            )
        }
    }
}

#[cfg(target_os = "linux")]
fn query_systemd_running() -> Result<bool> {
    let out = Command::new("systemctl")
        .args(["--user", "is-active", SYSTEMD_UNIT])
        .output()
        .context("Failed to execute `systemctl --user is-active`")?;
    let state = String::from_utf8_lossy(&out.stdout).trim().to_string();
    match state.as_str() {
        "active" | "activating" | "reloading" => Ok(true),
        "inactive" | "failed" | "deactivating" => Ok(false),
        _ => {
            let stderr = String::from_utf8_lossy(&out.stderr);
            bail!(
                "Could not determine systemd active state for {SYSTEMD_UNIT} (stdout={state:?}, stderr={:?})",
                stderr.trim()
            )
        }
    }
}

/// Read-only preflight check: if a per-user service unit is installed, verifies it belongs
/// to `expected_state_dir` (refusing symlinks or units owned by another state dir).
pub fn verify_owned_if_installed(expected_state_dir: &Path) -> Result<()> {
    #[cfg(target_os = "macos")]
    {
        let plist_path = launchd_plist_path()?;
        let _ = read_existing_owned_unit(&plist_path, expected_state_dir)?;
    }
    #[cfg(target_os = "linux")]
    {
        let unit_path = systemd_unit_path()?;
        let _ = read_existing_owned_unit(&unit_path, expected_state_dir)?;
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = expected_state_dir;
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn run_systemctl(args: &[&str]) -> Result<()> {
    let out = Command::new("systemctl")
        .args(args)
        .output()
        .with_context(|| format!("Failed to run `systemctl {}`", args.join(" ")))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        bail!("`systemctl {}` failed: {}", args.join(" "), stderr.trim());
    }
    Ok(())
}

/// Verifies no conflicting service exists, writes the unit atomically, and starts it.
/// Does NOT restart a previous unit on failure so the caller can restore config.json first.
pub fn install_and_start(
    exe: &Path,
    state_dir: &Path,
) -> std::result::Result<InstalledService, (anyhow::Error, Option<InstalledService>)> {
    let path_env = env::var("PATH").unwrap_or_else(|_| "/usr/local/bin:/usr/bin:/bin".to_string());
    let home_env = match home_dir() {
        Ok(h) => h.display().to_string(),
        Err(e) => return Err((e, None)),
    };

    #[cfg(target_os = "macos")]
    {
        let plist_path = match launchd_plist_path() {
            Ok(p) => p,
            Err(e) => return Err((e, None)),
        };
        let previous_unit = match read_existing_owned_unit(&plist_path, state_dir) {
            Ok(u) => u,
            Err(e) => return Err((e, None)),
        };
        let previous_was_running = if previous_unit.is_some() {
            match query_launchd_running() {
                Ok(r) => r,
                Err(e) => return Err((e, None)),
            }
        } else {
            false
        };
        let body = match render_launchd_plist(exe, state_dir, &path_env, &home_env) {
            Ok(b) => b,
            Err(e) => return Err((e, None)),
        };
        if let Err(e) = atomic_write_service_file(&plist_path, &body) {
            return Err((e, None));
        }
        let installed = InstalledService {
            path: plist_path.clone(),
            previous_unit,
            previous_was_running,
            previous_was_enabled: previous_was_running,
        };
        if let Err(err) = reload_launchd(&plist_path) {
            return Err((err, Some(installed)));
        }
        Ok(installed)
    }

    #[cfg(target_os = "linux")]
    {
        let _ = home_env;
        let unit_path = match systemd_unit_path() {
            Ok(p) => p,
            Err(e) => return Err((e, None)),
        };
        let previous_unit = match read_existing_owned_unit(&unit_path, state_dir) {
            Ok(u) => u,
            Err(e) => return Err((e, None)),
        };
        let (previous_was_running, previous_was_enabled) = if previous_unit.is_some() {
            let running = match query_systemd_running() {
                Ok(r) => r,
                Err(e) => return Err((e, None)),
            };
            let enabled = match query_systemd_enabled() {
                Ok(en) => en,
                Err(e) => return Err((e, None)),
            };
            (running, enabled)
        } else {
            (false, false)
        };
        let body = match render_systemd_unit(exe, state_dir, &path_env) {
            Ok(b) => b,
            Err(e) => return Err((e, None)),
        };
        if let Err(e) = atomic_write_service_file(&unit_path, &body) {
            return Err((e, None));
        }
        let installed = InstalledService {
            path: unit_path,
            previous_unit,
            previous_was_running,
            previous_was_enabled,
        };
        if let Err(err) = reload_systemd() {
            return Err((err, Some(installed)));
        }
        Ok(installed)
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (exe, state_dir, path_env, home_env);
        Err((
            anyhow!("Service installation is supported on macOS (launchd) and Linux (systemd --user)"),
            None,
        ))
    }
}

/// Restores a previously installed unit (restoring enabled and running states independently),
/// or uninstalls if there was no prior unit.
pub fn restore_or_remove(installed: &InstalledService, expected_state_dir: &Path) -> Result<()> {
    #[cfg(target_os = "macos")]
    {
        let uid = current_uid()?;
        let target = format!("gui/{uid}/{LAUNCHD_LABEL}");
        restore_launchd_with(
            installed,
            expected_state_dir,
            &target,
            reload_launchd,
            query_launchd_state,
            run_launchctl_bootout,
        )
    }
    #[cfg(not(target_os = "macos"))]
    match installed.previous_unit.as_deref() {
        Some(prev) => {
            atomic_write_service_file(&installed.path, prev)?;
            #[cfg(target_os = "linux")]
            {
                run_systemctl(&["--user", "daemon-reload"])?;
                if installed.previous_was_enabled {
                    run_systemctl(&["--user", "enable", SYSTEMD_UNIT])?;
                } else {
                    run_systemctl(&["--user", "disable", SYSTEMD_UNIT])?;
                }
                if installed.previous_was_running {
                    run_systemctl(&["--user", "restart", SYSTEMD_UNIT])?;
                } else {
                    run_systemctl(&["--user", "stop", SYSTEMD_UNIT])?;
                }
            }
            Ok(())
        }
        None => {
            let _ = uninstall(expected_state_dir)?;
            Ok(())
        }
    }
}

/// Stops and removes the user service ONLY if it belongs to `expected_state_dir`.
pub fn uninstall(expected_state_dir: &Path) -> Result<Option<PathBuf>> {
    #[cfg(target_os = "macos")]
    {
        let plist_path = launchd_plist_path()?;
        let uid = current_uid()?;
        let service_target = format!("gui/{uid}/{LAUNCHD_LABEL}");
        uninstall_launchd_with(
            &plist_path,
            expected_state_dir,
            &service_target,
            query_launchd_state,
            run_launchctl_bootout,
        )
    }

    #[cfg(target_os = "linux")]
    {
        let unit_path = systemd_unit_path()?;
        if read_existing_owned_unit(&unit_path, expected_state_dir)?.is_none() {
            return Ok(None);
        }
        let out = Command::new("systemctl")
            .args(["--user", "disable", "--now", SYSTEMD_UNIT])
            .output()
            .context("Failed to run `systemctl --user disable --now`")?;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr);
            bail!(
                "`systemctl --user disable --now {SYSTEMD_UNIT}` failed: {}",
                stderr.trim()
            );
        }
        fs::remove_file(&unit_path)
            .with_context(|| format!("Failed to remove {}", unit_path.display()))?;
        let _ = Command::new("systemctl")
            .args(["--user", "daemon-reload"])
            .output();
        Ok(Some(unit_path))
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = expected_state_dir;
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_safe_launchd_and_systemd_units_and_escapes_dollar() {
        let exe = Path::new("/Users/alice/.local/bin/pt-remote-host");
        let state = Path::new("/Users/alice/dir$with%special/pt-remote-host");
        let dirty_path = "/usr/bin:relative/path:/tmp:/opt/bad%dir:/bin";

        let plist = render_launchd_plist(exe, state, dirty_path, "/Users/alice").unwrap();
        assert!(plist.contains(LAUNCHD_LABEL));
        assert!(plist.contains("<string>--service</string>"));
        // /tmp is world-writable and must be filtered out
        assert!(!plist.contains(":/tmp"));
        assert!(plist.contains("/usr/bin"));
        assert!(unit_matches_state_dir(&plist, state));
        assert!(!unit_matches_state_dir(&plist, Path::new("/tmp/other")));

        let unit = render_systemd_unit(exe, state, dirty_path).unwrap();
        assert!(unit.contains("Restart=always"));
        assert!(unit.contains("--service"));
        assert!(unit.contains("dir$$with%%special"));
        assert!(!unit.contains(":/tmp"));
        assert!(unit_matches_state_dir(&unit, state));
        assert!(!unit_matches_state_dir(&unit, Path::new("/tmp/other")));

        assert!(
            render_systemd_unit(Path::new("/bin/foo\nExecStart=/evil"), state, "/usr/bin").is_err()
        );
        assert!(render_launchd_plist(exe, state, "/usr/bin", "/Users/alice\n").is_err());
    }

    #[test]
    fn rejects_conflicting_existing_unit() {
        let tmp = tempfile::tempdir().unwrap();
        let unit_file = tmp.path().join("test.plist");
        let state_a = Path::new("/Users/alice/.local/state/a");
        let state_b = Path::new("/Users/alice/.local/state/b");
        let body = render_launchd_plist(
            Path::new("/usr/bin/pt-remote-host"),
            state_a,
            "/usr/bin",
            "/Users/alice",
        )
        .unwrap();
        fs::write(&unit_file, body).unwrap();

        assert!(read_existing_owned_unit(&unit_file, state_a)
            .unwrap()
            .is_some());
        assert!(read_existing_owned_unit(&unit_file, state_b).is_err());
    }

    #[cfg(unix)]
    fn fake_output(code: i32, stdout: &str, stderr: &str) -> std::process::Output {
        use std::os::unix::process::ExitStatusExt;
        std::process::Output {
            status: std::process::ExitStatus::from_raw(code << 8),
            stdout: stdout.as_bytes().to_vec(),
            stderr: stderr.as_bytes().to_vec(),
        }
    }

    #[cfg(unix)]
    #[test]
    fn classifies_launchctl_print_states() {
        // Loaded with PID
        let with_pid = classify_launchctl_print_output(Ok(fake_output(
            0,
            "gui/501/dev.polytome.remote-host = {\n\tstate = running\n\tpid = 4242\n}\n",
            "",
        )));
        assert_eq!(with_pid, LaunchdState::Loaded { pid: Some(4242) });

        // Loaded without PID (e.g. loaded/scheduled or pid = 0)
        let without_pid = classify_launchctl_print_output(Ok(fake_output(
            0,
            "gui/501/dev.polytome.remote-host = {\n\tstate = waiting\n}\n",
            "",
        )));
        assert_eq!(without_pid, LaunchdState::Loaded { pid: None });

        let zero_pid = classify_launchctl_print_output(Ok(fake_output(
            0,
            "gui/501/dev.polytome.remote-host = {\n\tpid = 0\n}\n",
            "",
        )));
        assert_eq!(zero_pid, LaunchdState::Loaded { pid: None });

        // NotLoaded via message or exit 113
        assert_eq!(
            classify_launchctl_print_output(Ok(fake_output(
                1,
                "",
                "Could not find service \"dev.polytome.remote-host\" in domain for uid: 501\n",
            ))),
            LaunchdState::NotLoaded
        );
        assert_eq!(
            classify_launchctl_print_output(Ok(fake_output(113, "", ""))),
            LaunchdState::NotLoaded
        );

        // Indeterminate on execution error or unexpected exit code
        assert!(matches!(
            classify_launchctl_print_output(Err(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "launchctl missing",
            ))),
            LaunchdState::Indeterminate(_)
        ));
        assert!(matches!(
            classify_launchctl_print_output(Ok(fake_output(
                1,
                "",
                "Boot-out failed: 5: Input/output error",
            ))),
            LaunchdState::Indeterminate(_)
        ));
    }

    #[test]
    fn launchd_uninstall_and_restore_handle_all_three_states() {
        let tmp = tempfile::tempdir().unwrap();
        let state_dir = tmp.path().join("remote-state");
        let plist_body = render_launchd_plist(
            Path::new("/usr/bin/pt-remote-host"),
            &state_dir,
            "/usr/bin",
            "/Users/alice",
        )
        .unwrap();

        // 1. uninstall with Loaded { pid: Some } calls bootout and deletes plist
        let plist = tmp.path().join("loaded-pid.plist");
        fs::write(&plist, &plist_body).unwrap();
        let mut booted = false;
        let removed = uninstall_launchd_with(
            &plist,
            &state_dir,
            "gui/501/dev.polytome.remote-host",
            |_| LaunchdState::Loaded { pid: Some(99) },
            |_| {
                booted = true;
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(removed, Some(plist.clone()));
        assert!(booted);
        assert!(!plist.exists());

        // 2. uninstall with Loaded { pid: None } still calls bootout and deletes plist
        let plist = tmp.path().join("loaded-nopid.plist");
        fs::write(&plist, &plist_body).unwrap();
        let mut booted = false;
        let removed = uninstall_launchd_with(
            &plist,
            &state_dir,
            "gui/501/dev.polytome.remote-host",
            |_| LaunchdState::Loaded { pid: None },
            |_| {
                booted = true;
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(removed, Some(plist.clone()));
        assert!(booted);
        assert!(!plist.exists());

        // 3. uninstall with NotLoaded skips bootout and deletes plist
        let plist = tmp.path().join("not-loaded.plist");
        fs::write(&plist, &plist_body).unwrap();
        let mut booted = false;
        let removed = uninstall_launchd_with(
            &plist,
            &state_dir,
            "gui/501/dev.polytome.remote-host",
            |_| LaunchdState::NotLoaded,
            |_| {
                booted = true;
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(removed, Some(plist.clone()));
        assert!(!booted);
        assert!(!plist.exists());

        // 4. uninstall with Indeterminate preserves plist and returns error
        let plist = tmp.path().join("indeterminate.plist");
        fs::write(&plist, &plist_body).unwrap();
        let mut booted = false;
        let err = uninstall_launchd_with(
            &plist,
            &state_dir,
            "gui/501/dev.polytome.remote-host",
            |_| LaunchdState::Indeterminate("transient ipc failure".into()),
            |_| {
                booted = true;
                Ok(())
            },
        )
        .unwrap_err();
        assert!(err.to_string().contains("Preserving"));
        assert!(!booted);
        assert!(plist.exists());

        // 5. restore_launchd_with (previous_unit = Some, previous_was_running = false)
        //    on Indeterminate preserves restored plist and returns error instead of claiming success
        let plist = tmp.path().join("restore-prev.plist");
        fs::write(&plist, "new-broken-plist").unwrap();
        let installed = InstalledService {
            path: plist.clone(),
            previous_unit: Some(plist_body.clone()),
            previous_was_running: false,
            previous_was_enabled: false,
        };
        let mut booted = false;
        let err = restore_launchd_with(
            &installed,
            &state_dir,
            "gui/501/dev.polytome.remote-host",
            |_| panic!("should not reload when previous_was_running is false"),
            |_| LaunchdState::Indeterminate("launchctl busy".into()),
            |_| {
                booted = true;
                Ok(())
            },
        )
        .unwrap_err();
        assert!(err.to_string().contains("Preserving"));
        assert!(!booted);
        assert_eq!(fs::read_to_string(&plist).unwrap(), plist_body);

        // 6. restore_launchd_with (previous_unit = Some, previous_was_running = false)
        //    on Loaded { pid: None } calls bootout and succeeds
        let mut booted = false;
        restore_launchd_with(
            &installed,
            &state_dir,
            "gui/501/dev.polytome.remote-host",
            |_| panic!("should not reload"),
            |_| LaunchdState::Loaded { pid: None },
            |_| {
                booted = true;
                Ok(())
            },
        )
        .unwrap();
        assert!(booted);
        assert_eq!(fs::read_to_string(&plist).unwrap(), plist_body);

        // 7. restore_launchd_with (previous_unit = None) on Indeterminate preserves plist and errors
        let fresh_plist = tmp.path().join("restore-fresh.plist");
        fs::write(&fresh_plist, &plist_body).unwrap();
        let fresh_installed = InstalledService {
            path: fresh_plist.clone(),
            previous_unit: None,
            previous_was_running: false,
            previous_was_enabled: false,
        };
        assert!(restore_launchd_with(
            &fresh_installed,
            &state_dir,
            "gui/501/dev.polytome.remote-host",
            |_| panic!("should not reload"),
            |_| LaunchdState::Indeterminate("launchctl unavailable".into()),
            |_| panic!("should not bootout on Indeterminate"),
        )
        .is_err());
        assert!(fresh_plist.exists());
    }
}

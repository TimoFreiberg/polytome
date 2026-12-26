use anyhow::{anyhow, bail, ensure, Context, Result};
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
};

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub const LAUNCHD_LABEL: &str = "dev.polytome.remote-host";
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub const SYSTEMD_UNIT: &str = "pt-remote-host.service";

fn ensure_no_control_chars(label: &str, value: &str) -> Result<()> {
    ensure!(
        !value.bytes().any(|b| b < 0x20 || b == 0x7f),
        "{label} contains control characters and cannot be written to a service unit"
    );
    Ok(())
}

/// Filters PATH down to absolute, control-char-free directory entries.
pub fn sanitize_path_env(raw: &str) -> String {
    let filtered: Vec<&str> = raw
        .split(':')
        .filter(|entry| {
            !entry.is_empty()
                && entry.starts_with('/')
                && !entry
                    .bytes()
                    .any(|b| b < 0x20 || b == 0x7f || b == b'"' || b == b'\'' || b == b'%')
        })
        .collect();
    if filtered.is_empty() {
        "/usr/local/bin:/usr/bin:/bin".to_string()
    } else {
        filtered.join(":")
    }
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
    let safe_path = sanitize_path_env(path_env);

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
        .replace('\\', "\\\\")
        .replace('"', "\\\"");
    format!("\"{escaped}\"")
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn render_systemd_unit(exe: &Path, state_dir: &Path, path_env: &str) -> Result<String> {
    let exe_str = exe.display().to_string();
    let state_str = state_dir.display().to_string();
    let safe_path = sanitize_path_env(path_env);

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

pub fn install_and_start(exe: &Path, state_dir: &Path) -> Result<PathBuf> {
    let path_env = env::var("PATH").unwrap_or_else(|_| "/usr/local/bin:/usr/bin:/bin".to_string());
    let home_env = home_dir()?.display().to_string();

    #[cfg(target_os = "macos")]
    {
        let plist_path = launchd_plist_path()?;
        if let Some(parent) = plist_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let body = render_launchd_plist(exe, state_dir, &path_env, &home_env)?;
        fs::write(&plist_path, body)
            .with_context(|| format!("Failed to write {}", plist_path.display()))?;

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
        Ok(plist_path)
    }

    #[cfg(target_os = "linux")]
    {
        let _ = home_env;
        let unit_path = systemd_unit_path()?;
        if let Some(parent) = unit_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let body = render_systemd_unit(exe, state_dir, &path_env)?;
        fs::write(&unit_path, body)
            .with_context(|| format!("Failed to write {}", unit_path.display()))?;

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
        Ok(unit_path)
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (exe, state_dir, path_env, home_env);
        bail!("Service installation is supported on macOS (launchd) and Linux (systemd --user)")
    }
}

/// Stops and removes the user service ONLY if it belongs to `expected_state_dir`.
pub fn uninstall(expected_state_dir: &Path) -> Result<Option<PathBuf>> {
    #[cfg(target_os = "macos")]
    {
        let plist_path = launchd_plist_path()?;
        if !plist_path.exists() {
            return Ok(None);
        }
        let contents = fs::read_to_string(&plist_path)
            .with_context(|| format!("Failed to read {}", plist_path.display()))?;
        ensure!(
            unit_matches_state_dir(&contents, expected_state_dir),
            "Installed launchd service {} points to a different --state-dir (not {}); refusing to remove it",
            plist_path.display(),
            expected_state_dir.display()
        );
        let uid = current_uid()?;
        let service_target = format!("gui/{uid}/{LAUNCHD_LABEL}");
        let loaded = Command::new("launchctl")
            .args(["print", &service_target])
            .output()
            .is_ok_and(|o| o.status.success());
        if loaded {
            let out = Command::new("launchctl")
                .args(["bootout", &service_target])
                .output()
                .context("Failed to run `launchctl bootout`")?;
            if !out.status.success() {
                let stderr = String::from_utf8_lossy(&out.stderr);
                bail!("`launchctl bootout {service_target}` failed: {}", stderr.trim());
            }
        }
        fs::remove_file(&plist_path)
            .with_context(|| format!("Failed to remove {}", plist_path.display()))?;
        Ok(Some(plist_path))
    }

    #[cfg(target_os = "linux")]
    {
        let unit_path = systemd_unit_path()?;
        if !unit_path.exists() {
            return Ok(None);
        }
        let contents = fs::read_to_string(&unit_path)
            .with_context(|| format!("Failed to read {}", unit_path.display()))?;
        ensure!(
            unit_matches_state_dir(&contents, expected_state_dir),
            "Installed systemd unit {} points to a different --state-dir (not {}); refusing to remove it",
            unit_path.display(),
            expected_state_dir.display()
        );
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
    fn renders_safe_launchd_and_systemd_units_and_matches_state_dir() {
        let exe = Path::new("/Users/alice/.local/bin/pt-remote-host");
        let state = Path::new("/Users/alice/.local/state/pt-remote-host");
        let dirty_path = "/usr/local/bin:relative/path:/opt/bad%dir:/usr/bin";

        let plist = render_launchd_plist(exe, state, dirty_path, "/Users/alice").unwrap();
        assert!(plist.contains(LAUNCHD_LABEL));
        assert!(plist.contains("<string>--service</string>"));
        assert!(plist.contains("<string>/usr/local/bin:/usr/bin</string>"));
        assert!(unit_matches_state_dir(&plist, state));
        assert!(!unit_matches_state_dir(&plist, Path::new("/tmp/other")));

        let unit = render_systemd_unit(exe, state, dirty_path).unwrap();
        assert!(unit.contains("Restart=always"));
        assert!(unit.contains("--service"));
        assert!(unit.contains("Environment=\"PATH=/usr/local/bin:/usr/bin\""));
        assert!(unit_matches_state_dir(&unit, state));
        assert!(!unit_matches_state_dir(&unit, Path::new("/tmp/other")));

        // Control chars / newlines are rejected
        assert!(render_systemd_unit(Path::new("/bin/foo\nExecStart=/evil"), state, "/usr/bin").is_err());
        assert!(render_launchd_plist(exe, state, "/usr/bin", "/Users/alice\n").is_err());
    }
}

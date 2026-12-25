use anyhow::{anyhow, bail, Context, Result};
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
};

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub const LAUNCHD_LABEL: &str = "dev.polytome.remote-host";
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub const SYSTEMD_UNIT: &str = "pt-remote-host.service";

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
) -> String {
    let log_path = state_dir.join("remote-host.log");
    format!(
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
    <string>--no-qr</string>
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
        exe = xml_escape(&exe.display().to_string()),
        state_dir = xml_escape(&state_dir.display().to_string()),
        path_env = xml_escape(path_env),
        home_env = xml_escape(home_env),
        log_path = xml_escape(&log_path.display().to_string()),
    )
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn systemd_quote(s: &str) -> String {
    let escaped = s.replace('\\', "\\\\").replace('"', "\\\"");
    format!("\"{escaped}\"")
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn render_systemd_unit(exe: &Path, state_dir: &Path, path_env: &str) -> String {
    format!(
        r#"[Unit]
Description=Polytome Remote Host (Tailnet Phone PWA)
After=network-online.target tailscaled.service

[Service]
Type=simple
ExecStart={exe} --state-dir {state_dir} --no-qr
Environment=PATH={path_env}
Restart=always
RestartSec=2

[Install]
WantedBy=default.target
"#,
        exe = systemd_quote(&exe.display().to_string()),
        state_dir = systemd_quote(&state_dir.display().to_string()),
        path_env = systemd_quote(path_env),
    )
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
    Ok(home_dir()?
        .join(".config/systemd/user")
        .join(SYSTEMD_UNIT))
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
        let body = render_launchd_plist(exe, state_dir, &path_env, &home_env);
        fs::write(&plist_path, body)
            .with_context(|| format!("Failed to write {}", plist_path.display()))?;

        let uid = current_uid()?;
        let domain = format!("gui/{uid}");
        let service_target = format!("{domain}/{LAUNCHD_LABEL}");
        // Unload any previous instance (ignore error if not loaded).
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
        let body = render_systemd_unit(exe, state_dir, &path_env);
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

pub fn uninstall() -> Result<Option<PathBuf>> {
    #[cfg(target_os = "macos")]
    {
        let plist_path = launchd_plist_path()?;
        if let Ok(uid) = current_uid() {
            let service_target = format!("gui/{uid}/{LAUNCHD_LABEL}");
            let _ = Command::new("launchctl")
                .args(["bootout", &service_target])
                .output();
        }
        if plist_path.exists() {
            fs::remove_file(&plist_path)?;
            return Ok(Some(plist_path));
        }
        Ok(None)
    }

    #[cfg(target_os = "linux")]
    {
        let unit_path = systemd_unit_path()?;
        let _ = Command::new("systemctl")
            .args(["--user", "disable", "--now", SYSTEMD_UNIT])
            .output();
        if unit_path.exists() {
            fs::remove_file(&unit_path)?;
            let _ = Command::new("systemctl")
                .args(["--user", "daemon-reload"])
                .output();
            return Ok(Some(unit_path));
        }
        Ok(None)
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_valid_launchd_and_systemd_units() {
        let exe = Path::new("/Users/alice/.local/bin/pt-remote-host");
        let state = Path::new("/Users/alice/.local/state/pt-remote-host");
        let plist = render_launchd_plist(exe, state, "/usr/local/bin:/usr/bin", "/Users/alice");
        assert!(plist.contains(LAUNCHD_LABEL));
        assert!(plist.contains("<string>/Users/alice/.local/bin/pt-remote-host</string>"));
        assert!(plist.contains("<key>KeepAlive</key>\n  <true/>"));

        let unit = render_systemd_unit(exe, state, "/usr/local/bin:/usr/bin");
        assert!(unit.contains("Restart=always"));
        assert!(unit.contains("--state-dir \"/Users/alice/.local/state/pt-remote-host\""));
    }
}

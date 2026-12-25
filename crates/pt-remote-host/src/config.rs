use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::{
    env, fs,
    path::{Path, PathBuf},
};

pub const CONFIG_FILE: &str = "config.json";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HostConfig {
    pub public_origin: String,
    pub artifact_origin: String,
    pub allow_tailscale_user: String,
    pub port: u16,
    pub artifact_port: u16,
    #[serde(default)]
    pub https_port: Option<u16>,
    #[serde(default)]
    pub artifact_https_port: Option<u16>,
    #[serde(default)]
    pub dist: Option<PathBuf>,
    #[serde(default)]
    pub helper_dir: Option<PathBuf>,
}

pub fn default_state_dir() -> PathBuf {
    if let Some(xdg) = env::var_os("XDG_STATE_HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(xdg).join("pt-remote-host");
    }
    if let Some(home) = env::var_os("HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(home).join(".local/state/pt-remote-host");
    }
    PathBuf::from(".pt-remote-host-state")
}

pub fn ensure_private_dir(dir: &Path) -> Result<()> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder
        .recursive(true)
        .create(dir)
        .with_context(|| format!("Failed to create state dir {}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

pub fn load_config(state_dir: &Path) -> Result<Option<HostConfig>> {
    let path = state_dir.join(CONFIG_FILE);
    match fs::read_to_string(&path) {
        Ok(raw) => {
            let cfg: HostConfig = serde_json::from_str(&raw)
                .with_context(|| format!("Failed to parse {}", path.display()))?;
            Ok(Some(cfg))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e).with_context(|| format!("Failed to read {}", path.display())),
    }
}

pub fn save_config(state_dir: &Path, cfg: &HostConfig) -> Result<PathBuf> {
    ensure_private_dir(state_dir)?;
    let path = state_dir.join(CONFIG_FILE);
    let tmp = state_dir.join(format!("{CONFIG_FILE}.tmp"));
    let body = serde_json::to_string_pretty(cfg)?;
    fs::write(&tmp, format!("{body}\n"))
        .with_context(|| format!("Failed to write {}", tmp.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600))?;
    }
    fs::rename(&tmp, &path)
        .with_context(|| format!("Failed to save {}", path.display()))?;
    Ok(path)
}

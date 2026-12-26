use anyhow::{bail, ensure, Context, Result};
use serde::{Deserialize, Serialize};
use std::{
    env, fs,
    io::Write,
    path::{Path, PathBuf},
};
use uuid::Uuid;

pub const CONFIG_FILE: &str = "config.json";
pub const LOCK_FILE: &str = "host.lock";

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

/// Validates that `dir` is not a symlink, not the desktop state directory, and not inside `dist`.
/// Does NOT create or chmod `dir`.
pub fn validate_existing_state_dir(dir: &Path, dist: Option<&Path>) -> Result<Option<PathBuf>> {
    let desktop = pt_core::default_state_dir();
    let desktop_canon = desktop.canonicalize().ok();
    match fs::symlink_metadata(dir) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            ensure!(
                dir != desktop,
                "Use a private remote state directory (distinct from desktop state)"
            );
            Ok(None)
        }
        Err(e) => Err(e).with_context(|| format!("Failed to inspect {}", dir.display())),
        Ok(meta) => {
            ensure!(
                !meta.file_type().is_symlink(),
                "State directory {} must not be a symlink",
                dir.display()
            );
            ensure!(
                meta.is_dir(),
                "State directory {} exists and is not a directory",
                dir.display()
            );
            let canon = dir.canonicalize()?;
            ensure!(
                canon != desktop && desktop_canon.as_ref() != Some(&canon),
                "Use a private remote state directory (distinct from desktop state)"
            );
            if let Some(d) = dist {
                if let Ok(canon_dist) = d.canonicalize() {
                    ensure!(
                        !canon.starts_with(&canon_dist),
                        "State directory cannot be inside the UI dist directory"
                    );
                }
            }
            Ok(Some(canon))
        }
    }
}

/// Validates and creates `dir` with `0700` permissions, rejecting symlinks, desktop state, or `dist` nesting.
pub fn ensure_validated_private_dir(dir: &Path, dist: Option<&Path>) -> Result<PathBuf> {
    if let Some(existing) = validate_existing_state_dir(dir, dist)? {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&existing, fs::Permissions::from_mode(0o700))
                .with_context(|| format!("Failed to enforce 0700 on {}", existing.display()))?;
        }
        return Ok(existing);
    }

    // Create with 0700 and re-validate canonical path before returning.
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder
        .recursive(true)
        .create(dir)
        .with_context(|| format!("Failed to create state dir {}", dir.display()))?;
    let canon = validate_existing_state_dir(dir, dist)?
        .ok_or_else(|| anyhow::anyhow!("State directory disappeared after creation"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&canon, fs::Permissions::from_mode(0o700))
            .with_context(|| format!("Failed to enforce 0700 on {}", canon.display()))?;
    }
    Ok(canon)
}

pub fn load_config(state_dir: &Path) -> Result<Option<HostConfig>> {
    let path = state_dir.join(CONFIG_FILE);
    match fs::symlink_metadata(&path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e).with_context(|| format!("Failed to stat {}", path.display())),
        Ok(meta) => {
            ensure!(
                !meta.file_type().is_symlink() && meta.is_file(),
                "{} must be a regular file",
                path.display()
            );
        }
    }
    let raw = fs::read_to_string(&path)
        .with_context(|| format!("Failed to read {}", path.display()))?;
    let cfg: HostConfig = serde_json::from_str(&raw)
        .with_context(|| format!("Failed to parse {}", path.display()))?;
    Ok(Some(cfg))
}

pub fn save_config(state_dir: &Path, cfg: &HostConfig) -> Result<PathBuf> {
    let canon = ensure_validated_private_dir(state_dir, cfg.dist.as_deref())?;
    let path = canon.join(CONFIG_FILE);
    let tmp = canon.join(format!("{CONFIG_FILE}.{}.tmp", Uuid::new_v4().simple()));
    let body = serde_json::to_string_pretty(cfg)?;

    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts
        .open(&tmp)
        .with_context(|| format!("Failed to create {}", tmp.display()))?;
    file.write_all(format!("{body}\n").as_bytes())
        .and_then(|_| file.sync_all())
        .with_context(|| format!("Failed to write {}", tmp.display()))?;
    drop(file);

    fs::rename(&tmp, &path).with_context(|| {
        let _ = fs::remove_file(&tmp);
        format!("Failed to save {}", path.display())
    })?;
    Ok(path)
}

/// Acquires an exclusive non-blocking lock on `<state_dir>/host.lock` to prevent concurrent instances.
pub struct InstanceLock {
    _file: fs::File,
}

impl InstanceLock {
    pub fn acquire(state_dir: &Path) -> Result<Self> {
        let lock_path = state_dir.join(LOCK_FILE);
        if let Ok(meta) = fs::symlink_metadata(&lock_path) {
            ensure!(
                !meta.file_type().is_symlink() && meta.is_file(),
                "Lock path {} must be a regular file",
                lock_path.display()
            );
        }
        let mut opts = fs::OpenOptions::new();
        opts.read(true).write(true).create(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let file = opts
            .open(&lock_path)
            .with_context(|| format!("Failed to open {}", lock_path.display()))?;
        match file.try_lock() {
            Ok(()) => Ok(Self { _file: file }),
            Err(fs::TryLockError::WouldBlock) => bail!(
                "Another pt-remote-host instance is already running for {}",
                state_dir.display()
            ),
            Err(fs::TryLockError::Error(e)) => {
                Err(e).with_context(|| format!("Failed to lock {}", lock_path.display()))
            }
        }
    }
}

/// Safely purges only known pt-remote-host files and subdirectories inside a validated state dir.
/// Refuses to purge unless `config.json` is present as an ownership marker.
pub fn purge_owned_state(state_dir: &Path) -> Result<()> {
    let Some(canon) = validate_existing_state_dir(state_dir, None)? else {
        return Ok(());
    };
    let cfg_path = canon.join(CONFIG_FILE);
    let cfg_meta = fs::symlink_metadata(&cfg_path).with_context(|| {
        format!(
            "Refusing to purge {}: missing {} ownership marker",
            canon.display(),
            CONFIG_FILE
        )
    })?;
    ensure!(
        !cfg_meta.file_type().is_symlink() && cfg_meta.is_file(),
        "Refusing to purge {}: {} is not a regular file",
        canon.display(),
        CONFIG_FILE
    );

    const OWNED_FILES: &[&str] = &[
        CONFIG_FILE,
        LOCK_FILE,
        crate::control::CONTROL_SOCK,
        "remote-host.log",
        "client-store.json",
        "sidebar-membership.json",
        "read-store.json",
        "conversation-search.sqlite",
        "conversation-search.sqlite-wal",
        "conversation-search.sqlite-shm",
    ];
    for name in OWNED_FILES {
        let p = canon.join(name);
        if let Ok(meta) = fs::symlink_metadata(&p) {
            if !meta.is_dir() {
                let _ = fs::remove_file(&p);
            }
        }
    }
    const OWNED_DIRS: &[&str] = &["devices", "bundled-skills"];
    for name in OWNED_DIRS {
        let p = canon.join(name);
        if let Ok(meta) = fs::symlink_metadata(&p) {
            if !meta.file_type().is_symlink() && meta.is_dir() {
                fs::remove_dir_all(&p)
                    .with_context(|| format!("Failed to remove {}", p.display()))?;
            }
        }
    }
    // Remove the state directory itself only if it is now completely empty.
    let _ = fs::remove_dir(&canon);
    Ok(())
}

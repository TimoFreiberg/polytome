//! Environment and `PATH` hydration for macOS Finder / GUI app launches.

use std::collections::HashSet;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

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

/// Build an augmented `PATH` containing Nix, Homebrew, Cargo, and user-local bin dirs
/// so macOS `.app` bundles launched via Finder (`launchd` minimal PATH) still locate
/// `polytoken`, `jj`, and `ssh`.
pub fn augmented_path_os() -> OsString {
    let home = home_dir();
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();

    if let Some(existing) = std::env::var_os("PATH") {
        for entry in std::env::split_paths(&existing) {
            if !entry.as_os_str().is_empty() && seen.insert(entry.clone()) {
                dirs.push(entry);
            }
        }
    }

    let extra = [
        home.join(".nix-profile/bin"),
        PathBuf::from("/nix/var/nix/profiles/default/bin"),
        PathBuf::from("/run/current-system/sw/bin"),
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        home.join(".local/bin"),
        home.join(".cargo/bin"),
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

/// Apply the augmented `PATH` to a `tokio::process::Command`.
pub fn apply_augmented_path(command: &mut tokio::process::Command) {
    command.env("PATH", augmented_path_os());
}

/// Resolve an executable name or fallback path across the augmented `PATH`.
pub fn resolve_executable(preferred: &Path, fallback_name: &str) -> PathBuf {
    if preferred.is_absolute() && preferred.is_file() {
        return preferred.to_path_buf();
    }
    if preferred.components().count() > 1 {
        return preferred.to_path_buf();
    }
    let binary_name = preferred
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(fallback_name);
    for dir in std::env::split_paths(&augmented_path_os()) {
        let candidate = dir.join(binary_name);
        if candidate.is_file() {
            return candidate;
        }
    }
    preferred.to_path_buf()
}

/// Safe POSIX shell prefix augmenting `PATH` for non-interactive remote SSH commands.
pub const REMOTE_PATH_EXPORT_PREFIX: &str =
    "export PATH=\"$HOME/.nix-profile/bin:/nix/var/nix/profiles/default/bin:/run/current-system/sw/bin:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.cargo/bin:$PATH\"; ";

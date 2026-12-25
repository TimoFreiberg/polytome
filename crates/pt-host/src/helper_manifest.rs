//! Loader and verifier for the bundled `pt-ssh-helper` manifest (`manifest.json`).
//!
//! `Polytome.app/Contents/Resources/ssh-helper/` (or a custom `--helper-dir`) contains
//! per-target helper binaries alongside a `manifest.json` describing their target triple,
//! relative path, byte size, SHA-256 digest, and wire protocol version.

use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};

use pt_fleet::sha256_hex;
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::protocol::HELPER_PROTOCOL_VERSION;

/// Filename of the helper bundle manifest inside `helper_dir`.
pub const HELPER_MANIFEST_FILE: &str = "manifest.json";

/// Filename of the helper executable inside each `<target>/` directory.
pub const HELPER_BINARY_NAME: &str = "pt-ssh-helper";

/// All 4 targets bundled in release `.app` builds.
pub const ALL_HELPER_TARGETS: [&str; 4] = [
    "x86_64-unknown-linux-musl",
    "aarch64-unknown-linux-musl",
    "aarch64-apple-darwin",
    "x86_64-apple-darwin",
];

/// Parsed contents of `<helper_dir>/manifest.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HelperManifest {
    pub protocol_version: u32,
    pub helpers: Vec<HelperBinaryEntry>,
}

/// One target entry inside [`HelperManifest`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HelperBinaryEntry {
    pub target: String,
    pub path: String,
    pub size: u64,
    pub sha256: String,
}

/// Verified helper binary ready to be streamed to a remote host.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedHelperBinary {
    pub protocol_version: u32,
    pub entry: HelperBinaryEntry,
    pub binary_path: PathBuf,
    pub bytes: Vec<u8>,
}

#[derive(Debug, Error)]
pub enum HelperManifestError {
    #[error("failed to read {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("failed to parse helper manifest {path}: {source}")]
    Parse {
        path: PathBuf,
        #[source]
        source: serde_json::Error,
    },
    #[error(
        "helper manifest protocol version mismatch: expected v{expected}, found v{found}"
    )]
    ProtocolVersionMismatch { expected: u32, found: u32 },
    #[error("invalid helper entry path for target {target}: {path:?}")]
    InvalidEntryPath { target: String, path: String },
    #[error("invalid sha256 digest for target {target}: {sha256:?}")]
    InvalidSha256 { target: String, sha256: String },
    #[error("duplicate target entry in helper manifest: {target}")]
    DuplicateTarget { target: String },
    #[error("no bundled ssh-helper for target {target} (available: {available:?})")]
    TargetNotFound {
        target: String,
        available: Vec<String>,
    },
    #[error("bundled ssh-helper binary missing for target {target}: {path}")]
    MissingBinary { target: String, path: PathBuf },
    #[error(
        "bundled ssh-helper size mismatch for target {target}: expected {expected} bytes, found {actual} bytes"
    )]
    SizeMismatch {
        target: String,
        expected: u64,
        actual: u64,
    },
    #[error(
        "bundled ssh-helper sha256 mismatch for target {target}: expected {expected}, found {actual}"
    )]
    HashMismatch {
        target: String,
        expected: String,
        actual: String,
    },
}

/// Map remote `uname -s` and `uname -m` output to one of the bundled Rust target triples.
pub fn target_triple_for_uname(uname_s: &str, uname_m: &str) -> Option<&'static str> {
    match (uname_s.trim(), uname_m.trim()) {
        ("Linux", "x86_64" | "amd64") => Some("x86_64-unknown-linux-musl"),
        ("Linux", "aarch64" | "arm64") => Some("aarch64-unknown-linux-musl"),
        ("Darwin", "arm64" | "aarch64") => Some("aarch64-apple-darwin"),
        ("Darwin", "x86_64" | "amd64") => Some("x86_64-apple-darwin"),
        _ => None,
    }
}

fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_safe_relative_path(path: &str) -> bool {
    if path.is_empty() || path.contains('\\') || path.contains('\0') {
        return false;
    }
    let p = Path::new(path);
    if p.is_absolute() {
        return false;
    }
    let mut has_normal = false;
    for comp in p.components() {
        match comp {
            Component::Normal(_) => has_normal = true,
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return false,
        }
    }
    has_normal
}

impl HelperManifest {
    /// Load and structurally validate `<helper_dir>/manifest.json`.
    pub fn load_from_dir(helper_dir: &Path) -> Result<Self, HelperManifestError> {
        let manifest_path = helper_dir.join(HELPER_MANIFEST_FILE);
        let raw = std::fs::read_to_string(&manifest_path).map_err(|source| {
            HelperManifestError::Io {
                path: manifest_path.clone(),
                source,
            }
        })?;
        let manifest: Self =
            serde_json::from_str(&raw).map_err(|source| HelperManifestError::Parse {
                path: manifest_path,
                source,
            })?;
        manifest.validate()?;
        Ok(manifest)
    }

    /// Validate protocol version, entry paths, SHA-256 formatting, and target uniqueness.
    pub fn validate(&self) -> Result<(), HelperManifestError> {
        if self.protocol_version != HELPER_PROTOCOL_VERSION {
            return Err(HelperManifestError::ProtocolVersionMismatch {
                expected: HELPER_PROTOCOL_VERSION,
                found: self.protocol_version,
            });
        }
        let mut seen = HashSet::with_capacity(self.helpers.len());
        for entry in &self.helpers {
            if !seen.insert(entry.target.as_str()) {
                return Err(HelperManifestError::DuplicateTarget {
                    target: entry.target.clone(),
                });
            }
            if !is_safe_relative_path(&entry.path) {
                return Err(HelperManifestError::InvalidEntryPath {
                    target: entry.target.clone(),
                    path: entry.path.clone(),
                });
            }
            if !is_valid_sha256_hex(&entry.sha256) {
                return Err(HelperManifestError::InvalidSha256 {
                    target: entry.target.clone(),
                    sha256: entry.sha256.clone(),
                });
            }
        }
        Ok(())
    }

    /// Look up the manifest entry for a given Rust target triple.
    pub fn entry_for_target(&self, target: &str) -> Option<&HelperBinaryEntry> {
        self.helpers.iter().find(|entry| entry.target == target)
    }

    /// Return the list of target triples present in this manifest.
    pub fn available_targets(&self) -> Vec<String> {
        self.helpers.iter().map(|e| e.target.clone()).collect()
    }

    /// Resolve the on-disk binary for `target` and verify its exact byte size and SHA-256 digest.
    pub fn resolve_and_verify(
        &self,
        helper_dir: &Path,
        target: &str,
    ) -> Result<ResolvedHelperBinary, HelperManifestError> {
        let entry = self
            .entry_for_target(target)
            .ok_or_else(|| HelperManifestError::TargetNotFound {
                target: target.to_string(),
                available: self.available_targets(),
            })?;
        if !is_safe_relative_path(&entry.path) {
            return Err(HelperManifestError::InvalidEntryPath {
                target: entry.target.clone(),
                path: entry.path.clone(),
            });
        }
        let binary_path = helper_dir.join(&entry.path);
        let meta = std::fs::metadata(&binary_path).map_err(|err| {
            if err.kind() == std::io::ErrorKind::NotFound {
                HelperManifestError::MissingBinary {
                    target: entry.target.clone(),
                    path: binary_path.clone(),
                }
            } else {
                HelperManifestError::Io {
                    path: binary_path.clone(),
                    source: err,
                }
            }
        })?;
        if !meta.is_file() {
            return Err(HelperManifestError::MissingBinary {
                target: entry.target.clone(),
                path: binary_path,
            });
        }
        let actual_size = meta.len();
        if actual_size != entry.size {
            return Err(HelperManifestError::SizeMismatch {
                target: entry.target.clone(),
                expected: entry.size,
                actual: actual_size,
            });
        }
        let bytes = std::fs::read(&binary_path).map_err(|source| HelperManifestError::Io {
            path: binary_path.clone(),
            source,
        })?;
        if bytes.len() as u64 != entry.size {
            return Err(HelperManifestError::SizeMismatch {
                target: entry.target.clone(),
                expected: entry.size,
                actual: bytes.len() as u64,
            });
        }
        let actual_sha256 = sha256_hex(&bytes);
        if actual_sha256 != entry.sha256 {
            return Err(HelperManifestError::HashMismatch {
                target: entry.target.clone(),
                expected: entry.sha256.clone(),
                actual: actual_sha256,
            });
        }
        Ok(ResolvedHelperBinary {
            protocol_version: self.protocol_version,
            entry: entry.clone(),
            binary_path,
            bytes,
        })
    }

    /// Verify every helper binary listed in the manifest.
    pub fn verify_all(
        &self,
        helper_dir: &Path,
    ) -> Result<Vec<ResolvedHelperBinary>, HelperManifestError> {
        self.helpers
            .iter()
            .map(|entry| self.resolve_and_verify(helper_dir, &entry.target))
            .collect()
    }

    /// Convenience helper: load `manifest.json` from `helper_dir` and verify `target`.
    pub fn load_and_resolve(
        helper_dir: &Path,
        target: &str,
    ) -> Result<ResolvedHelperBinary, HelperManifestError> {
        let manifest = Self::load_from_dir(helper_dir)?;
        manifest.resolve_and_verify(helper_dir, target)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    struct TempHelperDir(PathBuf);

    impl TempHelperDir {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("pt-helper-manifest-{}", Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempHelperDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn write_helper(dir: &Path, target: &str, bytes: &[u8]) -> HelperBinaryEntry {
        let rel = format!("{target}/{HELPER_BINARY_NAME}");
        let full = dir.join(&rel);
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::write(&full, bytes).unwrap();
        HelperBinaryEntry {
            target: target.to_string(),
            path: rel,
            size: bytes.len() as u64,
            sha256: sha256_hex(bytes),
        }
    }

    fn write_manifest(dir: &Path, manifest: &HelperManifest) {
        let json = serde_json::to_string_pretty(manifest).unwrap();
        std::fs::write(dir.join(HELPER_MANIFEST_FILE), json).unwrap();
    }

    #[test]
    fn loads_and_verifies_valid_manifest() {
        let tmp = TempHelperDir::new();
        let e1 = write_helper(tmp.path(), "x86_64-unknown-linux-musl", b"elf-x64");
        let e2 = write_helper(tmp.path(), "aarch64-apple-darwin", b"macho-arm64");
        let manifest = HelperManifest {
            protocol_version: HELPER_PROTOCOL_VERSION,
            helpers: vec![e1.clone(), e2.clone()],
        };
        write_manifest(tmp.path(), &manifest);

        let loaded = HelperManifest::load_from_dir(tmp.path()).unwrap();
        assert_eq!(loaded, manifest);

        let verified = loaded
            .resolve_and_verify(tmp.path(), "x86_64-unknown-linux-musl")
            .unwrap();
        assert_eq!(verified.protocol_version, HELPER_PROTOCOL_VERSION);
        assert_eq!(verified.entry, e1);
        assert_eq!(
            verified.binary_path,
            tmp.path().join("x86_64-unknown-linux-musl/pt-ssh-helper")
        );
        assert_eq!(verified.bytes, b"elf-x64");

        // Mutating or deleting the on-disk file after verification does not affect the
        // returned verified bytes (no TOCTOU reopen).
        std::fs::remove_file(&verified.binary_path).unwrap();
        assert_eq!(verified.bytes, b"elf-x64");
        std::fs::write(&verified.binary_path, b"elf-x64").unwrap();

        let all = loaded.verify_all(tmp.path()).unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].bytes, b"elf-x64");
        assert_eq!(all[1].bytes, b"macho-arm64");
    }

    #[test]
    fn rejects_protocol_version_mismatch() {
        let tmp = TempHelperDir::new();
        let manifest = HelperManifest {
            protocol_version: HELPER_PROTOCOL_VERSION + 99,
            helpers: vec![],
        };
        write_manifest(tmp.path(), &manifest);

        let err = HelperManifest::load_from_dir(tmp.path()).unwrap_err();
        assert!(matches!(
            err,
            HelperManifestError::ProtocolVersionMismatch {
                expected: HELPER_PROTOCOL_VERSION,
                found,
            } if found == HELPER_PROTOCOL_VERSION + 99
        ));
    }

    #[test]
    fn rejects_path_traversal_and_bad_sha256_and_duplicates() {
        let tmp = TempHelperDir::new();
        let valid_sha = sha256_hex(b"hello");

        let traversal = HelperManifest {
            protocol_version: HELPER_PROTOCOL_VERSION,
            helpers: vec![HelperBinaryEntry {
                target: "x86_64-unknown-linux-musl".into(),
                path: "../outside/pt-ssh-helper".into(),
                size: 5,
                sha256: valid_sha.clone(),
            }],
        };
        write_manifest(tmp.path(), &traversal);
        assert!(matches!(
            HelperManifest::load_from_dir(tmp.path()),
            Err(HelperManifestError::InvalidEntryPath { .. })
        ));

        let bad_sha = HelperManifest {
            protocol_version: HELPER_PROTOCOL_VERSION,
            helpers: vec![HelperBinaryEntry {
                target: "x86_64-unknown-linux-musl".into(),
                path: "x86_64-unknown-linux-musl/pt-ssh-helper".into(),
                size: 5,
                sha256: "NOT-A-VALID-SHA".into(),
            }],
        };
        write_manifest(tmp.path(), &bad_sha);
        assert!(matches!(
            HelperManifest::load_from_dir(tmp.path()),
            Err(HelperManifestError::InvalidSha256 { .. })
        ));

        let dup = HelperManifest {
            protocol_version: HELPER_PROTOCOL_VERSION,
            helpers: vec![
                HelperBinaryEntry {
                    target: "x86_64-unknown-linux-musl".into(),
                    path: "x86_64-unknown-linux-musl/pt-ssh-helper".into(),
                    size: 5,
                    sha256: valid_sha.clone(),
                },
                HelperBinaryEntry {
                    target: "x86_64-unknown-linux-musl".into(),
                    path: "x86_64-unknown-linux-musl/pt-ssh-helper".into(),
                    size: 5,
                    sha256: valid_sha,
                },
            ],
        };
        write_manifest(tmp.path(), &dup);
        assert!(matches!(
            HelperManifest::load_from_dir(tmp.path()),
            Err(HelperManifestError::DuplicateTarget { .. })
        ));
    }

    #[test]
    fn detects_missing_target_size_mismatch_and_hash_mismatch() {
        let tmp = TempHelperDir::new();
        let entry = write_helper(tmp.path(), "aarch64-apple-darwin", b"123456");
        let manifest = HelperManifest {
            protocol_version: HELPER_PROTOCOL_VERSION,
            helpers: vec![entry],
        };
        write_manifest(tmp.path(), &manifest);

        let err = HelperManifest::load_and_resolve(tmp.path(), "x86_64-unknown-linux-musl")
            .unwrap_err();
        assert!(matches!(
            err,
            HelperManifestError::TargetNotFound { target, available }
            if target == "x86_64-unknown-linux-musl"
                && available == vec!["aarch64-apple-darwin".to_string()]
        ));

        // Corrupt bytes with same length -> HashMismatch
        std::fs::write(
            tmp.path().join("aarch64-apple-darwin/pt-ssh-helper"),
            b"654321",
        )
        .unwrap();
        assert!(matches!(
            HelperManifest::load_and_resolve(tmp.path(), "aarch64-apple-darwin"),
            Err(HelperManifestError::HashMismatch { .. })
        ));

        // Change length -> SizeMismatch
        std::fs::write(
            tmp.path().join("aarch64-apple-darwin/pt-ssh-helper"),
            b"short",
        )
        .unwrap();
        assert!(matches!(
            HelperManifest::load_and_resolve(tmp.path(), "aarch64-apple-darwin"),
            Err(HelperManifestError::SizeMismatch {
                expected: 6,
                actual: 5,
                ..
            })
        ));
    }

    #[test]
    fn maps_uname_to_bundled_targets() {
        assert_eq!(
            target_triple_for_uname("Linux", "x86_64"),
            Some("x86_64-unknown-linux-musl")
        );
        assert_eq!(
            target_triple_for_uname("Linux", "aarch64"),
            Some("aarch64-unknown-linux-musl")
        );
        assert_eq!(
            target_triple_for_uname("Darwin", "arm64"),
            Some("aarch64-apple-darwin")
        );
        assert_eq!(
            target_triple_for_uname("Darwin", "x86_64"),
            Some("x86_64-apple-darwin")
        );
        assert_eq!(target_triple_for_uname("FreeBSD", "amd64"), None);
    }
}

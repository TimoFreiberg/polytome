//! Shared chunked attachment upload writer for local (`pt-core`) and remote (`pt-ssh-helper`) sessions.
//!
//! Enforces identical containment strictly inside `<session_dir>/scratch/uploads/`,
//! rejects path traversal and symlink escapes, enforces the exact 25 MiB cap
//! (`25 * 1024 * 1024` bytes), allocates unique sanitized filenames without overwriting
//! existing uploads, and cleans up partial temp files on error, abort, or drop.

use std::fmt::Write as _;
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};
use thiserror::Error;
use uuid::Uuid;

use crate::protocol::HelperWireError;

/// Exact maximum attachment upload size (25 MiB = 26,214,400 bytes).
pub const MAX_ATTACHMENT_UPLOAD_BYTES: u64 = 25 * 1024 * 1024;

/// Recommended raw chunk size for bridge RPC uploads (256 KiB raw ≈ 341 KiB base64,
/// safely under the 32 MiB WebSocket message limit in `pt-remote-host` / `pt-headless-host`).
pub const BRIDGE_UPLOAD_CHUNK_BYTES: u32 = 256 * 1024;

/// Hard maximum raw byte length of a single bridge upload chunk (1 MiB raw).
pub const MAX_BRIDGE_UPLOAD_CHUNK_BYTES: usize = 1024 * 1024;

/// Maximum length in bytes of a sanitized uploaded filename (preserving extension).
const MAX_SANITIZED_FILENAME_LEN: usize = 180;

/// Result of a completed atomic attachment upload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttachmentUploadResult {
    /// Session-relative path (`scratch/uploads/<unique-name>`).
    pub rel_path: String,
    /// Exact number of bytes written.
    pub bytes_written: u64,
    /// Lowercase hex SHA-256 digest of the uploaded bytes.
    pub sha256: String,
}

/// Errors produced during attachment upload validation, streaming, or commit.
#[derive(Debug, Error)]
pub enum AttachmentUploadError {
    #[error("invalid attachment filename: {0}")]
    InvalidPath(String),
    #[error("attachment path escapes session scratch/uploads: {0}")]
    PathOutsideRoot(String),
    #[error("session directory not found: {0}")]
    NotFound(String),
    #[error("attachment size {size} exceeds limit of {max_bytes} bytes")]
    FileTooLarge { size: u64, max_bytes: u64 },
    #[error("attachment size mismatch: expected {expected} bytes, received {actual}")]
    SizeMismatch { expected: u64, actual: u64 },
    #[error("attachment I/O error: {0}")]
    Io(#[from] std::io::Error),
}

impl From<AttachmentUploadError> for HelperWireError {
    fn from(err: AttachmentUploadError) -> Self {
        match err {
            AttachmentUploadError::InvalidPath(message) => Self::InvalidPath { message },
            AttachmentUploadError::PathOutsideRoot(message) => Self::PathOutsideRoot { message },
            AttachmentUploadError::NotFound(message) => Self::NotFound { message },
            AttachmentUploadError::FileTooLarge { size, max_bytes } => Self::FileTooLarge {
                size,
                max_bytes,
                message: format!("attachment size {size} exceeds limit of {max_bytes} bytes"),
            },
            AttachmentUploadError::SizeMismatch { expected, actual } => Self::ProtocolError {
                message: format!(
                    "attachment size mismatch: expected {expected} bytes, received {actual}"
                ),
            },
            AttachmentUploadError::Io(io_err) => {
                if io_err.kind() == std::io::ErrorKind::PermissionDenied {
                    Self::PermissionDenied {
                        message: io_err.to_string(),
                    }
                } else if io_err.kind() == std::io::ErrorKind::NotFound {
                    Self::NotFound {
                        message: io_err.to_string(),
                    }
                } else {
                    Self::Io {
                        message: io_err.to_string(),
                    }
                }
            }
        }
    }
}

/// Validate and sanitize a user-provided attachment filename.
///
/// Rejects path separators (`/`, `\`), NUL bytes, traversal segments (`.` / `..`),
/// empty names, and `credential.json`. Replaces unsafe characters with `_` while
/// preserving the file extension and enforcing a bounded length.
pub fn sanitize_upload_filename(raw: &str) -> Result<String, AttachmentUploadError> {
    if raw.contains('\0') {
        return Err(AttachmentUploadError::InvalidPath(
            "filename contains NUL byte".to_string(),
        ));
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AttachmentUploadError::InvalidPath(
            "filename must not be empty".to_string(),
        ));
    }
    if trimmed.contains('/') || trimmed.contains('\\') {
        return Err(AttachmentUploadError::PathOutsideRoot(
            "filename must not contain path separators".to_string(),
        ));
    }
    if trimmed == "." || trimmed == ".." || trimmed.contains("..") {
        return Err(AttachmentUploadError::PathOutsideRoot(
            "filename must not contain path traversal".to_string(),
        ));
    }
    if trimmed.eq_ignore_ascii_case("credential.json") {
        return Err(AttachmentUploadError::PathOutsideRoot(
            "credential.json is not allowed".to_string(),
        ));
    }

    let mut sanitized = String::with_capacity(trimmed.len());
    for ch in trimmed.chars() {
        if ch.is_ascii_alphanumeric() || ch == '.' || ch == '-' || ch == '_' {
            sanitized.push(ch);
        } else {
            sanitized.push('_');
        }
    }

    // Never create dotfiles or empty stems.
    let sanitized = sanitized.trim_start_matches('.').to_string();
    if sanitized.is_empty() || sanitized == "." || sanitized == ".." {
        return Err(AttachmentUploadError::InvalidPath(
            "filename has no valid characters".to_string(),
        ));
    }
    if sanitized.eq_ignore_ascii_case("credential.json") {
        return Err(AttachmentUploadError::PathOutsideRoot(
            "credential.json is not allowed".to_string(),
        ));
    }

    if sanitized.len() <= MAX_SANITIZED_FILENAME_LEN {
        return Ok(sanitized);
    }

    // Truncate stem while preserving extension if reasonable.
    let (stem, ext) = split_stem_ext(&sanitized);
    if !ext.is_empty() && ext.len() < 32 {
        let max_stem = MAX_SANITIZED_FILENAME_LEN.saturating_sub(ext.len() + 1);
        let truncated_stem: String = stem.chars().take(max_stem.max(1)).collect();
        Ok(format!("{truncated_stem}.{ext}"))
    } else {
        Ok(sanitized.chars().take(MAX_SANITIZED_FILENAME_LEN).collect())
    }
}

fn split_stem_ext(name: &str) -> (&str, &str) {
    match name.rfind('.') {
        Some(dot) if dot > 0 && dot + 1 < name.len() => (&name[..dot], &name[dot + 1..]),
        _ => (name, ""),
    }
}

fn expand_tilde(path: &Path) -> PathBuf {
    let Some(s) = path.to_str() else {
        return path.to_path_buf();
    };
    if s == "~" {
        return pt_fleet::home_dir();
    }
    if let Some(rest) = s.strip_prefix("~/") {
        return pt_fleet::home_dir().join(rest);
    }
    path.to_path_buf()
}

/// Validate `session_dir` and create/verify `<session_dir>/scratch/uploads/` without
/// following symlinks at `scratch` or `scratch/uploads`.
pub fn prepare_uploads_dir(session_dir: &Path) -> Result<PathBuf, AttachmentUploadError> {
    let expanded = expand_tilde(session_dir);
    let canonical_session = std::fs::canonicalize(&expanded).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            AttachmentUploadError::NotFound(expanded.display().to_string())
        } else {
            AttachmentUploadError::Io(err)
        }
    })?;
    if !canonical_session.is_dir() {
        return Err(AttachmentUploadError::NotFound(format!(
            "{} is not a directory",
            canonical_session.display()
        )));
    }

    let scratch_dir = canonical_session.join("scratch");
    ensure_real_subdir(&scratch_dir, "scratch")?;

    let uploads_dir = scratch_dir.join("uploads");
    ensure_real_subdir(&uploads_dir, "scratch/uploads")?;

    let canonical_uploads = std::fs::canonicalize(&uploads_dir)?;
    if !canonical_uploads.starts_with(&canonical_session) {
        return Err(AttachmentUploadError::PathOutsideRoot(format!(
            "{} escapes {}",
            canonical_uploads.display(),
            canonical_session.display()
        )));
    }
    Ok(canonical_uploads)
}

fn ensure_real_subdir(dir: &Path, label: &str) -> Result<(), AttachmentUploadError> {
    match std::fs::symlink_metadata(dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(AttachmentUploadError::PathOutsideRoot(format!(
                    "{label} must not be a symlink"
                )));
            }
            if !meta.is_dir() {
                return Err(AttachmentUploadError::InvalidPath(format!(
                    "{label} exists and is not a directory"
                )));
            }
            Ok(())
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir(dir)?;
            Ok(())
        }
        Err(err) => Err(AttachmentUploadError::Io(err)),
    }
}

/// Streaming attachment writer that writes to a private temp file inside
/// `<session_dir>/scratch/uploads/`, enforces the exact 25 MiB cap, computes SHA-256,
/// atomically allocates a unique filename on `finish()`, and deletes the temp file on
/// error, abort, or drop.
pub struct LocalAttachmentWriter {
    uploads_dir: PathBuf,
    sanitized_name: String,
    temp_path: PathBuf,
    file: Option<File>,
    hasher: Sha256,
    bytes_written: u64,
    expected_bytes: Option<u64>,
    committed: bool,
}

impl LocalAttachmentWriter {
    pub fn create(
        session_dir: &Path,
        filename: &str,
        expected_bytes: Option<u64>,
    ) -> Result<Self, AttachmentUploadError> {
        let sanitized_name = sanitize_upload_filename(filename)?;
        if let Some(expected) = expected_bytes {
            if expected > MAX_ATTACHMENT_UPLOAD_BYTES {
                return Err(AttachmentUploadError::FileTooLarge {
                    size: expected,
                    max_bytes: MAX_ATTACHMENT_UPLOAD_BYTES,
                });
            }
        }
        let uploads_dir = prepare_uploads_dir(session_dir)?;
        let temp_name = format!(".uploading-{}.tmp", Uuid::new_v4().simple());
        let temp_path = uploads_dir.join(temp_name);

        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let file = opts.open(&temp_path)?;

        Ok(Self {
            uploads_dir,
            sanitized_name,
            temp_path,
            file: Some(file),
            hasher: Sha256::new(),
            bytes_written: 0,
            expected_bytes,
            committed: false,
        })
    }

    pub fn bytes_written(&self) -> u64 {
        self.bytes_written
    }

    pub fn write_chunk(&mut self, bytes: &[u8]) -> Result<(), AttachmentUploadError> {
        let next_total = self.bytes_written.saturating_add(bytes.len() as u64);
        if next_total > MAX_ATTACHMENT_UPLOAD_BYTES {
            self.cleanup_temp();
            return Err(AttachmentUploadError::FileTooLarge {
                size: next_total,
                max_bytes: MAX_ATTACHMENT_UPLOAD_BYTES,
            });
        }
        if let Some(expected) = self.expected_bytes {
            if next_total > expected {
                self.cleanup_temp();
                return Err(AttachmentUploadError::SizeMismatch {
                    expected,
                    actual: next_total,
                });
            }
        }
        if !bytes.is_empty() {
            let file = self.file.as_mut().ok_or_else(|| {
                AttachmentUploadError::Io(std::io::Error::other("upload writer already closed"))
            })?;
            if let Err(err) = file.write_all(bytes) {
                self.cleanup_temp();
                return Err(AttachmentUploadError::Io(err));
            }
            self.hasher.update(bytes);
            self.bytes_written = next_total;
        }
        Ok(())
    }

    pub fn finish(mut self) -> Result<AttachmentUploadResult, AttachmentUploadError> {
        if let Some(expected) = self.expected_bytes {
            if self.bytes_written != expected {
                self.cleanup_temp();
                return Err(AttachmentUploadError::SizeMismatch {
                    expected,
                    actual: self.bytes_written,
                });
            }
        }

        if let Some(mut file) = self.file.take() {
            if let Err(err) = file.flush() {
                self.cleanup_temp();
                return Err(AttachmentUploadError::Io(err));
            }
        }

        let final_name = self.commit_unique_file()?;
        self.committed = true;

        let digest = self.hasher.clone().finalize();
        let mut sha256 = String::with_capacity(digest.len() * 2);
        for b in digest {
            let _ = write!(&mut sha256, "{b:02x}");
        }

        Ok(AttachmentUploadResult {
            rel_path: format!("scratch/uploads/{final_name}"),
            bytes_written: self.bytes_written,
            sha256,
        })
    }

    fn commit_unique_file(&mut self) -> Result<String, AttachmentUploadError> {
        let (stem, ext) = split_stem_ext(&self.sanitized_name);
        let candidate_name = |attempt: u32| -> String {
            if attempt == 0 {
                self.sanitized_name.clone()
            } else if attempt <= 1000 {
                if ext.is_empty() {
                    format!("{stem}-{}", attempt + 1)
                } else {
                    format!("{stem}-{}.{ext}", attempt + 1)
                }
            } else {
                let suffix = &Uuid::new_v4().simple().to_string()[..8];
                if ext.is_empty() {
                    format!("{stem}-{suffix}")
                } else {
                    format!("{stem}-{suffix}.{ext}")
                }
            }
        };

        for attempt in 0..1005 {
            let name = candidate_name(attempt);
            let dest = self.uploads_dir.join(&name);
            // Use hard_link + remove_file so we atomically fail with AlreadyExists
            // instead of silently overwriting an existing upload.
            match std::fs::hard_link(&self.temp_path, &dest) {
                Ok(()) => {
                    let _ = std::fs::remove_file(&self.temp_path);
                    return Ok(name);
                }
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(err) if err.kind() == std::io::ErrorKind::Unsupported => {
                    // Fallback on filesystems without hard links: check existence then rename.
                    if std::fs::symlink_metadata(&dest).is_ok() {
                        continue;
                    }
                    std::fs::rename(&self.temp_path, &dest)?;
                    return Ok(name);
                }
                Err(err) => {
                    self.cleanup_temp();
                    return Err(AttachmentUploadError::Io(err));
                }
            }
        }

        self.cleanup_temp();
        Err(AttachmentUploadError::Io(std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "could not allocate unique filename for attachment",
        )))
    }

    fn cleanup_temp(&mut self) {
        self.file.take();
        if !self.committed {
            let _ = std::fs::remove_file(&self.temp_path);
        }
    }
}

impl Drop for LocalAttachmentWriter {
    fn drop(&mut self) {
        self.cleanup_temp();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(label: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "pt-attachments-{label}-{}",
                Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&path).expect("create temp dir");
            Self(path)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn list_uploads(session_dir: &Path) -> Vec<String> {
        let dir = session_dir.join("scratch/uploads");
        let Ok(entries) = std::fs::read_dir(dir) else {
            return Vec::new();
        };
        let mut names: Vec<String> = entries
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn sanitize_rejects_traversal_and_unsafe_names() {
        for bad in [
            "",
            "   ",
            ".",
            "..",
            "../secret.txt",
            "a/b.txt",
            "a\\b.txt",
            "foo..bar.txt",
            "bad\0name.txt",
            "credential.json",
            "CREDENTIAL.JSON",
            "...",
        ] {
            assert!(
                sanitize_upload_filename(bad).is_err(),
                "expected {bad:?} to be rejected"
            );
        }

        assert_eq!(
            sanitize_upload_filename("my report (final).pdf").unwrap(),
            "my_report__final_.pdf"
        );
        assert_eq!(sanitize_upload_filename(".hidden.txt").unwrap(), "hidden.txt");
    }

    #[test]
    fn unique_filename_allocation_never_overwrites() {
        let tmp = TempDir::new("unique");
        let r1 = {
            let mut w = LocalAttachmentWriter::create(&tmp.0, "notes.txt", Some(5)).unwrap();
            w.write_chunk(b"first").unwrap();
            w.finish().unwrap()
        };
        let r2 = {
            let mut w = LocalAttachmentWriter::create(&tmp.0, "notes.txt", Some(6)).unwrap();
            w.write_chunk(b"second").unwrap();
            w.finish().unwrap()
        };
        let r3 = {
            let mut w = LocalAttachmentWriter::create(&tmp.0, "notes.txt", Some(5)).unwrap();
            w.write_chunk(b"third").unwrap();
            w.finish().unwrap()
        };

        assert_eq!(r1.rel_path, "scratch/uploads/notes.txt");
        assert_eq!(r2.rel_path, "scratch/uploads/notes-2.txt");
        assert_eq!(r3.rel_path, "scratch/uploads/notes-3.txt");
        assert_eq!(std::fs::read(tmp.0.join(&r1.rel_path)).unwrap(), b"first");
        assert_eq!(std::fs::read(tmp.0.join(&r2.rel_path)).unwrap(), b"second");
        assert_eq!(std::fs::read(tmp.0.join(&r3.rel_path)).unwrap(), b"third");
    }

    #[test]
    fn exact_25mb_boundary_accepted_and_plus_one_rejected_with_cleanup() {
        let tmp = TempDir::new("boundary");

        // 25 MiB exact succeeds.
        let chunk = vec![0x42u8; 1024 * 1024];
        let mut writer = LocalAttachmentWriter::create(
            &tmp.0,
            "exact.bin",
            Some(MAX_ATTACHMENT_UPLOAD_BYTES),
        )
        .unwrap();
        for _ in 0..25 {
            writer.write_chunk(&chunk).unwrap();
        }
        let res = writer.finish().unwrap();
        assert_eq!(res.bytes_written, MAX_ATTACHMENT_UPLOAD_BYTES);
        assert_eq!(res.rel_path, "scratch/uploads/exact.bin");

        // 25 MiB + 1 byte rejected upfront via expected_bytes.
        let err = LocalAttachmentWriter::create(
            &tmp.0,
            "too-big.bin",
            Some(MAX_ATTACHMENT_UPLOAD_BYTES + 1),
        )
        .err()
        .expect("should reject expected_bytes > 25 MiB");
        assert!(matches!(err, AttachmentUploadError::FileTooLarge { .. }));

        // 25 MiB + 1 byte rejected mid-stream without expected_bytes, and temp file cleaned up.
        let mut writer = LocalAttachmentWriter::create(&tmp.0, "overflow.bin", None).unwrap();
        for _ in 0..25 {
            writer.write_chunk(&chunk).unwrap();
        }
        let err = writer
            .write_chunk(&[0x01])
            .expect_err("25 MiB + 1 byte must fail");
        assert!(matches!(err, AttachmentUploadError::FileTooLarge { .. }));
        drop(writer);

        // Only exact.bin should remain — zero leftover .tmp files.
        assert_eq!(list_uploads(&tmp.0), vec!["exact.bin".to_string()]);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_scratch_and_uploads_dirs() {
        let tmp = TempDir::new("symlink");
        let outside = TempDir::new("outside");

        // Symlinked scratch/
        std::os::unix::fs::symlink(&outside.0, tmp.0.join("scratch")).unwrap();
        let err = LocalAttachmentWriter::create(&tmp.0, "a.txt", Some(1))
            .err()
            .expect("symlink scratch must be rejected");
        assert!(matches!(err, AttachmentUploadError::PathOutsideRoot(_)));

        // Real scratch/, symlinked scratch/uploads/
        std::fs::remove_file(tmp.0.join("scratch")).unwrap();
        std::fs::create_dir(tmp.0.join("scratch")).unwrap();
        std::os::unix::fs::symlink(&outside.0, tmp.0.join("scratch/uploads")).unwrap();
        let err = LocalAttachmentWriter::create(&tmp.0, "a.txt", Some(1))
            .err()
            .expect("symlink scratch/uploads must be rejected");
        assert!(matches!(err, AttachmentUploadError::PathOutsideRoot(_)));
    }

    #[test]
    fn drop_without_finish_cleans_up_temp_file() {
        let tmp = TempDir::new("abort");
        {
            let mut w = LocalAttachmentWriter::create(&tmp.0, "partial.bin", None).unwrap();
            w.write_chunk(b"partial data").unwrap();
            assert_eq!(list_uploads(&tmp.0).len(), 1);
        }
        assert!(list_uploads(&tmp.0).is_empty());
    }
}

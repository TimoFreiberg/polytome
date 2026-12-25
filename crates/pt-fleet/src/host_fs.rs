//! Host-aware filesystem abstraction (`HostFs`) and local implementation (`LocalHostFs`).

use std::collections::HashMap;
use std::fmt::Write as _;
use std::fs::OpenOptions;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::UNIX_EPOCH;

use base64::Engine;
use ignore::WalkBuilder;
use pt_bridge::{
    FsCatalogEntry, FsCatalogResponse, FsEntry, FsEntryKind, FsListResponse, FsReadImageResponse,
    FsReadResponse, FsWriteResponse,
};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::ssh::BoxFuture;

pub const DEFAULT_MAX_TEXT_BYTES: usize = 2 * 1024 * 1024;
pub const DEFAULT_MAX_IMAGE_BYTES: usize = 10 * 1024 * 1024;
pub const MAX_IMAGE_DIMENSION: u32 = 16_384;
pub const DEFAULT_MAX_CATALOG_ENTRIES: usize = 20_000;

#[derive(Debug, thiserror::Error)]
pub enum HostFsError {
    #[error("filesystem operations are not available over SSH yet ({0})")]
    UnsupportedRemote(String),
    #[error("path escapes project root: {0}")]
    PathOutsideRoot(String),
    #[error("invalid path: {0}")]
    InvalidPath(String),
    #[error("path not found: {0}")]
    NotFound(String),
    #[error("not a directory: {0}")]
    NotADirectory(String),
    #[error("not a regular file: {0}")]
    NotAFile(String),
    #[error("binary file cannot be read as UTF-8 text: {0}")]
    BinaryFile(String),
    #[error("file size {size} exceeds limit of {max_bytes} bytes")]
    FileTooLarge { size: u64, max_bytes: u64 },
    #[error("unsupported image format: {0}")]
    UnsupportedImageFormat(String),
    #[error("file modified on disk (CAS conflict)")]
    FileConflict { current_hash: Option<String> },
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

pub trait HostFs: Send + Sync {
    fn list<'a>(&'a self, root: &'a Path, rel_path: &'a str) -> BoxFuture<'a, Result<FsListResponse, HostFsError>>;
    fn stat<'a>(&'a self, root: &'a Path, rel_path: &'a str) -> BoxFuture<'a, Result<FsEntry, HostFsError>>;
    fn read_text<'a>(&'a self, root: &'a Path, rel_path: &'a str, max_bytes: Option<usize>) -> BoxFuture<'a, Result<FsReadResponse, HostFsError>>;
    fn read_image<'a>(&'a self, root: &'a Path, rel_path: &'a str, max_bytes: Option<usize>) -> BoxFuture<'a, Result<FsReadImageResponse, HostFsError>>;
    fn write_text_cas<'a>(&'a self, root: &'a Path, rel_path: &'a str, content: &'a str, expected_sha256: Option<&'a str>) -> BoxFuture<'a, Result<FsWriteResponse, HostFsError>>;
    fn catalog<'a>(&'a self, root: &'a Path, max_entries: Option<usize>) -> BoxFuture<'a, Result<FsCatalogResponse, HostFsError>>;
}

#[derive(Debug, Default, Clone, Copy)]
pub struct LocalHostFs;

#[derive(Debug, Clone)]
pub struct RemoteHostFs {
    host_id: String,
}

impl RemoteHostFs {
    pub fn new(host_id: impl Into<String>) -> Self {
        Self { host_id: host_id.into() }
    }

    fn err<T: Send + 'static>(&self) -> BoxFuture<'_, Result<T, HostFsError>> {
        let host = self.host_id.clone();
        Box::pin(async move { Err(HostFsError::UnsupportedRemote(host)) })
    }
}

pub fn host_fs_for_host(host_id: &str) -> Box<dyn HostFs> {
    if host_id == "local" {
        Box::new(LocalHostFs)
    } else {
        Box::new(RemoteHostFs::new(host_id))
    }
}

impl HostFs for RemoteHostFs {
    fn list<'a>(&'a self, _: &'a Path, _: &'a str) -> BoxFuture<'a, Result<FsListResponse, HostFsError>> { self.err() }
    fn stat<'a>(&'a self, _: &'a Path, _: &'a str) -> BoxFuture<'a, Result<FsEntry, HostFsError>> { self.err() }
    fn read_text<'a>(&'a self, _: &'a Path, _: &'a str, _: Option<usize>) -> BoxFuture<'a, Result<FsReadResponse, HostFsError>> { self.err() }
    fn read_image<'a>(&'a self, _: &'a Path, _: &'a str, _: Option<usize>) -> BoxFuture<'a, Result<FsReadImageResponse, HostFsError>> { self.err() }
    fn write_text_cas<'a>(&'a self, _: &'a Path, _: &'a str, _: &'a str, _: Option<&'a str>) -> BoxFuture<'a, Result<FsWriteResponse, HostFsError>> { self.err() }
    fn catalog<'a>(&'a self, _: &'a Path, _: Option<usize>) -> BoxFuture<'a, Result<FsCatalogResponse, HostFsError>> { self.err() }
}

fn blocking<T, F>(f: F) -> BoxFuture<'static, Result<T, HostFsError>>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, HostFsError> + Send + 'static,
{
    Box::pin(async move {
        tokio::task::spawn_blocking(f)
            .await
            .map_err(|e| HostFsError::Io(std::io::Error::other(e.to_string())))?
    })
}

impl HostFs for LocalHostFs {
    fn list<'a>(&'a self, root: &'a Path, rel_path: &'a str) -> BoxFuture<'a, Result<FsListResponse, HostFsError>> {
        let (root, rel) = (root.to_path_buf(), rel_path.to_string());
        blocking(move || local_list(&root, &rel))
    }

    fn stat<'a>(&'a self, root: &'a Path, rel_path: &'a str) -> BoxFuture<'a, Result<FsEntry, HostFsError>> {
        let (root, rel) = (root.to_path_buf(), rel_path.to_string());
        blocking(move || local_stat(&root, &rel))
    }

    fn read_text<'a>(&'a self, root: &'a Path, rel_path: &'a str, max_bytes: Option<usize>) -> BoxFuture<'a, Result<FsReadResponse, HostFsError>> {
        let (root, rel) = (root.to_path_buf(), rel_path.to_string());
        blocking(move || local_read_text(&root, &rel, max_bytes))
    }

    fn read_image<'a>(&'a self, root: &'a Path, rel_path: &'a str, max_bytes: Option<usize>) -> BoxFuture<'a, Result<FsReadImageResponse, HostFsError>> {
        let (root, rel) = (root.to_path_buf(), rel_path.to_string());
        blocking(move || local_read_image(&root, &rel, max_bytes))
    }

    fn write_text_cas<'a>(&'a self, root: &'a Path, rel_path: &'a str, content: &'a str, expected_sha256: Option<&'a str>) -> BoxFuture<'a, Result<FsWriteResponse, HostFsError>> {
        let (root, rel, content, expected) = (
            root.to_path_buf(),
            rel_path.to_string(),
            content.to_string(),
            expected_sha256.map(str::to_string),
        );
        blocking(move || local_write_text_cas(&root, &rel, &content, expected.as_deref()))
    }

    fn catalog<'a>(&'a self, root: &'a Path, max_entries: Option<usize>) -> BoxFuture<'a, Result<FsCatalogResponse, HostFsError>> {
        let root = root.to_path_buf();
        blocking(move || local_catalog(&root, max_entries))
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn parse_rel_path(rel_path: &str, allow_empty: bool) -> Result<PathBuf, HostFsError> {
    if rel_path.contains('\0') {
        return Err(HostFsError::InvalidPath("path contains NUL byte".into()));
    }
    if rel_path.starts_with('/') || rel_path.starts_with('\\') {
        return Err(HostFsError::PathOutsideRoot(rel_path.into()));
    }
    let mut clean = PathBuf::new();
    for comp in Path::new(rel_path).components() {
        match comp {
            Component::CurDir => {}
            Component::Normal(part) => clean.push(part),
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(HostFsError::PathOutsideRoot(rel_path.into()));
            }
        }
    }
    if !allow_empty && clean.as_os_str().is_empty() {
        return Err(HostFsError::InvalidPath("relative file path must not be empty".into()));
    }
    Ok(clean)
}

fn rel_to_slash(path: &Path) -> String {
    path.components()
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

fn map_not_found(err: std::io::Error, label: String) -> HostFsError {
    if err.kind() == std::io::ErrorKind::NotFound {
        HostFsError::NotFound(label)
    } else {
        HostFsError::Io(err)
    }
}

fn canonicalize_root(root: &Path) -> Result<PathBuf, HostFsError> {
    let canon = std::fs::canonicalize(root).map_err(|e| map_not_found(e, root.display().to_string()))?;
    if !canon.is_dir() {
        return Err(HostFsError::NotADirectory(root.display().to_string()));
    }
    Ok(canon)
}

fn resolve_existing(canon_root: &Path, clean_rel: &Path) -> Result<PathBuf, HostFsError> {
    let candidate = if clean_rel.as_os_str().is_empty() {
        canon_root.to_path_buf()
    } else {
        canon_root.join(clean_rel)
    };
    let canon = std::fs::canonicalize(&candidate).map_err(|e| map_not_found(e, rel_to_slash(clean_rel)))?;
    if !canon.starts_with(canon_root) {
        return Err(HostFsError::PathOutsideRoot(rel_to_slash(clean_rel)));
    }
    Ok(canon)
}

fn targets_vcs_metadata(path: &Path) -> bool {
    path.components().any(|c| match c {
        Component::Normal(part) => part
            .to_str()
            .is_some_and(|s| s.eq_ignore_ascii_case(".git") || s.eq_ignore_ascii_case(".jj")),
        _ => false,
    })
}

fn resolve_write_target(canon_root: &Path, clean_rel: &Path) -> Result<PathBuf, HostFsError> {
    let candidate = canon_root.join(clean_rel);
    let rel_str = rel_to_slash(clean_rel);
    if targets_vcs_metadata(clean_rel) {
        return Err(HostFsError::PathOutsideRoot(rel_str));
    }
    let parent = candidate.parent().ok_or_else(|| HostFsError::InvalidPath(rel_str.clone()))?;
    let canon_parent = std::fs::canonicalize(parent).map_err(|e| map_not_found(e, rel_str.clone()))?;
    if !canon_parent.starts_with(canon_root) {
        return Err(HostFsError::PathOutsideRoot(rel_str));
    }
    let file_name = candidate.file_name().ok_or_else(|| HostFsError::InvalidPath(rel_str.clone()))?;
    let target = canon_parent.join(file_name);

    let resolved = match std::fs::symlink_metadata(&target) {
        Ok(meta) if meta.file_type().is_symlink() => match std::fs::canonicalize(&target) {
            Ok(ct) if ct.starts_with(canon_root) && !ct.is_dir() => ct,
            Ok(ct) if ct.starts_with(canon_root) => return Err(HostFsError::NotAFile(rel_str)),
            _ => return Err(HostFsError::PathOutsideRoot(rel_str)),
        },
        Ok(meta) if meta.is_dir() => return Err(HostFsError::NotAFile(rel_str)),
        Ok(_) => target,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => target,
        Err(e) => return Err(HostFsError::Io(e)),
    };
    if let Ok(rel_resolved) = resolved.strip_prefix(canon_root) {
        if targets_vcs_metadata(rel_resolved) {
            return Err(HostFsError::PathOutsideRoot(rel_str));
        }
    }
    Ok(resolved)
}

fn write_lock_for(path: &Path) -> Arc<Mutex<()>> {
    static WRITE_LOCKS: OnceLock<Mutex<HashMap<PathBuf, Weak<Mutex<()>>>>> = OnceLock::new();
    let table = WRITE_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut map = table.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(existing) = map.get(path).and_then(Weak::upgrade) {
        return existing;
    }
    if map.len() > 256 {
        map.retain(|_, v| v.strong_count() > 0);
    }
    let lock = Arc::new(Mutex::new(()));
    map.insert(path.to_path_buf(), Arc::downgrade(&lock));
    lock
}

fn entry_from_meta(name: String, rel_path: String, meta: &std::fs::Metadata) -> FsEntry {
    let ft = meta.file_type();
    let kind = if ft.is_symlink() {
        FsEntryKind::Symlink
    } else if ft.is_dir() {
        FsEntryKind::Dir
    } else {
        FsEntryKind::File
    };
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .and_then(|d| i64::try_from(d.as_millis()).ok());
    FsEntry {
        name,
        rel_path,
        kind,
        size: if kind == FsEntryKind::File { meta.len() } else { 0 },
        mtime_ms,
    }
}

// Walk the already authorized canonical name from a pinned root. A swapped
// ancestor or leaf must never redirect the open through a new symlink.
#[cfg(unix)]
fn open_canonical(path: &Path) -> std::io::Result<std::fs::File> {
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::ffi::OsStrExt;

    let mut parts = path.components().peekable();
    if parts.next() != Some(Component::RootDir) {
        return Err(std::io::ErrorKind::InvalidInput.into());
    }
    let mut file = std::fs::File::open("/")?;
    while let Some(part) = parts.next() {
        let Component::Normal(name) = part else {
            return Err(std::io::ErrorKind::InvalidInput.into());
        };
        let name = std::ffi::CString::new(name.as_bytes())?;
        let mut flags = libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK | libc::O_NOCTTY;
        if parts.peek().is_some() {
            flags |= libc::O_DIRECTORY;
        }
        // SAFETY: file owns the live directory fd, name is NUL terminated,
        // and a successful openat returns a fresh descriptor owned here.
        let fd = unsafe { libc::openat(file.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 {
            return Err(std::io::Error::last_os_error());
        }
        file = unsafe { std::fs::File::from_raw_fd(fd) };
    }
    Ok(file)
}

#[cfg(not(unix))]
fn open_canonical(_: &Path) -> std::io::Result<std::fs::File> {
    Err(std::io::ErrorKind::Unsupported.into())
}

/// Read a policy-checked absolute canonical path without following replacement
/// links. Check the opened file and cap the read even if it grows after stat.
pub fn read_bounded(path: &Path, max_bytes: usize) -> Result<Vec<u8>, HostFsError> {
    let file = open_canonical(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(HostFsError::NotAFile(path.display().to_string()));
    }
    if meta.len() > max_bytes as u64 {
        return Err(HostFsError::FileTooLarge { size: meta.len(), max_bytes: max_bytes as u64 });
    }
    let mut buf = Vec::with_capacity((meta.len() as usize).min(max_bytes));
    file.take((max_bytes as u64).saturating_add(1)).read_to_end(&mut buf)?;
    if buf.len() > max_bytes {
        return Err(HostFsError::FileTooLarge { size: buf.len() as u64, max_bytes: max_bytes as u64 });
    }
    Ok(buf)
}

fn local_list(root: &Path, rel_path: &str) -> Result<FsListResponse, HostFsError> {
    let canon_root = canonicalize_root(root)?;
    let clean_rel = parse_rel_path(rel_path, true)?;
    let canon_dir = resolve_existing(&canon_root, &clean_rel)?;
    if !canon_dir.is_dir() {
        return Err(HostFsError::NotADirectory(rel_to_slash(&clean_rel)));
    }
    let prefix = rel_to_slash(&clean_rel);
    let mut entries = Vec::new();
    for item in std::fs::read_dir(&canon_dir)? {
        let item = item?;
        let name = item.file_name().to_string_lossy().into_owned();
        let entry_rel = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
        entries.push(entry_from_meta(name, entry_rel, &std::fs::symlink_metadata(item.path())?));
    }
    entries.sort_by(|a, b| {
        let rank = |k| match k {
            FsEntryKind::Dir => 0u8,
            FsEntryKind::Symlink => 1,
            FsEntryKind::File => 2,
        };
        rank(a.kind).cmp(&rank(b.kind)).then_with(|| a.name.cmp(&b.name))
    });
    Ok(FsListResponse { rel_path: prefix, entries })
}

fn local_stat(root: &Path, rel_path: &str) -> Result<FsEntry, HostFsError> {
    let canon_root = canonicalize_root(root)?;
    let clean_rel = parse_rel_path(rel_path, true)?;
    let canon_target = resolve_existing(&canon_root, &clean_rel)?;
    let candidate = if clean_rel.as_os_str().is_empty() { canon_root } else { canon_root.join(&clean_rel) };
    let meta = std::fs::symlink_metadata(&candidate)?;
    let name = canon_target.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    Ok(entry_from_meta(name, rel_to_slash(&clean_rel), &meta))
}

pub fn read_local_text_canonical(
    canon_target: &Path,
    display_path: String,
    max_bytes: Option<usize>,
    read_only: bool,
) -> Result<FsReadResponse, HostFsError> {
    let bytes = read_bounded(canon_target, max_bytes.unwrap_or(DEFAULT_MAX_TEXT_BYTES))?;
    if bytes.contains(&0) {
        return Err(HostFsError::BinaryFile(display_path));
    }
    let (sha256, size) = (sha256_hex(&bytes), bytes.len() as u64);
    let content = String::from_utf8(bytes).map_err(|_| HostFsError::BinaryFile(display_path.clone()))?;
    Ok(FsReadResponse { rel_path: display_path, content, sha256, size, truncated: false, read_only })
}

fn local_read_text(root: &Path, rel_path: &str, max_bytes: Option<usize>) -> Result<FsReadResponse, HostFsError> {
    let canon_root = canonicalize_root(root)?;
    let clean_rel = parse_rel_path(rel_path, false)?;
    let canon_target = resolve_existing(&canon_root, &clean_rel)?;
    read_local_text_canonical(&canon_target, rel_to_slash(&clean_rel), max_bytes, false)
}

fn check_image_dimensions(width: u32, height: u32, rel_str: &str) -> Result<(), HostFsError> {
    if width == 0 || height == 0 {
        return Err(HostFsError::UnsupportedImageFormat(format!(
            "{rel_str}: invalid image dimensions ({width}x{height})"
        )));
    }
    if width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION {
        return Err(HostFsError::UnsupportedImageFormat(format!(
            "{rel_str}: image dimensions {width}x{height} exceed limit of {MAX_IMAGE_DIMENSION}x{MAX_IMAGE_DIMENSION}"
        )));
    }
    Ok(())
}

fn validate_jpeg_header(bytes: &[u8], rel_str: &str) -> Result<(), HostFsError> {
    if bytes.len() < 3 || bytes[0] != 0xFF || bytes[1] != 0xD8 || bytes[2] != 0xFF {
        return Err(HostFsError::UnsupportedImageFormat(format!(
            "{rel_str}: invalid JPEG signature"
        )));
    }
    let mut pos = 2usize;
    while pos < bytes.len() {
        if bytes[pos] != 0xFF {
            return Err(HostFsError::UnsupportedImageFormat(format!(
                "{rel_str}: missing JPEG 0xFF marker prefix"
            )));
        }
        while pos < bytes.len() && bytes[pos] == 0xFF {
            pos += 1;
        }
        if pos >= bytes.len() {
            break;
        }
        let marker = bytes[pos];
        pos += 1;
        if marker == 0x00 {
            return Err(HostFsError::UnsupportedImageFormat(format!(
                "{rel_str}: invalid JPEG 0xFF00 marker"
            )));
        }
        if marker == 0xD9 || marker == 0xDA {
            break;
        }
        if marker == 0x01 || (0xD0..=0xD8).contains(&marker) {
            continue;
        }
        if pos + 2 > bytes.len() {
            return Err(HostFsError::UnsupportedImageFormat(format!(
                "{rel_str}: truncated JPEG segment"
            )));
        }
        let seg_len = u16::from_be_bytes([bytes[pos], bytes[pos + 1]]) as usize;
        if seg_len < 2 || pos + seg_len > bytes.len() {
            return Err(HostFsError::UnsupportedImageFormat(format!(
                "{rel_str}: invalid JPEG segment length"
            )));
        }
        let is_sof = matches!(
            marker,
            0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF
        );
        if is_sof {
            if seg_len < 8 {
                return Err(HostFsError::UnsupportedImageFormat(format!(
                    "{rel_str}: invalid JPEG SOF segment length"
                )));
            }
            let num_components = bytes[pos + 7];
            if num_components == 0 || seg_len != 8 + 3 * usize::from(num_components) {
                return Err(HostFsError::UnsupportedImageFormat(format!(
                    "{rel_str}: invalid JPEG SOF component table"
                )));
            }
            let height = u16::from_be_bytes([bytes[pos + 3], bytes[pos + 4]]) as u32;
            let width = u16::from_be_bytes([bytes[pos + 5], bytes[pos + 6]]) as u32;
            check_image_dimensions(width, height, rel_str)?;
            return Ok(());
        }
        pos += seg_len;
    }
    Err(HostFsError::UnsupportedImageFormat(format!(
        "{rel_str}: truncated JPEG header (missing SOF)"
    )))
}

fn validate_webp_header(bytes: &[u8], rel_str: &str) -> Result<(), HostFsError> {
    if bytes.len() < 16 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
        return Err(HostFsError::UnsupportedImageFormat(format!(
            "{rel_str}: invalid WebP signature"
        )));
    }
    let (width, height) = match &bytes[12..16] {
        b"VP8 " => {
            if bytes.len() < 30 || bytes[23..26] != [0x9D, 0x01, 0x2A] {
                return Err(HostFsError::UnsupportedImageFormat(format!(
                    "{rel_str}: invalid WebP VP8 header"
                )));
            }
            let w = (u16::from_le_bytes([bytes[26], bytes[27]]) & 0x3FFF) as u32;
            let h = (u16::from_le_bytes([bytes[28], bytes[29]]) & 0x3FFF) as u32;
            (w, h)
        }
        b"VP8L" => {
            if bytes.len() < 25 || bytes[20] != 0x2F {
                return Err(HostFsError::UnsupportedImageFormat(format!(
                    "{rel_str}: invalid WebP VP8L header"
                )));
            }
            let bits = u32::from_le_bytes([bytes[21], bytes[22], bytes[23], bytes[24]]);
            ((bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1)
        }
        b"VP8X" => {
            if bytes.len() < 30 {
                return Err(HostFsError::UnsupportedImageFormat(format!(
                    "{rel_str}: invalid WebP VP8X header"
                )));
            }
            let w = 1 + (bytes[24] as u32 | ((bytes[25] as u32) << 8) | ((bytes[26] as u32) << 16));
            let h = 1 + (bytes[27] as u32 | ((bytes[28] as u32) << 8) | ((bytes[29] as u32) << 16));
            (w, h)
        }
        _ => {
            return Err(HostFsError::UnsupportedImageFormat(format!(
                "{rel_str}: unsupported WebP chunk"
            )));
        }
    };
    check_image_dimensions(width, height, rel_str)
}

fn decode_xml_attr_value<'a>(
    raw: &'a str,
    rel_str: &str,
) -> Result<std::borrow::Cow<'a, str>, HostFsError> {
    if !raw.contains('&') {
        return Ok(std::borrow::Cow::Borrowed(raw));
    }
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after_amp = &rest[amp + 1..];
        let Some(semi) = after_amp.find(';') else {
            return Err(HostFsError::UnsupportedImageFormat(format!(
                "{rel_str}: malformed XML entity reference in SVG attribute"
            )));
        };
        let entity = &after_amp[..semi];
        if let Some(num_str) = entity.strip_prefix('#') {
            let code = if let Some(hex) =
                num_str.strip_prefix('x').or_else(|| num_str.strip_prefix('X'))
            {
                if hex.is_empty() || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return Err(HostFsError::UnsupportedImageFormat(format!(
                        "{rel_str}: invalid hex character reference in SVG attribute"
                    )));
                }
                u32::from_str_radix(hex, 16).map_err(|_| {
                    HostFsError::UnsupportedImageFormat(format!(
                        "{rel_str}: out-of-range hex character reference in SVG attribute"
                    ))
                })?
            } else {
                if num_str.is_empty() || !num_str.bytes().all(|b| b.is_ascii_digit()) {
                    return Err(HostFsError::UnsupportedImageFormat(format!(
                        "{rel_str}: invalid decimal character reference in SVG attribute"
                    )));
                }
                num_str.parse::<u32>().map_err(|_| {
                    HostFsError::UnsupportedImageFormat(format!(
                        "{rel_str}: out-of-range decimal character reference in SVG attribute"
                    ))
                })?
            };
            if code == 0 {
                return Err(HostFsError::UnsupportedImageFormat(format!(
                    "{rel_str}: NUL character reference in SVG attribute"
                )));
            }
            let ch = char::from_u32(code).ok_or_else(|| {
                HostFsError::UnsupportedImageFormat(format!(
                    "{rel_str}: invalid Unicode scalar value in SVG attribute"
                ))
            })?;
            out.push(ch);
        } else {
            match entity {
                "amp" => out.push('&'),
                "lt" => out.push('<'),
                "gt" => out.push('>'),
                "quot" => out.push('"'),
                "apos" => out.push('\''),
                _ => {
                    return Err(HostFsError::UnsupportedImageFormat(format!(
                        "{rel_str}: unsupported XML entity '&{entity};' in SVG attribute"
                    )));
                }
            }
        }
        rest = &after_amp[semi + 1..];
    }
    out.push_str(rest);
    Ok(std::borrow::Cow::Owned(out))
}

fn parse_svg_length(
    raw: &str,
    label: &str,
    rel_str: &str,
    allow_units: bool,
) -> Result<Option<f64>, HostFsError> {
    let s = raw.trim();
    if s.is_empty() {
        return Ok(None);
    }
    if allow_units && s.eq_ignore_ascii_case("auto") {
        return Ok(None);
    }
    let bytes = s.as_bytes();
    let mut i = 0;
    if matches!(bytes[i], b'+' | b'-') {
        i += 1;
    }
    let mut has_digit = false;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        has_digit = true;
        i += 1;
    }
    if i < bytes.len() && bytes[i] == b'.' {
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            has_digit = true;
            i += 1;
        }
    }
    if !has_digit {
        return Err(HostFsError::UnsupportedImageFormat(format!(
            "{rel_str}: invalid SVG {label} value '{s}'"
        )));
    }
    if i < bytes.len() && matches!(bytes[i], b'e' | b'E') {
        let exp_start = i;
        i += 1;
        if i < bytes.len() && matches!(bytes[i], b'+' | b'-') {
            i += 1;
        }
        let mut exp_digits = false;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            exp_digits = true;
            i += 1;
        }
        if !exp_digits {
            i = exp_start;
        }
    }
    let num = s[..i].parse::<f64>().map_err(|_| {
        HostFsError::UnsupportedImageFormat(format!(
            "{rel_str}: invalid SVG {label} number '{s}'"
        ))
    })?;
    if !num.is_finite() || num < 0.0 {
        return Err(HostFsError::UnsupportedImageFormat(format!(
            "{rel_str}: invalid SVG {label} value {num}"
        )));
    }
    let unit = s[i..].trim();
    if unit.is_empty() {
        return Ok(Some(num));
    }
    if !allow_units {
        return Err(HostFsError::UnsupportedImageFormat(format!(
            "{rel_str}: unexpected unit '{unit}' in SVG {label}"
        )));
    }
    let px = match unit.to_ascii_lowercase().as_str() {
        "px" => num,
        "in" => num * 96.0,
        "cm" => num * (96.0 / 2.54),
        "mm" => num * (96.0 / 25.4),
        "q" => num * (96.0 / 101.6),
        "pt" => num * (96.0 / 72.0),
        "pc" => num * 16.0,
        "%" => {
            if num > 100.0 {
                return Err(HostFsError::UnsupportedImageFormat(format!(
                    "{rel_str}: SVG {label} {num}% exceeds 100%"
                )));
            }
            return Ok(None);
        }
        _ => {
            return Err(HostFsError::UnsupportedImageFormat(format!(
                "{rel_str}: unsupported SVG {label} unit '{unit}'"
            )));
        }
    };
    Ok(Some(px))
}

fn check_svg_dimension(val: f64, label: &str, rel_str: &str) -> Result<(), HostFsError> {
    if !val.is_finite() || val < 0.0 || val > MAX_IMAGE_DIMENSION as f64 {
        return Err(HostFsError::UnsupportedImageFormat(format!(
            "{rel_str}: SVG {label} {val} exceeds limit of {MAX_IMAGE_DIMENSION}"
        )));
    }
    Ok(())
}

fn validate_svg_root_dimensions(svg_rest: &str, rel_str: &str) -> Result<(), HostFsError> {
    let bytes = svg_rest.as_bytes();
    let mut i = 4; // skip verified ASCII "<svg"
    let mut closed = false;
    let mut svg_width: Option<f64> = None;
    let mut svg_height: Option<f64> = None;
    let mut svg_viewbox: Option<(f64, f64)> = None;
    let mut seen_width = false;
    let mut seen_height = false;
    let mut seen_viewbox = false;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        if bytes[i] == b'>' {
            closed = true;
            break;
        }
        if bytes[i] == b'/' {
            i += 1;
            if i < bytes.len() && bytes[i] == b'>' {
                closed = true;
                break;
            }
            continue;
        }
        let name_start = i;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && !matches!(bytes[i], b'=' | b'>' | b'/')
        {
            i += 1;
        }
        let name = &bytes[name_start..i];
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'=' {
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let val_bytes = if matches!(bytes[i], b'"' | b'\'') {
            let quote = bytes[i];
            i += 1;
            let val_start = i;
            while i < bytes.len() && bytes[i] != quote {
                i += 1;
            }
            let slice = &bytes[val_start..i];
            if i < bytes.len() && bytes[i] == quote {
                i += 1;
            }
            slice
        } else {
            let val_start = i;
            while i < bytes.len()
                && !bytes[i].is_ascii_whitespace()
                && !matches!(bytes[i], b'>' | b'/')
            {
                i += 1;
            }
            &bytes[val_start..i]
        };

        let Ok(val_str) = std::str::from_utf8(val_bytes) else {
            continue;
        };
        if name == b"width" {
            if seen_width {
                return Err(HostFsError::UnsupportedImageFormat(format!(
                    "{rel_str}: duplicate width attribute in <svg>"
                )));
            }
            seen_width = true;
            let decoded = decode_xml_attr_value(val_str, rel_str)?;
            if let Some(w) = parse_svg_length(&decoded, "width", rel_str, true)? {
                check_svg_dimension(w, "width", rel_str)?;
                svg_width = Some(w);
            }
        } else if name == b"height" {
            if seen_height {
                return Err(HostFsError::UnsupportedImageFormat(format!(
                    "{rel_str}: duplicate height attribute in <svg>"
                )));
            }
            seen_height = true;
            let decoded = decode_xml_attr_value(val_str, rel_str)?;
            if let Some(h) = parse_svg_length(&decoded, "height", rel_str, true)? {
                check_svg_dimension(h, "height", rel_str)?;
                svg_height = Some(h);
            }
        } else if name == b"viewBox" {
            if seen_viewbox {
                return Err(HostFsError::UnsupportedImageFormat(format!(
                    "{rel_str}: duplicate viewBox attribute in <svg>"
                )));
            }
            seen_viewbox = true;
            let decoded = decode_xml_attr_value(val_str, rel_str)?;
            let nums: Vec<&str> = decoded
                .split(|c: char| c.is_ascii_whitespace() || c == ',')
                .filter(|s| !s.is_empty())
                .collect();
            if nums.len() >= 4 {
                let vb_w = parse_svg_length(nums[2], "viewBox width", rel_str, false)?;
                if let Some(w) = vb_w {
                    check_svg_dimension(w, "viewBox width", rel_str)?;
                }
                let vb_h = parse_svg_length(nums[3], "viewBox height", rel_str, false)?;
                if let Some(h) = vb_h {
                    check_svg_dimension(h, "viewBox height", rel_str)?;
                }
                if let (Some(w), Some(h)) = (vb_w, vb_h) {
                    svg_viewbox = Some((w, h));
                }
            }
        }
    }
    if !closed {
        return Err(HostFsError::UnsupportedImageFormat(format!(
            "{rel_str}: malformed <svg> opening tag"
        )));
    }
    if let Some((vb_w, vb_h)) = svg_viewbox.filter(|&(w, h)| w > 0.0 && h > 0.0) {
        match (svg_width, svg_height) {
            (Some(w), None) => {
                let inferred_h = w * (vb_h / vb_w);
                check_svg_dimension(inferred_h, "inferred height", rel_str)?;
            }
            (None, Some(h)) => {
                let inferred_w = h * (vb_w / vb_h);
                check_svg_dimension(inferred_w, "inferred width", rel_str)?;
            }
            _ => {}
        }
    }
    Ok(())
}

fn validate_svg_payload(bytes: &[u8], rel_str: &str) -> Result<(), HostFsError> {
    if bytes.contains(&0) {
        return Err(HostFsError::UnsupportedImageFormat(format!(
            "{rel_str}: invalid SVG payload"
        )));
    }
    let text = std::str::from_utf8(bytes).map_err(|_| {
        HostFsError::UnsupportedImageFormat(format!("{rel_str}: SVG is not valid UTF-8"))
    })?;
    let mut rest = text.trim_start_matches('\u{FEFF}').trim_start();
    loop {
        if let Some(after) = rest.strip_prefix("<?") {
            let Some(end) = after.find("?>") else {
                return Err(HostFsError::UnsupportedImageFormat(format!(
                    "{rel_str}: malformed XML declaration in SVG"
                )));
            };
            rest = after[end + 2..].trim_start();
        } else if let Some(after) = rest.strip_prefix("<!--") {
            let Some(end) = after.find("-->") else {
                return Err(HostFsError::UnsupportedImageFormat(format!(
                    "{rel_str}: malformed XML comment in SVG"
                )));
            };
            rest = after[end + 3..].trim_start();
        } else if rest
            .as_bytes()
            .get(..9)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"<!DOCTYPE"))
        {
            let Some(end) = rest.find('>') else {
                return Err(HostFsError::UnsupportedImageFormat(format!(
                    "{rel_str}: malformed DOCTYPE in SVG"
                )));
            };
            rest = rest[end + 1..].trim_start();
        } else {
            break;
        }
    }
    let has_svg_root = rest
        .as_bytes()
        .get(..4)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"<svg"))
        && rest
            .as_bytes()
            .get(4)
            .is_some_and(|b| b.is_ascii_whitespace() || matches!(*b, b'>' | b'/'));
    if !has_svg_root {
        return Err(HostFsError::UnsupportedImageFormat(format!(
            "{rel_str}: payload does not start with an <svg> root element"
        )));
    }
    validate_svg_root_dimensions(rest, rel_str)
}

fn validate_image_payload(mime: &str, bytes: &[u8], rel_str: &str) -> Result<(), HostFsError> {
    match mime {
        "image/png" => {
            if bytes.len() < 24
                || &bytes[0..8] != b"\x89PNG\r\n\x1a\n"
                || &bytes[12..16] != b"IHDR"
            {
                return Err(HostFsError::UnsupportedImageFormat(format!(
                    "{rel_str}: invalid PNG signature or IHDR header"
                )));
            }
            let width = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
            let height = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
            check_image_dimensions(width, height, rel_str)
        }
        "image/jpeg" => validate_jpeg_header(bytes, rel_str),
        "image/gif" => {
            if bytes.len() < 10
                || (!bytes.starts_with(b"GIF87a") && !bytes.starts_with(b"GIF89a"))
            {
                return Err(HostFsError::UnsupportedImageFormat(format!(
                    "{rel_str}: invalid GIF signature"
                )));
            }
            let width = u16::from_le_bytes([bytes[6], bytes[7]]) as u32;
            let height = u16::from_le_bytes([bytes[8], bytes[9]]) as u32;
            check_image_dimensions(width, height, rel_str)
        }
        "image/webp" => validate_webp_header(bytes, rel_str),
        "image/bmp" => {
            if bytes.len() < 26 || &bytes[0..2] != b"BM" {
                return Err(HostFsError::UnsupportedImageFormat(format!(
                    "{rel_str}: invalid BMP signature"
                )));
            }
            let dib_size = u32::from_le_bytes([bytes[14], bytes[15], bytes[16], bytes[17]]);
            let (width, height) = if dib_size == 12 {
                (
                    u16::from_le_bytes([bytes[18], bytes[19]]) as u32,
                    u16::from_le_bytes([bytes[20], bytes[21]]) as u32,
                )
            } else if dib_size >= 40 {
                (
                    i32::from_le_bytes([bytes[18], bytes[19], bytes[20], bytes[21]]).unsigned_abs(),
                    i32::from_le_bytes([bytes[22], bytes[23], bytes[24], bytes[25]]).unsigned_abs(),
                )
            } else {
                return Err(HostFsError::UnsupportedImageFormat(format!(
                    "{rel_str}: unsupported BMP DIB header"
                )));
            };
            check_image_dimensions(width, height, rel_str)
        }
        "image/x-icon" => {
            if bytes.len() < 22 || bytes[0..4] != [0x00, 0x00, 0x01, 0x00] {
                return Err(HostFsError::UnsupportedImageFormat(format!(
                    "{rel_str}: invalid ICO signature"
                )));
            }
            let count = u16::from_le_bytes([bytes[4], bytes[5]]);
            if count == 0 {
                return Err(HostFsError::UnsupportedImageFormat(format!(
                    "{rel_str}: ICO contains no images"
                )));
            }
            Ok(())
        }
        "image/svg+xml" => validate_svg_payload(bytes, rel_str),
        _ => Err(HostFsError::UnsupportedImageFormat(rel_str.to_string())),
    }
}

pub fn read_local_image_canonical(
    canon_target: &Path,
    display_path: String,
    max_bytes: Option<usize>,
) -> Result<FsReadImageResponse, HostFsError> {
    let mime = match canon_target.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).as_deref() {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("bmp") => "image/bmp",
        Some("ico") => "image/x-icon",
        Some("svg") => "image/svg+xml",
        _ => return Err(HostFsError::UnsupportedImageFormat(display_path)),
    };
    let bytes = read_bounded(canon_target, max_bytes.unwrap_or(DEFAULT_MAX_IMAGE_BYTES))?;
    validate_image_payload(mime, &bytes, &display_path)?;
    Ok(FsReadImageResponse {
        rel_path: display_path,
        mime: mime.to_string(),
        data_base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
        sha256: sha256_hex(&bytes),
        size: bytes.len() as u64,
    })
}

fn local_read_image(root: &Path, rel_path: &str, max_bytes: Option<usize>) -> Result<FsReadImageResponse, HostFsError> {
    let canon_root = canonicalize_root(root)?;
    let clean_rel = parse_rel_path(rel_path, false)?;
    let canon_target = resolve_existing(&canon_root, &clean_rel)?;
    read_local_image_canonical(&canon_target, rel_to_slash(&clean_rel), max_bytes)
}

fn commit_exclusive_create<F>(
    tmp_path: &Path,
    target: &Path,
    content: &[u8],
    hard_link_fn: F,
) -> Result<(), HostFsError>
where
    F: FnOnce(&Path, &Path) -> std::io::Result<()>,
{
    match hard_link_fn(tmp_path, target) {
        Ok(()) => {
            let _ = std::fs::remove_file(tmp_path);
            Ok(())
        }
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
            let _ = std::fs::remove_file(tmp_path);
            let current_hash = read_existing_cas_target(target, "", DEFAULT_MAX_TEXT_BYTES)
                .ok()
                .flatten()
                .map(|c| c.hash);
            Err(HostFsError::FileConflict { current_hash })
        }
        Err(err) if err.kind() == std::io::ErrorKind::Unsupported => {
            let _ = std::fs::remove_file(tmp_path);
            let mut opts = OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut file = match opts.open(target) {
                Ok(f) => f,
                Err(open_err) if open_err.kind() == std::io::ErrorKind::AlreadyExists => {
                    let current_hash = read_existing_cas_target(target, "", DEFAULT_MAX_TEXT_BYTES)
                        .ok()
                        .flatten()
                        .map(|c| c.hash);
                    return Err(HostFsError::FileConflict { current_hash });
                }
                Err(open_err) => return Err(HostFsError::Io(open_err)),
            };
            if let Err(io_err) = file.write_all(content).and_then(|()| file.sync_all()) {
                drop(file);
                let _ = std::fs::remove_file(target);
                return Err(HostFsError::Io(io_err));
            }
            Ok(())
        }
        Err(err) => {
            let _ = std::fs::remove_file(tmp_path);
            Err(HostFsError::Io(err))
        }
    }
}

#[cfg(unix)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FileIdentity {
    dev: u64,
    ino: u64,
}

#[cfg(unix)]
fn file_identity(meta: &std::fs::Metadata) -> FileIdentity {
    use std::os::unix::fs::MetadataExt;
    FileIdentity {
        dev: meta.dev(),
        ino: meta.ino(),
    }
}

#[cfg(not(unix))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FileIdentity {
    len: u64,
    modified: Option<std::time::SystemTime>,
}

#[cfg(not(unix))]
fn file_identity(meta: &std::fs::Metadata) -> FileIdentity {
    FileIdentity {
        len: meta.len(),
        modified: meta.modified().ok(),
    }
}

struct ExistingCasTarget {
    hash: String,
    identity: FileIdentity,
    permissions: std::fs::Permissions,
}

fn read_existing_cas_target(
    path: &Path,
    rel_label: &str,
    max_bytes: usize,
) -> Result<Option<ExistingCasTarget>, HostFsError> {
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
    }
    let file = match opts.open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        #[cfg(unix)]
        Err(e) if e.raw_os_error() == Some(libc::ELOOP) => {
            return Err(HostFsError::NotAFile(rel_label.to_string()));
        }
        Err(e) => return Err(HostFsError::Io(e)),
    };
    let fmeta = file.metadata()?;
    if !fmeta.is_file() {
        return Err(HostFsError::NotAFile(rel_label.to_string()));
    }
    if fmeta.len() > max_bytes as u64 {
        return Err(HostFsError::FileTooLarge {
            size: fmeta.len(),
            max_bytes: max_bytes as u64,
        });
    }
    let mut buf = Vec::with_capacity((fmeta.len() as usize).min(max_bytes));
    file.take(max_bytes as u64 + 1).read_to_end(&mut buf)?;
    if buf.len() > max_bytes {
        return Err(HostFsError::FileTooLarge {
            size: buf.len() as u64,
            max_bytes: max_bytes as u64,
        });
    }
    Ok(Some(ExistingCasTarget {
        hash: sha256_hex(&buf),
        identity: file_identity(&fmeta),
        permissions: fmeta.permissions(),
    }))
}

fn local_write_text_cas(
    root: &Path,
    rel_path: &str,
    content: &str,
    expected_sha256: Option<&str>,
) -> Result<FsWriteResponse, HostFsError> {
    local_write_text_cas_with_hook(root, rel_path, content, expected_sha256, |_| {})
}

fn local_write_text_cas_with_hook<F>(
    root: &Path,
    rel_path: &str,
    content: &str,
    expected_sha256: Option<&str>,
    before_rename: F,
) -> Result<FsWriteResponse, HostFsError>
where
    F: FnOnce(&Path),
{
    if content.len() > DEFAULT_MAX_TEXT_BYTES {
        return Err(HostFsError::FileTooLarge {
            size: content.len() as u64,
            max_bytes: DEFAULT_MAX_TEXT_BYTES as u64,
        });
    }
    let canon_root = canonicalize_root(root)?;
    let clean_rel = parse_rel_path(rel_path, false)?;
    let rel_str = rel_to_slash(&clean_rel);
    // Key the per-target lock by the canonicalized parent directory of the resolved write target
    // so case-insensitive aliases (e.g. `Note.txt` vs `note.txt` on APFS) serialize mutually.
    let initial_target = resolve_write_target(&canon_root, &clean_rel)?;
    let mut lock_dir = initial_target.parent().unwrap_or(&initial_target).to_path_buf();
    let mut lock = write_lock_for(&lock_dir);
    let mut _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let target = loop {
        let revalidated = resolve_write_target(&canon_root, &clean_rel)?;
        let revalidated_dir = revalidated.parent().unwrap_or(&revalidated);
        if revalidated_dir == lock_dir {
            break revalidated;
        }
        drop(_guard);
        lock_dir = revalidated_dir.to_path_buf();
        lock = write_lock_for(&lock_dir);
        _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    };

    let existing_target = match read_existing_cas_target(&target, &rel_str, DEFAULT_MAX_TEXT_BYTES)? {
        Some(existing) => {
            if expected_sha256 != Some(existing.hash.as_str()) {
                return Err(HostFsError::FileConflict {
                    current_hash: Some(existing.hash),
                });
            }
            Some(existing)
        }
        None => {
            if expected_sha256.is_some() {
                return Err(HostFsError::FileConflict { current_hash: None });
            }
            None
        }
    };

    let parent = target.parent().ok_or_else(|| HostFsError::InvalidPath(rel_str.clone()))?;
    let tmp_path = parent.join(format!(".pt-tmp-{}", Uuid::new_v4()));
    let write_res = (|| -> std::io::Result<()> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp_path)?;
        file.write_all(content.as_bytes())?;
        file.sync_all()?;
        drop(file);
        if let Some(existing) = existing_target.as_ref() {
            std::fs::set_permissions(&tmp_path, existing.permissions.clone())?;
        }
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(HostFsError::Io(err));
    }

    before_rename(&target);

    if let Some(initial) = existing_target {
        let revalidated_target = match resolve_write_target(&canon_root, &clean_rel) {
            Ok(resolved) => resolved,
            Err(err) => {
                let _ = std::fs::remove_file(&tmp_path);
                return Err(err);
            }
        };
        if revalidated_target != target {
            let _ = std::fs::remove_file(&tmp_path);
            let current_hash = read_existing_cas_target(&revalidated_target, &rel_str, DEFAULT_MAX_TEXT_BYTES)
                .ok()
                .flatten()
                .map(|c| c.hash);
            return Err(HostFsError::FileConflict { current_hash });
        }
        match read_existing_cas_target(&target, &rel_str, DEFAULT_MAX_TEXT_BYTES) {
            Ok(Some(current)) => {
                if current.identity != initial.identity
                    || expected_sha256 != Some(current.hash.as_str())
                {
                    let _ = std::fs::remove_file(&tmp_path);
                    return Err(HostFsError::FileConflict {
                        current_hash: Some(current.hash),
                    });
                }
            }
            Ok(None) => {
                let _ = std::fs::remove_file(&tmp_path);
                return Err(HostFsError::FileConflict { current_hash: None });
            }
            Err(err) => {
                let _ = std::fs::remove_file(&tmp_path);
                return Err(err);
            }
        }
        if let Err(err) = std::fs::rename(&tmp_path, &target) {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(HostFsError::Io(err));
        }
    } else {
        let revalidated_target = match resolve_write_target(&canon_root, &clean_rel) {
            Ok(resolved) => resolved,
            Err(err) => {
                let _ = std::fs::remove_file(&tmp_path);
                return Err(err);
            }
        };
        if revalidated_target != target {
            let _ = std::fs::remove_file(&tmp_path);
            let current_hash =
                read_existing_cas_target(&revalidated_target, &rel_str, DEFAULT_MAX_TEXT_BYTES)
                    .ok()
                    .flatten()
                    .map(|c| c.hash);
            return Err(HostFsError::FileConflict { current_hash });
        }
        commit_exclusive_create(&tmp_path, &target, content.as_bytes(), |src, dst| {
            std::fs::hard_link(src, dst)
        })?;
    }

    Ok(FsWriteResponse {
        rel_path: rel_str,
        sha256: sha256_hex(content.as_bytes()),
        size: content.len() as u64,
    })
}

fn walk_catalog_dir(
    dir: &Path,
    prefix: Option<&str>,
    workspace: Option<&str>,
    skip_workspaces_root: bool,
    entries: &mut Vec<FsCatalogEntry>,
    max_entries: usize,
    truncated: &mut bool,
) {
    let mut builder = WalkBuilder::new(dir);
    builder
        .hidden(false)
        .git_ignore(true)
        .git_global(false)
        .git_exclude(false)
        .require_git(false)
        .follow_links(false)
        .filter_entry(move |e| {
            if e.depth() == 0 {
                return true;
            }
            let name = e.file_name().to_str();
            !matches!(name, Some(".git" | ".jj"))
                && !(skip_workspaces_root && e.depth() == 1 && name == Some(".workspaces"))
        });

    for entry in builder.build().flatten() {
        if !entry.file_type().is_some_and(|ft| ft.is_file()) {
            continue;
        }
        let Ok(rel) = entry.path().strip_prefix(dir) else { continue };
        let rel_str = rel_to_slash(rel);
        if rel_str.is_empty() {
            continue;
        }
        if entries.len() >= max_entries {
            *truncated = true;
            break;
        }
        entries.push(FsCatalogEntry {
            rel_path: match prefix {
                Some(p) => format!("{p}/{rel_str}"),
                None => rel_str,
            },
            workspace: workspace.map(str::to_string),
        });
    }
}

fn local_catalog(root: &Path, max_entries: Option<usize>) -> Result<FsCatalogResponse, HostFsError> {
    let canon_root = canonicalize_root(root)?;
    let limit = max_entries.unwrap_or(DEFAULT_MAX_CATALOG_ENTRIES);
    let (mut entries, mut truncated) = (Vec::new(), false);

    walk_catalog_dir(&canon_root, None, None, true, &mut entries, limit, &mut truncated);

    let ws_root = canon_root.join(".workspaces");
    if !truncated && ws_root.is_dir() {
        if let Ok(canon_ws_root) = std::fs::canonicalize(&ws_root) {
            if canon_ws_root.starts_with(&canon_root) {
                if let Ok(rd) = std::fs::read_dir(&canon_ws_root) {
                    let mut children: Vec<_> = rd.flatten().collect();
                    children.sort_by_key(|e| e.file_name());
                    for child in children {
                        if truncated {
                            break;
                        }
                        let ws_name = child.file_name().to_string_lossy().into_owned();
                        let Ok(canon_ws) = std::fs::canonicalize(child.path()) else { continue };
                        if canon_ws.starts_with(&canon_root) && canon_ws.is_dir() {
                            let prefix = format!(".workspaces/{ws_name}");
                            walk_catalog_dir(&canon_ws, Some(&prefix), Some(&ws_name), false, &mut entries, limit, &mut truncated);
                        }
                    }
                }
            }
        }
    }

    entries.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    Ok(FsCatalogResponse { entries, truncated })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pt-hostfs-{label}-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[cfg(unix)]
    #[test]
    fn bounded_read_rejects_replaced_leaf_and_ancestor() {
        use std::os::unix::fs::symlink;
        let root = temp_dir("pinned").canonicalize().unwrap();
        let dir = root.join("allowed");
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("file");
        std::fs::write(&path, "safe").unwrap();
        assert_eq!(read_bounded(&path, 4).unwrap(), b"safe");
        assert!(matches!(read_bounded(&path, 3), Err(HostFsError::FileTooLarge { .. })));
        assert!(matches!(read_bounded(&dir, 4), Err(HostFsError::NotAFile(_))));
        std::fs::write(root.join("file"), "secret").unwrap();
        std::fs::remove_file(&path).unwrap();
        symlink("../file", &path).unwrap();
        assert!(read_bounded(&path, 64).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
        symlink(&root, &dir).unwrap();
        assert!(read_bounded(&path, 64).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn list_stat_read_and_write_cas_happy_and_conflict() {
        let root = temp_dir("cas");
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join("README.md"), "hello\n").unwrap();
        std::fs::write(root.join("src/main.rs"), "fn main() {}\n").unwrap();
        let fs = LocalHostFs;

        let listed = fs.list(&root, "").await.unwrap();
        assert_eq!((listed.entries[0].name.as_str(), listed.entries[0].kind), ("src", FsEntryKind::Dir));
        assert_eq!((listed.entries[1].name.as_str(), listed.entries[1].kind), ("README.md", FsEntryKind::File));
        assert_eq!(fs.stat(&root, "src/main.rs").await.unwrap().size, 13);

        let read = fs.read_text(&root, "README.md", None).await.unwrap();
        assert_eq!(read.content, "hello\n");
        let written = fs.write_text_cas(&root, "README.md", "v2\n", Some(&read.sha256)).await.unwrap();
        assert_eq!(std::fs::read_to_string(root.join("README.md")).unwrap(), "v2\n");

        assert!(matches!(
            fs.write_text_cas(&root, "README.md", "clobber", Some(&read.sha256)).await,
            Err(HostFsError::FileConflict { current_hash: Some(ref h) }) if h == &written.sha256
        ));
        assert_eq!(std::fs::read_to_string(root.join("README.md")).unwrap(), "v2\n");
        assert!(matches!(
            fs.write_text_cas(&root, "README.md", "new", None).await,
            Err(HostFsError::FileConflict { current_hash: Some(_) })
        ));
        assert_eq!(fs.write_text_cas(&root, "src/new.txt", "fresh", None).await.unwrap().size, 5);
        assert!(matches!(
            fs.write_text_cas(&root, "src/missing.txt", "x", Some("deadbeef")).await,
            Err(HostFsError::FileConflict { current_hash: None })
        ));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn path_traversal_and_symlink_escape_rejected_read_and_write() {
        let (root, outside) = (temp_dir("esc-root"), temp_dir("esc-out"));
        let secret = outside.join("secret.txt");
        std::fs::write(&secret, "top-secret").unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&secret, root.join("link_file.txt")).unwrap();
            std::os::unix::fs::symlink(&outside, root.join("link_dir")).unwrap();
        }
        let fs = LocalHostFs;
        assert!(matches!(fs.read_text(&root, "../secret.txt", None).await, Err(HostFsError::PathOutsideRoot(_))));
        assert!(matches!(fs.read_text(&root, "/etc/hosts", None).await, Err(HostFsError::PathOutsideRoot(_))));
        assert!(matches!(fs.read_text(&root, "bad\0path", None).await, Err(HostFsError::InvalidPath(_))));
        assert!(matches!(fs.write_text_cas(&root, "../evil.txt", "pwn", None).await, Err(HostFsError::PathOutsideRoot(_))));
        #[cfg(unix)]
        {
            assert!(matches!(fs.read_text(&root, "link_file.txt", None).await, Err(HostFsError::PathOutsideRoot(_))));
            assert!(matches!(fs.list(&root, "link_dir").await, Err(HostFsError::PathOutsideRoot(_))));
            assert!(matches!(fs.write_text_cas(&root, "link_file.txt", "pwn", None).await, Err(HostFsError::PathOutsideRoot(_))));
            assert!(matches!(fs.write_text_cas(&root, "link_dir/new.txt", "pwn", None).await, Err(HostFsError::PathOutsideRoot(_))));
            assert_eq!(std::fs::read_to_string(&secret).unwrap(), "top-secret");
            assert!(!outside.join("new.txt").exists());
        }
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[tokio::test]
    async fn binary_size_limits_images_catalog_and_remote_stub() {
        let root = temp_dir("media-cat");
        std::fs::write(root.join(".gitignore"), "ignored.log\ntarget/\n.workspaces/\n").unwrap();
        std::fs::write(root.join("bin.dat"), b"\x00\x01hello").unwrap();
        std::fs::write(root.join("big.txt"), "a".repeat(200)).unwrap();
        std::fs::write(
            root.join("logo.png"),
            b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x02\x00\x00\x00",
        )
        .unwrap();
        std::fs::write(root.join("icon.svg"), b"<svg></svg>").unwrap();
        std::fs::write(root.join("ignored.log"), "skip").unwrap();
        std::fs::create_dir_all(root.join("target")).unwrap();
        std::fs::write(root.join("target/bin"), "skip").unwrap();
        std::fs::create_dir_all(root.join(".jj")).unwrap();
        std::fs::write(root.join(".jj/internal"), "skip").unwrap();
        std::fs::create_dir_all(root.join(".workspaces/a")).unwrap();
        std::fs::write(root.join(".workspaces/a/.gitignore"), "ws.tmp\n").unwrap();
        std::fs::write(root.join(".workspaces/a/notes.md"), "ws a").unwrap();
        std::fs::write(root.join(".workspaces/a/ws.tmp"), "skip").unwrap();

        let fs = LocalHostFs;
        assert!(matches!(fs.read_text(&root, "bin.dat", None).await, Err(HostFsError::BinaryFile(_))));
        assert!(matches!(fs.read_text(&root, "big.txt", Some(64)).await, Err(HostFsError::FileTooLarge { size: 200, max_bytes: 64 })));
        assert_eq!(fs.read_image(&root, "logo.png", None).await.unwrap().mime, "image/png");
        assert_eq!(fs.read_image(&root, "icon.svg", None).await.unwrap().mime, "image/svg+xml");
        assert!(matches!(fs.read_image(&root, "big.txt", None).await, Err(HostFsError::UnsupportedImageFormat(_))));
        assert!(matches!(fs.read_image(&root, "logo.png", Some(4)).await, Err(HostFsError::FileTooLarge { .. })));

        let cat = fs.catalog(&root, None).await.unwrap();
        let paths: Vec<&str> = cat.entries.iter().map(|e| e.rel_path.as_str()).collect();
        assert!(paths.contains(&".workspaces/a/notes.md"));
        assert!(!paths.contains(&"ignored.log") && !paths.contains(&"target/bin") && !paths.contains(&".jj/internal") && !paths.contains(&".workspaces/a/ws.tmp"));
        assert_eq!(cat.entries.iter().find(|e| e.rel_path == ".workspaces/a/notes.md").unwrap().workspace.as_deref(), Some("a"));

        let remote = host_fs_for_host("ssh:mac-mini");
        assert!(matches!(remote.list(Path::new("/srv"), "").await, Err(HostFsError::UnsupportedRemote(ref h)) if h == "ssh:mac-mini"));
        assert!(matches!(remote.read_text(Path::new("/srv"), "a.txt", None).await, Err(HostFsError::UnsupportedRemote(_))));
        assert!(matches!(remote.write_text_cas(Path::new("/srv"), "a.txt", "x", None).await, Err(HostFsError::UnsupportedRemote(_))));
        assert!(matches!(remote.read_image(Path::new("/srv"), "a.png", None).await, Err(HostFsError::UnsupportedRemote(_))));
        assert!(matches!(remote.catalog(Path::new("/srv"), None).await, Err(HostFsError::UnsupportedRemote(_))));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn concurrent_write_cas_serializes_updates_and_creates() {
        let root = temp_dir("cas-race");
        std::fs::write(root.join("shared.txt"), "v0\n").unwrap();
        let initial_hash = sha256_hex(b"v0\n");

        // Concurrent updates with the same expected_sha256: exactly one succeeds, one gets FileConflict.
        let barrier = Arc::new(tokio::sync::Barrier::new(2));
        let (r1, b1, h1) = (root.clone(), Arc::clone(&barrier), initial_hash.clone());
        let (r2, b2, h2) = (root.clone(), Arc::clone(&barrier), initial_hash);
        let t1 = tokio::spawn(async move {
            b1.wait().await;
            LocalHostFs.write_text_cas(&r1, "shared.txt", "winner-a\n", Some(&h1)).await
        });
        let t2 = tokio::spawn(async move {
            b2.wait().await;
            LocalHostFs.write_text_cas(&r2, "shared.txt", "winner-b\n", Some(&h2)).await
        });
        let (res1, res2) = tokio::join!(t1, t2);
        let results = [res1.unwrap(), res2.unwrap()];
        let ok_res: Vec<_> = results.iter().filter_map(|r| r.as_ref().ok()).collect();
        let conflict_res: Vec<_> = results
            .iter()
            .filter_map(|r| match r {
                Err(HostFsError::FileConflict { current_hash: Some(h) }) => Some(h.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(ok_res.len(), 1, "expected exactly one Ok, got {results:?}");
        assert_eq!(conflict_res.len(), 1, "expected exactly one FileConflict, got {results:?}");
        assert_eq!(conflict_res[0], ok_res[0].sha256);
        let final_content = std::fs::read_to_string(root.join("shared.txt")).unwrap();
        assert_eq!(sha256_hex(final_content.as_bytes()), ok_res[0].sha256);

        // Concurrent creates (expected_sha256: None): exactly one succeeds, one gets FileConflict.
        let barrier = Arc::new(tokio::sync::Barrier::new(2));
        let (r1, b1) = (root.clone(), Arc::clone(&barrier));
        let (r2, b2) = (root.clone(), Arc::clone(&barrier));
        let c1 = tokio::spawn(async move {
            b1.wait().await;
            LocalHostFs.write_text_cas(&r1, "created.txt", "create-a\n", None).await
        });
        let c2 = tokio::spawn(async move {
            b2.wait().await;
            LocalHostFs.write_text_cas(&r2, "created.txt", "create-b\n", None).await
        });
        let (cres1, cres2) = tokio::join!(c1, c2);
        let cresults = [cres1.unwrap(), cres2.unwrap()];
        let cok: Vec<_> = cresults.iter().filter_map(|r| r.as_ref().ok()).collect();
        let cconflict: Vec<_> = cresults
            .iter()
            .filter_map(|r| match r {
                Err(HostFsError::FileConflict { current_hash: Some(h) }) => Some(h.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(cok.len(), 1, "expected exactly one Ok on create, got {cresults:?}");
        assert_eq!(cconflict.len(), 1, "expected exactly one FileConflict on create, got {cresults:?}");
        assert_eq!(cconflict[0], cok[0].sha256);
        let created_content = std::fs::read_to_string(root.join("created.txt")).unwrap();
        assert_eq!(sha256_hex(created_content.as_bytes()), cok[0].sha256);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn write_text_cas_preserves_unix_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let root = temp_dir("perms");
        let secret_path = root.join("secret.sh");
        let exec_path = root.join("run.sh");
        std::fs::write(&secret_path, "#!/bin/sh\necho secret\n").unwrap();
        std::fs::write(&exec_path, "#!/bin/sh\necho run\n").unwrap();
        std::fs::set_permissions(&secret_path, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::set_permissions(&exec_path, std::fs::Permissions::from_mode(0o755)).unwrap();

        let fs = LocalHostFs;
        let secret_read = fs.read_text(&root, "secret.sh", None).await.unwrap();
        fs.write_text_cas(&root, "secret.sh", "#!/bin/sh\necho updated\n", Some(&secret_read.sha256))
            .await
            .unwrap();
        let secret_mode = std::fs::metadata(&secret_path).unwrap().permissions().mode() & 0o7777;
        assert_eq!(secret_mode, 0o700);

        let exec_read = fs.read_text(&root, "run.sh", None).await.unwrap();
        fs.write_text_cas(&root, "run.sh", "#!/bin/sh\necho updated-run\n", Some(&exec_read.sha256))
            .await
            .unwrap();
        let exec_mode = std::fs::metadata(&exec_path).unwrap().permissions().mode() & 0o7777;
        assert_eq!(exec_mode, 0o755);

        fs.write_text_cas(&root, "brand-new.txt", "private\n", None).await.unwrap();
        let new_mode = std::fs::metadata(root.join("brand-new.txt")).unwrap().permissions().mode() & 0o7777;
        assert_eq!(new_mode, 0o600);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn write_text_cas_follows_in_root_symlink_without_replacing_it() {
        use std::os::unix::fs::PermissionsExt;

        let (root, outside) = (temp_dir("symlink-root"), temp_dir("symlink-out"));
        let real_path = root.join("real.txt");
        let alias_path = root.join("alias.txt");
        std::fs::write(&real_path, "original\n").unwrap();
        std::fs::set_permissions(&real_path, std::fs::Permissions::from_mode(0o750)).unwrap();
        std::os::unix::fs::symlink(&real_path, &alias_path).unwrap();
        std::os::unix::fs::symlink(outside.join("nonexistent.txt"), root.join("dangling.txt")).unwrap();

        let fs = LocalHostFs;
        let read = fs.read_text(&root, "alias.txt", None).await.unwrap();
        assert_eq!(read.content, "original\n");

        let written = fs
            .write_text_cas(&root, "alias.txt", "updated\n", Some(&read.sha256))
            .await
            .unwrap();
        assert!(std::fs::symlink_metadata(&alias_path).unwrap().file_type().is_symlink());
        assert_eq!(std::fs::read_to_string(&real_path).unwrap(), "updated\n");
        assert_eq!(written.sha256, sha256_hex(b"updated\n"));
        let real_mode = std::fs::metadata(&real_path).unwrap().permissions().mode() & 0o7777;
        assert_eq!(real_mode, 0o750);

        assert!(matches!(
            fs.write_text_cas(&root, "dangling.txt", "nope", None).await,
            Err(HostFsError::PathOutsideRoot(_))
        ));

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn concurrent_write_cas_serializes_case_insensitive_aliases() {
        let root = temp_dir("cas-case-alias");
        std::fs::write(root.join("Note.txt"), "probe\n").unwrap();
        let case_insensitive = root.join("note.txt").exists();

        if case_insensitive {
            for i in 0..10 {
                let seed = format!("seed-{i}\n");
                std::fs::write(root.join("Note.txt"), &seed).unwrap();
                let initial_hash = sha256_hex(seed.as_bytes());
                let barrier = Arc::new(tokio::sync::Barrier::new(2));
                let (r1, b1, h1) = (root.clone(), Arc::clone(&barrier), initial_hash.clone());
                let (r2, b2, h2) = (root.clone(), Arc::clone(&barrier), initial_hash);
                let t1 = tokio::spawn(async move {
                    b1.wait().await;
                    LocalHostFs
                        .write_text_cas(&r1, "Note.txt", &format!("upper-{i}\n"), Some(&h1))
                        .await
                });
                let t2 = tokio::spawn(async move {
                    b2.wait().await;
                    LocalHostFs
                        .write_text_cas(&r2, "note.txt", &format!("lower-{i}\n"), Some(&h2))
                        .await
                });
                let (res1, res2) = tokio::join!(t1, t2);
                let results = [res1.unwrap(), res2.unwrap()];
                let ok_res: Vec<_> = results.iter().filter_map(|r| r.as_ref().ok()).collect();
                let conflict_res: Vec<_> = results
                    .iter()
                    .filter_map(|r| match r {
                        Err(HostFsError::FileConflict { current_hash: Some(h) }) => Some(h.as_str()),
                        _ => None,
                    })
                    .collect();
                assert_eq!(ok_res.len(), 1, "iter {i}: expected exactly one Ok, got {results:?}");
                assert_eq!(conflict_res.len(), 1, "iter {i}: expected exactly one FileConflict, got {results:?}");
                assert_eq!(conflict_res[0], ok_res[0].sha256);
                let final_content = std::fs::read_to_string(root.join("Note.txt")).unwrap();
                assert_eq!(sha256_hex(final_content.as_bytes()), ok_res[0].sha256);
            }

            // Competing creates on case-insensitive aliases must also serialize.
            let barrier = Arc::new(tokio::sync::Barrier::new(2));
            let (r1, b1) = (root.clone(), Arc::clone(&barrier));
            let (r2, b2) = (root.clone(), Arc::clone(&barrier));
            let c1 = tokio::spawn(async move {
                b1.wait().await;
                LocalHostFs.write_text_cas(&r1, "Fresh.txt", "upper-create\n", None).await
            });
            let c2 = tokio::spawn(async move {
                b2.wait().await;
                LocalHostFs.write_text_cas(&r2, "fresh.txt", "lower-create\n", None).await
            });
            let (cres1, cres2) = tokio::join!(c1, c2);
            let cresults = [cres1.unwrap(), cres2.unwrap()];
            let cok: Vec<_> = cresults.iter().filter_map(|r| r.as_ref().ok()).collect();
            let cconflict: Vec<_> = cresults
                .iter()
                .filter_map(|r| match r {
                    Err(HostFsError::FileConflict { current_hash: Some(h) }) => Some(h.as_str()),
                    _ => None,
                })
                .collect();
            assert_eq!(cok.len(), 1, "expected exactly one Ok on alias create, got {cresults:?}");
            assert_eq!(cconflict.len(), 1, "expected exactly one FileConflict on alias create, got {cresults:?}");
            assert_eq!(cconflict[0], cok[0].sha256);
        } else {
            // Case-sensitive filesystem: `Note.txt` and `note.txt` are distinct files.
            let created = LocalHostFs.write_text_cas(&root, "note.txt", "distinct\n", None).await.unwrap();
            assert_eq!(created.sha256, sha256_hex(b"distinct\n"));
            assert_eq!(std::fs::read_to_string(root.join("Note.txt")).unwrap(), "probe\n");
            assert_eq!(std::fs::read_to_string(root.join("note.txt")).unwrap(), "distinct\n");
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn commit_exclusive_create_unsupported_hard_link_does_not_clobber() {
        let root = temp_dir("create-fallback");
        let target = root.join("competing.txt");
        let tmp_path = root.join(".pt-tmp-test");
        std::fs::write(&target, "existing-winner\n").unwrap();
        std::fs::write(&tmp_path, "attempted-clobber\n").unwrap();

        let err = commit_exclusive_create(&tmp_path, &target, b"attempted-clobber\n", |_, _| {
            Err(std::io::Error::from(std::io::ErrorKind::Unsupported))
        })
        .unwrap_err();
        let expected_hash = sha256_hex(b"existing-winner\n");
        assert!(
            matches!(err, HostFsError::FileConflict { current_hash: Some(ref h) } if h == &expected_hash),
            "expected FileConflict with competing hash, got {err:?}"
        );
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "existing-winner\n");
        assert!(!tmp_path.exists());

        // When target does not exist, Unsupported fallback creates it cleanly without clobbering.
        let fresh = root.join("fresh.txt");
        let tmp_fresh = root.join(".pt-tmp-fresh");
        std::fs::write(&tmp_fresh, "fresh-data\n").unwrap();
        commit_exclusive_create(&tmp_fresh, &fresh, b"fresh-data\n", |_, _| {
            Err(std::io::Error::from(std::io::ErrorKind::Unsupported))
        })
        .unwrap();
        assert_eq!(std::fs::read_to_string(&fresh).unwrap(), "fresh-data\n");
        assert!(!tmp_fresh.exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&fresh).unwrap().permissions().mode() & 0o7777;
            assert_eq!(mode, 0o600);
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn write_text_cas_rejects_vcs_metadata_paths() {
        let root = temp_dir("vcs-guard");
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::create_dir_all(root.join(".jj")).unwrap();
        std::fs::create_dir_all(root.join(".workspaces/a/.jj")).unwrap();
        std::fs::write(root.join(".git/config"), "[core]\n").unwrap();
        let fs = LocalHostFs;
        for bad in [".git", ".git/config", ".jj", ".jj/state", ".workspaces/a/.jj/op"] {
            assert!(matches!(fs.write_text_cas(&root, bad, "pwn", None).await, Err(HostFsError::PathOutsideRoot(_))));
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.join(".git/config"), root.join("sneaky.txt")).unwrap();
            assert!(matches!(fs.write_text_cas(&root, "sneaky.txt", "pwn", None).await, Err(HostFsError::PathOutsideRoot(_))));
        }
        assert_eq!(std::fs::read_to_string(root.join(".git/config")).unwrap(), "[core]\n");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn read_image_validates_magic_bytes_and_dimensions() {
        let root = temp_dir("img-magic");
        let fs = LocalHostFs;

        // Valid minimal images for all supported formats.
        let mut png = Vec::new();
        png.extend_from_slice(b"\x89PNG\r\n\x1a\n");
        png.extend_from_slice(&13u32.to_be_bytes());
        png.extend_from_slice(b"IHDR");
        png.extend_from_slice(&4u32.to_be_bytes());
        png.extend_from_slice(&4u32.to_be_bytes());
        png.extend_from_slice(&[8, 2, 0, 0, 0]);
        std::fs::write(root.join("ok.png"), &png).unwrap();

        let jpeg = [
            0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x0B, 0x08, 0x00, 0x02, 0x00, 0x03, 0x01, 0x01, 0x11,
            0x00, 0xFF, 0xD9,
        ];
        std::fs::write(root.join("ok.jpg"), jpeg).unwrap();

        let gif = b"GIF89a\x02\x00\x02\x00\x00\x00\x00;";
        std::fs::write(root.join("ok.gif"), gif).unwrap();

        let mut webp_vp8l = Vec::new();
        webp_vp8l.extend_from_slice(b"RIFF\x14\x00\x00\x00WEBPVP8L\x05\x00\x00\x00\x2f\x00\x00\x00\x00");
        std::fs::write(root.join("ok.webp"), &webp_vp8l).unwrap();

        let mut bmp = vec![0u8; 26];
        bmp[0..2].copy_from_slice(b"BM");
        bmp[14..18].copy_from_slice(&40u32.to_le_bytes());
        bmp[18..22].copy_from_slice(&16i32.to_le_bytes());
        bmp[22..26].copy_from_slice(&16i32.to_le_bytes());
        std::fs::write(root.join("ok.bmp"), &bmp).unwrap();

        let mut ico = vec![0u8; 22];
        ico[0..4].copy_from_slice(&[0x00, 0x00, 0x01, 0x00]);
        ico[4..6].copy_from_slice(&1u16.to_le_bytes());
        std::fs::write(root.join("ok.ico"), &ico).unwrap();

        std::fs::write(root.join("ok.svg"), b"<?xml version=\"1.0\"?>\n<!-- icon --><svg xmlns=\"http://www.w3.org/2000/svg\"/>").unwrap();

        assert_eq!(fs.read_image(&root, "ok.png", None).await.unwrap().mime, "image/png");
        assert_eq!(fs.read_image(&root, "ok.jpg", None).await.unwrap().mime, "image/jpeg");
        assert_eq!(fs.read_image(&root, "ok.gif", None).await.unwrap().mime, "image/gif");
        assert_eq!(fs.read_image(&root, "ok.webp", None).await.unwrap().mime, "image/webp");
        assert_eq!(fs.read_image(&root, "ok.bmp", None).await.unwrap().mime, "image/bmp");
        assert_eq!(fs.read_image(&root, "ok.ico", None).await.unwrap().mime, "image/x-icon");
        assert_eq!(fs.read_image(&root, "ok.svg", None).await.unwrap().mime, "image/svg+xml");

        // Mismatched / corrupt payloads are rejected.
        std::fs::write(root.join("text-as.png"), b"not a png file at all").unwrap();
        std::fs::write(root.join("trunc.png"), b"\x89PNG\r\n\x1a\nfake").unwrap();
        std::fs::write(root.join("png-as.jpg"), &png).unwrap();
        std::fs::write(root.join("trunc-3b.jpg"), [0xFF, 0xD8, 0xFF]).unwrap();
        std::fs::write(root.join("trunc-no-sof.jpg"), [0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x02]).unwrap();
        std::fs::write(
            root.join("sof-missing-nf.jpg"),
            [0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x07, 0x08, 0x00, 0x01, 0x00, 0x01],
        )
        .unwrap();
        std::fs::write(
            root.join("sof-zero-nf.jpg"),
            [0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x08, 0x08, 0x00, 0x01, 0x00, 0x01, 0x00],
        )
        .unwrap();
        std::fs::write(
            root.join("sof-trunc-comp.jpg"),
            [0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x0B, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01],
        )
        .unwrap();
        std::fs::write(
            root.join("sof-short-seglen.jpg"),
            [0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x0A, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11],
        )
        .unwrap();
        std::fs::write(
            root.join("unprefixed-sof.jpg"),
            [
                0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x02, 0xC0, 0x00, 0x0B, 0x08, 0x00, 0x01, 0x00,
                0x01, 0x01, 0x01, 0x11, 0x00,
            ],
        )
        .unwrap();
        std::fs::write(root.join("bad.gif"), b"GIF00a\x01\x00\x01\x00").unwrap();
        std::fs::write(root.join("bad.webp"), b"RIFF\x10\x00\x00\x00WEBPNOPE\x00\x00\x00\x00").unwrap();
        std::fs::write(root.join("html-as.svg"), b"<html><body>nope</body></html>").unwrap();

        for bad in [
            "text-as.png",
            "trunc.png",
            "png-as.jpg",
            "trunc-3b.jpg",
            "trunc-no-sof.jpg",
            "sof-missing-nf.jpg",
            "sof-zero-nf.jpg",
            "sof-trunc-comp.jpg",
            "sof-short-seglen.jpg",
            "unprefixed-sof.jpg",
            "bad.gif",
            "bad.webp",
            "html-as.svg",
        ] {
            assert!(
                matches!(fs.read_image(&root, bad, None).await, Err(HostFsError::UnsupportedImageFormat(_))),
                "expected {bad} to be rejected"
            );
        }

        // Oversized dimensions (> 16384) are rejected.
        let mut huge_png = png.clone();
        huge_png[16..20].copy_from_slice(&20_000u32.to_be_bytes());
        std::fs::write(root.join("huge.png"), &huge_png).unwrap();
        assert!(matches!(
            fs.read_image(&root, "huge.png", None).await,
            Err(HostFsError::UnsupportedImageFormat(_))
        ));

        let huge_gif = [
            b'G', b'I', b'F', b'8', b'9', b'a', 0x01, 0x50, // width = 20481
            0x01, 0x00,
        ];
        std::fs::write(root.join("huge.gif"), huge_gif).unwrap();
        assert!(matches!(
            fs.read_image(&root, "huge.gif", None).await,
            Err(HostFsError::UnsupportedImageFormat(_))
        ));

        // Multi-byte UTF-8 inputs where byte offsets 4 and 9 fall inside a char must not panic.
        for (name, payload) in [
            ("utf8-offset4.svg", b"abc\xc3\xa9".as_slice()),
            ("utf8-offset9.svg", b"abcdefgh\xc3\xa9".as_slice()),
            ("utf8-multi.svg", b"\xc3\xa9\xc3\xa9\xc3\xa9".as_slice()),
        ] {
            std::fs::write(root.join(name), payload).unwrap();
            assert!(
                matches!(
                    fs.read_image(&root, name, None).await,
                    Err(HostFsError::UnsupportedImageFormat(_))
                ),
                "expected {name} to return UnsupportedImageFormat without panicking"
            );
        }

        // SVG dimensions: <= 16384px allowed, > 16384px rejected across width, height, viewBox,
        // absolute CSS/SVG units, and XML character references.
        for (name, payload) in [
            (
                "svg-max-ok.svg",
                b"<svg width=\"16384\" height=\"16384\" viewBox=\"0 0 16384 16384\"/>".as_slice(),
            ),
            ("svg-10in-ok.svg", b"<svg width=\"10in\" height=\"10in\"/>".as_slice()),
            ("svg-16384px-ok.svg", b"<svg width=\"16384px\" height=\"100px\"/>".as_slice()),
            ("svg-100pct-ok.svg", b"<svg width=\"100%\" height=\"100%\"/>".as_slice()),
            (
                "svg-inferred-w-ok.svg",
                b"<svg height=\"100\" viewBox=\"0 0 100 1\"/>".as_slice(),
            ),
        ] {
            std::fs::write(root.join(name), payload).unwrap();
            assert_eq!(
                fs.read_image(&root, name, None).await.unwrap().mime,
                "image/svg+xml",
                "expected {name} to be accepted"
            );
        }

        for (name, payload) in [
            ("svg-huge-w.svg", b"<svg width=\"16385\" height=\"100\"/>".as_slice()),
            ("svg-huge-h.svg", b"<svg width=\"100\" height=\"16385\"/>".as_slice()),
            ("svg-huge-vb-w.svg", b"<svg viewBox=\"0 0 16385 100\"/>".as_slice()),
            ("svg-huge-vb-h.svg", b"<svg viewBox=\"0 0 100 16385\"/>".as_slice()),
            ("svg-200in.svg", b"<svg width=\"200in\" height=\"100\"/>".as_slice()),
            ("svg-dec-entity.svg", b"<svg width=\"1638&#53;\" height=\"100\"/>".as_slice()),
            ("svg-hex-entity.svg", b"<svg width=\"1638&#x35;\" height=\"100\"/>".as_slice()),
            ("svg-bad-entity.svg", b"<svg width=\"100&bogus;\" height=\"100\"/>".as_slice()),
            ("svg-bad-unit.svg", b"<svg width=\"10em\" height=\"100\"/>".as_slice()),
            ("svg-huge-pct.svg", b"<svg width=\"200%\" height=\"100\"/>".as_slice()),
            (
                "svg-inferred-w-huge.svg",
                b"<svg height=\"100\" viewBox=\"0 0 1000 1\"/>".as_slice(),
            ),
            (
                "svg-inferred-h-huge.svg",
                b"<svg width=\"100\" viewBox=\"0 0 1 1000\"/>".as_slice(),
            ),
            (
                "svg-viewbox-case-bypass.svg",
                b"<svg height=\"100\" viewBox=\"0 0 1000 1\" viewbox=\"0 0 1 1\"/>".as_slice(),
            ),
            (
                "svg-dup-viewbox.svg",
                b"<svg height=\"100\" viewBox=\"0 0 1000 1\" viewBox=\"0 0 1 1\"/>".as_slice(),
            ),
        ] {
            std::fs::write(root.join(name), payload).unwrap();
            assert!(
                matches!(
                    fs.read_image(&root, name, None).await,
                    Err(HostFsError::UnsupportedImageFormat(_))
                ),
                "expected {name} to be rejected for exceeding MAX_IMAGE_DIMENSION or invalid SVG length"
            );
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn write_text_cas_detects_intervening_external_edit_before_rename() {
        let root = temp_dir("cas-external-edit");
        let file = root.join("note.txt");
        std::fs::write(&file, "initial").unwrap();
        let initial_sha = sha256_hex(b"initial");

        let err = local_write_text_cas_with_hook(
            &root,
            "note.txt",
            "our stale write",
            Some(&initial_sha),
            |target| {
                std::fs::write(target, "external edit").unwrap();
            },
        )
        .expect_err("intervening external edit must cause FileConflict");

        match err {
            HostFsError::FileConflict { current_hash } => {
                assert_eq!(current_hash.as_deref(), Some(sha256_hex(b"external edit").as_str()));
            }
            other => panic!("expected FileConflict, got {other:?}"),
        }
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            "external edit",
            "external edit must survive intact"
        );
        let leftovers: Vec<_> = std::fs::read_dir(&root)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with(".pt-tmp-"))
            .collect();
        assert!(leftovers.is_empty(), "temp file must be cleaned up on conflict");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn write_text_cas_detects_intervening_deletion_and_replacement_before_rename() {
        let root = temp_dir("cas-external-delete-replace");
        let file = root.join("note.txt");
        std::fs::write(&file, "initial").unwrap();
        let initial_sha = sha256_hex(b"initial");

        // Intervening deletion
        let del_err = local_write_text_cas_with_hook(
            &root,
            "note.txt",
            "resurrected",
            Some(&initial_sha),
            |target| {
                std::fs::remove_file(target).unwrap();
            },
        )
        .expect_err("intervening deletion must cause FileConflict");
        assert!(matches!(del_err, HostFsError::FileConflict { current_hash: None }));
        assert!(!file.exists(), "deleted target must not be resurrected");

        // Intervening replacement (new inode with same content on Unix)
        #[cfg(unix)]
        {
            std::fs::write(&file, "initial").unwrap();
            let rep_err = local_write_text_cas_with_hook(
                &root,
                "note.txt",
                "overwrite",
                Some(&initial_sha),
                |target| {
                    let replacement = target.parent().unwrap().join("replacement.tmp");
                    std::fs::write(&replacement, "initial").unwrap();
                    std::fs::rename(&replacement, target).unwrap();
                },
            )
            .expect_err("intervening inode replacement must cause FileConflict");
            assert!(matches!(rep_err, HostFsError::FileConflict { current_hash: Some(_) }));
            assert_eq!(std::fs::read_to_string(&file).unwrap(), "initial");
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn write_text_cas_rejects_nonregular_target_and_oversized_file() {
        let root = temp_dir("cas-nonregular-oversized");

        // Oversized existing file must be rejected with FileTooLarge without unbounded read.
        let big = root.join("huge.txt");
        let big_file = std::fs::File::create(&big).unwrap();
        big_file
            .set_len((DEFAULT_MAX_TEXT_BYTES + 1) as u64)
            .unwrap();
        drop(big_file);
        let err = local_write_text_cas(&root, "huge.txt", "small", Some("deadbeef"))
            .expect_err("oversized target must fail cleanly");
        assert!(
            matches!(
                err,
                HostFsError::FileTooLarge {
                    size,
                    max_bytes
                } if size == (DEFAULT_MAX_TEXT_BYTES + 1) as u64
                    && max_bytes == DEFAULT_MAX_TEXT_BYTES as u64
            ),
            "expected FileTooLarge, got {err:?}"
        );

        // Nonregular target (FIFO) must be rejected immediately with NotAFile without blocking.
        #[cfg(unix)]
        {
            let fifo = root.join("pipe.fifo");
            let status = std::process::Command::new("mkfifo")
                .arg(&fifo)
                .status()
                .expect("run mkfifo");
            assert!(status.success(), "mkfifo should succeed");
            let fifo_err = local_write_text_cas(&root, "pipe.fifo", "hello", Some("deadbeef"))
                .expect_err("FIFO target must be rejected");
            assert!(
                matches!(fifo_err, HostFsError::NotAFile(_)),
                "expected NotAFile for FIFO, got {fifo_err:?}"
            );
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn write_text_cas_rejects_oversized_replacement_content() {
        let root = temp_dir("cas-oversized-replacement");
        let oversized = "a".repeat(DEFAULT_MAX_TEXT_BYTES + 1);

        // Creating a new file with oversized content must fail with FileTooLarge.
        let create_err = local_write_text_cas(&root, "new.txt", &oversized, None)
            .expect_err("oversized new file must fail cleanly");
        assert!(
            matches!(
                create_err,
                HostFsError::FileTooLarge { size, max_bytes }
                    if size == (DEFAULT_MAX_TEXT_BYTES + 1) as u64
                        && max_bytes == DEFAULT_MAX_TEXT_BYTES as u64
            ),
            "expected FileTooLarge, got {create_err:?}"
        );
        assert!(!root.join("new.txt").exists());

        // Updating an existing file with oversized content must fail with FileTooLarge and keep original.
        let existing = root.join("existing.txt");
        std::fs::write(&existing, "small").unwrap();
        let sha = sha256_hex(b"small");
        let update_err = local_write_text_cas(&root, "existing.txt", &oversized, Some(&sha))
            .expect_err("oversized update must fail cleanly");
        assert!(
            matches!(
                update_err,
                HostFsError::FileTooLarge { size, max_bytes }
                    if size == (DEFAULT_MAX_TEXT_BYTES + 1) as u64
                        && max_bytes == DEFAULT_MAX_TEXT_BYTES as u64
            ),
            "expected FileTooLarge, got {update_err:?}"
        );
        assert_eq!(std::fs::read_to_string(&existing).unwrap(), "small");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn write_text_cas_exclusive_create_revalidates_parent_before_link() {
        let root = temp_dir("cas-create-parent-swap");
        let outside = temp_dir("cas-create-outside");
        let sub = root.join("sub");
        std::fs::create_dir(&sub).unwrap();

        let root_clone = root.clone();
        let sub_clone = sub.clone();
        let outside_clone = outside.clone();
        let err = local_write_text_cas_with_hook(
            &root,
            "sub/new.txt",
            "secret",
            None,
            move |_target| {
                // Swap `sub` with a symlink pointing outside `root`.
                let backup = root_clone.join("sub-moved");
                std::fs::rename(&sub_clone, &backup).unwrap();
                std::os::unix::fs::symlink(&outside_clone, &sub_clone).unwrap();
            },
        )
        .expect_err("swapped parent symlink outside root must be rejected");
        assert!(
            matches!(err, HostFsError::PathOutsideRoot(_)),
            "expected PathOutsideRoot, got {err:?}"
        );
        assert!(
            !outside.join("new.txt").exists(),
            "file must not be created outside project root"
        );

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&outside);
    }
}

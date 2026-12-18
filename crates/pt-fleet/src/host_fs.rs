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

fn read_bounded(path: &Path, max_bytes: usize) -> Result<Vec<u8>, HostFsError> {
    let meta = std::fs::metadata(path)?;
    if !meta.is_file() {
        return Err(HostFsError::NotAFile(path.display().to_string()));
    }
    if meta.len() > max_bytes as u64 {
        return Err(HostFsError::FileTooLarge { size: meta.len(), max_bytes: max_bytes as u64 });
    }
    let mut buf = Vec::with_capacity((meta.len() as usize).min(max_bytes));
    std::fs::File::open(path)?.take(max_bytes as u64 + 1).read_to_end(&mut buf)?;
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

fn local_read_text(root: &Path, rel_path: &str, max_bytes: Option<usize>) -> Result<FsReadResponse, HostFsError> {
    let canon_root = canonicalize_root(root)?;
    let clean_rel = parse_rel_path(rel_path, false)?;
    let canon_target = resolve_existing(&canon_root, &clean_rel)?;
    let bytes = read_bounded(&canon_target, max_bytes.unwrap_or(DEFAULT_MAX_TEXT_BYTES))?;
    let rel_str = rel_to_slash(&clean_rel);
    if bytes.contains(&0) {
        return Err(HostFsError::BinaryFile(rel_str));
    }
    let (sha256, size) = (sha256_hex(&bytes), bytes.len() as u64);
    let content = String::from_utf8(bytes).map_err(|_| HostFsError::BinaryFile(rel_str.clone()))?;
    Ok(FsReadResponse { rel_path: rel_str, content, sha256, size, truncated: false })
}

fn local_read_image(root: &Path, rel_path: &str, max_bytes: Option<usize>) -> Result<FsReadImageResponse, HostFsError> {
    let canon_root = canonicalize_root(root)?;
    let clean_rel = parse_rel_path(rel_path, false)?;
    let canon_target = resolve_existing(&canon_root, &clean_rel)?;
    let rel_str = rel_to_slash(&clean_rel);
    let mime = match canon_target.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).as_deref() {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        _ => return Err(HostFsError::UnsupportedImageFormat(rel_str)),
    };
    let bytes = read_bounded(&canon_target, max_bytes.unwrap_or(DEFAULT_MAX_IMAGE_BYTES))?;
    Ok(FsReadImageResponse {
        rel_path: rel_str,
        mime: mime.to_string(),
        data_base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
        sha256: sha256_hex(&bytes),
        size: bytes.len() as u64,
    })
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
            let current_hash = std::fs::read(target).ok().map(|b| sha256_hex(&b));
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
                    let current_hash = std::fs::read(target).ok().map(|b| sha256_hex(&b));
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

fn local_write_text_cas(root: &Path, rel_path: &str, content: &str, expected_sha256: Option<&str>) -> Result<FsWriteResponse, HostFsError> {
    let canon_root = canonicalize_root(root)?;
    let clean_rel = parse_rel_path(rel_path, false)?;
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

    let existing_perms = match std::fs::read(&target) {
        Ok(existing) => {
            let current_hash = sha256_hex(&existing);
            if expected_sha256 != Some(current_hash.as_str()) {
                return Err(HostFsError::FileConflict { current_hash: Some(current_hash) });
            }
            Some(std::fs::metadata(&target)?.permissions())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if expected_sha256.is_some() {
                return Err(HostFsError::FileConflict { current_hash: None });
            }
            None
        }
        Err(e) => return Err(HostFsError::Io(e)),
    };

    let parent = target.parent().ok_or_else(|| HostFsError::InvalidPath(rel_to_slash(&clean_rel)))?;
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
        if let Some(perms) = existing_perms.as_ref() {
            std::fs::set_permissions(&tmp_path, perms.clone())?;
        }
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(HostFsError::Io(err));
    }

    if existing_perms.is_some() {
        if let Err(err) = std::fs::rename(&tmp_path, &target) {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(HostFsError::Io(err));
        }
    } else {
        commit_exclusive_create(&tmp_path, &target, content.as_bytes(), |src, dst| {
            std::fs::hard_link(src, dst)
        })?;
    }

    Ok(FsWriteResponse {
        rel_path: rel_to_slash(&clean_rel),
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
        std::fs::write(root.join("logo.png"), b"\x89PNG\r\n\x1a\nfake").unwrap();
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
}

use axum::{
    http::{header, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use std::{
    fs,
    io::Read,
    path::{Component, Path, PathBuf},
    sync::Arc,
};

include!(concat!(env!("OUT_DIR"), "/embedded_dist.rs"));

const MAX_STATIC_ASSET_BYTES: u64 = 32 * 1024 * 1024;

pub fn has_embedded_dist() -> bool {
    !EMBEDDED_DIST.is_empty()
}

/// Safely percent-decodes a URL path segment sequence, rejecting NUL bytes and encoded path separators.
fn decode_url_path(raw: &str) -> Option<String> {
    let bytes = raw.trim_start_matches('/').as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            let val = ((hi << 4) | lo) as u8;
            if val == 0 || val == b'/' || val == b'\\' {
                return None;
            }
            out.push(val);
            i += 3;
        } else {
            if bytes[i] == 0 {
                return None;
            }
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn lookup_embedded(rel: &str) -> Option<&'static [u8]> {
    let decoded = decode_url_path(rel)?;
    EMBEDDED_DIST
        .binary_search_by_key(&decoded.as_str(), |(path, _)| *path)
        .ok()
        .map(|idx| EMBEDDED_DIST[idx].1)
}

fn embedded_response(rel: &str) -> Response {
    let Some(bytes) = lookup_embedded(rel) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let mime = mime_guess::from_path(rel).first_or_octet_stream();
    ([(header::CONTENT_TYPE, mime.as_ref().to_string())], bytes).into_response()
}

async fn embedded_mobile() -> Response {
    if lookup_embedded("mobile.html").is_some() {
        embedded_response("mobile.html")
    } else {
        embedded_response("index.html")
    }
}

async fn embedded_fallback(uri: Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    if path.is_empty() {
        return embedded_response("index.html");
    }
    embedded_response(path)
}

/// Pins and validates a non-symlinked static asset root directory.
pub fn pin_asset_root(root: &Path) -> Option<PathBuf> {
    let meta = fs::symlink_metadata(root).ok()?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return None;
    }
    root.canonicalize().ok()
}

fn parse_normal_segments(rel: &str) -> Option<Vec<String>> {
    let decoded = decode_url_path(rel)?;
    let mut segs = Vec::new();
    for comp in Path::new(&decoded).components() {
        match comp {
            Component::Normal(seg) => {
                let s = seg.to_str()?;
                if s.is_empty() || s.contains('\0') {
                    return None;
                }
                segs.push(s.to_string());
            }
            _ => return None,
        }
    }
    if segs.is_empty() {
        return None;
    }
    Some(segs)
}

/// Validates that `rel` refers to a regular non-symlink file inside `canon_root`.
pub fn resolve_confined_file(canon_root: &Path, rel: &str) -> Option<PathBuf> {
    let segs = parse_normal_segments(rel)?;
    let mut current = canon_root.to_path_buf();
    for seg in &segs {
        current.push(seg);
        let meta = fs::symlink_metadata(&current).ok()?;
        if meta.file_type().is_symlink() {
            return None;
        }
    }
    let meta = fs::symlink_metadata(&current).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    let canon = current.canonicalize().ok()?;
    if !canon.starts_with(canon_root) {
        return None;
    }
    Some(canon)
}

enum AssetReadError {
    NotFound,
    TooLarge,
}

#[cfg(unix)]
struct PinnedRoot {
    dir_fd: std::os::fd::OwnedFd,
}

#[cfg(unix)]
impl PinnedRoot {
    fn open(root: &Path) -> Option<Self> {
        use std::ffi::CString;
        use std::os::fd::FromRawFd;
        use std::os::unix::ffi::OsStrExt;

        let pinned = pin_asset_root(root)?;
        let c_path = CString::new(pinned.as_os_str().as_bytes()).ok()?;
        let fd = unsafe {
            libc::open(
                c_path.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            return None;
        }
        Some(Self {
            dir_fd: unsafe { std::os::fd::OwnedFd::from_raw_fd(fd) },
        })
    }

    /// Descriptor-relative traversal with `O_NOFOLLOW` on every intermediate directory and the target file.
    fn open_file(&self, rel: &str) -> Option<fs::File> {
        use std::ffi::CString;
        use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

        let segs = parse_normal_segments(rel)?;
        let mut current_fd: Option<OwnedFd> = None;

        for (idx, seg) in segs.iter().enumerate() {
            let parent_raw = current_fd
                .as_ref()
                .map_or_else(|| self.dir_fd.as_raw_fd(), |f| f.as_raw_fd());
            let c_seg = CString::new(seg.as_bytes()).ok()?;
            let is_last = idx + 1 == segs.len();
            let flags = if is_last {
                libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC
            } else {
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC
            };
            let next_raw = unsafe { libc::openat(parent_raw, c_seg.as_ptr(), flags) };
            if next_raw < 0 {
                return None;
            }
            let owned = unsafe { OwnedFd::from_raw_fd(next_raw) };
            if is_last {
                let file = fs::File::from(owned);
                let meta = file.metadata().ok()?;
                if !meta.is_file() {
                    return None;
                }
                return Some(file);
            }
            current_fd = Some(owned);
        }
        None
    }

    fn read_asset(&self, rel: &str) -> Result<(String, Vec<u8>), AssetReadError> {
        let file = self.open_file(rel).ok_or(AssetReadError::NotFound)?;
        let meta = file.metadata().map_err(|_| AssetReadError::NotFound)?;
        if meta.len() > MAX_STATIC_ASSET_BYTES {
            return Err(AssetReadError::TooLarge);
        }
        let mut bytes = Vec::with_capacity(meta.len().min(MAX_STATIC_ASSET_BYTES) as usize);
        file.take(MAX_STATIC_ASSET_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| AssetReadError::NotFound)?;
        if bytes.len() as u64 > MAX_STATIC_ASSET_BYTES {
            return Err(AssetReadError::TooLarge);
        }
        let mime = mime_guess::from_path(rel)
            .first_or_octet_stream()
            .as_ref()
            .to_string();
        Ok((mime, bytes))
    }
}

#[cfg(not(unix))]
struct PinnedRoot {
    canon_root: PathBuf,
}

#[cfg(not(unix))]
impl PinnedRoot {
    fn open(root: &Path) -> Option<Self> {
        Some(Self {
            canon_root: pin_asset_root(root)?,
        })
    }

    fn open_file(&self, rel: &str) -> Option<fs::File> {
        let path = resolve_confined_file(&self.canon_root, rel)?;
        fs::File::open(path).ok()
    }

    fn read_asset(&self, rel: &str) -> Result<(String, Vec<u8>), AssetReadError> {
        let file = self.open_file(rel).ok_or(AssetReadError::NotFound)?;
        let meta = file.metadata().map_err(|_| AssetReadError::NotFound)?;
        if meta.len() > MAX_STATIC_ASSET_BYTES {
            return Err(AssetReadError::TooLarge);
        }
        let mut bytes = Vec::with_capacity(meta.len().min(MAX_STATIC_ASSET_BYTES) as usize);
        file.take(MAX_STATIC_ASSET_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| AssetReadError::NotFound)?;
        if bytes.len() as u64 > MAX_STATIC_ASSET_BYTES {
            return Err(AssetReadError::TooLarge);
        }
        let mime = mime_guess::from_path(rel)
            .first_or_octet_stream()
            .as_ref()
            .to_string();
        Ok((mime, bytes))
    }
}

async fn disk_response(root: Arc<PinnedRoot>, rel: String) -> Response {
    match tokio::task::spawn_blocking(move || root.read_asset(&rel)).await {
        Ok(Ok((mime, bytes))) => ([(header::CONTENT_TYPE, mime)], bytes).into_response(),
        Ok(Err(AssetReadError::TooLarge)) => StatusCode::PAYLOAD_TOO_LARGE.into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

pub fn attach_static<S>(router: Router<S>, dist: Option<&Path>) -> Router<S>
where
    S: Clone + Send + Sync + 'static,
{
    if let Some(dir) = dist {
        let Some(pinned) = PinnedRoot::open(dir) else {
            return router
                .route("/mobile", get(|| async { StatusCode::NOT_FOUND }))
                .fallback(|| async { StatusCode::NOT_FOUND });
        };
        let root = Arc::new(pinned);
        let mobile_root = root.clone();
        let fallback_root = root;
        router
            .route(
                "/mobile",
                get(move || {
                    let root = mobile_root.clone();
                    async move {
                        let candidate = tokio::task::spawn_blocking({
                            let root = root.clone();
                            move || {
                                if root.open_file("mobile.html").is_some() {
                                    "mobile.html"
                                } else {
                                    "index.html"
                                }
                            }
                        })
                        .await
                        .unwrap_or("index.html");
                        disk_response(root, candidate.to_string()).await
                    }
                }),
            )
            .fallback(move |uri: Uri| {
                let root = fallback_root.clone();
                async move {
                    let path = uri.path().trim_start_matches('/');
                    let rel = if path.is_empty() {
                        "index.html".to_string()
                    } else {
                        path.to_string()
                    };
                    disk_response(root, rel).await
                }
            })
    } else {
        router
            .route("/mobile", get(embedded_mobile))
            .fallback(embedded_fallback)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn confined_file_rejects_traversal_encoded_separators_and_symlinks() {
        let tmp = tempfile::tempdir().unwrap();
        let dist = tmp.path().join("dist");
        fs::create_dir_all(dist.join("assets")).unwrap();
        fs::write(dist.join("index.html"), "ok").unwrap();
        fs::write(dist.join("assets/my file.js"), "console.log(1)").unwrap();
        let secret = tmp.path().join("secret.txt");
        fs::write(&secret, "top-secret").unwrap();

        let root = PinnedRoot::open(&dist).unwrap();
        assert!(root.read_asset("index.html").is_ok());
        assert!(root.read_asset("assets/my%20file.js").is_ok());
        assert!(root.read_asset("../secret.txt").is_err());
        assert!(root.read_asset("assets/%2e%2e/%2e%2e/secret.txt").is_err());
        assert!(root.read_asset("assets/..%2fsecret.txt").is_err());

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&secret, dist.join("leak.txt")).unwrap();
            assert!(root.read_asset("leak.txt").is_err());

            let outside_dir = tmp.path().join("outside");
            fs::create_dir_all(&outside_dir).unwrap();
            fs::write(outside_dir.join("x.js"), "x").unwrap();
            std::os::unix::fs::symlink(&outside_dir, dist.join("linked")).unwrap();
            assert!(root.read_asset("linked/x.js").is_err());

            let link_root = tmp.path().join("dist-link");
            std::os::unix::fs::symlink(&dist, &link_root).unwrap();
            assert!(PinnedRoot::open(&link_root).is_none());
        }
    }
}

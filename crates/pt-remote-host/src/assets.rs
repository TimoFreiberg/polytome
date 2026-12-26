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

/// Resolves `rel` strictly inside an already-pinned canonical `canon_root`, rejecting
/// `..`, absolute paths, encoded separators, and any symlink component.
pub fn resolve_confined_file(canon_root: &Path, rel: &str) -> Option<PathBuf> {
    let decoded = decode_url_path(rel)?;
    let rel_path = Path::new(&decoded);
    let mut current = canon_root.to_path_buf();
    let mut saw_component = false;
    for comp in rel_path.components() {
        match comp {
            Component::Normal(seg) => {
                saw_component = true;
                current.push(seg);
                let meta = fs::symlink_metadata(&current).ok()?;
                if meta.file_type().is_symlink() {
                    return None;
                }
            }
            _ => return None,
        }
    }
    if !saw_component {
        return None;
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

fn read_confined_file_nofollow(canon_root: &Path, rel: &str) -> Option<(String, Vec<u8>)> {
    let path = resolve_confined_file(canon_root, rel)?;
    let mut opts = fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    let mut file = opts.open(&path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() {
        return None;
    }
    let mut bytes = Vec::with_capacity(meta.len().min(32 * 1024 * 1024) as usize);
    file.read_to_end(&mut bytes).ok()?;
    let mime = mime_guess::from_path(&path)
        .first_or_octet_stream()
        .as_ref()
        .to_string();
    Some((mime, bytes))
}

async fn disk_response(canon_root: Arc<PathBuf>, rel: String) -> Response {
    match tokio::task::spawn_blocking(move || read_confined_file_nofollow(&canon_root, &rel)).await
    {
        Ok(Some((mime, bytes))) => ([(header::CONTENT_TYPE, mime)], bytes).into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

pub fn attach_static<S>(router: Router<S>, dist: Option<&Path>) -> Router<S>
where
    S: Clone + Send + Sync + 'static,
{
    if let Some(dir) = dist {
        let pinned = pin_asset_root(dir).unwrap_or_else(|| dir.to_path_buf());
        let root: Arc<PathBuf> = Arc::new(pinned);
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
                                if resolve_confined_file(&root, "mobile.html").is_some() {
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

        let root = pin_asset_root(&dist).unwrap();
        assert!(resolve_confined_file(&root, "index.html").is_some());
        assert!(resolve_confined_file(&root, "assets/my%20file.js").is_some());
        assert!(resolve_confined_file(&root, "../secret.txt").is_none());
        assert!(resolve_confined_file(&root, "assets/%2e%2e/%2e%2e/secret.txt").is_none());
        assert!(resolve_confined_file(&root, "assets/..%2fsecret.txt").is_none());

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&secret, dist.join("leak.txt")).unwrap();
            assert!(resolve_confined_file(&root, "leak.txt").is_none());

            let outside_dir = tmp.path().join("outside");
            fs::create_dir_all(&outside_dir).unwrap();
            fs::write(outside_dir.join("x.js"), "x").unwrap();
            std::os::unix::fs::symlink(&outside_dir, dist.join("linked")).unwrap();
            assert!(resolve_confined_file(&root, "linked/x.js").is_none());

            let link_root = tmp.path().join("dist-link");
            std::os::unix::fs::symlink(&dist, &link_root).unwrap();
            assert!(pin_asset_root(&link_root).is_none());
        }
    }
}

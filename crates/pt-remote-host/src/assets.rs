use axum::{
    http::{header, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use std::{
    fs,
    path::{Component, Path, PathBuf},
    sync::Arc,
};

include!(concat!(env!("OUT_DIR"), "/embedded_dist.rs"));

pub fn has_embedded_dist() -> bool {
    !EMBEDDED_DIST.is_empty()
}

fn lookup_embedded(rel: &str) -> Option<&'static [u8]> {
    let key = rel.trim_start_matches('/');
    EMBEDDED_DIST
        .binary_search_by_key(&key, |(path, _)| *path)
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

/// Resolves `rel` strictly inside `root`, rejecting `..`, absolute paths, and any symlink component.
pub fn resolve_confined_file(root: &Path, rel: &str) -> Option<PathBuf> {
    let canon_root = root.canonicalize().ok()?;
    let rel_path = Path::new(rel.trim_start_matches('/'));
    let mut current = canon_root.clone();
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
    if !canon.starts_with(&canon_root) {
        return None;
    }
    Some(canon)
}

fn disk_response(root: &Path, rel: &str) -> Response {
    let Some(path) = resolve_confined_file(root, rel) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Ok(bytes) = fs::read(&path) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let mime = mime_guess::from_path(&path).first_or_octet_stream();
    ([(header::CONTENT_TYPE, mime.as_ref().to_string())], bytes).into_response()
}

pub fn attach_static<S>(router: Router<S>, dist: Option<&Path>) -> Router<S>
where
    S: Clone + Send + Sync + 'static,
{
    if let Some(dir) = dist {
        let root: Arc<PathBuf> = Arc::new(dir.to_path_buf());
        let mobile_root = root.clone();
        let fallback_root = root;
        router
            .route(
                "/mobile",
                get(move || {
                    let root = mobile_root.clone();
                    async move {
                        if resolve_confined_file(&root, "mobile.html").is_some() {
                            disk_response(&root, "mobile.html")
                        } else {
                            disk_response(&root, "index.html")
                        }
                    }
                }),
            )
            .fallback(move |uri: Uri| {
                let root = fallback_root.clone();
                async move {
                    let path = uri.path().trim_start_matches('/');
                    if path.is_empty() {
                        disk_response(&root, "index.html")
                    } else {
                        disk_response(&root, path)
                    }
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
    fn confined_file_rejects_traversal_and_symlinks() {
        let tmp = tempfile::tempdir().unwrap();
        let dist = tmp.path().join("dist");
        fs::create_dir_all(dist.join("assets")).unwrap();
        fs::write(dist.join("index.html"), "ok").unwrap();
        fs::write(dist.join("assets/app.js"), "console.log(1)").unwrap();
        let secret = tmp.path().join("secret.txt");
        fs::write(&secret, "top-secret").unwrap();

        assert!(resolve_confined_file(&dist, "index.html").is_some());
        assert!(resolve_confined_file(&dist, "assets/app.js").is_some());
        assert!(resolve_confined_file(&dist, "../secret.txt").is_none());
        assert!(resolve_confined_file(&dist, "assets/../../secret.txt").is_none());

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&secret, dist.join("leak.txt")).unwrap();
            assert!(resolve_confined_file(&dist, "leak.txt").is_none());

            let outside_dir = tmp.path().join("outside");
            fs::create_dir_all(&outside_dir).unwrap();
            fs::write(outside_dir.join("x.js"), "x").unwrap();
            std::os::unix::fs::symlink(&outside_dir, dist.join("linked")).unwrap();
            assert!(resolve_confined_file(&dist, "linked/x.js").is_none());
        }
    }
}

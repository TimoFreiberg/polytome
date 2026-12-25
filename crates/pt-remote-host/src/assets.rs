use axum::{
    http::{header, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use std::path::Path;
use tower_http::services::{ServeDir, ServeFile};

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
    (
        [(header::CONTENT_TYPE, mime.as_ref().to_string())],
        bytes,
    )
        .into_response()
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

pub fn attach_static<S>(router: Router<S>, dist: Option<&Path>) -> Router<S>
where
    S: Clone + Send + Sync + 'static,
{
    if let Some(dir) = dist {
        let mobile = dir.join("mobile.html");
        let entry = if mobile.is_file() {
            mobile
        } else {
            dir.join("index.html")
        };
        router
            .route_service("/mobile", ServeFile::new(entry))
            .fallback_service(ServeDir::new(dir))
    } else {
        router
            .route("/mobile", get(embedded_mobile))
            .fallback(embedded_fallback)
    }
}

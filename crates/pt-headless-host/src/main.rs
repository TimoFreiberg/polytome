//! Development bridge. Never embedded in the desktop app.
use axum::{
    extract::{ws::WebSocketUpgrade, Json, Query, State},
    http::{header, HeaderMap, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Redirect, Response},
    routing::{get, post},
    Router,
};
use clap::Parser;
use pt_core::{AppMode, Core, CoreOptions};
use serde::Deserialize;
use serde_json::json;
use std::{
    net::SocketAddr,
    path::PathBuf,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::net::TcpListener;
use tower_http::services::ServeDir;
use uuid::Uuid;

#[derive(Parser)]
struct Args {
    #[arg(long, default_value_t = 0)]
    port: u16,
    #[arg(long, default_value = "ui/dist")]
    dist: PathBuf,
    #[arg(long)]
    state_dir: PathBuf,
    #[arg(long)]
    data_dir: PathBuf,
    #[arg(long)]
    polytoken: Option<PathBuf>,
    #[arg(long)]
    helper_dir: Option<PathBuf>,
}
#[derive(Clone)]
struct Host {
    core: Arc<Core>,
    addr: SocketAddr,
    token: String,
    cookie: String,
}
impl Host {
    fn header_ok(&self, h: &HeaderMap, token: Option<&str>) -> bool {
        let origin = format!("http://{}", self.addr);
        let ok = h.get(header::ORIGIN).is_some_and(|v| v == origin.as_str());
        ok && (token == Some(self.token.as_str())
            || h.get(header::COOKIE)
                .and_then(|v| v.to_str().ok())
                .is_some_and(|c| c.split(';').any(|kv| kv.trim() == self.cookie)))
    }
}
#[derive(Deserialize)]
struct Auth {
    token: Option<String>,
}
async fn bootstrap(State(s): State<Host>, Query(a): Query<Auth>) -> Response {
    if a.token.as_deref() != Some(&s.token) {
        return StatusCode::FORBIDDEN.into_response();
    }
    (
        [(
            header::SET_COOKIE,
            format!("{}; Path=/api/bridge; HttpOnly; SameSite=Strict", s.cookie),
        )],
        Redirect::to("/"),
    )
        .into_response()
}
async fn upgrade(
    State(s): State<Host>,
    h: HeaderMap,
    Query(a): Query<Auth>,
    ws: WebSocketUpgrade,
) -> Response {
    if !s.header_ok(&h, a.token.as_deref()) {
        return StatusCode::FORBIDDEN.into_response();
    }
    ws.max_message_size(32 * 1024 * 1024)
        .on_upgrade(move |sock| {
            pt_headless_host::bridge(sock, s.core, |core, req| async move { core.rpc(req).await })
        })
}
#[derive(Deserialize)]
struct StreamBurstRequest {
    stream: String,
    #[serde(default)]
    bytes: usize,
    #[serde(default = "default_chunk_bytes")]
    chunk_bytes: usize,
    #[serde(default)]
    json_frames: usize,
    #[serde(default)]
    close: bool,
    #[serde(default)]
    wait_for_subscriber: bool,
}

fn default_chunk_bytes() -> usize {
    16 * 1024
}

async fn test_stream_burst(
    State(s): State<Host>,
    h: HeaderMap,
    Query(a): Query<Auth>,
    Json(req): Json<StreamBurstRequest>,
) -> Response {
    let authed =
        a.token.as_deref() == Some(s.token.as_str()) || s.header_ok(&h, a.token.as_deref());
    if !authed {
        return StatusCode::FORBIDDEN.into_response();
    }
    if req.bytes > 4 * 1024 * 1024 || req.chunk_bytes == 0 || req.chunk_bytes > 64 * 1024 {
        return StatusCode::BAD_REQUEST.into_response();
    }
    if req.wait_for_subscriber {
        let deadline = Instant::now() + Duration::from_secs(2);
        while s.core.streams().subscriber_count(&req.stream) == 0 && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }
    let mut pushed_frames = 0usize;
    let mut offset = 0usize;
    while offset < req.bytes {
        let len = (req.bytes - offset).min(req.chunk_bytes);
        let chunk: Vec<u8> = (offset..offset + len).map(|i| (i % 251) as u8).collect();
        s.core.streams().push_bytes(&req.stream, &chunk);
        offset += len;
        pushed_frames += 1;
    }
    for i in 0..req.json_frames {
        s.core
            .streams()
            .push_json(&req.stream, json!({"index": i, "stream": req.stream}));
        pushed_frames += 1;
    }
    if req.close {
        s.core
            .streams()
            .close(&req.stream, Some("burst_complete".to_string()));
        pushed_frames += 1;
    }
    Json(json!({
        "pushed_frames": pushed_frames,
        "pushed_bytes": req.bytes,
        "subscribers": s.core.streams().subscriber_count(&req.stream),
    }))
    .into_response()
}

fn app(host: Host, dist: PathBuf) -> Router {
    let addr = host.addr;
    Router::new()
        .route("/api/bridge", get(upgrade))
        .route("/__pt_boot", get(bootstrap))
        .route("/__pt_test_stream_burst", post(test_stream_burst))
 .fallback_service(ServeDir::new(dist))
 .layer(middleware::from_fn(move |req:axum::extract::Request,next:Next|async move{
 if !req.headers().get(header::HOST).is_some_and(|h|h==addr.to_string().as_str()){return StatusCode::FORBIDDEN.into_response()}
 let mut response=next.run(req).await;
 let h=response.headers_mut();
 h.insert(header::REFERRER_POLICY,header::HeaderValue::from_static("no-referrer"));
 h.insert(header::CACHE_CONTROL,header::HeaderValue::from_static("no-store"));
 h.insert(header::X_CONTENT_TYPE_OPTIONS,header::HeaderValue::from_static("nosniff"));
 h.insert(header::CONTENT_SECURITY_POLICY,format!("default-src 'self'; connect-src 'self' ws://{addr}; frame-src http://127.0.0.1:*; frame-ancestors 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; form-action 'none'; object-src 'none'; base-uri 'none'").parse().unwrap());
 response
 })).with_state(host)
}
fn main() -> anyhow::Result<()> {
    if let Some(code) = pt_core::maybe_run_env_probe_cli() {
        std::process::exit(code);
    }
    pt_core::enable_login_shell_path_probe();
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?
        .block_on(async_main())
}

async fn async_main() -> anyhow::Result<()> {
    let args = Args::parse();
    anyhow::ensure!(
        args.dist.join("index.html").is_file(),
        "Build ui/dist first"
    );
    let listener = TcpListener::bind(("127.0.0.1", args.port)).await?;
    let addr = listener.local_addr()?;
    let token = Uuid::new_v4().simple().to_string();
    let cookie = format!("pt_{}={}", addr.port(), Uuid::new_v4().simple());
    let core = Arc::new(
        Core::with_options(CoreOptions {
            app_mode: AppMode::HeadlessDev,
            state_dir_override: Some(args.state_dir),
            polytoken_data_dir_override: Some(args.data_dir),
            polytoken_bin_override: args.polytoken,
            helper_dir: args.helper_dir,
            ..CoreOptions::default()
        })
        .await?,
    );
    println!("http://{addr}/__pt_boot?token={token}");
    axum::serve(
        listener,
        app(
            Host {
                core,
                addr,
                token,
                cookie,
            },
            args.dist,
        ),
    )
    .await?;
    Ok(())
}

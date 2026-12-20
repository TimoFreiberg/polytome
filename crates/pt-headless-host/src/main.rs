//! Development bridge. Never embedded in the desktop app.
use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Json, Query, State,
    },
    http::{header, HeaderMap, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Redirect, Response},
    routing::{get, post},
    Router,
};
use clap::Parser;
use pt_core::{AppMode, Core, CoreOptions, StreamFrame};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    net::SocketAddr,
    path::PathBuf,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{
    net::TcpListener,
    sync::{broadcast::error::RecvError, mpsc},
    task::JoinHandle,
};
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
        .on_upgrade(move |sock| bridge(sock, s.core))
}
#[derive(Deserialize)]
#[serde(untagged)]
enum ClientMessage {
    Rpc { id: u64, req: Value },
    StreamSub { stream_sub: StreamSubReq },
    StreamUnsub { stream_unsub: StreamUnsubReq },
}

#[derive(Deserialize)]
struct StreamSubReq {
    id: u64,
    stream: String,
}

#[derive(Deserialize)]
struct StreamUnsubReq {
    id: u64,
}

struct QueuedStreamFrame {
    client_id: u64,
    hub_id: u64,
    stream: String,
    frame: StreamFrame,
}

struct ActiveStream {
    hub_id: u64,
    task: JoinHandle<()>,
}

fn accept_queued_frame(
    active_streams: &mut HashMap<u64, ActiveStream>,
    queued: QueuedStreamFrame,
) -> Option<Value> {
    if active_streams
        .get(&queued.client_id)
        .is_none_or(|active| active.hub_id != queued.hub_id)
    {
        return None;
    }
    if matches!(queued.frame, StreamFrame::Closed { .. }) {
        active_streams.remove(&queued.client_id);
    }
    Some(json!({
        "stream_id": queued.client_id,
        "stream": queued.stream,
        "frame": queued.frame,
    }))
}

async fn bridge(mut sock: WebSocket, core: Arc<Core>) {
    let mut events = core.subscribe();
    let (stream_tx, mut stream_rx) = mpsc::channel::<QueuedStreamFrame>(512);
    let mut active_streams: HashMap<u64, ActiveStream> = HashMap::new();

    loop {
        let out = tokio::select! {
            frame = sock.recv() => match frame {
                Some(Ok(Message::Text(data))) => {
                    let Ok(msg) = serde_json::from_str::<ClientMessage>(&data) else {
                        break;
                    };
                    match msg {
                        ClientMessage::Rpc { id, req } => {
                            json!({"id": id, "res": core.rpc(req).await})
                        }
                        ClientMessage::StreamSub { stream_sub } => {
                            if let Some(old) = active_streams.remove(&stream_sub.id) {
                                core.streams().unsubscribe(old.hub_id);
                                old.task.abort();
                            }
                            let mut sub = core.streams().subscribe(stream_sub.stream.clone());
                            let hub_id = sub.id();
                            let client_id = stream_sub.id;
                            let stream_name = stream_sub.stream;
                            let tx = stream_tx.clone();
                            let task = tokio::spawn(async move {
                                while let Some(frame) = sub.recv().await {
                                    if tx
                                        .send(QueuedStreamFrame {
                                            client_id,
                                            hub_id,
                                            stream: stream_name.clone(),
                                            frame,
                                        })
                                        .await
                                        .is_err()
                                    {
                                        break;
                                    }
                                }
                            });
                            active_streams.insert(client_id, ActiveStream { hub_id, task });
                            continue;
                        }
                        ClientMessage::StreamUnsub { stream_unsub } => {
                            if let Some(active) = active_streams.remove(&stream_unsub.id) {
                                core.streams().unsubscribe(active.hub_id);
                                active.task.abort();
                            }
                            continue;
                        }
                    }
                }
                Some(Ok(Message::Pong(_) | Message::Ping(_))) => continue,
                _ => break,
            },
            event = events.recv() => match event {
                Ok(event) => json!({"event": event}),
                Err(RecvError::Lagged(_)) => break,
                Err(RecvError::Closed) => break,
            },
            Some(queued) = stream_rx.recv() => {
                let Some(out) = accept_queued_frame(&mut active_streams, queued) else {
                    continue;
                };
                out
            },
        };
        if sock
            .send(Message::Text(out.to_string().into()))
            .await
            .is_err()
        {
            break;
        }
    }

    for (_, active) in active_streams.drain() {
        core.streams().unsubscribe(active.hub_id);
        active.task.abort();
    }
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
    let authed = a.token.as_deref() == Some(s.token.as_str()) || s.header_ok(&h, a.token.as_deref());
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
            dev_ui_feedback_enabled: CoreOptions::default().dev_ui_feedback_enabled,
            state_dir_override: Some(args.state_dir),
            polytoken_data_dir_override: Some(args.data_dir),
            polytoken_bin_override: args.polytoken,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn stale_frames_and_closed_from_reused_client_stream_id_are_discarded() {
        let mut active_streams: HashMap<u64, ActiveStream> = HashMap::new();
        let client_id = 7;
        let old_hub_id = 100;
        let new_hub_id = 101;

        // Replacement subscription is now active under the reused client_id.
        let task = tokio::spawn(async {});
        active_streams.insert(
            client_id,
            ActiveStream {
                hub_id: new_hub_id,
                task,
            },
        );

        // Stale data frame from the old subscription must be discarded.
        let stale_data = accept_queued_frame(
            &mut active_streams,
            QueuedStreamFrame {
                client_id,
                hub_id: old_hub_id,
                stream: "old:stream".to_string(),
                frame: StreamFrame::Json {
                    seq: 1,
                    data: json!({"stale": true}),
                },
            },
        );
        assert!(stale_data.is_none());
        assert_eq!(active_streams.get(&client_id).map(|a| a.hub_id), Some(new_hub_id));

        // Stale Closed frame from the old subscription must be discarded
        // and must NOT remove the replacement subscription.
        let stale_closed = accept_queued_frame(
            &mut active_streams,
            QueuedStreamFrame {
                client_id,
                hub_id: old_hub_id,
                stream: "old:stream".to_string(),
                frame: StreamFrame::Closed {
                    seq: 2,
                    reason: Some("old_closed".to_string()),
                },
            },
        );
        assert!(stale_closed.is_none());
        assert_eq!(active_streams.get(&client_id).map(|a| a.hub_id), Some(new_hub_id));

        // Fresh frame from the replacement subscription is delivered.
        let fresh_data = accept_queued_frame(
            &mut active_streams,
            QueuedStreamFrame {
                client_id,
                hub_id: new_hub_id,
                stream: "new:stream".to_string(),
                frame: StreamFrame::Json {
                    seq: 1,
                    data: json!({"fresh": true}),
                },
            },
        );
        assert_eq!(
            fresh_data,
            Some(json!({
                "stream_id": client_id,
                "stream": "new:stream",
                "frame": {
                    "kind": "json",
                    "seq": 1,
                    "data": {"fresh": true},
                },
            }))
        );
        assert_eq!(active_streams.get(&client_id).map(|a| a.hub_id), Some(new_hub_id));

        // Fresh Closed frame from the replacement subscription is delivered and removes it.
        let fresh_closed = accept_queued_frame(
            &mut active_streams,
            QueuedStreamFrame {
                client_id,
                hub_id: new_hub_id,
                stream: "new:stream".to_string(),
                frame: StreamFrame::Closed {
                    seq: 2,
                    reason: Some("done".to_string()),
                },
            },
        );
        assert!(fresh_closed.is_some());
        assert!(!active_streams.contains_key(&client_id));
    }

    #[tokio::test]
    async fn queued_frame_after_unsubscribe_is_discarded() {
        let mut active_streams: HashMap<u64, ActiveStream> = HashMap::new();
        let discarded = accept_queued_frame(
            &mut active_streams,
            QueuedStreamFrame {
                client_id: 9,
                hub_id: 200,
                stream: "unsub:stream".to_string(),
                frame: StreamFrame::Json {
                    seq: 1,
                    data: json!({"ok": false}),
                },
            },
        );
        assert!(discarded.is_none());
    }
}

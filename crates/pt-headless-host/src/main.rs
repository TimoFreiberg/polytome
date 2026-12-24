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
use pt_core::{AppMode, Core, CoreOptions, StreamFrame, StreamHub};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    future::Future,
    net::SocketAddr,
    path::PathBuf,
    sync::{Arc, Mutex as StdMutex},
    time::{Duration, Instant},
};
use tokio::{
    net::TcpListener,
    sync::{
        broadcast::{self, error::RecvError},
        mpsc, Semaphore,
    },
    task::{JoinHandle, JoinSet},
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

const MAX_INFLIGHT_RPCS: usize = 32;
const MAX_PRIORITY_RPCS: usize = 16;
const RPC_REPLY_CHANNEL_CAPACITY: usize = 256;
const STREAM_FRAME_CHANNEL_CAPACITY: usize = 512;

fn rpc_type(req: &Value) -> Option<&str> {
    req.get("type").and_then(Value::as_str)
}

fn is_priority_rpc(req: &Value) -> bool {
    matches!(
        rpc_type(req),
        Some(
            "terminal_close"
                | "unsubscribe_session"
                | "fs_watch_stop"
                | "ack_quit_probe"
                | "confirm_quit"
                | "cancel_turn"
                | "archive_session"
        )
    )
}

fn overloaded_rpc_reply(id: u64, priority: bool) -> Value {
    let lane = if priority { "priority" } else { "ordinary" };
    json!({
        "id": id,
        "res": {
            "ok": false,
            "error": {
                "code": "overloaded",
                "message": format!("Too many concurrent {lane} RPCs in flight; retry shortly."),
                "retryable": true,
            }
        }
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct TrackedSubscriptionOwner {
    client_epoch: u64,
    generation: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ConnectionSubscriptionOwner {
    Tagged(TrackedSubscriptionOwner),
    Untagged,
}

impl ConnectionSubscriptionOwner {
    fn from_req(req: &Value) -> Self {
        match (
            req.get("client_epoch").and_then(Value::as_u64),
            req.get("generation").and_then(Value::as_u64),
        ) {
            (Some(client_epoch), Some(generation)) => Self::Tagged(TrackedSubscriptionOwner {
                client_epoch,
                generation,
            }),
            _ => Self::Untagged,
        }
    }

    fn to_unsubscribe_req(self, session_key: &str) -> Value {
        match self {
            Self::Tagged(TrackedSubscriptionOwner {
                client_epoch,
                generation,
            }) => json!({
                "type": "unsubscribe_session",
                "session_key": session_key,
                "client_epoch": client_epoch,
                "generation": generation,
            }),
            Self::Untagged => json!({
                "type": "unsubscribe_session",
                "session_key": session_key,
            }),
        }
    }
}

#[derive(Default)]
struct ConnectionSubscriptions {
    closed: bool,
    active: HashMap<String, ConnectionSubscriptionOwner>,
}

impl ConnectionSubscriptions {
    fn record_subscribe(&mut self, session_key: String, owner: ConnectionSubscriptionOwner) -> bool {
        if self.closed {
            return false;
        }
        match (self.active.get(&session_key).copied(), owner) {
            (
                Some(ConnectionSubscriptionOwner::Tagged(existing)),
                ConnectionSubscriptionOwner::Tagged(incoming),
            ) if incoming < existing => {}
            (
                Some(ConnectionSubscriptionOwner::Tagged(_)),
                ConnectionSubscriptionOwner::Untagged,
            ) => {}
            _ => {
                self.active.insert(session_key, owner);
            }
        }
        true
    }

    fn remove_if_exact(&mut self, session_key: &str, owner: ConnectionSubscriptionOwner) {
        if self.active.get(session_key).copied() == Some(owner) {
            self.active.remove(session_key);
        }
    }

    fn record_unsubscribe(&mut self, session_key: &str, owner: ConnectionSubscriptionOwner) {
        let should_remove = match (self.active.get(session_key).copied(), owner) {
            (
                Some(ConnectionSubscriptionOwner::Tagged(existing)),
                ConnectionSubscriptionOwner::Tagged(incoming),
            ) => incoming >= existing,
            (Some(ConnectionSubscriptionOwner::Untagged), _) => true,
            _ => false,
        };
        if should_remove {
            self.active.remove(session_key);
        }
    }

    fn close_and_drain(&mut self) -> Vec<(String, ConnectionSubscriptionOwner)> {
        self.closed = true;
        self.active.drain().collect()
    }
}

#[derive(Default)]
struct ConnectionWatches {
    closed: bool,
    active: HashSet<String>,
}

impl ConnectionWatches {
    fn register_or_reject(&mut self, watch_id: String) -> bool {
        if self.closed {
            false
        } else {
            self.active.insert(watch_id);
            true
        }
    }

    fn remove(&mut self, watch_id: &str) {
        self.active.remove(watch_id);
    }

    fn close_and_drain(&mut self) -> Vec<String> {
        self.closed = true;
        self.active.drain().collect()
    }
}

enum BridgeSocket {
    Ws(WebSocket),
    #[cfg(test)]
    Channel {
        rx: mpsc::Receiver<Message>,
        tx: mpsc::Sender<Message>,
    },
}

impl BridgeSocket {
    async fn recv(&mut self) -> Option<Result<Message, ()>> {
        match self {
            Self::Ws(ws) => ws.recv().await.map(|r| r.map_err(|_| ())),
            #[cfg(test)]
            Self::Channel { rx, .. } => rx.recv().await.map(Ok),
        }
    }

    async fn send(&mut self, msg: Message) -> Result<(), ()> {
        match self {
            Self::Ws(ws) => ws.send(msg).await.map_err(|_| ()),
            #[cfg(test)]
            Self::Channel { tx, .. } => tx.send(msg).await.map_err(|_| ()),
        }
    }
}

async fn bridge(sock: WebSocket, core: Arc<Core>) {
    let events = core.subscribe();
    let streams = core.streams().clone();
    bridge_with_rpc(BridgeSocket::Ws(sock), events, streams, move |req| {
        let core = Arc::clone(&core);
        async move { core.rpc(req).await }
    })
    .await;
}

async fn bridge_with_rpc<F, Fut>(
    mut sock: BridgeSocket,
    mut events: broadcast::Receiver<Value>,
    streams: StreamHub,
    rpc_fn: F,
) where
    F: Fn(Value) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Value> + Send + 'static,
{
    let (stream_tx, mut stream_rx) =
        mpsc::channel::<QueuedStreamFrame>(STREAM_FRAME_CHANNEL_CAPACITY);
    let (rpc_reply_tx, mut rpc_reply_rx) = mpsc::channel::<Value>(RPC_REPLY_CHANNEL_CAPACITY);
    let ordinary_rpc_sem = Arc::new(Semaphore::new(MAX_INFLIGHT_RPCS));
    let priority_rpc_sem = Arc::new(Semaphore::new(MAX_PRIORITY_RPCS));
    let rpc_fn = Arc::new(rpc_fn);
    let watches = Arc::new(StdMutex::new(ConnectionWatches::default()));
    let subscriptions = Arc::new(StdMutex::new(ConnectionSubscriptions::default()));
    let mut rpc_tasks: JoinSet<()> = JoinSet::new();
    let mut watch_start_tasks: JoinSet<()> = JoinSet::new();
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
                            let priority = is_priority_rpc(&req);
                            let sem = if priority {
                                Arc::clone(&priority_rpc_sem)
                            } else {
                                Arc::clone(&ordinary_rpc_sem)
                            };
                            let Ok(permit) = sem.try_acquire_owned() else {
                                if sock
                                    .send(Message::Text(
                                        overloaded_rpc_reply(id, priority).to_string().into(),
                                    ))
                                    .await
                                    .is_err()
                                {
                                    break;
                                }
                                continue;
                            };
                            let rpc_fn = Arc::clone(&rpc_fn);
                            let tx = rpc_reply_tx.clone();
                            let watches = Arc::clone(&watches);
                            let subscriptions = Arc::clone(&subscriptions);
                            match rpc_type(&req) {
                                Some("subscribe_session") => {
                                    let sub_key = req
                                        .get("session_key")
                                        .and_then(Value::as_str)
                                        .map(str::to_owned);
                                    let sub_owner = ConnectionSubscriptionOwner::from_req(&req);
                                    if let Some(ref key) = sub_key {
                                        subscriptions
                                            .lock()
                                            .expect("connection subscriptions lock")
                                            .record_subscribe(key.clone(), sub_owner);
                                    }
                                    rpc_tasks.spawn(async move {
                                        let _permit = permit;
                                        let res = rpc_fn(req).await;
                                        if let Some(key) = sub_key {
                                            if res.get("ok") != Some(&Value::Bool(true))
                                                && matches!(
                                                    sub_owner,
                                                    ConnectionSubscriptionOwner::Untagged
                                                )
                                            {
                                                subscriptions
                                                    .lock()
                                                    .expect("connection subscriptions lock")
                                                    .remove_if_exact(&key, sub_owner);
                                            }
                                        }
                                        let _ = tx.send(json!({"id": id, "res": res})).await;
                                    });
                                }
                                Some("unsubscribe_session") => {
                                    let unsub_key = req
                                        .get("session_key")
                                        .and_then(Value::as_str)
                                        .map(str::to_owned);
                                    let unsub_owner = ConnectionSubscriptionOwner::from_req(&req);
                                    rpc_tasks.spawn(async move {
                                        let _permit = permit;
                                        let res = rpc_fn(req).await;
                                        if let Some(key) = unsub_key {
                                            if res.get("ok") == Some(&Value::Bool(true)) {
                                                subscriptions
                                                    .lock()
                                                    .expect("connection subscriptions lock")
                                                    .record_unsubscribe(&key, unsub_owner);
                                            }
                                        }
                                        let _ = tx.send(json!({"id": id, "res": res})).await;
                                    });
                                }
                                Some("fs_watch_start") => {
                                    watch_start_tasks.spawn(async move {
                                        let _permit = permit;
                                        let res = rpc_fn(req).await;
                                        let started_watch_id = (res.get("ok") == Some(&Value::Bool(true)))
                                            .then(|| {
                                                res.pointer("/data/watch_id")
                                                    .and_then(Value::as_str)
                                                    .map(str::to_owned)
                                            })
                                            .flatten();
                                        if let Some(watch_id) = started_watch_id {
                                            let registered = watches
                                                .lock()
                                                .expect("connection watches lock")
                                                .register_or_reject(watch_id.clone());
                                            if !registered {
                                                let _ = rpc_fn(json!({
                                                    "type": "fs_watch_stop",
                                                    "watch_id": watch_id,
                                                }))
                                                .await;
                                                return;
                                            }
                                        }
                                        let _ = tx.send(json!({"id": id, "res": res})).await;
                                    });
                                }
                                Some("fs_watch_stop") => {
                                    let stop_watch_id = req
                                        .get("watch_id")
                                        .and_then(Value::as_str)
                                        .map(str::to_owned);
                                    rpc_tasks.spawn(async move {
                                        let _permit = permit;
                                        let res = rpc_fn(req).await;
                                        if let Some(watch_id) = stop_watch_id {
                                            if res.get("ok") == Some(&Value::Bool(true)) {
                                                watches
                                                    .lock()
                                                    .expect("connection watches lock")
                                                    .remove(&watch_id);
                                            }
                                        }
                                        let _ = tx.send(json!({"id": id, "res": res})).await;
                                    });
                                }
                                _ => {
                                    rpc_tasks.spawn(async move {
                                        let _permit = permit;
                                        let res = rpc_fn(req).await;
                                        let _ = tx.send(json!({"id": id, "res": res})).await;
                                    });
                                }
                            }
                            continue;
                        }
                        ClientMessage::StreamSub { stream_sub } => {
                            if let Some(old) = active_streams.remove(&stream_sub.id) {
                                streams.unsubscribe(old.hub_id);
                                old.task.abort();
                            }
                            let mut sub = streams.subscribe(stream_sub.stream.clone());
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
                                streams.unsubscribe(active.hub_id);
                                active.task.abort();
                            }
                            continue;
                        }
                    }
                }
                Some(Ok(Message::Pong(_) | Message::Ping(_))) => continue,
                _ => break,
            },
            Some(reply) = rpc_reply_rx.recv() => reply,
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
            Some(_) = rpc_tasks.join_next(), if !rpc_tasks.is_empty() => continue,
            Some(_) = watch_start_tasks.join_next(), if !watch_start_tasks.is_empty() => continue,
        };
        if sock
            .send(Message::Text(out.to_string().into()))
            .await
            .is_err()
        {
            break;
        }
    }

    drop(rpc_reply_rx);
    rpc_tasks.abort_all();
    while rpc_tasks.join_next().await.is_some() {}
    for (_, active) in active_streams.drain() {
        streams.unsubscribe(active.hub_id);
        active.task.abort();
    }

    let owned_subscriptions = subscriptions
        .lock()
        .expect("connection subscriptions lock")
        .close_and_drain();
    for (session_key, owner) in owned_subscriptions {
        let _ = rpc_fn(owner.to_unsubscribe_req(&session_key)).await;
    }

    let owned_watches = watches
        .lock()
        .expect("connection watches lock")
        .close_and_drain();
    for watch_id in owned_watches {
        let _ = rpc_fn(json!({
            "type": "fs_watch_stop",
            "watch_id": watch_id,
        }))
        .await;
    }

    while watch_start_tasks.join_next().await.is_some() {}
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

    #[tokio::test]
    async fn concurrent_fast_rpc_and_events_complete_while_slow_rpc_is_in_flight() {
        let (in_tx, in_rx) = mpsc::channel::<Message>(32);
        let (out_tx, mut out_rx) = mpsc::channel::<Message>(32);
        let (events_tx, events_rx) = broadcast::channel::<Value>(32);
        let streams = StreamHub::new();

        let (slow_started_tx, slow_started_rx) = tokio::sync::oneshot::channel::<()>();
        let (slow_release_tx, slow_release_rx) = tokio::sync::oneshot::channel::<()>();
        let slow_started_tx = Arc::new(std::sync::Mutex::new(Some(slow_started_tx)));
        let slow_release_rx = Arc::new(tokio::sync::Mutex::new(Some(slow_release_rx)));

        let bridge_task = tokio::spawn(bridge_with_rpc(
            BridgeSocket::Channel {
                rx: in_rx,
                tx: out_tx,
            },
            events_rx,
            streams,
            move |req| {
                let slow_started_tx = Arc::clone(&slow_started_tx);
                let slow_release_rx = Arc::clone(&slow_release_rx);
                async move {
                    if req.get("kind").and_then(Value::as_str) == Some("slow") {
                        if let Some(tx) = slow_started_tx.lock().expect("lock").take() {
                            let _ = tx.send(());
                        }
                        if let Some(rx) = slow_release_rx.lock().await.take() {
                            let _ = rx.await;
                        }
                        json!({"ok": true, "data": "slow_done"})
                    } else {
                        json!({"ok": true, "data": "fast_done"})
                    }
                }
            },
        ));

        // 1. Send slow RPC #1 and wait until it is executing.
        in_tx
            .send(Message::Text(
                json!({"id": 1, "req": {"kind": "slow"}}).to_string().into(),
            ))
            .await
            .expect("send slow rpc");
        tokio::time::timeout(Duration::from_secs(2), slow_started_rx)
            .await
            .expect("slow rpc did not start")
            .expect("slow_started_tx dropped");

        // 2. While RPC #1 is blocked, emit an app event and send fast RPC #2.
        events_tx
            .send(json!({"type": "sessions_updated", "seq": 1}))
            .expect("send event");
        in_tx
            .send(Message::Text(
                json!({"id": 2, "req": {"kind": "fast"}}).to_string().into(),
            ))
            .await
            .expect("send fast rpc");

        // 3. Both the event and fast RPC #2 must arrive BEFORE slow RPC #1 is released.
        let mut saw_event = false;
        let mut saw_fast = false;
        for _ in 0..2 {
            let msg = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
                .await
                .expect("timed out waiting for interleaved message")
                .expect("outbound channel closed");
            let Message::Text(text) = msg else {
                panic!("expected text frame");
            };
            let parsed: Value = serde_json::from_str(&text).expect("parse json");
            if parsed.get("event").is_some() {
                assert_eq!(parsed["event"]["type"], "sessions_updated");
                saw_event = true;
            } else if parsed.get("id") == Some(&json!(2)) {
                assert_eq!(parsed["res"]["data"], "fast_done");
                saw_fast = true;
            } else {
                panic!("unexpected message before slow rpc release: {parsed}");
            }
        }
        assert!(saw_event && saw_fast);

        // 4. Release slow RPC #1 and verify its reply arrives with matching id.
        let _ = slow_release_tx.send(());
        let slow_msg = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .expect("timed out waiting for slow rpc reply")
            .expect("outbound channel closed");
        let Message::Text(text) = slow_msg else {
            panic!("expected text frame");
        };
        let parsed: Value = serde_json::from_str(&text).expect("parse json");
        assert_eq!(parsed["id"], 1);
        assert_eq!(parsed["res"]["data"], "slow_done");

        drop(in_tx);
        tokio::time::timeout(Duration::from_secs(2), bridge_task)
            .await
            .expect("bridge task did not exit")
            .expect("bridge task join");
    }

    #[tokio::test]
    async fn disconnect_aborts_inflight_rpcs() {
        struct DropSignal(Option<tokio::sync::oneshot::Sender<()>>);
        impl Drop for DropSignal {
            fn drop(&mut self) {
                if let Some(tx) = self.0.take() {
                    let _ = tx.send(());
                }
            }
        }

        let (in_tx, in_rx) = mpsc::channel::<Message>(8);
        let (out_tx, _out_rx) = mpsc::channel::<Message>(8);
        let (_events_tx, events_rx) = broadcast::channel::<Value>(8);
        let streams = StreamHub::new();

        let (started_tx, started_rx) = tokio::sync::oneshot::channel::<()>();
        let (dropped_tx, dropped_rx) = tokio::sync::oneshot::channel::<()>();
        let started_tx = Arc::new(std::sync::Mutex::new(Some(started_tx)));
        let dropped_tx = Arc::new(std::sync::Mutex::new(Some(dropped_tx)));

        let bridge_task = tokio::spawn(bridge_with_rpc(
            BridgeSocket::Channel {
                rx: in_rx,
                tx: out_tx,
            },
            events_rx,
            streams,
            move |_req| {
                let started_tx = Arc::clone(&started_tx);
                let dropped_tx = Arc::clone(&dropped_tx);
                async move {
                    let _guard = DropSignal(dropped_tx.lock().expect("lock").take());
                    if let Some(tx) = started_tx.lock().expect("lock").take() {
                        let _ = tx.send(());
                    }
                    std::future::pending::<Value>().await
                }
            },
        ));

        in_tx
            .send(Message::Text(
                json!({"id": 99, "req": {"kind": "hang"}}).to_string().into(),
            ))
            .await
            .expect("send hang rpc");
        tokio::time::timeout(Duration::from_secs(2), started_rx)
            .await
            .expect("hang rpc did not start")
            .expect("started_tx dropped");

        // Closing the client side disconnects the bridge and must abort in-flight RPCs.
        drop(in_tx);
        tokio::time::timeout(Duration::from_secs(2), dropped_rx)
            .await
            .expect("in-flight rpc was not aborted on disconnect")
            .expect("dropped_tx dropped");
        tokio::time::timeout(Duration::from_secs(2), bridge_task)
            .await
            .expect("bridge task did not exit")
            .expect("bridge task join");
    }

    #[tokio::test]
    async fn ordinary_rpc_saturation_returns_retryable_overload_and_preserves_priority_lane() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let (in_tx, in_rx) = mpsc::channel::<Message>(64);
        let (out_tx, mut out_rx) = mpsc::channel::<Message>(64);
        let (_events_tx, events_rx) = broadcast::channel::<Value>(8);
        let streams = StreamHub::new();

        let (started_tx, mut started_rx) = mpsc::channel::<()>(MAX_INFLIGHT_RPCS + 4);
        let ordinary_invocations = Arc::new(AtomicUsize::new(0));
        let ordinary_invocations_for_rpc = Arc::clone(&ordinary_invocations);

        let bridge_task = tokio::spawn(bridge_with_rpc(
            BridgeSocket::Channel {
                rx: in_rx,
                tx: out_tx,
            },
            events_rx,
            streams.clone(),
            move |req| {
                let started_tx = started_tx.clone();
                let ordinary_invocations = Arc::clone(&ordinary_invocations_for_rpc);
                async move {
                    match req.get("type").and_then(Value::as_str) {
                        Some("terminal_write") => {
                            ordinary_invocations.fetch_add(1, Ordering::SeqCst);
                            let _ = started_tx.send(()).await;
                            std::future::pending::<Value>().await
                        }
                        Some("terminal_close") => {
                            let tid = req
                                .get("terminal_id")
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            json!({"ok": true, "data": {"closed": tid}})
                        }
                        _ => json!({"ok": true, "data": null}),
                    }
                }
            },
        ));

        // 1. Saturate all ordinary RPC permits with blocked terminal_write requests.
        for id in 1..=(MAX_INFLIGHT_RPCS as u64) {
            in_tx
                .send(Message::Text(
                    json!({"id": id, "req": {"type": "terminal_write", "terminal_id": "t1", "data": "x"}})
                        .to_string()
                        .into(),
                ))
                .await
                .expect("send terminal_write");
        }
        for _ in 0..MAX_INFLIGHT_RPCS {
            tokio::time::timeout(Duration::from_secs(2), started_rx.recv())
                .await
                .expect("ordinary rpc did not start")
                .expect("started_rx closed");
        }
        assert_eq!(ordinary_invocations.load(Ordering::SeqCst), MAX_INFLIGHT_RPCS);

        // 2. An extra ordinary RPC must be rejected immediately with a structured retryable
        // overload error WITHOUT spawning a task.
        in_tx
            .send(Message::Text(
                json!({"id": 1000, "req": {"type": "terminal_write", "terminal_id": "t1", "data": "overflow"}})
                    .to_string()
                    .into(),
            ))
            .await
            .expect("send overflow ordinary rpc");
        let overload_msg = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .expect("timed out waiting for overload reply")
            .expect("outbound channel closed");
        let Message::Text(overload_text) = overload_msg else {
            panic!("expected text frame");
        };
        let overload: Value = serde_json::from_str(&overload_text).expect("parse overload json");
        assert_eq!(overload["id"], 1000);
        assert_eq!(overload["res"]["ok"], false);
        assert_eq!(overload["res"]["error"]["code"], "overloaded");
        assert_eq!(overload["res"]["error"]["retryable"], true);
        assert_eq!(
            ordinary_invocations.load(Ordering::SeqCst),
            MAX_INFLIGHT_RPCS,
            "overload must reject before spawning a task"
        );

        // 3. A priority terminal_close RPC must still complete promptly while ordinary permits are saturated.
        in_tx
            .send(Message::Text(
                json!({"id": 2000, "req": {"type": "terminal_close", "terminal_id": "t1"}})
                    .to_string()
                    .into(),
            ))
            .await
            .expect("send priority terminal_close");
        let close_msg = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .expect("timed out waiting for priority terminal_close reply")
            .expect("outbound channel closed");
        let Message::Text(close_text) = close_msg else {
            panic!("expected text frame");
        };
        let close_reply: Value = serde_json::from_str(&close_text).expect("parse close json");
        assert_eq!(close_reply["id"], 2000);
        assert_eq!(close_reply["res"]["ok"], true);
        assert_eq!(close_reply["res"]["data"]["closed"], "t1");

        // 4. Stream subscriptions remain responsive while ordinary RPCs are saturated.
        in_tx
            .send(Message::Text(
                json!({"stream_sub": {"id": 50, "stream": "term:t1"}})
                    .to_string()
                    .into(),
            ))
            .await
            .expect("send stream_sub");
        let deadline = Instant::now() + Duration::from_secs(2);
        while streams.subscriber_count("term:t1") == 0 && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(streams.subscriber_count("term:t1"), 1);
        streams.push_json("term:t1", json!({"alive": true}));
        let stream_msg = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .expect("timed out waiting for stream frame")
            .expect("outbound channel closed");
        let Message::Text(stream_text) = stream_msg else {
            panic!("expected text frame");
        };
        let stream_frame: Value = serde_json::from_str(&stream_text).expect("parse stream frame");
        assert_eq!(stream_frame["stream_id"], 50);
        assert_eq!(stream_frame["frame"]["data"]["alive"], true);

        // 5. Disconnect cleans up all blocked ordinary RPCs promptly.
        drop(in_tx);
        tokio::time::timeout(Duration::from_secs(2), bridge_task)
            .await
            .expect("bridge task did not exit on disconnect while saturated")
            .expect("bridge task join");
        assert_eq!(streams.subscriber_count("term:t1"), 0);
    }

    #[tokio::test]
    async fn disconnect_stops_owned_watches_and_cleans_up_inflight_watch_start() {
        let root = std::env::temp_dir().join(format!(
            "pt-headless-watch-cleanup-{}",
            Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&root).expect("create temp root");

        let (in_tx, in_rx) = mpsc::channel::<Message>(32);
        let (out_tx, mut out_rx) = mpsc::channel::<Message>(32);
        let (_events_tx, events_rx) = broadcast::channel::<Value>(8);
        let streams = StreamHub::new();
        let watcher = Arc::new(pt_core::FsWatcherManager::with_debounce(
            streams.clone(),
            Duration::from_millis(50),
        ));

        let (inflight_started_tx, inflight_started_rx) = tokio::sync::oneshot::channel::<()>();
        let (inflight_release_tx, inflight_release_rx) = tokio::sync::oneshot::channel::<()>();
        let inflight_started_tx = Arc::new(StdMutex::new(Some(inflight_started_tx)));
        let inflight_release_rx = Arc::new(tokio::sync::Mutex::new(Some(inflight_release_rx)));

        let watcher_for_rpc = Arc::clone(&watcher);
        let root_for_rpc = root.clone();
        let bridge_task = tokio::spawn(bridge_with_rpc(
            BridgeSocket::Channel {
                rx: in_rx,
                tx: out_tx,
            },
            events_rx,
            streams,
            move |req| {
                let watcher = Arc::clone(&watcher_for_rpc);
                let root = root_for_rpc.clone();
                let inflight_started_tx = Arc::clone(&inflight_started_tx);
                let inflight_release_rx = Arc::clone(&inflight_release_rx);
                async move {
                    match req.get("type").and_then(Value::as_str) {
                        Some("fs_watch_start") => {
                            let delay = req
                                .get("delay_in_test")
                                .and_then(Value::as_bool)
                                .unwrap_or(false);
                            if delay {
                                if let Some(tx) =
                                    inflight_started_tx.lock().expect("lock").take()
                                {
                                    let _ = tx.send(());
                                }
                                if let Some(rx) = inflight_release_rx.lock().await.take() {
                                    let _ = rx.await;
                                }
                            }
                            let resp = tokio::task::spawn_blocking(move || {
                                watcher.start("local", &root, &[String::new()])
                            })
                            .await
                            .expect("spawn_blocking join")
                            .expect("watcher start");
                            json!({
                                "ok": true,
                                "data": {
                                    "watch_id": resp.watch_id,
                                    "stream_name": resp.stream_name,
                                }
                            })
                        }
                        Some("fs_watch_stop") => {
                            let watch_id = req
                                .get("watch_id")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            let res = tokio::task::spawn_blocking(move || watcher.stop(&watch_id))
                                .await
                                .expect("spawn_blocking join");
                            match res {
                                Ok(()) => json!({"ok": true, "data": {}}),
                                Err(err) => json!({
                                    "ok": false,
                                    "error": {"code": "watch_not_found", "message": err.to_string()}
                                }),
                            }
                        }
                        _ => json!({"ok": false, "error": {"code": "unknown", "message": "unknown"}}),
                    }
                }
            },
        ));

        // 1. Start two watches and verify both are active.
        let mut watch_ids = Vec::new();
        for id in [1u64, 2u64] {
            in_tx
                .send(Message::Text(
                    json!({"id": id, "req": {"type": "fs_watch_start", "paths": [""]}})
                        .to_string()
                        .into(),
                ))
                .await
                .expect("send fs_watch_start");
            let msg = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
                .await
                .expect("timed out waiting for fs_watch_start")
                .expect("outbound channel closed");
            let Message::Text(text) = msg else {
                panic!("expected text frame");
            };
            let parsed: Value = serde_json::from_str(&text).expect("parse start reply");
            assert_eq!(parsed["id"], id);
            assert_eq!(parsed["res"]["ok"], true);
            watch_ids.push(
                parsed["res"]["data"]["watch_id"]
                    .as_str()
                    .expect("watch_id")
                    .to_string(),
            );
        }
        assert_eq!(watcher.active_count(), 2);

        // 2. Explicitly stop the first watch; the second remains active.
        in_tx
            .send(Message::Text(
                json!({"id": 3, "req": {"type": "fs_watch_stop", "watch_id": watch_ids[0]}})
                    .to_string()
                    .into(),
            ))
            .await
            .expect("send fs_watch_stop");
        let stop_msg = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .expect("timed out waiting for fs_watch_stop")
            .expect("outbound channel closed");
        let Message::Text(stop_text) = stop_msg else {
            panic!("expected text frame");
        };
        let stop_parsed: Value = serde_json::from_str(&stop_text).expect("parse stop reply");
        assert_eq!(stop_parsed["id"], 3);
        assert_eq!(stop_parsed["res"]["ok"], true);
        assert_eq!(watcher.active_count(), 1);

        // 3. Start a third watch whose fs_watch_start is still in flight when we disconnect.
        in_tx
            .send(Message::Text(
                json!({"id": 4, "req": {"type": "fs_watch_start", "paths": [""], "delay_in_test": true}})
                    .to_string()
                    .into(),
            ))
            .await
            .expect("send delayed fs_watch_start");
        tokio::time::timeout(Duration::from_secs(2), inflight_started_rx)
            .await
            .expect("delayed fs_watch_start did not start")
            .expect("inflight_started_tx dropped");

        // 4. Disconnect without stopping watch #2 and while watch #3 is in flight.
        drop(in_tx);

        // Watch #2 must be stopped immediately on disconnect, even before watch #3 finishes.
        let deadline = Instant::now() + Duration::from_secs(2);
        while watcher.active_count() > 0 && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(
            watcher.active_count(),
            0,
            "already-owned watch should be stopped on disconnect"
        );

        // 5. Release the in-flight fs_watch_start; it will register a watch after disconnect
        // and must immediately stop it before bridge_task exits.
        let _ = inflight_release_tx.send(());
        tokio::time::timeout(Duration::from_secs(2), bridge_task)
            .await
            .expect("bridge task did not exit after in-flight watch cleanup")
            .expect("bridge task join");
        assert_eq!(
            watcher.active_count(),
            0,
            "in-flight fs_watch_start must not leak a watch after disconnect"
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn cancel_turn_priority_rpc_succeeds_while_ordinary_permits_are_saturated() {
        assert!(is_priority_rpc(
            &json!({"type": "cancel_turn", "session_key": "local:s1"})
        ));
        assert!(!is_priority_rpc(&json!({"type": "abort_turn"})));
        assert!(!is_priority_rpc(&json!({"type": "cancel_quit"})));

        let (in_tx, in_rx) = mpsc::channel::<Message>(64);
        let (out_tx, mut out_rx) = mpsc::channel::<Message>(64);
        let (_events_tx, events_rx) = broadcast::channel::<Value>(8);
        let streams = StreamHub::new();

        let (started_tx, mut started_rx) = mpsc::channel::<()>(MAX_INFLIGHT_RPCS + 4);

        let bridge_task = tokio::spawn(bridge_with_rpc(
            BridgeSocket::Channel {
                rx: in_rx,
                tx: out_tx,
            },
            events_rx,
            streams,
            move |req| {
                let started_tx = started_tx.clone();
                async move {
                    match req.get("type").and_then(Value::as_str) {
                        Some("terminal_write") => {
                            let _ = started_tx.send(()).await;
                            std::future::pending::<Value>().await
                        }
                        Some("cancel_turn") => {
                            let session_key = req
                                .get("session_key")
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            json!({"ok": true, "data": {"cancelled": session_key}})
                        }
                        _ => json!({"ok": true, "data": null}),
                    }
                }
            },
        ));

        // Saturate all ordinary RPC permits.
        for id in 1..=(MAX_INFLIGHT_RPCS as u64) {
            in_tx
                .send(Message::Text(
                    json!({"id": id, "req": {"type": "terminal_write", "terminal_id": "t1", "data": "x"}})
                        .to_string()
                        .into(),
                ))
                .await
                .expect("send terminal_write");
        }
        for _ in 0..MAX_INFLIGHT_RPCS {
            tokio::time::timeout(Duration::from_secs(2), started_rx.recv())
                .await
                .expect("ordinary rpc did not start")
                .expect("started_rx closed");
        }

        // Serialized BridgeRequest::CancelTurn wire payload must use the priority lane
        // and succeed promptly while ordinary permits are saturated.
        let cancel_turn_req = json!({
            "type": "cancel_turn",
            "session_key": "local:s1",
            "generation": 3,
            "prompt_id": "p-42",
        });
        in_tx
            .send(Message::Text(
                json!({"id": 2001, "req": cancel_turn_req})
                    .to_string()
                    .into(),
            ))
            .await
            .expect("send cancel_turn");

        let reply_msg = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .expect("timed out waiting for priority cancel_turn reply")
            .expect("outbound channel closed");
        let Message::Text(reply_text) = reply_msg else {
            panic!("expected text frame");
        };
        let reply: Value = serde_json::from_str(&reply_text).expect("parse cancel_turn reply");
        assert_eq!(reply["id"], 2001);
        assert_eq!(reply["res"]["ok"], true);
        assert_eq!(reply["res"]["data"]["cancelled"], "local:s1");

        drop(in_tx);
        tokio::time::timeout(Duration::from_secs(2), bridge_task)
            .await
            .expect("bridge task did not exit")
            .expect("bridge task join");
    }

    #[tokio::test]
    async fn disconnect_releases_owned_subscriptions_without_disturbing_newer_connection() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-headless-sub-cleanup-{}",
            Uuid::new_v4().simple()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&state_dir).expect("create state_dir");
        std::fs::create_dir_all(&sessions_v1).expect("create sessions-v1");
        std::fs::create_dir_all(&project_dir).expect("create project");
        std::fs::write(
            state_dir.join("sidebar-membership.json"),
            serde_json::to_string(&json!({
                "working_order": ["local:0wsdisc01", "local:0wsdisc02", "local:0wsdisc03"],
                "working_set": ["local:0wsdisc01", "local:0wsdisc02", "local:0wsdisc03"],
                "archived": {},
            }))
            .expect("serialize sidebar membership"),
        )
        .expect("write sidebar-membership.json");

        for session_id in ["0wsdisc01", "0wsdisc02", "0wsdisc03"] {
            let dir = sessions_v1.join(session_id);
            std::fs::create_dir_all(&dir).expect("create session dir");
            let session = json!({
                "version": 2,
                "session_id": session_id,
                "project_path": project_dir.to_string_lossy(),
                "created_at": "2026-01-01T00:00:00Z",
                "last_activity_at": "2026-01-01T00:00:00Z",
                "usage_tracking": true,
                "first_user_activity_at": Value::Null,
                "last_user_message_preview": "",
                "initial_model_name": "test-model",
                "initial_selection": {
                    "from_model": Value::Null,
                    "to_model": "test-model",
                    "reasoning_effort": "medium",
                    "assignments": {},
                    "effective_options": {},
                    "nondefault_explicit": {},
                    "quarantined": false,
                    "created_seq": 0,
                },
                "initial_facet": { "name": "default" },
                "harness_type": "simulator",
                "inferred_title": session_id,
                "parent_session_id": {"kind": "standalone"},
            });
            std::fs::write(
                dir.join("session.json"),
                format!("{}\n", serde_json::to_string(&session).expect("serialize")),
            )
            .expect("write session.json");
        }

        let core = Arc::new(
            Core::with_options(CoreOptions {
                app_mode: AppMode::HeadlessDev,
                state_dir_override: Some(state_dir),
                polytoken_data_dir_override: Some(data_dir),
                polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
                ..CoreOptions::default()
            })
            .await
            .expect("create shared core"),
        );

        let (inflight_started_tx, inflight_started_rx) = tokio::sync::oneshot::channel::<()>();
        let inflight_started_tx = Arc::new(StdMutex::new(Some(inflight_started_tx)));

        // Connection 1 (older epoch).
        let (in_tx1, in_rx1) = mpsc::channel::<Message>(32);
        let (out_tx1, mut out_rx1) = mpsc::channel::<Message>(32);
        let core1 = Arc::clone(&core);
        let inflight_tx = Arc::clone(&inflight_started_tx);
        let bridge1 = tokio::spawn(bridge_with_rpc(
            BridgeSocket::Channel {
                rx: in_rx1,
                tx: out_tx1,
            },
            core1.subscribe(),
            core1.streams().clone(),
            move |req| {
                let core = Arc::clone(&core1);
                let inflight_tx = Arc::clone(&inflight_tx);
                async move {
                    if req.get("type").and_then(Value::as_str) == Some("subscribe_session")
                        && req.get("session_key").and_then(Value::as_str) == Some("local:0wsdisc03")
                    {
                        if let Some(tx) = inflight_tx.lock().expect("lock").take() {
                            let _ = tx.send(());
                        }
                        // Stay pending so disconnect aborts this in-flight subscribe_session.
                        std::future::pending::<Value>().await
                    } else {
                        core.rpc(req).await
                    }
                }
            },
        ));

        // Connection 2 (newer epoch) sharing the exact same Core.
        let (in_tx2, in_rx2) = mpsc::channel::<Message>(32);
        let (out_tx2, mut out_rx2) = mpsc::channel::<Message>(32);
        let core2 = Arc::clone(&core);
        let bridge2 = tokio::spawn(bridge_with_rpc(
            BridgeSocket::Channel {
                rx: in_rx2,
                tx: out_tx2,
            },
            core2.subscribe(),
            core2.streams().clone(),
            move |req| {
                let core = Arc::clone(&core2);
                async move { core.rpc(req).await }
            },
        ));

        async fn rpc_roundtrip(
            tx: &mpsc::Sender<Message>,
            rx: &mut mpsc::Receiver<Message>,
            id: u64,
            req: Value,
        ) -> Value {
            tx.send(Message::Text(json!({"id": id, "req": req}).to_string().into()))
                .await
                .expect("send rpc");
            loop {
                let msg = tokio::time::timeout(Duration::from_secs(3), rx.recv())
                    .await
                    .expect("timed out waiting for rpc reply")
                    .expect("channel closed");
                let Message::Text(text) = msg else {
                    continue;
                };
                let parsed: Value = serde_json::from_str(&text).expect("parse json");
                if parsed.get("id").and_then(Value::as_u64) == Some(id) {
                    return parsed["res"].clone();
                }
            }
        }

        let boot1 = rpc_roundtrip(&in_tx1, &mut out_rx1, 1, json!({"type": "get_bootstrap"})).await;
        assert_eq!(boot1["ok"], json!(true));
        let epoch1 = boot1["data"]["client_epoch"].as_u64().expect("epoch1");

        let boot2 = rpc_roundtrip(&in_tx2, &mut out_rx2, 1, json!({"type": "get_bootstrap"})).await;
        assert_eq!(boot2["ok"], json!(true));
        let epoch2 = boot2["data"]["client_epoch"].as_u64().expect("epoch2");
        assert!(epoch2 > epoch1);

        // Connection 1 subscribes to 0wsdisc01 and 0wsdisc02.
        let sub1_a = rpc_roundtrip(
            &in_tx1,
            &mut out_rx1,
            2,
            json!({
                "type": "subscribe_session",
                "session_key": "local:0wsdisc01",
                "client_epoch": epoch1,
                "generation": 1,
            }),
        )
        .await;
        assert_eq!(sub1_a["ok"], json!(true), "sub1_a: {sub1_a}");

        let sub1_b = rpc_roundtrip(
            &in_tx1,
            &mut out_rx1,
            3,
            json!({
                "type": "subscribe_session",
                "session_key": "local:0wsdisc02",
                "client_epoch": epoch1,
                "generation": 1,
            }),
        )
        .await;
        assert_eq!(sub1_b["ok"], json!(true), "sub1_b: {sub1_b}");

        // Connection 1 starts an in-flight subscribe_session for 0wsdisc03.
        in_tx1
            .send(Message::Text(
                json!({
                    "id": 4,
                    "req": {
                        "type": "subscribe_session",
                        "session_key": "local:0wsdisc03",
                        "client_epoch": epoch1,
                        "generation": 1,
                    }
                })
                .to_string()
                .into(),
            ))
            .await
            .expect("send inflight subscribe");
        tokio::time::timeout(Duration::from_secs(2), inflight_started_rx)
            .await
            .expect("inflight subscribe did not start")
            .expect("inflight_started_tx dropped");

        // Connection 2 takes over ownership of 0wsdisc02 with newer epoch2.
        let sub2_b = rpc_roundtrip(
            &in_tx2,
            &mut out_rx2,
            2,
            json!({
                "type": "subscribe_session",
                "session_key": "local:0wsdisc02",
                "client_epoch": epoch2,
                "generation": 1,
            }),
        )
        .await;
        assert_eq!(sub2_b["ok"], json!(true), "sub2_b: {sub2_b}");

        // Disconnect Connection 1.
        drop(in_tx1);
        tokio::time::timeout(Duration::from_secs(3), bridge1)
            .await
            .expect("bridge1 did not exit on disconnect")
            .expect("bridge1 join");

        // 1. 0wsdisc01 must be released on the shared Core: retrying (epoch1, 1) is rejected.
        let retry_a = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": "local:0wsdisc01",
                "client_epoch": epoch1,
                "generation": 1,
            }))
            .await;
        assert_eq!(retry_a["ok"], json!(false));
        assert_eq!(retry_a["error"]["code"], json!("subscription_cancelled"));

        // 2. 0wsdisc03 (in-flight on disconnect) must also be released on the shared Core.
        let retry_c = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": "local:0wsdisc03",
                "client_epoch": epoch1,
                "generation": 1,
            }))
            .await;
        assert_eq!(retry_c["ok"], json!(false));
        assert_eq!(retry_c["error"]["code"], json!("subscription_cancelled"));

        // 3. 0wsdisc02 must NOT have been disturbed by Connection 1's disconnect:
        // Connection 2's (epoch2, 1) is still Acquired (re-subscribing with the same tuple
        // succeeds, whereas it would be rejected with subscription_cancelled if released).
        let verify_b = rpc_roundtrip(
            &in_tx2,
            &mut out_rx2,
            3,
            json!({
                "type": "subscribe_session",
                "session_key": "local:0wsdisc02",
                "client_epoch": epoch2,
                "generation": 1,
            }),
        )
        .await;
        assert_eq!(
            verify_b["ok"],
            json!(true),
            "disconnecting older connection must not release newer connection's subscription: {verify_b}"
        );

        // 4. Disconnecting Connection 2 now cleanly releases 0wsdisc02.
        drop(in_tx2);
        tokio::time::timeout(Duration::from_secs(3), bridge2)
            .await
            .expect("bridge2 did not exit on disconnect")
            .expect("bridge2 join");

        let retry_b_after_conn2 = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": "local:0wsdisc02",
                "client_epoch": epoch2,
                "generation": 1,
            }))
            .await;
        assert_eq!(retry_b_after_conn2["ok"], json!(false));
        assert_eq!(
            retry_b_after_conn2["error"]["code"],
            json!("subscription_cancelled")
        );

        drop(core);
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn failed_subscribe_session_retains_tracking_and_conditionally_releases_on_disconnect() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-headless-failed-sub-cleanup-{}",
            Uuid::new_v4().simple()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&state_dir).expect("create state_dir");
        std::fs::create_dir_all(&sessions_v1).expect("create sessions-v1");
        std::fs::create_dir_all(&project_dir).expect("create project");

        // Allocate an ephemeral port and drop the listener immediately so the session's
        // record.json has a live PID (our test process) but connecting fails with transport_error.
        let closed_port = {
            let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("bind");
            listener.local_addr().expect("local_addr").port()
        };

        for session_id in ["0wsfail01", "0wsfail02"] {
            let dir = sessions_v1.join(session_id);
            std::fs::create_dir_all(&dir).expect("create session dir");
            let cred_path = dir.join("credential.json");
            std::fs::write(
                &cred_path,
                serde_json::to_string(&json!({
                    "version": 1,
                    "kind": "polytoken-daemon-credential",
                    "token": "test-token",
                }))
                .expect("serialize credential"),
            )
            .expect("write credential.json");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&cred_path, std::fs::Permissions::from_mode(0o600))
                    .expect("chmod credential");
            }
            let record = json!({
                "session_id": session_id,
                "pid": std::process::id(),
                "port": closed_port,
                "project_path": project_dir.to_string_lossy(),
                "parent_session_id": {"kind": "standalone"},
                "started_at": "2026-01-01T00:00:00Z",
                "last_heartbeat_at": "2026-01-01T00:00:00Z",
                "model": "test-model",
                "session_title": session_id,
                "credential_file_path": cred_path.to_string_lossy(),
            });
            std::fs::write(
                dir.join("record.json"),
                format!("{}\n", serde_json::to_string(&record).expect("serialize record")),
            )
            .expect("write record.json");
            let session = json!({
                "version": 2,
                "session_id": session_id,
                "project_path": project_dir.to_string_lossy(),
                "created_at": "2026-01-01T00:00:00Z",
                "last_activity_at": "2026-01-01T00:00:00Z",
                "usage_tracking": true,
                "first_user_activity_at": Value::Null,
                "last_user_message_preview": "",
                "initial_model_name": "test-model",
                "initial_selection": {
                    "from_model": Value::Null,
                    "to_model": "test-model",
                    "reasoning_effort": "medium",
                    "assignments": {},
                    "effective_options": {},
                    "nondefault_explicit": {},
                    "quarantined": false,
                    "created_seq": 0,
                },
                "initial_facet": { "name": "default" },
                "harness_type": "simulator",
                "inferred_title": session_id,
                "parent_session_id": {"kind": "standalone"},
            });
            std::fs::write(
                dir.join("session.json"),
                format!("{}\n", serde_json::to_string(&session).expect("serialize session")),
            )
            .expect("write session.json");
        }

        let core = Arc::new(
            Core::with_options(CoreOptions {
                app_mode: AppMode::HeadlessDev,
                state_dir_override: Some(state_dir),
                polytoken_data_dir_override: Some(data_dir),
                polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
                ..CoreOptions::default()
            })
            .await
            .expect("create shared core"),
        );

        let (in_tx1, in_rx1) = mpsc::channel::<Message>(32);
        let (out_tx1, mut out_rx1) = mpsc::channel::<Message>(32);
        let core1 = Arc::clone(&core);
        let bridge1 = tokio::spawn(bridge_with_rpc(
            BridgeSocket::Channel {
                rx: in_rx1,
                tx: out_tx1,
            },
            core1.subscribe(),
            core1.streams().clone(),
            move |req| {
                let core = Arc::clone(&core1);
                async move { core.rpc(req).await }
            },
        ));

        let (in_tx2, in_rx2) = mpsc::channel::<Message>(32);
        let (out_tx2, mut out_rx2) = mpsc::channel::<Message>(32);
        let core2 = Arc::clone(&core);
        let bridge2 = tokio::spawn(bridge_with_rpc(
            BridgeSocket::Channel {
                rx: in_rx2,
                tx: out_tx2,
            },
            core2.subscribe(),
            core2.streams().clone(),
            move |req| {
                let core = Arc::clone(&core2);
                async move { core.rpc(req).await }
            },
        ));

        async fn rpc_roundtrip(
            tx: &mpsc::Sender<Message>,
            rx: &mut mpsc::Receiver<Message>,
            id: u64,
            req: Value,
        ) -> Value {
            tx.send(Message::Text(json!({"id": id, "req": req}).to_string().into()))
                .await
                .expect("send rpc");
            loop {
                let msg = tokio::time::timeout(Duration::from_secs(3), rx.recv())
                    .await
                    .expect("timed out waiting for rpc reply")
                    .expect("channel closed");
                let Message::Text(text) = msg else {
                    continue;
                };
                let parsed: Value = serde_json::from_str(&text).expect("parse json");
                if parsed.get("id").and_then(Value::as_u64) == Some(id) {
                    return parsed["res"].clone();
                }
            }
        }

        let boot1 = rpc_roundtrip(&in_tx1, &mut out_rx1, 1, json!({"type": "get_bootstrap"})).await;
        let epoch1 = boot1["data"]["client_epoch"].as_u64().expect("epoch1");
        let boot2 = rpc_roundtrip(&in_tx2, &mut out_rx2, 1, json!({"type": "get_bootstrap"})).await;
        let epoch2 = boot2["data"]["client_epoch"].as_u64().expect("epoch2");
        assert!(epoch2 > epoch1);

        // Connection 1 attempts subscribe_session on 0wsfail01 and 0wsfail02; both fail
        // transiently with transport_error AFTER Core has recorded ownership and intent.
        for (id, key) in [(2, "local:0wsfail01"), (3, "local:0wsfail02")] {
            let res = rpc_roundtrip(
                &in_tx1,
                &mut out_rx1,
                id,
                json!({
                    "type": "subscribe_session",
                    "session_key": key,
                    "client_epoch": epoch1,
                    "generation": 1,
                }),
            )
            .await;
            assert_eq!(res["ok"], json!(false), "expected transient failure for {key}: {res}");
            assert_eq!(res["error"]["code"], json!("transport_error"), "res: {res}");
        }

        // Connection 2 takes over ownership of 0wsfail02 with newer epoch2 (also failing
        // transiently, leaving (epoch2, 1) as the active owner on Core).
        let sub2 = rpc_roundtrip(
            &in_tx2,
            &mut out_rx2,
            2,
            json!({
                "type": "subscribe_session",
                "session_key": "local:0wsfail02",
                "client_epoch": epoch2,
                "generation": 1,
            }),
        )
        .await;
        assert_eq!(sub2["ok"], json!(false));
        assert_eq!(sub2["error"]["code"], json!("transport_error"));

        // Before Connection 1 disconnects, retrying (epoch1, 1) on 0wsfail01 is still owned
        // (not released), so Core attempts startup again and returns transport_error, not
        // subscription_cancelled.
        let before_disconnect = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": "local:0wsfail01",
                "client_epoch": epoch1,
                "generation": 1,
            }))
            .await;
        assert_eq!(before_disconnect["error"]["code"], json!("transport_error"));

        // Disconnect Connection 1: it must still issue the conditional unsubscribe_session
        // for its failed subscribe_session attempts.
        drop(in_tx1);
        tokio::time::timeout(Duration::from_secs(3), bridge1)
            .await
            .expect("bridge1 did not exit on disconnect")
            .expect("bridge1 join");

        // 0wsfail01's intent must now be released on Core: retrying (epoch1, 1) is rejected
        // with subscription_cancelled.
        let after_disconnect = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": "local:0wsfail01",
                "client_epoch": epoch1,
                "generation": 1,
            }))
            .await;
        assert_eq!(after_disconnect["ok"], json!(false));
        assert_eq!(
            after_disconnect["error"]["code"],
            json!("subscription_cancelled"),
            "failed subscribe_session intent must be released on disconnect: {after_disconnect}"
        );

        // 0wsfail02 was taken over by Connection 2 (epoch2, 1), so Connection 1's conditional
        // release must NOT have disturbed Connection 2's ownership: retrying (epoch2, 1) still
        // hits transport_error rather than subscription_cancelled.
        let conn2_still_owned = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": "local:0wsfail02",
                "client_epoch": epoch2,
                "generation": 1,
            }))
            .await;
        assert_eq!(
            conn2_still_owned["error"]["code"],
            json!("transport_error"),
            "disconnecting older connection must not release newer connection's failed subscribe intent: {conn2_still_owned}"
        );

        // Disconnecting Connection 2 now releases 0wsfail02.
        drop(in_tx2);
        tokio::time::timeout(Duration::from_secs(3), bridge2)
            .await
            .expect("bridge2 did not exit on disconnect")
            .expect("bridge2 join");

        let after_conn2 = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": "local:0wsfail02",
                "client_epoch": epoch2,
                "generation": 1,
            }))
            .await;
        assert_eq!(after_conn2["ok"], json!(false));
        assert_eq!(
            after_conn2["error"]["code"],
            json!("subscription_cancelled")
        );

        drop(core);
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn subscription_cancelled_retains_tagged_tracking_and_conditionally_releases_on_disconnect()
    {
        // Models Core's per-session subscription ownership `(client_epoch, generation)`:
        // - `local:superseded`: Connection 1's `(1, 1)` acquire was accepted and retained,
        //   then reconciliation superseded startup and returned `subscription_cancelled`.
        // - `local:owned_by_newer`: Connection 2 already holds `(2, 1)`; Connection 1's
        //   `(1, 1)` subscribe was pre-rejected with `subscription_cancelled`.
        // - `local:untagged_cancelled`: untagged subscribe failed with `subscription_cancelled`
        //   and must NOT trigger an unconditional unsubscribe on disconnect.
        let owners: Arc<StdMutex<HashMap<String, (u64, u64)>>> = Arc::new(StdMutex::new(
            HashMap::from([
                ("local:superseded".to_string(), (1, 1)),
                ("local:owned_by_newer".to_string(), (2, 1)),
                ("local:untagged_cancelled".to_string(), (2, 1)),
            ]),
        ));
        let recorded_unsubs: Arc<StdMutex<Vec<Value>>> = Arc::new(StdMutex::new(Vec::new()));

        let (events_tx, events_rx) = broadcast::channel::<Value>(16);
        let _keep_events_tx = events_tx;
        let streams = StreamHub::new();

        let (in_tx, in_rx) = mpsc::channel::<Message>(32);
        let (out_tx, mut out_rx) = mpsc::channel::<Message>(32);

        let owners_rpc = Arc::clone(&owners);
        let unsubs_rpc = Arc::clone(&recorded_unsubs);
        let bridge = tokio::spawn(bridge_with_rpc(
            BridgeSocket::Channel {
                rx: in_rx,
                tx: out_tx,
            },
            events_rx,
            streams,
            move |req| {
                let owners = Arc::clone(&owners_rpc);
                let unsubs = Arc::clone(&unsubs_rpc);
                async move {
                    match req.get("type").and_then(Value::as_str) {
                        Some("subscribe_session") => json!({
                            "ok": false,
                            "error": {
                                "code": "subscription_cancelled",
                                "message": "cancelled or superseded",
                                "retryable": false,
                            }
                        }),
                        Some("unsubscribe_session") => {
                            unsubs.lock().expect("unsubs lock").push(req.clone());
                            if let Some(key) = req.get("session_key").and_then(Value::as_str) {
                                let incoming = match (
                                    req.get("client_epoch").and_then(Value::as_u64),
                                    req.get("generation").and_then(Value::as_u64),
                                ) {
                                    (Some(e), Some(g)) => Some((e, g)),
                                    _ => None,
                                };
                                let mut map = owners.lock().expect("owners lock");
                                match (map.get(key).copied(), incoming) {
                                    (Some(existing), Some(inc)) if inc >= existing => {
                                        map.remove(key);
                                    }
                                    (Some(_), None) => {
                                        map.remove(key);
                                    }
                                    _ => {}
                                }
                            }
                            json!({"ok": true, "data": {}})
                        }
                        _ => json!({"ok": true, "data": {}}),
                    }
                }
            },
        ));

        async fn rpc_roundtrip(
            tx: &mpsc::Sender<Message>,
            rx: &mut mpsc::Receiver<Message>,
            id: u64,
            req: Value,
        ) -> Value {
            tx.send(Message::Text(json!({"id": id, "req": req}).to_string().into()))
                .await
                .expect("send rpc");
            loop {
                let msg = tokio::time::timeout(Duration::from_secs(3), rx.recv())
                    .await
                    .expect("timed out waiting for rpc reply")
                    .expect("channel closed");
                let Message::Text(text) = msg else {
                    continue;
                };
                let parsed: Value = serde_json::from_str(&text).expect("parse json");
                if parsed.get("id").and_then(Value::as_u64) == Some(id) {
                    return parsed["res"].clone();
                }
            }
        }

        // 1. Tagged subscribe returning `subscription_cancelled` after accepted acquire.
        let r1 = rpc_roundtrip(
            &in_tx,
            &mut out_rx,
            1,
            json!({
                "type": "subscribe_session",
                "session_key": "local:superseded",
                "client_epoch": 1,
                "generation": 1,
            }),
        )
        .await;
        assert_eq!(r1["error"]["code"], json!("subscription_cancelled"));

        // 2. Tagged subscribe pre-rejected because a newer connection holds (2, 1).
        let r2 = rpc_roundtrip(
            &in_tx,
            &mut out_rx,
            2,
            json!({
                "type": "subscribe_session",
                "session_key": "local:owned_by_newer",
                "client_epoch": 1,
                "generation": 1,
            }),
        )
        .await;
        assert_eq!(r2["error"]["code"], json!("subscription_cancelled"));

        // 3. Untagged subscribe returning `subscription_cancelled` must be dropped.
        let r3 = rpc_roundtrip(
            &in_tx,
            &mut out_rx,
            3,
            json!({
                "type": "subscribe_session",
                "session_key": "local:untagged_cancelled",
            }),
        )
        .await;
        assert_eq!(r3["error"]["code"], json!("subscription_cancelled"));

        // Disconnect WebSocket.
        drop(in_tx);
        tokio::time::timeout(Duration::from_secs(3), bridge)
            .await
            .expect("bridge did not exit on disconnect")
            .expect("bridge join");

        // `local:superseded` must have been released cleanly by conditional unsubscribe(1, 1).
        let remaining_owners = owners.lock().expect("owners lock");
        assert!(
            !remaining_owners.contains_key("local:superseded"),
            "superseded accepted subscription must be released on disconnect"
        );
        // `local:owned_by_newer` must remain owned by newer connection (2, 1).
        assert_eq!(
            remaining_owners.get("local:owned_by_newer").copied(),
            Some((2, 1)),
            "conditional disconnect release for stale (1, 1) must not disturb newer (2, 1)"
        );
        // `local:untagged_cancelled` must NOT have received an unconditional unsubscribe.
        assert_eq!(
            remaining_owners.get("local:untagged_cancelled").copied(),
            Some((2, 1)),
            "untagged cancelled subscribe must not emit unconditional unsubscribe on disconnect"
        );
        let unsubs = recorded_unsubs.lock().expect("unsubs lock");
        assert!(
            !unsubs
                .iter()
                .any(|u| u.get("session_key").and_then(Value::as_str)
                    == Some("local:untagged_cancelled")),
            "expected no unsubscribe_session for untagged cancelled subscribe: {unsubs:?}"
        );
    }
}

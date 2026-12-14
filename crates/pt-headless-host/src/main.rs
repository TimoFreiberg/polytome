//! Development bridge. Never embedded in the desktop app.
use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Query, State,
    },
    http::{header, HeaderMap, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Redirect, Response},
    routing::get,
    Router,
};
use clap::Parser;
use pt_core::{AppMode, Core, CoreOptions};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{net::SocketAddr, path::PathBuf, sync::Arc};
use tokio::{net::TcpListener, sync::broadcast::error::RecvError};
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
struct Request {
    id: u64,
    req: Value,
}
async fn bridge(mut sock: WebSocket, core: Arc<Core>) {
    let mut events = core.subscribe();
    loop {
        let out = tokio::select! {
        frame=sock.recv()=>match frame{
        Some(Ok(Message::Text(data)))=>{
        let Ok(Request{id,req})=serde_json::from_str(&data) else{break};
        json!({"id":id,"res":core.rpc(req).await})
        }
        Some(Ok(Message::Pong(_)|Message::Ping(_)))=>continue,
        _=>break,
        },
        event=events.recv()=>match event{
        Ok(event)=>json!({"event":event}),
        Err(RecvError::Lagged(_))=>break,
        Err(RecvError::Closed)=>break,
        }};
        if sock
            .send(Message::Text(out.to_string().into()))
            .await
            .is_err()
        {
            break;
        }
    }
}
fn app(host: Host, dist: PathBuf) -> Router {
    let addr = host.addr;
    Router::new().route("/api/bridge",get(upgrade)).route("/__pt_boot",get(bootstrap))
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
#[tokio::main]
async fn main() -> anyhow::Result<()> {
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

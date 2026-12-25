//! Tailnet-only host. Both loopback ports must be behind Tailscale Serve.
mod auth;
mod rpc;
#[cfg(test)]
mod tests;

use anyhow::ensure;
use axum::{
    extract::{Query, Request, State, WebSocketUpgrade},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    middleware::{self, Next},
    response::{Html, IntoResponse, Redirect, Response},
    routing::get,
    Router,
};
use clap::Parser;
use pt_core::{sandbox::SandboxHost, Core, CoreOptions};
use serde::Deserialize;
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio::net::TcpListener;
use tower_http::services::{ServeDir, ServeFile};

#[derive(Parser)]
struct Args {
    #[arg(long, default_value_t = 8787)]
    port: u16,
    #[arg(long, default_value_t = 8788)]
    artifact_port: u16,
    #[arg(long)]
    public_origin: String,
    #[arg(long)]
    artifact_origin: String,
    #[arg(long)]
    allow_tailscale_user: String,
    #[arg(long)]
    state_dir: PathBuf,
    #[arg(long, default_value = "ui/dist")]
    dist: PathBuf,
    #[arg(long)]
    helper_dir: Option<PathBuf>,
}

struct Policy {
    public: String,
    artifact: String,
    login: String,
    scope: String,
    devices: auth::Devices,
}

fn authority(origin: &str) -> &str {
    origin.strip_prefix("https://").unwrap()
}

fn validate_origin(origin: &str) -> anyhow::Result<()> {
    let url = url::Url::parse(origin)?;
    ensure!(
        url.scheme() == "https"
            && url.origin().ascii_serialization() == origin
            && url
                .domain()
                .is_some_and(|s| s.split('.').all(|label| !label.is_empty()
                    && label
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || c == b'-')))
            && url.port() != Some(0),
        "Expected a canonical HTTPS DNS origin without a trailing slash"
    );
    Ok(())
}

fn exact(h: &HeaderMap, key: &str, value: &str) -> bool {
    let mut values = h.get_all(key).iter();
    values.next().is_some_and(|v| v == value) && values.next().is_none()
}

impl Policy {
    fn new(args: &Args) -> anyhow::Result<(Arc<Self>, String)> {
        validate_origin(&args.public_origin)?;
        validate_origin(&args.artifact_origin)?;
        ensure!(
            args.public_origin != args.artifact_origin,
            "Artifacts require a separate origin"
        );
        let login = &args.allow_tailscale_user;
        ensure!(
            !login.is_empty() && login.bytes().all(|b| b.is_ascii_graphic() && b != b','),
            "Invalid login"
        );
        let (devices, token) = auth::Devices::new(args.state_dir.join("devices"))?;
        Ok((
            Arc::new(Self {
                public: args.public_origin.clone(),
                artifact: args.artifact_origin.clone(),
                login: login.clone(),
                scope: format!("{}\0{}", args.public_origin, login),
                devices,
            }),
            token,
        ))
    }

    fn trusted(&self, req: &Request, artifact: bool) -> bool {
        let h = req.headers();
        let origin = if artifact {
            &self.artifact
        } else {
            &self.public
        };
        if !exact(h, "host", authority(origin)) || !exact(h, "tailscale-user-login", &self.login) {
            return false;
        }
        // Browsers omit Origin on GET navigations and many same-origin asset
        // loads. Require Fetch Metadata in its place, never for upgrades or POST.
        if h.contains_key(header::ORIGIN) {
            return exact(h, "origin", origin);
        }
        matches!(*req.method(), Method::GET | Method::HEAD)
            && !h.contains_key(header::UPGRADE)
            && req.uri().path() != "/api/bridge"
            && (exact(h, "sec-fetch-site", "same-origin")
                || exact(h, "sec-fetch-mode", "navigate")
                || (artifact && exact(h, "sec-fetch-mode", "no-cors")))
    }

    fn protect(self: &Arc<Self>, router: Router, artifact: bool) -> Router {
        let policy = self.clone();
        let csp: HeaderValue = if artifact {
            format!("sandbox allow-scripts; frame-ancestors {}", self.public)
        } else {
            format!("default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob:; manifest-src 'self'; worker-src 'self'; connect-src {} wss://{}; frame-src {}; frame-ancestors 'none'; form-action 'self'; base-uri 'none'; object-src 'none'", self.public, authority(&self.public), self.artifact)
        }.parse().unwrap();
        router.layer(middleware::from_fn(move |req: Request, next: Next| {
            let policy = policy.clone();
            let csp = csp.clone();
            async move {
                // Artifact requests carry a scoped, expiring core ticket in the
                // path. Never forward cookies to untrusted content handlers.
                if !policy.trusted(&req, artifact)
                    || (!artifact
                        && req.uri().path() != "/pair"
                        && !policy.devices.accepts(&policy.scope, req.headers()).await)
                {
                    return StatusCode::FORBIDDEN.into_response();
                }
                // A no-referrer form POST sends Origin: null in WebKit. Keep
                // the pairing URL secret while preserving its exact origin.
                let referrer = if req.uri().path() == "/pair" {
                    "strict-origin"
                } else {
                    "no-referrer"
                };
                let mut req = req;
                req.headers_mut().remove(header::COOKIE);
                let mut response = next.run(req).await;
                let headers = response.headers_mut();
                headers.append(header::CONTENT_SECURITY_POLICY, csp);
                headers.insert(header::REFERRER_POLICY, HeaderValue::from_static(referrer));
                headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                headers.insert(
                    header::X_CONTENT_TYPE_OPTIONS,
                    HeaderValue::from_static("nosniff"),
                );
                response
            }
        }))
    }

    fn sandbox(self: &Arc<Self>, port: u16) -> SandboxHost {
        let policy = self.clone();
        SandboxHost {
            port,
            wrap: Arc::new(move |app| policy.protect(app, true)),
        }
    }
}

#[derive(Deserialize)]
struct Pair {
    token: String,
}

async fn pair(
    State(policy): State<Arc<Policy>>,
    method: Method,
    Query(pair): Query<Pair>,
) -> Response {
    if method != Method::POST {
        if !policy.devices.valid(&pair.token) {
            return StatusCode::FORBIDDEN.into_response();
        }
        return Html(r#"<!doctype html><meta name="viewport" content="width=device-width"><title>Pair Polytome</title><form method="post"><button>Pair this device with Polytome</button></form>"#).into_response();
    }
    match policy.devices.pair(&pair.token, &policy.scope).await {
        Ok(cookie) => ([(header::SET_COOKIE, cookie)], Redirect::to("/mobile")).into_response(),
        Err(auth::PairError::Forbidden) => StatusCode::FORBIDDEN.into_response(),
        Err(auth::PairError::Persist) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to persist paired device credentials; retry pairing.",
        )
            .into_response(),
    }
}

fn app(policy: Arc<Policy>, core: Arc<Core>, dist: &Path) -> Router {
    let mobile = dist.join("mobile.html");
    let entry = if mobile.is_file() {
        mobile
    } else {
        dist.join("index.html")
    };
    let router = Router::new()
        .route("/pair", get(pair).post(pair))
        .route(
            "/api/bridge",
            get(
                move |State(policy): State<Arc<Policy>>, ws: WebSocketUpgrade| async move {
                    ws.max_message_size(32 * 1024 * 1024)
                        .on_upgrade(move |sock| {
                            pt_headless_host::bridge(sock, core, move |core, req| {
                                let policy = policy.clone();
                                async move { rpc::dispatch(&core, req, &policy.artifact).await }
                            })
                        })
                },
            ),
        )
        .route_service("/mobile", ServeFile::new(entry))
        .fallback_service(ServeDir::new(dist))
        .with_state(policy.clone());
    policy.protect(router, false)
}

// Read only desktop SSH settings. Loading a second writable ClientStore at
// the desktop path could migrate or quarantine live operator state.
async fn import_hosts(desktop: &Path, state: &Path) -> anyhow::Result<()> {
    #[derive(Deserialize, Default)]
    struct Settings {
        #[serde(default)]
        preferences: pt_bridge::PartialClientPreferences,
    }
    let hosts = match tokio::fs::read(desktop.join("client-store.json")).await {
        Ok(bytes) => serde_json::from_slice::<Settings>(&bytes)?
            .preferences
            .ssh_hosts
            .unwrap_or_default(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => vec![],
        Err(e) => return Err(e.into()),
    };
    let store = pt_core::store::AsyncClientStore::load(state.to_owned()).await?;
    if store.ssh_hosts() != hosts {
        store
            .save_preferences(pt_bridge::PartialClientPreferences {
                ssh_hosts: Some(hosts),
                ..Default::default()
            })
            .await?;
    }
    Ok(())
}

fn main() -> anyhow::Result<()> {
    if let Some(code) = pt_core::maybe_run_env_probe_cli() {
        std::process::exit(code);
    }
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?
        .block_on(run(Args::parse()))
}

async fn run(args: Args) -> anyhow::Result<()> {
    ensure!(
        args.dist.join("index.html").is_file(),
        "Build ui/dist first"
    );
    let desktop = pt_core::default_state_dir();
    std::fs::create_dir_all(&args.state_dir)?;
    let state = args.state_dir.canonicalize()?;
    ensure!(
        state != desktop
            && desktop.canonicalize().ok().as_ref() != Some(&state)
            && !state.starts_with(args.dist.canonicalize()?),
        "Use a private remote state directory"
    );
    let (policy, token) = Policy::new(&args)?;
    let listener = TcpListener::bind(("127.0.0.1", args.port)).await?;
    import_hosts(&desktop, &state).await?;
    let core = Arc::new(
        Core::with_options(CoreOptions {
            state_dir_override: Some(state),
            sandbox_host: Some(policy.sandbox(args.artifact_port)),
            helper_dir: args.helper_dir,
            ..Default::default()
        })
        .await?,
    );
    println!(
        "App {} | artifacts 127.0.0.1:{}",
        listener.local_addr()?,
        core.sandbox_port()
    );
    println!(
        "Pair once within 10 minutes: {}/pair?token={token}",
        policy.public
    );
    axum::serve(listener, app(policy, core, &args.dist)).await?;
    Ok(())
}

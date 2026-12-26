//! Tailnet-only host. Both loopback ports must be behind Tailscale Serve.
mod assets;
mod auth;
mod config;
mod control;
mod qr;
mod rpc;
mod service;
mod tailscale;
#[cfg(test)]
mod tests;
mod updater;

use anyhow::{anyhow, bail, ensure, Context, Result};
use axum::{
    extract::{Query, Request, State, WebSocketUpgrade},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    middleware::{self, Next},
    response::{Html, IntoResponse, Redirect, Response},
    routing::get,
    Router,
};
use clap::{Parser, Subcommand};
use pt_core::{sandbox::SandboxHost, Core, CoreOptions};
use serde::Deserialize;
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::net::TcpListener;

#[derive(Parser)]
#[command(
    name = "pt-remote-host",
    about = "Tailnet-only remote host for Polytome Phone PWA"
)]
struct Cli {
    #[command(subcommand)]
    command: Option<Command>,

    #[command(flatten)]
    serve: Args,
}

#[derive(Subcommand)]
enum Command {
    /// Configure Tailscale Serve, install the background user service, and print a pairing QR code
    Setup(SetupArgs),
    /// Mint a fresh 10-minute pairing link and QR code from the running host
    Pair(PairArgs),
    /// Show status of the running host
    Status(StateDirArg),
    /// Stop and remove the background user service and its Tailscale Serve ports
    Uninstall(UninstallArgs),
}

#[derive(Parser, Clone)]
struct StateDirArg {
    /// Private state directory (defaults to ~/.local/state/pt-remote-host)
    #[arg(long)]
    state_dir: Option<PathBuf>,
}

#[derive(Parser)]
struct PairArgs {
    #[arg(long)]
    state_dir: Option<PathBuf>,
    /// Do not print a terminal QR code
    #[arg(long)]
    no_qr: bool,
}

#[derive(Parser)]
struct UninstallArgs {
    #[arg(long)]
    state_dir: Option<PathBuf>,
    /// Also delete owned files in the state directory (requires config.json marker)
    #[arg(long)]
    purge: bool,
}

#[derive(Parser)]
struct SetupArgs {
    /// Loopback port for the main app listener (auto-picks a free port >= 8787 if omitted)
    #[arg(long)]
    port: Option<u16>,
    /// Loopback port for the isolated artifact listener (auto-picks a free port >= 8787 if omitted)
    #[arg(long)]
    artifact_port: Option<u16>,
    /// Tailscale Serve HTTPS port for the main app (auto-picks a free port >= 8443 if omitted)
    #[arg(long)]
    https_port: Option<u16>,
    /// Tailscale Serve HTTPS port for isolated artifacts (auto-picks a free port >= 8444 if omitted)
    #[arg(long)]
    artifact_https_port: Option<u16>,
    /// Allowlisted Tailscale login (auto-detected from `tailscale status --json` if omitted)
    #[arg(long)]
    allow_tailscale_user: Option<String>,
    /// Private state directory (defaults to ~/.local/state/pt-remote-host)
    #[arg(long)]
    state_dir: Option<PathBuf>,
    /// Optional path to built ui/dist (not needed when built with embedded UI)
    #[arg(long)]
    dist: Option<PathBuf>,
    #[arg(long)]
    helper_dir: Option<PathBuf>,
    /// Save config only; skip installing the user service and publishing Tailscale Serve routes
    #[arg(long)]
    no_service: bool,
    /// Do not print a terminal QR code
    #[arg(long)]
    no_qr: bool,
}

#[derive(Parser, Clone)]
struct Args {
    #[arg(long)]
    port: Option<u16>,
    #[arg(long)]
    artifact_port: Option<u16>,
    #[arg(long)]
    public_origin: Option<String>,
    #[arg(long)]
    artifact_origin: Option<String>,
    #[arg(long)]
    allow_tailscale_user: Option<String>,
    #[arg(long)]
    state_dir: Option<PathBuf>,
    #[arg(long)]
    dist: Option<PathBuf>,
    #[arg(long)]
    helper_dir: Option<PathBuf>,
    /// Do not print a terminal QR code on startup
    #[arg(long)]
    no_qr: bool,
    /// Service mode: do not mint or log a startup pairing token (use `pt-remote-host pair` instead)
    #[arg(long)]
    service: bool,
}

#[derive(Clone)]
struct ResolvedConfig {
    port: u16,
    artifact_port: u16,
    public_origin: String,
    artifact_origin: String,
    allow_tailscale_user: String,
    state_dir: PathBuf,
    dist: Option<PathBuf>,
    helper_dir: Option<PathBuf>,
}

struct Policy {
    public: String,
    artifact: String,
    login: String,
    scope: String,
    devices: Arc<auth::Devices>,
}

fn authority(origin: &str) -> &str {
    origin.strip_prefix("https://").unwrap()
}

fn validate_origin(origin: &str) -> Result<()> {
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

fn validate_login(login: &str) -> Result<()> {
    ensure!(
        !login.is_empty() && login.bytes().all(|b| b.is_ascii_graphic() && b != b','),
        "Invalid Tailscale login: {login:?}"
    );
    Ok(())
}

fn exact(h: &HeaderMap, key: &str, value: &str) -> bool {
    let mut values = h.get_all(key).iter();
    values.next().is_some_and(|v| v == value) && values.next().is_none()
}

impl Policy {
    fn new(cfg: &ResolvedConfig, mint_initial: bool) -> Result<(Arc<Self>, Option<String>)> {
        validate_origin(&cfg.public_origin)?;
        validate_origin(&cfg.artifact_origin)?;
        ensure!(
            cfg.public_origin != cfg.artifact_origin,
            "Artifacts require a separate origin"
        );
        validate_login(&cfg.allow_tailscale_user)?;
        let (devices, token) = auth::Devices::new(cfg.state_dir.join("devices"), mint_initial)?;
        Ok((
            Arc::new(Self {
                public: cfg.public_origin.clone(),
                artifact: cfg.artifact_origin.clone(),
                login: cfg.allow_tailscale_user.clone(),
                scope: format!("{}\0{}", cfg.public_origin, cfg.allow_tailscale_user),
                devices: Arc::new(devices),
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

fn app(
    policy: Arc<Policy>,
    core: Arc<Core>,
    updater: Arc<updater::RemoteUpdater>,
    dist: Option<&Path>,
) -> Router {
    let router = Router::new()
        .route("/pair", get(pair).post(pair))
        .route(
            "/api/bridge",
            get(
                move |State(policy): State<Arc<Policy>>, ws: WebSocketUpgrade| async move {
                    ws.max_message_size(32 * 1024 * 1024)
                        .on_upgrade(move |sock| {
                            let updater = Arc::clone(&updater);
                            let updater_for_hook = Arc::clone(&updater);
                            pt_headless_host::bridge_with_reply_hook(
                                sock,
                                core,
                                move |core, req| {
                                    let policy = policy.clone();
                                    let updater = Arc::clone(&updater);
                                    async move {
                                        rpc::dispatch(&core, &updater, req, &policy.artifact).await
                                    }
                                },
                                Arc::new(move |req_type, res| {
                                    if req_type == "commit_update_install"
                                        && res.get("ok") == Some(&serde_json::Value::Bool(true))
                                        && res
                                            .pointer("/data/status")
                                            .and_then(serde_json::Value::as_str)
                                            == Some("installing")
                                    {
                                        updater_for_hook.notify_commit_reply_sent();
                                    }
                                }),
                            )
                        })
                },
            ),
        );
    let router = assets::attach_static(router, dist).with_state(policy.clone());
    policy.protect(router, false)
}

// Read only desktop SSH settings. Loading a second writable ClientStore at
// the desktop path could migrate or quarantine live operator state.
async fn import_hosts(desktop: &Path, state: &Path) -> Result<()> {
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

fn resolve_dist(explicit: Option<PathBuf>) -> Result<Option<PathBuf>> {
    if let Some(dir) = explicit {
        let pinned = assets::pin_asset_root(&dir).ok_or_else(|| {
            anyhow!(
                "UI dist directory {} must be a real directory, not a symlink",
                dir.display()
            )
        })?;
        ensure!(
            assets::resolve_confined_file(&pinned, "index.html").is_some(),
            "UI dist directory {} is missing a safe index.html (run `cd ui && npm run build`)",
            dir.display()
        );
        return Ok(Some(pinned));
    }
    if assets::has_embedded_dist() {
        return Ok(None);
    }
    let fallback = PathBuf::from("ui/dist");
    if let Some(pinned) = assets::pin_asset_root(&fallback) {
        if assets::resolve_confined_file(&pinned, "index.html").is_some() {
            return Ok(Some(pinned));
        }
    }
    bail!("Build ui/dist first (`cd ui && npm run build`) or pass --dist <path>")
}

fn resolve_serve_config(args: Args) -> Result<ResolvedConfig> {
    let state_dir = args.state_dir.unwrap_or_else(config::default_state_dir);
    // Validate state_dir BEFORE reading any files from it.
    let saved = match config::validate_existing_state_dir(&state_dir, args.dist.as_deref())? {
        Some(canon) => config::load_config(&canon)?,
        None => None,
    };

    let port = args
        .port
        .or_else(|| saved.as_ref().map(|c| c.port))
        .unwrap_or(8787);
    let artifact_port = args
        .artifact_port
        .or_else(|| saved.as_ref().map(|c| c.artifact_port))
        .unwrap_or(8788);
    if port != 0 && artifact_port != 0 {
        ensure!(
            port != artifact_port,
            "--port ({port}) and --artifact-port ({artifact_port}) must differ"
        );
    }

    let mut public_origin = args
        .public_origin
        .or_else(|| saved.as_ref().map(|c| c.public_origin.clone()));
    let mut artifact_origin = args
        .artifact_origin
        .or_else(|| saved.as_ref().map(|c| c.artifact_origin.clone()));
    let mut allow_tailscale_user = args
        .allow_tailscale_user
        .or_else(|| saved.as_ref().map(|c| c.allow_tailscale_user.clone()));

    if public_origin.is_none() || artifact_origin.is_none() || allow_tailscale_user.is_none() {
        let id = tailscale::detect_identity()?;
        if public_origin.is_none() {
            public_origin = Some(tailscale::origin_for(&id.dns_name, 8443));
        }
        if artifact_origin.is_none() {
            artifact_origin = Some(tailscale::origin_for(&id.dns_name, 8444));
        }
        if allow_tailscale_user.is_none() {
            allow_tailscale_user = Some(id.login_name.ok_or_else(|| {
                anyhow!("Could not determine Tailscale login name; pass --allow-tailscale-user")
            })?);
        }
    }

    let dist = resolve_dist(args.dist.or_else(|| saved.as_ref().and_then(|c| c.dist.clone())))?;
    let helper_dir = args
        .helper_dir
        .or_else(|| saved.as_ref().and_then(|c| c.helper_dir.clone()));

    Ok(ResolvedConfig {
        port,
        artifact_port,
        public_origin: public_origin.unwrap(),
        artifact_origin: artifact_origin.unwrap(),
        allow_tailscale_user: allow_tailscale_user.unwrap(),
        state_dir,
        dist,
        helper_dir,
    })
}

fn print_pairing_banner(url: &str, show_qr: bool) {
    if show_qr {
        if let Some(rendered) = qr::render_terminal_qr(url) {
            println!("\n{rendered}");
        }
    }
    println!("Pair once within 10 minutes: {url}");
}

const UPDATE_RESTART_DRAIN_TIMEOUT: Duration = Duration::from_secs(3);

async fn os_shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}

async fn serve_with_update_drain(
    listener: TcpListener,
    router: Router,
    mut restart_rx: tokio::sync::watch::Receiver<bool>,
    drain_timeout: Duration,
) -> Result<()> {
    let mut restart_for_drain = restart_rx.clone();

    let graceful = async move {
        let restart = async move {
            if restart_rx.wait_for(|&v| v).await.is_err() {
                std::future::pending::<()>().await;
            }
        };
        tokio::select! {
            _ = os_shutdown_signal() => {},
            _ = restart => {},
        }
    };

    let server = async {
        axum::serve(listener, router)
            .with_graceful_shutdown(graceful)
            .await
    };

    let drain_deadline = async move {
        if restart_for_drain.wait_for(|&v| v).await.is_ok() {
            tokio::time::sleep(drain_timeout).await;
        } else {
            std::future::pending::<()>().await;
        }
    };

    tokio::select! {
        res = server => {
            res?;
        }
        _ = drain_deadline => {
            // Drop the server future so lingering HTTP/WS connections cannot block
            // supervised restart indefinitely after a binary swap.
        }
    }
    Ok(())
}

async fn run_serve(args: Args) -> Result<()> {
    let no_qr = args.no_qr;
    let service_mode = args.service;
    let mut cfg = resolve_serve_config(args)?;
    let state = config::ensure_validated_private_dir(&cfg.state_dir, cfg.dist.as_deref())?;
    cfg.state_dir = state.clone();

    let _instance_lock = config::InstanceLock::acquire(&state)?;

    let (policy, token) = Policy::new(&cfg, !service_mode)?;
    let listener = TcpListener::bind(("127.0.0.1", cfg.port)).await?;
    let bound_port = listener.local_addr()?.port();

    let desktop = pt_core::default_state_dir();
    import_hosts(&desktop, &state).await?;

    let core = Arc::new(
        Core::with_options(CoreOptions {
            state_dir_override: Some(state.clone()),
            sandbox_host: Some(policy.sandbox(cfg.artifact_port)),
            helper_dir: cfg.helper_dir.clone(),
            ..Default::default()
        })
        .await?,
    );
    let bound_artifact_port = core.sandbox_port();

    #[cfg(unix)]
    let _control_guard = control::start_server(
        &state,
        Arc::new(control::ControlTarget {
            public_origin: policy.public.clone(),
            artifact_origin: policy.artifact.clone(),
            allow_tailscale_user: policy.login.clone(),
            port: bound_port,
            artifact_port: bound_artifact_port,
            devices: policy.devices.clone(),
        }),
    )?;

    let ui_source = match &cfg.dist {
        Some(dir) => dir.display().to_string(),
        None => "embedded".to_string(),
    };
    println!(
        "App 127.0.0.1:{bound_port} ({}) | artifacts 127.0.0.1:{bound_artifact_port} ({}) | UI {ui_source}",
        policy.public, policy.artifact
    );
    if let Some(tok) = token {
        let pair_url = format!("{}/pair?token={tok}", policy.public);
        print_pairing_banner(&pair_url, !no_qr);
    } else {
        println!(
            "Service mode active; run `pt-remote-host pair --state-dir {}` to pair a device.",
            state.display()
        );
    }

    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
    let core_for_updater = Arc::clone(&core);
    let updater = updater::RemoteUpdater::new(
        service_mode,
        Arc::new(move |snap| {
            core_for_updater.emit_update_state_changed(snap);
        }),
        shutdown_tx,
    );
    updater.start_background_checks();

    let router = app(policy, core, updater, cfg.dist.as_deref());
    serve_with_update_drain(listener, router, shutdown_rx, UPDATE_RESTART_DRAIN_TIMEOUT).await
}

fn validate_setup_ports(port: Option<u16>, artifact_port: Option<u16>) -> Result<()> {
    ensure!(
        port != Some(0) && artifact_port != Some(0),
        "--port and --artifact-port must be non-zero in setup"
    );
    if let (Some(p), Some(a)) = (port, artifact_port) {
        ensure!(
            p != a,
            "--port ({p}) and --artifact-port ({a}) must differ"
        );
    }
    Ok(())
}

const LOOPBACK_PORT_SCAN_START: u16 = 8787;
const LOOPBACK_PORT_SCAN_END: u16 = 9087;

async fn pick_loopback_ports(
    preferred_port: Option<u16>,
    preferred_artifact_port: Option<u16>,
    prev_cfg: Option<&config::HostConfig>,
    owned_running_ports: Option<(u16, u16)>,
    check_explicit_free: bool,
) -> Result<(u16, u16)> {
    validate_setup_ports(preferred_port, preferred_artifact_port)?;

    let is_owned = |p: u16| owned_running_ports.is_some_and(|(rp, ra)| p == rp || p == ra);

    let (port, _held_port_listener) = match preferred_port {
        Some(p) => {
            let listener = if check_explicit_free && !is_owned(p) {
                Some(TcpListener::bind(("127.0.0.1", p)).await.with_context(|| {
                    format!(
                        "Loopback port 127.0.0.1:{p} is already in use by another process; pick a different --port"
                    )
                })?)
            } else {
                None
            };
            (p, listener)
        }
        None => {
            let reusable = prev_cfg
                .map(|c| c.port)
                .filter(|&p| p != 0 && preferred_artifact_port != Some(p));
            if let Some(p) = reusable {
                if owned_running_ports.is_some_and(|(rp, _)| rp == p) {
                    (p, None)
                } else if let Ok(l) = TcpListener::bind(("127.0.0.1", p)).await {
                    (p, Some(l))
                } else {
                    let mut found = None;
                    for candidate in LOOPBACK_PORT_SCAN_START..=LOOPBACK_PORT_SCAN_END {
                        if preferred_artifact_port == Some(candidate) {
                            continue;
                        }
                        if let Ok(l) = TcpListener::bind(("127.0.0.1", candidate)).await {
                            found = Some((candidate, Some(l)));
                            break;
                        }
                    }
                    found.ok_or_else(|| {
                        anyhow!(
                            "No free loopback port found in {LOOPBACK_PORT_SCAN_START}..={LOOPBACK_PORT_SCAN_END}; pass --port explicitly"
                        )
                    })?
                }
            } else {
                let mut found = None;
                for candidate in LOOPBACK_PORT_SCAN_START..=LOOPBACK_PORT_SCAN_END {
                    if preferred_artifact_port == Some(candidate) {
                        continue;
                    }
                    if let Ok(l) = TcpListener::bind(("127.0.0.1", candidate)).await {
                        found = Some((candidate, Some(l)));
                        break;
                    }
                }
                found.ok_or_else(|| {
                    anyhow!(
                        "No free loopback port found in {LOOPBACK_PORT_SCAN_START}..={LOOPBACK_PORT_SCAN_END}; pass --port explicitly"
                    )
                })?
            }
        }
    };

    let (artifact_port, _held_artifact_listener) = match preferred_artifact_port {
        Some(a) => {
            ensure!(
                a != port,
                "--port ({port}) and --artifact-port ({a}) must differ"
            );
            let listener = if check_explicit_free && !is_owned(a) {
                Some(TcpListener::bind(("127.0.0.1", a)).await.with_context(|| {
                    format!(
                        "Loopback port 127.0.0.1:{a} is already in use by another process; pick a different --artifact-port"
                    )
                })?)
            } else {
                None
            };
            (a, listener)
        }
        None => {
            let reusable = prev_cfg
                .map(|c| c.artifact_port)
                .filter(|&a| a != 0 && a != port);
            if let Some(a) = reusable {
                if owned_running_ports.is_some_and(|(_, ra)| ra == a) {
                    (a, None)
                } else if let Ok(l) = TcpListener::bind(("127.0.0.1", a)).await {
                    (a, Some(l))
                } else {
                    let mut found = None;
                    for candidate in LOOPBACK_PORT_SCAN_START..=LOOPBACK_PORT_SCAN_END {
                        if candidate == port {
                            continue;
                        }
                        if let Ok(l) = TcpListener::bind(("127.0.0.1", candidate)).await {
                            found = Some((candidate, Some(l)));
                            break;
                        }
                    }
                    found.ok_or_else(|| {
                        anyhow!(
                            "No free loopback artifact port found in {LOOPBACK_PORT_SCAN_START}..={LOOPBACK_PORT_SCAN_END}; pass --artifact-port explicitly"
                        )
                    })?
                }
            } else {
                let mut found = None;
                for candidate in LOOPBACK_PORT_SCAN_START..=LOOPBACK_PORT_SCAN_END {
                    if candidate == port {
                        continue;
                    }
                    if let Ok(l) = TcpListener::bind(("127.0.0.1", candidate)).await {
                        found = Some((candidate, Some(l)));
                        break;
                    }
                }
                found.ok_or_else(|| {
                    anyhow!(
                        "No free loopback artifact port found in {LOOPBACK_PORT_SCAN_START}..={LOOPBACK_PORT_SCAN_END}; pass --artifact-port explicitly"
                    )
                })?
            }
        }
    };

    drop(_held_artifact_listener);
    drop(_held_port_listener);
    Ok((port, artifact_port))
}

fn restore_previous_config(state_dir: &Path, prev: Option<&config::HostConfig>) -> Result<()> {
    match prev {
        Some(old) => {
            config::save_config(state_dir, old)?;
        }
        None => {
            let path = state_dir.join(config::CONFIG_FILE);
            if path.exists() {
                std::fs::remove_file(&path)?;
            }
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RouteRemoval {
    /// Port was exclusively owned and disabled just now.
    Disabled,
    /// Port was already free or no longer proxied our target.
    AlreadyAbsent,
    /// Our `/` proxy is still active alongside another handler or Funnel on this port.
    StillExposedOnSharedPort,
}

fn remove_managed_route_with<FI, FD>(
    route: &config::ManagedRoute,
    inspect: &mut FI,
    disable: &mut FD,
) -> Result<RouteRemoval>
where
    FI: FnMut() -> Result<tailscale::ServeInspection>,
    FD: FnMut(u16) -> Result<()>,
{
    let insp = inspect().with_context(|| {
        format!(
            "Could not inspect Tailscale Serve before removing port {}",
            route.https_port
        )
    })?;
    let expected_target = format!("http://127.0.0.1:{}", route.local_port);
    if insp.is_exclusively_owned(&route.dns_name, route.https_port, &expected_target) {
        disable(route.https_port)?;
        println!("Disabled Tailscale Serve on HTTPS port {}", route.https_port);
        Ok(RouteRemoval::Disabled)
    } else if insp.is_free(route.https_port)
        || !insp.contains_root_proxy(&route.dns_name, route.https_port, &expected_target)
    {
        Ok(RouteRemoval::AlreadyAbsent)
    } else {
        Ok(RouteRemoval::StillExposedOnSharedPort)
    }
}

fn remove_managed_route_with_fresh_inspect(route: &config::ManagedRoute) -> Result<RouteRemoval> {
    let mut inspect = tailscale::inspect_serve;
    let mut disable = tailscale::disable_serve;
    remove_managed_route_with(route, &mut inspect, &mut disable)
}

fn preflight_departing_routes<FI>(
    departing: &[config::ManagedRoute],
    inspect: FI,
) -> Result<()>
where
    FI: FnOnce() -> Result<tailscale::ServeInspection>,
{
    if departing.is_empty() {
        return Ok(());
    }
    let insp = inspect()
        .context("Could not inspect Tailscale Serve before removing departing routes")?;
    for old_route in departing {
        let expected_target = format!("http://127.0.0.1:{}", old_route.local_port);
        let can_clear = insp.is_exclusively_owned(
            &old_route.dns_name,
            old_route.https_port,
            &expected_target,
        ) || insp.is_free(old_route.https_port)
            || !insp.contains_root_proxy(
                &old_route.dns_name,
                old_route.https_port,
                &expected_target,
            );
        if !can_clear {
            bail!(
                "Cannot change local loopback ports while Tailscale Serve port {} still proxies `/` to 127.0.0.1:{} alongside other handlers; remove that handler first (`tailscale serve --https={} / off`) and re-run setup",
                old_route.https_port,
                old_route.local_port,
                old_route.https_port
            );
        }
    }
    Ok(())
}

/// Removes departing managed routes from Tailscale Serve and `new_cfg`, returning the subset
/// that were actually disabled so rollback can republish them on any subsequent failure.
fn remove_departing_routes<FI, FD>(
    departing: &[config::ManagedRoute],
    new_cfg: &mut config::HostConfig,
    inspect: &mut FI,
    disable: &mut FD,
) -> std::result::Result<Vec<config::ManagedRoute>, (anyhow::Error, Vec<config::ManagedRoute>)>
where
    FI: FnMut() -> Result<tailscale::ServeInspection>,
    FD: FnMut(u16) -> Result<()>,
{
    let mut actually_removed = Vec::new();
    for old_route in departing {
        match remove_managed_route_with(old_route, inspect, disable) {
            Ok(RouteRemoval::Disabled) => {
                actually_removed.push(old_route.clone());
                new_cfg.managed_routes.retain(|r| r != old_route);
            }
            Ok(RouteRemoval::AlreadyAbsent) => {
                new_cfg.managed_routes.retain(|r| r != old_route);
            }
            Ok(RouteRemoval::StillExposedOnSharedPort) => {
                let err = anyhow!(
                    "Cannot change local loopback ports while Tailscale Serve port {} still proxies `/` to 127.0.0.1:{} alongside other handlers; remove that handler first (`tailscale serve --https={} / off`) and re-run setup",
                    old_route.https_port,
                    old_route.local_port,
                    old_route.https_port
                );
                return Err((err, actually_removed));
            }
            Err(err) => return Err((err, actually_removed)),
        }
    }
    Ok(actually_removed)
}

fn republish_removed_routes<FI, FC>(
    routes: &[config::ManagedRoute],
    inspect: &mut FI,
    configure: &mut FC,
) -> Result<()>
where
    FI: FnMut() -> Result<tailscale::ServeInspection>,
    FC: FnMut(u16, u16) -> Result<()>,
{
    let mut failures = Vec::new();
    for route in routes {
        let res: Result<()> = (|| {
            let fresh = inspect().with_context(|| {
                format!(
                    "could not inspect Tailscale Serve before republishing port {}",
                    route.https_port
                )
            })?;
            if fresh.is_funnel_enabled(route.https_port) {
                bail!(
                    "port {} is Funnel-enabled; refusing to republish",
                    route.https_port
                );
            }
            let target = format!("http://127.0.0.1:{}", route.local_port);
            if fresh.is_exclusively_owned(&route.dns_name, route.https_port, &target) {
                return Ok(());
            }
            ensure!(
                fresh.is_free(route.https_port),
                "port {} is no longer free; refusing to clobber a foreign route",
                route.https_port
            );
            configure(route.https_port, route.local_port)
        })();
        if let Err(err) = res {
            failures.push(format!(
                "https://{}:{} -> http://127.0.0.1:{} ({err:#})",
                route.dns_name, route.https_port, route.local_port
            ));
        }
    }
    if !failures.is_empty() {
        bail!(
            "incomplete rollback recovery: failed to republish removed Tailscale Serve route(s): {}",
            failures.join("; ")
        );
    }
    Ok(())
}

async fn wait_for_service_ready(
    state_dir: &Path,
    expected: &config::HostConfig,
    timeout: Duration,
) -> Result<()> {
    #[cfg(unix)]
    {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                bail!("Timed out verifying managed service PID and configuration");
            }
            let status = control::request_status_with_retry(state_dir, remaining).await?;
            let managed_pid = service::running_service_pid();
            if managed_pid == Some(status.pid)
                && status.port == expected.port
                && status.artifact_port == expected.artifact_port
                && status.public_origin == expected.public_origin
                && status.artifact_origin == expected.artifact_origin
                && status.allow_tailscale_user == expected.allow_tailscale_user
            {
                return Ok(());
            }
            if tokio::time::Instant::now() >= deadline {
                bail!(
                    "Running service identity/PID mismatch (control pid={}, manager pid={:?}, ports={}/{})",
                    status.pid,
                    managed_pid,
                    status.port,
                    status.artifact_port
                );
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
    }
    #[cfg(not(unix))]
    {
        let _ = (state_dir, expected, timeout);
        Ok(())
    }
}

fn format_route_list(routes: &[config::ManagedRoute]) -> String {
    routes
        .iter()
        .map(|r| {
            format!(
                "https://{}:{} -> http://127.0.0.1:{}",
                r.dns_name, r.https_port, r.local_port
            )
        })
        .collect::<Vec<_>>()
        .join(", ")
}

async fn rollback_config_service_and_routes_with<FConf, FR, FW, Fut, FI, FC>(
    state_dir: &Path,
    prev_cfg: Option<&config::HostConfig>,
    config_replaced: bool,
    installed: Option<&service::InstalledService>,
    removed_routes: &[config::ManagedRoute],
    restore_config: FConf,
    restore_service: FR,
    wait_ready: FW,
    inspect: &mut FI,
    configure: &mut FC,
) -> Result<()>
where
    FConf: FnOnce(&Path, Option<&config::HostConfig>) -> Result<()>,
    FR: FnOnce(&service::InstalledService, &Path) -> Result<()>,
    FW: FnOnce(PathBuf, config::HostConfig) -> Fut,
    Fut: std::future::Future<Output = Result<()>>,
    FI: FnMut() -> Result<tailscale::ServeInspection>,
    FC: FnMut(u16, u16) -> Result<()>,
{
    // 1. Restore previous config BEFORE touching the service or republishing routes,
    //    but only when this setup attempt actually replaced config.json on disk.
    if config_replaced {
        if let Err(err) = restore_config(state_dir, prev_cfg) {
            if removed_routes.is_empty() {
                return Err(err)
                    .context("failed to restore previous config.json; skipping service restart");
            }
            bail!(
                "incomplete rollback recovery: failed to restore previous config.json ({err:#}); skipped service restore and republishing removed Tailscale Serve route(s) [{}]",
                format_route_list(removed_routes)
            );
        }
    }

    // 2. Restore the previous service unit when modified.
    if let Some(inst) = installed {
        if let Err(err) = restore_service(inst, state_dir) {
            if removed_routes.is_empty() {
                return Err(err).context("failed to restore previous service state");
            }
            let cfg_status = if config_replaced {
                "restored previous config.json"
            } else {
                "kept previous config.json intact"
            };
            bail!(
                "incomplete rollback recovery: {cfg_status}, but failed to restore previous service state ({err:#}); skipped republishing removed Tailscale Serve route(s) [{}]",
                format_route_list(removed_routes)
            );
        }
    }

    // 3. Before republishing any removed Serve routes, always verify that the previous
    //    service listeners are healthy and match `prev_cfg` (including when `installed` is None).
    if !removed_routes.is_empty() {
        let can_expect_running = installed
            .map(|inst| inst.previous_unit.is_some() && inst.previous_was_running)
            .unwrap_or(true);
        match (can_expect_running, prev_cfg) {
            (true, Some(prev)) => {
                if let Err(err) = wait_ready(state_dir.to_path_buf(), prev.clone()).await {
                    let prefix = if installed.is_some() {
                        "restored previous config.json and service unit"
                    } else if config_replaced {
                        "restored previous config.json"
                    } else {
                        "kept previous config.json intact"
                    };
                    bail!(
                        "incomplete rollback recovery: {prefix}, but previous listeners did not become healthy ({err:#}); skipped republishing removed Tailscale Serve route(s) [{}]",
                        format_route_list(removed_routes)
                    );
                }
            }
            _ => {
                bail!(
                    "incomplete rollback recovery: restored previous config.json and service state, but previous service is not running; skipped republishing removed Tailscale Serve route(s) [{}]",
                    format_route_list(removed_routes)
                );
            }
        }
        republish_removed_routes(removed_routes, inspect, configure)?;
    }

    Ok(())
}

async fn rollback_config_service_and_routes<FR, FW, Fut, FI, FC>(
    state_dir: &Path,
    prev_cfg: Option<&config::HostConfig>,
    config_replaced: bool,
    installed: Option<&service::InstalledService>,
    removed_routes: &[config::ManagedRoute],
    restore_service: FR,
    wait_ready: FW,
    inspect: &mut FI,
    configure: &mut FC,
) -> Result<()>
where
    FR: FnOnce(&service::InstalledService, &Path) -> Result<()>,
    FW: FnOnce(PathBuf, config::HostConfig) -> Fut,
    Fut: std::future::Future<Output = Result<()>>,
    FI: FnMut() -> Result<tailscale::ServeInspection>,
    FC: FnMut(u16, u16) -> Result<()>,
{
    rollback_config_service_and_routes_with(
        state_dir,
        prev_cfg,
        config_replaced,
        installed,
        removed_routes,
        restore_previous_config,
        restore_service,
        wait_ready,
        inspect,
        configure,
    )
    .await
}

async fn rollback_config_and_service(
    state_dir: &Path,
    prev_cfg: Option<&config::HostConfig>,
    config_replaced: bool,
    installed: Option<&service::InstalledService>,
    removed_routes: &[config::ManagedRoute],
) -> Result<()> {
    let mut inspect = tailscale::inspect_serve;
    let mut configure = tailscale::configure_serve;
    rollback_config_service_and_routes(
        state_dir,
        prev_cfg,
        config_replaced,
        installed,
        removed_routes,
        service::restore_or_remove,
        |dir, cfg| async move { wait_for_service_ready(&dir, &cfg, Duration::from_secs(10)).await },
        &mut inspect,
        &mut configure,
    )
    .await
}

async fn run_setup(args: SetupArgs) -> Result<()> {
    let _lifecycle_lock = service::LifecycleLock::acquire()?;
    validate_setup_ports(args.port, args.artifact_port)?;

    let state_dir_raw = args.state_dir.unwrap_or_else(config::default_state_dir);
    let abs_dist = resolve_dist(args.dist)?;

    // Validate state_dir BEFORE reading any existing config or mutating permissions.
    let existing_state_dir =
        config::validate_existing_state_dir(&state_dir_raw, abs_dist.as_deref())?;
    // Keep an immutable snapshot of the previous configuration for rollback.
    let prev_cfg = match existing_state_dir.as_deref() {
        Some(canon) => config::load_config(canon)?,
        None => None,
    };

    if args.no_service
        && prev_cfg
            .as_ref()
            .is_some_and(|c| !c.managed_routes.is_empty())
    {
        bail!(
            "Existing installation has active managed Tailscale Serve routes; run `pt-remote-host uninstall --state-dir {}` before switching to `--no-service`",
            state_dir_raw.display()
        );
    }

    // Detect if our managed service is already running so we can reuse its loopback ports
    // when omitted and reject a conflicting foreground instance before mutating anything.
    let mut owned_running_ports: Option<(u16, u16)> = None;
    #[cfg(unix)]
    if !args.no_service {
        if let Some(canon) = existing_state_dir.as_deref() {
            if let control::StatusQuery::Running(existing) = control::query_status(canon).await? {
                if service::running_service_pid() != Some(existing.pid) {
                    bail!(
                        "A foreground pt-remote-host (pid {}) is already running for {}; stop it before running `setup`",
                        existing.pid,
                        canon.display()
                    );
                }
                owned_running_ports = Some((existing.port, existing.artifact_port));
            }
        }
    }

    let (port, artifact_port) = pick_loopback_ports(
        args.port,
        args.artifact_port,
        prev_cfg.as_ref(),
        owned_running_ports,
        !args.no_service,
    )
    .await?;

    let identity = tailscale::detect_identity()?;
    let login = match args.allow_tailscale_user {
        Some(explicit) => explicit,
        None => identity.login_name.clone().ok_or_else(|| {
            anyhow!("Could not determine Tailscale login name; pass --allow-tailscale-user")
        })?,
    };
    validate_login(&login)?;

    let initial_inspection = tailscale::inspect_serve()?;
    let prev_routes: Vec<config::ManagedRoute> = prev_cfg
        .as_ref()
        .map(|c| c.managed_routes.clone())
        .unwrap_or_default();
    let prev_app_https = prev_cfg.as_ref().and_then(|c| c.https_port);
    let prev_art_https = prev_cfg.as_ref().and_then(|c| c.artifact_https_port);
    let (https_port, artifact_https_port) = tailscale::pick_https_ports(
        &initial_inspection,
        &identity.dns_name,
        port,
        artifact_port,
        args.https_port,
        args.artifact_https_port,
        prev_app_https,
        prev_art_https,
        &prev_routes,
    )?;

    let public_origin = tailscale::origin_for(&identity.dns_name, https_port);
    let artifact_origin = tailscale::origin_for(&identity.dns_name, artifact_https_port);
    validate_origin(&public_origin)?;
    validate_origin(&artifact_origin)?;
    ensure!(
        public_origin != artifact_origin,
        "Artifacts require a separate origin"
    );

    let other_ports =
        initial_inspection.other_ports_on_host(&identity.dns_name, &[https_port, artifact_https_port]);
    if !other_ports.is_empty() {
        eprintln!(
            "Warning: {} also serves HTTPS on port(s) {:?}. Browsers share cookies across ports on the same hostname (RFC 6265); avoid untrusted services on this Tailscale node.",
            identity.dns_name, other_ports
        );
    }

    let state_dir = config::ensure_validated_private_dir(&state_dir_raw, abs_dist.as_deref())?;

    let mut new_cfg = config::HostConfig {
        public_origin: public_origin.clone(),
        artifact_origin: artifact_origin.clone(),
        allow_tailscale_user: login.clone(),
        port,
        artifact_port,
        https_port: Some(https_port),
        artifact_https_port: Some(artifact_https_port),
        managed_routes: prev_routes.clone(),
        serve_managed: None,
        dist: abs_dist,
        helper_dir: args.helper_dir.map(|p| p.canonicalize().unwrap_or(p)),
    };

    if args.no_service {
        let cfg_path = config::save_config(&state_dir, &new_cfg)?;
        println!("Saved config to {}", cfg_path.display());
        println!("Skipped service installation and Tailscale Serve publication (--no-service).");
        println!("Start the host first, then expose it with Tailscale Serve:");
        println!("  pt-remote-host --state-dir {}", state_dir.display());
        println!(
            "  tailscale serve --bg --https={https_port} http://127.0.0.1:{port}"
        );
        println!(
            "  tailscale serve --bg --https={artifact_https_port} http://127.0.0.1:{artifact_port}"
        );
        return Ok(());
    }

    // Refuse if a conflicting service owns the global per-user unit before mutating any routes.
    service::verify_owned_if_installed(&state_dir)?;

    // If reconfiguration changes local loopback ports, preflight ALL departing Serve proxies
    // before disabling any, then remove them while keeping `prev_cfg` immutable and recording
    // actually disabled routes so any failure can restore both config/listeners and Serve routes.
    let departing_routes: Vec<config::ManagedRoute> = new_cfg
        .managed_routes
        .iter()
        .filter(|r| r.local_port != port && r.local_port != artifact_port)
        .cloned()
        .collect();
    preflight_departing_routes(&departing_routes, tailscale::inspect_serve)?;
    let mut inspect_for_removal = tailscale::inspect_serve;
    let mut disable_for_removal = tailscale::disable_serve;
    let mut config_replaced = false;
    let removed_routes = match remove_departing_routes(
        &departing_routes,
        &mut new_cfg,
        &mut inspect_for_removal,
        &mut disable_for_removal,
    ) {
        Ok(removed) => removed,
        Err((err, removed)) => {
            if let Err(rb_err) = rollback_config_and_service(
                &state_dir,
                prev_cfg.as_ref(),
                config_replaced,
                None,
                &removed,
            )
            .await
            {
                bail!("{err:#} (additionally, {rb_err:#})");
            }
            return Err(err);
        }
    };

    let cfg_path = match config::save_config(&state_dir, &new_cfg) {
        Ok(path) => {
            config_replaced = true;
            path
        }
        Err(err) => {
            if let Err(rb_err) = rollback_config_and_service(
                &state_dir,
                prev_cfg.as_ref(),
                config_replaced,
                None,
                &removed_routes,
            )
            .await
            {
                bail!("{err:#} (additionally, {rb_err:#})");
            }
            return Err(err);
        }
    };
    println!("Saved config to {}", cfg_path.display());

    let exe = match std::env::current_exe()
        .context("Could not determine current executable path")
        .and_then(|p| {
            p.canonicalize()
                .context("Could not canonicalize current executable path")
        }) {
        Ok(exe) => exe,
        Err(err) => {
            if let Err(rb_err) = rollback_config_and_service(
                &state_dir,
                prev_cfg.as_ref(),
                config_replaced,
                None,
                &removed_routes,
            )
            .await
            {
                bail!("{err:#} (additionally, {rb_err:#})");
            }
            return Err(err);
        }
    };
    let installed = match service::install_and_start(&exe, &state_dir) {
        Ok(s) => s,
        Err((err, partial)) => {
            if let Err(rb_err) = rollback_config_and_service(
                &state_dir,
                prev_cfg.as_ref(),
                config_replaced,
                partial.as_ref(),
                &removed_routes,
            )
            .await
            {
                bail!("{err:#} (additionally, {rb_err:#})");
            }
            return Err(err);
        }
    };
    println!(
        "Installed and started user service: {}",
        installed.path.display()
    );

    // Confirm the managed service is actually up with a POSITIVE PID match, plus exact origins, login, and ports.
    #[cfg(unix)]
    {
        if let Err(err) =
            wait_for_service_ready(&state_dir, &new_cfg, Duration::from_secs(10)).await
        {
            let rb = rollback_config_and_service(
                &state_dir,
                prev_cfg.as_ref(),
                config_replaced,
                Some(&installed),
                &removed_routes,
            )
            .await;
            let hint = service::diagnostic_hint(&state_dir);
            if let Err(rb_err) = rb {
                bail!("Service failed readiness check ({err:#}; {rb_err:#}). {hint}");
            }
            bail!("Service failed readiness check ({err:#}). {hint}");
        }
    }

    let app_route = config::ManagedRoute {
        dns_name: identity.dns_name.clone(),
        https_port,
        local_port: port,
    };
    let art_route = config::ManagedRoute {
        dns_name: identity.dns_name.clone(),
        https_port: artifact_https_port,
        local_port: artifact_port,
    };

    // Persist intended ownership BEFORE publishing each route so interruptions never orphan routes.
    let mut publish_route = |route: &config::ManagedRoute| -> Result<bool> {
        let fresh = tailscale::inspect_serve()?;
        if fresh.is_funnel_enabled(route.https_port) {
            bail!(
                "Refusing to publish to Funnel-enabled Tailscale Serve port {}",
                route.https_port
            );
        }
        let target = format!("http://127.0.0.1:{}", route.local_port);
        let was_free = fresh.is_free(route.https_port);
        let already_owned = prev_routes.contains(route)
            && fresh.is_exclusively_owned(&route.dns_name, route.https_port, &target);
        ensure!(
            was_free || already_owned,
            "Tailscale Serve HTTPS port {} changed before publication; aborting to avoid clobbering a foreign route",
            route.https_port
        );
        if !new_cfg.managed_routes.contains(route) {
            new_cfg.managed_routes.push(route.clone());
            config::save_config(&state_dir, &new_cfg)?;
        }
        if let Err(err) = tailscale::configure_serve(route.https_port, route.local_port) {
            // Re-inspect before relinquishing ownership: only drop the record if Tailscale
            // confirms the port is still free. Otherwise retain it so the live route is never orphaned.
            if was_free
                && tailscale::inspect_serve().is_ok_and(|post| post.is_free(route.https_port))
            {
                new_cfg.managed_routes.retain(|r| r != route);
                let _ = config::save_config(&state_dir, &new_cfg);
            }
            return Err(err);
        }
        Ok(was_free)
    };

    let app_created = match publish_route(&app_route) {
        Ok(created) => created,
        Err(err) => {
            let still_exposed = new_cfg.managed_routes.contains(&app_route);
            if still_exposed {
                // Keep the running service bound to its loopback listener so a live Serve proxy
                // never points at an abandoned port; ownership remains recorded in config.json.
                let _ = config::save_config(&state_dir, &new_cfg);
                bail!(
                    "{err:#} (Tailscale Serve port {} may still be active; keeping the service running and ownership recorded in config.json — run `pt-remote-host uninstall --state-dir {}` to clean up)",
                    app_route.https_port,
                    state_dir.display()
                );
            }
            if let Err(rb_err) = rollback_config_and_service(
                &state_dir,
                prev_cfg.as_ref(),
                config_replaced,
                Some(&installed),
                &removed_routes,
            )
            .await
            {
                bail!("{err:#} (additionally, {rb_err:#})");
            }
            return Err(err);
        }
    };
    if let Err(err) = publish_route(&art_route) {
        let mut retained = Vec::new();
        if new_cfg.managed_routes.contains(&art_route) {
            retained.push(&art_route);
        }
        if app_created {
            match remove_managed_route_with_fresh_inspect(&app_route) {
                Ok(RouteRemoval::Disabled | RouteRemoval::AlreadyAbsent) => {
                    new_cfg.managed_routes.retain(|r| r != &app_route);
                    let _ = config::save_config(&state_dir, &new_cfg);
                }
                Ok(RouteRemoval::StillExposedOnSharedPort) | Err(_) => {
                    retained.push(&app_route);
                }
            }
        }
        if !retained.is_empty() {
            // Keep the running service bound to its loopback listeners while any live Serve proxy
            // may still point to them; ownership stays recorded in config.json.
            let _ = config::save_config(&state_dir, &new_cfg);
            let ports: Vec<String> = retained.iter().map(|r| r.https_port.to_string()).collect();
            bail!(
                "{err:#} (Tailscale Serve port(s) {} may still be active; keeping the service running and ownership recorded in config.json — run `pt-remote-host uninstall --state-dir {}` to clean up)",
                ports.join(", "),
                state_dir.display()
            );
        }
        if let Err(rb_err) = rollback_config_and_service(
            &state_dir,
            prev_cfg.as_ref(),
            config_replaced,
            Some(&installed),
            &removed_routes,
        )
        .await
        {
            bail!("{err:#} (additionally, {rb_err:#})");
        }
        return Err(err);
    }

    // Re-inspect immediately before disabling each obsolete previously-managed route,
    // clearing each from config.json only after removal succeeds or the proxy is absent.
    let stale_routes: Vec<config::ManagedRoute> = new_cfg
        .managed_routes
        .iter()
        .filter(|r| *r != &app_route && *r != &art_route)
        .cloned()
        .collect();
    for old_route in stale_routes {
        match remove_managed_route_with_fresh_inspect(&old_route) {
            Ok(RouteRemoval::Disabled | RouteRemoval::AlreadyAbsent) => {
                new_cfg.managed_routes.retain(|r| r != &old_route);
                config::save_config(&state_dir, &new_cfg)?;
            }
            Ok(RouteRemoval::StillExposedOnSharedPort) => {
                eprintln!(
                    "Warning: obsolete Tailscale Serve port {} still proxies `/` to 127.0.0.1:{} alongside other handlers; retaining ownership record in config.json.",
                    old_route.https_port, old_route.local_port
                );
            }
            Err(err) => {
                eprintln!(
                    "Warning: could not disable obsolete Serve port {} ({err:#}); retaining ownership record in config.json for future cleanup.",
                    old_route.https_port
                );
            }
        }
    }

    println!("Configured Tailscale Serve:");
    println!("  {public_origin} -> http://127.0.0.1:{port}");
    println!("  {artifact_origin} -> http://127.0.0.1:{artifact_port}");

    #[cfg(unix)]
    {
        let url = control::request_pair(&state_dir, Duration::from_secs(5))
            .await
            .with_context(|| {
                format!(
                    "Service started, but pairing token request failed. {}",
                    service::diagnostic_hint(&state_dir)
                )
            })?;
        print_pairing_banner(&url, !args.no_qr);
        println!("Open the link on your phone (on Tailscale), tap Pair, then Share -> Add to Home Screen.");
    }

    Ok(())
}

async fn run_pair(args: PairArgs) -> Result<()> {
    let state_dir = args.state_dir.unwrap_or_else(config::default_state_dir);
    let canon = config::validate_existing_state_dir(&state_dir, None)?
        .ok_or_else(|| anyhow!("State directory {} does not exist", state_dir.display()))?;
    #[cfg(unix)]
    {
        let url = control::request_pair(&canon, Duration::from_secs(2)).await?;
        print_pairing_banner(&url, !args.no_qr);
        Ok(())
    }
    #[cfg(not(unix))]
    {
        let _ = (canon, args.no_qr);
        bail!("`pt-remote-host pair` requires Unix domain sockets")
    }
}

async fn run_status(args: StateDirArg) -> Result<()> {
    let state_dir = args.state_dir.unwrap_or_else(config::default_state_dir);
    let canon = config::validate_existing_state_dir(&state_dir, None)?;
    let Some(canon) = canon else {
        println!("Status:    stopped (not configured)");
        println!("State dir: {}", state_dir.display());
        return Ok(());
    };
    #[cfg(unix)]
    {
        match control::query_status(&canon).await? {
            control::StatusQuery::Running(s) => {
                println!("Status:          running (pid {})", s.pid);
                println!("Version:         {}", s.version);
                println!("Public origin:   {} (127.0.0.1:{})", s.public_origin, s.port);
                println!(
                    "Artifact origin: {} (127.0.0.1:{})",
                    s.artifact_origin, s.artifact_port
                );
                println!("Tailscale user:  {}", s.allow_tailscale_user);
                println!("Paired devices:  {}", s.paired_devices);
                println!("State dir:       {}", canon.display());
            }
            control::StatusQuery::Stopped => {
                println!("Status:    stopped");
                println!("State dir: {}", canon.display());
                if let Some(cfg) = config::load_config(&canon)? {
                    println!("Configured public origin:   {}", cfg.public_origin);
                    println!("Configured artifact origin: {}", cfg.artifact_origin);
                }
            }
        }
        Ok(())
    }
    #[cfg(not(unix))]
    {
        let _ = canon;
        bail!("`pt-remote-host status` requires Unix domain sockets")
    }
}

fn resolve_missing_state_dir(path: &Path) -> Result<PathBuf> {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .context("Could not determine current working directory")?
            .join(path)
    };

    let mut resolved = PathBuf::new();
    let mut in_missing_suffix = false;

    for comp in abs.components() {
        match comp {
            std::path::Component::Prefix(prefix) => {
                resolved.push(prefix.as_os_str());
            }
            std::path::Component::RootDir => {
                resolved.push(comp.as_os_str());
            }
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                if in_missing_suffix {
                    bail!(
                        "Cannot safely resolve missing state directory {}: path contains `..` after a missing component; pass an explicit path without `..`",
                        path.display()
                    );
                }
                let candidate = resolved.join(comp.as_os_str());
                match std::fs::canonicalize(&candidate) {
                    Ok(canon) => resolved = canon,
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                        bail!(
                            "Cannot safely resolve missing state directory {}: path contains `..` that cannot be resolved on disk; pass an explicit path without `..`",
                            path.display()
                        );
                    }
                    Err(e) => {
                        return Err(e).with_context(|| {
                            format!("Failed to resolve path component in {}", path.display())
                        });
                    }
                }
            }
            std::path::Component::Normal(seg) => {
                if in_missing_suffix {
                    resolved.push(seg);
                    continue;
                }
                let candidate = resolved.join(seg);
                match std::fs::canonicalize(&candidate) {
                    Ok(canon) => resolved = canon,
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                        in_missing_suffix = true;
                        resolved = candidate;
                    }
                    Err(e) => {
                        return Err(e).with_context(|| {
                            format!("Failed to resolve path component in {}", path.display())
                        });
                    }
                }
            }
        }
    }

    Ok(resolved)
}

async fn run_uninstall_with<FV, FU>(
    state_dir: PathBuf,
    purge: bool,
    verify_owned: FV,
    uninstall_service: FU,
) -> Result<()>
where
    FV: FnOnce(&Path) -> Result<()>,
    FU: FnOnce(&Path) -> Result<Option<PathBuf>>,
{
    let (canon, missing_resolved) = match config::validate_existing_state_dir(&state_dir, None)? {
        Some(dir) => (Some(dir), None),
        None => {
            let resolved = resolve_missing_state_dir(&state_dir)?;
            match std::fs::symlink_metadata(&resolved) {
                Ok(_) => match config::validate_existing_state_dir(&resolved, None)? {
                    Some(dir) => (Some(dir), None),
                    None => (None, Some(resolved)),
                },
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => (None, Some(resolved)),
                Err(e) => {
                    return Err(e)
                        .with_context(|| format!("Failed to inspect {}", resolved.display()));
                }
            }
        }
    };

    if let Some(dir) = &canon {
        // Read-only ownership preflight BEFORE touching any Tailscale Serve routes so a
        // copied/stale config for another state dir cannot disable a live installation's routes.
        verify_owned(dir)?;

        // Preflight config and remove managed Tailscale Serve proxies FIRST, while the host
        // still owns its loopback listeners. If cleanup fails or a proxy remains active on a
        // shared port, abort BEFORE stopping the service so loopback ports are never abandoned.
        if let Some(mut cfg) = config::load_config(dir)? {
            let routes = cfg.managed_routes.clone();
            let mut unresolved = Vec::new();
            for route in routes {
                match remove_managed_route_with_fresh_inspect(&route)? {
                    RouteRemoval::Disabled | RouteRemoval::AlreadyAbsent => {
                        cfg.managed_routes.retain(|r| r != &route);
                        config::save_config(dir, &cfg)?;
                    }
                    RouteRemoval::StillExposedOnSharedPort => {
                        unresolved.push(route);
                    }
                }
            }
            if !unresolved.is_empty() {
                let ports: Vec<String> = unresolved
                    .iter()
                    .map(|r| {
                        format!(
                            "https://{}:{} -> http://127.0.0.1:{}",
                            r.dns_name, r.https_port, r.local_port
                        )
                    })
                    .collect();
                bail!(
                    "Managed Tailscale Serve proxy is still active on a shared/modified port ({}); remove the `/` handler manually (`tailscale serve --https=<port> / off`) and re-run uninstall. Service was kept running and ownership records were retained in config.json.",
                    ports.join(", ")
                );
            }
        }

        if let Some(removed) = uninstall_service(dir)? {
            println!("Removed user service: {}", removed.display());
        } else {
            println!("No installed user service found.");
        }

        // Acquire and hold the exclusive instance lock through purge, guaranteeing no running
        // or starting host can race with state deletion.
        let lock = config::InstanceLock::acquire_with_retry(dir, Duration::from_secs(3))
            .await
            .with_context(|| {
                format!(
                    "pt-remote-host appears to still be running for {}; stop it before uninstalling",
                    dir.display()
                )
            })?;

        if purge {
            config::purge_owned_state(dir, &lock)?;
            println!("Purged owned files in state directory: {}", dir.display());
        }
    } else {
        // State directory is already missing, but a per-user service unit may still be installed
        // and restarting the host. Check ownership independently and remove it when safe.
        let resolved = missing_resolved
            .expect("missing_resolved is always set when canon is None");
        if let Some(removed) = uninstall_service(&resolved)? {
            println!(
                "State directory {} does not exist; removed matching user service: {}",
                state_dir.display(),
                removed.display()
            );
            eprintln!(
                "Note: config.json was already missing; run `tailscale serve status` to verify no stale Tailscale Serve routes remain."
            );
        } else {
            println!("State directory {} does not exist.", state_dir.display());
        }
    }
    Ok(())
}

async fn run_uninstall(args: UninstallArgs) -> Result<()> {
    let _lifecycle_lock = service::LifecycleLock::acquire()?;
    let state_dir = args.state_dir.unwrap_or_else(config::default_state_dir);
    run_uninstall_with(
        state_dir,
        args.purge,
        service::verify_owned_if_installed,
        service::uninstall,
    )
    .await
}

fn main() -> Result<()> {
    if let Some(code) = pt_core::maybe_run_env_probe_cli() {
        std::process::exit(code);
    }
    pt_core::enable_login_shell_path_probe();
    let cli = Cli::parse();
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    match cli.command {
        None => rt.block_on(run_serve(cli.serve)),
        Some(Command::Setup(args)) => rt.block_on(run_setup(args)),
        Some(Command::Pair(args)) => rt.block_on(run_pair(args)),
        Some(Command::Status(args)) => rt.block_on(run_status(args)),
        Some(Command::Uninstall(args)) => rt.block_on(run_uninstall(args)),
    }
}

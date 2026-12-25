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

use anyhow::{bail, ensure, Context, Result};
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
    /// Also delete state directory (including paired devices and config.json)
    #[arg(long)]
    purge: bool,
}

#[derive(Parser)]
struct SetupArgs {
    /// Loopback port for the main app listener
    #[arg(long, default_value_t = 8787)]
    port: u16,
    /// Loopback port for the isolated artifact listener
    #[arg(long, default_value_t = 8788)]
    artifact_port: u16,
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
    /// Skip installing/starting the launchd or systemd user service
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

fn exact(h: &HeaderMap, key: &str, value: &str) -> bool {
    let mut values = h.get_all(key).iter();
    values.next().is_some_and(|v| v == value) && values.next().is_none()
}

impl Policy {
    fn new(cfg: &ResolvedConfig) -> Result<(Arc<Self>, String)> {
        validate_origin(&cfg.public_origin)?;
        validate_origin(&cfg.artifact_origin)?;
        ensure!(
            cfg.public_origin != cfg.artifact_origin,
            "Artifacts require a separate origin"
        );
        let login = &cfg.allow_tailscale_user;
        ensure!(
            !login.is_empty() && login.bytes().all(|b| b.is_ascii_graphic() && b != b','),
            "Invalid login"
        );
        let (devices, token) = auth::Devices::new(cfg.state_dir.join("devices"))?;
        Ok((
            Arc::new(Self {
                public: cfg.public_origin.clone(),
                artifact: cfg.artifact_origin.clone(),
                login: login.clone(),
                scope: format!("{}\0{}", cfg.public_origin, login),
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

fn app(policy: Arc<Policy>, core: Arc<Core>, dist: Option<&Path>) -> Router {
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

fn validate_state_dir(state_dir: &Path, dist: Option<&Path>) -> Result<PathBuf> {
    let desktop = pt_core::default_state_dir();
    config::ensure_private_dir(state_dir)?;
    let state = state_dir.canonicalize()?;
    ensure!(
        state != desktop && desktop.canonicalize().ok().as_ref() != Some(&state),
        "Use a private remote state directory (distinct from desktop state)"
    );
    if let Some(d) = dist {
        if let Ok(canon_dist) = d.canonicalize() {
            ensure!(
                !state.starts_with(&canon_dist),
                "State directory cannot be inside the UI dist directory"
            );
        }
    }
    Ok(state)
}

fn resolve_dist(explicit: Option<PathBuf>) -> Result<Option<PathBuf>> {
    if let Some(dir) = explicit {
        ensure!(
            dir.join("index.html").is_file(),
            "UI dist directory {} is missing index.html (run `cd ui && npm run build`)",
            dir.display()
        );
        return Ok(Some(dir));
    }
    if assets::has_embedded_dist() {
        return Ok(None);
    }
    let fallback = PathBuf::from("ui/dist");
    if fallback.join("index.html").is_file() {
        return Ok(Some(fallback));
    }
    bail!("Build ui/dist first (`cd ui && npm run build`) or pass --dist <path>")
}

fn resolve_serve_config(args: Args) -> Result<ResolvedConfig> {
    let state_dir = args.state_dir.unwrap_or_else(config::default_state_dir);
    let saved = config::load_config(&state_dir)?;

    let port = args
        .port
        .or_else(|| saved.as_ref().map(|c| c.port))
        .unwrap_or(8787);
    let artifact_port = args
        .artifact_port
        .or_else(|| saved.as_ref().map(|c| c.artifact_port))
        .unwrap_or(8788);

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
            allow_tailscale_user = Some(id.login_name);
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

async fn shutdown_signal() {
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

async fn run_serve(args: Args) -> Result<()> {
    let no_qr = args.no_qr;
    let mut cfg = resolve_serve_config(args)?;
    let state = validate_state_dir(&cfg.state_dir, cfg.dist.as_deref())?;
    cfg.state_dir = state.clone();

    let (policy, token) = Policy::new(&cfg)?;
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
    let pair_url = format!("{}/pair?token={token}", policy.public);
    print_pairing_banner(&pair_url, !no_qr);

    let router = app(policy, core, cfg.dist.as_deref());
    axum::serve(listener, router)
        .with_graceful_shutdown(shutdown_signal())
        .await?;
    Ok(())
}

async fn run_setup(args: SetupArgs) -> Result<()> {
    let state_dir_raw = args.state_dir.unwrap_or_else(config::default_state_dir);
    let dist = resolve_dist(args.dist)?;
    let abs_dist = match dist {
        Some(d) => Some(d.canonicalize()?),
        None => None,
    };
    let state_dir = validate_state_dir(&state_dir_raw, abs_dist.as_deref())?;

    let identity = tailscale::detect_identity()?;
    let login = args
        .allow_tailscale_user
        .unwrap_or_else(|| identity.login_name.clone());
    let serve_inspection = tailscale::inspect_serve()?;
    let (https_port, artifact_https_port) = tailscale::pick_https_ports(
        &serve_inspection,
        args.port,
        args.artifact_port,
        args.https_port,
        args.artifact_https_port,
    )?;

    let public_origin = tailscale::origin_for(&identity.dns_name, https_port);
    let artifact_origin = tailscale::origin_for(&identity.dns_name, artifact_https_port);
    validate_origin(&public_origin)?;
    validate_origin(&artifact_origin)?;

    let cfg = config::HostConfig {
        public_origin: public_origin.clone(),
        artifact_origin: artifact_origin.clone(),
        allow_tailscale_user: login.clone(),
        port: args.port,
        artifact_port: args.artifact_port,
        https_port: Some(https_port),
        artifact_https_port: Some(artifact_https_port),
        dist: abs_dist,
        helper_dir: args.helper_dir.map(|p| p.canonicalize().unwrap_or(p)),
    };
    let cfg_path = config::save_config(&state_dir, &cfg)?;
    println!("Saved config to {}", cfg_path.display());

    tailscale::configure_serve(https_port, args.port)?;
    tailscale::configure_serve(artifact_https_port, args.artifact_port)?;
    println!("Configured Tailscale Serve:");
    println!("  {public_origin} -> http://127.0.0.1:{}", args.port);
    println!(
        "  {artifact_origin} -> http://127.0.0.1:{}",
        args.artifact_port
    );

    if args.no_service {
        println!(
            "Skipped service installation (--no-service). Start manually with:\n  pt-remote-host --state-dir {}",
            state_dir.display()
        );
        return Ok(());
    }

    let exe = std::env::current_exe()
        .context("Could not determine current executable path")?
        .canonicalize()
        .context("Could not canonicalize current executable path")?;
    let unit_path = service::install_and_start(&exe, &state_dir)?;
    println!("Installed and started user service: {}", unit_path.display());

    #[cfg(unix)]
    {
        match control::request_pair(&state_dir, Duration::from_secs(10)).await {
            Ok(url) => {
                print_pairing_banner(&url, !args.no_qr);
                println!("Open the link on your phone (on Tailscale), tap Pair, then Share -> Add to Home Screen.");
            }
            Err(err) => {
                eprintln!(
                    "Service started, but could not fetch pairing token yet ({err:#}).\nCheck {} and run `pt-remote-host pair`.",
                    state_dir.join("remote-host.log").display()
                );
            }
        }
    }

    Ok(())
}

async fn run_pair(args: PairArgs) -> Result<()> {
    let state_dir = args.state_dir.unwrap_or_else(config::default_state_dir);
    #[cfg(unix)]
    {
        let url = control::request_pair(&state_dir, Duration::from_secs(2)).await?;
        print_pairing_banner(&url, !args.no_qr);
        Ok(())
    }
    #[cfg(not(unix))]
    {
        let _ = (state_dir, args.no_qr);
        bail!("`pt-remote-host pair` requires Unix domain sockets")
    }
}

async fn run_status(args: StateDirArg) -> Result<()> {
    let state_dir = args.state_dir.unwrap_or_else(config::default_state_dir);
    #[cfg(unix)]
    {
        match control::request_status(&state_dir).await {
            Ok(s) => {
                println!("Status:          running (pid {})", s.pid);
                println!("Version:         {}", s.version);
                println!("Public origin:   {} (127.0.0.1:{})", s.public_origin, s.port);
                println!(
                    "Artifact origin: {} (127.0.0.1:{})",
                    s.artifact_origin, s.artifact_port
                );
                println!("Tailscale user:  {}", s.allow_tailscale_user);
                println!("Paired devices:  {}", s.paired_devices);
                println!("State dir:       {}", state_dir.display());
            }
            Err(_) => {
                println!("Status:    stopped");
                println!("State dir: {}", state_dir.display());
                if let Some(cfg) = config::load_config(&state_dir)? {
                    println!("Configured public origin:   {}", cfg.public_origin);
                    println!("Configured artifact origin: {}", cfg.artifact_origin);
                }
            }
        }
        Ok(())
    }
    #[cfg(not(unix))]
    {
        let _ = state_dir;
        bail!("`pt-remote-host status` requires Unix domain sockets")
    }
}

fn run_uninstall(args: UninstallArgs) -> Result<()> {
    let state_dir = args.state_dir.unwrap_or_else(config::default_state_dir);
    if let Some(removed) = service::uninstall()? {
        println!("Removed user service: {}", removed.display());
    } else {
        println!("No installed user service found.");
    }

    if let Some(cfg) = config::load_config(&state_dir)? {
        for port in [cfg.https_port, cfg.artifact_https_port].into_iter().flatten() {
            match tailscale::disable_serve(port) {
                Ok(()) => println!("Disabled Tailscale Serve on HTTPS port {port}"),
                Err(err) => eprintln!("Warning: could not disable Tailscale Serve port {port}: {err:#}"),
            }
        }
    }

    if args.purge && state_dir.exists() {
        std::fs::remove_dir_all(&state_dir)?;
        println!("Purged state directory: {}", state_dir.display());
    }
    Ok(())
}

fn main() -> Result<()> {
    if let Some(code) = pt_core::maybe_run_env_probe_cli() {
        std::process::exit(code);
    }
    let cli = Cli::parse();
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    match cli.command {
        None => rt.block_on(run_serve(cli.serve)),
        Some(Command::Setup(args)) => rt.block_on(run_setup(args)),
        Some(Command::Pair(args)) => rt.block_on(run_pair(args)),
        Some(Command::Status(args)) => rt.block_on(run_status(args)),
        Some(Command::Uninstall(args)) => run_uninstall(args),
    }
}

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
    /// Loopback port for the main app listener (must be non-zero and distinct from --artifact-port)
    #[arg(long, default_value_t = 8787)]
    port: u16,
    /// Loopback port for the isolated artifact listener (must be non-zero and distinct from --port)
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

    let router = app(policy, core, cfg.dist.as_deref());
    axum::serve(listener, router)
        .with_graceful_shutdown(shutdown_signal())
        .await?;
    Ok(())
}

fn validate_setup_ports(port: u16, artifact_port: u16) -> Result<()> {
    ensure!(
        port != 0 && artifact_port != 0,
        "--port and --artifact-port must be non-zero in setup"
    );
    ensure!(
        port != artifact_port,
        "--port ({port}) and --artifact-port ({artifact_port}) must differ"
    );
    Ok(())
}

async fn check_loopback_ports_free(port: u16, artifact_port: u16) -> Result<()> {
    let l1 = TcpListener::bind(("127.0.0.1", port)).await.with_context(|| {
        format!(
            "Loopback port 127.0.0.1:{port} is already in use by another process; pick a different --port"
        )
    })?;
    let l2 = TcpListener::bind(("127.0.0.1", artifact_port))
        .await
        .with_context(|| {
            format!(
                "Loopback port 127.0.0.1:{artifact_port} is already in use by another process; pick a different --artifact-port"
            )
        })?;
    drop(l2);
    drop(l1);
    Ok(())
}

fn restore_previous_config(state_dir: &Path, prev: Option<&config::HostConfig>) {
    match prev {
        Some(old) => {
            let _ = config::save_config(state_dir, old);
        }
        None => {
            let _ = std::fs::remove_file(state_dir.join(config::CONFIG_FILE));
        }
    }
}

async fn run_setup(args: SetupArgs) -> Result<()> {
    validate_setup_ports(args.port, args.artifact_port)?;

    let state_dir_raw = args.state_dir.unwrap_or_else(config::default_state_dir);
    let abs_dist = resolve_dist(args.dist)?;

    // Validate state_dir BEFORE reading any existing config or mutating permissions.
    let prev_cfg = match config::validate_existing_state_dir(&state_dir_raw, abs_dist.as_deref())? {
        Some(canon) => config::load_config(&canon)?,
        None => None,
    };

    let identity = tailscale::detect_identity()?;
    let login = match args.allow_tailscale_user {
        Some(explicit) => explicit,
        None => identity.login_name.clone().ok_or_else(|| {
            anyhow!("Could not determine Tailscale login name; pass --allow-tailscale-user")
        })?,
    };
    validate_login(&login)?;

    let initial_inspection = tailscale::inspect_serve()?;
    let prev_managed = prev_cfg.as_ref().filter(|c| c.serve_managed);
    let prev_app_https = prev_managed.and_then(|c| c.https_port);
    let prev_art_https = prev_managed.and_then(|c| c.artifact_https_port);
    let (https_port, artifact_https_port) = tailscale::pick_https_ports(
        &initial_inspection,
        &identity.dns_name,
        args.port,
        args.artifact_port,
        args.https_port,
        args.artifact_https_port,
        prev_app_https,
        prev_art_https,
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
        port: args.port,
        artifact_port: args.artifact_port,
        https_port: Some(https_port),
        artifact_https_port: Some(artifact_https_port),
        serve_managed: false,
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
            "  tailscale serve --bg --https={https_port} http://127.0.0.1:{}",
            args.port
        );
        println!(
            "  tailscale serve --bg --https={artifact_https_port} http://127.0.0.1:{}",
            args.artifact_port
        );
        return Ok(());
    }

    // Refuse if a foreground (non-service) pt-remote-host is already running for this state dir,
    // or if an unrelated process already owns either loopback port.
    #[cfg(unix)]
    {
        if let control::StatusQuery::Running(existing) = control::query_status(&state_dir).await? {
            if service::running_service_pid() != Some(existing.pid) {
                bail!(
                    "A foreground pt-remote-host (pid {}) is already running for {}; stop it before running `setup`",
                    existing.pid,
                    state_dir.display()
                );
            }
        } else {
            check_loopback_ports_free(args.port, args.artifact_port).await?;
        }
    }

    let cfg_path = config::save_config(&state_dir, &new_cfg)?;
    println!("Saved config to {}", cfg_path.display());

    let exe = std::env::current_exe()
        .context("Could not determine current executable path")?
        .canonicalize()
        .context("Could not canonicalize current executable path")?;
    let installed = match service::install_and_start(&exe, &state_dir) {
        Ok(s) => s,
        Err(err) => {
            restore_previous_config(&state_dir, prev_cfg.as_ref());
            return Err(err);
        }
    };
    println!(
        "Installed and started user service: {}",
        installed.path.display()
    );

    let rollback_service = |state_dir: &Path,
                            prev_cfg: Option<&config::HostConfig>,
                            installed: &service::InstalledService| {
        restore_previous_config(state_dir, prev_cfg);
        let _ = service::restore_or_remove(
            &installed.path,
            installed.previous_unit.as_deref(),
            state_dir,
        );
    };

    // Confirm the managed service is actually up and owns the exact origins, login, ports, and PID.
    #[cfg(unix)]
    {
        let status =
            match control::request_status_with_retry(&state_dir, Duration::from_secs(10)).await {
                Ok(s) => s,
                Err(err) => {
                    rollback_service(&state_dir, prev_cfg.as_ref(), &installed);
                    bail!(
                        "Service failed to become ready ({err:#}). {}",
                        service::diagnostic_hint(&state_dir)
                    );
                }
            };
        let pid_ok = service::running_service_pid().is_none_or(|svc_pid| svc_pid == status.pid);
        if !pid_ok
            || status.port != args.port
            || status.artifact_port != args.artifact_port
            || status.public_origin != public_origin
            || status.artifact_origin != artifact_origin
            || status.allow_tailscale_user != login
        {
            rollback_service(&state_dir, prev_cfg.as_ref(), &installed);
            bail!(
                "Running service identity/ports did not match requested setup (pid={}, ports={}/{})",
                status.pid,
                status.port,
                status.artifact_port
            );
        }
    }

    // Re-inspect Tailscale Serve immediately before publishing each route; roll back safely on failure.
    let app_target = format!("http://127.0.0.1:{}", args.port);
    let art_target = format!("http://127.0.0.1:{}", args.artifact_port);

    let publish_route = |https_p: u16, local_p: u16, prev_owned: Option<u16>, target: &str| -> Result<bool> {
        let fresh = tailscale::inspect_serve()?;
        if fresh.is_funnel_enabled(https_p) {
            bail!("Refusing to publish to Funnel-enabled Tailscale Serve port {https_p}");
        }
        let was_free = fresh.is_free(https_p);
        let reuse_ok = prev_owned == Some(https_p)
            && fresh.is_exclusively_owned(&identity.dns_name, https_p, target);
        ensure!(
            was_free || reuse_ok,
            "Tailscale Serve HTTPS port {https_p} changed before publication; aborting to avoid clobbering a foreign route"
        );
        tailscale::configure_serve(https_p, local_p)?;
        Ok(was_free)
    };

    let safe_rollback_port = |https_p: u16, target: &str| {
        if let Ok(fresh) = tailscale::inspect_serve() {
            if fresh.is_exclusively_owned(&identity.dns_name, https_p, target) {
                let _ = tailscale::disable_serve(https_p);
            }
        }
    };

    let app_created = match publish_route(https_port, args.port, prev_app_https, &app_target) {
        Ok(created) => created,
        Err(err) => {
            rollback_service(&state_dir, prev_cfg.as_ref(), &installed);
            return Err(err);
        }
    };
    if let Err(err) = publish_route(
        artifact_https_port,
        args.artifact_port,
        prev_art_https,
        &art_target,
    ) {
        if app_created {
            safe_rollback_port(https_port, &app_target);
        }
        rollback_service(&state_dir, prev_cfg.as_ref(), &installed);
        return Err(err);
    }

    // Record serve_managed = true only after both routes are confirmed published.
    new_cfg.serve_managed = true;
    config::save_config(&state_dir, &new_cfg)?;

    // Re-inspect before cleaning up any previously managed HTTPS ports that changed.
    if let Some(old) = prev_managed {
        if let Ok(fresh) = tailscale::inspect_serve() {
            for (old_https, old_local) in [
                (old.https_port, old.port),
                (old.artifact_https_port, old.artifact_port),
            ] {
                if let Some(p) = old_https {
                    if p != https_port && p != artifact_https_port {
                        let expected = format!("http://127.0.0.1:{old_local}");
                        if fresh.is_exclusively_owned(&identity.dns_name, p, &expected) {
                            let _ = tailscale::disable_serve(p);
                        }
                    }
                }
            }
        }
    }

    println!("Configured Tailscale Serve:");
    println!("  {public_origin} -> http://127.0.0.1:{}", args.port);
    println!(
        "  {artifact_origin} -> http://127.0.0.1:{}",
        args.artifact_port
    );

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

async fn run_uninstall(args: UninstallArgs) -> Result<()> {
    let state_dir = args.state_dir.unwrap_or_else(config::default_state_dir);
    let canon = config::validate_existing_state_dir(&state_dir, None)?;

    if let Some(dir) = &canon {
        if let Some(removed) = service::uninstall(dir)? {
            println!("Removed user service: {}", removed.display());
        } else {
            println!("No installed user service found.");
        }

        // Acquire and hold the exclusive instance lock through route cleanup and purge,
        // guaranteeing no running or starting host can race with teardown.
        let lock = config::InstanceLock::acquire_with_retry(dir, Duration::from_secs(3))
            .await
            .with_context(|| {
                format!(
                    "pt-remote-host appears to still be running for {}; stop it before uninstalling",
                    dir.display()
                )
            })?;

        if let Some(cfg) = config::load_config(dir)? {
            if cfg.serve_managed {
                let host = url::Url::parse(&cfg.public_origin)
                    .ok()
                    .and_then(|u| u.domain().map(str::to_string))
                    .ok_or_else(|| {
                        anyhow!(
                            "Could not parse hostname from config.json; retaining ownership record so Serve routes are not orphaned"
                        )
                    })?;
                let insp = tailscale::inspect_serve().context(
                    "Could not inspect Tailscale Serve; retaining config.json so managed Serve routes can be cleaned up later",
                )?;
                for (https_opt, local_port) in [
                    (cfg.https_port, cfg.port),
                    (cfg.artifact_https_port, cfg.artifact_port),
                ] {
                    let Some(port) = https_opt else { continue };
                    let expected_target = format!("http://127.0.0.1:{local_port}");
                    if insp.is_exclusively_owned(&host, port, &expected_target) {
                        tailscale::disable_serve(port)?;
                        println!("Disabled Tailscale Serve on HTTPS port {port}");
                    } else if !insp.is_free(port) {
                        eprintln!(
                            "Preserving Tailscale Serve port {port}: route is no longer exclusively owned by {host} -> {expected_target}"
                        );
                    }
                }
            }
        }

        if args.purge {
            config::purge_owned_state(dir, &lock)?;
            println!("Purged owned files in state directory: {}", dir.display());
        }
    } else {
        println!("State directory {} does not exist.", state_dir.display());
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
        Some(Command::Uninstall(args)) => rt.block_on(run_uninstall(args)),
    }
}

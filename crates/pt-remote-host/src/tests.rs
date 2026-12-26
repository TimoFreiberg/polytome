use super::*;
use futures_util::{SinkExt, StreamExt};
use reqwest::{Client, RequestBuilder};
use serde_json::{json, Value};
use std::fs;
use tokio_tungstenite::{
    tungstenite::{client::IntoClientRequest, Error, Message},
    MaybeTlsStream, WebSocketStream,
};

const HOST: &str = "phone.test.ts.net";
const ORIGIN: &str = "https://phone.test.ts.net";
const ART: &str = "https://phone.test.ts.net:8443";
const USER: &str = "alice@example.test";

fn resolved(root: &Path) -> ResolvedConfig {
    ResolvedConfig {
        port: 0,
        artifact_port: 0,
        public_origin: ORIGIN.into(),
        artifact_origin: ART.into(),
        allow_tailscale_user: USER.into(),
        state_dir: root.join("remote"),
        dist: Some(root.join("dist")),
        helper_dir: None,
    }
}

#[test]
fn rejects_insecure_or_ambiguous_origins() {
    let tmp = tempfile::tempdir().unwrap();
    let mut cfg = resolved(tmp.path());
    for bad in [
        "http://phone.test.ts.net",
        "https://foo/path",
        "https://foo@bar",
        "https://*.test.ts.net",
        "https://foo?x",
        "https://foo:443",
        ART,
    ] {
        cfg.public_origin = bad.into();
        assert!(Policy::new(&cfg, true).is_err(), "{bad}");
    }
}

#[tokio::test]
async fn imports_only_ssh_preferences() {
    let tmp = tempfile::tempdir().unwrap();
    let state = tmp.path().join("remote");
    let file = tmp.path().join("client-store.json");
    let settings = json!({"preferences":{"ssh_hosts":[{"alias":"build"}],"font_size_px":23},
        "prompt_drafts":{"private":"secret"}})
    .to_string();
    fs::write(&file, &settings).unwrap();
    import_hosts(tmp.path(), &state).await.unwrap();
    assert_eq!(fs::read_to_string(file).unwrap(), settings);
    let imported = fs::read_to_string(state.join("client-store.json")).unwrap();
    assert!(!imported.contains("secret"));
    let v: Value = serde_json::from_str(&imported).unwrap();
    assert_eq!(v["preferences"]["ssh_hosts"][0]["alias"], "build");
    assert_ne!(v["preferences"]["font_size_px"], 23);
}

struct Server {
    client: Client,
    addr: String,
    sandbox: String,
    pair: String,
    task: tokio::task::JoinHandle<()>,
}
impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

impl Server {
    async fn start(root: &Path) -> Self {
        let cfg = resolved(root);
        let (policy, token) = Policy::new(&cfg, true).unwrap();
        let token = token.unwrap();
        let dist = cfg.dist.as_ref().unwrap();
        fs::create_dir_all(dist).unwrap();
        fs::write(dist.join("index.html"), "desktop").unwrap();
        let data = root.join("data");
        let project = root.join("project");
        fs::create_dir_all(&project).unwrap();
        fs::write(project.join("example.html"), "<h1>Isolated</h1>").unwrap();
        let session = data.join("sessions-v1/0wsdisc01");
        fs::create_dir_all(&session).unwrap();
        fs::write(session.join("session.json"),json!({
            "version":2,"session_id":"0wsdisc01","project_path":project,
            "created_at":"2026-01-01T00:00:00Z","last_activity_at":"2026-01-01T00:00:00Z",
            "usage_tracking":true,"first_user_activity_at":null,"last_user_message_preview":"",
            "initial_model_name":"test-model","initial_selection":{"from_model":null,"to_model":"test-model",
                "reasoning_effort":"medium","assignments":{},"effective_options":{},"nondefault_explicit":{},
                "quarantined":false,"created_seq":0},"initial_facet":{"name":"default"},
            "harness_type":"simulator","inferred_title":"fixture","parent_session_id":{"kind":"standalone"}
        }).to_string()).unwrap();
        fs::write(
            cfg.state_dir.join("sidebar-membership.json"),
            json!({
                "working_order":["local:0wsdisc01"],"working_set":["local:0wsdisc01"],"archived":{}
            })
            .to_string(),
        )
        .unwrap();
        let core = Arc::new(
            Core::with_options(CoreOptions {
                state_dir_override: Some(cfg.state_dir),
                polytoken_data_dir_override: Some(data),
                polytoken_config_dir_override: Some(root.join("config")),
                polytoken_bin_override: Some("/nonexistent/polytoken".into()),
                sandbox_host: Some(policy.sandbox(0)),
                ..Default::default()
            })
            .await
            .unwrap(),
        );
        let (shutdown_tx, _shutdown_rx) = tokio::sync::watch::channel(false);
        let core_for_updater = Arc::clone(&core);
        let updater = updater::RemoteUpdater::new(
            false,
            Arc::new(move |snap| {
                core_for_updater.emit_update_state_changed(snap);
            }),
            shutdown_tx,
        );
        let sandbox = format!("http://127.0.0.1:{}", core.sandbox_port());
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        let router = app(policy, core, updater, cfg.dist.as_deref());
        let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        Self {
            addr,
            sandbox,
            task,
            pair: format!("/pair?token={token}"),
            client: Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .unwrap(),
        }
    }

    fn request(&self, method: Method, path: &str) -> RequestBuilder {
        self.client
            .request(method, format!("http://{}{path}", self.addr))
            .header("host", HOST)
    }

    async fn pair_device(&self) -> String {
        let post = || {
            self.request(Method::POST, &self.pair)
                .header("origin", ORIGIN)
                .header("tailscale-user-login", USER)
        };
        let response = post().send().await.unwrap();
        assert_eq!(response.status(), 303);
        let cookie = response.headers()["set-cookie"].to_str().unwrap();
        for attr in [
            "Secure",
            "HttpOnly",
            "SameSite=Strict",
            "Max-Age=",
            "Path=/",
        ] {
            assert!(cookie.contains(attr));
        }
        assert_eq!(post().send().await.unwrap().status(), 403);
        cookie.split(';').next().unwrap().to_owned()
    }

    async fn ws(
        &self,
        host: &str,
        origin: &str,
        login: &str,
        cookie: &str,
    ) -> Result<Socket, Error> {
        let mut req = format!("ws://{}/api/bridge", self.addr)
            .into_client_request()
            .unwrap();
        for (k, v) in [
            ("host", host),
            ("origin", origin),
            ("tailscale-user-login", login),
            ("cookie", cookie),
        ] {
            if !v.is_empty() {
                req.headers_mut().insert(k, v.parse().unwrap());
            }
        }
        tokio_tungstenite::connect_async(req).await.map(|p| p.0)
    }
}

#[tokio::test]
async fn two_gates_on_http_and_upgrade_and_persistent_devices() {
    let tmp = tempfile::tempdir().unwrap();
    let s = Server::start(tmp.path()).await;
    for login in ["", "bob"] {
        let mut req = s.request(Method::POST, &s.pair).header("origin", ORIGIN);
        if !login.is_empty() {
            req = req.header("tailscale-user-login", login);
        }
        assert_eq!(req.send().await.unwrap().status(), 403);
    }
    let form = s
        .request(Method::GET, &s.pair)
        .header("sec-fetch-mode", "navigate")
        .header("tailscale-user-login", USER)
        .send()
        .await
        .unwrap();
    assert_eq!(form.status(), 200);
    assert_eq!(form.headers()["referrer-policy"], "strict-origin");
    for (url, origin) in [(s.pair.as_str(), "null"), ("/pair?token=wrong", ORIGIN)] {
        assert_eq!(
            s.request(Method::POST, url)
                .header("origin", origin)
                .header("tailscale-user-login", USER)
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
    }
    let cookie = s.pair_device().await;
    for (host, origin, user, device) in [
        ("other", ORIGIN, USER, cookie.as_str()),
        (HOST, "https://phone.test.ts.net.evil", USER, &cookie),
        (HOST, "", USER, &cookie),
        (HOST, "null", USER, &cookie),
        (HOST, ORIGIN, "", &cookie),
        (HOST, ORIGIN, "bob", &cookie),
        (HOST, ORIGIN, USER, ""),
        (HOST, ORIGIN, USER, "__Host-pt-device=invalid"),
    ] {
        let mut req = s
            .client
            .get(format!("http://{}/mobile", s.addr))
            .header("host", host);
        for (k, v) in [
            ("origin", origin),
            ("tailscale-user-login", user),
            ("cookie", device),
        ] {
            if !v.is_empty() {
                req = req.header(k, v);
            }
        }
        assert_eq!(req.send().await.unwrap().status(), 403);
        assert!(
            matches!(s.ws(host,origin,user,device).await,Err(Error::Http(r)) if r.status()==403)
        );
    }
    let get = |s: &Server| {
        s.request(Method::GET, "/mobile")
            .header("sec-fetch-mode", "navigate")
            .header("tailscale-user-login", USER)
            .header("cookie", &cookie)
    };
    let response = get(&s).send().await.unwrap();
    let csp = response.headers()["content-security-policy"]
        .to_str()
        .unwrap();
    assert!(csp.contains(&format!("frame-src {ART};")));
    assert!(csp.contains(&format!("connect-src {ORIGIN} wss://{HOST};")));
    assert_eq!(response.text().await.unwrap(), "desktop");
    drop(s);
    fs::write(tmp.path().join("dist/mobile.html"), "phone").unwrap();
    let restarted = Server::start(tmp.path()).await;
    assert_eq!(
        get(&restarted).send().await.unwrap().text().await.unwrap(),
        "phone"
    );
    let entry = fs::read_dir(tmp.path().join("remote/devices"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap();
    assert_ne!(entry.file_name(), cookie.split_once('=').unwrap().1);
    fs::remove_file(entry.path()).unwrap();
    assert_eq!(get(&restarted).send().await.unwrap().status(), 403);
}

async fn exchange(socket: &mut Socket, msg: Value) -> Value {
    socket
        .send(Message::Text(msg.to_string().into()))
        .await
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let frame = socket.next().await.unwrap().unwrap();
            let reply: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
            if reply.get("event").is_none() {
                return reply;
            }
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn rpc_policy_and_isolated_artifact_capability() {
    let tmp = tempfile::tempdir().unwrap();
    let s = Server::start(tmp.path()).await;
    let cookie = s.pair_device().await;
    let mut ws = s.ws(HOST, ORIGIN, USER, &cookie).await.unwrap();
    assert_eq!(
        exchange(&mut ws, json!({"ping":42})).await,
        json!({"pong":42})
    );
    for kind in [
        "terminal_create",
        "terminal_write",
        "terminal_close",
        "terminal_list",
        "terminal_attach",
        "terminal_resize",
        "run_local_shell",
        "fs_write",
        "configure_ssh_hosts",
        "save_preferences",
        "confirm_quit",
        "ack_quit_probe",
        "open_external_url",
        "open_artifact_ticket",
        "future_rpc",
    ] {
        let reply = exchange(
            &mut ws,
            json!({"id":1,"req":{"type":kind,"target":{"kind":"plugin_surface"}}}),
        )
        .await;
        assert_eq!(reply["res"]["error"]["code"], "remote_forbidden", "{kind}");
    }

    // Updater RPCs are handled directly by the remote host updater (not remote_forbidden).
    let update_state = exchange(&mut ws, json!({"id":10,"req":{"type":"get_update_state"}})).await;
    assert_eq!(update_state["res"]["ok"], true, "{update_state}");
    assert_eq!(update_state["res"]["data"]["status"], "disabled");
    assert!(update_state["res"]["data"]["current_version"].as_str().is_some());
    assert!(update_state["res"]["data"]["disabled_reason"].as_str().is_some());

    let check_res = exchange(&mut ws, json!({"id":11,"req":{"type":"check_for_update"}})).await;
    assert_eq!(check_res["res"]["ok"], true, "{check_res}");
    assert_eq!(check_res["res"]["data"]["status"], "disabled");

    for kind in ["install_update", "commit_update_install", "abort_update_install"] {
        let reply = exchange(&mut ws, json!({"id":12,"req":{"type":kind}})).await;
        assert_eq!(reply["res"]["ok"], false, "{kind}: {reply}");
        assert_eq!(reply["res"]["error"]["code"], "updater_disabled", "{kind}");
    }
    let bootstrap = exchange(&mut ws, json!({"id":2,"req":{"type":"get_bootstrap"}})).await;
    assert_eq!(bootstrap["res"]["ok"], true);
    let ticket = exchange(
        &mut ws,
        json!({"id":3,"req":{"type":"open_artifact_ticket",
        "session_key":"local:0wsdisc01","target":{"kind":"file","path":"example.html"}}}),
    )
    .await;
    assert_eq!(ticket["res"]["ok"], true, "{ticket}");
    let url = ticket["res"]["data"]["sandbox_url"].as_str().unwrap();
    let path = url.strip_prefix(ART).unwrap();
    let artifact = |host: &str, origin: &str| {
        s.client
            .get(format!("{}{path}", s.sandbox))
            .header("host", host)
            .header("origin", origin)
            .header("tailscale-user-login", USER)
    };
    assert_eq!(artifact(HOST, ART).send().await.unwrap().status(), 403);
    assert_eq!(
        artifact(authority(ART), ORIGIN)
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    let load = || artifact(authority(ART), ART).send();
    let page = load().await.unwrap();
    let csp = page
        .headers()
        .get_all("content-security-policy")
        .iter()
        .map(|h| h.to_str().unwrap())
        .collect::<String>();
    assert!(csp.contains("connect-src 'none'") && csp.contains("sandbox allow-scripts"));
    assert!(page.text().await.unwrap().contains("<h1>Isolated</h1>"));
    let revoke = exchange(
        &mut ws,
        json!({"id":4,"req":{"type":"revoke_artifact_ticket","sandbox_url":url}}),
    )
    .await;
    assert_eq!(revoke["res"]["ok"], true);
    assert_eq!(load().await.unwrap().status(), 404);
}

#[tokio::test]
async fn pair_restores_token_on_persistence_failure_and_rejects_replay_after_success() {
    let tmp = tempfile::tempdir().unwrap();
    let s = Server::start(tmp.path()).await;
    let devices_dir = tmp.path().join("remote/devices");
    fs::remove_dir(&devices_dir).unwrap();

    let post = || {
        s.request(Method::POST, &s.pair)
            .header("origin", ORIGIN)
            .header("tailscale-user-login", USER)
    };

    let failed = post().send().await.unwrap();
    assert_eq!(failed.status(), 500);
    let body = failed.text().await.unwrap();
    assert!(
        body.contains("Failed to persist paired device credentials; retry pairing."),
        "unexpected 500 body: {body:?}"
    );

    fs::create_dir(&devices_dir).unwrap();
    let cookie = s.pair_device().await;
    let response = s
        .request(Method::GET, "/mobile")
        .header("sec-fetch-mode", "navigate")
        .header("tailscale-user-login", USER)
        .header("cookie", &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
}

#[tokio::test]
async fn chunked_25mb_attachment_upload_succeeds_over_websocket_cap() {
    fn encode_b64(bytes: &[u8]) -> String {
        const TABLE: &[u8; 64] =
            b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
        for chunk in bytes.chunks(3) {
            let b0 = chunk[0] as u32;
            let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
            let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
            let n = (b0 << 16) | (b1 << 8) | b2;
            out.push(TABLE[((n >> 18) & 63) as usize] as char);
            out.push(TABLE[((n >> 12) & 63) as usize] as char);
            out.push(if chunk.len() > 1 {
                TABLE[((n >> 6) & 63) as usize] as char
            } else {
                '='
            });
            out.push(if chunk.len() > 2 {
                TABLE[(n & 63) as usize] as char
            } else {
                '='
            });
        }
        out
    }

    let tmp = tempfile::tempdir().unwrap();
    let s = Server::start(tmp.path()).await;
    let cookie = s.pair_device().await;
    let mut ws = s.ws(HOST, ORIGIN, USER, &cookie).await.unwrap();

    const MAX_25MB: u64 = 25 * 1024 * 1024;
    let start = exchange(
        &mut ws,
        json!({
            "id": 100,
            "req": {
                "type": "attachment_upload_start",
                "session_key": "local:0wsdisc01",
                "filename": "big-archive.bin",
                "expected_bytes": MAX_25MB
            }
        }),
    )
    .await;
    assert_eq!(start["res"]["ok"], true, "start failed: {start}");
    let upload_id = start["res"]["data"]["upload_id"]
        .as_str()
        .unwrap()
        .to_string();
    let chunk_bytes = start["res"]["data"]["chunk_bytes"].as_u64().unwrap() as usize;
    assert!(chunk_bytes > 0 && chunk_bytes <= 1024 * 1024);

    let chunk_b64 = encode_b64(&vec![0x33u8; chunk_bytes]);
    let mut sent = 0u64;
    let mut req_id = 101u64;
    while sent < MAX_25MB {
        let take = ((MAX_25MB - sent) as usize).min(chunk_bytes);
        let data = if take == chunk_bytes {
            chunk_b64.clone()
        } else {
            encode_b64(&vec![0x33u8; take])
        };
        let reply = exchange(
            &mut ws,
            json!({
                "id": req_id,
                "req": {
                    "type": "attachment_upload_chunk",
                    "upload_id": &upload_id,
                    "data_base64": data
                }
            }),
        )
        .await;
        assert_eq!(reply["res"]["ok"], true, "chunk failed: {reply}");
        sent += take as u64;
        req_id += 1;
    }

    let fin = exchange(
        &mut ws,
        json!({
            "id": req_id,
            "req": {
                "type": "attachment_upload_finish",
                "upload_id": &upload_id
            }
        }),
    )
    .await;
    assert_eq!(fin["res"]["ok"], true, "finish failed: {fin}");
    assert_eq!(
        fin["res"]["data"]["rel_path"],
        "scratch/uploads/big-archive.bin"
    );
    assert_eq!(fin["res"]["data"]["bytes_written"], MAX_25MB);

    // 25 MiB + 1 byte is rejected cleanly.
    let too_big = exchange(
        &mut ws,
        json!({
            "id": req_id + 1,
            "req": {
                "type": "attachment_upload_start",
                "session_key": "local:0wsdisc01",
                "filename": "oversize.bin",
                "expected_bytes": MAX_25MB + 1
            }
        }),
    )
    .await;
    assert_eq!(too_big["res"]["ok"], false);
    assert_eq!(too_big["res"]["error"]["code"], "file_too_large");
}

#[cfg(unix)]
#[tokio::test]
async fn control_socket_mints_pairing_and_reports_status() {
    let tmp = tempfile::tempdir().unwrap();
    let state = tmp.path().join("remote");
    fs::create_dir_all(&state).unwrap();
    let cfg = resolved(tmp.path());
    let (policy, initial_token) = Policy::new(&cfg, false).unwrap();
    assert!(initial_token.is_none());
    let _guard = control::start_server(
        &state,
        Arc::new(control::ControlTarget {
            public_origin: policy.public.clone(),
            artifact_origin: policy.artifact.clone(),
            allow_tailscale_user: policy.login.clone(),
            port: 8787,
            artifact_port: 8788,
            devices: policy.devices.clone(),
        }),
    )
    .unwrap();

    let control::StatusQuery::Running(status_before) =
        control::query_status(&state).await.unwrap()
    else {
        panic!("expected running status");
    };
    assert_eq!(status_before.public_origin, ORIGIN);
    assert_eq!(status_before.artifact_origin, ART);
    assert_eq!(status_before.paired_devices, 0);

    let url = control::request_pair(&state, Duration::from_secs(2))
        .await
        .unwrap();
    let token = url
        .strip_prefix(&format!("{ORIGIN}/pair?token="))
        .expect("pairing url should match public origin");
    assert!(policy.devices.valid(token));

    policy.devices.pair(token, &policy.scope).await.unwrap();
    let control::StatusQuery::Running(status_after) =
        control::query_status(&state).await.unwrap()
    else {
        panic!("expected running status");
    };
    assert_eq!(status_after.paired_devices, 1);
}

#[test]
fn saved_config_loads_and_cli_flags_override() {
    let tmp = tempfile::tempdir().unwrap();
    let state = tmp.path().join("remote");
    let dist = tmp.path().join("dist");
    fs::create_dir_all(&dist).unwrap();
    fs::write(dist.join("index.html"), "ok").unwrap();

    let saved = config::HostConfig {
        public_origin: ORIGIN.into(),
        artifact_origin: ART.into(),
        allow_tailscale_user: USER.into(),
        port: 9101,
        artifact_port: 9102,
        https_port: Some(8443),
        artifact_https_port: Some(8444),
        managed_routes: vec![],
        serve_managed: None,
        dist: Some(dist.clone()),
        helper_dir: None,
    };
    config::save_config(&state, &saved).unwrap();

    let resolved_cfg = resolve_serve_config(Args {
        port: Some(9200),
        artifact_port: None,
        public_origin: None,
        artifact_origin: None,
        allow_tailscale_user: None,
        state_dir: Some(state),
        dist: None,
        helper_dir: None,
        no_qr: true,
        service: true,
    })
    .unwrap();
    assert_eq!(resolved_cfg.port, 9200);
    assert_eq!(resolved_cfg.artifact_port, 9102);
    assert_eq!(resolved_cfg.public_origin, ORIGIN);
    assert_eq!(resolved_cfg.artifact_origin, ART);
    assert_eq!(resolved_cfg.allow_tailscale_user, USER);
    assert_eq!(resolved_cfg.dist, Some(dist.canonicalize().unwrap()));
}

#[test]
fn purge_refuses_unmarked_dir_and_preserves_unknown_files() {
    let tmp = tempfile::tempdir().unwrap();
    let foreign = tmp.path().join("foreign");
    config::ensure_validated_private_dir(&foreign, None).unwrap();
    fs::write(foreign.join("notes.txt"), "keep me").unwrap();
    let foreign_lock = config::InstanceLock::acquire(&foreign).unwrap();

    // Missing config.json ownership marker -> refuses to purge
    assert!(config::purge_owned_state(&foreign, &foreign_lock).is_err());
    assert!(foreign.join("notes.txt").exists());
    drop(foreign_lock);

    // Valid owned dir with an extra unrelated file -> removes owned files only
    let owned = tmp.path().join("owned");
    let cfg = config::HostConfig {
        public_origin: ORIGIN.into(),
        artifact_origin: ART.into(),
        allow_tailscale_user: USER.into(),
        port: 8787,
        artifact_port: 8788,
        https_port: Some(8443),
        artifact_https_port: Some(8444),
        managed_routes: vec![],
        serve_managed: None,
        dist: None,
        helper_dir: None,
    };
    config::save_config(&owned, &cfg).unwrap();
    fs::create_dir_all(owned.join("devices")).unwrap();
    fs::write(owned.join("devices/dev1"), "").unwrap();
    fs::write(owned.join("session-read-state.json"), "{}").unwrap();
    fs::write(owned.join("extra-user-file.txt"), "preserve").unwrap();

    let owned_lock = config::InstanceLock::acquire(&owned).unwrap();
    config::purge_owned_state(&owned, &owned_lock).unwrap();
    assert!(!owned.join("config.json").exists());
    assert!(!owned.join("devices").exists());
    assert!(!owned.join("session-read-state.json").exists());
    assert!(owned.join("extra-user-file.txt").exists());
}

#[cfg(unix)]
#[test]
fn rejects_group_or_world_accessible_state_dir() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let loose = tmp.path().join("loose");
    fs::create_dir(&loose).unwrap();
    fs::set_permissions(&loose, fs::Permissions::from_mode(0o755)).unwrap();
    assert!(config::validate_existing_state_dir(&loose, None).is_err());
}

#[cfg(unix)]
#[test]
fn instance_lock_and_symlink_state_dir_guards() {
    let tmp = tempfile::tempdir().unwrap();
    let state = tmp.path().join("remote");
    let canon = config::ensure_validated_private_dir(&state, None).unwrap();

    // Exclusive instance lock prevents a second instance from taking over control.sock
    let lock1 = config::InstanceLock::acquire(&canon).unwrap();
    assert!(config::InstanceLock::acquire(&canon).is_err());
    drop(lock1);
    assert!(config::InstanceLock::acquire(&canon).is_ok());

    // Symlinked state_dir is rejected before any read or chmod
    let link = tmp.path().join("symlink-state");
    std::os::unix::fs::symlink(&canon, &link).unwrap();
    assert!(config::validate_existing_state_dir(&link, None).is_err());
    assert!(config::ensure_validated_private_dir(&link, None).is_err());
}

#[test]
fn setup_rejects_invalid_loopback_ports() {
    assert!(validate_setup_ports(Some(0), Some(8788)).is_err());
    assert!(validate_setup_ports(Some(8787), Some(0)).is_err());
    assert!(validate_setup_ports(Some(8787), Some(8787)).is_err());
    assert!(validate_setup_ports(Some(8787), Some(8788)).is_ok());
    assert!(validate_setup_ports(None, None).is_ok());
}

#[tokio::test]
async fn setup_auto_picks_free_loopback_ports_and_reuses_owned_running_ports() {
    // Bind an ephemeral listener to simulate a foreign process occupying a port.
    let occupied = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let occupied_port = occupied.local_addr().unwrap().port();

    // Explicit occupied port fails when check_explicit_free=true
    assert!(pick_loopback_ports(Some(occupied_port), None, None, None, true)
        .await
        .is_err());

    // Omitted ports auto-pick two distinct free loopback ports in the scan range
    let (p1, p2) = pick_loopback_ports(None, None, None, None, true)
        .await
        .unwrap();
    assert_ne!(p1, p2);
    assert!((LOOPBACK_PORT_SCAN_START..=LOOPBACK_PORT_SCAN_END).contains(&p1));
    assert!((LOOPBACK_PORT_SCAN_START..=LOOPBACK_PORT_SCAN_END).contains(&p2));

    // When prev_cfg ports are owned by our running service, reuse them even while bound
    let owned_art = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let owned_art_port = owned_art.local_addr().unwrap().port();
    let prev = config::HostConfig {
        public_origin: ORIGIN.into(),
        artifact_origin: ART.into(),
        allow_tailscale_user: USER.into(),
        port: occupied_port,
        artifact_port: owned_art_port,
        https_port: Some(8443),
        artifact_https_port: Some(8444),
        managed_routes: vec![],
        serve_managed: None,
        dist: None,
        helper_dir: None,
    };
    let (reused_p, reused_a) = pick_loopback_ports(
        None,
        None,
        Some(&prev),
        Some((occupied_port, owned_art_port)),
        true,
    )
    .await
    .unwrap();
    assert_eq!((reused_p, reused_a), (occupied_port, owned_art_port));

    drop(owned_art);
    drop(occupied);
}

#[test]
fn legacy_serve_managed_without_routes_is_rejected() {
    let tmp = tempfile::tempdir().unwrap();
    let state = tmp.path().join("legacy");
    config::ensure_validated_private_dir(&state, None).unwrap();
    let cfg_path = state.join(config::CONFIG_FILE);
    fs::write(
        &cfg_path,
        json!({
            "public_origin": ORIGIN,
            "artifact_origin": ART,
            "allow_tailscale_user": USER,
            "port": 8787,
            "artifact_port": 8788,
            "https_port": 8443,
            "artifact_https_port": 8444,
            "serve_managed": true
        })
        .to_string(),
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&cfg_path, fs::Permissions::from_mode(0o600)).unwrap();
    }
    assert!(config::load_config(&state).is_err());
}

#[test]
fn shared_port_proxy_is_detected_separately_from_exclusive_ownership() {
    let raw = r#"{
        "TCP": {"8443": {"HTTPS": true}},
        "Web": {
            "mac.tail123.ts.net:8443": {
                "Handlers": {
                    "/": {"Proxy": "http://127.0.0.1:8787"},
                    "/other": {"Proxy": "http://127.0.0.1:9999"}
                }
            }
        }
    }"#;
    let insp = tailscale::parse_serve_status_json(raw).unwrap();
    assert!(!insp.is_exclusively_owned("mac.tail123.ts.net", 8443, "http://127.0.0.1:8787"));
    assert!(insp.contains_root_proxy("mac.tail123.ts.net", 8443, "http://127.0.0.1:8787"));
    assert!(!insp.contains_root_proxy("mac.tail123.ts.net", 8443, "http://127.0.0.1:9999"));
}

#[cfg(unix)]
#[test]
fn sanitize_path_rejects_colon_in_canonical_dir() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let colon_dir = tmp.path().join("bin:evil");
    fs::create_dir(&colon_dir).unwrap();
    fs::set_permissions(&colon_dir, fs::Permissions::from_mode(0o755)).unwrap();
    let link = tmp.path().join("safe-looking");
    std::os::unix::fs::symlink(&colon_dir, &link).unwrap();
    let out = service::sanitize_path_env(&format!("{}:/usr/bin", link.display())).unwrap();
    assert!(!out.contains("evil"));
    assert!(out.contains("/usr/bin"));
}

#[tokio::test]
async fn update_triggered_shutdown_exits_after_drain_deadline_with_inflight_http_request() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);

    let in_flight_entered = Arc::new(tokio::sync::Notify::new());
    let in_flight_signal = Arc::clone(&in_flight_entered);
    let router = Router::new().route(
        "/hang",
        get(move || {
            let signal = Arc::clone(&in_flight_signal);
            async move {
                signal.notify_one();
                std::future::pending::<&'static str>().await
            }
        }),
    );

    let drain_timeout = Duration::from_millis(120);
    let server_task = tokio::spawn(async move {
        serve_with_update_drain(listener, router, shutdown_rx, drain_timeout).await
    });

    // Hold an HTTP request open indefinitely while update-triggered shutdown fires.
    let client = Client::builder().no_proxy().build().unwrap();
    let req_task = tokio::spawn(async move {
        let _ = client.get(format!("http://{addr}/hang")).send().await;
    });

    tokio::time::timeout(Duration::from_secs(2), in_flight_entered.notified())
        .await
        .expect("in-flight HTTP request should reach the handler");

    let triggered_at = std::time::Instant::now();
    shutdown_tx.send_replace(true);

    let server_res = tokio::time::timeout(Duration::from_secs(2), server_task)
        .await
        .expect("server must exit promptly once the drain deadline elapses")
        .expect("server task should not panic");
    server_res.expect("serve_with_update_drain should exit cleanly for supervised restart");

    assert!(
        triggered_at.elapsed() >= Duration::from_millis(100),
        "server should wait for the bounded drain window before aborting in-flight requests"
    );

    req_task.abort();
}

fn serve_inspection_from_routes(routes: &[(u16, &str, Vec<(&str, String)>)]) -> tailscale::ServeInspection {
    let mut tcp = serde_json::Map::new();
    let mut web = serde_json::Map::new();
    for (port, dns, handlers) in routes {
        tcp.insert(port.to_string(), json!({"HTTPS": true}));
        let mut hmap = serde_json::Map::new();
        for (mount, proxy) in handlers {
            hmap.insert((*mount).to_string(), json!({"Proxy": proxy}));
        }
        web.insert(format!("{dns}:{port}"), json!({"Handlers": hmap}));
    }
    let raw = json!({"TCP": tcp, "Web": web}).to_string();
    tailscale::parse_serve_status_json(&raw).unwrap()
}

fn sample_host_config(port: u16, artifact_port: u16, routes: Vec<config::ManagedRoute>) -> config::HostConfig {
    config::HostConfig {
        public_origin: format!("https://{HOST}:8443"),
        artifact_origin: format!("https://{HOST}:8444"),
        allow_tailscale_user: USER.into(),
        port,
        artifact_port,
        https_port: Some(8443),
        artifact_https_port: Some(8444),
        managed_routes: routes,
        serve_managed: None,
        dist: None,
        helper_dir: None,
    }
}

#[test]
fn preflight_departing_routes_rejects_shared_port_before_disabling_any() {
    let r1 = config::ManagedRoute {
        dns_name: HOST.into(),
        https_port: 8443,
        local_port: 8787,
    };
    let r2 = config::ManagedRoute {
        dns_name: HOST.into(),
        https_port: 8444,
        local_port: 8788,
    };
    let insp = serve_inspection_from_routes(&[
        (8443, HOST, vec![("/", "http://127.0.0.1:8787".into())]),
        (
            8444,
            HOST,
            vec![
                ("/", "http://127.0.0.1:8788".into()),
                ("/other", "http://127.0.0.1:9999".into()),
            ],
        ),
    ]);
    let err = preflight_departing_routes(&[r1, r2], || Ok(insp.clone())).unwrap_err();
    assert!(err.to_string().contains("8444"));
}

#[tokio::test]
async fn mid_removal_failure_restores_prev_config_and_republishes_removed_route() {
    let tmp = tempfile::tempdir().unwrap();
    let state_dir = config::ensure_validated_private_dir(&tmp.path().join("remote"), None).unwrap();

    let r1 = config::ManagedRoute {
        dns_name: HOST.into(),
        https_port: 8443,
        local_port: 8787,
    };
    let r2 = config::ManagedRoute {
        dns_name: HOST.into(),
        https_port: 8444,
        local_port: 8788,
    };
    let prev_cfg = sample_host_config(8787, 8788, vec![r1.clone(), r2.clone()]);
    config::save_config(&state_dir, &prev_cfg).unwrap();
    let mut new_cfg = sample_host_config(9787, 9788, vec![r1.clone(), r2.clone()]);

    // Simulated live Serve state: both 8443 and 8444 are live.
    let live = std::cell::RefCell::new(vec![
        (8443u16, 8787u16),
        (8444u16, 8788u16),
    ]);
    let snapshot = || {
        let entries: Vec<(u16, &str, Vec<(&str, String)>)> = live
            .borrow()
            .iter()
            .map(|&(hp, lp)| (hp, HOST, vec![("/", format!("http://127.0.0.1:{lp}"))]))
            .collect();
        Ok(serve_inspection_from_routes(&entries))
    };

    let mut inspect_for_remove = || snapshot();
    let mut disable = |https_port: u16| -> Result<()> {
        if https_port == 8444 {
            bail!("simulated tailscale serve off failure on 8444");
        }
        live.borrow_mut().retain(|&(hp, _)| hp != https_port);
        Ok(())
    };

    let (err, removed) = remove_departing_routes(
        &[r1.clone(), r2.clone()],
        &mut new_cfg,
        &mut inspect_for_remove,
        &mut disable,
    )
    .unwrap_err();
    assert!(err.to_string().contains("8444"));
    assert_eq!(removed, vec![r1.clone()]);
    // Route 1 was disabled in live state before route 2 failed.
    assert_eq!(*live.borrow(), vec![(8444, 8788)]);

    // Rollback must keep immutable prev_cfg intact, verify listeners, and republish route 1.
    let wait_ready_called = std::cell::Cell::new(false);
    let mut inspect_for_rb = || snapshot();
    let mut configure = |https_port: u16, local_port: u16| -> Result<()> {
        assert!(
            wait_ready_called.get(),
            "wait_ready must run before republishing routes"
        );
        live.borrow_mut().push((https_port, local_port));
        Ok(())
    };
    rollback_config_service_and_routes(
        &state_dir,
        Some(&prev_cfg),
        false,
        None,
        &removed,
        |_, _| panic!("service was not modified before mid-removal failure"),
        |_, cfg| {
            assert_eq!(cfg, prev_cfg);
            wait_ready_called.set(true);
            async { Ok(()) }
        },
        &mut inspect_for_rb,
        &mut configure,
    )
    .await
    .unwrap();
    assert!(wait_ready_called.get());

    // Immutable prev_cfg is still intact on disk with both managed routes.
    assert_eq!(config::load_config(&state_dir).unwrap().unwrap(), prev_cfg);
    // Both old Serve routes are live again.
    let mut final_live = live.borrow().clone();
    final_live.sort();
    assert_eq!(final_live, vec![(8443, 8787), (8444, 8788)]);
}

#[tokio::test]
async fn failed_readiness_rollback_restores_config_service_listeners_then_routes() {
    let tmp = tempfile::tempdir().unwrap();
    let state_dir = config::ensure_validated_private_dir(&tmp.path().join("remote"), None).unwrap();

    let r1 = config::ManagedRoute {
        dns_name: HOST.into(),
        https_port: 8443,
        local_port: 8787,
    };
    let r2 = config::ManagedRoute {
        dns_name: HOST.into(),
        https_port: 8444,
        local_port: 8788,
    };
    let prev_cfg = sample_host_config(8787, 8788, vec![r1.clone(), r2.clone()]);
    let new_cfg = sample_host_config(9787, 9788, vec![]);
    // Simulate setup having already written new_cfg and disabled both departing routes.
    config::save_config(&state_dir, &new_cfg).unwrap();

    let installed = service::InstalledService {
        path: tmp.path().join("test.plist"),
        previous_unit: Some("prev-unit".into()),
        previous_was_running: true,
        previous_was_enabled: true,
    };

    let events = std::cell::RefCell::new(Vec::<String>::new());
    let live = std::cell::RefCell::new(Vec::<(u16, u16)>::new());

    let mut inspect = || {
        let entries: Vec<(u16, &str, Vec<(&str, String)>)> = live
            .borrow()
            .iter()
            .map(|&(hp, lp)| (hp, HOST, vec![("/", format!("http://127.0.0.1:{lp}"))]))
            .collect();
        Ok(serve_inspection_from_routes(&entries))
    };
    let mut configure = |https_port: u16, local_port: u16| -> Result<()> {
        events
            .borrow_mut()
            .push(format!("republish:{https_port}->{local_port}"));
        live.borrow_mut().push((https_port, local_port));
        Ok(())
    };

    rollback_config_service_and_routes(
        &state_dir,
        Some(&prev_cfg),
        true,
        Some(&installed),
        &[r1.clone(), r2.clone()],
        |_inst, dir| {
            // Config MUST already be restored before service is restarted.
            assert_eq!(config::load_config(dir).unwrap().unwrap(), prev_cfg);
            events.borrow_mut().push("restore_service".into());
            Ok(())
        },
        |_dir, cfg| {
            let expected_ports = (cfg.port, cfg.artifact_port);
            events
                .borrow_mut()
                .push(format!("wait_ready:{}/{}", expected_ports.0, expected_ports.1));
            async { Ok(()) }
        },
        &mut inspect,
        &mut configure,
    )
    .await
    .unwrap();

    assert_eq!(config::load_config(&state_dir).unwrap().unwrap(), prev_cfg);
    assert_eq!(
        *events.borrow(),
        vec![
            "restore_service",
            "wait_ready:8787/8788",
            "republish:8443->8787",
            "republish:8444->8788",
        ]
    );
    assert_eq!(*live.borrow(), vec![(8443, 8787), (8444, 8788)]);
}

#[tokio::test]
async fn rollback_reports_incomplete_recovery_when_listeners_unhealthy_or_port_taken() {
    let tmp = tempfile::tempdir().unwrap();
    let state_dir = config::ensure_validated_private_dir(&tmp.path().join("remote"), None).unwrap();

    let r1 = config::ManagedRoute {
        dns_name: HOST.into(),
        https_port: 8443,
        local_port: 8787,
    };
    let r2 = config::ManagedRoute {
        dns_name: HOST.into(),
        https_port: 8444,
        local_port: 8788,
    };
    let prev_cfg = sample_host_config(8787, 8788, vec![r1.clone(), r2.clone()]);
    let installed = service::InstalledService {
        path: tmp.path().join("test.plist"),
        previous_unit: Some("prev-unit".into()),
        previous_was_running: true,
        previous_was_enabled: true,
    };

    // Case 1: previous listeners fail to become healthy -> MUST NOT republish routes.
    let mut republish_called = false;
    let mut inspect_unused = || Ok(tailscale::ServeInspection::default());
    let mut configure_unused = |_, _| {
        republish_called = true;
        Ok(())
    };
    let err = rollback_config_service_and_routes(
        &state_dir,
        Some(&prev_cfg),
        true,
        Some(&installed),
        &[r1.clone(), r2.clone()],
        |_, _| Ok(()),
        |_, _| async { bail!("listener timed out") },
        &mut inspect_unused,
        &mut configure_unused,
    )
    .await
    .unwrap_err();
    assert!(!republish_called);
    assert!(err.to_string().contains("incomplete rollback recovery"));
    assert!(err.to_string().contains("8443"));

    // Case 2: listeners are healthy, but port 8443 was taken by a foreign service ->
    // 8443 is not clobbered, 8444 IS still republished, and incomplete recovery is reported.
    let mut republished = Vec::new();
    let mut inspect_foreign = || {
        Ok(serve_inspection_from_routes(&[(
            8443,
            HOST,
            vec![("/", "http://127.0.0.1:5555".into())],
        )]))
    };
    let mut configure_partial = |hp: u16, lp: u16| {
        republished.push((hp, lp));
        Ok(())
    };
    let err2 = rollback_config_service_and_routes(
        &state_dir,
        Some(&prev_cfg),
        true,
        Some(&installed),
        &[r1, r2],
        |_, _| Ok(()),
        |_, _| async { Ok(()) },
        &mut inspect_foreign,
        &mut configure_partial,
    )
    .await
    .unwrap_err();
    assert_eq!(republished, vec![(8444, 8788)]);
    assert!(err2.to_string().contains("incomplete rollback recovery"));
    assert!(err2.to_string().contains("8443"));
}

#[tokio::test]
async fn run_uninstall_handles_missing_state_dir_and_checks_service_ownership() {
    let tmp = tempfile::tempdir().unwrap();
    let canon_tmp = fs::canonicalize(tmp.path()).unwrap();
    let missing_state_raw = tmp.path().join("deleted-remote-state");
    let missing_state_canon = canon_tmp.join("deleted-remote-state");
    assert!(!missing_state_raw.exists());

    let plist_path = tmp.path().join("dev.polytome.remote-host.plist");
    let matching_plist = service::render_launchd_plist(
        Path::new("/usr/bin/pt-remote-host"),
        &missing_state_canon,
        "/usr/bin",
        "/Users/alice",
    )
    .unwrap();

    // 1. Missing state dir + matching installed service unit -> unloads and removes plist.
    fs::write(&plist_path, &matching_plist).unwrap();
    let booted = std::cell::Cell::new(false);
    run_uninstall_with(
        missing_state_raw.clone(),
        false,
        |_| panic!("verify_owned is only used when state_dir exists"),
        |expected| {
            service::uninstall_launchd_with(
                &plist_path,
                expected,
                "gui/501/dev.polytome.remote-host",
                |_| service::LaunchdState::Loaded { pid: Some(1234) },
                |_| {
                    booted.set(true);
                    Ok(())
                },
            )
        },
    )
    .await
    .unwrap();
    assert!(booted.get());
    assert!(!plist_path.exists());

    // 2. Missing state dir + no installed service unit -> exits cleanly.
    run_uninstall_with(
        missing_state_raw.clone(),
        false,
        |_| Ok(()),
        |expected| {
            service::uninstall_launchd_with(
                &plist_path,
                expected,
                "gui/501/dev.polytome.remote-host",
                |_| service::LaunchdState::NotLoaded,
                |_| Ok(()),
            )
        },
    )
    .await
    .unwrap();

    // 3. Missing state dir + service unit owned by a DIFFERENT state dir -> returns error and preserves plist.
    let other_plist = service::render_launchd_plist(
        Path::new("/usr/bin/pt-remote-host"),
        &canon_tmp.join("other-state"),
        "/usr/bin",
        "/Users/alice",
    )
    .unwrap();
    fs::write(&plist_path, &other_plist).unwrap();
    let err = run_uninstall_with(
        missing_state_raw.clone(),
        false,
        |_| Ok(()),
        |expected| {
            service::uninstall_launchd_with(
                &plist_path,
                expected,
                "gui/501/dev.polytome.remote-host",
                |_| service::LaunchdState::NotLoaded,
                |_| Ok(()),
            )
        },
    )
    .await
    .unwrap_err();
    assert!(err.to_string().contains("different --state-dir"));
    assert!(plist_path.exists());

    // 4. Missing state dir + matching unit + Indeterminate launchd query -> returns error and preserves plist.
    fs::write(&plist_path, &matching_plist).unwrap();
    let err2 = run_uninstall_with(
        missing_state_raw,
        false,
        |_| Ok(()),
        |expected| {
            service::uninstall_launchd_with(
                &plist_path,
                expected,
                "gui/501/dev.polytome.remote-host",
                |_| service::LaunchdState::Indeterminate("launchctl error".into()),
                |_| Ok(()),
            )
        },
    )
    .await
    .unwrap_err();
    assert!(err2.to_string().contains("Preserving"));
    assert!(plist_path.exists());
}

#[cfg(unix)]
#[tokio::test]
async fn failed_config_save_rollback_skips_rewrite_verifies_listeners_and_republishes_routes() {
    use std::os::unix::fs::PermissionsExt;

    let tmp = tempfile::tempdir().unwrap();
    let state_dir = config::ensure_validated_private_dir(&tmp.path().join("remote"), None).unwrap();

    let r1 = config::ManagedRoute {
        dns_name: HOST.into(),
        https_port: 8443,
        local_port: 8787,
    };
    let r2 = config::ManagedRoute {
        dns_name: HOST.into(),
        https_port: 8444,
        local_port: 8788,
    };
    let prev_cfg = sample_host_config(8787, 8788, vec![r1.clone(), r2.clone()]);
    config::save_config(&state_dir, &prev_cfg).unwrap();
    let new_cfg = sample_host_config(9787, 9788, vec![]);

    // Make state_dir read-only so `config::save_config` fails before replacing config.json.
    fs::set_permissions(&state_dir, fs::Permissions::from_mode(0o500)).unwrap();
    let save_err = config::save_config(&state_dir, &new_cfg);
    assert!(save_err.is_err(), "save_config should fail on read-only state_dir");
    // Atomic save leaves the original config.json intact on disk.
    assert_eq!(config::load_config(&state_dir).unwrap().unwrap(), prev_cfg);

    let events = std::cell::RefCell::new(Vec::<String>::new());
    let live = std::cell::RefCell::new(Vec::<(u16, u16)>::new());
    let mut inspect = || {
        let entries: Vec<(u16, &str, Vec<(&str, String)>)> = live
            .borrow()
            .iter()
            .map(|&(hp, lp)| (hp, HOST, vec![("/", format!("http://127.0.0.1:{lp}"))]))
            .collect();
        Ok(serve_inspection_from_routes(&entries))
    };
    let mut configure = |https_port: u16, local_port: u16| -> Result<()> {
        events
            .borrow_mut()
            .push(format!("republish:{https_port}->{local_port}"));
        live.borrow_mut().push((https_port, local_port));
        Ok(())
    };

    // Rollback with `config_replaced = false` MUST skip rewriting config.json (which would fail
    // on the read-only directory), verify the old listeners, and republish the removed routes.
    let rb_res = rollback_config_service_and_routes(
        &state_dir,
        Some(&prev_cfg),
        false,
        None,
        &[r1, r2],
        |_, _| panic!("service was not modified when config save failed"),
        |_dir, cfg| {
            events
                .borrow_mut()
                .push(format!("wait_ready:{}/{}", cfg.port, cfg.artifact_port));
            async { Ok(()) }
        },
        &mut inspect,
        &mut configure,
    )
    .await;

    // Restore write permission before assertions so tempdir cleanup always succeeds.
    fs::set_permissions(&state_dir, fs::Permissions::from_mode(0o700)).unwrap();

    rb_res.unwrap();
    assert_eq!(config::load_config(&state_dir).unwrap().unwrap(), prev_cfg);
    assert_eq!(
        *events.borrow(),
        vec![
            "wait_ready:8787/8788",
            "republish:8443->8787",
            "republish:8444->8788",
        ]
    );
    assert_eq!(*live.borrow(), vec![(8443, 8787), (8444, 8788)]);
}

#[tokio::test]
async fn early_rollback_without_service_change_verifies_listeners_before_republishing() {
    let tmp = tempfile::tempdir().unwrap();
    let state_dir = config::ensure_validated_private_dir(&tmp.path().join("remote"), None).unwrap();

    let r1 = config::ManagedRoute {
        dns_name: HOST.into(),
        https_port: 8443,
        local_port: 8787,
    };
    let prev_cfg = sample_host_config(8787, 8788, vec![r1.clone()]);
    config::save_config(&state_dir, &prev_cfg).unwrap();

    let mut republish_called = false;
    let mut inspect = || Ok(tailscale::ServeInspection::default());
    let mut configure = |_, _| {
        republish_called = true;
        Ok(())
    };

    // Early rollback (`installed == None`) where old listeners are not healthy MUST NOT republish
    // removed routes and MUST report incomplete recovery.
    let err = rollback_config_service_and_routes(
        &state_dir,
        Some(&prev_cfg),
        false,
        None,
        &[r1],
        |_, _| panic!("service was not modified"),
        |_, cfg| {
            assert_eq!(cfg, prev_cfg);
            async { bail!("previous service exited") }
        },
        &mut inspect,
        &mut configure,
    )
    .await
    .unwrap_err();

    assert!(!republish_called);
    assert!(err.to_string().contains("incomplete rollback recovery"));
    assert!(err.to_string().contains("8443"));
}

#[cfg(unix)]
#[tokio::test]
async fn uninstall_missing_state_dir_respects_symlinks_and_rejects_ambiguous_parent_dir() {
    let tmp = tempfile::tempdir().unwrap();
    let canon_tmp = fs::canonicalize(tmp.path()).unwrap();

    // Set up `/a/link -> /b/sub` and a live installation at `/a/state`, while `/b/state` is missing.
    let dir_a = tmp.path().join("a");
    let dir_b_sub = tmp.path().join("b").join("sub");
    fs::create_dir_all(&dir_a).unwrap();
    fs::create_dir_all(&dir_b_sub).unwrap();
    let link = dir_a.join("link");
    std::os::unix::fs::symlink(&dir_b_sub, &link).unwrap();

    let live_a_state = config::ensure_validated_private_dir(&dir_a.join("state"), None).unwrap();
    let missing_b_state_via_link = link.join("..").join("state");
    let expected_b_state_canon = canon_tmp.join("b").join("state");
    assert!(!expected_b_state_canon.exists());

    // 1. `resolve_missing_state_dir("/a/link/../state")` MUST resolve to `/b/state`, NOT `/a/state`.
    let resolved = resolve_missing_state_dir(&missing_b_state_via_link).unwrap();
    assert_eq!(resolved, expected_b_state_canon);
    assert_ne!(resolved, live_a_state);

    let plist_path = tmp.path().join("dev.polytome.remote-host.plist");
    let live_a_plist = service::render_launchd_plist(
        Path::new("/usr/bin/pt-remote-host"),
        &live_a_state,
        "/usr/bin",
        "/Users/alice",
    )
    .unwrap();
    fs::write(&plist_path, &live_a_plist).unwrap();

    // 2. Uninstalling `/a/link/../state` MUST NOT match or stop the live service at `/a/state`.
    let booted = std::cell::Cell::new(false);
    let err = run_uninstall_with(
        missing_b_state_via_link.clone(),
        false,
        |_| panic!("verify_owned should not run for missing /b/state"),
        |expected| {
            assert_eq!(expected, expected_b_state_canon);
            service::uninstall_launchd_with(
                &plist_path,
                expected,
                "gui/501/dev.polytome.remote-host",
                |_| service::LaunchdState::Loaded { pid: Some(1234) },
                |_| {
                    booted.set(true);
                    Ok(())
                },
            )
        },
    )
    .await
    .unwrap_err();
    assert!(err.to_string().contains("different --state-dir"));
    assert!(!booted.get());
    assert!(plist_path.exists());

    // 3. A missing suffix containing `..` (e.g. `/a/missing/../state`) MUST be rejected as ambiguous.
    let ambiguous_path = dir_a.join("missing").join("..").join("state");
    let amb_err = resolve_missing_state_dir(&ambiguous_path).unwrap_err();
    assert!(amb_err.to_string().contains(".."));
    let amb_uninstall_err = run_uninstall_with(
        ambiguous_path,
        false,
        |_| panic!("should fail before ownership check"),
        |_| panic!("should fail before uninstalling any service"),
    )
    .await
    .unwrap_err();
    assert!(amb_uninstall_err.to_string().contains(".."));
    assert!(plist_path.exists());

    // 4. When `/b/state` actually exists on disk, `/a/link/../state` MUST take the normal
    //    existing-dir uninstall path (calling `verify_owned`) rather than the missing-state shortcut.
    let existing_b_state =
        config::ensure_validated_private_dir(&tmp.path().join("b").join("state"), None).unwrap();
    assert_eq!(existing_b_state, expected_b_state_canon);
    let verified_dir = std::cell::RefCell::new(None);
    run_uninstall_with(
        missing_b_state_via_link,
        false,
        |dir| {
            *verified_dir.borrow_mut() = Some(dir.to_path_buf());
            Ok(())
        },
        |expected| {
            assert_eq!(expected, expected_b_state_canon);
            Ok(None)
        },
    )
    .await
    .unwrap();
    assert_eq!(*verified_dir.borrow(), Some(expected_b_state_canon));
}

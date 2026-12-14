use std::path::{Path, PathBuf};
use std::time::Duration;

use pt_bridge::AppMode;
use pt_core::{Core, CoreOptions};
use pt_sim::{ScriptedTurn, SimConfig, SimDaemon};
use serde_json::{json, Value};
use uuid::Uuid;

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!("pt-core-{label}-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&path).expect("create temp dir");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700))
                .expect("chmod temp dir");
        }
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn core_options(state_dir: &Path, data_dir: &Path) -> CoreOptions {
    CoreOptions {
        app_mode: AppMode::Desktop,
        dev_ui_feedback_enabled: true,
        state_dir_override: Some(state_dir.to_path_buf()),
        polytoken_data_dir_override: Some(data_dir.to_path_buf()),
        polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
    }
}

fn expect_ok(value: &Value) -> &Value {
    assert_eq!(value["ok"], true, "expected ok envelope, got: {value}");
    &value["data"]
}

fn expect_err(value: &Value) -> &Value {
    assert_eq!(value["ok"], false, "expected error envelope, got: {value}");
    &value["error"]
}

fn parse_sandbox_port(url: &str) -> (u16, String) {
    let rest = url
        .strip_prefix("http://127.0.0.1:")
        .unwrap_or_else(|| panic!("sandbox url must be loopback http: {url}"));
    let (port, path) = rest
        .split_once('/')
        .unwrap_or_else(|| panic!("sandbox url missing path: {url}"));
    let port = port.parse::<u16>().expect("sandbox port");
    (port, path.to_string())
}

#[tokio::test]
async fn bootstrap_streaming_and_durable_client_store() {
    let temp = TempDir::new("stream");
    let state_dir = temp.path().join("state");
    let data_dir = temp.path().join("data");
    let project_dir = temp.path().join("project");
    std::fs::create_dir_all(&project_dir).expect("project dir");
    let sessions_v1 = data_dir.join("sessions-v1");
    std::fs::create_dir_all(&sessions_v1).expect("sessions dir");

    let handle = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0simcore1")
            .with_project_path(project_dir.to_string_lossy())
            .with_title("Core streaming"),
    )
    .await
    .expect("start simulator");
    handle
        .write_session_files(&sessions_v1)
        .expect("write session files");

    let core = Core::with_options(core_options(&state_dir, &data_dir))
        .await
        .expect("create core");
    let boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    assert_eq!(boot["app_mode"], "desktop");
    assert_eq!(boot["dev_ui_feedback_enabled"], true);
    assert_eq!(boot["polytoken_binary_version"], "0.10.3");
    assert!(boot["hosts"]
        .as_array()
        .expect("hosts")
        .iter()
        .any(|host| host["host_id"] == "local" && host["is_local"] == true));
    let sessions = boot["sessions"].as_array().expect("sessions");
    let session = sessions
        .iter()
        .find(|session| session["session_key"] == "local:0simcore1")
        .expect("discovered local session");
    assert_eq!(session["lifecycle"], "live");
    assert_eq!(session["title"], "Core streaming");
    assert_eq!(session["project_name"], "project");

    let theme_ids = boot["themes"]
        .as_array()
        .expect("themes")
        .iter()
        .filter_map(|theme| theme["id"].as_str())
        .collect::<Vec<_>>();
    for expected in [
        "alloy",
        "copper",
        "paper",
        "default",
        "boringcyberpunk",
        "rose-pine",
    ] {
        assert!(theme_ids.contains(&expected), "missing theme {expected}");
    }
    assert!(!boot["tools"].as_array().expect("tools").is_empty());
    assert!(!boot["slash_commands"]
        .as_array()
        .expect("slash commands")
        .is_empty());
    assert!(!boot["tui_actions"]
        .as_array()
        .expect("tui actions")
        .is_empty());
    assert!(boot["client_store"]["prompt_drafts"]
        .as_object()
        .expect("drafts")
        .is_empty());

    let view = expect_ok(
        &core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": "local:0simcore1"
            }))
            .await,
    )
    .clone();
    assert_eq!(view["session_key"], "local:0simcore1");
    assert_eq!(view["header"]["title"], "Core streaming");
    assert!(view["transcript"].is_array());

    handle.controller().enqueue_scripted_turn(
        ScriptedTurn::default()
            .with_user_prompt("Hello")
            .with_prose_chunks(vec!["Hel".to_string(), "lo".to_string()])
            .with_prose("Hello"),
    );
    let mut events = core.subscribe();
    let prompt_response = core
        .rpc(json!({
            "type": "send_prompt",
            "session_key": "local:0simcore1",
            "client_draft_id": "draft-1",
            "text": "Hello"
        }))
        .await;
    let prompt_data = expect_ok(&prompt_response).clone();
    assert_eq!(prompt_data["client_draft_id"], "draft-1");
    assert_eq!(prompt_data["disposition"], "accepted");

    let mut saw_delta = false;
    let mut saw_completed = false;
    let mut saw_ack = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while tokio::time::Instant::now() < deadline && !(saw_delta && saw_completed && saw_ack) {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        match tokio::time::timeout(remaining, events.recv()).await {
            Ok(Ok(event)) => match event["type"].as_str() {
                Some("prompt_acknowledged") if event["client_draft_id"] == "draft-1" => {
                    saw_ack = true;
                }
                Some("session_turn_delta") if event["session_key"] == "local:0simcore1" => {
                    if event["turn"]["completion"]["state"] == "in_progress" {
                        saw_delta = true;
                    }
                    if event["turn"]["completion"]["state"] == "completed_collapsed" {
                        saw_completed = true;
                    }
                }
                _ => {}
            },
            Ok(Err(_)) | Err(_) => break,
        }
    }
    assert!(saw_delta, "expected an in-progress session_turn_delta");
    assert!(
        saw_completed,
        "expected a completed_collapsed session_turn_delta"
    );
    assert!(saw_ack, "expected a PromptAcknowledged bridge event");

    let put = core
        .rpc(json!({
            "type": "put_client_store_entry",
            "namespace": "prompt_drafts",
            "key": "local:0simcore1",
            "value": { "text": "keep me" }
        }))
        .await;
    assert_eq!(expect_ok(&put)["saved"], true);
    let remove = core
        .rpc(json!({
            "type": "put_client_store_entry",
            "namespace": "view_strips",
            "key": "temp",
            "value": { "x": 1 }
        }))
        .await;
    assert_eq!(expect_ok(&remove)["saved"], true);
    let remove_null = core
        .rpc(json!({
            "type": "put_client_store_entry",
            "namespace": "view_strips",
            "key": "temp",
            "value": null
        }))
        .await;
    assert_eq!(expect_ok(&remove_null)["saved"], true);
    let save = core
        .rpc(json!({
            "type": "save_preferences",
            "preferences": {
                "theme_id": "copper",
                "keymap_overrides": { "annotate": ["Ctrl+P"] }
            }
        }))
        .await;
    assert_eq!(expect_ok(&save)["saved"], true);

    let store_path = state_dir.join("client-store.json");
    assert!(store_path.is_file(), "client store file was not written");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&store_path)
            .expect("store metadata")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600, "client store must be 0600");
    }
    drop(core);

    let core2 = Core::with_options(core_options(&state_dir, &data_dir))
        .await
        .expect("restart core");
    let boot2 = expect_ok(&core2.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    assert_eq!(
        boot2["client_store"]["prompt_drafts"]["local:0simcore1"]["text"],
        "keep me"
    );
    assert!(boot2["client_store"]["view_strips"].get("temp").is_none());
    assert_eq!(boot2["client_store"]["preferences"]["theme_id"], "copper");
    assert_eq!(
        boot2["client_store"]["preferences"]["keymap_overrides"]["annotate"][0],
        "Ctrl+P"
    );
    drop(core2);
    handle.shutdown().await;
}

#[tokio::test]
async fn artifact_ticket_isolation_security_and_plugin_proxy() {
    let temp = TempDir::new("artifact");
    let state_dir = temp.path().join("state");
    let data_dir = temp.path().join("data");
    let project_dir = temp.path().join("project");
    std::fs::create_dir_all(&project_dir).expect("project dir");
    std::fs::create_dir_all(&state_dir).expect("state dir");
    let sessions_v1 = data_dir.join("sessions-v1");
    std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
    std::fs::write(state_dir.join("secret.txt"), "state-secret").expect("state secret");

    let handle = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0simcore1")
            .with_project_path(project_dir.to_string_lossy())
            .with_title("Artifact session"),
    )
    .await
    .expect("start simulator");
    let session_dir = handle
        .write_session_files(&sessions_v1)
        .expect("write session files");
    let scratch = session_dir.join("scratch");
    std::fs::create_dir_all(&scratch).expect("scratch dir");

    let html_text = "<!doctype html><html><body><h1 id=\"head\">Report</h1><script>window.__flag = 1;</script></body></html>";
    std::fs::write(scratch.join("report.html"), html_text).expect("write html");
    std::fs::write(scratch.join("style.css"), "h1 { color: red; }\n").expect("write css");
    let md_text = "# Notes\n\nHello **world** <script>alert(1)</script>\n";
    std::fs::write(scratch.join("notes.md"), md_text).expect("write markdown");
    let mmd_text = "graph TD\n  A-->B\n";
    std::fs::write(scratch.join("diagram.mmd"), mmd_text).expect("write mermaid");
    let svg_text =
        "<svg xmlns=\"http://www.w3.org/2000/svg\"><rect width=\"10\" height=\"10\"/></svg>";
    std::fs::write(scratch.join("pic.svg"), svg_text).expect("write svg");
    std::fs::write(scratch.join("pic.png"), [137u8, 80, 78, 71, 13, 10, 26, 10])
        .expect("write png");

    let core = Core::with_options(core_options(&state_dir, &data_dir))
        .await
        .expect("create core");
    let boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    assert!(boot["sessions"]
        .as_array()
        .expect("sessions")
        .iter()
        .any(|session| session["session_key"] == "local:0simcore1"));

    let http = reqwest::Client::builder()
        .no_proxy()
        .build()
        .expect("http client");

    let open = |path: String, overlay: bool| {
        let core = &core;
        let http = &http;
        async move {
            let _ = http;
            core.rpc(json!({
                "type": "open_artifact_ticket",
                "session_key": "local:0simcore1",
                "target": { "kind": "file", "path": path },
                "enable_pointing_overlay": overlay
            }))
            .await
        }
    };

    // HTML artifact: isolated origin, strict headers, pointing script.
    let html_ticket = expect_ok(
        &open(
            scratch.join("report.html").to_string_lossy().into_owned(),
            true,
        )
        .await,
    )
    .clone();
    let html_url = html_ticket["sandbox_url"]
        .as_str()
        .expect("sandbox url")
        .to_string();
    let (port, path) = parse_sandbox_port(&html_url);
    assert!(port > 0);
    assert!(path.starts_with("sandbox/"));
    assert!(path.ends_with("/index.html"));
    let frame_nonce = html_ticket["frame_nonce"]
        .as_str()
        .expect("frame nonce")
        .to_string();
    assert_eq!(html_ticket["content_kind"], "html");
    assert!(html_ticket.get("raw_text").is_none() || html_ticket["raw_text"].is_null());

    let response = http.get(&html_url).send().await.expect("fetch artifact");
    assert_eq!(response.status(), 200);
    assert_eq!(
        response
            .headers()
            .get("referrer-policy")
            .expect("referrer policy")
            .to_str()
            .expect("ascii"),
        "no-referrer"
    );
    assert_eq!(
        response
            .headers()
            .get("x-content-type-options")
            .expect("nosniff")
            .to_str()
            .expect("ascii"),
        "nosniff"
    );
    assert_eq!(
        response
            .headers()
            .get("cache-control")
            .expect("cache control")
            .to_str()
            .expect("ascii"),
        "no-store"
    );
    let strict_csp = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; form-action 'none'; object-src 'none'; base-uri 'none'";
    assert_eq!(
        response
            .headers()
            .get("content-security-policy")
            .expect("csp")
            .to_str()
            .expect("ascii"),
        strict_csp
    );
    let html_body = response.text().await.expect("html body");
    assert!(html_body.contains("Report"));
    assert!(html_body.contains("pt_sandbox_point"));
    assert!(html_body.contains("pt_point_mode"));
    assert!(html_body.contains(&frame_nonce));

    // Relative sub-asset within the artifact directory works under the same sandbox origin.
    let asset_url = format!("{}style.css", html_url.trim_end_matches("index.html"));
    let asset_response = http.get(&asset_url).send().await.expect("fetch asset");
    assert_eq!(asset_response.status(), 200);
    assert_eq!(
        asset_response
            .headers()
            .get("content-security-policy")
            .expect("asset csp")
            .to_str()
            .expect("ascii"),
        strict_csp
    );
    assert!(asset_response
        .text()
        .await
        .expect("asset body")
        .contains("color: red"));

    // Relative artifact key resolution.
    let relative_ticket = expect_ok(&open("report.html".to_string(), false).await).clone();
    assert_eq!(relative_ticket["content_kind"], "html");
    let relative_response = http
        .get(relative_ticket["sandbox_url"].as_str().expect("url"))
        .send()
        .await
        .expect("fetch relative html");
    assert_eq!(relative_response.status(), 200);

    // Markdown wrapper escapes markup and exposes raw_text.
    let notes_ticket = expect_ok(
        &open(
            scratch.join("notes.md").to_string_lossy().into_owned(),
            false,
        )
        .await,
    )
    .clone();
    assert_eq!(notes_ticket["content_kind"], "markdown");
    assert_eq!(notes_ticket["raw_text"], md_text);
    let notes_body = http
        .get(notes_ticket["sandbox_url"].as_str().expect("notes url"))
        .send()
        .await
        .expect("fetch notes")
        .text()
        .await
        .expect("notes body");
    assert!(notes_body.contains("Notes"));
    assert!(notes_body.contains("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert!(!notes_body.contains("<script>alert(1)</script>"));
    assert!(!notes_body.contains("pt_sandbox_point"));

    // Mermaid wrapper with pointing overlay enabled.
    let mermaid_ticket = expect_ok(
        &open(
            scratch.join("diagram.mmd").to_string_lossy().into_owned(),
            true,
        )
        .await,
    )
    .clone();
    assert_eq!(mermaid_ticket["content_kind"], "markdown");
    assert_eq!(mermaid_ticket["raw_text"], mmd_text);
    let mermaid_body = http
        .get(mermaid_ticket["sandbox_url"].as_str().expect("mermaid url"))
        .send()
        .await
        .expect("fetch mermaid")
        .text()
        .await
        .expect("mermaid body");
    assert!(mermaid_body.contains("graph TD"));
    assert!(mermaid_body.contains("A--&gt;B"));
    assert!(mermaid_body.contains("pt_sandbox_point"));
    assert!(mermaid_body.contains(
        mermaid_ticket["frame_nonce"]
            .as_str()
            .expect("mermaid nonce")
    ));

    // SVG and raster images render as image documents with raw_text populated.
    let svg_ticket = expect_ok(
        &open(
            scratch.join("pic.svg").to_string_lossy().into_owned(),
            false,
        )
        .await,
    )
    .clone();
    assert_eq!(svg_ticket["content_kind"], "image");
    assert_eq!(svg_ticket["raw_text"], svg_text);
    let svg_body = http
        .get(svg_ticket["sandbox_url"].as_str().expect("svg url"))
        .send()
        .await
        .expect("fetch svg")
        .text()
        .await
        .expect("svg body");
    assert!(svg_body.contains("data:image/svg+xml;base64,"));

    let png_ticket = expect_ok(
        &open(
            scratch.join("pic.png").to_string_lossy().into_owned(),
            false,
        )
        .await,
    )
    .clone();
    assert_eq!(png_ticket["content_kind"], "image");
    assert!(png_ticket["raw_text"]
        .as_str()
        .expect("png raw text")
        .starts_with("data:image/png;base64,"));
    let png_body = http
        .get(png_ticket["sandbox_url"].as_str().expect("png url"))
        .send()
        .await
        .expect("fetch png")
        .text()
        .await
        .expect("png body");
    assert!(png_body.contains("data:image/png;base64,"));

    // Traversal and secret paths are rejected without leaking the daemon token.
    let rejected_paths = [
        "../../credential.json".to_string(),
        "/etc/passwd".to_string(),
        session_dir
            .join("credential.json")
            .to_string_lossy()
            .into_owned(),
        state_dir.join("secret.txt").to_string_lossy().into_owned(),
    ];
    for path in rejected_paths {
        let response = open(path.clone(), false).await;
        let error = expect_err(&response);
        assert!(
            !error["message"].as_str().unwrap_or("").is_empty(),
            "rejected path {path} must include error message"
        );
        assert!(
            !response.to_string().contains(handle.token()),
            "token leaked in error for {path}"
        );
    }

    // Plugin surface proxy injects bearer auth server-side.
    let plugin_html = "<!doctype html><html><body><h1>Metrics</h1><script>window.__plugin = true;</script></body></html>";
    handle
        .controller()
        .register_plugin_with_html("metrics-dash", plugin_html);
    let plugin_response = core
        .rpc(json!({
            "type": "open_artifact_ticket",
            "session_key": "local:0simcore1",
            "target": {
                "kind": "plugin_surface",
                "plugin": "metrics-dash",
                "surface_id": "main",
                "http_path": "index.html"
            },
            "enable_pointing_overlay": true
        }))
        .await;
    let plugin_ticket = expect_ok(&plugin_response).clone();
    assert_eq!(plugin_ticket["content_kind"], "plugin_surface");
    let plugin_url = plugin_ticket["sandbox_url"]
        .as_str()
        .expect("plugin url")
        .to_string();
    let plugin_nonce = plugin_ticket["frame_nonce"]
        .as_str()
        .expect("plugin nonce")
        .to_string();
    let fetched = http
        .get(&plugin_url)
        .send()
        .await
        .expect("fetch plugin surface");
    assert_eq!(fetched.status(), 200);
    let plugin_csp = fetched
        .headers()
        .get("content-security-policy")
        .expect("plugin csp")
        .to_str()
        .expect("ascii")
        .to_string();
    assert!(plugin_csp.contains("connect-src 'self'"));
    assert!(!plugin_csp.contains("connect-src 'none'"));
    for (name, value) in fetched.headers() {
        let text = value.to_str().unwrap_or("");
        assert!(
            !text.contains(handle.token()),
            "token leaked in response header {name}"
        );
    }
    let plugin_body = fetched.text().await.expect("plugin body");
    assert!(plugin_body.contains("Metrics"));
    assert!(plugin_body.contains("pt_sandbox_point"));
    assert!(plugin_body.contains(&plugin_nonce));
    assert!(!plugin_body.contains(handle.token()));

    let plugin_base = plugin_url.trim_end_matches("index.html");
    let proxied = http
        .get(format!("{plugin_base}api/data?x=1"))
        .send()
        .await
        .expect("fetch proxied subpath");
    assert_eq!(proxied.status(), 200);
    let proxied_body = proxied.text().await.expect("proxied body");
    assert!(proxied_body.contains("Metrics"));
    assert!(!proxied_body.contains(handle.token()));

    let unauthenticated = http
        .get(format!(
            "{}/plugins/metrics-dash/http/index.html",
            handle.base_url()
        ))
        .send()
        .await
        .expect("unauthenticated plugin fetch");
    assert_eq!(unauthenticated.status(), 401);

    drop(core);
    handle.shutdown().await;
}

#[tokio::test]
async fn archive_rejection_undo_and_stopped_subscribe() {
    let temp = TempDir::new("archive");
    let state_dir = temp.path().join("state");
    let data_dir = temp.path().join("data");
    let project_dir = temp.path().join("project");
    std::fs::create_dir_all(&project_dir).expect("project dir");
    let sessions_v1 = data_dir.join("sessions-v1");
    std::fs::create_dir_all(&sessions_v1).expect("sessions dir");

    let handle = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0simarchive")
            .with_project_path(project_dir.to_string_lossy())
            .with_title("Archive test session"),
    )
    .await
    .expect("start simulator");
    let session_dir = handle
        .write_session_files(&sessions_v1)
        .expect("write session files");
    let scratch = session_dir.join("scratch");
    std::fs::create_dir_all(&scratch).expect("scratch dir");
    std::fs::write(scratch.join("notes.md"), "# Notes\n").expect("write scratch note");

    let core = Core::with_options(core_options(&state_dir, &data_dir))
        .await
        .expect("create core");
    let boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    assert!(boot["sessions"]
        .as_array()
        .expect("sessions")
        .iter()
        .any(|session| session["session_key"] == "local:0simarchive"));

    let controller = handle.controller();
    controller.run_scripted_turn(ScriptedTurn::default().with_prose("Working").leave_open());
    controller.add_job("job-1", "shell", "running", "partial output");

    let rejected = core
        .rpc(json!({
            "type": "archive_session",
            "session_key": "local:0simarchive",
            "confirmed_active_work": false
        }))
        .await;
    let rejected_data = expect_ok(&rejected).clone();
    assert_eq!(rejected_data["accepted"], false);
    assert_eq!(rejected_data["reason"], "active_work_unconfirmed");
    assert_eq!(
        rejected_data["archive_risk"]["requires_double_confirm"],
        true
    );
    let risk_items = rejected_data["archive_risk"]["at_risk_items"]
        .as_array()
        .expect("risk items");
    assert!(risk_items
        .iter()
        .any(|item| item.as_str().unwrap_or("").contains("active turn")));
    assert!(risk_items
        .iter()
        .any(|item| item.as_str().unwrap_or("").contains("running job")));
    assert_eq!(rejected_data["session"]["session_key"], "local:0simarchive");

    let boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    assert!(boot["sessions"]
        .as_array()
        .expect("sessions")
        .iter()
        .any(|session| session["session_key"] == "local:0simarchive"));

    handle.shutdown().await;

    let accepted = core
        .rpc(json!({
            "type": "archive_session",
            "session_key": "local:0simarchive",
            "confirmed_active_work": true
        }))
        .await;
    let accepted_data = expect_ok(&accepted).clone();
    assert_eq!(accepted_data["accepted"], true);
    assert_eq!(accepted_data["archived"]["stop_outcome"], "stopped");
    assert!(accepted_data["sessions"]
        .as_array()
        .expect("sessions")
        .is_empty());
    assert_eq!(
        accepted_data["archived_recent"]
            .as_array()
            .expect("archived")
            .len(),
        1
    );
    let undo_token = accepted_data["archived"]["undo_token"]
        .as_str()
        .expect("undo token")
        .to_string();

    let boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    assert!(boot["sessions"]
        .as_array()
        .expect("sessions")
        .iter()
        .all(|session| session["session_key"] != "local:0simarchive"));
    assert_eq!(
        boot["archived_recent"]
            .as_array()
            .expect("archived recent")
            .len(),
        1
    );

    let undo = core
        .rpc(json!({
            "type": "undo_archive_session",
            "undo_token": undo_token
        }))
        .await;
    let undo_data = expect_ok(&undo).clone();
    assert_eq!(
        undo_data["restored_session"]["session_key"],
        "local:0simarchive"
    );
    assert_eq!(undo_data["restored_session"]["lifecycle"], "stopped");
    assert_eq!(undo_data["sessions"].as_array().expect("sessions").len(), 1);
    assert!(undo_data["archived_recent"]
        .as_array()
        .expect("archived recent")
        .is_empty());

    let stopped_view = core
        .rpc(json!({
            "type": "subscribe_session",
            "session_key": "local:0simarchive"
        }))
        .await;
    let view = expect_ok(&stopped_view).clone();
    assert_eq!(view["session_key"], "local:0simarchive");
    assert_eq!(view["header"]["title"], "Archive test session");
    assert!(view["transcript"].is_array());
    assert!(view["attached"]["artifacts"]
        .as_array()
        .expect("artifacts")
        .iter()
        .any(|artifact| artifact["artifact_key"] == "notes.md"));

    let boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    assert!(boot["sessions"]
        .as_array()
        .expect("sessions")
        .iter()
        .any(|session| session["session_key"] == "local:0simarchive"
            && session["lifecycle"] == "stopped"));

    drop(core);
}

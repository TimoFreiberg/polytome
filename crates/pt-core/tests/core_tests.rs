use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use pt_bridge::AppMode;
use pt_core::{Core, CoreOptions};
use pt_sim::{ScriptedInterrogative, ScriptedTurn, SimConfig, SimDaemon, SimTerminateBehavior};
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
        state_dir_override: Some(state_dir.to_path_buf()),
        polytoken_data_dir_override: Some(data_dir.to_path_buf()),
        polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
        ..CoreOptions::default()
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

async fn recv_until(
    rx: &mut tokio::sync::broadcast::Receiver<Value>,
    mut predicate: impl FnMut(&Value) -> bool,
) -> Value {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(6);
    let mut last_seen = Value::Null;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(
            !remaining.is_zero(),
            "timed out waiting for expected bridge event; last_seen={last_seen}"
        );
        let event = tokio::time::timeout(remaining, rx.recv())
            .await
            .unwrap_or_else(|_| {
                panic!("timed out waiting for bridge event; last_seen={last_seen}")
            })
            .expect("bridge event channel closed");
        if predicate(&event) {
            return event;
        }
        last_seen = event;
    }
}

async fn wait_until(timeout: Duration, mut predicate: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if predicate() {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "condition was not met before timeout"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

async fn wait_until_async<F, Fut>(timeout: Duration, mut predicate: F)
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if predicate().await {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "condition was not met before timeout"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn membership_snapshot(state_dir: &Path) -> Value {
    let raw = std::fs::read_to_string(state_dir.join("sidebar-membership.json"))
        .expect("read sidebar membership");
    serde_json::from_str(&raw).expect("parse sidebar membership")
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
    assert_eq!(
        boot["polytoken_binary_version"],
        pt_wire::TARGET_POLYTOKEN_VERSION
    );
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
    assert!(theme_ids.contains(&"default"), "missing default theme");
    for gui_preset in ["alloy", "copper", "paper"] {
        assert!(
            !theme_ids.contains(&gui_preset),
            "GUI-specific preset {gui_preset} should not be injected"
        );
    }
    assert_eq!(boot["configured_theme_id"], "default");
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
    // A competing history writer must not delay the daemon acknowledgement.
    let history = pt_host::prompt_history::PromptHistoryStore::from_core_dirs(Some(&data_dir), None);
    let history_path = history.history_file_path(&project_dir).unwrap();
    let parent = history_path.parent().unwrap();
    std::fs::create_dir_all(parent).unwrap();
    let lock = std::fs::File::create(parent.join(".prompt_prompt.txt.lock")).unwrap();
    lock.lock().unwrap();
    let (release, wait) = std::sync::mpsc::channel();
    let holder = std::thread::spawn(move || {
        let released = wait.recv_timeout(Duration::from_secs(5)).is_ok();
        drop(lock);
        released
    });
    let prompt_response = core
        .rpc(json!({
            "type": "send_prompt",
            "session_key": "local:0simcore1",
            "client_draft_id": "draft-1",
            "text": "Hello"
        }))
        .await;
    release.send(()).unwrap();
    assert!(holder.join().unwrap(), "send waited for the history lock");
    tokio::time::timeout(Duration::from_secs(3), async {
        while !history_path.exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }).await.unwrap();
    assert_eq!(history.read(&project_dir).entries, ["Hello"]);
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
    let wb = core
        .rpc(json!({
            "type": "put_client_store_entry",
            "namespace": "workbench_tabs",
            "key": "local:0simcore1",
            "value": {
                "open": true,
                "active_tab_id": "jj",
                "tabs": [{ "id": "jj", "kind": "diff", "title": "Diff", "scroll_top": 88.0 }]
            }
        }))
        .await;
    assert_eq!(expect_ok(&wb)["saved"], true);
    let save = core
        .rpc(json!({
            "type": "save_preferences",
            "preferences": {
                "theme_id": "copper",
                "keymap_overrides": { "annotate": ["Ctrl+P"] },
                "pinned_projects": ["local:/tmp/project-b", "local:/tmp/project-a"]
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
    assert_eq!(
        boot2["client_store"]["workbench_tabs"]["local:0simcore1"]["active_tab_id"],
        "jj"
    );
    assert_eq!(
        boot2["client_store"]["preferences"]["pinned_projects"],
        json!(["local:/tmp/project-b", "local:/tmp/project-a"])
    );
    assert_eq!(
        boot2["client_store"]["workbench_tabs"]["local:0simcore1"]["tabs"][0]["scroll_top"],
        88.0
    );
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

    let oversized = scratch.join("oversized.html");
    std::fs::File::create(&oversized).unwrap().set_len(16 * 1024 * 1024 + 1).unwrap();
    let failure = open(oversized.to_string_lossy().into_owned(), false).await;
    assert_eq!(expect_err(&failure)["code"], "artifact_read_failed");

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
    assert_eq!(port, core.sandbox_port());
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
    let strict_csp = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; form-action 'none'; object-src 'none'; base-uri 'none'";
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

    // Relative artifact key resolution and scratch-vs-project identity.
    std::fs::create_dir_all(project_dir.join("scratch")).expect("project scratch dir");
    std::fs::write(
        project_dir.join("scratch/report.html"),
        "<!doctype html><html><body><h1>Project shadow</h1></body></html>",
    )
    .expect("write project shadow html");
    std::fs::write(
        project_dir.join("project.html"),
        "<!doctype html><html><body><h1>Project artifact</h1></body></html>",
    )
    .expect("write project html");

    let relative_ticket = expect_ok(&open("report.html".to_string(), false).await).clone();
    assert_eq!(relative_ticket["content_kind"], "html");
    assert_eq!(relative_ticket["is_scratch"], true);
    assert!(
        relative_ticket.get("project_rel_path").is_none()
            || relative_ticket["project_rel_path"].is_null()
    );
    let relative_response = http
        .get(relative_ticket["sandbox_url"].as_str().expect("url"))
        .send()
        .await
        .expect("fetch relative html");
    assert_eq!(relative_response.status(), 200);

    // Scratch takes precedence over a same-named project file and reports is_scratch=true
    // with no project_rel_path so View Source / fs_watch won't target the project shadow.
    let shadow_ticket = expect_ok(&open("scratch/report.html".to_string(), false).await).clone();
    assert_eq!(shadow_ticket["content_kind"], "html");
    assert_eq!(shadow_ticket["is_scratch"], true);
    assert!(
        shadow_ticket.get("project_rel_path").is_none()
            || shadow_ticket["project_rel_path"].is_null()
    );
    let shadow_body = http
        .get(shadow_ticket["sandbox_url"].as_str().expect("shadow url"))
        .send()
        .await
        .expect("fetch shadow html")
        .text()
        .await
        .expect("shadow body");
    assert!(shadow_body.contains("Report"));
    assert!(!shadow_body.contains("Project shadow"));

    // Project file opened via file://localhost/...#L10?x=1 resolves to project_rel_path.
    let project_uri = format!(
        "file://localhost{}#L10?x=1",
        project_dir.join("project.html").to_string_lossy()
    );
    let project_ticket = expect_ok(&open(project_uri, false).await).clone();
    assert_eq!(project_ticket["content_kind"], "html");
    assert_eq!(project_ticket["is_scratch"], false);
    assert_eq!(project_ticket["project_rel_path"], "project.html");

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
    assert!(notes_body.contains("overlay=false"));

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

    // Review briefs may be linked by absolute, scratch-relative or session-relative path.
    let brief = scratch.join("artifacts/review-brief.html");
    std::fs::create_dir_all(brief.parent().unwrap()).unwrap();
    std::fs::write(&brief, "<h1>Review brief</h1>").unwrap();
    for path in [
        brief.to_string_lossy().into_owned(),
        "artifacts/review-brief.html".into(),
        "scratch/artifacts/review-brief.html".into(),
    ] {
        let reply = open(path, false).await;
        let ticket = expect_ok(&reply);
        let response = http
            .get(ticket["sandbox_url"].as_str().unwrap())
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        assert!(response
            .text()
            .await
            .unwrap()
            .contains("<h1>Review brief</h1>"));
    }
    let other = sessions_v1.join("other/scratch");
    std::fs::create_dir_all(&other).unwrap();
    let outside = temp.path().join("outside.html");
    let sibling = other.join("review-brief.html");
    std::fs::write(&outside, "<h1>External HTML</h1>").unwrap();
    std::fs::write(&sibling, "private").unwrap();
    // Sibling session's scratch inside sessions-v1 remains denied.
    expect_err(&open(sibling.to_string_lossy().into_owned(), false).await);
    // Explicit local absolute `.html` file outside sessions-v1/state_dir can preview in the isolated sandbox.
    let ext_ticket = expect_ok(&open(outside.to_string_lossy().into_owned(), false).await).clone();
    let ext_resp = http
        .get(ext_ticket["sandbox_url"].as_str().unwrap())
        .send()
        .await
        .unwrap();
    assert_eq!(ext_resp.status(), 200);
    assert!(ext_resp.text().await.unwrap().contains("<h1>External HTML</h1>"));
    // Non-HTML external absolute files remain denied by open_artifact_ticket.
    let outside_txt = temp.path().join("outside.txt");
    std::fs::write(&outside_txt, "plain text").unwrap();
    expect_err(&open(outside_txt.to_string_lossy().into_owned(), false).await);
    expect_err(
        &open(
            "scratch/artifacts/../artifacts/review-brief.html".into(),
            false,
        )
        .await,
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        symlink(&outside, scratch.join("escape.html")).unwrap();
        expect_err(&open("escape.html".into(), false).await);
        std::fs::rename(&scratch, session_dir.join("saved")).unwrap();
        symlink(&other, &scratch).unwrap();
        expect_err(&open("review-brief.html".into(), false).await);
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

    let accepted = core
        .rpc(json!({
            "type": "archive_session",
            "session_key": "local:0simarchive",
            "confirmed_active_work": true
        }))
        .await;
    let accepted_data = expect_ok(&accepted).clone();
    assert_eq!(accepted_data["accepted"], true);
    assert_eq!(accepted_data["archived"]["stop_outcome"], "stopping");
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

    // Undoing a Stopped archive restores the stopped lifecycle; a Stopping archive would
    // preserve the live daemon (covered by REQ-031). Wait for verification to settle.
    wait_until_async(Duration::from_secs(5), || async {
        let boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
        boot["archived_recent"][0]["stop_outcome"] == "stopped"
    })
    .await;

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

#[tokio::test]
async fn archive_requires_confirm_for_job_service_and_interview_only_and_archives_idle_immediately() {
    let temp = TempDir::new("archive-risk-cases");
    let state_dir = temp.path().join("state");
    let data_dir = temp.path().join("data");
    let project_dir = temp.path().join("project");
    std::fs::create_dir_all(&project_dir).expect("project dir");
    let sessions_v1 = data_dir.join("sessions-v1");
    std::fs::create_dir_all(&sessions_v1).expect("sessions dir");

    let job_daemon = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0simjobonly")
            .with_project_path(project_dir.to_string_lossy())
            .with_title("Job only"),
    )
    .await
    .expect("start job daemon");
    job_daemon
        .controller()
        .add_job("job-1", "shell", "running", "building");
    job_daemon
        .write_session_files(&sessions_v1)
        .expect("write job session files");

    let svc_daemon = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0simsvconly")
            .with_project_path(project_dir.to_string_lossy())
            .with_title("Service only"),
    )
    .await
    .expect("start service daemon");
    svc_daemon
        .controller()
        .add_job("svc-1", "service", "running", "listening");
    svc_daemon
        .write_session_files(&sessions_v1)
        .expect("write service session files");

    let interview_daemon = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0simintonly")
            .with_project_path(project_dir.to_string_lossy())
            .with_title("Interview only"),
    )
    .await
    .expect("start interview daemon");
    interview_daemon
        .controller()
        .register_interrogative(ScriptedInterrogative::ask_user_question("Proceed?"));
    interview_daemon
        .write_session_files(&sessions_v1)
        .expect("write interview session files");

    let idle_daemon = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0simidle")
            .with_project_path(project_dir.to_string_lossy())
            .with_title("Idle daemon"),
    )
    .await
    .expect("start idle daemon");
    idle_daemon
        .write_session_files(&sessions_v1)
        .expect("write idle session files");

    let core = Core::with_options(core_options(&state_dir, &data_dir))
        .await
        .expect("create core");

    // Unsubscribed background polling should surface requires_double_confirm for job, service,
    // and interview-only daemons while keeping the genuinely idle daemon clear.
    wait_until_async(Duration::from_secs(5), || async {
        let boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
        let sessions = boot["sessions"].as_array().expect("sessions");
        let find = |key: &str| {
            sessions
                .iter()
                .find(|s| s["session_key"] == key)
                .cloned()
        };
        let (Some(job_s), Some(svc_s), Some(int_s), Some(idle_s)) = (
            find("local:0simjobonly"),
            find("local:0simsvconly"),
            find("local:0simintonly"),
            find("local:0simidle"),
        ) else {
            return false;
        };
        job_s["archive_risk"]["requires_double_confirm"] == true
            && svc_s["archive_risk"]["requires_double_confirm"] == true
            && int_s["archive_risk"]["requires_double_confirm"] == true
            && idle_s["archive_risk"]["requires_double_confirm"] == false
            && idle_s["archive_risk"]["at_risk_items"]
                .as_array()
                .is_some_and(|items| items.is_empty())
    })
    .await;

    for (session_key, expected_fragment) in [
        ("local:0simjobonly", "running job"),
        ("local:0simsvconly", "active service"),
        ("local:0simintonly", "pending interrogative"),
    ] {
        let rejected = core
            .rpc(json!({
                "type": "archive_session",
                "session_key": session_key,
                "confirmed_active_work": false
            }))
            .await;
        let data = expect_ok(&rejected).clone();
        assert_eq!(data["accepted"], false, "{session_key}: {data}");
        assert_eq!(data["reason"], "active_work_unconfirmed", "{session_key}");
        assert_eq!(
            data["archive_risk"]["requires_double_confirm"], true,
            "{session_key}"
        );
        let items = data["archive_risk"]["at_risk_items"]
            .as_array()
            .expect("risk items");
        assert!(
            items
                .iter()
                .any(|item| item.as_str().unwrap_or("").contains(expected_fragment)),
            "{session_key}: expected '{expected_fragment}' in {items:?}"
        );

        let confirmed = core
            .rpc(json!({
                "type": "archive_session",
                "session_key": session_key,
                "confirmed_active_work": true
            }))
            .await;
        assert_eq!(
            expect_ok(&confirmed)["accepted"],
            true,
            "confirmed archive for {session_key}"
        );
    }

    // Genuinely idle daemon archives immediately on first call without confirmation.
    let idle_archived = core
        .rpc(json!({
            "type": "archive_session",
            "session_key": "local:0simidle",
            "confirmed_active_work": false
        }))
        .await;
    assert_eq!(expect_ok(&idle_archived)["accepted"], true);

    wait_until_async(Duration::from_secs(5), || async {
        job_daemon.controller().terminated()
            && svc_daemon.controller().terminated()
            && interview_daemon.controller().terminated()
            && idle_daemon.controller().terminated()
    })
    .await;

    drop(core);
}

#[tokio::test]
async fn archive_failed_probe_with_cached_work_preserves_risk_and_marks_unverified() {
    let temp = TempDir::new("archive-failed-probe-cached-work");
    let state_dir = temp.path().join("state");
    let data_dir = temp.path().join("data");
    let project_dir = temp.path().join("project");
    std::fs::create_dir_all(&project_dir).expect("project dir");
    let sessions_v1 = data_dir.join("sessions-v1");
    std::fs::create_dir_all(&sessions_v1).expect("sessions dir");

    let job_daemon = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0simcachedjob")
            .with_project_path(project_dir.to_string_lossy())
            .with_title("Cached job daemon"),
    )
    .await
    .expect("start job daemon");
    job_daemon
        .controller()
        .add_job("job-1", "shell", "running", "building");
    job_daemon
        .write_session_files(&sessions_v1)
        .expect("write job session files");

    let core = Core::with_options(core_options(&state_dir, &data_dir))
        .await
        .expect("create core");

    // Wait for background polling to cache the running job.
    wait_until_async(Duration::from_secs(5), || async {
        let boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
        boot["sessions"]
            .as_array()
            .and_then(|sessions| {
                sessions
                    .iter()
                    .find(|s| s["session_key"] == "local:0simcachedjob")
            })
            .is_some_and(|s| {
                s["activity"]["active_job_count"] == 1
                    && s["archive_risk"]["requires_double_confirm"] == true
            })
    })
    .await;

    // Stall /state past the 400 ms live archive-risk probe timeout so verification fails.
    job_daemon.controller().set_state_delay_ms(800);

    let rejected = core
        .rpc(json!({
            "type": "archive_session",
            "session_key": "local:0simcachedjob",
            "confirmed_active_work": false
        }))
        .await;
    let data = expect_ok(&rejected).clone();
    assert_eq!(data["accepted"], false, "{data}");
    assert_eq!(data["reason"], "active_work_unconfirmed", "{data}");
    assert_eq!(data["archive_risk"]["requires_double_confirm"], true);
    let items: Vec<&str> = data["archive_risk"]["at_risk_items"]
        .as_array()
        .expect("at_risk_items")
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    assert!(
        items.iter().any(|item| item.contains("1 running job")),
        "expected cached job risk to be preserved, got {items:?}"
    );
    assert!(
        items
            .iter()
            .any(|item| item.to_ascii_lowercase().contains("unverified")),
        "expected unverified marker alongside cached work, got {items:?}"
    );
    let session_items: Vec<&str> = data["session"]["archive_risk"]["at_risk_items"]
        .as_array()
        .expect("session at_risk_items")
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    assert_eq!(session_items, items);

    drop(core);
}

#[tokio::test]
async fn archive_integrity_missing_credentials_unreachable_port_failed_terminate_and_dropped_ssh() {
    let temp = TempDir::new("archive-integrity");
    let state_dir = temp.path().join("state");
    let data_dir = temp.path().join("data");
    let project_dir = temp.path().join("project");
    std::fs::create_dir_all(&project_dir).expect("project dir");
    let sessions_v1 = data_dir.join("sessions-v1");
    std::fs::create_dir_all(&sessions_v1).expect("sessions dir");

    let handle = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0simguard")
            .with_project_path(project_dir.to_string_lossy())
            .with_title("Guarded active daemon"),
    )
    .await
    .expect("start simulator");
    let session_dir = handle
        .write_session_files(&sessions_v1)
        .expect("write session files");
    let ctl = handle.controller();
    ctl.run_scripted_turn(ScriptedTurn::default().with_prose("Working").leave_open());
    ctl.register_interrogative(pt_sim::ScriptedInterrogative::ask_user_question("Which?"));
    let record_path = session_dir.join("record.json");
    let cred_path = session_dir.join("credential.json");

    // 1. Missing credential.json on a running daemon must NOT hide it or claim stopped.
    let saved_cred = std::fs::read(&cred_path).expect("read cred");
    std::fs::remove_file(&cred_path).expect("remove cred");

    let core = Core::with_options(core_options(&state_dir.join("missing-cred"), &data_dir))
        .await
        .expect("core with missing credential");
    let unconfirmed_missing_cred = expect_ok(
        &core
            .rpc(json!({
                "type": "archive_session",
                "session_key": "local:0simguard",
                "confirmed_active_work": false
            }))
            .await,
    )
    .clone();
    assert_eq!(unconfirmed_missing_cred["accepted"], false);
    assert_eq!(
        unconfirmed_missing_cred["archive_risk"]["requires_double_confirm"],
        true
    );
    assert_eq!(ctl.pending_interrogative_ids().len(), 1);
    let boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    assert!(boot["sessions"]
        .as_array()
        .expect("sessions")
        .iter()
        .any(|session| session["session_key"] == "local:0simguard"));

    // Confirmed archive accepts optimistically with "stopping", then background verification
    // fails (no credentials) and restores the session as retryable instead of claiming stopped.
    let confirmed_missing_cred = expect_ok(
        &core
            .rpc(json!({
                "type": "archive_session",
                "session_key": "local:0simguard",
                "confirmed_active_work": true
            }))
            .await,
    )
    .clone();
    assert_eq!(confirmed_missing_cred["accepted"], true);
    assert_eq!(
        confirmed_missing_cred["archived"]["stop_outcome"],
        "stopping"
    );
    assert!(confirmed_missing_cred["sessions"]
        .as_array()
        .expect("sessions")
        .is_empty());
    assert_eq!(
        confirmed_missing_cred["archived_recent"]
            .as_array()
            .expect("archived_recent")
            .len(),
        1
    );
    wait_until_async(Duration::from_secs(4), || async {
        let boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
        boot["sessions"]
            .as_array()
            .expect("sessions")
            .iter()
            .any(|s| s["session_key"] == "local:0simguard")
            && boot["archived_recent"]
                .as_array()
                .expect("archived_recent")
                .is_empty()
    })
    .await;
    let restored_boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    let restored = restored_boot["sessions"]
        .as_array()
        .expect("sessions")
        .iter()
        .find(|s| s["session_key"] == "local:0simguard")
        .expect("restored session");
    assert!(restored["activity"]["discreet_error"].as_str().is_some());
    assert_eq!(restored["archive_risk"]["requires_double_confirm"], true);
    assert!(membership_snapshot(&state_dir.join("missing-cred"))["archived"]
        .get("local:0simguard")
        .is_none());
    drop(core);

    // 2. Restore credential, point record.json at an unreachable closed port while daemon PID lives.
    std::fs::write(&cred_path, &saved_cred).expect("restore cred");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&cred_path, std::fs::Permissions::from_mode(0o600))
            .expect("chmod cred");
    }
    let orig_record = std::fs::read(&record_path).expect("read record");
    let mut broken_record: Value = serde_json::from_slice(&orig_record).expect("parse record");
    let closed_port = std::net::TcpListener::bind("127.0.0.1:0")
        .expect("bind closed port")
        .local_addr()
        .expect("local addr")
        .port();
    broken_record["port"] = json!(closed_port);
    std::fs::write(&record_path, broken_record.to_string()).expect("write broken record");

    let core = Core::with_options(core_options(&state_dir.join("bad-port"), &data_dir))
        .await
        .expect("core with unreachable port");
    let unconfirmed_bad_port = expect_ok(
        &core
            .rpc(json!({
                "type": "archive_session",
                "session_key": "local:0simguard",
                "confirmed_active_work": false
            }))
            .await,
    )
    .clone();
    assert_eq!(unconfirmed_bad_port["accepted"], false);
    assert_eq!(
        unconfirmed_bad_port["archive_risk"]["requires_double_confirm"],
        true
    );
    assert!(!unconfirmed_bad_port["archive_risk"]["at_risk_items"]
        .as_array()
        .expect("at_risk_items")
        .is_empty());
    assert_eq!(ctl.pending_interrogative_ids().len(), 1);
    drop(core);

    // 3. Restore real port, test a wedged daemon that ignores /terminate. The archive must
    // commit immediately while /terminate still reaches the daemon in the background.
    std::fs::write(&record_path, &orig_record).expect("restore record");
    ctl.set_terminate_behavior(SimTerminateBehavior::Ignore);
    let core = Core::with_options(core_options(&state_dir.join("wedged"), &data_dir))
        .await
        .expect("core with wedged daemon");
    let wedged_started = Instant::now();
    let wedged = expect_ok(
        &core
            .rpc(json!({
                "type": "archive_session",
                "session_key": "local:0simguard",
                "confirmed_active_work": true
            }))
            .await,
    )
    .clone();
    assert!(
        wedged_started.elapsed() < Duration::from_millis(500),
        "archive must not wait for a wedged daemon to exit"
    );
    assert_eq!(wedged["archived"]["stop_outcome"], "stopping");
    assert!(wedged["sessions"].as_array().expect("sessions").is_empty());
    assert_eq!(
        wedged["archived_recent"]
            .as_array()
            .expect("archived_recent")
            .len(),
        1
    );
    wait_until(Duration::from_secs(3), || ctl.terminated()).await;
    assert_eq!(
        ctl.pending_interrogative_ids().len(),
        1,
        "wedged daemon is still running; only its shutdown is async"
    );
    // Verification times out (~5s) and restores the session as retryable.
    wait_until_async(Duration::from_secs(9), || async {
        let boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
        boot["sessions"]
            .as_array()
            .expect("sessions")
            .iter()
            .any(|s| s["session_key"] == "local:0simguard")
            && boot["archived_recent"]
                .as_array()
                .expect("archived_recent")
                .is_empty()
    })
    .await;
    let restored_boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    let restored = restored_boot["sessions"]
        .as_array()
        .expect("sessions")
        .iter()
        .find(|s| s["session_key"] == "local:0simguard")
        .expect("restored session");
    assert!(!restored["activity"]["discreet_error"]
        .as_str()
        .unwrap_or("")
        .is_empty());
    assert_eq!(restored["archive_risk"]["requires_double_confirm"], true);
    assert!(restored["archive_risk"]["at_risk_items"]
        .as_array()
        .expect("at_risk_items")
        .iter()
        .any(|item| item.as_str().unwrap_or("").contains("shutdown unconfirmed")));
    assert!(membership_snapshot(&state_dir.join("wedged"))["archived"]
        .get("local:0simguard")
        .is_none());
    drop(core);

    // 4. Dropped SSH host must NOT allow loss of tunnel with no local PID to count as shutdown:
    // the first unconfirmed press still refuses, and the confirmed press removes the row.
    let remote_sim = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0simssh")
            .with_title("Remote SSH session"),
    )
    .await
    .expect("remote sim");
    let mock_ssh = std::sync::Arc::new(pt_fleet::MockSshRunner::new());
    mock_ssh.add_session(
        "box1",
        pt_fleet::MockRemoteSession::new(
            "0simssh",
            "/remote/work",
            4100,
            remote_sim.token().to_string(),
        ),
    );
    mock_ssh.set_tunnel_port("box1", 4100, remote_sim.addr().port());

    let ssh_core = Core::with_ssh_runner(
        core_options(&state_dir.join("dropped-ssh"), &data_dir),
        mock_ssh.clone(),
    )
    .await
    .expect("ssh core");
    expect_ok(
        &ssh_core
            .rpc(json!({
                "type": "configure_ssh_hosts",
                "hosts": [{ "alias": "box1" }]
            }))
            .await,
    );
    // Drop both tunnels and SSH liveness commands for box1.
    mock_ssh.fail_next_tunnels("box1", 1000);
    mock_ssh.fail_next_commands("box1", 1000);
    let dropped_unconfirmed = expect_ok(
        &ssh_core
            .rpc(json!({
                "type": "archive_session",
                "session_key": "ssh:box1:0simssh",
                "confirmed_active_work": false
            }))
            .await,
    )
    .clone();
    assert_eq!(dropped_unconfirmed["accepted"], false);
    assert_eq!(
        dropped_unconfirmed["archive_risk"]["requires_double_confirm"],
        true
    );

    let dropped_confirmed = expect_ok(
        &ssh_core
            .rpc(json!({
                "type": "archive_session",
                "session_key": "ssh:box1:0simssh",
                "confirmed_active_work": true
            }))
            .await,
    )
    .clone();
    assert_eq!(dropped_confirmed["accepted"], true);
    assert_eq!(
        dropped_confirmed["archived"]["stop_outcome"],
        "stopping"
    );
    assert!(!dropped_confirmed["sessions"]
        .as_array()
        .expect("sessions")
        .iter()
        .any(|s| s["session_key"] == "ssh:box1:0simssh"));
    wait_until_async(Duration::from_secs(9), || async {
        let boot = expect_ok(&ssh_core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
        boot["sessions"]
            .as_array()
            .expect("sessions")
            .iter()
            .any(|s| s["session_key"] == "ssh:box1:0simssh")
            && boot["archived_recent"]
                .as_array()
                .expect("archived_recent")
                .is_empty()
    })
    .await;
    let restored_boot = expect_ok(&ssh_core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    let restored = restored_boot["sessions"]
        .as_array()
        .expect("sessions")
        .iter()
        .find(|s| s["session_key"] == "ssh:box1:0simssh")
        .expect("restored ssh session");
    assert!(restored["activity"]["discreet_error"].as_str().is_some());
    assert_eq!(restored["archive_risk"]["requires_double_confirm"], true);
    assert!(membership_snapshot(&state_dir.join("dropped-ssh"))["archived"]
        .get("ssh:box1:0simssh")
        .is_none());
    drop(ssh_core);

    // 5. Re-enable clean terminate on local 0simguard and verify real shutdown still happens
    // in the background after the row is already gone.
    ctl.set_terminate_behavior(SimTerminateBehavior::Shutdown);
    let clean_core = Core::with_options(core_options(&state_dir.join("clean-stop"), &data_dir))
        .await
        .expect("clean-stop core");
    let clean_stop = expect_ok(
        &clean_core
            .rpc(json!({
                "type": "archive_session",
                "session_key": "local:0simguard",
                "confirmed_active_work": true
            }))
            .await,
    )
    .clone();
    assert_eq!(clean_stop["archived"]["stop_outcome"], "stopping");
    assert!(!clean_stop["sessions"]
        .as_array()
        .expect("sessions")
        .iter()
        .any(|s| s["session_key"] == "local:0simguard"));
    wait_until(Duration::from_secs(3), || ctl.terminated()).await;
    wait_until(Duration::from_secs(3), || !record_path.is_file()).await;
    wait_until_async(Duration::from_secs(4), || async {
        let boot = expect_ok(&clean_core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
        boot["archived_recent"][0]["stop_outcome"] == "stopped"
    })
    .await;
    assert!(membership_snapshot(&state_dir.join("clean-stop"))["archived"]
        .get("local:0simguard")
        .is_some());
    drop(clean_core);

    remote_sim.shutdown().await;
    handle.shutdown().await;
}

/// REQ-030: confirmed archive of a running daemon accepts immediately with `stopping`,
/// then transitions to `stopped` and persists archive membership once the daemon exits.
#[tokio::test]
async fn req030_archive_running_daemon_stopping_then_verified_stopped_and_persisted() {
    let temp = TempDir::new("archive-req030-stopped");
    let state_dir = temp.path().join("state");
    let data_dir = temp.path().join("data");
    let project_dir = temp.path().join("project");
    std::fs::create_dir_all(&project_dir).expect("project dir");
    let sessions_v1 = data_dir.join("sessions-v1");
    std::fs::create_dir_all(&sessions_v1).expect("sessions dir");

    let handle = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0simsnappy")
            .with_project_path(project_dir.to_string_lossy())
            .with_title("Idle running daemon"),
    )
    .await
    .expect("start simulator");
    handle
        .write_session_files(&sessions_v1)
        .expect("write session files");
    let ctl = handle.controller();

    let core = Core::with_options(core_options(&state_dir, &data_dir))
        .await
        .expect("create core");
    let boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    assert!(boot["sessions"]
        .as_array()
        .expect("sessions")
        .iter()
        .any(|session| session["session_key"] == "local:0simsnappy"));

    let started = Instant::now();
    let accepted = expect_ok(
        &core
            .rpc(json!({
                "type": "archive_session",
                "session_key": "local:0simsnappy",
                "confirmed_active_work": true
            }))
            .await,
    )
    .clone();
    assert!(
        started.elapsed() < Duration::from_millis(500),
        "confirmed archive must not wait for the daemon to exit"
    );
    assert_eq!(accepted["accepted"], true);
    assert_eq!(accepted["archived"]["stop_outcome"], "stopping");
    assert!(accepted["sessions"].as_array().expect("sessions").is_empty());
    assert_eq!(
        accepted["archived_recent"][0]["stop_outcome"],
        "stopping"
    );

    wait_until_async(Duration::from_secs(5), || async {
        let boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
        boot["archived_recent"][0]["stop_outcome"] == "stopped"
    })
    .await;
    let after = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    assert!(after["sessions"].as_array().expect("sessions").is_empty());
    assert!(after["archived_recent"][0]["stop_detail"].is_null());
    assert!(membership_snapshot(&state_dir)["archived"]
        .get("local:0simsnappy")
        .is_some());
    wait_until(Duration::from_secs(3), || ctl.terminated()).await;
    drop(core);

    // Persisted archive membership keeps the session out of a fresh observer even though
    // the stopped session files remain on disk.
    let verify_core = Core::with_options(core_options(&state_dir, &data_dir))
        .await
        .expect("verify core");
    let verify_boot = expect_ok(&verify_core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    assert!(verify_boot["sessions"]
        .as_array()
        .expect("sessions")
        .is_empty());
    drop(verify_core);
    handle.shutdown().await;
}

/// An idle live daemon (no active turn) archives and terminates immediately with
/// `confirmed_active_work: false`, returning an `undo_token` that restores the session.
#[tokio::test]
async fn idle_live_daemon_archives_immediately_without_confirmation_and_supports_undo() {
    let temp = TempDir::new("archive-idle-immediate");
    let state_dir = temp.path().join("state");
    let data_dir = temp.path().join("data");
    let project_dir = temp.path().join("project");
    std::fs::create_dir_all(&project_dir).expect("project dir");
    let sessions_v1 = data_dir.join("sessions-v1");
    std::fs::create_dir_all(&sessions_v1).expect("sessions dir");

    let handle = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0simidle01")
            .with_project_path(project_dir.to_string_lossy())
            .with_title("Idle live session"),
    )
    .await
    .expect("start simulator");
    handle
        .write_session_files(&sessions_v1)
        .expect("write session files");
    let ctl = handle.controller();

    let core = Core::with_options(core_options(&state_dir, &data_dir))
        .await
        .expect("create core");
    let boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    assert!(boot["sessions"]
        .as_array()
        .expect("sessions")
        .iter()
        .any(|session| session["session_key"] == "local:0simidle01"));

    let accepted = expect_ok(
        &core
            .rpc(json!({
                "type": "archive_session",
                "session_key": "local:0simidle01",
                "confirmed_active_work": false
            }))
            .await,
    )
    .clone();
    assert_eq!(accepted["accepted"], true);
    assert_eq!(accepted["archived"]["stop_outcome"], "stopping");
    assert!(accepted["sessions"].as_array().expect("sessions").is_empty());
    let undo_token = accepted["archived"]["undo_token"]
        .as_str()
        .expect("undo token")
        .to_string();

    wait_until(Duration::from_secs(3), || ctl.terminated()).await;
    wait_until_async(Duration::from_secs(5), || async {
        let boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
        boot["archived_recent"][0]["stop_outcome"] == "stopped"
    })
    .await;

    let undo = expect_ok(
        &core
            .rpc(json!({
                "type": "undo_archive_session",
                "undo_token": undo_token
            }))
            .await,
    )
    .clone();
    assert_eq!(undo["restored_session"]["session_key"], "local:0simidle01");
    assert_eq!(undo["restored_session"]["lifecycle"], "stopped");
    assert_eq!(undo["sessions"].as_array().expect("sessions").len(), 1);
    assert!(undo["archived_recent"]
        .as_array()
        .expect("archived_recent")
        .is_empty());

    drop(core);
    handle.shutdown().await;
}

/// REQ-030: confirmed archive of a wedged daemon accepts immediately with `stopping`,
/// then background verification fails and restores the session as a retryable error
/// without ever publishing `stopped` or persisting archive membership.
#[tokio::test]
async fn req030_archive_wedged_daemon_restores_retryable_and_does_not_persist_archive() {
    let temp = TempDir::new("archive-req030-wedged");
    let state_dir = temp.path().join("state");
    let data_dir = temp.path().join("data");
    let project_dir = temp.path().join("project");
    std::fs::create_dir_all(&project_dir).expect("project dir");
    let sessions_v1 = data_dir.join("sessions-v1");
    std::fs::create_dir_all(&sessions_v1).expect("sessions dir");

    let handle = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0simsnappy")
            .with_project_path(project_dir.to_string_lossy())
            .with_title("Idle running daemon"),
    )
    .await
    .expect("start simulator");
    handle
        .write_session_files(&sessions_v1)
        .expect("write session files");
    let ctl = handle.controller();
    ctl.set_terminate_behavior(SimTerminateBehavior::Ignore);

    let core = Core::with_options(core_options(&state_dir, &data_dir))
        .await
        .expect("create core");
    let mut events = core.subscribe();
    let boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    assert!(boot["sessions"]
        .as_array()
        .expect("sessions")
        .iter()
        .any(|session| session["session_key"] == "local:0simsnappy"));

    // An idle live daemon archives immediately without confirmation (no active turn).
    let started = Instant::now();
    let accepted = expect_ok(
        &core
            .rpc(json!({
                "type": "archive_session",
                "session_key": "local:0simsnappy",
                "confirmed_active_work": false
            }))
            .await,
    )
    .clone();
    assert!(
        started.elapsed() < Duration::from_millis(500),
        "idle daemon archive must not wait for a wedged daemon to exit"
    );
    assert_eq!(accepted["accepted"], true);
    assert_eq!(accepted["archived"]["stop_outcome"], "stopping");
    assert!(accepted["sessions"].as_array().expect("sessions").is_empty());
    assert_eq!(accepted["archived_recent"][0]["stop_outcome"], "stopping");

    // While shutdown is still unverified, discovery must not resurrect the row.
    tokio::time::sleep(Duration::from_millis(250)).await;
    let mid = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    assert!(mid["sessions"]
        .as_array()
        .expect("sessions")
        .iter()
        .all(|session| session["session_key"] != "local:0simsnappy"));
    assert_eq!(mid["archived_recent"][0]["stop_outcome"], "stopping");

    wait_until(Duration::from_secs(3), || ctl.terminated()).await;

    let deadline = Instant::now() + Duration::from_secs(9);
    let mut saw_false_stopped = false;
    let restored_boot = loop {
        while let Ok(event) = events.try_recv() {
            if event["type"] == "sessions_updated" {
                if let Some(entries) = event["archived_recent"].as_array() {
                    if entries.iter().any(|entry| {
                        entry["session_key"] == "local:0simsnappy"
                            && entry["stop_outcome"] == "stopped"
                    }) {
                        saw_false_stopped = true;
                    }
                }
            }
        }
        let boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
        let restored = boot["sessions"]
            .as_array()
            .expect("sessions")
            .iter()
            .any(|session| session["session_key"] == "local:0simsnappy");
        let archived_empty = boot["archived_recent"]
            .as_array()
            .expect("archived_recent")
            .is_empty();
        if restored && archived_empty {
            break boot;
        }
        assert!(
            Instant::now() < deadline,
            "wedged archive was not restored before timeout"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    while let Ok(event) = events.try_recv() {
        if event["type"] == "sessions_updated" {
            if let Some(entries) = event["archived_recent"].as_array() {
                if entries.iter().any(|entry| {
                    entry["session_key"] == "local:0simsnappy"
                        && entry["stop_outcome"] == "stopped"
                }) {
                    saw_false_stopped = true;
                }
            }
        }
    }
    assert!(
        !saw_false_stopped,
        "wedged archive must never publish stop_outcome=stopped"
    );
    let restored = restored_boot["sessions"]
        .as_array()
        .expect("sessions")
        .iter()
        .find(|session| session["session_key"] == "local:0simsnappy")
        .expect("restored session");
    assert!(!restored["activity"]["discreet_error"]
        .as_str()
        .unwrap_or("")
        .is_empty());
    assert_eq!(restored["archive_risk"]["requires_double_confirm"], true);
    assert!(restored["archive_risk"]["at_risk_items"]
        .as_array()
        .expect("at_risk_items")
        .iter()
        .any(|item| item.as_str().unwrap_or("").contains("shutdown unconfirmed")));
    let membership = membership_snapshot(&state_dir);
    assert!(membership["archived"].get("local:0simsnappy").is_none());
    assert!(membership["working_set"]
        .as_array()
        .map(|items| items.iter().any(|item| item == "local:0simsnappy"))
        .unwrap_or(false));

    drop(core);
    handle.shutdown().await;
}

/// REQ-031: undo during background shutdown verification keeps the restored session live
/// and surfaces the shutdown failure once verification times out.
#[tokio::test]
async fn req031_undo_during_stopping_keeps_live_and_surfaces_failure() {
    let temp = TempDir::new("archive-req031-undo");
    let state_dir = temp.path().join("state");
    let data_dir = temp.path().join("data");
    let project_dir = temp.path().join("project");
    std::fs::create_dir_all(&project_dir).expect("project dir");
    let sessions_v1 = data_dir.join("sessions-v1");
    std::fs::create_dir_all(&sessions_v1).expect("sessions dir");

    let handle = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0simsnappy")
            .with_project_path(project_dir.to_string_lossy())
            .with_title("Idle running daemon"),
    )
    .await
    .expect("start simulator");
    handle
        .write_session_files(&sessions_v1)
        .expect("write session files");
    let ctl = handle.controller();
    ctl.set_terminate_behavior(SimTerminateBehavior::Ignore);

    let core = Core::with_options(core_options(&state_dir, &data_dir))
        .await
        .expect("create core");
    let boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    assert!(boot["sessions"]
        .as_array()
        .expect("sessions")
        .iter()
        .any(|session| session["session_key"] == "local:0simsnappy"));

    let accepted = expect_ok(
        &core
            .rpc(json!({
                "type": "archive_session",
                "session_key": "local:0simsnappy",
                "confirmed_active_work": true
            }))
            .await,
    )
    .clone();
    assert_eq!(accepted["archived"]["stop_outcome"], "stopping");
    let undo_token = accepted["archived"]["undo_token"]
        .as_str()
        .expect("undo token")
        .to_string();

    tokio::time::sleep(Duration::from_millis(250)).await;
    let undo = expect_ok(
        &core
            .rpc(json!({
                "type": "undo_archive_session",
                "undo_token": undo_token
            }))
            .await,
    )
    .clone();
    assert_eq!(undo["restored_session"]["lifecycle"], "live");
    assert!(undo["archived_recent"]
        .as_array()
        .expect("archived_recent")
        .is_empty());

    let deadline = Instant::now() + Duration::from_secs(9);
    let restored = loop {
        let boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
        let found = boot["sessions"]
            .as_array()
            .expect("sessions")
            .iter()
            .find(|session| session["session_key"] == "local:0simsnappy")
            .cloned();
        if let Some(session) = found {
            let has_error = session["activity"]["discreet_error"]
                .as_str()
                .map(|item| !item.is_empty())
                .unwrap_or(false);
            let has_risk = session["archive_risk"]["at_risk_items"]
                .as_array()
                .expect("at_risk_items")
                .iter()
                .any(|item| {
                    item.as_str()
                        .unwrap_or("")
                        .to_lowercase()
                        .contains("shutdown unconfirmed")
                });
            if has_error && has_risk {
                break session;
            }
        }
        assert!(
            Instant::now() < deadline,
            "shutdown failure was not surfaced after undo"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    assert_eq!(restored["lifecycle"], "live");
    assert_eq!(restored["archive_risk"]["requires_double_confirm"], true);
    let boot_after = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    assert!(boot_after["archived_recent"]
        .as_array()
        .expect("archived_recent")
        .is_empty());
    assert!(boot_after["sessions"]
        .as_array()
        .expect("sessions")
        .iter()
        .any(|session| {
            session["session_key"] == "local:0simsnappy" && session["lifecycle"] == "live"
        }));

    drop(core);
    handle.shutdown().await;
}

/// REQ-031: undo and immediate re-archive keeps the newer archive's stopping ownership
/// when the older verification worker finishes.
#[tokio::test]
async fn req031_undo_rearchive_keeps_newer_stopping_owner() {
    let temp = TempDir::new("archive-req031-rearchive");
    let state_dir = temp.path().join("state");
    let data_dir = temp.path().join("data");
    let project_dir = temp.path().join("project");
    std::fs::create_dir_all(&project_dir).expect("project dir");
    let sessions_v1 = data_dir.join("sessions-v1");
    std::fs::create_dir_all(&sessions_v1).expect("sessions dir");

    let handle = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0simsnappy")
            .with_project_path(project_dir.to_string_lossy())
            .with_title("Idle running daemon"),
    )
    .await
    .expect("start simulator");
    handle
        .write_session_files(&sessions_v1)
        .expect("write session files");
    let ctl = handle.controller();
    ctl.set_terminate_behavior(SimTerminateBehavior::Ignore);

    let core = Core::with_options(core_options(&state_dir, &data_dir))
        .await
        .expect("create core");
    expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await);

    let first = expect_ok(
        &core
            .rpc(json!({
                "type": "archive_session",
                "session_key": "local:0simsnappy",
                "confirmed_active_work": true
            }))
            .await,
    )
    .clone();
    assert_eq!(first["archived"]["stop_outcome"], "stopping");
    let first_token = first["archived"]["undo_token"]
        .as_str()
        .expect("undo token")
        .to_string();

    // Let the older verification worker get close to its timeout so it finishes shortly
    // after the newer archive is accepted.
    tokio::time::sleep(Duration::from_millis(3500)).await;
    let undo = expect_ok(
        &core
            .rpc(json!({
                "type": "undo_archive_session",
                "undo_token": first_token
            }))
            .await,
    )
    .clone();
    assert_eq!(undo["restored_session"]["lifecycle"], "live");

    let second = expect_ok(
        &core
            .rpc(json!({
                "type": "archive_session",
                "session_key": "local:0simsnappy",
                "confirmed_active_work": true
            }))
            .await,
    )
    .clone();
    assert_eq!(second["archived"]["stop_outcome"], "stopping");
    let second_token = second["archived"]["undo_token"]
        .as_str()
        .expect("undo token")
        .to_string();
    assert_ne!(second_token, first_token);

    // The older worker times out around ~1.5s after the re-archive, and fleet discovery
    // runs once per second: the session must stay archived under the newer token.
    tokio::time::sleep(Duration::from_millis(2800)).await;
    let mid = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    assert!(
        mid["sessions"]
            .as_array()
            .expect("sessions")
            .iter()
            .all(|session| session["session_key"] != "local:0simsnappy"),
        "older worker must not release the newer stopping archive"
    );
    let entry = mid["archived_recent"]
        .as_array()
        .expect("archived_recent")
        .iter()
        .find(|entry| entry["session_key"] == "local:0simsnappy")
        .expect("archived entry");
    assert_eq!(entry["undo_token"], second_token.as_str());
    assert_eq!(entry["stop_outcome"], "stopping");

    drop(core);
    handle.shutdown().await;
}

#[tokio::test]
async fn unattended_inactive_session_updates_interrogative_completion_and_error_without_reordering() {
    let temp = TempDir::new("unattended");
    let state_dir = temp.path().join("state");
    let data_dir = temp.path().join("data");
    let project_dir = temp.path().join("project");
    let sessions_v1 = data_dir.join("sessions-v1");
    std::fs::create_dir_all(&project_dir).expect("project dir");
    std::fs::create_dir_all(&sessions_v1).expect("sessions dir");

    let sim_a = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0sima")
            .with_project_path(project_dir.to_string_lossy())
            .with_title("Session A"),
    )
    .await
    .expect("sim A");
    let sim_b = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0simb")
            .with_project_path(project_dir.to_string_lossy())
            .with_title("Session B"),
    )
    .await
    .expect("sim B");
    sim_a.write_session_files(&sessions_v1).expect("files A");
    sim_b.write_session_files(&sessions_v1).expect("files B");

    let core = Core::with_options(core_options(&state_dir, &data_dir))
        .await
        .expect("core");
    let mut rx = core.subscribe();

    // Open A, then switch to B (unsubscribing A).
    expect_ok(&core.rpc(json!({ "type": "subscribe_session", "session_key": "local:0sima" })).await);
    expect_ok(&core.rpc(json!({ "type": "unsubscribe_session", "session_key": "local:0sima" })).await);
    expect_ok(&core.rpc(json!({ "type": "subscribe_session", "session_key": "local:0simb" })).await);

    let ctl_a = sim_a.controller();
    ctl_a.run_scripted_turn(
        ScriptedTurn::default()
            .with_prose("Thinking")
            .leave_open()
            .without_turn_outcome(),
    );
    let q_id = ctl_a.register_interrogative(pt_sim::ScriptedInterrogative::ask_user_question("Which path?"));

    // Wait for background watcher to push sessions_updated with A's waiting question (without opening A!).
    let waiting_sessions = recv_until(&mut rx, |ev| {
        ev["type"] == "sessions_updated"
            && ev["sessions"][0]["activity"]["waiting_interrogative"]["kind"] == "ask_user_question"
    })
    .await;
    assert_eq!(waiting_sessions["sessions"][0]["session_key"], "local:0sima");
    assert_eq!(waiting_sessions["sessions"][1]["session_key"], "local:0simb");
    assert_eq!(waiting_sessions["sessions"][0]["activity"]["turn_in_flight"], true);
    assert_eq!(
        waiting_sessions["sessions"][0]["activity"]["waiting_interrogative"]["summary"],
        "Which path?"
    );

    // Withdraw question and complete turn in A while still viewing B.
    assert!(ctl_a.withdraw_interrogative(&q_id, "answered"));
    ctl_a.run_scripted_turn(ScriptedTurn::default().with_prose("All done"));

    let completed_sessions = recv_until(&mut rx, |ev| {
        ev["type"] == "sessions_updated"
            && ev["sessions"][0]["activity"]["waiting_interrogative"].is_null()
            && ev["sessions"][0]["activity"]["turn_in_flight"] == false
            && ev["sessions"][0]["activity"]["unread_completion"] == true
    })
    .await;
    assert_eq!(completed_sessions["sessions"][0]["session_key"], "local:0sima");
    assert_eq!(completed_sessions["sessions"][1]["session_key"], "local:0simb");

    // Emit a failed turn in A while unattended -> discreet_error appears without moving rows.
    ctl_a.run_scripted_turn(
        ScriptedTurn::default()
            .with_prose("Boom")
            .with_outcome("failed"),
    );
    let errored_sessions = recv_until(&mut rx, |ev| {
        ev["type"] == "sessions_updated"
            && ev["sessions"][0]["activity"]["discreet_error"]
                .as_str()
                .is_some_and(|s| s.to_ascii_lowercase().contains("failed"))
    })
    .await;
    assert_eq!(errored_sessions["sessions"][0]["session_key"], "local:0sima");
    assert_eq!(errored_sessions["sessions"][1]["session_key"], "local:0simb");

    // Subsequent clean completion in A clears discreet_error.
    ctl_a.run_scripted_turn(ScriptedTurn::default().with_prose("Recovered"));
    let cleared_error_sessions = recv_until(&mut rx, |ev| {
        ev["type"] == "sessions_updated"
            && ev["sessions"][0]["activity"]["discreet_error"].is_null()
    })
    .await;
    assert_eq!(cleared_error_sessions["sessions"][0]["session_key"], "local:0sima");

    // Subscribing to A does not unconditionally clear unread_completion; explicit set_session_unread does.
    expect_ok(&core.rpc(json!({ "type": "subscribe_session", "session_key": "local:0sima" })).await);
    let boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    assert_eq!(boot["sessions"][0]["activity"]["unread_completion"], true);

    expect_ok(&core.rpc(json!({ "type": "set_session_unread", "session_key": "local:0sima", "unread": false })).await);
    let boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    assert_eq!(boot["sessions"][0]["activity"]["unread_completion"], false);

    // User can explicitly mark a session back as unread and clear it again.
    expect_ok(&core.rpc(json!({ "type": "set_session_unread", "session_key": "local:0sima", "unread": true })).await);
    let boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    assert_eq!(boot["sessions"][0]["activity"]["unread_completion"], true);

    expect_ok(&core.rpc(json!({ "type": "set_session_unread", "session_key": "local:0sima", "unread": false })).await);
    let boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    assert_eq!(boot["sessions"][0]["activity"]["unread_completion"], false);

    drop(core);
    sim_a.shutdown().await;
    sim_b.shutdown().await;
}

#[tokio::test]
async fn durable_archive_membership_across_restart_historical_search_and_external_relaunch() {
    let temp = TempDir::new("durable-membership");
    let state_dir = temp.path().join("state");
    let data_dir = temp.path().join("data");
    let project_dir = temp.path().join("project");
    let sessions_v1 = data_dir.join("sessions-v1");
    std::fs::create_dir_all(&project_dir).expect("project dir");
    std::fs::create_dir_all(&sessions_v1).expect("sessions dir");

    // Populate 30 historical stopped session directories on disk.
    for idx in 0..30 {
        let id = format!("00hist-{idx:03}");
        let dir = sessions_v1.join(&id);
        std::fs::create_dir_all(&dir).expect("hist dir");
        std::fs::write(
            dir.join("session.json"),
            serde_json::to_vec(&json!({
                "version": 2,
                "session_id": id,
                "project_path": project_dir.to_string_lossy(),
                "created_at": "2026-12-10T10:00:00Z",
                "last_activity_at": "2026-12-10T10:00:00Z",
                "inferred_title": format!("Historical {idx}"),
            }))
            .expect("hist json"),
        )
        .expect("write hist");
    }

    let handle = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0simpersist")
            .with_project_path(project_dir.to_string_lossy())
            .with_title("Persistent working session"),
    )
    .await
    .expect("start simulator");
    handle
        .write_session_files(&sessions_v1)
        .expect("write session files");

    // 1. Fresh Core admits only the live session (not the 30 historical dirs), while keeping history searchable.
    let core = Core::with_options(core_options(&state_dir, &data_dir))
        .await
        .expect("core 1");
    let boot1 = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    let sessions1 = boot1["sessions"].as_array().expect("sessions");
    assert_eq!(sessions1.len(), 1);
    assert_eq!(sessions1[0]["session_key"], "local:0simpersist");

    let hist_all = expect_ok(
        &core
            .rpc(json!({ "type": "list_historical_sessions", "limit": 100 }))
            .await,
    )
    .clone();
    assert_eq!(hist_all["entries"].as_array().expect("entries").len(), 31);

    // 2. Archive the live session cleanly.
    let archived = expect_ok(
        &core
            .rpc(json!({
                "type": "archive_session",
                "session_key": "local:0simpersist",
                "confirmed_active_work": true
            }))
            .await,
    )
    .clone();
    assert_eq!(archived["accepted"], true);
    assert_eq!(archived["archived"]["stop_outcome"], "stopping");
    assert!(archived["sessions"].as_array().expect("sessions").is_empty());
    wait_until_async(Duration::from_secs(5), || async {
        let boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
        boot["archived_recent"][0]["stop_outcome"] == "stopped"
    })
    .await;
    drop(core);
    handle.shutdown().await;

    // 3. Reopen Core with the same state_dir & data_dir: archived session stays out of sidebar, Undo is empty, history still finds it.
    let core2 = Core::with_options(core_options(&state_dir, &data_dir))
        .await
        .expect("core 2");
    let boot2 = expect_ok(&core2.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    assert!(
        boot2["sessions"].as_array().expect("sessions").is_empty(),
        "archived session must not reappear on restart"
    );
    assert!(boot2["archived_recent"]
        .as_array()
        .expect("archived_recent")
        .is_empty());
    let hist_search = expect_ok(
        &core2
            .rpc(json!({
                "type": "list_historical_sessions",
                "query": "Persistent working"
            }))
            .await,
    )
    .clone();
    assert_eq!(
        hist_search["entries"][0]["session_id"],
        "0simpersist"
    );
    drop(core2);

    // 4. External daemon relaunch (`polytoken continue 0simpersist` in a terminal) writes a fresh live record.json -> re-admitted!
    let relaunched = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0simpersist")
            .with_project_path(project_dir.to_string_lossy())
            .with_title("Persistent working session"),
    )
    .await
    .expect("relaunched sim");
    relaunched
        .write_session_files(&sessions_v1)
        .expect("write relaunched files");

    let core3 = Core::with_options(core_options(&state_dir, &data_dir))
        .await
        .expect("core 3");
    let boot3 = expect_ok(&core3.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    let sessions3 = boot3["sessions"].as_array().expect("sessions");
    assert_eq!(sessions3.len(), 1);
    assert_eq!(sessions3[0]["session_key"], "local:0simpersist");
    assert_eq!(sessions3[0]["lifecycle"], "live");

    drop(core3);
    relaunched.shutdown().await;
}

#[tokio::test]
async fn req001_concurrent_poll_archive_race_same_core_relaunch_undo_and_dirty_store_recovery() {
    let temp = TempDir::new("req001-races");
    let state_dir = temp.path().join("state");
    let data_dir = temp.path().join("data");
    let project_dir = temp.path().join("project");
    let sessions_v1 = data_dir.join("sessions-v1");
    std::fs::create_dir_all(&project_dir).expect("project dir");
    std::fs::create_dir_all(&sessions_v1).expect("sessions dir");

    let sim_a = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0racea")
            .with_project_path(project_dir.to_string_lossy())
            .with_title("Race A"),
    )
    .await
    .expect("sim A");
    let sim_b = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0raceb")
            .with_project_path(project_dir.to_string_lossy())
            .with_title("Race B"),
    )
    .await
    .expect("sim B");
    sim_a.write_session_files(&sessions_v1).expect("files A");
    sim_b.write_session_files(&sessions_v1).expect("files B");

    let core = std::sync::Arc::new(
        Core::with_options(core_options(&state_dir, &data_dir))
            .await
            .expect("core"),
    );

    // 1. Pause/delay B's summary poll (650ms), trigger refresh, archive A while B's poll is in flight,
    // wait for B's poll to complete, reopen Core, and verify A stays archived!
    sim_b.controller().set_sync_summary_delay_ms(650);
    let core_refresh = core.clone();
    let refresh_task = tokio::spawn(async move {
        core_refresh.rpc(json!({ "type": "get_bootstrap" })).await
    });
    tokio::time::sleep(Duration::from_millis(120)).await;

    let archived_a = expect_ok(
        &core
            .rpc(json!({
                "type": "archive_session",
                "session_key": "local:0racea",
                "confirmed_active_work": true
            }))
            .await,
    )
    .clone();
    assert_eq!(archived_a["accepted"], true);
    let stale_undo_token = archived_a["archived"]["undo_token"]
        .as_str()
        .expect("undo token")
        .to_string();
    let _ = refresh_task.await.expect("refresh join");
    sim_b.controller().set_sync_summary_delay_ms(0);
    wait_until_async(Duration::from_secs(5), || async {
        let boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
        boot["archived_recent"][0]["stop_outcome"] == "stopped"
    })
    .await;
    sim_a.shutdown().await;

    // Verify reopening a separate Core observer right now sees ONLY B (A stayed archived!).
    {
        let verify_core = Core::with_options(core_options(&state_dir, &data_dir))
            .await
            .expect("verify core");
        let boot = expect_ok(&verify_core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
        let keys: Vec<&str> = boot["sessions"]
            .as_array()
            .expect("sessions")
            .iter()
            .filter_map(|s| s["session_key"].as_str())
            .collect();
        assert_eq!(keys, vec!["local:0raceb"]);
    }

    // 2. External relaunch of A inside the SAME original `core` -> two refreshes -> old Undo token is rejected!
    let sim_a_relaunch = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0racea")
            .with_project_path(project_dir.to_string_lossy())
            .with_title("Race A Relaunched"),
    )
    .await
    .expect("relaunched A");
    sim_a_relaunch
        .write_session_files(&sessions_v1)
        .expect("write relaunched A");

    let boot_r1 = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    assert!(boot_r1["sessions"]
        .as_array()
        .expect("sessions")
        .iter()
        .any(|s| s["session_key"] == "local:0racea" && s["lifecycle"] == "live"));
    assert!(boot_r1["archived_recent"]
        .as_array()
        .expect("archived_recent")
        .is_empty());

    let boot_r2 = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    assert!(boot_r2["sessions"]
        .as_array()
        .expect("sessions")
        .iter()
        .any(|s| s["session_key"] == "local:0racea" && s["lifecycle"] == "live"));

    let stale_undo = core
        .rpc(json!({
            "type": "undo_archive_session",
            "undo_token": stale_undo_token
        }))
        .await;
    let undo_err = expect_err(&stale_undo);
    assert_eq!(undo_err["code"], "unknown_archive_token");

    // 3. Async archive commits in memory even while the state dir is read-only; the dirty
    // membership store flushes once writable again.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&state_dir, std::fs::Permissions::from_mode(0o500))
            .expect("chmod read-only state_dir");
        let accepted = expect_ok(
            &core
                .rpc(json!({
                    "type": "archive_session",
                    "session_key": "local:0raceb",
                    "confirmed_active_work": true
                }))
                .await,
        )
        .clone();
        assert_eq!(accepted["archived"]["stop_outcome"], "stopping");
        wait_until_async(Duration::from_secs(5), || async {
            let boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
            boot["archived_recent"][0]["stop_outcome"] == "stopped"
        })
        .await;

        // Restore write permissions and trigger a refresh -> dirty store flushes automatically!
        std::fs::set_permissions(&state_dir, std::fs::Permissions::from_mode(0o700))
            .expect("restore writable state_dir");
        expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await);
        assert!(membership_snapshot(&state_dir)["archived"]
            .get("local:0raceb")
            .is_some());
    }
    sim_b.shutdown().await;
    drop(core);

    let reboot = Core::with_options(core_options(&state_dir, &data_dir))
        .await
        .expect("reboot core");
    let boot_final = expect_ok(&reboot.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    let final_keys: Vec<&str> = boot_final["sessions"]
        .as_array()
        .expect("sessions")
        .iter()
        .filter_map(|s| s["session_key"].as_str())
        .collect();
    assert_eq!(final_keys, vec!["local:0racea"]);

    drop(reboot);
    sim_a_relaunch.shutdown().await;
}

#[tokio::test]
async fn req002_interleaved_summary_fingerprint_slow_ssh_local_cadence_and_dev_script_port_guard() {
    let temp = TempDir::new("req002");
    let state_dir = temp.path().join("state");
    let data_dir = temp.path().join("data");
    let project_dir = temp.path().join("project");
    let sessions_v1 = data_dir.join("sessions-v1");
    std::fs::create_dir_all(&project_dir).expect("project dir");
    std::fs::create_dir_all(&sessions_v1).expect("sessions dir");

    let sim = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0fp")
            .with_project_path(project_dir.to_string_lossy())
            .with_title("Fingerprint session"),
    )
    .await
    .expect("sim");
    sim.write_session_files(&sessions_v1).expect("files");
    let ctl = sim.controller();

    // Configure a slow/unavailable SSH remote taking 3.5s per discovery command.
    let mock_ssh = std::sync::Arc::new(pt_fleet::MockSshRunner::new());
    mock_ssh.fail_next_commands("slowremote", 1000);
    mock_ssh.set_command_delay_ms("slowremote", 3500);

    let core = Core::with_ssh_runner(core_options(&state_dir, &data_dir), mock_ssh)
        .await
        .expect("core");
    expect_ok(
        &core
            .rpc(json!({
                "type": "configure_ssh_hosts",
                "hosts": [{ "alias": "slowremote" }]
            }))
            .await,
    );
    let mut rx = core.subscribe();

    // 1. Controlled interleaving: delay /state by 350ms, start a turn so /sync/summary changes and
    // triggers a detail read, then register a question 120ms later (AFTER pre-/sync/summary completed)
    // with NO further daemon mutations. Attention must still surface on the next 1s local tick!
    ctl.set_state_delay_ms(350);
    ctl.run_scripted_turn(ScriptedTurn::default().with_prose("Step 1").leave_open());
    tokio::time::sleep(Duration::from_millis(1120)).await;
    let q1 = ctl.register_interrogative(pt_sim::ScriptedInterrogative::ask_user_question("Interleaved?"));
    ctl.set_state_delay_ms(0);

    let start_wait = tokio::time::Instant::now();
    let seen_q1 = recv_until(&mut rx, |ev| {
        ev["type"] == "sessions_updated"
            && ev["sessions"][0]["activity"]["waiting_interrogative"]["summary"] == "Interleaved?"
    })
    .await;
    assert_eq!(seen_q1["sessions"][0]["session_key"], "local:0fp");
    assert!(
        start_wait.elapsed() < Duration::from_millis(2600),
        "local 1s tick must not wait on 3.5s slow SSH remote: {:?}",
        start_wait.elapsed()
    );

    // 2. Second local tick while 3.5s slowremote is still timing out.
    let _ = ctl.withdraw_interrogative(&q1, "done");
    ctl.run_scripted_turn(ScriptedTurn::default().with_prose("Step 2 done"));
    let start_wait2 = tokio::time::Instant::now();
    let seen_done = recv_until(&mut rx, |ev| {
        ev["type"] == "sessions_updated"
            && ev["sessions"][0]["activity"]["waiting_interrogative"].is_null()
            && ev["sessions"][0]["activity"]["unread_completion"] == true
    })
    .await;
    assert_eq!(seen_done["sessions"][0]["session_key"], "local:0fp");
    assert!(
        start_wait2.elapsed() < Duration::from_millis(2600),
        "second local tick must also complete promptly without SSH delay: {:?}",
        start_wait2.elapsed()
    );

    // 3. dev-macos-app.sh invoked from outside the repo refuses an occupied 127.0.0.1:5173 port.
    if let Ok(_occupied) = std::net::TcpListener::bind("127.0.0.1:5173") {
        let script = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .and_then(Path::parent)
            .expect("repo root")
            .join("scripts/dev-macos-app.sh");
        let output = tokio::process::Command::new("bash")
            .arg(&script)
            .current_dir(temp.path())
            .output()
            .await
            .expect("run dev-macos-app.sh");
        assert!(
            !output.status.success(),
            "dev-macos-app.sh must refuse an already-occupied port 5173"
        );
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("5173 is already in use"));
    }

    drop(core);
    sim.shutdown().await;
}

#[tokio::test]
async fn req006_cross_client_targeted_cancel_turn_fails_closed_leaving_newer_tui_turn_running() {
    let temp = TempDir::new("req006_cancel");
    let state_dir = temp.path().join("state");
    let data_dir = temp.path().join("data");
    let project_dir = temp.path().join("project");
    let sessions_v1 = data_dir.join("sessions-v1");
    std::fs::create_dir_all(&project_dir).expect("project dir");
    std::fs::create_dir_all(&sessions_v1).expect("sessions dir");

    let sim = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0coex")
            .with_project_path(project_dir.to_string_lossy())
            .with_title("Coexistence session"),
    )
    .await
    .expect("sim");
    sim.write_session_files(&sessions_v1).expect("files");
    let ctl = sim.controller();

    // Start Turn A before GUI subscribes so snapshot immediately carries Turn A's generation + prompt_id.
    ctl.run_scripted_turn(
        ScriptedTurn::default()
            .with_user_prompt("Turn A from GUI")
            .with_prose("Working on A...")
            .without_turn_outcome()
            .leave_open(),
    );

    let core = Core::with_options(core_options(&state_dir, &data_dir))
        .await
        .expect("core");
    let _ = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await);
    let snap = expect_ok(
        &core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": "local:0coex"
            }))
            .await,
    )
    .clone();

    let turn_a = snap["transcript"]
        .as_array()
        .expect("transcript")
        .iter()
        .find(|item| item["kind"] == "turn" && item["completion"]["state"] == "in_progress")
        .expect("in-progress Turn A");
    let gen_a = turn_a["generation"].as_u64().expect("Turn A generation");
    let prompt_a = turn_a["prompt_id"]
        .as_str()
        .expect("Turn A prompt_id")
        .to_string();

    // 1. Untargeted cancel_turn MUST fail closed rather than re-querying /sync.
    let untargeted = core
        .rpc(json!({
            "type": "cancel_turn",
            "session_key": "local:0coex"
        }))
        .await;
    assert_eq!(expect_err(&untargeted)["code"], "missing_cancel_target");

    // 2. Concurrent TUI client finishes/cancels Turn A and immediately starts Turn B.
    let tui_client = pt_client::DaemonClient::new(
        sim.base_url(),
        pt_client::ZeroizingToken::new(sim.token()),
    );
    tui_client
        .cancel_turn(Some(gen_a), Some(&prompt_a))
        .await
        .expect("TUI cancels Turn A");
    ctl.run_scripted_turn(
        ScriptedTurn::default()
            .with_user_prompt("Turn B from TUI")
            .with_prose("TUI working on B...")
            .without_turn_outcome()
            .leave_open(),
    );
    let sync_b = tui_client.get_sync().await.expect("sync B").value;
    let turn_b_state = sync_b.turn.expect("Turn B active in daemon");
    assert_ne!(turn_b_state.generation, gen_a);
    let prompt_b = turn_b_state.prompt_id.clone().expect("Turn B prompt_id");
    assert_ne!(prompt_b, prompt_a);

    // 3. Delayed GUI Escape targeting Turn A MUST be rejected (409 conflict) and leave Turn B untouched!
    let delayed_escape = core
        .rpc(json!({
            "type": "cancel_turn",
            "session_key": "local:0coex",
            "generation": gen_a,
            "prompt_id": prompt_a
        }))
        .await;
    let err = expect_err(&delayed_escape);
    assert_eq!(err["http_status"], 409);

    let sync_after = tui_client.get_sync().await.expect("sync after").value;
    let still_b = sync_after
        .turn
        .expect("Turn B must still be running untouched");
    assert_eq!(still_b.generation, turn_b_state.generation);
    assert_eq!(still_b.prompt_id.as_deref(), Some(prompt_b.as_str()));

    // 4. Targeted cancel for Turn B succeeds cleanly.
    expect_ok(
        &core
            .rpc(json!({
                "type": "cancel_turn",
                "session_key": "local:0coex",
                "generation": turn_b_state.generation,
                "prompt_id": prompt_b
            }))
            .await,
    );
    assert!(tui_client
        .get_sync()
        .await
        .expect("sync final")
        .value
        .turn
        .is_none());

    // 5. External URL validation rejects non-http(s) schemes and passes exact validated URL (including ?query and #fragment) to opener!
    let bad_scheme = core
        .rpc(json!({
            "type": "open_external_url",
            "url": "file:///etc/passwd"
        }))
        .await;
    assert_eq!(expect_err(&bad_scheme)["code"], "invalid_url");

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let out_file = temp.path().join("opened_url.txt");
        let opener_script = temp.path().join("mock-opener.sh");
        std::fs::write(
            &opener_script,
            format!("#!/bin/sh\nprintf '%s' \"$1\" > \"{}\"\n", out_file.display()),
        )
        .expect("write mock opener");
        std::fs::set_permissions(&opener_script, std::fs::Permissions::from_mode(0o755))
            .expect("chmod mock opener");
        core.set_external_url_opener(opener_script);
        let full_url = "https://docs.polytoken.dev/reference/client-protocol/?tab=wire#L42";
        expect_ok(
            &core
                .rpc(json!({
                    "type": "open_external_url",
                    "url": full_url
                }))
                .await,
        );
        let recorded = std::fs::read_to_string(&out_file).expect("read recorded url");
        assert_eq!(recorded, full_url);
    }

    drop(core);
    sim.shutdown().await;
}

#[tokio::test]
async fn req009_project_discovery_dedup_roots_folder_picker_and_inaccessible_project() {
    let temp = TempDir::new("req009_projects");
    let state_dir = temp.path().join("state");
    let data_dir = temp.path().join("data");
    let src_root = temp.path().join("src_root");
    let alpha_repo = src_root.join("alpha-repo");
    let zeta_repo = src_root.join("zeta-repo");
    let hidden_repo = src_root.join(".hidden-repo");
    let nested_sub = alpha_repo.join("nested-subpkg");
    let scratch_dir = src_root.join(".gemini/antigravity/scratch");

    std::fs::create_dir_all(alpha_repo.join("src")).expect("alpha src");
    std::fs::write(alpha_repo.join("src/main.rs"), "fn main() {}\n").expect("write main.rs");
    std::fs::create_dir_all(&zeta_repo).expect("zeta");
    std::fs::create_dir_all(&hidden_repo).expect("hidden");
    std::fs::create_dir_all(&nested_sub).expect("nested");
    std::fs::create_dir_all(&scratch_dir).expect("scratch");

    let alpha_canon = std::fs::canonicalize(&alpha_repo).expect("canon alpha");
    #[cfg(unix)]
    let alpha_link = {
        let link = temp.path().join("alpha-symlink");
        std::os::unix::fs::symlink(&alpha_repo, &link).expect("symlink alpha");
        link
    };
    #[cfg(not(unix))]
    let alpha_link = alpha_repo.clone();

    let core = Core::with_options(core_options(&state_dir, &data_dir))
        .await
        .expect("core");

    // Save configurable project_roots + recent_projects (symlinked local path + same canonical path on ssh:devbox + Scratch).
    expect_ok(
        &core
            .rpc(json!({
                "type": "save_preferences",
                "preferences": {
                    "project_roots": [src_root.to_string_lossy()],
                    "recent_projects": [
                        {
                            "host_id": "local",
                            "project_path": alpha_link.to_string_lossy(),
                            "project_name": "alpha-symlink",
                            "last_used_at_ms": 5000
                        },
                        {
                            "host_id": "ssh:devbox",
                            "project_path": alpha_canon.to_string_lossy(),
                            "project_name": "alpha-repo",
                            "last_used_at_ms": 4000
                        },
                        {
                            "host_id": "local",
                            "project_path": scratch_dir.to_string_lossy(),
                            "project_name": "scratch",
                            "last_used_at_ms": 9000
                        }
                    ]
                }
            }))
            .await,
    );

    let listed = expect_ok(&core.rpc(json!({ "type": "list_projects" })).await).clone();
    let projects = listed["projects"].as_array().expect("projects array");

    // 1. Symlinked local alpha-link and discovered alpha-repo deduplicate to ONE local entry,
    //    while ssh:devbox at the exact same path stays a DISTINCT entry!
    // 2. Recents come ahead of untouched shallow-discovered zeta-repo.
    // 3. .hidden-repo, scratch, and nested-subpkg (no recursive indexing!) are excluded.
    let pairs: Vec<(String, String, String)> = projects
        .iter()
        .map(|p| {
            (
                p["host_id"].as_str().unwrap_or_default().to_string(),
                p["project_name"].as_str().unwrap_or_default().to_string(),
                p["source"].as_str().unwrap_or_default().to_string(),
            )
        })
        .collect();
    assert_eq!(
        pairs,
        vec![
            ("local".to_string(), "alpha-repo".to_string(), "recent".to_string()),
            ("ssh:devbox".to_string(), "alpha-repo".to_string(), "recent".to_string()),
            ("local".to_string(), "zeta-repo".to_string(), "discovered".to_string()),
        ]
    );
    assert_eq!(projects[1]["remote_host_label"], "devbox");

    // 4. search_project_files works locally before any daemon exists.
    let searched = expect_ok(
        &core
            .rpc(json!({
                "type": "search_project_files",
                "host_id": "local",
                "project_path": alpha_repo.to_string_lossy(),
                "query": "main",
                "limit": 8
            }))
            .await,
    )
    .clone();
    assert_eq!(searched["entries"][0]["path"], "src/main.rs");

    // 5. pick_project_folder uses native/custom picker and handles cancel (exit 1 -> null).
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let pick_ok = temp.path().join("pick-ok.sh");
        std::fs::write(
            &pick_ok,
            format!("#!/bin/sh\nprintf '%s/\n' \"{}\"\n", zeta_repo.display()),
        )
        .expect("write pick_ok");
        std::fs::set_permissions(&pick_ok, std::fs::Permissions::from_mode(0o755))
            .expect("chmod pick_ok");
        core.set_folder_picker_script(pick_ok);
        let picked = expect_ok(&core.rpc(json!({ "type": "pick_project_folder" })).await).clone();
        assert_eq!(
            picked["path"].as_str(),
            Some(zeta_repo.to_string_lossy().as_ref())
        );

        let pick_cancel = temp.path().join("pick-cancel.sh");
        std::fs::write(&pick_cancel, "#!/bin/sh\nexit 1\n").expect("write pick_cancel");
        std::fs::set_permissions(&pick_cancel, std::fs::Permissions::from_mode(0o755))
            .expect("chmod pick_cancel");
        core.set_folder_picker_script(pick_cancel);
        let cancelled =
            expect_ok(&core.rpc(json!({ "type": "pick_project_folder" })).await).clone();
        assert!(cancelled["path"].is_null());
    }

    // 6. create_session on an inaccessible/missing local directory fails immediately with inaccessible_project.
    let missing_dir = temp.path().join("does-not-exist");
    let bad_create = core
        .rpc(json!({
            "type": "create_session",
            "host_id": "local",
            "project_path": missing_dir.to_string_lossy()
        }))
        .await;
    assert_eq!(expect_err(&bad_create)["code"], "inaccessible_project");

    // 7. check_local_path and reveal_in_finder verify local accessibility and invoke Finder opener with canonical path.
    let ok_check = expect_ok(
        &core
            .rpc(json!({
                "type": "check_local_path",
                "path": alpha_link.to_string_lossy()
            }))
            .await,
    )
    .clone();
    assert_eq!(ok_check["exists"], true);
    assert_eq!(ok_check["is_dir"], true);
    assert_eq!(
        ok_check["canonical_path"].as_str(),
        Some(alpha_canon.to_string_lossy().as_ref())
    );

    let missing_check = expect_ok(
        &core
            .rpc(json!({
                "type": "check_local_path",
                "path": missing_dir.to_string_lossy()
            }))
            .await,
    )
    .clone();
    assert_eq!(missing_check["exists"], false);
    assert_eq!(missing_check["is_dir"], false);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let revealed_out = temp.path().join("revealed.txt");
        let finder_script = temp.path().join("mock-finder.sh");
        std::fs::write(
            &finder_script,
            format!(
                "#!/bin/sh\nprintf '%s' \"$1\" > \"{}\"\n",
                revealed_out.display()
            ),
        )
        .expect("write mock finder");
        std::fs::set_permissions(&finder_script, std::fs::Permissions::from_mode(0o755))
            .expect("chmod mock finder");
        core.set_finder_opener(finder_script);

        expect_ok(
            &core
                .rpc(json!({
                    "type": "reveal_in_finder",
                    "path": alpha_link.to_string_lossy()
                }))
                .await,
        );
        assert_eq!(
            std::fs::read_to_string(&revealed_out).expect("read revealed"),
            alpha_canon.to_string_lossy().as_ref()
        );

        let missing_reveal = core
            .rpc(json!({
                "type": "reveal_in_finder",
                "path": missing_dir.to_string_lossy()
            }))
            .await;
        assert_eq!(expect_err(&missing_reveal)["code"], "inaccessible_project");
    }
}

#[tokio::test]
async fn req012_targeted_dequeue_rejects_stale_id_or_revision_and_returns_full_payload_with_images() {
    let temp = TempDir::new("req012-queue");
    let state_dir = temp.path().join("state");
    let data_dir = temp.path().join("data");
    let project_dir = temp.path().join("project");
    std::fs::create_dir_all(&project_dir).expect("project dir");
    let sessions_v1 = data_dir.join("sessions-v1");
    std::fs::create_dir_all(&sessions_v1).expect("sessions dir");

    let handle = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0simqueue12")
            .with_project_path(project_dir.to_string_lossy())
            .with_title("Queue Target Test"),
    )
    .await
    .expect("start simulator");
    handle
        .write_session_files(&sessions_v1)
        .expect("write session files");

    let core = Core::with_options(core_options(&state_dir, &data_dir))
        .await
        .expect("create core");
    let _boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    let mut events = core.subscribe();
    let _view = expect_ok(
        &core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": "local:0simqueue12"
            }))
            .await,
    )
    .clone();

    // Start an open turn so subsequent prompts are queued.
    handle.controller().enqueue_scripted_turn(
        ScriptedTurn::default()
            .with_user_prompt("Initial long turn")
            .with_prose_chunks(vec!["Working...".to_string()])
            .with_prose("Working...")
            .leave_open(),
    );
    let first = expect_ok(
        &core
            .rpc(json!({
                "type": "send_prompt",
                "session_key": "local:0simqueue12",
                "client_draft_id": "draft-start",
                "text": "Initial long turn",
                "images": []
            }))
            .await,
    )
    .clone();
    assert_eq!(first["disposition"], "accepted");

    let long_a = format!(
        "Shared prefix for queued task {} — full body A with details.",
        "padding ".repeat(20)
    );
    let img_a = json!({ "media_type": "image/png", "data_base64": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" });
    let ack_a = expect_ok(
        &core
            .rpc(json!({
                "type": "send_prompt",
                "session_key": "local:0simqueue12",
                "client_draft_id": "draft-a",
                "text": long_a,
                "images": [img_a]
            }))
            .await,
    )
    .clone();
    assert_eq!(ack_a["disposition"], "queued");
    let item_a_id = ack_a["queue_item_id"]
        .as_str()
        .expect("queue_item_id for A")
        .to_string();

    let delta_a = recv_until(&mut events, |ev| {
        ev["type"] == "session_queue_updated"
            && ev["queued_inputs"]
                .as_array()
                .map(|arr| {
                    arr.len() == 1
                        && arr[0]["id"] == item_a_id
                        && arr[0]["queue_revision"]
                            .as_u64()
                            .map(|r| r > 0)
                            .unwrap_or(false)
                })
                .unwrap_or(false)
    })
    .await;
    let queued_a = delta_a["queued_inputs"].as_array().expect("queued_inputs");
    assert_eq!(queued_a.len(), 1);
    assert_eq!(queued_a[0]["id"], item_a_id);
    assert_eq!(queued_a[0]["image_count"], 1);
    let rev_a = queued_a[0]["queue_revision"]
        .as_u64()
        .expect("queue_revision for A");

    // 1. Missing revision or empty target ID must be rejected without dequeuing.
    let err_missing_rev = core
        .rpc(json!({
            "type": "dequeue_newest_prompt",
            "session_key": "local:0simqueue12",
            "expected_item_id": item_a_id
        }))
        .await;
    assert_eq!(expect_err(&err_missing_rev)["code"], "missing_queue_revision");

    let err_missing_id = core
        .rpc(json!({
            "type": "dequeue_newest_prompt",
            "session_key": "local:0simqueue12",
            "expected_item_id": "   ",
            "expected_queue_revision": rev_a
        }))
        .await;
    assert_eq!(expect_err(&err_missing_id)["code"], "missing_dequeue_target");

    // 2. Another client queues item B with the same prefix after GUI displayed A.
    let long_b = format!(
        "Shared prefix for queued task {} — full body B from other client.",
        "padding ".repeat(20)
    );
    let ack_b = expect_ok(
        &core
            .rpc(json!({
                "type": "send_prompt",
                "session_key": "local:0simqueue12",
                "client_draft_id": "draft-b",
                "text": long_b,
                "images": []
            }))
            .await,
    )
    .clone();
    assert_eq!(ack_b["disposition"], "queued");
    let item_b_id = ack_b["queue_item_id"]
        .as_str()
        .expect("queue_item_id for B")
        .to_string();

    // Stale action targeting A (old ID + old revision) must fail closed, leaving BOTH A and B queued!
    let err_stale_target = core
        .rpc(json!({
            "type": "dequeue_newest_prompt",
            "session_key": "local:0simqueue12",
            "expected_item_id": item_a_id,
            "expected_queue_revision": rev_a
        }))
        .await;
    assert_eq!(expect_err(&err_stale_target)["code"], "queue_target_mismatch");

    // Stale revision targeting B with rev_a must also fail closed!
    let err_stale_rev = core
        .rpc(json!({
            "type": "dequeue_newest_prompt",
            "session_key": "local:0simqueue12",
            "expected_item_id": item_b_id,
            "expected_queue_revision": rev_a
        }))
        .await;
    assert_eq!(expect_err(&err_stale_rev)["code"], "queue_revision_conflict");

    // Both A and B must still be present in the queue!
    let delta_ab = recv_until(&mut events, |ev| {
        ev["type"] == "session_queue_updated"
            && ev["queued_inputs"]
                .as_array()
                .map(|arr| {
                    arr.len() == 2
                        && arr[1]["id"] == item_b_id
                        && arr[1]["queue_revision"]
                            .as_u64()
                            .map(|r| r > rev_a)
                            .unwrap_or(false)
                })
                .unwrap_or(false)
    })
    .await;
    let queued_ab = delta_ab["queued_inputs"].as_array().expect("queued_inputs");
    assert_eq!(queued_ab.len(), 2);
    let rev_b = queued_ab[1]["queue_revision"]
        .as_u64()
        .expect("queue_revision for B");
    assert!(rev_b > rev_a);

    // 3. Valid targeted dequeue of B succeeds and returns full content B.
    let deq_b = expect_ok(
        &core
            .rpc(json!({
                "type": "dequeue_newest_prompt",
                "session_key": "local:0simqueue12",
                "expected_item_id": item_b_id,
                "expected_queue_revision": rev_b
            }))
            .await,
    )
    .clone();
    assert_eq!(deq_b["applied"], true);
    assert_eq!(deq_b["dequeued_item"]["id"], item_b_id);
    assert_eq!(deq_b["dequeued_item"]["content"], long_b);

    // 4. Valid targeted dequeue of A with updated revision returns full content A AND its image!
    let delta_after_b = recv_until(&mut events, |ev| {
        ev["type"] == "session_queue_updated"
            && ev["queued_inputs"]
                .as_array()
                .map(|arr| {
                    arr.len() == 1
                        && arr[0]["id"] == item_a_id
                        && arr[0]["queue_revision"]
                            .as_u64()
                            .map(|r| r > rev_b)
                            .unwrap_or(false)
                })
                .unwrap_or(false)
    })
    .await;
    let rev_a_after = delta_after_b["queued_inputs"][0]["queue_revision"]
        .as_u64()
        .expect("updated revision");
    let deq_a = expect_ok(
        &core
            .rpc(json!({
                "type": "dequeue_newest_prompt",
                "session_key": "local:0simqueue12",
                "expected_item_id": item_a_id,
                "expected_queue_revision": rev_a_after
            }))
            .await,
    )
    .clone();
    assert_eq!(deq_a["applied"], true);
    assert_eq!(deq_a["dequeued_item"]["id"], item_a_id);
    assert_eq!(deq_a["dequeued_item"]["content"], long_a);
    assert_eq!(
        deq_a["dequeued_item"]["images"][0]["media_type"],
        "image/png"
    );
}

#[tokio::test]
async fn polytoken_user_yaml_theme_and_config_variant_load_in_bootstrap() {
    let temp = TempDir::new("user-theme");
    let state_dir = temp.path().join("state");
    let data_dir = temp.path().join("data");
    let config_dir = temp.path().join("config");
    let themes_dir = config_dir.join("themes");
    std::fs::create_dir_all(&data_dir).expect("data dir");
    std::fs::create_dir_all(&themes_dir).expect("themes dir");

    std::fs::write(
        config_dir.join("config.yaml"),
        "tui:\n  theme-file: quiet-alloy\n  theme: light\n",
    )
    .expect("write config.yaml");
    std::fs::write(
        themes_dir.join("quiet-alloy.yaml"),
        r##"
version: 1
title: Quiet Alloy
palette:
  dark:
    bg: { rgb: "#202022" }
    fg: { rgb: "#efede9" }
    accent: { rgb: "#e5c486" }
  light:
    bg: { rgb: "#fcfaf5" }
    fg: { rgb: "#302f2a" }
    accent: { rgb: "#a0442a" }
dark:
  app_background: { bg: { $ref: "#/palette/dark/bg" } }
  body: { fg: { $ref: "#/palette/dark/fg" } }
  accent: { fg: { $ref: "#/palette/dark/accent" } }
light:
  app_background: { bg: { $ref: "#/palette/light/bg" } }
  body: { fg: { $ref: "#/palette/light/fg" } }
  accent: { fg: { $ref: "#/palette/light/accent" } }
"##,
    )
    .expect("write quiet-alloy.yaml");

    let core = Core::with_options(core_options(&state_dir, &data_dir))
        .await
        .expect("create core");
    let boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    assert_eq!(boot["configured_theme_id"], "quiet-alloy");
    assert_eq!(boot["configured_theme_variant"], "light");
    let themes = boot["themes"].as_array().expect("themes");
    let qa = themes
        .iter()
        .find(|t| t["id"] == "quiet-alloy")
        .expect("quiet-alloy discovered");
    assert_eq!(qa["title"], "Quiet Alloy");
    assert_eq!(qa["source"], "polytoken_user");
    assert_eq!(qa["dark_tokens"]["bg"], "#202022");
    assert_eq!(qa["light_tokens"]["bg"], "#fcfaf5");
    assert_eq!(qa["light_tokens"]["accent"], "#a0442a");
}

#[tokio::test]
async fn fs_rpcs_work_without_daemon_enforce_cas_and_reject_ssh() {
    let temp = TempDir::new("fs-rpcs");
    let (state_dir, data_dir, repo) = (
        temp.path().join("state"),
        temp.path().join("data"),
        temp.path().join("repo"),
    );
    std::fs::create_dir_all(repo.join("src")).expect("create repo");
    std::fs::write(repo.join(".gitignore"), "ignored.log\n.workspaces/\n").expect("gitignore");
    std::fs::write(repo.join("src/app.rs"), "fn app() {}\n").expect("app.rs");
    std::fs::write(repo.join("ignored.log"), "secret").expect("ignored");
    std::fs::write(
        repo.join("pixel.png"),
        b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x02\x00\x00\x00",
    )
    .expect("png");
    std::fs::create_dir_all(repo.join(".workspaces/a")).expect("ws a");
    std::fs::write(repo.join(".workspaces/a/notes.md"), "ws note\n").expect("ws note");
    let _ = std::process::Command::new("jj").args(["git", "init"]).current_dir(&repo).output();

    let core = Core::with_options(core_options(&state_dir, &data_dir)).await.expect("core");
    let root = repo.to_string_lossy().to_string();

    let listed = expect_ok(&core.rpc(json!({"type":"fs_list","host_id":"local","project_root":root,"rel_path":""})).await).clone();
    assert!(listed["entries"].as_array().unwrap().iter().any(|e| e["name"] == "src" && e["kind"] == "dir"));

    let read = expect_ok(&core.rpc(json!({"type":"fs_read","host_id":"local","project_root":root,"rel_path":"src/app.rs"})).await).clone();
    let hash1 = read["sha256"].as_str().unwrap().to_string();
    assert_eq!(read["content"], "fn app() {}\n");

    let wrote = expect_ok(&core.rpc(json!({
        "type":"fs_write","host_id":"local","project_root":root,"rel_path":"src/app.rs",
        "content":"fn app() { println!(\"hi\"); }\n","expected_sha256":hash1
    })).await).clone();
    let hash2 = wrote["sha256"].as_str().unwrap().to_string();

    let conflict = core.rpc(json!({
        "type":"fs_write","host_id":"local","project_root":root,"rel_path":"src/app.rs",
        "content":"clobber","expected_sha256":hash1
    })).await;
    let err = expect_err(&conflict);
    assert_eq!(err["code"], "file_conflict");
    assert_eq!(err["raw"]["current_hash"], hash2);
    assert_eq!(std::fs::read_to_string(repo.join("src/app.rs")).unwrap(), "fn app() { println!(\"hi\"); }\n");

    let img = expect_ok(&core.rpc(json!({"type":"fs_read_image","host_id":"local","project_root":root,"rel_path":"pixel.png"})).await).clone();
    assert_eq!(img["mime"], "image/png");

    let cat = expect_ok(&core.rpc(json!({"type":"fs_catalog","host_id":"local","project_root":root})).await).clone();
    let rels: Vec<&str> = cat["entries"].as_array().unwrap().iter().filter_map(|e| e["rel_path"].as_str()).collect();
    assert!(rels.contains(&"src/app.rs") && rels.contains(&".workspaces/a/notes.md") && !rels.contains(&"ignored.log"));

    let trav = core.rpc(json!({"type":"fs_read","host_id":"local","project_root":root,"rel_path":"../outside.txt"})).await;
    assert_eq!(expect_err(&trav)["code"], "path_outside_root");

    let ssh = core.rpc(json!({"type":"fs_list","host_id":"ssh:mac-mini","project_root":"/srv/repo","rel_path":""})).await;
    assert_eq!(expect_err(&ssh)["code"], "unsupported_remote");
}

#[tokio::test]
async fn terminal_rpcs_stream_output_teardown_on_archive_and_reject_ssh() {
    use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
    use pt_core::StreamFrame;

    let temp = TempDir::new("terminal-rpcs");
    let (state_dir, data_dir, project_dir, fake_home) = (
        temp.path().join("state"),
        temp.path().join("data"),
        temp.path().join("repo"),
        temp.path().join("home"),
    );
    let sessions_v1 = data_dir.join("sessions-v1");
    std::fs::create_dir_all(&sessions_v1).unwrap();
    std::fs::create_dir_all(project_dir.join(".workspaces/ws1")).unwrap();
    std::fs::create_dir_all(&fake_home).unwrap();

    let handle = SimDaemon::start(
        SimConfig::new()
            .with_session_id("0simterm01")
            .with_project_path(project_dir.to_string_lossy())
            .with_title("Terminal Archive Test"),
    )
    .await
    .expect("start simulator");
    handle.write_session_files(&sessions_v1).unwrap();

    let core = Core::with_options(core_options(&state_dir, &data_dir)).await.unwrap();
    let h = fake_home.to_string_lossy().into_owned();
    core.set_terminal_env_overrides(vec![
        ("SHELL".into(), "/bin/sh".into()),
        ("HOME".into(), h.clone()),
        ("XDG_CONFIG_HOME".into(), format!("{h}/.config")),
        ("XDG_DATA_HOME".into(), format!("{h}/.local/share")),
        ("XDG_STATE_HOME".into(), format!("{h}/.local/state")),
        ("XDG_CACHE_HOME".into(), format!("{h}/.cache")),
        ("ZDOTDIR".into(), h),
    ]);
    let _ = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await);

    // 1. SSH host returns explicit unsupported_remote; path escape rejected.
    let ssh_err = core.rpc(json!({"type":"terminal_create","session_key":"ssh:mac-mini:0remote01","host_id":"ssh:mac-mini","project_root":"/srv/repo"})).await;
    assert_eq!(expect_err(&ssh_err)["code"], "unsupported_remote");
    let esc_err = core.rpc(json!({"type":"terminal_create","session_key":"local:0simterm01","cwd":"../outside"})).await;
    assert_eq!(expect_err(&esc_err)["code"], "path_outside_root");

    // 2. Create terminal in .workspaces/ws1, stream echo over StreamHub, list it.
    let created = expect_ok(&core.rpc(json!({"type":"terminal_create","session_key":"local:0simterm01","cwd":".workspaces/ws1","cols":80,"rows":24})).await).clone();
    let term_id = created["terminal_id"].as_str().unwrap().to_string();
    let pid = core.terminal_pid(&term_id).expect("terminal pid");
    let mut sub = core.streams().subscribe(created["stream_name"].as_str().unwrap().to_string());
    let _ = expect_ok(&core.rpc(json!({"type":"terminal_write","terminal_id":term_id,"data":"printf '%s%s\\n' '__CORE_' 'T1_OK__'\r"})).await);

    let mut collected = String::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline && !collected.contains("__CORE_T1_OK__") {
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        if let Ok(Some(StreamFrame::Bytes { data_base64, .. })) = tokio::time::timeout(rem, sub.recv()).await {
            collected.push_str(&String::from_utf8_lossy(&BASE64.decode(data_base64).unwrap()));
        } else {
            break;
        }
    }
    assert!(collected.contains("__CORE_T1_OK__"), "got: {collected:?}");
    let listed = expect_ok(&core.rpc(json!({"type":"terminal_list","session_key":"local:0simterm01"})).await).clone();
    assert_eq!(listed["terminals"].as_array().unwrap().len(), 1);

    // 3. Archiving the session tears down its PTY, closes the stream, and leaves zero orphan PIDs.
    let archived = expect_ok(&core.rpc(json!({"type":"archive_session","session_key":"local:0simterm01","confirmed_active_work":true})).await).clone();
    assert_eq!(archived["accepted"], true);
    let listed_after = expect_ok(&core.rpc(json!({"type":"terminal_list","session_key":"local:0simterm01"})).await).clone();
    assert!(listed_after["terminals"].as_array().unwrap().is_empty());

    let mut saw_closed = false;
    while let Ok(Some(f)) = tokio::time::timeout(Duration::from_secs(2), sub.recv()).await {
        if matches!(f, StreamFrame::Closed { .. }) {
            saw_closed = true;
            break;
        }
    }
    assert!(saw_closed, "expected StreamFrame::Closed on session archive");
    #[cfg(unix)]
    {
        let rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
        let err = std::io::Error::last_os_error().raw_os_error();
        assert!(rc == -1 && err == Some(libc::ESRCH), "pid {pid} still alive: rc={rc} err={err:?}");
    }

    // 4. Creating a terminal for an archived session is rejected (even with project_root),
    //    spawns zero PTYs, and restoring/unarchiving re-enables terminal creation.
    let arch_err = core
        .rpc(json!({
            "type": "terminal_create",
            "session_key": "local:0simterm01",
            "project_root": project_dir.to_string_lossy(),
        }))
        .await;
    assert_eq!(expect_err(&arch_err)["code"], "session_archived");
    let listed_still_empty = expect_ok(
        &core
            .rpc(json!({"type":"terminal_list","session_key":"local:0simterm01"}))
            .await,
    )
    .clone();
    assert!(listed_still_empty["terminals"].as_array().unwrap().is_empty());

    let undo_token = archived["archived"]["undo_token"]
        .as_str()
        .expect("undo_token")
        .to_string();
    let _ = expect_ok(
        &core
            .rpc(json!({"type":"undo_archive_session","undo_token":undo_token}))
            .await,
    );
    let recreated = expect_ok(
        &core
            .rpc(json!({"type":"terminal_create","session_key":"local:0simterm01"}))
            .await,
    )
    .clone();
    let recreated_id = recreated["terminal_id"].as_str().unwrap().to_string();
    let _ = expect_ok(
        &core
            .rpc(json!({"type":"terminal_close","terminal_id":recreated_id}))
            .await,
    );
}

#[tokio::test]
async fn set_title_immediately_updates_search_conversations_hit_title() {
    let temp = TempDir::new("set-title-search");
    let state_dir = temp.path().join("state");
    let data_dir = temp.path().join("data");
    let project_dir = temp.path().join("project");
    std::fs::create_dir_all(&project_dir).expect("project dir");
    let sessions_v1 = data_dir.join("sessions-v1");
    std::fs::create_dir_all(&sessions_v1).expect("sessions dir");

    let handle = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0simtitle01")
            .with_project_path(project_dir.to_string_lossy())
            .with_title("Initial Search Title"),
    )
    .await
    .expect("start simulator");
    let session_dir = handle
        .write_session_files(&sessions_v1)
        .expect("write session files");

    std::fs::write(session_dir.join("format.json"), r#"{"format_version":1}"#)
        .expect("write format.json");
    let log_record = json!({
        "index": 0,
        "lineage": "AAAAAAAAAAAAAAAAAAAAAA",
        "committed_at": "2026-12-18T10:00:00Z",
        "attribution": {
            "provenance": "captured",
            "secret_coverage": "current_inventory"
        },
        "public_payload": {
            "state": "present",
            "item": {
                "raw_index": 0,
                "lineage": "AAAAAAAAAAAAAAAAAAAAAA",
                "attribution": {
                    "provenance": "captured",
                    "secret_coverage": "current_inventory"
                },
                "prompt_id": "p-title-1",
                "emitted_at": "2026-12-18T10:00:00Z",
                "body": {
                    "type": "user_message",
                    "content": { "text": "Investigate topaz_rename_e2e_token issue", "truncated": false }
                }
            }
        }
    });
    std::fs::write(
        session_dir.join("log.jsonl"),
        format!("{}\n", serde_json::to_string(&log_record).unwrap()),
    )
    .expect("write log.jsonl");

    let core = Core::with_options(core_options(&state_dir, &data_dir))
        .await
        .expect("create core");
    let _boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await);

    let before = expect_ok(
        &core
            .rpc(json!({
                "type": "search_conversations",
                "query": "topaz_rename_e2e_token"
            }))
            .await,
    )
    .clone();
    let before_hits = before["hits"].as_array().expect("before hits");
    assert_eq!(before_hits.len(), 1);
    assert_eq!(before_hits[0]["title"], "Initial Search Title");

    let _ = expect_ok(
        &core
            .rpc(json!({
                "type": "set_title",
                "session_key": "local:0simtitle01",
                "title": "Renamed Search Title"
            }))
            .await,
    );

    let after = expect_ok(
        &core
            .rpc(json!({
                "type": "search_conversations",
                "query": "topaz_rename_e2e_token"
            }))
            .await,
    )
    .clone();
    let after_hits = after["hits"].as_array().expect("after hits");
    assert_eq!(after_hits.len(), 1);
    assert_eq!(after_hits[0]["title"], "Renamed Search Title");
}

#[cfg(unix)]
#[tokio::test]
async fn h6_set_title_failure_on_readonly_record_preserves_state_and_emits_no_stale_event() {
    use std::os::unix::fs::PermissionsExt;

    struct RestorePermissions(std::path::PathBuf);
    impl Drop for RestorePermissions {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(0o644));
        }
    }

    let tmp = TempDir::new("h6-set-title-readonly");
    let state_dir = tmp.path().join("state");
    let data_dir = tmp.path().join("data");
    let project_dir = tmp.path().join("proj");
    std::fs::create_dir_all(&project_dir).expect("project dir");
    let sessions_v1 = data_dir.join("sessions-v1");
    std::fs::create_dir_all(&sessions_v1).expect("sessions dir");

    let handle = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0simtitle02")
            .with_project_path(project_dir.to_string_lossy())
            .with_title("Original ReadOnly Title"),
    )
    .await
    .expect("start simulator");
    let session_dir = handle
        .write_session_files(&sessions_v1)
        .expect("write session files");
    let record_path = session_dir.join("record.json");

    let core = Core::with_options(core_options(&state_dir, &data_dir))
        .await
        .expect("create core");
    let _boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await);
    let _sub = expect_ok(
        &core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": "local:0simtitle02"
            }))
            .await,
    );
    let mut events = core.subscribe();
    while events.try_recv().is_ok() {}

    std::fs::set_permissions(&record_path, std::fs::Permissions::from_mode(0o444))
        .expect("chmod 0444 record.json");
    let _restore_guard = RestorePermissions(record_path.clone());

    let res = core
        .rpc(json!({
            "type": "set_title",
            "session_key": "local:0simtitle02",
            "title": "Should Fail Title"
        }))
        .await;
    assert_eq!(
        res["ok"], false,
        "set_title must fail when record.json is read-only: {res}"
    );

    // Wait briefly to confirm no stale title-change event is emitted by the simulator or core.
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(150);
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(std::time::Duration::from_millis(30), events.recv()).await {
            Ok(Ok(event)) => {
                let encoded = serde_json::to_string(&event).expect("encode event");
                assert!(
                    !encoded.contains("Should Fail Title"),
                    "unexpected stale title event emitted on failed set_title: {encoded}"
                );
            }
            _ => break,
        }
    }

    // Verify both disk record.json and in-memory bootstrap summary still have the original title.
    let record: Value = serde_json::from_str(
        &std::fs::read_to_string(&record_path).expect("read record.json"),
    )
    .expect("parse record.json");
    assert_eq!(record["session_title"], "Original ReadOnly Title");

    let boot_after = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    let sessions = boot_after["sessions"].as_array().expect("sessions");
    let session = sessions
        .iter()
        .find(|s| s["session_key"] == "local:0simtitle02")
        .expect("session present");
    assert_eq!(session["title"], "Original ReadOnly Title");

    drop(events);
    drop(core);
    drop(_restore_guard);
    handle.shutdown().await;
}

#[tokio::test]
async fn search_project_files_honors_include_ignored_excludes_vcs_blocks_symlinks_and_skips_remote_disk() {
    let temp = TempDir::new("search-project-files-ignored");
    let repo = temp.path().join("repo");
    let outside = temp.path().join("outside");
    let state_dir = temp.path().join("state");
    let data_dir = temp.path().join("data");
    let sessions_v1 = data_dir.join("sessions-v1");

    std::fs::create_dir_all(repo.join("src")).expect("src");
    std::fs::create_dir_all(repo.join("sub")).expect("sub");
    std::fs::create_dir_all(repo.join("nested")).expect("nested");
    std::fs::create_dir_all(repo.join("target/debug")).expect("target");
    std::fs::create_dir_all(repo.join("dist")).expect("dist");
    std::fs::create_dir_all(repo.join(".git/objects")).expect(".git");
    std::fs::create_dir_all(repo.join(".jj/store")).expect(".jj");
    std::fs::create_dir_all(&outside).expect("outside");
    std::fs::create_dir_all(&sessions_v1).expect("sessions_v1");

    std::fs::write(
        repo.join(".gitignore"),
        "sub/ignored.txt\ntarget/\ndist/\n*.log\n",
    )
    .expect("gitignore");
    std::fs::write(repo.join("nested/.gitignore"), "local.out\n").expect("nested gitignore");
    std::fs::write(repo.join("src/main.rs"), "fn main() {}\n").expect("main.rs");
    std::fs::write(repo.join("sub/ignored.txt"), "nested ignored\n").expect("ignored.txt");
    std::fs::write(repo.join("nested/local.out"), "subdir ignored\n").expect("local.out");
    std::fs::write(repo.join("target/debug/app"), "bin\n").expect("target/debug/app");
    std::fs::write(repo.join("dist/bundle.js"), "js\n").expect("dist/bundle.js");
    std::fs::write(repo.join(".env"), "SECRET=1\n").expect(".env");
    std::fs::write(repo.join(".env.local"), "SECRET_LOCAL=2\n").expect(".env.local");
    std::fs::write(repo.join(".git/HEAD"), "ref: refs/heads/main\n").expect(".git/HEAD");
    std::fs::write(repo.join(".jj/store/type"), "git\n").expect(".jj/store");
    std::fs::write(outside.join("leak.txt"), "outside\n").expect("leak.txt");

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(outside.join("leak.txt"), repo.join("escape-file.txt"))
            .expect("symlink file");
        std::os::unix::fs::symlink(&outside, repo.join("escape-dir")).expect("symlink dir");
        std::os::unix::fs::symlink(repo.join(".git/HEAD"), repo.join("vcs-git-head-link"))
            .expect("symlink .git/HEAD");
        std::os::unix::fs::symlink(repo.join(".git"), repo.join("vcs-git-dir-link"))
            .expect("symlink .git");
        std::os::unix::fs::symlink(repo.join(".jj/store"), repo.join("vcs-jj-store-link"))
            .expect("symlink .jj/store");
    }

    let core = Core::with_options(core_options(&state_dir, &data_dir))
        .await
        .expect("core");

    let collect_paths = |resp: &Value| -> Vec<String> {
        resp["entries"]
            .as_array()
            .expect("entries")
            .iter()
            .filter_map(|e| e["path"].as_str().map(String::from))
            .collect()
    };

    // 1. Local draft (no daemon) with include_ignored omitted / false.
    let default_paths = collect_paths(expect_ok(
        &core
            .rpc(json!({
                "type": "search_project_files",
                "host_id": "local",
                "project_path": repo.to_string_lossy(),
                "query": "",
                "limit": 50
            }))
            .await,
    ));
    assert!(default_paths.contains(&"src/main.rs".to_string()));
    assert!(!default_paths.contains(&"sub/ignored.txt".to_string()));
    assert!(!default_paths.contains(&"nested/local.out".to_string()));
    assert!(!default_paths.contains(&"target/debug/app".to_string()));
    assert!(!default_paths.contains(&"dist/bundle.js".to_string()));
    assert!(!default_paths.contains(&".env".to_string()));
    assert!(!default_paths.contains(&".env.local".to_string()));
    assert!(!default_paths.iter().any(|p| {
        p == ".git" || p.starts_with(".git/") || p == ".jj" || p.starts_with(".jj/")
    }));
    assert!(!default_paths
        .iter()
        .any(|p| p.contains("escape") || p.contains("leak") || p.contains("vcs-")));

    // 2. Local draft (no daemon) with include_ignored: true.
    let ignored_paths = collect_paths(expect_ok(
        &core
            .rpc(json!({
                "type": "search_project_files",
                "host_id": "local",
                "project_path": repo.to_string_lossy(),
                "query": "",
                "include_ignored": true,
                "limit": 50
            }))
            .await,
    ));
    assert!(ignored_paths.contains(&"src/main.rs".to_string()));
    assert!(ignored_paths.contains(&"sub/ignored.txt".to_string()));
    assert!(ignored_paths.contains(&"nested/local.out".to_string()));
    assert!(ignored_paths.contains(&"target/debug/app".to_string()));
    assert!(ignored_paths.contains(&"dist/bundle.js".to_string()));
    assert!(ignored_paths.contains(&".env".to_string()));
    assert!(ignored_paths.contains(&".env.local".to_string()));
    assert!(!ignored_paths.iter().any(|p| {
        p == ".git" || p.starts_with(".git/") || p == ".jj" || p.starts_with(".jj/")
    }));
    assert!(!ignored_paths
        .iter()
        .any(|p| p.contains("escape") || p.contains("leak") || p.contains("vcs-")));

    // 2b. Result limit is strictly bounded.
    let limited_paths = collect_paths(expect_ok(
        &core
            .rpc(json!({
                "type": "search_project_files",
                "host_id": "local",
                "project_path": repo.to_string_lossy(),
                "query": "",
                "include_ignored": true,
                "limit": 3
            }))
            .await,
    ));
    assert_eq!(limited_paths.len(), 3);

    // 3. Remote draft MUST NEVER walk local disk, even when project_path exists locally.
    for include_ignored in [false, true] {
        let remote_paths = collect_paths(expect_ok(
            &core
                .rpc(json!({
                    "type": "search_project_files",
                    "host_id": "ssh:devbox",
                    "project_path": repo.to_string_lossy(),
                    "query": "",
                    "include_ignored": include_ignored,
                    "limit": 50
                }))
                .await,
        ));
        assert!(
            remote_paths.is_empty(),
            "remote draft must never return local disk files (include_ignored={include_ignored}): {remote_paths:?}"
        );
    }

    // 4. When a live daemon exists for the project, search_project_files forwards include_ignored.
    let handle = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0simfiles01")
            .with_project_path(repo.to_string_lossy())
            .with_title("Live Files Session"),
    )
    .await
    .expect("sim start");
    handle
        .write_session_files(&sessions_v1)
        .expect("write session files");
    let _boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await);

    let reused_default = collect_paths(expect_ok(
        &core
            .rpc(json!({
                "type": "search_project_files",
                "host_id": "local",
                "project_path": repo.to_string_lossy(),
                "query": "ignored",
                "include_ignored": false,
                "limit": 20
            }))
            .await,
    ));
    assert!(!reused_default.contains(&"sub/ignored.txt".to_string()));

    let reused_ignored = collect_paths(expect_ok(
        &core
            .rpc(json!({
                "type": "search_project_files",
                "host_id": "local",
                "project_path": repo.to_string_lossy(),
                "query": "ignored",
                "include_ignored": true,
                "limit": 20
            }))
            .await,
    ));
    assert!(reused_ignored.contains(&"sub/ignored.txt".to_string()));

    drop(core);
    handle.shutdown().await;
}

#[tokio::test]
async fn sync_menu_accelerators_accepts_webview_reload_epoch_and_rejects_stale_updates() {
    use std::collections::BTreeMap;
    use std::sync::{Arc, Mutex};

    let tmp = TempDir::new("sync-menu-accel-epoch");
    let received: Arc<Mutex<Vec<(u64, u64, BTreeMap<String, String>)>>> =
        Arc::new(Mutex::new(Vec::new()));
    let rec_cb = Arc::clone(&received);
    let core = Core::with_options(CoreOptions {
        state_dir_override: Some(tmp.path().join("state")),
        polytoken_data_dir_override: Some(tmp.path().join("data")),
        on_sync_menu_accelerators: Some(Arc::new(move |epoch, generation, acc| {
            rec_cb.lock().expect("lock").push((epoch, generation, acc));
        })),
        ..Default::default()
    })
    .await
    .expect("core init");

    let boot1 = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    let epoch1 = boot1["client_epoch"]
        .as_u64()
        .expect("bootstrap 1 client_epoch");
    assert!(epoch1 >= 1);

    // Initial webview sends generations 1 and 2.
    expect_ok(
        &core
            .rpc(json!({
                "type": "sync_menu_accelerators",
                "epoch": epoch1,
                "generation": 1,
                "accelerators": { "find": "Meta+KeyF" }
            }))
            .await,
    );
    expect_ok(
        &core
            .rpc(json!({
                "type": "sync_menu_accelerators",
                "epoch": epoch1,
                "generation": 2,
                "accelerators": { "find": "Meta+Shift+KeyF" }
            }))
            .await,
    );
    // Out-of-order older generation in epoch1 is rejected.
    expect_ok(
        &core
            .rpc(json!({
                "type": "sync_menu_accelerators",
                "epoch": epoch1,
                "generation": 1,
                "accelerators": { "find": "Meta+KeyX" }
            }))
            .await,
    );

    // Delayed epoch-less (legacy) requests are treated as epoch 0 and rejected
    // once any epoch >= 1 snapshot has been accepted, even with a high generation.
    expect_ok(
        &core
            .rpc(json!({
                "type": "sync_menu_accelerators",
                "generation": 999,
                "accelerators": { "find": "Meta+KeyL" }
            }))
            .await,
    );
    expect_ok(
        &core
            .rpc(json!({
                "type": "sync_menu_accelerators",
                "accelerators": { "find": "Meta+KeyM" }
            }))
            .await,
    );

    // Webview reloads: gets a higher client_epoch and restarts generation at 1.
    let boot2 = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    let epoch2 = boot2["client_epoch"]
        .as_u64()
        .expect("bootstrap 2 client_epoch");
    assert!(epoch2 > epoch1);

    expect_ok(
        &core
            .rpc(json!({
                "type": "sync_menu_accelerators",
                "epoch": epoch2,
                "generation": 1,
                "accelerators": {}
            }))
            .await,
    );

    // Late update from the old epoch (even with a huge generation) is rejected.
    expect_ok(
        &core
            .rpc(json!({
                "type": "sync_menu_accelerators",
                "epoch": epoch1,
                "generation": 99,
                "accelerators": { "find": "Meta+KeyZ" }
            }))
            .await,
    );

    // Newer generation in epoch2 succeeds; older generation in epoch2 is rejected.
    expect_ok(
        &core
            .rpc(json!({
                "type": "sync_menu_accelerators",
                "epoch": epoch2,
                "generation": 2,
                "accelerators": { "find": "Meta+KeyF" }
            }))
            .await,
    );
    expect_ok(
        &core
            .rpc(json!({
                "type": "sync_menu_accelerators",
                "epoch": epoch2,
                "generation": 1,
                "accelerators": {}
            }))
            .await,
    );

    let log = received.lock().expect("lock");
    assert_eq!(log.len(), 4);
    assert_eq!((log[0].0, log[0].1), (epoch1, 1));
    assert_eq!((log[1].0, log[1].1), (epoch1, 2));
    assert_eq!((log[2].0, log[2].1), (epoch2, 1));
    assert!(log[2].2.is_empty());
    assert_eq!((log[3].0, log[3].1), (epoch2, 2));
    assert_eq!(log[3].2.get("find").map(String::as_str), Some("Meta+KeyF"));
}

#[tokio::test]
async fn dirty_buffer_and_comment_draft_recovery_rpc_roundtrips_across_restart() {
    let temp = TempDir::new("hot-exit");
    let state_dir = temp.path().join("state");
    let data_dir = temp.path().join("data");
    std::fs::create_dir_all(&state_dir).expect("state_dir");
    std::fs::create_dir_all(&data_dir).expect("data_dir");

    let core = Core::with_options(core_options(&state_dir, &data_dir))
        .await
        .expect("start core");

    let buf_key = "local:sess-1\0fs:docs/plan.md";
    let buf_val = json!({
        "sessionKey": "local:sess-1",
        "paneId": "fs:docs/plan.md",
        "relPath": "docs/plan.md",
        "targetKey": "session:local:sess-1",
        "content": "# Plan\nUnsaved hot-exit edits\n",
        "baseSha256": "deadbeef01"
    });
    let comment_key = "point:[\"local:sess-1\",\"diff\",\"diff\",\"L12\",\"src/lib.rs:12\"]";
    let comment_val = json!({ "text": "handle edge case" });

    assert_eq!(
        expect_ok(
            &core
                .rpc(json!({
                    "type": "put_client_store_entry",
                    "namespace": "dirty_buffers",
                    "key": buf_key,
                    "value": buf_val,
                }))
                .await
        )["saved"],
        true
    );
    assert_eq!(
        expect_ok(
            &core
                .rpc(json!({
                    "type": "put_client_store_entry",
                    "namespace": "comment_drafts",
                    "key": comment_key,
                    "value": comment_val,
                }))
                .await
        )["saved"],
        true
    );

    let boot1 = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    assert_eq!(boot1["client_store"]["dirty_buffers"][buf_key], buf_val);
    assert_eq!(
        boot1["client_store"]["comment_drafts"][comment_key],
        comment_val
    );
    drop(core);

    // Restart Core against the same state_dir and verify hydration via get_bootstrap.
    let core2 = Core::with_options(core_options(&state_dir, &data_dir))
        .await
        .expect("restart core");
    let boot2 = expect_ok(&core2.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    assert_eq!(boot2["client_store"]["dirty_buffers"][buf_key], buf_val);
    assert_eq!(
        boot2["client_store"]["comment_drafts"][comment_key],
        comment_val
    );

    // Delete both entries via null value and verify cleanup persists across restart.
    assert_eq!(
        expect_ok(
            &core2
                .rpc(json!({
                    "type": "put_client_store_entry",
                    "namespace": "dirty_buffers",
                    "key": buf_key,
                    "value": null,
                }))
                .await
        )["saved"],
        true
    );
    assert_eq!(
        expect_ok(
            &core2
                .rpc(json!({
                    "type": "put_client_store_entry",
                    "namespace": "comment_drafts",
                    "key": comment_key,
                    "value": null,
                }))
                .await
        )["saved"],
        true
    );
    drop(core2);

    let core3 = Core::with_options(core_options(&state_dir, &data_dir))
        .await
        .expect("restart core after delete");
    let boot3 = expect_ok(&core3.rpc(json!({ "type": "get_bootstrap" })).await).clone();
    assert!(boot3["client_store"]["dirty_buffers"].get(buf_key).is_none());
    assert!(
        boot3["client_store"]["comment_drafts"]
            .get(comment_key)
            .is_none()
    );
}

#[tokio::test]
async fn get_job_detail_forwards_unknown_wire_diagnostics_to_session_stream() {
    use axum::{routing::get, Json, Router};

    let tmp = TempDir::new("job-detail-diag");
    let state_dir = tmp.path().join("state");
    let data_dir = tmp.path().join("data");
    let session_id = "job-detail-diag-session";
    let session_dir = data_dir.join("sessions-v1").join(session_id);
    std::fs::create_dir_all(&session_dir).expect("create session dir");

    let app = Router::new().route(
        "/job/{handle}",
        get(|| async {
            Json(json!({
                "handle": "job-root",
                "tool_name": "subagent_spawn",
                "kind": "subagent",
                "status": {
                    "status": "completed",
                    "exit_code": 0,
                    "extra_status": true
                },
                "created_at": "2026-12-24T00:00:00Z",
                "updated_at": "2026-12-24T00:00:05Z",
                "cwd": "/tmp/work",
                "extra_root": "unexpected",
                "children": [
                    {
                        "handle": "job-child-1",
                        "tool_name": "shell_exec",
                        "kind": "shell",
                        "status": { "status": "completed", "exit_code": 0 },
                        "created_at": "2026-12-24T00:00:01Z",
                        "updated_at": "2026-12-24T00:00:03Z",
                        "command_line": "echo hi",
                        "extra_child": 42
                    }
                ]
            }))
        }),
    );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind test daemon");
    let addr = listener.local_addr().expect("local addr");
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let cred_path = session_dir.join("credential.json");
    std::fs::write(
        &cred_path,
        serde_json::to_string_pretty(&json!({
            "version": 1,
            "kind": "polytoken-daemon-credential",
            "token": "test-job-detail-token"
        }))
        .unwrap(),
    )
    .expect("write credential");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&cred_path, std::fs::Permissions::from_mode(0o600))
            .expect("chmod credential");
    }

    std::fs::write(
        session_dir.join("record.json"),
        serde_json::to_string_pretty(&json!({
            "session_id": session_id,
            "pid": std::process::id(),
            "port": addr.port(),
            "project_path": tmp.path().to_string_lossy(),
            "parent_session_id": {"kind": "standalone"},
            "started_at": "2026-12-24T00:00:00Z",
            "last_heartbeat_at": "2026-12-24T00:00:00Z",
            "model": "test-model",
            "session_title": "Job detail diag test",
            "credential_file_path": cred_path.to_string_lossy()
        }))
        .unwrap(),
    )
    .expect("write record");

    let core = Core::with_options(core_options(&state_dir, &data_dir))
        .await
        .expect("start core");
    let mut events = core.subscribe();
    let session_key = format!("local:{session_id}");

    let res = expect_ok(
        &core
            .rpc(json!({
                "type": "get_job_detail",
                "session_key": session_key,
                "handle": "job-root"
            }))
            .await,
    )
    .clone();
    assert_eq!(res["job"]["handle"], "job-root");
    assert_eq!(res["children"][0]["handle"], "job-child-1");

    let diag_event = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if let Ok(ev) = events.recv().await {
                if ev["type"] == "session_unknown_wire" && ev["session_key"] == session_key {
                    return ev;
                }
            }
        }
    })
    .await
    .expect("expected session_unknown_wire event for get_job_detail");

    assert_eq!(diag_event["diagnostic"]["wire_type"], "job_detail");
    let paths: Vec<String> = diag_event["diagnostic"]["unhandled_field_paths"]
        .as_array()
        .expect("unhandled_field_paths array")
        .iter()
        .filter_map(|v| v.as_str().map(String::from))
        .collect();
    assert!(paths.contains(&"extra_root".to_string()), "paths={paths:?}");
    assert!(
        paths.contains(&"status.extra_status".to_string()),
        "paths={paths:?}"
    );
    assert!(
        paths.contains(&"children[0].extra_child".to_string()),
        "paths={paths:?}"
    );

    server.abort();
}

#[tokio::test]
async fn subagent_history_accumulates_raw_pages_preserving_cross_page_tool_results_and_group_order()
{
    let temp = TempDir::new("subagent-cross-page");
    let state_dir = temp.path().join("state");
    let data_dir = temp.path().join("data");
    let project_dir = temp.path().join("project");
    std::fs::create_dir_all(&project_dir).expect("project dir");
    let sessions_v1 = data_dir.join("sessions-v1");
    std::fs::create_dir_all(&sessions_v1).expect("sessions dir");

    let handle = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0simsubpg1")
            .with_project_path(project_dir.to_string_lossy())
            .with_title("Subagent Cross Page Test"),
    )
    .await
    .expect("start simulator");
    handle.controller().set_history_page_item_limit(2);
    handle.controller().set_subagent_history(
        "sub-cross",
        vec![
            json!({
                "type": "user",
                "prompt_id": "p-cross",
                "emitted_at": "2026-12-24T10:00:00Z",
                "content": "Inspect and patch"
            }),
            json!({
                "type": "assistant",
                "prompt_id": "p-cross",
                "emitted_at": "2026-12-24T10:00:01Z",
                "blocks": [
                    {
                        "type": "tool_use",
                        "id": "tu-split-1",
                        "name": "file_read",
                        "input": { "path": "src/lib.rs" }
                    }
                ]
            }),
            json!({
                "type": "tool_result",
                "prompt_id": "p-cross",
                "emitted_at": "2026-12-24T10:00:02Z",
                "results": [
                    {
                        "tool_use_id": "tu-split-1",
                        "content": { "text": "pub fn answer() -> u32 { 42 }" },
                        "is_error": false
                    }
                ]
            }),
            json!({
                "type": "assistant",
                "prompt_id": "p-cross",
                "emitted_at": "2026-12-24T10:00:03Z",
                "blocks": [
                    { "type": "text", "text": "Found the constant; updating it now." },
                    {
                        "type": "tool_use",
                        "id": "tu-after-prose",
                        "name": "file_edit_search_replace",
                        "input": { "path": "src/lib.rs", "old": "42", "new": "43" }
                    }
                ]
            }),
            json!({
                "type": "tool_result",
                "prompt_id": "p-cross",
                "emitted_at": "2026-12-24T10:00:04Z",
                "results": [
                    {
                        "tool_use_id": "tu-after-prose",
                        "content": { "text": "edited src/lib.rs" },
                        "is_error": false
                    }
                ]
            }),
            json!({
                "type": "assistant",
                "prompt_id": "p-cross",
                "emitted_at": "2026-12-24T10:00:05Z",
                "blocks": [
                    { "type": "text", "text": "Updated successfully." }
                ]
            }),
        ],
    );
    handle
        .write_session_files(&sessions_v1)
        .expect("write session files");

    let core = Core::with_options(core_options(&state_dir, &data_dir))
        .await
        .expect("create core");
    let _boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();

    // Page 0 (messages 0..2): ends with tool_use `tu-split-1` without its result yet.
    let p0 = expect_ok(
        &core
            .rpc(json!({
                "type": "get_subagent_history",
                "session_key": "local:0simsubpg1",
                "handle": "sub-cross",
                "offset": 0
            }))
            .await,
    )
    .clone();
    assert_eq!(p0["cumulative"], true);
    assert_eq!(p0["truncated"], true);
    assert_eq!(p0["offset"], 0);
    assert_eq!(p0["message_count"], 2);

    // Page 1 (messages 2..4): starts with tool_result for `tu-split-1`, followed by prose + `tu-after-prose`.
    let p1 = expect_ok(
        &core
            .rpc(json!({
                "type": "get_subagent_history",
                "session_key": "local:0simsubpg1",
                "handle": "sub-cross",
                "offset": 2
            }))
            .await,
    )
    .clone();
    assert_eq!(p1["cumulative"], true);
    assert_eq!(p1["truncated"], true);
    assert_eq!(p1["offset"], 2);
    assert_eq!(p1["message_count"], 2);

    // Page 2 (messages 4..6): tool_result for `tu-after-prose` + final answer.
    let p2 = expect_ok(
        &core
            .rpc(json!({
                "type": "get_subagent_history",
                "session_key": "local:0simsubpg1",
                "handle": "sub-cross",
                "offset": 4
            }))
            .await,
    )
    .clone();
    assert_eq!(p2["cumulative"], true);
    assert_eq!(p2["truncated"], false);
    assert_eq!(p2["offset"], 4);
    assert_eq!(p2["message_count"], 2);

    let items = p2["items"].as_array().expect("items array");
    assert_eq!(items.len(), 1);
    let turn = &items[0];
    assert_eq!(turn["final_answer_markdown"], "Updated successfully.");
    assert_eq!(
        turn["pre_answer_prose"],
        json!(["Found the constant; updating it now."])
    );

    let groups = turn["activity_groups"].as_array().expect("activity_groups");
    assert_eq!(groups.len(), 2, "two tool groups separated by prose must remain distinct");
    assert_ne!(groups[0]["group_id"], groups[1]["group_id"]);

    // Verify cross-page tool result was matched to `tu-split-1` (not dropped).
    let tool1 = &groups[0]["items"][0];
    assert_eq!(tool1["tool_use_id"], "tu-split-1");
    assert_eq!(tool1["status"], "ok");
    assert_eq!(tool1["output_text"], "pub fn answer() -> u32 { 42 }");

    // Verify second tool result was matched to `tu-after-prose`.
    let tool2 = &groups[1]["items"][0];
    assert_eq!(tool2["tool_use_id"], "tu-after-prose");
    assert_eq!(tool2["status"], "ok");
    assert_eq!(tool2["output_text"], "edited src/lib.rs");

    // Verify content_order preserves group0 -> intervening prose -> group1.
    assert_eq!(
        turn["content_order"],
        json!([
            { "group_id": groups[0]["group_id"] },
            { "prose_index": 0 },
            { "group_id": groups[1]["group_id"] }
        ])
    );

    // A retry behind the cached cursor must still carry the earlier invocation's result.
    let retry = expect_ok(
        &core
            .rpc(json!({
                "type": "get_subagent_history",
                "session_key": "local:0simsubpg1",
                "handle": "sub-cross",
                "offset": 2
            }))
            .await,
    )
    .clone();
    assert_eq!(retry["cumulative"], false);
    assert_eq!(
        retry["unmatched_tool_results"],
        json!([{
            "prompt_id": "p-cross",
            "tool_use_id": "tu-split-1",
            "is_error": false,
            "output_text": "pub fn answer() -> u32 { 42 }"
        }])
    );

    // Incremental poll at offset 6 with no new messages returns unchanged=true with empty items.
    let poll = expect_ok(
        &core
            .rpc(json!({
                "type": "get_subagent_history",
                "session_key": "local:0simsubpg1",
                "handle": "sub-cross",
                "offset": 6
            }))
            .await,
    )
    .clone();
    assert_eq!(poll["cumulative"], true);
    assert_eq!(poll["unchanged"], true);
    assert_eq!(poll["truncated"], false);
    assert_eq!(poll["offset"], 6);
    assert_eq!(poll["message_count"], 0);
    assert_eq!(poll["items"], json!([]));
}

#[tokio::test]
async fn create_ssh_session_quotes_model_with_effort() {
    let root = TempDir::new("ssh-model");
    let ssh = std::sync::Arc::new(pt_fleet::MockSshRunner::new());
    ssh.add_session(
        "box",
        pt_fleet::MockRemoteSession::new("000001-mock", "/srv/app", 4000, "test-token"),
    );
    let core = Core::with_ssh_runner(
        core_options(&root.path().join("state"), &root.path().join("data")),
        ssh.clone(),
    )
    .await
    .unwrap();
    expect_ok(
        &core
            .rpc(json!({
                "type": "configure_ssh_hosts", "hosts": [{"alias": "box"}],
            }))
            .await,
    );
    let result = core
        .rpc(json!({
            "type": "create_session", "host_id": "ssh:box", "project_path": "/srv/app",
            "model": "neon", "reasoning_effort": "medium",
        }))
        .await;
    assert!(expect_ok(&result)["config_error"].is_null(), "{result}");
    assert!(ssh
        .recorded_commands()
        .iter()
        .any(|(_, cmd)| { cmd.ends_with("new --no-attach --model 'neon(medium)'") }));
}

#[cfg(unix)]
mod local_session_launch {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    async fn fixture(selection: &str) -> (TempDir, Core, pt_sim::SimDaemonHandle) {
        let root = TempDir::new("session-launch");
        let data = root.path().join("data");
        let sim = SimDaemon::start(
            SimConfig::new()
                .with_session_id("model-test")
                .with_project_path(root.path().to_string_lossy())
                .with_model(selection),
        )
        .await
        .unwrap();
        sim.write_session_files(&data.join("staging")).unwrap();
        let bin = root.path().join("polytoken");
        std::fs::write(
            &bin,
            r#"#!/bin/sh
set -eu
cd "$POLYTOKEN_DATA_PATH"
printf '%s\n' "$@" > args
mkdir -p sessions-v1
cp -R staging/model-test sessions-v1/
echo session_id=model-test
"#,
        )
        .unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        let core = Core::with_options(CoreOptions {
            polytoken_bin_override: Some(bin),
            ..core_options(&root.path().join("state"), &data)
        })
        .await
        .unwrap();
        (root, core, sim)
    }

    async fn create(core: &Core, root: &TempDir, model: Option<&str>, effort: &str) -> Value {
        let result = core
            .rpc(json!({
                "type": "create_session", "host_id": "local", "project_path": root.path(),
                "model": model, "reasoning_effort": effort,
            }))
            .await;
        expect_ok(&result).clone()
    }

    #[tokio::test]
    async fn skill_is_refreshed_in_place_and_only_supplied_to_new_local_sessions() {
        use std::os::unix::fs::MetadataExt;

        let (root, core, _sim) = fixture("neon").await;
        let dir = root.path().join("state/bundled-skills");
        let path = dir.join("polytome:artifact-embed/SKILL.md");
        let source = include_bytes!("../assets/skills/artifact-embed/SKILL.md");
        assert_eq!(std::fs::read(&path).unwrap(), source);
        let original = std::fs::File::open(&path).unwrap();
        let legacy_dir = dir.join("polytome-embed");
        std::fs::create_dir_all(&legacy_dir).unwrap();
        std::fs::write(legacy_dir.join("SKILL.md"), "legacy").unwrap();
        create(&core, &root, Some("neon"), "high").await;
        let args = || std::fs::read_to_string(root.path().join("data/args")).unwrap();
        assert!(args().contains(&format!(
            "new\n--no-attach\n--skills-dir\n{}\n",
            dir.display()
        )));
        assert!(!legacy_dir.exists());
        assert_eq!(
            original.metadata().unwrap().ino(),
            path.metadata().unwrap().ino()
        );

        std::fs::write(&path, "stale").unwrap();
        create(&core, &root, Some("neon"), "high").await;
        assert_eq!(std::fs::read(&path).unwrap(), source);
        assert_ne!(
            original.metadata().unwrap().ino(),
            path.metadata().unwrap().ino()
        );

        expect_ok(
            &core
                .rpc(json!({
                    "type": "save_preferences", "preferences": {"bundle_polytome_skills": false},
                }))
                .await,
        );
        create(&core, &root, Some("neon"), "high").await;
        assert!(!args().contains("--skills-dir"));
        assert_eq!(std::fs::read(&path).unwrap(), source);
    }

    #[tokio::test]
    #[ignore = "requires polytoken on PATH"]
    async fn validate_materialized_skill() {
        let (root, _core, _sim) = fixture("neon").await;
        let status = std::process::Command::new("polytoken")
            .args(["validate", "skill"])
            .arg(
                root.path()
                    .join("state/bundled-skills/polytome:artifact-embed/SKILL.md"),
            )
            .env("HOME", root.path())
            .env("XDG_CONFIG_HOME", root.path().join("config"))
            .status()
            .unwrap();
        assert!(status.success());
    }

    #[tokio::test]
    async fn create_resume_and_attach_report_context_even_after_failure() {
        let (root, core, sim) = fixture("neon").await;
        let controller = sim.controller();
        let request = json!({"harness_type": "polytome"});
        controller.fail_next_client_context();
        let created = create(&core, &root, Some("neon"), "high").await;
        assert!(created["config_error"].is_null());
        assert_eq!(controller.client_context_requests(), vec![request.clone()]);

        expect_ok(
            &core
                .rpc(json!({
                    "type": "resume_session", "host_id": "local", "session_id": "model-test",
                }))
                .await,
        );
        let args = std::fs::read_to_string(root.path().join("data/args")).unwrap();
        assert_eq!(args, "continue\nmodel-test\n--no-attach\n");
        assert_eq!(
            controller.client_context_requests(),
            vec![request.clone(); 2]
        );

        let attach = json!({
            "type": "subscribe_session", "session_key": created["session"]["session_key"],
        });
        controller.fail_next_client_context();
        expect_ok(&core.rpc(attach.clone()).await);
        expect_ok(&core.rpc(attach).await);
        assert_eq!(controller.client_context_requests(), vec![request; 4]);
    }

    #[tokio::test]
    async fn explicit_effort_launches_inline_and_leaves_first_model_post_for_live_session() {
        let (root, core, sim) = fixture("neon(high)").await;
        sim.controller().conflict_next_model_change("model_busy");
        let created = create(&core, &root, Some("neon"), "high").await;
        assert!(created["config_error"].is_null(), "{created}");
        let args = std::fs::read_to_string(root.path().join("data/args")).unwrap();
        assert!(args.ends_with("--model\nneon(high)\n"), "{args}");

        let request = json!({
            "type": "set_model", "session_key": created["session"]["session_key"],
            "model": "neon", "reasoning_effort": "high",
        });
        let blocked = core.rpc(request.clone()).await;
        assert_eq!(expect_err(&blocked)["code"], "model_busy");
        assert_eq!(expect_err(&blocked)["http_status"], 409);
        let unchanged = core.rpc(request).await;
        assert_eq!(expect_ok(&unchanged)["applied"], true);
    }

    #[tokio::test]
    async fn effort_only_accepts_unchanged_default() {
        let (root, core, _sim) = fixture("neon").await;
        let created = create(&core, &root, None, "medium").await;
        assert!(created["config_error"].is_null(), "{created}");
    }

    #[tokio::test]
    async fn effort_only_reports_other_conflicts() {
        let (root, core, sim) = fixture("neon").await;
        sim.controller().conflict_next_model_change("model_busy");
        let created = create(&core, &root, None, "high").await;
        assert!(created["config_error"]
            .as_str()
            .unwrap()
            .contains("model_busy"));
    }

    #[tokio::test]
    async fn separate_effort_overrides_existing_suffix_on_resolved_model() {
        let (root, core, sim) = fixture("neon(low)").await;
        let created = create(&core, &root, Some("neon(low)"), "high").await;
        assert!(created["config_error"].is_null(), "{created}");
        let args = std::fs::read_to_string(root.path().join("data/args")).unwrap();
        assert!(args.ends_with("--model\nneon(low)\n"), "{args}");
        let state: Value = reqwest::Client::new()
            .get(format!("{}/state", sim.base_url()))
            .bearer_auth(sim.token())
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(state["active_model"], "neon");
        assert_eq!(state["active_reasoning_effort"], "high");
    }
}

#[tokio::test]
async fn absolute_file_links_resolve_read_preview_and_enforce_write_containment() {
    let temp = TempDir::new("abs-file-links");
    let data_dir = temp.path().join("polytoken-data");
    let state_dir = temp.path().join("polytome-state");
    let project_dir = temp.path().join("project");
    let sessions_v1 = data_dir.join("sessions-v1");
    let external_dir = temp.path().join("external");
    for dir in [&data_dir, &state_dir, &project_dir, &sessions_v1, &external_dir] {
        std::fs::create_dir_all(dir).expect("create dir");
    }
    std::fs::write(project_dir.join("in_repo.txt"), "repo content\n").unwrap();

    let handle = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0simabs1")
            .with_project_path(project_dir.to_string_lossy())
            .with_title("Absolute links session"),
    )
    .await
    .expect("start sim");
    let session_dir = handle
        .write_session_files(&sessions_v1)
        .expect("write session files");
    let scratch_dir = session_dir.join("scratch");
    std::fs::create_dir_all(&scratch_dir).expect("scratch dir");

    let scratch_html = scratch_dir.join("erde-jahreszeiten.html");
    std::fs::write(
        &scratch_html,
        "<!doctype html><html><body><h1>Jahreszeiten</h1></body></html>",
    )
    .unwrap();
    let external_html = external_dir.join("report.html");
    std::fs::write(
        &external_html,
        "<!doctype html><html><body><h1>External Report</h1></body></html>",
    )
    .unwrap();
    let external_md = external_dir.join("notes.md");
    std::fs::write(&external_md, "# External Notes\n").unwrap();
    let external_png = external_dir.join("pixel.png");
    let png_bytes: [u8; 67] = [
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F,
        0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00,
        0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49,
        0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
    ];
    std::fs::write(&external_png, png_bytes).unwrap();

    let core = Core::with_options(core_options(&state_dir, &data_dir))
        .await
        .expect("create core");
    let _ = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await);

    let canon_scratch_html = std::fs::canonicalize(&scratch_html)
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let canon_ext_html = std::fs::canonicalize(&external_html)
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let canon_ext_md = std::fs::canonicalize(&external_md)
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let canon_ext_png = std::fs::canonicalize(&external_png)
        .unwrap()
        .to_string_lossy()
        .into_owned();

    // 1. resolve_transcript_paths resolves both session scratch and external absolute files.
    let resolved = expect_ok(
        &core
            .rpc(json!({
                "type": "resolve_transcript_paths",
                "session_key": "local:0simabs1",
                "candidates": [
                    scratch_html.to_string_lossy(),
                    external_html.to_string_lossy(),
                    external_md.to_string_lossy(),
                    "../external/notes.md",
                ]
            }))
            .await,
    )
    .clone();
    let matches = resolved["matches"].as_array().expect("matches");
    assert_eq!(matches[0]["best"]["rel_path"], canon_scratch_html);
    assert_eq!(matches[1]["best"]["rel_path"], canon_ext_html);
    assert_eq!(matches[2]["best"]["rel_path"], canon_ext_md);
    assert!(matches[3]["best"].is_null(), "relative .. traversal must not resolve");

    // 2. fs_read succeeds for session scratch (writable: read_only omitted/false) and external (read_only: true).
    let scratch_read = expect_ok(
        &core
            .rpc(json!({
                "type": "fs_read",
                "session_key": "local:0simabs1",
                "rel_path": canon_scratch_html
            }))
            .await,
    )
    .clone();
    assert!(scratch_read["content"].as_str().unwrap().contains("Jahreszeiten"));
    assert_ne!(scratch_read.get("read_only").and_then(Value::as_bool), Some(true));

    let ext_read = expect_ok(
        &core
            .rpc(json!({
                "type": "fs_read",
                "session_key": "local:0simabs1",
                "rel_path": canon_ext_md
            }))
            .await,
    )
    .clone();
    assert_eq!(ext_read["content"], "# External Notes\n");
    assert_eq!(ext_read["read_only"], true);

    // 3. fs_write allows writing session scratch, rejects external non-scratch absolute files, and rejects relative .. traversal.
    let scratch_write = expect_ok(
        &core
            .rpc(json!({
                "type": "fs_write",
                "session_key": "local:0simabs1",
                "rel_path": canon_scratch_html,
                "content": "<!doctype html><html><body><h1>Updated Jahreszeiten</h1></body></html>",
                "expected_sha256": scratch_read["sha256"]
            }))
            .await,
    )
    .clone();
    assert_eq!(scratch_write["rel_path"], canon_scratch_html);

    let ext_write_err = expect_err(
        &core
            .rpc(json!({
                "type": "fs_write",
                "session_key": "local:0simabs1",
                "rel_path": canon_ext_md,
                "content": "hacked",
                "expected_sha256": ext_read["sha256"]
            }))
            .await,
    )
    .clone();
    assert_eq!(ext_write_err["code"], "path_outside_root");
    assert_eq!(std::fs::read_to_string(&external_md).unwrap(), "# External Notes\n");

    let rel_traversal_read = expect_err(
        &core
            .rpc(json!({
                "type": "fs_read",
                "session_key": "local:0simabs1",
                "rel_path": "../external/notes.md"
            }))
            .await,
    )
    .clone();
    assert_eq!(rel_traversal_read["code"], "path_outside_root");

    let rel_traversal_write = expect_err(
        &core
            .rpc(json!({
                "type": "fs_write",
                "session_key": "local:0simabs1",
                "rel_path": "../external/notes.md",
                "content": "hacked",
                "expected_sha256": null
            }))
            .await,
    )
    .clone();
    assert_eq!(rel_traversal_write["code"], "path_outside_root");

    // 4. fs_read_image succeeds for external absolute image paths.
    let img = expect_ok(
        &core
            .rpc(json!({
                "type": "fs_read_image",
                "session_key": "local:0simabs1",
                "rel_path": canon_ext_png
            }))
            .await,
    )
    .clone();
    assert_eq!(img["mime"], "image/png");
    assert_eq!(img["rel_path"], canon_ext_png);

    // 5. open_artifact_ticket serves both scratch and external absolute .html files with full CSP isolation.
    let http = reqwest::Client::builder()
        .no_proxy()
        .build()
        .expect("http client");
    for (path, expected_body) in [
        (&canon_scratch_html, "Updated Jahreszeiten"),
        (&canon_ext_html, "External Report"),
    ] {
        let ticket = expect_ok(
            &core
                .rpc(json!({
                    "type": "open_artifact_ticket",
                    "session_key": "local:0simabs1",
                    "target": { "kind": "file", "path": path },
                    "enable_pointing_overlay": true
                }))
                .await,
        )
        .clone();
        assert_eq!(ticket["content_kind"], "html");
        let resp = http
            .get(ticket["sandbox_url"].as_str().unwrap())
            .send()
            .await
            .expect("fetch sandbox html");
        assert_eq!(resp.status(), 200);
        let csp = resp
            .headers()
            .get("content-security-policy")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        assert!(csp.contains("default-src 'none'"), "strict CSP required: {csp}");
        assert!(csp.contains("connect-src 'none'"), "strict CSP required: {csp}");
        assert!(resp.text().await.unwrap().contains(expected_body));
    }

    // 6. resolve_transcript_paths literal mode resolves filenames with `:line` literally without line-ref fallback.
    let report_plain = external_dir.join("report.md");
    let report_colon = external_dir.join("report.md:12");
    std::fs::write(&report_plain, "# Plain\n").unwrap();
    std::fs::write(&report_colon, "# Colon\n").unwrap();
    let canon_report_plain = std::fs::canonicalize(&report_plain)
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let canon_report_colon = std::fs::canonicalize(&report_colon)
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let literal_both = expect_ok(
        &core
            .rpc(json!({
                "type": "resolve_transcript_paths",
                "session_key": "local:0simabs1",
                "candidates": [report_colon.to_string_lossy()],
                "literal": true
            }))
            .await,
    )
    .clone();
    assert_eq!(literal_both["matches"][0]["best"]["rel_path"], canon_report_colon);
    assert!(literal_both["matches"][0]["best"]["line"].is_null());

    std::fs::remove_file(&report_colon).unwrap();
    let literal_missing = expect_ok(
        &core
            .rpc(json!({
                "type": "resolve_transcript_paths",
                "session_key": "local:0simabs1",
                "candidates": [report_colon.to_string_lossy()],
                "literal": true
            }))
            .await,
    )
    .clone();
    assert!(literal_missing["matches"][0]["best"].is_null());

    let non_literal = expect_ok(
        &core
            .rpc(json!({
                "type": "resolve_transcript_paths",
                "session_key": "local:0simabs1",
                "candidates": [report_colon.to_string_lossy()]
            }))
            .await,
    )
    .clone();
    assert_eq!(non_literal["matches"][0]["best"]["rel_path"], canon_report_plain);
    assert_eq!(non_literal["matches"][0]["best"]["line"], 12);

    // 7. Remote SSH targets still fail cleanly with unsupported_remote.
    let remote_read = expect_err(
        &core
            .rpc(json!({
                "type": "fs_read",
                "host_id": "ssh:devbox",
                "project_root": "/srv/repo",
                "rel_path": canon_ext_md
            }))
            .await,
    )
    .clone();
    assert_eq!(remote_read["code"], "unsupported_remote");
}

#[tokio::test]
async fn local_live_session_enriches_missing_history_timestamps_from_log_jsonl() {
    let dir = TempDir::new("ts-fallback-0106");
    let state_dir = dir.path().join("state");
    let data_dir = dir.path().join("data");
    let sessions_v1 = data_dir.join("sessions-v1");
    let project_dir = dir.path().join("project");
    std::fs::create_dir_all(&state_dir).unwrap();
    std::fs::create_dir_all(&sessions_v1).unwrap();
    std::fs::create_dir_all(&project_dir).unwrap();

    let handle = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0simts0106")
            .with_project_path(project_dir.to_string_lossy())
            .with_title("Polytoken 0.10.6 Timestamp Fallback"),
    )
    .await
    .expect("start simulator");

    // Simulate Polytoken 0.10.6 /history: emitted_at is None on assistant_message
    // and turn_outcome_v1 is non_public (absent from /history).
    let history: Vec<pt_wire::PublicHistoryItemV1> = vec![
        serde_json::from_value(json!({
            "raw_index": 0,
            "lineage": "AAAAAAAAAAAAAAAAAAAAAA",
            "attribution": { "provenance": "captured", "secret_coverage": "current_inventory" },
            "prompt_id": "p-ts-1",
            "emitted_at": null,
            "body": { "type": "user_message", "content": { "text": "Hello", "truncated": false } }
        }))
        .unwrap(),
        serde_json::from_value(json!({
            "raw_index": 1,
            "lineage": "AAAAAAAAAAAAAAAAAAAAAA",
            "attribution": { "provenance": "captured", "secret_coverage": "current_inventory" },
            "prompt_id": "p-ts-1",
            "emitted_at": null,
            "body": {
                "type": "assistant_message",
                "blocks": [{ "type": "text", "text": { "text": "World", "truncated": false } }]
            }
        }))
        .unwrap(),
        serde_json::from_value(json!({
            "raw_index": 3,
            "lineage": "AAAAAAAAAAAAAAAAAAAAAA",
            "attribution": { "provenance": "captured", "secret_coverage": "current_inventory" },
            "prompt_id": "p-ts-2",
            "emitted_at": null,
            "body": { "type": "user_message", "content": { "text": "Follow-up", "truncated": false } }
        }))
        .unwrap(),
        serde_json::from_value(json!({
            "raw_index": 4,
            "lineage": "AAAAAAAAAAAAAAAAAAAAAA",
            "attribution": { "provenance": "captured", "secret_coverage": "current_inventory" },
            "prompt_id": "p-ts-2",
            "emitted_at": null,
            "body": {
                "type": "assistant_message",
                "blocks": [{ "type": "text", "text": { "text": "Follow-up reply", "truncated": false } }]
            }
        }))
        .unwrap(),
    ];
    handle.controller().set_history(history);

    let session_dir = handle
        .write_session_files(&sessions_v1)
        .expect("write session files");
    std::fs::write(session_dir.join("format.json"), r#"{"format_version":1}"#).unwrap();

    let log_jsonl = [
        json!({
            "index": 0,
            "lineage": "AAAAAAAAAAAAAAAAAAAAAA",
            "committed_at": "2026-12-20T15:00:00Z",
            "prompt_id": "p-ts-1",
            "public_payload": {
                "state": "present",
                "item": {
                    "raw_index": 0,
                    "lineage": "AAAAAAAAAAAAAAAAAAAAAA",
                    "prompt_id": "p-ts-1",
                    "emitted_at": null,
                    "body": { "type": "user_message", "content": { "text": "Hello", "truncated": false } }
                }
            }
        })
        .to_string(),
        json!({
            "index": 1,
            "lineage": "AAAAAAAAAAAAAAAAAAAAAA",
            "committed_at": "2026-12-20T15:00:04Z",
            "prompt_id": "p-ts-1",
            "public_payload": {
                "state": "present",
                "item": {
                    "raw_index": 1,
                    "lineage": "AAAAAAAAAAAAAAAAAAAAAA",
                    "prompt_id": "p-ts-1",
                    "emitted_at": null,
                    "body": {
                        "type": "assistant_message",
                        "blocks": [{ "type": "text", "text": { "text": "World", "truncated": false } }]
                    }
                }
            }
        })
        .to_string(),
        json!({
            "index": 2,
            "lineage": "AAAAAAAAAAAAAAAAAAAAAA",
            "committed_at": "2026-12-20T15:00:05Z",
            "prompt_id": "p-ts-1",
            "message": {
                "type": "turn_outcome_v1",
                "prompt_id": "p-ts-1",
                "outcome": "completed",
                "ended_at": "2026-12-20T15:00:06Z"
            },
            "public_payload": { "state": "non_public", "reason": "internal_lifecycle" }
        })
        .to_string(),
        json!({
            "index": 3,
            "lineage": "AAAAAAAAAAAAAAAAAAAAAA",
            "committed_at": "2026-12-20T15:01:00Z",
            "prompt_id": "p-ts-2",
            "public_payload": {
                "state": "present",
                "item": {
                    "raw_index": 3,
                    "lineage": "AAAAAAAAAAAAAAAAAAAAAA",
                    "prompt_id": "p-ts-2",
                    "emitted_at": null,
                    "body": { "type": "user_message", "content": { "text": "Follow-up", "truncated": false } }
                }
            }
        })
        .to_string(),
        json!({
            "index": 4,
            "lineage": "AAAAAAAAAAAAAAAAAAAAAA",
            "committed_at": "2026-12-20T15:01:09Z",
            "prompt_id": "p-ts-2",
            "public_payload": {
                "state": "present",
                "item": {
                    "raw_index": 4,
                    "lineage": "AAAAAAAAAAAAAAAAAAAAAA",
                    "prompt_id": "p-ts-2",
                    "emitted_at": null,
                    "body": {
                        "type": "assistant_message",
                        "blocks": [{ "type": "text", "text": { "text": "Follow-up reply", "truncated": false } }]
                    }
                }
            }
        })
        .to_string(),
    ]
    .join("\n");
    std::fs::write(session_dir.join("log.jsonl"), format!("{log_jsonl}\n")).unwrap();

    let core = Core::with_options(core_options(&state_dir, &data_dir))
        .await
        .expect("create core");
    let _boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await);

    let sub = expect_ok(
        &core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": "local:0simts0106"
            }))
            .await,
    )
    .clone();
    let transcript = sub["transcript"].as_array().expect("transcript array");
    assert_eq!(transcript.len(), 2);

    let expected_t1 = pt_client::parse_rfc3339_ms("2026-12-20T15:00:06Z").unwrap();
    let expected_t2 = pt_client::parse_rfc3339_ms("2026-12-20T15:01:09Z").unwrap();
    assert_eq!(transcript[0]["turn_id"], json!("p-ts-1"));
    assert_eq!(transcript[0]["ended_at_ms"], json!(expected_t1));
    assert_eq!(transcript[1]["turn_id"], json!("p-ts-2"));
    assert_eq!(transcript[1]["ended_at_ms"], json!(expected_t2));
}

#[tokio::test]
async fn core_rpc_watch_lifecycle_and_ssh_unsupported_remote() {
    let mk_tmp = |label: &str| {
        let dir = std::env::temp_dir().join(format!(
            "pt-watcher-{label}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    };
    let (root, state_dir, data_dir) = (mk_tmp("rpc"), mk_tmp("state"), mk_tmp("data"));
    std::fs::write(root.join("readme.md"), "hello\n").unwrap();
    let core = Core::with_options(CoreOptions {
        state_dir_override: Some(state_dir.clone()),
        polytoken_data_dir_override: Some(data_dir.clone()),
        ..Default::default()
    })
    .await
    .unwrap();

    let ssh = core
        .rpc(serde_json::json!({ "type": "fs_watch_start", "host_id": "ssh:mac", "project_root": "/srv", "paths": [""] }))
        .await;
    assert_eq!(
        (ssh["ok"].as_bool(), ssh["error"]["code"].as_str()),
        (Some(false), Some("unsupported_remote"))
    );

    let esc = core
        .rpc(serde_json::json!({ "type": "fs_watch_start", "host_id": "local", "project_root": root.to_string_lossy(), "paths": ["../x"] }))
        .await;
    assert_eq!(
        (esc["ok"].as_bool(), esc["error"]["code"].as_str()),
        (Some(false), Some("path_outside_root"))
    );

    let start = core
        .rpc(serde_json::json!({ "type": "fs_watch_start", "host_id": "local", "project_root": root.to_string_lossy(), "paths": ["", "readme.md"] }))
        .await;
    assert_eq!(start["ok"], true);
    let (wid, stream) = (
        start["data"]["watch_id"].as_str().unwrap(),
        start["data"]["stream_name"].as_str().unwrap(),
    );
    let mut sub = core.streams().subscribe(stream);
    assert_eq!(
        core.rpc(serde_json::json!({ "type": "fs_watch_update", "watch_id": wid, "paths": ["readme.md"] }))
            .await["ok"],
        true
    );
    assert_eq!(
        core.rpc(serde_json::json!({ "type": "fs_watch_stop", "watch_id": wid }))
            .await["ok"],
        true
    );
    assert!(matches!(
        tokio::time::timeout(Duration::from_secs(2), sub.recv())
            .await
            .unwrap(),
        Some(pt_core::StreamFrame::Closed { .. })
    ));
    let _ = std::fs::remove_dir_all(&root);
    let _ = std::fs::remove_dir_all(&state_dir);
    let _ = std::fs::remove_dir_all(&data_dir);
}

#[tokio::test]
async fn core_rpc_remote_watch_events_overflow_and_reconnect_rescan() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex as StdMutex};

    use pt_bridge::{FsWatchEvent, FsWatchEventKind, StreamFrame};
    use pt_fleet::{
        BoxFuture, FleetError, HostFs, LocalHostFs, SshExecStream, SshOutput, SshRunner,
        TunnelStream,
    };
    use pt_host::{
        read_frame, write_ready_marker, ControlRequest, ControlResponse, Frame, FrameKind,
        FrameWriter, FsWatcherManager, HelperEvent, HelperWireError, StreamHub, StreamSubscription,
        HELPER_PROTOCOL_VERSION, MAX_FRAME_BYTES,
    };

    enum MockControl {
        InjectOverflowRescan(String),
        ForceDisconnect,
    }

    struct MockHelperSshRunner {
        spawn_count: Arc<AtomicUsize>,
        control_tx: Arc<StdMutex<Option<tokio::sync::mpsc::UnboundedSender<MockControl>>>>,
        last_remote_watch_id: Arc<StdMutex<Option<String>>>,
    }

    impl SshRunner for MockHelperSshRunner {
        fn run_command<'a>(
            &'a self,
            _alias: &'a str,
            _command: &'a str,
        ) -> BoxFuture<'a, Result<SshOutput, FleetError>> {
            Box::pin(async {
                Ok(SshOutput {
                    status: Some(0),
                    stdout: String::new(),
                    stderr: String::new(),
                })
            })
        }

        fn open_tunnel<'a>(
            &'a self,
            _alias: &'a str,
            _port: u16,
        ) -> BoxFuture<'a, Result<Box<dyn TunnelStream>, FleetError>> {
            Box::pin(async { Err(FleetError::Ssh("not used in test".into())) })
        }

        fn spawn_exec_stream<'a>(
            &'a self,
            alias: &'a str,
            _script: &'a str,
        ) -> BoxFuture<'a, Result<SshExecStream, FleetError>> {
            let alias = alias.to_string();
            let spawn_count = Arc::clone(&self.spawn_count);
            let control_tx_slot = Arc::clone(&self.control_tx);
            let last_remote_watch_id = Arc::clone(&self.last_remote_watch_id);
            Box::pin(async move {
                if alias == "no-helper" {
                    return Err(FleetError::Ssh(
                        "duplex exec stream not supported in test".into(),
                    ));
                }

                spawn_count.fetch_add(1, Ordering::SeqCst);
                let (client_read, mut server_write) = tokio::io::duplex(256 * 1024);
                let (mut server_read, client_write) = tokio::io::duplex(256 * 1024);
                let (ctrl_tx, mut ctrl_rx) = tokio::sync::mpsc::unbounded_channel::<MockControl>();
                *control_tx_slot.lock().unwrap() = Some(ctrl_tx);

                tokio::spawn(async move {
                    if write_ready_marker(&mut server_write, HELPER_PROTOCOL_VERSION)
                        .await
                        .is_err()
                    {
                        return;
                    }
                    let (writer, writer_handle) = FrameWriter::spawn(server_write, MAX_FRAME_BYTES);
                    let streams = StreamHub::new();
                    let watchers = Arc::new(FsWatcherManager::with_debounce(
                        streams.clone(),
                        Duration::from_millis(60),
                    ));
                    let mut forwarders: Vec<tokio::task::JoinHandle<()>> = Vec::new();

                    loop {
                        tokio::select! {
                            ctrl = ctrl_rx.recv() => {
                                match ctrl {
                                    Some(MockControl::InjectOverflowRescan(remote_wid)) => {
                                        let ev = HelperEvent::FsWatchOverflowRescan { watch_id: remote_wid };
                                        if let Ok(frame) = Frame::json(FrameKind::Event, 0, &ev) {
                                            let _ = writer.send_high(frame).await;
                                        }
                                    }
                                    Some(MockControl::ForceDisconnect) => {
                                        break;
                                    }
                                    None => {}
                                }
                            }
                            frame_res = read_frame(&mut server_read, MAX_FRAME_BYTES) => {
                                let Ok(Some(frame)) = frame_res else {
                                    break;
                                };
                                if frame.kind != FrameKind::ControlRequest {
                                    continue;
                                }
                                let req: ControlRequest = match serde_json::from_slice(&frame.payload) {
                                    Ok(r) => r,
                                    Err(_) => break,
                                };
                                let mut pending_fwd = None;
                                let result: Result<ControlResponse, HelperWireError> = match req {
                                    ControlRequest::Hello { .. } => Ok(ControlResponse::Hello {
                                        protocol_version: HELPER_PROTOCOL_VERSION,
                                        pid: std::process::id(),
                                        os: std::env::consts::OS.to_string(),
                                        arch: std::env::consts::ARCH.to_string(),
                                        home_dir: None,
                                        config_root: None,
                                    }),
                                    ControlRequest::FsReadText { root, rel_path, max_bytes } => LocalHostFs
                                        .read_text(Path::new(&root), &rel_path, max_bytes)
                                        .await
                                        .map(ControlResponse::FsReadText)
                                        .map_err(HelperWireError::from),
                                    ControlRequest::FsWriteTextCas {
                                        root,
                                        rel_path,
                                        content,
                                        expected_sha256,
                                    } => LocalHostFs
                                        .write_text_cas(
                                            Path::new(&root),
                                            &rel_path,
                                            &content,
                                            expected_sha256.as_deref(),
                                        )
                                        .await
                                        .map(ControlResponse::FsWriteTextCas)
                                        .map_err(HelperWireError::from),
                                    ControlRequest::FsWatchStart { root, paths } => {
                                        let w = Arc::clone(&watchers);
                                        let s = streams.clone();
                                        let r = PathBuf::from(root);
                                        match tokio::task::spawn_blocking(move || {
                                            let resp = w.start("local", &r, &paths)?;
                                            let sub = s.subscribe(&resp.stream_name);
                                            Ok::<_, pt_host::WatcherError>((resp, sub))
                                        })
                                        .await
                                        .unwrap()
                                        {
                                            Ok((resp, sub)) => {
                                                *last_remote_watch_id.lock().unwrap() =
                                                    Some(resp.watch_id.clone());
                                                pending_fwd = Some((resp.watch_id.clone(), sub));
                                                Ok(ControlResponse::FsWatch(resp))
                                            }
                                            Err(err) => Err(HelperWireError::from(err)),
                                        }
                                    }
                                    ControlRequest::FsWatchUpdate { watch_id, paths } => {
                                        let w = Arc::clone(&watchers);
                                        tokio::task::spawn_blocking(move || w.update(&watch_id, &paths))
                                            .await
                                            .unwrap()
                                            .map(|()| ControlResponse::Ok)
                                            .map_err(HelperWireError::from)
                                    }
                                    ControlRequest::FsWatchStop { watch_id } => {
                                        let w = Arc::clone(&watchers);
                                        tokio::task::spawn_blocking(move || w.stop(&watch_id))
                                            .await
                                            .unwrap()
                                            .map(|()| ControlResponse::Ok)
                                            .map_err(HelperWireError::from)
                                    }
                                    _ => Err(HelperWireError::Unsupported {
                                        message: "unsupported in mock".to_string(),
                                    }),
                                };
                                let reply = match result {
                                    Ok(resp) => Frame::json(FrameKind::ControlResponse, frame.id, &resp).unwrap(),
                                    Err(err) => Frame::json(FrameKind::ControlError, frame.id, &err).unwrap(),
                                };
                                if writer.send_high(reply).await.is_err() {
                                    break;
                                }
                                if let Some((wid, mut sub)) = pending_fwd {
                                    let w_clone = writer.clone();
                                    forwarders.push(tokio::spawn(async move {
                                        while let Some(sf) = sub.recv().await {
                                            let ev = match sf {
                                                StreamFrame::Json { data, .. } => {
                                                    match serde_json::from_value::<FsWatchEvent>(data) {
                                                        Ok(payload) => HelperEvent::FsWatch {
                                                            watch_id: wid.clone(),
                                                            payload,
                                                        },
                                                        Err(_) => HelperEvent::FsWatchOverflowRescan {
                                                            watch_id: wid.clone(),
                                                        },
                                                    }
                                                }
                                                StreamFrame::Overflow { .. } => {
                                                    HelperEvent::FsWatchOverflowRescan {
                                                        watch_id: wid.clone(),
                                                    }
                                                }
                                                StreamFrame::Closed { .. } => break,
                                                StreamFrame::Bytes { .. } => continue,
                                            };
                                            if let Ok(f) = Frame::json(FrameKind::Event, 0, &ev) {
                                                if w_clone.send_high(f).await.is_err() {
                                                    break;
                                                }
                                            }
                                        }
                                    }));
                                }
                            }
                        }
                    }

                    for h in forwarders {
                        h.abort();
                    }
                    let _ = watchers.stop_all();
                    writer.mark_closed();
                    drop(writer);
                    writer_handle.abort();
                });

                Ok(SshExecStream::from_parts(
                    Box::new(client_read),
                    Box::new(client_write),
                ))
            })
        }
    }

    async fn recv_watch_event(
        sub: &mut StreamSubscription,
        timeout: Duration,
    ) -> Option<FsWatchEvent> {
        match tokio::time::timeout(timeout, sub.recv()).await.ok()?? {
            StreamFrame::Json { data, .. } => serde_json::from_value(data).ok(),
            _ => None,
        }
    }

    let tmp = TempDir::new("h6-remote-watch");
    let state_dir = tmp.path().join("state");
    let data_dir = tmp.path().join("data");
    let repo = tmp.path().join("remote-repo");
    let src = repo.join("src");
    std::fs::create_dir_all(&state_dir).unwrap();
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&src).unwrap();
    std::fs::write(src.join("open.rs"), "fn v1() {}\n").unwrap();

    let spawn_count = Arc::new(AtomicUsize::new(0));
    let control_tx = Arc::new(StdMutex::new(None));
    let last_remote_watch_id = Arc::new(StdMutex::new(None));
    let runner = Arc::new(MockHelperSshRunner {
        spawn_count: Arc::clone(&spawn_count),
        control_tx: Arc::clone(&control_tx),
        last_remote_watch_id: Arc::clone(&last_remote_watch_id),
    });

    let core = Core::with_ssh_runner(core_options(&state_dir, &data_dir), runner)
        .await
        .expect("core");
    expect_ok(
        &core
            .rpc(json!({
                "type": "configure_ssh_hosts",
                "hosts": [
                    { "alias": "devbox" },
                    { "alias": "no-helper" }
                ]
            }))
            .await,
    );

    let repo_str = repo.to_string_lossy().into_owned();

    // 1. Host without helper degrades cleanly to unsupported_remote.
    let missing_resp = core
        .rpc(json!({
            "type": "fs_watch_start",
            "host_id": "ssh:no-helper",
            "project_root": &repo_str,
            "paths": ["src"]
        }))
        .await;
    let missing_err = expect_err(&missing_resp);
    assert_eq!(missing_err["code"], json!("unsupported_remote"));

    // 2. Start remote watch on ssh:devbox for folder "src" and open file "src/open.rs".
    let initial_read = core
        .rpc(json!({
            "type": "fs_read",
            "host_id": "ssh:devbox",
            "project_root": &repo_str,
            "rel_path": "src/open.rs"
        }))
        .await;
    let initial_sha = expect_ok(&initial_read)["sha256"]
        .as_str()
        .unwrap()
        .to_string();

    let start_resp = core
        .rpc(json!({
            "type": "fs_watch_start",
            "host_id": "ssh:devbox",
            "project_root": &repo_str,
            "paths": ["src", "src/open.rs"]
        }))
        .await;
    let start = expect_ok(&start_resp);
    let watch_id = start["watch_id"].as_str().unwrap().to_string();
    let stream_name = start["stream_name"].as_str().unwrap().to_string();
    let mut sub = core.streams().subscribe(&stream_name);
    assert_eq!(spawn_count.load(Ordering::SeqCst), 1);

    // Drain any retroactive macOS FSEvents from setup.
    while recv_watch_event(&mut sub, Duration::from_millis(200))
        .await
        .is_some()
    {}

    // 3. External edit triggers live Changed event, clean fs_read reload, and CAS dirty conflict.
    std::fs::write(src.join("open.rs"), "fn v2() {}\n").unwrap();
    let ev = recv_watch_event(&mut sub, Duration::from_secs(3))
        .await
        .expect("expected modify event");
    assert!(matches!(ev.kind, FsWatchEventKind::Changed | FsWatchEventKind::Created));
    assert!(ev.paths.contains(&"src/open.rs".to_string()), "ev={ev:?}");

    let reloaded_resp = core
        .rpc(json!({
            "type": "fs_read",
            "host_id": "ssh:devbox",
            "project_root": &repo_str,
            "rel_path": "src/open.rs"
        }))
        .await;
    let reloaded = expect_ok(&reloaded_resp);
    assert_eq!(reloaded["content"], json!("fn v2() {}\n"));
    let v2_sha = reloaded["sha256"].as_str().unwrap().to_string();

    let conflict_resp = core
        .rpc(json!({
            "type": "fs_write",
            "host_id": "ssh:devbox",
            "project_root": &repo_str,
            "rel_path": "src/open.rs",
            "content": "fn dirty() {}\n",
            "expected_sha256": &initial_sha
        }))
        .await;
    let conflict = expect_err(&conflict_resp);
    assert_eq!(conflict["code"], json!("file_conflict"));
    assert_eq!(conflict["raw"]["current_hash"], json!(v2_sha));

    // 4. Folder create & delete events arrive over core.streams().
    std::fs::write(src.join("new.txt"), "hi\n").unwrap();
    let created = recv_watch_event(&mut sub, Duration::from_secs(3))
        .await
        .expect("expected create event");
    assert!(created.paths.contains(&"src/new.txt".to_string()), "created={created:?}");

    std::fs::remove_file(src.join("new.txt")).unwrap();
    let removed = recv_watch_event(&mut sub, Duration::from_secs(3))
        .await
        .expect("expected remove event");
    assert_eq!(removed.kind, FsWatchEventKind::Removed);
    assert!(removed.paths.contains(&"src/new.txt".to_string()), "removed={removed:?}");

    // 5. Overflow rescan event from helper forwards as FsWatchEventKind::Rescan.
    let remote_wid = last_remote_watch_id.lock().unwrap().clone().unwrap();
    control_tx
        .lock()
        .unwrap()
        .as_ref()
        .unwrap()
        .send(MockControl::InjectOverflowRescan(remote_wid))
        .unwrap();
    let overflow = recv_watch_event(&mut sub, Duration::from_secs(3))
        .await
        .expect("expected overflow rescan event");
    assert_eq!(overflow.kind, FsWatchEventKind::Rescan);

    // 6. Disconnect triggers automatic reconnect, re-arms watch, and emits Rescan on the same stream.
    control_tx
        .lock()
        .unwrap()
        .as_ref()
        .unwrap()
        .send(MockControl::ForceDisconnect)
        .unwrap();
    let reconnect_rescan = recv_watch_event(&mut sub, Duration::from_secs(5))
        .await
        .expect("expected rescan event after helper reconnect");
    assert_eq!(reconnect_rescan.kind, FsWatchEventKind::Rescan);
    assert!(
        spawn_count.load(Ordering::SeqCst) >= 2,
        "helper must have reconnected"
    );

    // Drain any retroactive FSEvents from re-armed watch.
    while recv_watch_event(&mut sub, Duration::from_millis(200))
        .await
        .is_some()
    {}

    // Live events continue arriving on the SAME stream after reconnect!
    std::fs::write(src.join("open.rs"), "fn v3_after_reconnect() {}\n").unwrap();
    let after_reconnect = recv_watch_event(&mut sub, Duration::from_secs(3))
        .await
        .expect("expected modify event after reconnect");
    assert!(matches!(
        after_reconnect.kind,
        FsWatchEventKind::Changed | FsWatchEventKind::Created
    ));
    assert!(
        after_reconnect.paths.contains(&"src/open.rs".to_string()),
        "after_reconnect={after_reconnect:?}"
    );

    // 7. fs_watch_update and fs_watch_stop work on the stable local watch_id.
    expect_ok(
        &core
            .rpc(json!({
                "type": "fs_watch_update",
                "watch_id": &watch_id,
                "paths": ["src/open.rs"]
            }))
            .await,
    );
    expect_ok(
        &core
            .rpc(json!({
                "type": "fs_watch_stop",
                "watch_id": &watch_id
            }))
            .await,
    );
    assert!(matches!(
        tokio::time::timeout(Duration::from_secs(2), sub.recv())
            .await
            .unwrap(),
        Some(StreamFrame::Closed { .. })
    ));
}

#[tokio::test]
async fn core_rpc_ssh_prompt_history_and_record_accepted_via_helper() {
    use pt_fleet::{
        BoxFuture, FleetError, SshExecStream, SshOutput, SshRunner, TunnelStream,
    };
    use pt_host::prompt_history::{PromptHistoryStore, PROMPT_HISTORY_DIR_NAME};
    use pt_host::{
        read_frame, write_ready_marker, ControlRequest, ControlResponse, Frame, FrameKind,
        FrameWriter, HelperWireError, HELPER_PROTOCOL_VERSION, MAX_FRAME_BYTES,
    };
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    struct PromptHistorySshRunner {
        remote_config_dir: PathBuf,
        remote_data_dir_devbox: PathBuf,
        remote_data_dir_no_helper: PathBuf,
        devbox_session_id: String,
        no_helper_session_id: String,
        helper_spawn_count: Arc<AtomicUsize>,
    }

    impl SshRunner for PromptHistorySshRunner {
        fn run_command<'a>(
            &'a self,
            alias: &'a str,
            command: &'a str,
        ) -> BoxFuture<'a, Result<SshOutput, FleetError>> {
            let alias = alias.to_string();
            let command = command.to_string();
            let devbox_sid = self.devbox_session_id.clone();
            let no_helper_sid = self.no_helper_session_id.clone();
            let remote_data_dir = if alias == "devbox" {
                self.remote_data_dir_devbox.clone()
            } else {
                self.remote_data_dir_no_helper.clone()
            };
            Box::pin(async move {
                if command.contains(" new --no-attach") {
                    let sid = if alias == "devbox" {
                        devbox_sid
                    } else {
                        no_helper_sid
                    };
                    return Ok(SshOutput {
                        status: Some(0),
                        stdout: format!("session_id: {sid}\n"),
                        stderr: String::new(),
                    });
                }
                // Run the discovery shell script locally against our isolated remote_data_dir.
                let out = tokio::process::Command::new("/bin/sh")
                    .arg("-c")
                    .arg(&command)
                    .env("POLYTOKEN_DATA_PATH", &remote_data_dir)
                    .output()
                    .await
                    .map_err(|err| FleetError::Ssh(err.to_string()))?;
                Ok(SshOutput {
                    status: out.status.code(),
                    stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
                    stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
                })
            })
        }

        fn open_tunnel<'a>(
            &'a self,
            _alias: &'a str,
            port: u16,
        ) -> BoxFuture<'a, Result<Box<dyn TunnelStream>, FleetError>> {
            Box::pin(async move {
                let stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
                    .await
                    .map_err(|err| FleetError::Ssh(err.to_string()))?;
                Ok(Box::new(stream) as Box<dyn TunnelStream>)
            })
        }

        fn spawn_exec_stream<'a>(
            &'a self,
            alias: &'a str,
            _script: &'a str,
        ) -> BoxFuture<'a, Result<SshExecStream, FleetError>> {
            let alias = alias.to_string();
            let remote_config_dir = self.remote_config_dir.clone();
            let helper_spawn_count = Arc::clone(&self.helper_spawn_count);
            Box::pin(async move {
                if alias == "no-helper" {
                    return Err(FleetError::Ssh(
                        "duplex exec stream not supported in test".into(),
                    ));
                }

                helper_spawn_count.fetch_add(1, Ordering::SeqCst);
                let (client_read, mut server_write) = tokio::io::duplex(64 * 1024);
                let (mut server_read, client_write) = tokio::io::duplex(64 * 1024);

                tokio::spawn(async move {
                    if write_ready_marker(&mut server_write, HELPER_PROTOCOL_VERSION)
                        .await
                        .is_err()
                    {
                        return;
                    }
                    let (writer, writer_handle) = FrameWriter::spawn(server_write, MAX_FRAME_BYTES);
                    let store = PromptHistoryStore::new(Some(
                        remote_config_dir.join(PROMPT_HISTORY_DIR_NAME),
                    ));

                    while let Ok(Some(frame)) = read_frame(&mut server_read, MAX_FRAME_BYTES).await
                    {
                        if frame.kind != FrameKind::ControlRequest {
                            continue;
                        }
                        let req: ControlRequest = match serde_json::from_slice(&frame.payload) {
                            Ok(r) => r,
                            Err(_) => break,
                        };
                        let result: Result<ControlResponse, HelperWireError> = match req {
                            ControlRequest::Hello { .. } => Ok(ControlResponse::Hello {
                                protocol_version: HELPER_PROTOCOL_VERSION,
                                pid: std::process::id(),
                                os: std::env::consts::OS.to_string(),
                                arch: std::env::consts::ARCH.to_string(),
                                home_dir: None,
                                config_root: Some(
                                    remote_config_dir.to_string_lossy().into_owned(),
                                ),
                            }),
                            ControlRequest::PromptHistoryRead { project_path, .. } => {
                                let resp = store.read(std::path::Path::new(&project_path));
                                Ok(ControlResponse::PromptHistoryRead(resp))
                            }
                            ControlRequest::PromptHistoryAppend {
                                project_path,
                                prompt,
                                entry_id,
                                ..
                            } => store
                                .append_with_entry_id(
                                    std::path::Path::new(&project_path),
                                    &prompt,
                                    entry_id.as_deref(),
                                )
                                .map(ControlResponse::PromptHistoryAppend)
                                .map_err(|err| HelperWireError::Io {
                                    message: err.message,
                                }),
                            other => Err(HelperWireError::Unsupported {
                                message: format!("unexpected request: {other:?}"),
                            }),
                        };
                        let out = match result {
                            Ok(resp) => Frame::json(FrameKind::ControlResponse, frame.id, &resp),
                            Err(err) => Frame::json(FrameKind::ControlError, frame.id, &err),
                        };
                        if let Ok(out_frame) = out {
                            if writer.send_high(out_frame).await.is_err() {
                                break;
                            }
                        }
                    }
                    writer.mark_closed();
                    drop(writer);
                    let _ = writer_handle.await;
                });

                Ok(SshExecStream::from_parts(
                    Box::new(client_read),
                    Box::new(client_write),
                ))
            })
        }
    }

    let tmp = TempDir::new("ssh-prompt-history");
    let state_dir = tmp.path().join("state");
    let local_data_dir = tmp.path().join("local-data");
    let remote_config_dir = tmp.path().join("remote-config");
    let remote_data_dir_devbox = tmp.path().join("remote-data-devbox");
    let remote_data_dir_no_helper = tmp.path().join("remote-data-no-helper");
    let remote_project = tmp.path().join("remote-project");
    for dir in [
        &state_dir,
        &local_data_dir,
        &remote_config_dir,
        &remote_data_dir_devbox.join("sessions-v1"),
        &remote_data_dir_no_helper.join("sessions-v1"),
        &remote_project,
    ] {
        std::fs::create_dir_all(dir).unwrap();
    }

    let devbox_sim = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0sshhist01")
            .with_project_path(remote_project.to_string_lossy())
            .with_title("Remote Helper Session"),
    )
    .await
    .expect("start devbox sim");
    devbox_sim
        .write_session_files(&remote_data_dir_devbox.join("sessions-v1"))
        .unwrap();

    let no_helper_sim = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0sshhist02")
            .with_project_path(remote_project.to_string_lossy())
            .with_title("Remote Agentless Session"),
    )
    .await
    .expect("start no-helper sim");
    no_helper_sim
        .write_session_files(&remote_data_dir_no_helper.join("sessions-v1"))
        .unwrap();

    let helper_spawn_count = Arc::new(AtomicUsize::new(0));
    let runner = Arc::new(PromptHistorySshRunner {
        remote_config_dir: remote_config_dir.clone(),
        remote_data_dir_devbox: remote_data_dir_devbox.clone(),
        remote_data_dir_no_helper: remote_data_dir_no_helper.clone(),
        devbox_session_id: "0sshhist01".to_string(),
        no_helper_session_id: "0sshhist02".to_string(),
        helper_spawn_count: Arc::clone(&helper_spawn_count),
    });

    let core = Core::with_ssh_runner(core_options(&state_dir, &local_data_dir), runner)
        .await
        .expect("core");
    expect_ok(
        &core
            .rpc(json!({
                "type": "configure_ssh_hosts",
                "hosts": [
                    {
                        "alias": "devbox",
                        "data_path": remote_data_dir_devbox.to_string_lossy()
                    },
                    {
                        "alias": "no-helper",
                        "data_path": remote_data_dir_no_helper.to_string_lossy()
                    }
                ]
            }))
            .await,
    );

    let project_str = remote_project.to_string_lossy().into_owned();

    // 1. Missing-helper SSH host degrades cleanly to `unsupported_remote` for explicit RPCs.
    let missing_read_resp = core
        .rpc(json!({
            "type": "get_prompt_history",
            "host_id": "ssh:no-helper",
            "project_path": &project_str
        }))
        .await;
    let missing_read = expect_err(&missing_read_resp);
    assert_eq!(missing_read["code"], json!("unsupported_remote"));

    let missing_append_resp = core
        .rpc(json!({
            "type": "append_prompt_history",
            "host_id": "ssh:no-helper",
            "project_path": &project_str,
            "text": "should fail cleanly"
        }))
        .await;
    let missing_append = expect_err(&missing_append_resp);
    assert_eq!(missing_append["code"], json!("unsupported_remote"));

    // 2. Helper-backed SSH host serves explicit append + read under the remote config root.
    let appended_resp = core
        .rpc(json!({
            "type": "append_prompt_history",
            "host_id": "ssh:devbox",
            "project_path": &project_str,
            "text": "explicit remote append"
        }))
        .await;
    let appended = expect_ok(&appended_resp);
    assert_eq!(appended["appended"], json!(true));
    assert_eq!(helper_spawn_count.load(Ordering::SeqCst), 1);

    let read_back_resp = core
        .rpc(json!({
            "type": "get_prompt_history",
            "host_id": "ssh:devbox",
            "project_path": &project_str
        }))
        .await;
    let read_back = expect_ok(&read_back_resp);
    assert_eq!(read_back["entries"], json!(["explicit remote append"]));

    // 3. Call site #1 (`create_session` with `initial_prompt`) records into remote history.
    let created_devbox_resp = core
        .rpc(json!({
            "type": "create_session",
            "host_id": "ssh:devbox",
            "project_path": &project_str,
            "initial_prompt": "initial remote prompt"
        }))
        .await;
    let created_devbox = expect_ok(&created_devbox_resp);
    let devbox_key = created_devbox["session"]["session_key"]
        .as_str()
        .expect("devbox session_key")
        .to_string();

    // 4. Call site #2 (`send_prompt`) records into remote history.
    expect_ok(
        &core
            .rpc(json!({
                "type": "send_prompt",
                "session_key": &devbox_key,
                "client_draft_id": "draft-devbox-1",
                "text": "followup remote prompt"
            }))
            .await,
    );

    // Wait briefly for the background FIFO remote recorder to flush both prompts.
    let expected_remote = vec![
        "explicit remote append".to_string(),
        "initial remote prompt".to_string(),
        "followup remote prompt".to_string(),
    ];
    let remote_store =
        PromptHistoryStore::new(Some(remote_config_dir.join(PROMPT_HISTORY_DIR_NAME)));
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if remote_store.read(&remote_project).entries == expected_remote {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "expected remote prompt history {expected_remote:?}, got {:?}",
            remote_store.read(&remote_project).entries
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // Confirm local prompt history store was never polluted by remote SSH prompts.
    let local_store = PromptHistoryStore::from_core_dirs(Some(&local_data_dir), None);
    assert!(local_store.read(&remote_project).entries.is_empty());

    // 5. Missing-helper SSH host still succeeds on `create_session` and `send_prompt`
    //    (graceful degradation: skips history recording without breaking chat).
    let created_agentless_resp = core
        .rpc(json!({
            "type": "create_session",
            "host_id": "ssh:no-helper",
            "project_path": &project_str,
            "initial_prompt": "agentless initial prompt"
        }))
        .await;
    let created_agentless = expect_ok(&created_agentless_resp);
    let agentless_key = created_agentless["session"]["session_key"]
        .as_str()
        .expect("agentless session_key")
        .to_string();

    expect_ok(
        &core
            .rpc(json!({
                "type": "send_prompt",
                "session_key": &agentless_key,
                "client_draft_id": "draft-agentless-1",
                "text": "agentless followup prompt"
            }))
            .await,
    );

    // Ensure no agentless prompts leaked into the devbox or local stores.
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(remote_store.read(&remote_project).entries, expected_remote);
    assert!(local_store.read(&remote_project).entries.is_empty());
}

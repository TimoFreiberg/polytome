use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use pt_bridge::AppMode;
use pt_core::{Core, CoreOptions};
use pt_sim::{SimConfig, SimDaemon, SimReloadBehavior, SimReloadOutcome};
use serde_json::{json, Value};
use uuid::Uuid;

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!("pt-core-reload-{label}-{}", Uuid::new_v4()));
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

async fn start_sim_with_record(data_dir: &Path, session_id: &str) -> pt_sim::SimDaemonHandle {
    let sessions_v1 = data_dir.join("sessions-v1");
    std::fs::create_dir_all(&sessions_v1).expect("create sessions-v1");
    let sim = SimDaemon::start(
        SimConfig::default()
            .with_session_id(session_id)
            .with_project_path(data_dir.to_string_lossy()),
    )
    .await
    .expect("start sim");
    sim.write_session_files(&sessions_v1)
        .expect("write session files");
    sim
}

#[tokio::test]
async fn config_repair_switches_fixture_provider() {
    let root = TempDir::new("fixture-repair");
    let data = root.path().join("data");
    let state = root.path().join("state");
    let config = root.path().join("fixture.json");
    std::fs::write(&config, r#"{"variables":{"provider":"A"}}"#).unwrap();
    let sim = start_sim_with_record(&data, "fixture-repair").await;
    sim.controller().set_reload_behavior(SimReloadBehavior::FixtureProvider {
        path: config.clone(),
    });
    let core = Core::with_options(core_options(&state, &data)).await.unwrap();
    let key = format!("local:{}", sim.session_id());

    let first = core.rpc(json!({"type": "reload_daemon", "session_key": key})).await;
    assert_eq!(expect_ok(&first)["failed"], json!([]));
    assert_eq!(sim.controller().fixture_provider().as_deref(), Some("A"));

    std::fs::write(&config, b"invalid").unwrap();
    let invalid = core.rpc(json!({"type": "reload_daemon", "session_key": key})).await;
    assert_eq!(expect_ok(&invalid)["failed"], json!(["fixture_config"]));
    assert_eq!(sim.controller().fixture_provider().as_deref(), Some("A"));

    std::fs::write(&config, r#"{"variables":{"provider":"B"}}"#).unwrap();
    let repaired = core.rpc(json!({"type": "reload_daemon", "session_key": key})).await;
    assert_eq!(expect_ok(&repaired)["failed"], json!([]));
    assert_eq!(sim.controller().fixture_provider().as_deref(), Some("B"));
    assert_eq!(sim.controller().reload_count(), 3);
}

#[tokio::test]
async fn core_reload_queued_persists_across_session_switch_and_clears_on_completed() {
    let state = TempDir::new("queued-state");
    let data = TempDir::new("queued-data");
    let sim_a = start_sim_with_record(data.path(), "reload-sess-a").await;
    let sim_b = start_sim_with_record(data.path(), "reload-sess-b").await;
    sim_a.controller().set_reload_behavior(SimReloadBehavior::Queued {
        delay_ms: None,
        completion: SimReloadOutcome {
            facets_changed: true,
            ..SimReloadOutcome::default()
        },
        queued_extra_fields: BTreeMap::new(),
    });

    let core = Core::with_options(core_options(state.path(), data.path()))
        .await
        .expect("start core");
    let mut events = core.subscribe();

    let key_a = format!("local:{}", sim_a.session_id());
    let key_b = format!("local:{}", sim_b.session_id());

    // Subscribe to session A
    let snap_a = expect_ok(
        &core
            .rpc(json!({ "type": "subscribe_session", "session_key": key_a }))
            .await,
    )
    .clone();
    assert!(snap_a["header"]["reload_status"].is_null());

    // Trigger reload_daemon (shared coordinator for Settings and /daemon-reload)
    let reload_res = expect_ok(
        &core
            .rpc(json!({ "type": "reload_daemon", "session_key": key_a }))
            .await,
    )
    .clone();
    assert_eq!(reload_res["queued"], true);
    assert_eq!(sim_a.controller().reload_count(), 1);

    // Switch away from A to B (unsubscribes A, subscribes B)
    let _ = expect_ok(
        &core
            .rpc(json!({ "type": "unsubscribe_session", "session_key": key_a }))
            .await,
    );
    let snap_b = expect_ok(
        &core
            .rpc(json!({ "type": "subscribe_session", "session_key": key_b }))
            .await,
    )
    .clone();
    assert!(
        snap_b["header"]["reload_status"].is_null(),
        "session B should not inherit session A's reload status"
    );

    // Switch back to session A -> must still show Waiting for idle!
    let _ = expect_ok(
        &core
            .rpc(json!({ "type": "unsubscribe_session", "session_key": key_b }))
            .await,
    );
    let snap_a_again = expect_ok(
        &core
            .rpc(json!({ "type": "subscribe_session", "session_key": key_a }))
            .await,
    )
    .clone();
    assert_eq!(
        snap_a_again["header"]["reload_status"]["phase"],
        "waiting_for_idle"
    );
    assert_eq!(
        snap_a_again["header"]["reload_status"]["label"],
        "Waiting for idle"
    );

    // Complete queued reload on sim_a -> header status clears to null
    assert!(sim_a.controller().complete_queued_reload());
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if let Ok(ev) = events.recv().await {
                if ev["type"] == "session_header_updated"
                    && ev["session_key"] == key_a
                    && ev["header"]["reload_status"].is_null()
                {
                    break;
                }
            }
        }
    })
    .await
    .expect("session_header_updated cleared reload_status after reload_completed");

    // Verify resubscribing A now has null reload_status
    let _ = expect_ok(
        &core
            .rpc(json!({ "type": "unsubscribe_session", "session_key": key_a }))
            .await,
    );
    let snap_a_final = expect_ok(
        &core
            .rpc(json!({ "type": "subscribe_session", "session_key": key_a }))
            .await,
    )
    .clone();
    assert!(snap_a_final["header"]["reload_status"].is_null());

    drop(core);
    sim_a.shutdown().await;
    sim_b.shutdown().await;
}

#[tokio::test]
async fn core_reload_partial_deferred_unknown_and_retry_flow() {
    let state = TempDir::new("partial-state");
    let data = TempDir::new("partial-data");
    let sim = start_sim_with_record(data.path(), "reload-partial").await;

    let mut extra = BTreeMap::new();
    extra.insert("mystery_field".to_string(), json!("sk-topsecretvalue9999"));
    sim.controller().set_reload_behavior(SimReloadBehavior::ImmediateOutcome(SimReloadOutcome {
        plugins_deferred: true,
        failed: vec!["providers".to_string()],
        failed_details: vec!["provider failed: Bearer secret-bearer-value".to_string()],
        extra_fields: extra,
        ..SimReloadOutcome::default()
    }));

    let core = Core::with_options(core_options(state.path(), data.path()))
        .await
        .expect("start core");
    let mut events = core.subscribe();
    let key = format!("local:{}", sim.session_id());

    let _ = expect_ok(
        &core
            .rpc(json!({ "type": "subscribe_session", "session_key": key }))
            .await,
    );

    let res = expect_ok(
        &core
            .rpc(json!({ "type": "reload_daemon", "session_key": key }))
            .await,
    )
    .clone();
    assert_eq!(res["plugins_deferred"], true);
    assert_eq!(res["failed"], json!(["providers"]));
    assert_eq!(res["unknown_fields"], json!(["mystery_field"]));
    assert!(
        !res["failed_details"][0]
            .as_str()
            .unwrap_or("")
            .contains("secret-bearer-value")
    );

    // Expect redacted SessionUnknownWire + NeedsAttention header update
    let mut saw_unknown = false;
    let mut saw_attention = false;
    tokio::time::timeout(Duration::from_secs(3), async {
        while !(saw_unknown && saw_attention) {
            if let Ok(ev) = events.recv().await {
                if ev["type"] == "session_unknown_wire" && ev["session_key"] == key {
                    let raw = ev["diagnostic"]["raw_json"].as_str().unwrap_or("");
                    assert!(!raw.contains("sk-topsecretvalue9999"));
                    assert!(raw.contains("<redacted>"));
                    saw_unknown = true;
                }
                if ev["type"] == "session_header_updated"
                    && ev["session_key"] == key
                    && ev["header"]["reload_status"]["phase"] == "needs_attention"
                {
                    assert_eq!(
                        ev["header"]["reload_status"]["label"],
                        "Config needs attention"
                    );
                    assert_eq!(ev["header"]["reload_status"]["can_retry"], true);
                    saw_attention = true;
                }
            }
        }
    })
    .await
    .expect("observed redacted unknown wire and needs_attention");

    // Retry succeeds cleanly and removes status
    sim.controller().set_reload_behavior(SimReloadBehavior::Immediate);
    let retry_res = expect_ok(
        &core
            .rpc(json!({ "type": "reload_daemon", "session_key": key }))
            .await,
    )
    .clone();
    assert_eq!(retry_res["queued"], false);
    assert_eq!(retry_res["failed"], json!([]));
    assert_eq!(sim.controller().reload_count(), 2);

    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if let Ok(ev) = events.recv().await {
                if ev["type"] == "session_header_updated"
                    && ev["session_key"] == key
                    && ev["header"]["reload_status"].is_null()
                {
                    break;
                }
            }
        }
    })
    .await
    .expect("retry cleared reload_status");

    drop(core);
    sim.shutdown().await;
}

#[tokio::test]
async fn core_reload_missing_fields_fails_truthfully_and_sets_needs_attention() {
    let state = TempDir::new("decode-state");
    let data = TempDir::new("decode-data");
    let sim = start_sim_with_record(data.path(), "reload-decode-err").await;
    sim.controller().set_reload_behavior(SimReloadBehavior::RawBody {
        status: 200,
        body: json!({ "reloaded": true }),
    });

    let core = Core::with_options(core_options(state.path(), data.path()))
        .await
        .expect("start core");
    let key = format!("local:{}", sim.session_id());

    let _ = expect_ok(
        &core
            .rpc(json!({ "type": "subscribe_session", "session_key": key }))
            .await,
    );

    let err = expect_err(
        &core
            .rpc(json!({ "type": "reload_daemon", "session_key": key }))
            .await,
    )
    .clone();
    assert!(
        err["message"]
            .as_str()
            .unwrap_or("")
            .contains("missing required field"),
        "expected decode error message, got {err}"
    );

    // Resubscribe to verify persisted header status is NeedsAttention
    let _ = expect_ok(
        &core
            .rpc(json!({ "type": "unsubscribe_session", "session_key": key }))
            .await,
    );
    let snap = expect_ok(
        &core
            .rpc(json!({ "type": "subscribe_session", "session_key": key }))
            .await,
    )
    .clone();
    assert_eq!(snap["header"]["reload_status"]["phase"], "needs_attention");
    assert_eq!(
        snap["header"]["reload_status"]["label"],
        "Config needs attention"
    );

    sim.controller().set_reload_behavior(SimReloadBehavior::HttpError {
        status: 409,
        code: "reload_blocked_queued_input".into(),
        message: "blocked Authorization: Bearer fixture-value\nprivate config".into(),
    });
    let reply = core
        .rpc(json!({ "type": "reload_daemon", "session_key": key }))
        .await;
    assert_eq!(expect_err(&reply)["code"], "reload_blocked_queued_input");
    assert!(!reply.to_string().contains("fixture-value"));
    assert!(!reply.to_string().contains("private config"));

    drop(core);
    sim.shutdown().await;
}

#[tokio::test]
async fn core_reload_preserves_sse_needs_attention_and_serializes_concurrent_calls() {
    let state = TempDir::new("race-state");
    let data = TempDir::new("race-data");
    let sim = start_sim_with_record(data.path(), "reload-race").await;

    // HTTP POST /reload returns clean 200 OK, while SSE reload_completed carries an
    // unknown outer field -> HTTP response must NOT clobber the stricter SSE NeedsAttention!
    let mut outer_extra = BTreeMap::new();
    outer_extra.insert("sse_only_unknown".to_string(), json!("Bearer secret-sse-val"));
    sim.controller()
        .set_reload_behavior(SimReloadBehavior::ImmediateOutcome(SimReloadOutcome {
            facets_changed: true,
            outer_event_extra_fields: outer_extra,
            ..SimReloadOutcome::default()
        }));

    let core = Core::with_options(core_options(state.path(), data.path()))
        .await
        .expect("start core");
    let key = format!("local:{}", sim.session_id());

    let _ = expect_ok(
        &core
            .rpc(json!({ "type": "subscribe_session", "session_key": key }))
            .await,
    );

    // Fire two concurrent reload_daemon calls (e.g. Settings + /daemon-reload double-trigger)
    let (r1, r2) = tokio::join!(
        core.rpc(json!({ "type": "reload_daemon", "session_key": key })),
        core.rpc(json!({ "type": "reload_daemon", "session_key": key })),
    );
    let _ = expect_ok(&r1);
    let _ = expect_ok(&r2);
    assert_eq!(sim.controller().reload_count(), 2);

    // Give SSE delivery a brief moment, then resubscribe and verify NeedsAttention was preserved
    tokio::time::sleep(Duration::from_millis(40)).await;
    let _ = expect_ok(
        &core
            .rpc(json!({ "type": "unsubscribe_session", "session_key": key }))
            .await,
    );
    let snap = expect_ok(
        &core
            .rpc(json!({ "type": "subscribe_session", "session_key": key }))
            .await,
    )
    .clone();
    assert_eq!(
        snap["header"]["reload_status"]["phase"], "needs_attention",
        "HTTP 200 must not clobber SSE-derived NeedsAttention: {snap}"
    );
    assert_eq!(
        snap["header"]["reload_status"]["unknown_fields"],
        json!(["sse_only_unknown"])
    );

    drop(core);
    sim.shutdown().await;
}

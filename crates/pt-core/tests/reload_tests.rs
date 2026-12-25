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

#[cfg(unix)]
mod auto_reload_tests {
    use super::*;
    use pt_core::ConfigWatcherStatus;
    use std::os::unix::fs::{symlink, PermissionsExt};

    fn core_options_with_config(
        state_dir: &Path,
        data_dir: &Path,
        config_dir: Option<&Path>,
        polytoken_bin: &Path,
    ) -> CoreOptions {
        CoreOptions {
            app_mode: AppMode::Desktop,
            state_dir_override: Some(state_dir.to_path_buf()),
            polytoken_data_dir_override: Some(data_dir.to_path_buf()),
            polytoken_config_dir_override: config_dir.map(Path::to_path_buf),
            polytoken_bin_override: Some(polytoken_bin.to_path_buf()),
            config_watch_debounce_override: Some(Duration::from_millis(40)),
            ..CoreOptions::default()
        }
    }

    async fn start_staged_sim(
        staging_dir: &Path,
        project_dir: &Path,
        session_id: &str,
    ) -> pt_sim::SimDaemonHandle {
        std::fs::create_dir_all(staging_dir).expect("create staging dir");
        let sim = SimDaemon::start(
            SimConfig::default()
                .with_session_id(session_id)
                .with_project_path(project_dir.to_string_lossy()),
        )
        .await
        .expect("start sim");
        sim.write_session_files(staging_dir)
            .expect("write staged session files");
        sim
    }

    fn write_fake_polytoken(bin_path: &Path, staging_dir: &Path, queue_file: &Path) {
        let script = format!(
            r#"#!/bin/sh
set -eu
STAGING="{staging}"
QUEUE="{queue}"
cmd=""
sid_arg=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    new)
      cmd="new"
      shift
      ;;
    continue)
      cmd="continue"
      shift
      if [ "$#" -gt 0 ]; then
        sid_arg="$1"
        shift
      fi
      ;;
    *)
      shift
      ;;
  esac
done

mkdir -p "$POLYTOKEN_DATA_PATH/sessions-v1"
if [ "$cmd" = "new" ]; then
  sid="$(head -n 1 "$QUEUE")"
  tail -n +2 "$QUEUE" > "$QUEUE.tmp"
  mv "$QUEUE.tmp" "$QUEUE"
  cp -R "$STAGING/$sid" "$POLYTOKEN_DATA_PATH/sessions-v1/$sid"
  echo "session_id=$sid"
elif [ "$cmd" = "continue" ]; then
  if [ -d "$STAGING/$sid_arg" ]; then
    mkdir -p "$POLYTOKEN_DATA_PATH/sessions-v1/$sid_arg"
    cp -R "$STAGING/$sid_arg/." "$POLYTOKEN_DATA_PATH/sessions-v1/$sid_arg/"
  fi
  echo "session_id=$sid_arg"
else
  echo "unsupported fake polytoken args" >&2
  exit 2
fi
"#,
            staging = staging_dir.display(),
            queue = queue_file.display(),
        );
        std::fs::write(bin_path, script).expect("write fake polytoken");
        std::fs::set_permissions(bin_path, std::fs::Permissions::from_mode(0o755))
            .expect("chmod fake polytoken");
    }

    fn atomic_write(path: &Path, content: &[u8]) {
        let tmp = path.with_extension("yaml.tmp");
        std::fs::write(&tmp, content).expect("write temp config");
        std::fs::rename(&tmp, path).expect("atomic rename config");
    }

    async fn wait_until<F>(timeout: Duration, mut pred: F) -> bool
    where
        F: FnMut() -> bool,
    {
        let deadline = tokio::time::Instant::now() + timeout;
        while tokio::time::Instant::now() < deadline {
            if pred() {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        pred()
    }

    #[tokio::test]
    async fn auto_reload_atomic_save_invalid_config_repair_and_symlink_replacement() {
        let root = TempDir::new("auto-e2e");
        let state = root.path().join("state");
        let data = root.path().join("data");
        let cfg_dir = root.path().join("config");
        let project = root.path().join("project");
        let staging = root.path().join("staging");
        let queue = root.path().join("queue.txt");
        let fake_bin = root.path().join("polytoken");
        std::fs::create_dir_all(&cfg_dir).unwrap();
        std::fs::create_dir_all(&project).unwrap();

        let cfg_file = cfg_dir.join("config.yaml");
        std::fs::write(&cfg_file, r#"{"variables":{"provider":"A"}}"#).unwrap();

        let sim = start_staged_sim(&staging, &project, "auto-managed-1").await;
        sim.controller()
            .set_reload_behavior(SimReloadBehavior::FixtureProvider {
                path: cfg_file.clone(),
            });
        std::fs::write(&queue, "auto-managed-1\n").unwrap();
        write_fake_polytoken(&fake_bin, &staging, &queue);

        let core = Core::with_options(core_options_with_config(
            &state,
            &data,
            Some(&cfg_dir),
            &fake_bin,
        ))
        .await
        .expect("start core");

        assert_eq!(
            core.config_watcher_status(),
            ConfigWatcherStatus {
                active: true,
                config_path: Some(cfg_file.to_string_lossy().into_owned()),
                error: None,
            }
        );

        let created = expect_ok(
            &core
                .rpc(json!({
                    "type": "create_session",
                    "host_id": "local",
                    "project_path": project.to_string_lossy(),
                }))
                .await,
        )
        .clone();
        let key = created["session"]["session_key"]
            .as_str()
            .expect("session_key")
            .to_string();
        assert_eq!(key, "local:auto-managed-1");

        let _ = expect_ok(
            &core
                .rpc(json!({ "type": "subscribe_session", "session_key": key }))
                .await,
        );

        // Seed provider A via atomic save -> auto-reload applies A.
        atomic_write(&cfg_file, br#"{"variables":{"provider":"A"}}"#);
        assert!(
            wait_until(Duration::from_secs(4), || {
                sim.controller().fixture_provider().as_deref() == Some("A")
            })
            .await,
            "initial atomic save should auto-reload provider A"
        );

        // Atomic save switching A -> B.
        atomic_write(&cfg_file, br#"{"variables":{"provider":"B"}}"#);
        assert!(
            wait_until(Duration::from_secs(4), || {
                sim.controller().fixture_provider().as_deref() == Some("B")
            })
            .await,
            "atomic save should auto-reload provider A -> B"
        );
        let count_after_b = sim.controller().reload_count();

        // Write invalid config -> retains B, surfaces NeedsAttention, and does NOT tight-loop.
        atomic_write(&cfg_file, b"not valid json {");
        assert!(
            wait_until(Duration::from_secs(4), || {
                sim.controller().reload_count() > count_after_b
            })
            .await,
            "invalid config save should trigger one reload attempt"
        );
        let count_after_invalid = sim.controller().reload_count();
        assert_eq!(sim.controller().fixture_provider().as_deref(), Some("B"));

        tokio::time::sleep(Duration::from_millis(550)).await;
        assert_eq!(
            sim.controller().reload_count(),
            count_after_invalid,
            "invalid config generation must not tight-loop"
        );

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
        assert_eq!(snap["header"]["reload_status"]["can_retry"], true);

        // Repair config -> auto-reloads to B_REPAIRED.
        atomic_write(&cfg_file, br#"{"variables":{"provider":"B_REPAIRED"}}"#);
        assert!(
            wait_until(Duration::from_secs(4), || {
                sim.controller().fixture_provider().as_deref() == Some("B_REPAIRED")
            })
            .await,
            "repairing config should auto-reload"
        );

        // Replace config.yaml with a symlink pointing to a target in another directory -> auto-reloads to C.
        let target_dir = root.path().join("symlink_targets");
        std::fs::create_dir_all(&target_dir).unwrap();
        let target_c = target_dir.join("provider_c.yaml");
        std::fs::write(&target_c, r#"{"variables":{"provider":"C"}}"#).unwrap();
        let tmp_link = cfg_dir.join("config.yaml.linktmp");
        symlink(&target_c, &tmp_link).unwrap();
        std::fs::rename(&tmp_link, &cfg_file).unwrap();

        assert!(
            wait_until(Duration::from_secs(4), || {
                sim.controller().fixture_provider().as_deref() == Some("C")
            })
            .await,
            "replacing config.yaml with symlink target should auto-reload to C"
        );

        // Edit the symlink target atomically -> auto-reloads to D.
        atomic_write(&target_c, br#"{"variables":{"provider":"D"}}"#);
        assert!(
            wait_until(Duration::from_secs(4), || {
                sim.controller().fixture_provider().as_deref() == Some("D")
            })
            .await,
            "editing symlink target atomically should auto-reload to D"
        );

        drop(core);
        sim.shutdown().await;
    }

    #[tokio::test]
    async fn auto_reload_two_daemons_idle_reloads_while_busy_waits_without_stopping() {
        let root = TempDir::new("auto-two-daemons");
        let state = root.path().join("state");
        let data = root.path().join("data");
        let cfg_dir = root.path().join("config");
        let project = root.path().join("project");
        let staging = root.path().join("staging");
        let queue = root.path().join("queue.txt");
        let fake_bin = root.path().join("polytoken");
        std::fs::create_dir_all(&cfg_dir).unwrap();
        std::fs::create_dir_all(&project).unwrap();

        let cfg_file = cfg_dir.join("config.yaml");
        std::fs::write(&cfg_file, r#"{"variables":{"provider":"INIT"}}"#).unwrap();

        let sim_idle = start_staged_sim(&staging, &project, "auto-idle").await;
        let sim_busy = start_staged_sim(&staging, &project, "auto-busy").await;
        sim_idle
            .controller()
            .set_reload_behavior(SimReloadBehavior::FixtureProvider {
                path: cfg_file.clone(),
            });
        sim_busy
            .controller()
            .set_reload_behavior(SimReloadBehavior::FixtureProvider {
                path: cfg_file.clone(),
            });
        sim_busy
            .controller()
            .add_job("svc-dev", "service", "running", "listening");

        std::fs::write(&queue, "auto-idle\nauto-busy\n").unwrap();
        write_fake_polytoken(&fake_bin, &staging, &queue);

        let core = Core::with_options(core_options_with_config(
            &state,
            &data,
            Some(&cfg_dir),
            &fake_bin,
        ))
        .await
        .expect("start core");

        let _ = expect_ok(
            &core
                .rpc(json!({
                    "type": "create_session",
                    "host_id": "local",
                    "project_path": project.to_string_lossy(),
                }))
                .await,
        );
        let _ = expect_ok(
            &core
                .rpc(json!({
                    "type": "create_session",
                    "host_id": "local",
                    "project_path": project.to_string_lossy(),
                }))
                .await,
        );
        let busy_key = "local:auto-busy";

        atomic_write(&cfg_file, br#"{"variables":{"provider":"NEXT"}}"#);
        assert!(
            wait_until(Duration::from_secs(4), || {
                sim_idle.controller().fixture_provider().as_deref() == Some("NEXT")
            })
            .await,
            "idle daemon must auto-reload"
        );

        tokio::time::sleep(Duration::from_millis(350)).await;
        assert_eq!(
            sim_busy.controller().reload_count(),
            0,
            "busy daemon with active service must not auto-reload"
        );
        assert!(!sim_busy.controller().terminated());

        let snap = expect_ok(
            &core
                .rpc(json!({ "type": "subscribe_session", "session_key": busy_key }))
                .await,
        )
        .clone();
        assert_eq!(snap["header"]["reload_status"]["phase"], "waiting_for_idle");
        let detail = snap["header"]["reload_status"]["detail"]
            .as_str()
            .unwrap_or("");
        assert!(
            detail.contains("active service"),
            "expected active service reason, got: {detail}"
        );

        sim_busy
            .controller()
            .add_job("svc-dev", "service", "completed", "stopped");
        assert!(
            wait_until(Duration::from_secs(4), || {
                sim_busy.controller().fixture_provider().as_deref() == Some("NEXT")
            })
            .await,
            "busy daemon should auto-reload once active service completes"
        );

        drop(core);
        sim_idle.shutdown().await;
        sim_busy.shutdown().await;
    }

    #[tokio::test]
    async fn auto_reload_excludes_external_and_already_live_resumed_daemons_but_includes_stopped_resumed() {
        let root = TempDir::new("auto-ownership");
        let state = root.path().join("state");
        let data = root.path().join("data");
        let cfg_dir = root.path().join("config");
        let project = root.path().join("project");
        let staging = root.path().join("staging");
        let queue = root.path().join("queue.txt");
        let fake_bin = root.path().join("polytoken");
        std::fs::create_dir_all(&cfg_dir).unwrap();
        std::fs::create_dir_all(&project).unwrap();

        let cfg_file = cfg_dir.join("config.yaml");
        std::fs::write(&cfg_file, r#"{"variables":{"provider":"INIT"}}"#).unwrap();

        let sim_ext = start_sim_with_record(&data, "ext-live-1").await;
        sim_ext
            .controller()
            .set_reload_behavior(SimReloadBehavior::FixtureProvider {
                path: cfg_file.clone(),
            });

        let sim_already_live = start_sim_with_record(&data, "ext-already-live").await;
        sim_already_live
            .controller()
            .set_reload_behavior(SimReloadBehavior::FixtureProvider {
                path: cfg_file.clone(),
            });

        let stopped_dir = data.join("sessions-v1").join("resumed-from-stopped");
        std::fs::create_dir_all(&stopped_dir).unwrap();
        std::fs::write(
            stopped_dir.join("session.json"),
            json!({
                "session_id": "resumed-from-stopped",
                "project_path": project.to_string_lossy(),
                "title": "Stopped session",
            })
            .to_string(),
        )
        .unwrap();
        let sim_resumed = start_staged_sim(&staging, &project, "resumed-from-stopped").await;
        sim_resumed
            .controller()
            .set_reload_behavior(SimReloadBehavior::FixtureProvider {
                path: cfg_file.clone(),
            });

        std::fs::write(&queue, "").unwrap();
        write_fake_polytoken(&fake_bin, &staging, &queue);

        let core = Core::with_options(core_options_with_config(
            &state,
            &data,
            Some(&cfg_dir),
            &fake_bin,
        ))
        .await
        .expect("start core");

        let _ = expect_ok(
            &core
                .rpc(json!({
                    "type": "resume_session",
                    "host_id": "local",
                    "session_id": "ext-already-live",
                }))
                .await,
        );

        let _ = expect_ok(
            &core
                .rpc(json!({
                    "type": "resume_session",
                    "host_id": "local",
                    "session_id": "resumed-from-stopped",
                }))
                .await,
        );

        atomic_write(&cfg_file, br#"{"variables":{"provider":"UPDATED"}}"#);
        assert!(
            wait_until(Duration::from_secs(4), || {
                sim_resumed.controller().fixture_provider().as_deref() == Some("UPDATED")
            })
            .await,
            "session resumed from stopped state must auto-reload"
        );

        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(
            sim_ext.controller().reload_count(),
            0,
            "externally discovered local daemon must not auto-reload"
        );
        assert_eq!(
            sim_already_live.controller().reload_count(),
            0,
            "resume_session on already-live daemon must not claim ownership"
        );

        let manual = expect_ok(
            &core
                .rpc(json!({
                    "type": "reload_daemon",
                    "session_key": "local:ext-live-1",
                }))
                .await,
        )
        .clone();
        assert_eq!(manual["failed"], json!([]));
        assert_eq!(
            sim_ext.controller().fixture_provider().as_deref(),
            Some("UPDATED")
        );

        drop(core);
        sim_ext.shutdown().await;
        sim_already_live.shutdown().await;
        sim_resumed.shutdown().await;
    }

    #[tokio::test]
    async fn auto_reload_foreign_completion_does_not_clear_dirty_and_unknown_fields_stay_inspectable()
    {
        let root = TempDir::new("auto-foreign-unknown");
        let state = root.path().join("state");
        let data = root.path().join("data");
        let cfg_dir = root.path().join("config");
        let project = root.path().join("project");
        let staging = root.path().join("staging");
        let queue = root.path().join("queue.txt");
        let fake_bin = root.path().join("polytoken");
        std::fs::create_dir_all(&cfg_dir).unwrap();
        std::fs::create_dir_all(&project).unwrap();

        let cfg_file = cfg_dir.join("config.yaml");
        std::fs::write(&cfg_file, r#"{"variables":{"provider":"INIT"}}"#).unwrap();

        let sim = start_staged_sim(&staging, &project, "auto-foreign").await;
        sim.controller()
            .set_reload_behavior(SimReloadBehavior::FixtureProvider {
                path: cfg_file.clone(),
            });
        sim.controller()
            .add_job("job-1", "shell_exec", "running", "working");

        std::fs::write(&queue, "auto-foreign\n").unwrap();
        write_fake_polytoken(&fake_bin, &staging, &queue);

        let core = Core::with_options(core_options_with_config(
            &state,
            &data,
            Some(&cfg_dir),
            &fake_bin,
        ))
        .await
        .expect("start core");

        let _ = expect_ok(
            &core
                .rpc(json!({
                    "type": "create_session",
                    "host_id": "local",
                    "project_path": project.to_string_lossy(),
                }))
                .await,
        );
        let key = "local:auto-foreign";
        let _ = expect_ok(
            &core
                .rpc(json!({ "type": "subscribe_session", "session_key": key }))
                .await,
        );

        atomic_write(&cfg_file, br#"{"variables":{"provider":"AFTER_FOREIGN"}}"#);
        tokio::time::sleep(Duration::from_millis(250)).await;
        assert_eq!(sim.controller().reload_count(), 0);

        sim.controller()
            .emit_reload_completed(SimReloadOutcome::default());
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert_eq!(sim.controller().reload_count(), 0);

        sim.controller()
            .add_job("job-1", "shell_exec", "completed", "done");
        assert!(
            wait_until(Duration::from_secs(4), || {
                sim.controller().fixture_provider().as_deref() == Some("AFTER_FOREIGN")
            })
            .await,
            "unsolicited ReloadCompleted must not clear dirty generation"
        );

        let mut extra = BTreeMap::new();
        extra.insert("unexpected_key".to_string(), json!("Bearer topsecret123"));
        sim.controller()
            .set_reload_behavior(SimReloadBehavior::ImmediateOutcome(SimReloadOutcome {
                extra_fields: extra,
                ..SimReloadOutcome::default()
            }));
        let count_before_unknown = sim.controller().reload_count();
        atomic_write(&cfg_file, br#"{"variables":{"provider":"UNKNOWN_GEN"}}"#);
        assert!(
            wait_until(Duration::from_secs(4), || {
                sim.controller().reload_count() > count_before_unknown
            })
            .await
        );
        let count_after_unknown = sim.controller().reload_count();
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert_eq!(
            sim.controller().reload_count(),
            count_after_unknown,
            "unknown-field failure must not tight-loop"
        );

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
            snap["header"]["reload_status"]["unknown_fields"],
            json!(["unexpected_key"])
        );

        sim.controller()
            .set_reload_behavior(SimReloadBehavior::HttpError {
                status: 409,
                code: "turn_in_flight".to_string(),
                message: "busy".to_string(),
            });
        let count_before_conflict = sim.controller().reload_count();
        atomic_write(&cfg_file, br#"{"variables":{"provider":"GEN_CONFLICT"}}"#);
        assert!(
            wait_until(Duration::from_secs(4), || {
                sim.controller().reload_count() > count_before_conflict
            })
            .await
        );
        sim.controller()
            .set_reload_behavior(SimReloadBehavior::FixtureProvider {
                path: cfg_file.clone(),
            });
        atomic_write(&cfg_file, br#"{"variables":{"provider":"GEN_SUPERSEDED"}}"#);
        assert!(
            wait_until(Duration::from_secs(4), || {
                sim.controller().fixture_provider().as_deref() == Some("GEN_SUPERSEDED")
            })
            .await,
            "newer config edit during backoff must schedule and succeed"
        );

        drop(core);
        sim.shutdown().await;
    }

    #[tokio::test]
    async fn data_dir_override_without_config_dir_override_disables_config_watcher() {
        let root = TempDir::new("auto-isolation");
        let state = root.path().join("state");
        let data = root.path().join("data");
        let fake_bin = root.path().join("nonexistent-polytoken");

        let core = Core::with_options(core_options_with_config(&state, &data, None, &fake_bin))
            .await
            .expect("start core");

        assert_eq!(
            core.config_watcher_status(),
            ConfigWatcherStatus {
                active: false,
                config_path: None,
                error: None,
            }
        );

        let boot = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await).clone();
        assert_eq!(boot["config_watcher_status"]["active"], false);
        assert!(boot["config_watcher_status"]["config_path"].is_null());

        drop(core);
    }

    #[tokio::test]
    async fn auto_reload_edit_during_delayed_http_reload_applies_both_generations() {
        let root = TempDir::new("auto-delayed-edit");
        let state = root.path().join("state");
        let data = root.path().join("data");
        let cfg_dir = root.path().join("config");
        let project = root.path().join("project");
        let staging = root.path().join("staging");
        let queue = root.path().join("queue.txt");
        let fake_bin = root.path().join("polytoken");
        std::fs::create_dir_all(&cfg_dir).unwrap();
        std::fs::create_dir_all(&project).unwrap();

        let cfg_file = cfg_dir.join("config.yaml");
        std::fs::write(&cfg_file, r#"{"variables":{"provider":"INIT"}}"#).unwrap();

        let sim = start_staged_sim(&staging, &project, "auto-delayed").await;
        sim.controller()
            .set_reload_behavior(SimReloadBehavior::DelayedFixtureProvider {
                path: cfg_file.clone(),
                delay_ms: 350,
            });
        std::fs::write(&queue, "auto-delayed\n").unwrap();
        write_fake_polytoken(&fake_bin, &staging, &queue);

        let core = Core::with_options(core_options_with_config(
            &state,
            &data,
            Some(&cfg_dir),
            &fake_bin,
        ))
        .await
        .expect("start core");

        let _ = expect_ok(
            &core
                .rpc(json!({
                    "type": "create_session",
                    "host_id": "local",
                    "project_path": project.to_string_lossy(),
                }))
                .await,
        );

        // Trigger gen 1 (takes 350ms on daemon HTTP handler).
        atomic_write(&cfg_file, br#"{"variables":{"provider":"GEN1"}}"#);
        assert!(
            wait_until(Duration::from_secs(4), || sim.controller().reload_count() >= 1).await,
            "gen 1 reload should start"
        );

        // While gen 1's HTTP reload is STILL in flight (inside the 350ms sleep), save gen 2!
        atomic_write(&cfg_file, br#"{"variables":{"provider":"GEN2"}}"#);

        // Gen 1's completion must NOT clear gen 2; scheduler must dispatch gen 2 after gen 1!
        assert!(
            wait_until(Duration::from_secs(5), || {
                sim.controller().reload_count() >= 2
                    && sim.controller().fixture_provider().as_deref() == Some("GEN2")
            })
            .await,
            "edit during in-flight delayed reload must schedule second reload and apply GEN2 (count={}, provider={:?})",
            sim.controller().reload_count(),
            sim.controller().fixture_provider()
        );

        drop(core);
        sim.shutdown().await;
    }

    #[tokio::test]
    async fn auto_reload_preserves_needs_attention_when_newer_gen_arrives_while_busy() {
        let root = TempDir::new("auto-preserve-na");
        let state = root.path().join("state");
        let data = root.path().join("data");
        let cfg_dir = root.path().join("config");
        let project = root.path().join("project");
        let staging = root.path().join("staging");
        let queue = root.path().join("queue.txt");
        let fake_bin = root.path().join("polytoken");
        std::fs::create_dir_all(&cfg_dir).unwrap();
        std::fs::create_dir_all(&project).unwrap();

        let cfg_file = cfg_dir.join("config.yaml");
        std::fs::write(&cfg_file, r#"{"variables":{"provider":"INIT"}}"#).unwrap();

        let sim = start_staged_sim(&staging, &project, "auto-preserve-na").await;
        sim.controller()
            .set_reload_behavior(SimReloadBehavior::FixtureProvider {
                path: cfg_file.clone(),
            });
        std::fs::write(&queue, "auto-preserve-na\n").unwrap();
        write_fake_polytoken(&fake_bin, &staging, &queue);

        let core = Core::with_options(core_options_with_config(
            &state,
            &data,
            Some(&cfg_dir),
            &fake_bin,
        ))
        .await
        .expect("start core");

        let _ = expect_ok(
            &core
                .rpc(json!({
                    "type": "create_session",
                    "host_id": "local",
                    "project_path": project.to_string_lossy(),
                }))
                .await,
        );
        let key = "local:auto-preserve-na";

        // 1. Trigger NeedsAttention with an invalid config save.
        atomic_write(&cfg_file, b"broken {");
        assert!(
            wait_until(Duration::from_secs(4), || sim.controller().reload_count() >= 1).await
        );
        let snap1 = expect_ok(
            &core
                .rpc(json!({ "type": "subscribe_session", "session_key": key }))
                .await,
        )
        .clone();
        assert_eq!(snap1["header"]["reload_status"]["phase"], "needs_attention");
        assert_eq!(snap1["header"]["reload_status"]["failed"], json!(["fixture_config"]));

        // 2. Start an active service, then save a repaired config (gen 2) while busy.
        sim.controller()
            .add_job("svc-hold", "service", "running", "running");
        atomic_write(&cfg_file, br#"{"variables":{"provider":"FIXED"}}"#);
        tokio::time::sleep(Duration::from_millis(350)).await;

        // NeedsAttention and its diagnostics MUST be preserved (not overwritten by WaitingForIdle)!
        let _ = expect_ok(
            &core
                .rpc(json!({ "type": "unsubscribe_session", "session_key": key }))
                .await,
        );
        let snap2 = expect_ok(
            &core
                .rpc(json!({ "type": "subscribe_session", "session_key": key }))
                .await,
        )
        .clone();
        assert_eq!(
            snap2["header"]["reload_status"]["phase"], "needs_attention",
            "WaitingForIdle must not overwrite unresolved NeedsAttention: {snap2}"
        );
        assert_eq!(
            snap2["header"]["reload_status"]["failed"],
            json!(["fixture_config"])
        );

        // 3. Once the service completes, gen 2 auto-reloads and clears NeedsAttention.
        sim.controller()
            .add_job("svc-hold", "service", "completed", "done");
        assert!(
            wait_until(Duration::from_secs(4), || {
                sim.controller().fixture_provider().as_deref() == Some("FIXED")
            })
            .await,
            "repaired gen should auto-reload once service finishes"
        );

        drop(core);
        sim.shutdown().await;
    }

    #[tokio::test]
    async fn auto_reload_queued_without_subscriber_reconciles_on_timeout_and_allows_newer_gen() {
        let root = TempDir::new("auto-queued-timeout");
        let state = root.path().join("state");
        let data = root.path().join("data");
        let cfg_dir = root.path().join("config");
        let project = root.path().join("project");
        let staging = root.path().join("staging");
        let queue = root.path().join("queue.txt");
        let fake_bin = root.path().join("polytoken");
        std::fs::create_dir_all(&cfg_dir).unwrap();
        std::fs::create_dir_all(&project).unwrap();

        let cfg_file = cfg_dir.join("config.yaml");
        std::fs::write(&cfg_file, r#"{"variables":{"provider":"INIT"}}"#).unwrap();

        let sim = start_staged_sim(&staging, &project, "auto-queued-nosub").await;
        sim.controller().set_reload_behavior(SimReloadBehavior::Queued {
            delay_ms: None,
            completion: SimReloadOutcome::default(),
            queued_extra_fields: BTreeMap::new(),
        });
        std::fs::write(&queue, "auto-queued-nosub\n").unwrap();
        write_fake_polytoken(&fake_bin, &staging, &queue);

        let mut opts = core_options_with_config(&state, &data, Some(&cfg_dir), &fake_bin);
        opts.config_reload_queued_timeout_override = Some(Duration::from_millis(250));
        let core = Core::with_options(opts).await.expect("start core");

        let _ = expect_ok(
            &core
                .rpc(json!({
                    "type": "create_session",
                    "host_id": "local",
                    "project_path": project.to_string_lossy(),
                }))
                .await,
        );
        let key = "local:auto-queued-nosub";
        // Intentionally do NOT subscribe to the session!

        // Trigger gen 1 -> daemon returns queued: true.
        atomic_write(&cfg_file, br#"{"variables":{"provider":"QUEUED_GEN"}}"#);
        assert!(
            wait_until(Duration::from_secs(4), || sim.controller().reload_count() == 1).await
        );

        // Wait past the 250ms queued timeout -> scheduler reconciles to retryable NeedsAttention.
        tokio::time::sleep(Duration::from_millis(450)).await;
        let snap = expect_ok(
            &core
                .rpc(json!({ "type": "subscribe_session", "session_key": key }))
                .await,
        )
        .clone();
        assert_eq!(snap["header"]["reload_status"]["phase"], "needs_attention");
        assert_eq!(snap["header"]["reload_status"]["can_retry"], true);

        // Now switch daemon to FixtureProvider and save gen 2 -> must proceed immediately!
        sim.controller()
            .set_reload_behavior(SimReloadBehavior::FixtureProvider {
                path: cfg_file.clone(),
            });
        atomic_write(&cfg_file, br#"{"variables":{"provider":"AFTER_TIMEOUT"}}"#);
        assert!(
            wait_until(Duration::from_secs(4), || {
                sim.controller().fixture_provider().as_deref() == Some("AFTER_TIMEOUT")
            })
            .await,
            "newer generation after queued timeout reconciliation must proceed"
        );

        drop(core);
        sim.shutdown().await;
    }

    #[tokio::test]
    async fn auto_reload_indeterminate_resume_preflight_does_not_claim_ownership() {
        let root = TempDir::new("auto-indeterminate-resume");
        let state = root.path().join("state");
        let data = root.path().join("data");
        let cfg_dir = root.path().join("config");
        let project = root.path().join("project");
        let staging = root.path().join("staging");
        let queue = root.path().join("queue.txt");
        let fake_bin = root.path().join("polytoken");
        std::fs::create_dir_all(&cfg_dir).unwrap();
        std::fs::create_dir_all(&project).unwrap();

        let cfg_file = cfg_dir.join("config.yaml");
        std::fs::write(&cfg_file, r#"{"variables":{"provider":"INIT"}}"#).unwrap();

        // Session is NOT present in data/sessions-v1 before resume_session (preflight returns Ok(None),
        // not ConfirmedStopped), even though fake polytoken materializes it during `continue`.
        let sim = start_staged_sim(&staging, &project, "indeterminate-sess").await;
        sim.controller()
            .set_reload_behavior(SimReloadBehavior::FixtureProvider {
                path: cfg_file.clone(),
            });
        std::fs::write(&queue, "").unwrap();
        write_fake_polytoken(&fake_bin, &staging, &queue);

        let core = Core::with_options(core_options_with_config(
            &state,
            &data,
            Some(&cfg_dir),
            &fake_bin,
        ))
        .await
        .expect("start core");

        let _ = expect_ok(
            &core
                .rpc(json!({
                    "type": "resume_session",
                    "host_id": "local",
                    "session_id": "indeterminate-sess",
                }))
                .await,
        );

        atomic_write(&cfg_file, br#"{"variables":{"provider":"SHOULD_NOT_AUTO"}}"#);
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert_eq!(
            sim.controller().reload_count(),
            0,
            "indeterminate resume preflight must NOT claim app-managed ownership"
        );

        drop(core);
        sim.shutdown().await;
    }

    #[tokio::test]
    async fn auto_reload_unknown_job_status_blocks_automation_until_terminal() {
        let root = TempDir::new("auto-unknown-job");
        let state = root.path().join("state");
        let data = root.path().join("data");
        let cfg_dir = root.path().join("config");
        let project = root.path().join("project");
        let staging = root.path().join("staging");
        let queue = root.path().join("queue.txt");
        let fake_bin = root.path().join("polytoken");
        std::fs::create_dir_all(&cfg_dir).unwrap();
        std::fs::create_dir_all(&project).unwrap();

        let cfg_file = cfg_dir.join("config.yaml");
        std::fs::write(&cfg_file, r#"{"variables":{"provider":"INIT"}}"#).unwrap();

        let sim = start_staged_sim(&staging, &project, "auto-unknown-job").await;
        sim.controller()
            .set_reload_behavior(SimReloadBehavior::FixtureProvider {
                path: cfg_file.clone(),
            });
        // Unrecognized job status must be treated as non-idle!
        sim.controller()
            .add_job("j-unknown", "shell_exec", "mystery_state_v2", "");
        std::fs::write(&queue, "auto-unknown-job\n").unwrap();
        write_fake_polytoken(&fake_bin, &staging, &queue);

        let core = Core::with_options(core_options_with_config(
            &state,
            &data,
            Some(&cfg_dir),
            &fake_bin,
        ))
        .await
        .expect("start core");

        let _ = expect_ok(
            &core
                .rpc(json!({
                    "type": "create_session",
                    "host_id": "local",
                    "project_path": project.to_string_lossy(),
                }))
                .await,
        );
        let key = "local:auto-unknown-job";

        atomic_write(&cfg_file, br#"{"variables":{"provider":"AFTER_UNKNOWN"}}"#);
        tokio::time::sleep(Duration::from_millis(350)).await;
        assert_eq!(
            sim.controller().reload_count(),
            0,
            "unknown job status must block automatic reload"
        );

        let snap = expect_ok(
            &core
                .rpc(json!({ "type": "subscribe_session", "session_key": key }))
                .await,
        )
        .clone();
        assert_eq!(snap["header"]["reload_status"]["phase"], "waiting_for_idle");
        assert!(
            snap["header"]["reload_status"]["detail"]
                .as_str()
                .unwrap_or("")
                .contains("unrecognized job status")
        );

        // Once the job transitions to a recognized terminal status, auto-reload proceeds.
        sim.controller()
            .add_job("j-unknown", "shell_exec", "completed", "ok");
        assert!(
            wait_until(Duration::from_secs(4), || {
                sim.controller().fixture_provider().as_deref() == Some("AFTER_UNKNOWN")
            })
            .await,
            "auto-reload should proceed once unknown job transitions to terminal completed"
        );

        drop(core);
        sim.shutdown().await;
    }

    #[tokio::test]
    async fn auto_reload_busy_then_transient_probe_failure_recovers_without_self_blocking() {
        let root = TempDir::new("auto-busy-probe-recover");
        let state = root.path().join("state");
        let data = root.path().join("data");
        let cfg_dir = root.path().join("config");
        let project = root.path().join("project");
        let staging = root.path().join("staging");
        let queue = root.path().join("queue.txt");
        let fake_bin = root.path().join("polytoken");
        std::fs::create_dir_all(&cfg_dir).unwrap();
        std::fs::create_dir_all(&project).unwrap();

        let cfg_file = cfg_dir.join("config.yaml");
        std::fs::write(&cfg_file, r#"{"variables":{"provider":"INIT"}}"#).unwrap();

        let sim = start_staged_sim(&staging, &project, "auto-busy-recover").await;
        sim.controller()
            .set_reload_behavior(SimReloadBehavior::FixtureProvider {
                path: cfg_file.clone(),
            });
        sim.controller()
            .add_job("svc-busy", "service", "running", "running");
        std::fs::write(&queue, "auto-busy-recover\n").unwrap();
        write_fake_polytoken(&fake_bin, &staging, &queue);

        let core = Core::with_options(core_options_with_config(
            &state,
            &data,
            Some(&cfg_dir),
            &fake_bin,
        ))
        .await
        .expect("start core");

        let _ = expect_ok(
            &core
                .rpc(json!({
                    "type": "create_session",
                    "host_id": "local",
                    "project_path": project.to_string_lossy(),
                }))
                .await,
        );
        let key = "local:auto-busy-recover";

        // 1. Save config while busy -> enters WaitingForIdle (SchedulerHold).
        atomic_write(&cfg_file, br#"{"variables":{"provider":"RECOVERED"}}"#);
        tokio::time::sleep(Duration::from_millis(300)).await;
        let snap = expect_ok(
            &core
                .rpc(json!({ "type": "subscribe_session", "session_key": key }))
                .await,
        )
        .clone();
        assert_eq!(snap["header"]["reload_status"]["phase"], "waiting_for_idle");
        assert_eq!(sim.controller().reload_count(), 0);

        // 2. Induce a real transient probe timeout (>2000ms) so Unreachable -> schedule_transient_retry runs.
        sim.controller().set_state_delay_ms(2400);
        tokio::time::sleep(Duration::from_millis(2300)).await;

        // 3. Recover daemon probe AND complete the service -> original dirty generation MUST
        //    auto-reload cleanly without another config save or manual action!
        sim.controller().set_state_delay_ms(0);
        sim.controller()
            .add_job("svc-busy", "service", "completed", "done");

        assert!(
            wait_until(Duration::from_secs(5), || {
                sim.controller().fixture_provider().as_deref() == Some("RECOVERED")
            })
            .await,
            "busy -> transient probe failure -> recovery must not self-block on SchedulerHold"
        );

        drop(core);
        sim.shutdown().await;
    }

    #[tokio::test]
    async fn auto_reload_repeated_queued_completions_while_subscribed_are_bounded_and_allow_newer_gen()
    {
        let root = TempDir::new("auto-queued-bounded");
        let state = root.path().join("state");
        let data = root.path().join("data");
        let cfg_dir = root.path().join("config");
        let project = root.path().join("project");
        let staging = root.path().join("staging");
        let queue = root.path().join("queue.txt");
        let fake_bin = root.path().join("polytoken");
        std::fs::create_dir_all(&cfg_dir).unwrap();
        std::fs::create_dir_all(&project).unwrap();

        let cfg_file = cfg_dir.join("config.yaml");
        std::fs::write(&cfg_file, r#"{"variables":{"provider":"INIT"}}"#).unwrap();

        let sim = start_staged_sim(&staging, &project, "auto-queued-sub").await;
        sim.controller().set_reload_behavior(SimReloadBehavior::Queued {
            delay_ms: Some(15),
            completion: SimReloadOutcome::default(),
            queued_extra_fields: BTreeMap::new(),
        });
        std::fs::write(&queue, "auto-queued-sub\n").unwrap();
        write_fake_polytoken(&fake_bin, &staging, &queue);

        let core = Core::with_options(core_options_with_config(
            &state,
            &data,
            Some(&cfg_dir),
            &fake_bin,
        ))
        .await
        .expect("start core");

        let _ = expect_ok(
            &core
                .rpc(json!({
                    "type": "create_session",
                    "host_id": "local",
                    "project_path": project.to_string_lossy(),
                }))
                .await,
        );
        let key = "local:auto-queued-sub";
        let mut events = core.subscribe();
        let _ = expect_ok(
            &core
                .rpc(json!({ "type": "subscribe_session", "session_key": key }))
                .await,
        );

        // Save gen 1 -> repeated queued responses with short SSE completions must stop at
        // 1 initial + 3 retries = 4 attempts (no infinite loop!) and surface retryable NeedsAttention.
        atomic_write(&cfg_file, br#"{"variables":{"provider":"QUEUED_LOOP"}}"#);
        assert!(
            wait_until(Duration::from_secs(6), || {
                sim.controller().reload_count() >= 4
            })
            .await,
            "expected bounded retries to run up to 4 attempts, got {}",
            sim.controller().reload_count()
        );
        // Wait past another backoff window and assert reload_count stays bounded at 4.
        tokio::time::sleep(Duration::from_millis(600)).await;
        assert_eq!(
            sim.controller().reload_count(),
            4,
            "repeated unconfirmed queued completions must not loop past max retries"
        );

        // Verify on the LIVE bridge event stream (without unsubscribing/resubscribing) that the
        // final SessionHeaderUpdated / SessionSnapshotReplaced event carries NeedsAttention!
        let mut last_live_reload_status: Option<Value> = None;
        while let Ok(ev) = events.try_recv() {
            if ev["session_key"] != key {
                continue;
            }
            if ev["type"] == "session_header_updated" {
                last_live_reload_status = Some(ev["header"]["reload_status"].clone());
            } else if ev["type"] == "session_snapshot_replaced" {
                last_live_reload_status = Some(ev["snapshot"]["header"]["reload_status"].clone());
            }
        }
        let live_status = last_live_reload_status
            .expect("expected live header/snapshot events on bridge stream");
        assert_eq!(
            live_status["phase"], "needs_attention",
            "final live bridge event must carry NeedsAttention (not overwritten by null): {live_status}"
        );
        assert_eq!(live_status["can_retry"], true);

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
        assert_eq!(snap["header"]["reload_status"]["can_retry"], true);

        // A newer config save schedules cleanly and succeeds.
        sim.controller()
            .set_reload_behavior(SimReloadBehavior::FixtureProvider {
                path: cfg_file.clone(),
            });
        atomic_write(&cfg_file, br#"{"variables":{"provider":"AFTER_BOUNDED"}}"#);
        assert!(
            wait_until(Duration::from_secs(4), || {
                sim.controller().fixture_provider().as_deref() == Some("AFTER_BOUNDED")
            })
            .await,
            "newer config save after bounded queued retries must succeed"
        );

        drop(core);
        sim.shutdown().await;
    }

    #[tokio::test]
    async fn auto_reload_queued_timeout_unsubscribed_throughout_allows_newer_gen_unsubscribed() {
        let root = TempDir::new("auto-queued-unsub-all");
        let state = root.path().join("state");
        let data = root.path().join("data");
        let cfg_dir = root.path().join("config");
        let project = root.path().join("project");
        let staging = root.path().join("staging");
        let queue = root.path().join("queue.txt");
        let fake_bin = root.path().join("polytoken");
        std::fs::create_dir_all(&cfg_dir).unwrap();
        std::fs::create_dir_all(&project).unwrap();

        let cfg_file = cfg_dir.join("config.yaml");
        std::fs::write(&cfg_file, r#"{"variables":{"provider":"INIT"}}"#).unwrap();

        let sim = start_staged_sim(&staging, &project, "auto-queued-unsub-all").await;
        sim.controller().set_reload_behavior(SimReloadBehavior::Queued {
            delay_ms: None,
            completion: SimReloadOutcome::default(),
            queued_extra_fields: BTreeMap::new(),
        });
        std::fs::write(&queue, "auto-queued-unsub-all\n").unwrap();
        write_fake_polytoken(&fake_bin, &staging, &queue);

        let mut opts = core_options_with_config(&state, &data, Some(&cfg_dir), &fake_bin);
        opts.config_reload_queued_timeout_override = Some(Duration::from_millis(200));
        let core = Core::with_options(opts).await.expect("start core");

        let _ = expect_ok(
            &core
                .rpc(json!({
                    "type": "create_session",
                    "host_id": "local",
                    "project_path": project.to_string_lossy(),
                }))
                .await,
        );
        // Never subscribe to the session throughout the entire test!

        atomic_write(&cfg_file, br#"{"variables":{"provider":"Q1"}}"#);
        assert!(
            wait_until(Duration::from_secs(4), || sim.controller().reload_count() == 1).await
        );
        tokio::time::sleep(Duration::from_millis(350)).await;

        sim.controller()
            .set_reload_behavior(SimReloadBehavior::FixtureProvider {
                path: cfg_file.clone(),
            });
        atomic_write(&cfg_file, br#"{"variables":{"provider":"UNSUB_NEXT"}}"#);
        assert!(
            wait_until(Duration::from_secs(4), || {
                sim.controller().fixture_provider().as_deref() == Some("UNSUB_NEXT")
            })
            .await,
            "newer config save after unsubscribed queued timeout must succeed while still unsubscribed"
        );

        drop(core);
        sim.shutdown().await;
    }

    #[tokio::test]
    async fn auto_reload_queued_prompts_block_admission_until_queue_drains() {
        let root = TempDir::new("auto-queued-prompts");
        let state = root.path().join("state");
        let data = root.path().join("data");
        let cfg_dir = root.path().join("config");
        let project = root.path().join("project");
        let staging = root.path().join("staging");
        let queue = root.path().join("queue.txt");
        let fake_bin = root.path().join("polytoken");
        std::fs::create_dir_all(&cfg_dir).unwrap();
        std::fs::create_dir_all(&project).unwrap();

        let cfg_file = cfg_dir.join("config.yaml");
        std::fs::write(&cfg_file, r#"{"variables":{"provider":"INIT"}}"#).unwrap();

        let sim = start_staged_sim(&staging, &project, "auto-queued-prompts").await;
        sim.controller()
            .set_reload_behavior(SimReloadBehavior::FixtureProvider {
                path: cfg_file.clone(),
            });
        // Idle turn with no active jobs/questions, but one queued prompt waiting.
        sim.controller().set_queued_inputs(vec![pt_wire::PublicQueuedInputV1 {
            queue_item_id: "q-1".to_string(),
            content_preview: "follow-up prompt".to_string(),
            image_count: 0,
            unknown_fields: BTreeMap::new(),
        }]);
        std::fs::write(&queue, "auto-queued-prompts\n").unwrap();
        write_fake_polytoken(&fake_bin, &staging, &queue);

        let core = Core::with_options(core_options_with_config(
            &state,
            &data,
            Some(&cfg_dir),
            &fake_bin,
        ))
        .await
        .expect("start core");

        let _ = expect_ok(
            &core
                .rpc(json!({
                    "type": "create_session",
                    "host_id": "local",
                    "project_path": project.to_string_lossy(),
                }))
                .await,
        );
        let key = "local:auto-queued-prompts";

        atomic_write(&cfg_file, br#"{"variables":{"provider":"AFTER_QUEUE"}}"#);
        tokio::time::sleep(Duration::from_millis(350)).await;
        assert_eq!(
            sim.controller().reload_count(),
            0,
            "nonempty queue.items must block automatic reload"
        );

        let snap = expect_ok(
            &core
                .rpc(json!({ "type": "subscribe_session", "session_key": key }))
                .await,
        )
        .clone();
        assert_eq!(snap["header"]["reload_status"]["phase"], "waiting_for_idle");
        assert!(
            snap["header"]["reload_status"]["detail"]
                .as_str()
                .unwrap_or("")
                .contains("queued prompt"),
            "waiting_for_idle detail should explain queued prompt: {}",
            snap["header"]["reload_status"]
        );

        // Drain the queue -> auto-reload proceeds on retry.
        sim.controller().set_queued_inputs(Vec::new());
        assert!(
            wait_until(Duration::from_secs(5), || {
                sim.controller().fixture_provider().as_deref() == Some("AFTER_QUEUE")
            })
            .await,
            "auto-reload must succeed once queued prompts drain"
        );

        drop(core);
        sim.shutdown().await;
    }

    #[tokio::test]
    async fn auto_reload_unknown_wire_on_jobs_sync_or_state_blocks_and_emits_deduplicated_diagnostics() {
        let root = TempDir::new("auto-unknown-wire");
        let state = root.path().join("state");
        let data = root.path().join("data");
        let cfg_dir = root.path().join("config");
        let project = root.path().join("project");
        let staging = root.path().join("staging");
        let queue = root.path().join("queue.txt");
        let fake_bin = root.path().join("polytoken");
        std::fs::create_dir_all(&cfg_dir).unwrap();
        std::fs::create_dir_all(&project).unwrap();

        let cfg_file = cfg_dir.join("config.yaml");
        std::fs::write(&cfg_file, r#"{"variables":{"provider":"INIT"}}"#).unwrap();

        let sim = start_staged_sim(&staging, &project, "auto-unknown-wire").await;
        sim.controller()
            .set_reload_behavior(SimReloadBehavior::FixtureProvider {
                path: cfg_file.clone(),
            });
        // Add a terminal ("completed") job with an unfamiliar wire field on /jobs.
        sim.controller()
            .add_job("j-term", "shell_exec", "completed", "done");
        let mut jobs_extra = BTreeMap::new();
        jobs_extra.insert("mystery_job_flag".to_string(), json!(true));
        sim.controller().set_jobs_extra_fields(jobs_extra);

        std::fs::write(&queue, "auto-unknown-wire\n").unwrap();
        write_fake_polytoken(&fake_bin, &staging, &queue);

        let core = Core::with_options(core_options_with_config(
            &state,
            &data,
            Some(&cfg_dir),
            &fake_bin,
        ))
        .await
        .expect("start core");

        let mut events_rx = core.subscribe();
        let _ = expect_ok(
            &core
                .rpc(json!({
                    "type": "create_session",
                    "host_id": "local",
                    "project_path": project.to_string_lossy(),
                }))
                .await,
        );
        let key = "local:auto-unknown-wire";

        // 1. Unknown field on /jobs blocks admission and emits SessionUnknownWire.
        atomic_write(&cfg_file, br#"{"variables":{"provider":"V2"}}"#);
        let mut unknown_wire_events: Vec<Value> = Vec::new();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while tokio::time::Instant::now() < deadline {
            match tokio::time::timeout(Duration::from_millis(50), events_rx.recv()).await {
                Ok(Ok(ev)) => {
                    let v = serde_json::to_value(&ev).unwrap();
                    if v["type"] == "session_unknown_wire" && v["session_key"] == key {
                        unknown_wire_events.push(v);
                        break;
                    }
                }
                _ => {}
            }
        }
        assert_eq!(
            sim.controller().reload_count(),
            0,
            "unknown field on /jobs must block auto-reload even when job status is terminal"
        );
        assert_eq!(
            unknown_wire_events.len(),
            1,
            "expected SessionUnknownWire diagnostic for /jobs unknown field"
        );
        assert!(
            unknown_wire_events[0]["diagnostic"]["unhandled_field_paths"]
                .as_array()
                .unwrap()
                .iter()
                .any(|p| p.as_str().unwrap_or("").contains("mystery_job_flag")),
            "diagnostic should name mystery_job_flag: {}",
            unknown_wire_events[0]
        );

        // Trigger another config save while the same /jobs unknown field persists -> must NOT emit duplicate.
        atomic_write(&cfg_file, br#"{"variables":{"provider":"V3"}}"#);
        tokio::time::sleep(Duration::from_millis(400)).await;
        while let Ok(ev) = events_rx.try_recv() {
            let v = serde_json::to_value(&ev).unwrap();
            if v["type"] == "session_unknown_wire" && v["session_key"] == key {
                unknown_wire_events.push(v);
            }
        }
        assert_eq!(
            unknown_wire_events.len(),
            1,
            "retrying with the same /jobs unknown field must deduplicate SessionUnknownWire"
        );
        assert_eq!(sim.controller().reload_count(), 0);

        // 2. Switch to an unknown field on /state -> still blocked, emits one new SessionUnknownWire.
        sim.controller().set_jobs_extra_fields(BTreeMap::new());
        let mut state_extra = BTreeMap::new();
        state_extra.insert("mystery_state_field".to_string(), json!("x"));
        sim.controller().set_state_extra_fields(state_extra);
        atomic_write(&cfg_file, br#"{"variables":{"provider":"V4"}}"#);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while tokio::time::Instant::now() < deadline {
            match tokio::time::timeout(Duration::from_millis(50), events_rx.recv()).await {
                Ok(Ok(ev)) => {
                    let v = serde_json::to_value(&ev).unwrap();
                    if v["type"] == "session_unknown_wire" && v["session_key"] == key {
                        unknown_wire_events.push(v);
                        break;
                    }
                }
                _ => {}
            }
        }
        assert_eq!(sim.controller().reload_count(), 0);
        assert_eq!(unknown_wire_events.len(), 2);
        assert!(
            unknown_wire_events[1]["diagnostic"]["unhandled_field_paths"]
                .as_array()
                .unwrap()
                .iter()
                .any(|p| p.as_str().unwrap_or("").contains("mystery_state_field")),
            "diagnostic should name mystery_state_field: {}",
            unknown_wire_events[1]
        );

        // 3. Switch to an unknown field on /sync -> still blocked, emits one new SessionUnknownWire.
        sim.controller().set_state_extra_fields(BTreeMap::new());
        let mut sync_extra = BTreeMap::new();
        sync_extra.insert("mystery_sync_field".to_string(), json!(123));
        sim.controller().set_sync_extra_fields(sync_extra);
        atomic_write(&cfg_file, br#"{"variables":{"provider":"V5"}}"#);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while tokio::time::Instant::now() < deadline {
            match tokio::time::timeout(Duration::from_millis(50), events_rx.recv()).await {
                Ok(Ok(ev)) => {
                    let v = serde_json::to_value(&ev).unwrap();
                    if v["type"] == "session_unknown_wire" && v["session_key"] == key {
                        unknown_wire_events.push(v);
                        break;
                    }
                }
                _ => {}
            }
        }
        assert_eq!(sim.controller().reload_count(), 0);
        assert_eq!(unknown_wire_events.len(), 3);
        assert!(
            unknown_wire_events[2]["diagnostic"]["unhandled_field_paths"]
                .as_array()
                .unwrap()
                .iter()
                .any(|p| p.as_str().unwrap_or("").contains("mystery_sync_field")),
            "diagnostic should name mystery_sync_field: {}",
            unknown_wire_events[2]
        );

        // 4. Clearing all unknown wire fields allows auto-reload to proceed.
        sim.controller().set_sync_extra_fields(BTreeMap::new());
        assert!(
            wait_until(Duration::from_secs(5), || {
                sim.controller().fixture_provider().as_deref() == Some("V5")
            })
            .await,
            "auto-reload must succeed once unknown wire fields clear"
        );

        drop(core);
        sim.shutdown().await;
    }

    #[tokio::test]
    async fn auto_reload_emits_jobs_unknown_wire_diagnostic_even_when_state_errors() {
        let root = TempDir::new("auto-unknown-wire-partial");
        let state = root.path().join("state");
        let data = root.path().join("data");
        let cfg_dir = root.path().join("config");
        let project = root.path().join("project");
        let staging = root.path().join("staging");
        let queue = root.path().join("queue.txt");
        let fake_bin = root.path().join("polytoken");
        std::fs::create_dir_all(&cfg_dir).unwrap();
        std::fs::create_dir_all(&project).unwrap();

        let cfg_file = cfg_dir.join("config.yaml");
        std::fs::write(&cfg_file, r#"{"variables":{"provider":"INIT"}}"#).unwrap();

        let sim = start_staged_sim(&staging, &project, "auto-unknown-wire-partial").await;
        sim.controller()
            .set_reload_behavior(SimReloadBehavior::FixtureProvider {
                path: cfg_file.clone(),
            });
        // /jobs returns an unknown wire field while /state returns HTTP 500.
        sim.controller()
            .add_job("j-term", "shell_exec", "completed", "done");
        let mut jobs_extra = BTreeMap::new();
        jobs_extra.insert("mystery_partial_job_field".to_string(), json!(true));
        sim.controller().set_jobs_extra_fields(jobs_extra);
        sim.controller().set_state_error_status(Some(500));

        std::fs::write(&queue, "auto-unknown-wire-partial\n").unwrap();
        write_fake_polytoken(&fake_bin, &staging, &queue);

        let core = Core::with_options(core_options_with_config(
            &state,
            &data,
            Some(&cfg_dir),
            &fake_bin,
        ))
        .await
        .expect("start core");

        let mut events_rx = core.subscribe();
        let _ = expect_ok(
            &core
                .rpc(json!({
                    "type": "create_session",
                    "host_id": "local",
                    "project_path": project.to_string_lossy(),
                }))
                .await,
        );
        let key = "local:auto-unknown-wire-partial";

        atomic_write(&cfg_file, br#"{"variables":{"provider":"V2"}}"#);
        let mut diag_event: Option<Value> = None;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while tokio::time::Instant::now() < deadline {
            if let Ok(Ok(ev)) = tokio::time::timeout(Duration::from_millis(50), events_rx.recv()).await
            {
                let v = serde_json::to_value(&ev).unwrap();
                if v["type"] == "session_unknown_wire" && v["session_key"] == key {
                    diag_event = Some(v);
                    break;
                }
            }
        }
        let diag_event = diag_event.expect(
            "expected SessionUnknownWire diagnostic from /jobs even when /state returns HTTP 500",
        );
        assert!(
            diag_event["diagnostic"]["unhandled_field_paths"]
                .as_array()
                .unwrap()
                .iter()
                .any(|p| p.as_str().unwrap_or("").contains("mystery_partial_job_field")),
            "diagnostic should name mystery_partial_job_field: {diag_event}"
        );
        assert_eq!(
            sim.controller().reload_count(),
            0,
            "auto-reload must not proceed when /state errors and /jobs has an unknown wire field"
        );

        // Recover /state and clear the unknown wire field -> auto-reload proceeds.
        sim.controller().set_state_error_status(None);
        sim.controller().set_jobs_extra_fields(BTreeMap::new());
        assert!(
            wait_until(Duration::from_secs(5), || {
                sim.controller().fixture_provider().as_deref() == Some("V2")
            })
            .await,
            "auto-reload must proceed once /state recovers and unknown wire field clears"
        );

        drop(core);
        sim.shutdown().await;
    }
}

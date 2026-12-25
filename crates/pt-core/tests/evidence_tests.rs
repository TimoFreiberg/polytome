use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc};
use std::time::Duration;

use pt_bridge::{
    AppMode, DiffPreviewLineSummary, DiffPreviewSummary, EvidenceEntry, EvidenceKind,
    SessionEvidenceResponse, SnapshotReplaceReason,
};
use pt_client::{
    merge_reopened_evidence, DaemonClient, SessionMetadata, SessionReducer, SessionSubscriber,
};
use pt_core::store::ClientStore;
use pt_core::{Core, CoreOptions};
use pt_sim::{
    ScriptedDiffPreview, ScriptedDiffPreviewLine, ScriptedToolCall, ScriptedTurn, SimConfig,
    SimDaemon,
};
use pt_wire::{
    DaemonEvent, DaemonEventEnvelope, SubagentStartedDaemonEvent, ToolCallDaemonEvent,
    ToolResultDaemonEvent,
};
use serde_json::{json, Value};
use uuid::Uuid;

struct TempDir(PathBuf);
impl TempDir {
    fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!("pt-e1-{label}-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }
    fn path(&self) -> &Path {
        &self.0
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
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

async fn recv_until(
    rx: &mut tokio::sync::broadcast::Receiver<Value>,
    mut predicate: impl FnMut(&Value) -> bool,
) -> Value {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(6);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(!remaining.is_zero(), "timed out waiting for bridge event");
        let event = tokio::time::timeout(remaining, rx.recv())
            .await
            .expect("bridge event timeout")
            .expect("bridge event channel closed");
        if predicate(&event) {
            return event;
        }
    }
}

async fn fetch_evidence(core: &Core, session_key: &str) -> SessionEvidenceResponse {
    let resp = core
        .rpc(json!({ "type": "session_evidence", "session_key": session_key }))
        .await;
    serde_json::from_value(expect_ok(&resp).clone()).expect("decode SessionEvidenceResponse")
}

#[tokio::test]
async fn live_reopen_parity_shell_exclusion_and_rewind_truncation() {
    let state_dir = TempDir::new("state");
    let fresh_state_dir = TempDir::new("fresh-state");
    let data_dir = TempDir::new("data");
    let sessions_v1 = data_dir.path().join("sessions-v1");
    let project_dir = TempDir::new("repo");
    let ws_a = project_dir.path().join(".workspaces").join("a");
    std::fs::create_dir_all(&ws_a).expect("create ws_a");
    std::fs::create_dir_all(&sessions_v1).expect("create sessions-v1");

    let write_preview = ScriptedDiffPreview::new("Created generated.md (+1 -0)", "generated.md")
        .with_lines(vec![ScriptedDiffPreviewLine::Added("# Generated".to_string())]);
    let edit_preview = ScriptedDiffPreview::new("Edited notes.md (+1 -1)", "notes.md")
        .with_old_path("notes.md")
        .with_lines(vec![
            ScriptedDiffPreviewLine::Removed("draft".to_string()),
            ScriptedDiffPreviewLine::Added("done".to_string()),
        ]);
    let delete_preview = ScriptedDiffPreview::new("Deleted obsolete.ts (+0 -1)", "obsolete.ts")
        .with_old_path("obsolete.ts")
        .with_lines(vec![ScriptedDiffPreviewLine::Removed("old".to_string())]);

    let turn0 = ScriptedTurn::new()
        .with_tool_calls(vec![
            ScriptedToolCall::pushd(".workspaces/a", "changed dir").with_id("call-pushd"),
            ScriptedToolCall::file_write(
                "generated.md",
                "# Generated\n",
                ws_a.join("generated.md").to_string_lossy(),
                write_preview,
            )
            .with_id("call-write"),
            ScriptedToolCall::file_edit(
                "notes.md",
                "draft",
                "done",
                ws_a.join("notes.md").to_string_lossy(),
                edit_preview,
            )
            .with_id("call-edit"),
            ScriptedToolCall::new("file_read", json!({ "path": "notes.md" }), "done")
                .with_id("call-read"),
            ScriptedToolCall::new("shell_exec", json!({ "command": "echo hi > s.txt" }), "ok")
                .with_id("call-shell"),
        ])
        .with_final_prose("turn 0 done");

    let turn1 = ScriptedTurn::new()
        .with_tool_calls(vec![ScriptedToolCall::file_delete(
            "obsolete.ts",
            project_dir.path().join("obsolete.ts").to_string_lossy(),
            delete_preview,
        )
        .with_id("call-delete")])
        .with_final_prose("turn 1 done");

    let sim = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0e1000-e1test")
            .with_project_path(project_dir.path().to_string_lossy()),
    )
    .await
    .expect("start sim");
    sim.controller().enqueue_scripted_turn(turn0);
    sim.controller().enqueue_scripted_turn(turn1);
    sim.write_session_files(&sessions_v1).expect("write session files");

    let session_key = format!("local:{}", sim.session_id());
    let core = Core::with_options(core_options(state_dir.path(), data_dir.path()))
        .await
        .expect("core");
    let mut events = core.subscribe();
    let _ = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await);
    let _ = expect_ok(&core.rpc(json!({ "type": "subscribe_session", "session_key": session_key })).await);

    for (draft_id, text) in [("d0", "run turn 0"), ("d1", "run turn 1")] {
        let sent = expect_ok(
            &core
                .rpc(json!({
                    "type": "send_prompt",
                    "session_key": session_key,
                    "client_draft_id": draft_id,
                    "text": text
                }))
                .await,
        )
        .clone();
        let pid = sent["prompt_id"].as_str().expect("prompt_id").to_string();
        let _ = recv_until(&mut events, |e| {
            e["type"] == "session_turn_delta"
                && e["turn"]["prompt_id"] == pid
                && e["turn"]["completion"]["state"] == "completed_collapsed"
        })
        .await;
    }

    let live = fetch_evidence(&core, &session_key).await;
    assert_eq!(live.entries.len(), 5, "pushd + write + edit + read + delete; shell excluded");
    assert!(live.entries.iter().all(|e| e.call_id.as_deref() != Some("call-shell")));
    assert_eq!(live.entries[0].kind, EvidenceKind::Cwd);
    assert_eq!(live.entries[0].abs_path, ws_a.to_string_lossy());
    assert_eq!(live.entries[1].kind, EvidenceKind::Write);
    assert_eq!(live.entries[1].abs_path, ws_a.join("generated.md").to_string_lossy());
    assert_eq!(live.entries[1].diff_preview.as_ref().map(|d| d.added_lines), Some(1));
    assert_eq!(live.entries[2].kind, EvidenceKind::Edit);
    assert_eq!(live.entries[3].kind, EvidenceKind::Read);
    assert_eq!(live.entries[3].abs_path, ws_a.join("notes.md").to_string_lossy());
    assert_eq!(live.entries[4].kind, EvidenceKind::Delete);
    assert_eq!(live.entries[4].turn_index, 1);
    let p1 = live.entries[4].prompt_id.clone().expect("turn 1 prompt_id");

    // Reopen with persisted state_dir: exact parity, zero duplicates.
    let reopened_core = Core::with_options(core_options(state_dir.path(), data_dir.path()))
        .await
        .expect("reopen");
    let _ = expect_ok(&reopened_core.rpc(json!({ "type": "get_bootstrap" })).await);
    let _ = expect_ok(&reopened_core.rpc(json!({ "type": "subscribe_session", "session_key": session_key })).await);
    assert_eq!(fetch_evidence(&reopened_core, &session_key).await.entries, live.entries);

    // Cold reopen (never observed live): projected GET /history recovers write_target + diff_preview.
    let cold_core = Core::with_options(core_options(fresh_state_dir.path(), data_dir.path()))
        .await
        .expect("cold");
    let _ = expect_ok(&cold_core.rpc(json!({ "type": "get_bootstrap" })).await);
    let _ = expect_ok(&cold_core.rpc(json!({ "type": "subscribe_session", "session_key": session_key })).await);
    assert_eq!(fetch_evidence(&cold_core, &session_key).await.entries, live.entries);

    // Rewind to turn 1 (removes turn 1, keeps turn 0) in memory AND persisted client-store.json.
    let _ = expect_ok(
        &reopened_core
            .rpc(json!({
                "type": "rewind_session",
                "session_key": session_key,
                "target_id": p1,
                "domains": ["conversation"]
            }))
            .await,
    );
    let after_rewind = fetch_evidence(&reopened_core, &session_key).await;
    assert_eq!(after_rewind.entries.len(), 4);
    assert!(after_rewind.entries.iter().all(|e| e.turn_index == 0));
    let persisted = ClientStore::load(state_dir.path())
        .expect("reload store")
        .session_evidence(&session_key);
    assert_eq!(persisted, after_rewind.entries, "persisted store truncated on rewind");

    drop(core);
    drop(reopened_core);
    drop(cold_core);
    sim.shutdown().await;
}

#[test]
fn subagent_tool_results_are_recorded_and_shell_edits_excluded() {
    let mut reducer = SessionReducer::new(SessionMetadata::local("0e1sub-test", "/tmp/repo"));
    let env = |seq, event| DaemonEventEnvelope {
        seq: Some(seq),
        emitted_at: "2026-12-18T14:50:00Z".to_string(),
        session_id: "0e1sub-test".to_string(),
        event,
        unknown_fields: Default::default(),
    };
    reducer.apply_daemon_event(
        &env(
            1,
            DaemonEvent::ToolCall(ToolCallDaemonEvent {
                call_id: "sub-edit-1".to_string(),
                input: Some(json!({ "path": "src/lib.rs" })),
                name: "file_edit_search_replace".to_string(),
                prompt_id: "p-main".to_string(),
                raw_history_index: None,
                subagent_handle: Some("sub-worker-1".to_string()),
                unknown_fields: Default::default(),
            }),
        ),
        &[],
    );
    reducer.apply_daemon_event(
        &env(
            2,
            DaemonEvent::ToolResult(ToolResultDaemonEvent {
                call_id: "sub-edit-1".to_string(),
                content: Some("ok".to_string()),
                content_full: Some(json!({
                    "diff_preview": {
                        "summary": "Edited src/lib.rs (+1 -0)",
                        "new_path": "src/lib.rs",
                        "omitted_line_count": 0,
                        "lines": [{ "added": "pub fn hi() {}" }]
                    }
                })),
                is_error: Some(false),
                prompt_id: "p-main".to_string(),
                subagent_handle: Some("sub-worker-1".to_string()),
                write_target: Some("/tmp/repo/src/lib.rs".to_string()),
                unknown_fields: Default::default(),
            }),
        ),
        &[],
    );
    reducer.apply_daemon_event(
        &env(
            3,
            DaemonEvent::ToolCall(ToolCallDaemonEvent {
                call_id: "sub-shell-1".to_string(),
                input: Some(json!({ "command": "touch x" })),
                name: "shell_exec".to_string(),
                prompt_id: "p-main".to_string(),
                raw_history_index: None,
                subagent_handle: Some("sub-worker-1".to_string()),
                unknown_fields: Default::default(),
            }),
        ),
        &[],
    );
    reducer.apply_daemon_event(
        &env(
            4,
            DaemonEvent::ToolResult(ToolResultDaemonEvent {
                call_id: "sub-shell-1".to_string(),
                content: Some("ok".to_string()),
                content_full: None,
                is_error: Some(false),
                prompt_id: "p-main".to_string(),
                subagent_handle: Some("sub-worker-1".to_string()),
                write_target: None,
                unknown_fields: Default::default(),
            }),
        ),
        &[],
    );

    let entries = reducer.evidence();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].kind, EvidenceKind::Edit);
    assert_eq!(entries[0].abs_path, "/tmp/repo/src/lib.rs");
    assert_eq!(entries[0].subagent_id.as_deref(), Some("sub-worker-1"));
    assert_eq!(
        entries[0].prompt_id, None,
        "without a known parent main turn, subagent evidence must not stamp the subagent's own prompt_id"
    );
    assert_eq!(entries[0].diff_preview.as_ref().map(|d| d.added_lines), Some(1));
}

#[test]
fn main_and_subagent_calls_sharing_call_id_do_not_collide() {
    let mut reducer = SessionReducer::new(SessionMetadata::local("0e1key-test", "/tmp/repo"));
    let env = |seq, event| DaemonEventEnvelope {
        seq: Some(seq),
        emitted_at: "2026-12-18T14:50:00Z".to_string(),
        session_id: "0e1key-test".to_string(),
        event,
        unknown_fields: Default::default(),
    };

    // Main emits file_write call_0 -> a.rs
    reducer.apply_daemon_event(
        &env(
            1,
            DaemonEvent::ToolCall(ToolCallDaemonEvent {
                call_id: "call_0".to_string(),
                input: Some(json!({ "path": "a.rs", "content": "fn a() {}" })),
                name: "file_write".to_string(),
                prompt_id: "p1".to_string(),
                raw_history_index: None,
                subagent_handle: None,
                unknown_fields: Default::default(),
            }),
        ),
        &[],
    );
    // Subagent sub-x also emits file_write call_0 -> sub.rs before main resolves
    reducer.apply_daemon_event(
        &env(
            2,
            DaemonEvent::ToolCall(ToolCallDaemonEvent {
                call_id: "call_0".to_string(),
                input: Some(json!({ "path": "sub.rs", "content": "fn sub() {}" })),
                name: "file_write".to_string(),
                prompt_id: "p1".to_string(),
                raw_history_index: None,
                subagent_handle: Some("sub-x".to_string()),
                unknown_fields: Default::default(),
            }),
        ),
        &[],
    );
    // Main resolves call_0
    reducer.apply_daemon_event(
        &env(
            3,
            DaemonEvent::ToolResult(ToolResultDaemonEvent {
                call_id: "call_0".to_string(),
                content: Some("ok".to_string()),
                content_full: None,
                is_error: Some(false),
                prompt_id: "p1".to_string(),
                subagent_handle: None,
                write_target: Some("/tmp/repo/a.rs".to_string()),
                unknown_fields: Default::default(),
            }),
        ),
        &[],
    );
    // Subagent sub-x resolves call_0
    reducer.apply_daemon_event(
        &env(
            4,
            DaemonEvent::ToolResult(ToolResultDaemonEvent {
                call_id: "call_0".to_string(),
                content: Some("ok".to_string()),
                content_full: None,
                is_error: Some(false),
                prompt_id: "p1".to_string(),
                subagent_handle: Some("sub-x".to_string()),
                write_target: Some("/tmp/repo/sub.rs".to_string()),
                unknown_fields: Default::default(),
            }),
        ),
        &[],
    );

    let entries = reducer.evidence();
    assert_eq!(entries.len(), 2, "both main and subagent call_0 entries must be retained");
    assert!(
        entries
            .iter()
            .any(|e| e.subagent_id.is_none() && e.abs_path == "/tmp/repo/a.rs"),
        "expected main a.rs entry, got: {entries:?}"
    );
    assert!(
        entries
            .iter()
            .any(|e| e.subagent_id.as_deref() == Some("sub-x") && e.abs_path == "/tmp/repo/sub.rs"),
        "expected sub-x sub.rs entry, got: {entries:?}"
    );
}

#[tokio::test]
async fn resync_preserves_subagent_and_diff_preview_atomically_without_dropping_concurrent_live_entry()
{
    let project_dir = TempDir::new("resync-repo");
    let a_path = project_dir.path().join("a.rs");
    let turn0 = ScriptedTurn::new()
        .with_tool_calls(vec![ScriptedToolCall::new(
            "file_write",
            json!({ "path": "a.rs", "content": "fn a() {}\n" }),
            "ok",
        )
        .with_id("call-main-1")])
        .with_final_prose("turn 0 done");

    let sim = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0e1resync-test")
            .with_project_path(project_dir.path().to_string_lossy()),
    )
    .await
    .expect("start sim");
    sim.controller().enqueue_scripted_turn(turn0);

    let client = Arc::new(DaemonClient::new(
        sim.base_url(),
        sim.token().to_string().into(),
    ));
    let _ = client
        .prompt("run turn 0", Vec::new())
        .await
        .expect("send prompt");
    // Wait until turn 0 is committed in history.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let hist = client
            .get_history(Some("fresh"), None, Some(100))
            .await
            .expect("get history");
        if hist.value.items.len() >= 3 {
            break;
        }
        assert!(tokio::time::Instant::now() < deadline, "timed out waiting for history");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    let subscriber = Arc::new(SessionSubscriber::new(
        client,
        SessionMetadata::local(sim.session_id(), project_dir.path().to_string_lossy()),
    ));
    let _ = subscriber
        .load_baseline(SnapshotReplaceReason::Initial)
        .await
        .expect("initial baseline");
    let p0 = subscriber.surviving_turns()[0]
        .1
        .clone()
        .expect("turn 0 prompt_id");

    // Seed a locally observed diff_preview on main entry and a surviving subagent entry.
    let local_preview = DiffPreviewSummary {
        summary: "Created a.rs (+1 -0)".to_string(),
        old_path: None,
        new_path: "a.rs".to_string(),
        added_lines: 1,
        removed_lines: 0,
        omitted_line_count: 0,
        lines: vec![DiffPreviewLineSummary::Added {
            text: "fn a() {}".to_string(),
        }],
    };
    let sub_entry = EvidenceEntry {
        call_id: Some("call-sub-1".to_string()),
        prompt_id: Some(p0.clone()),
        turn_index: 0,
        kind: EvidenceKind::Write,
        abs_path: project_dir.path().join("sub.rs").to_string_lossy().to_string(),
        diff_preview: None,
        subagent_id: Some("sub-alpha".to_string()),
    };
    subscriber.set_evidence(vec![
        EvidenceEntry {
            call_id: Some("call-main-1".to_string()),
            prompt_id: Some(p0.clone()),
            turn_index: 0,
            kind: EvidenceKind::Write,
            abs_path: a_path.to_string_lossy().to_string(),
            diff_preview: Some(local_preview.clone()),
            subagent_id: None,
        },
        sub_entry.clone(),
    ]);

    // Resync must preserve both the local diff_preview and the surviving subagent entry
    // immediately inside replace_baseline (before any external merge runs).
    let _ = subscriber
        .resync(SnapshotReplaceReason::Resync)
        .await
        .expect("resync");
    let after_resync = subscriber.evidence();
    assert_eq!(after_resync.len(), 2, "resync kept main + subagent: {after_resync:?}");
    assert_eq!(
        after_resync[0].diff_preview.as_ref().map(|d| d.added_lines),
        Some(1),
        "resync preserved local diff_preview"
    );
    assert_eq!(after_resync[1], sub_entry, "resync preserved surviving subagent entry");

    // Verify merge_evidence_with runs atomically under the reducer lock so a concurrent live
    // ToolResult cannot be overwritten between read and write.
    let live_path = project_dir.path().join("live.rs").to_string_lossy().to_string();
    let live_call_env = DaemonEventEnvelope {
        seq: Some(10),
        emitted_at: "2026-12-18T14:55:00Z".to_string(),
        session_id: sim.session_id().to_string(),
        event: DaemonEvent::ToolCall(ToolCallDaemonEvent {
            call_id: "call-live-1".to_string(),
            input: Some(json!({ "path": "live.rs", "content": "fn live() {}" })),
            name: "file_write".to_string(),
            prompt_id: p0.clone(),
            raw_history_index: None,
            subagent_handle: Some("sub-beta".to_string()),
            unknown_fields: Default::default(),
        }),
        unknown_fields: Default::default(),
    };
    let _ = subscriber.ingest_daemon_event(&live_call_env, &[]);

    let live_result_env = DaemonEventEnvelope {
        seq: Some(11),
        emitted_at: "2026-12-18T14:55:01Z".to_string(),
        session_id: sim.session_id().to_string(),
        event: DaemonEvent::ToolResult(ToolResultDaemonEvent {
            call_id: "call-live-1".to_string(),
            content: Some("ok".to_string()),
            content_full: None,
            is_error: Some(false),
            prompt_id: p0.clone(),
            subagent_handle: Some("sub-beta".to_string()),
            write_target: Some(live_path.clone()),
            unknown_fields: Default::default(),
        }),
        unknown_fields: Default::default(),
    };

    let persisted_extra = vec![EvidenceEntry {
        call_id: Some("call-persisted-sub".to_string()),
        prompt_id: Some(p0),
        turn_index: 0,
        kind: EvidenceKind::Edit,
        abs_path: project_dir.path().join("persisted.rs").to_string_lossy().to_string(),
        diff_preview: None,
        subagent_id: Some("sub-persisted".to_string()),
    }];

    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let sub_for_merge = subscriber.clone();
    let merge_thread = std::thread::spawn(move || {
        sub_for_merge.merge_evidence_with(|current, surviving| {
            entered_tx.send(()).expect("signal entered");
            release_rx.recv().expect("wait release");
            merge_reopened_evidence(persisted_extra, current, surviving, false)
        })
    });

    entered_rx.recv().expect("merge holds reducer lock");
    let sub_for_live = subscriber.clone();
    let live_thread = std::thread::spawn(move || {
        sub_for_live.ingest_daemon_event(&live_result_env, &[]);
    });
    std::thread::sleep(Duration::from_millis(20));
    release_tx.send(()).expect("release merge");

    let _ = merge_thread.join().expect("merge thread");
    live_thread.join().expect("live thread");

    let final_entries = subscriber.evidence();
    assert!(
        final_entries.iter().any(|e| e.call_id.as_deref() == Some("call-main-1")),
        "expected main entry, got: {final_entries:?}"
    );
    assert!(
        final_entries.iter().any(|e| e.call_id.as_deref() == Some("call-sub-1")),
        "expected surviving sub-alpha entry, got: {final_entries:?}"
    );
    assert!(
        final_entries.iter().any(|e| e.call_id.as_deref() == Some("call-persisted-sub")),
        "expected merged persisted subagent entry, got: {final_entries:?}"
    );
    assert!(
        final_entries
            .iter()
            .any(|e| e.call_id.as_deref() == Some("call-live-1") && e.abs_path == live_path),
        "expected concurrent live entry not to be overwritten, got: {final_entries:?}"
    );

    sim.shutdown().await;
}

#[tokio::test]
async fn subagent_with_distinct_prompt_id_stamps_parent_survives_resync_and_drops_on_rewind_reprompt()
{
    let project_dir = TempDir::new("sub-parent-pid-repo");
    let turn0 = ScriptedTurn::new()
        .with_tool_calls(vec![ScriptedToolCall::new(
            "file_write",
            json!({ "path": "t0.rs", "content": "fn t0() {}\n" }),
            "ok",
        )
        .with_id("call-t0")])
        .with_final_prose("turn 0 done");
    let turn1 = ScriptedTurn::new()
        .with_tool_calls(vec![ScriptedToolCall::new(
            "file_write",
            json!({ "path": "t1.rs", "content": "fn t1() {}\n" }),
            "ok",
        )
        .with_id("call-t1")])
        .with_final_prose("turn 1 done");
    let turn1_reprompt = ScriptedTurn::new()
        .with_tool_calls(vec![ScriptedToolCall::new(
            "file_write",
            json!({ "path": "t1_new.rs", "content": "fn t1_new() {}\n" }),
            "ok",
        )
        .with_id("call-t1-new")])
        .with_final_prose("turn 1 reprompt done");

    let sim = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0e1subpid-test")
            .with_project_path(project_dir.path().to_string_lossy()),
    )
    .await
    .expect("start sim");
    sim.controller().enqueue_scripted_turn(turn0);
    sim.controller().enqueue_scripted_turn(turn1);
    sim.controller().enqueue_scripted_turn(turn1_reprompt);

    let client = Arc::new(DaemonClient::new(
        sim.base_url(),
        sim.token().to_string().into(),
    ));
    for prompt_text in ["run turn 0", "run turn 1"] {
        let _ = client.prompt(prompt_text, Vec::new()).await.expect("prompt");
    }
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let hist = client
            .get_history(Some("fresh"), None, Some(100))
            .await
            .expect("get history");
        if hist.value.items.len() >= 6 {
            break;
        }
        assert!(tokio::time::Instant::now() < deadline, "timed out waiting for 2 turns");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    let subscriber = SessionSubscriber::new(
        client.clone(),
        SessionMetadata::local(sim.session_id(), project_dir.path().to_string_lossy()),
    );
    let _ = subscriber
        .load_baseline(SnapshotReplaceReason::Initial)
        .await
        .expect("initial baseline");
    let surviving = subscriber.surviving_turns();
    assert_eq!(surviving.len(), 2, "expected 2 main turns: {surviving:?}");
    let p1 = surviving[1].1.clone().expect("turn 1 prompt_id");

    // Emit live SubagentStarted + ToolCall + ToolResult where the subagent carries its OWN
    // distinct PromptId ("p-subagent-v7" != p1), matching real Polytoken subagent behavior.
    let sub_prompt_id = "p-subagent-v7".to_string();
    assert_ne!(sub_prompt_id, p1);
    let sub_path = project_dir
        .path()
        .join("sub_worker.rs")
        .to_string_lossy()
        .to_string();
    let env = |seq, event| DaemonEventEnvelope {
        seq: Some(seq),
        emitted_at: "2026-12-18T15:10:00Z".to_string(),
        session_id: sim.session_id().to_string(),
        event,
        unknown_fields: Default::default(),
    };
    let _ = subscriber.ingest_daemon_event(
        &env(
            100,
            DaemonEvent::SubagentStarted(SubagentStartedDaemonEvent {
                handle: "sub-worker-v7".to_string(),
                model: "test-model".to_string(),
                occurred_at: Some("2026-12-18T15:10:00Z".to_string()),
                subagent_type: "worker".to_string(),
                unknown_fields: Default::default(),
            }),
        ),
        &[],
    );
    let _ = subscriber.ingest_daemon_event(
        &env(
            101,
            DaemonEvent::ToolCall(ToolCallDaemonEvent {
                call_id: "call-sub-v7".to_string(),
                input: Some(json!({ "path": "sub_worker.rs", "content": "fn sub() {}" })),
                name: "file_write".to_string(),
                prompt_id: sub_prompt_id.clone(),
                raw_history_index: None,
                subagent_handle: Some("sub-worker-v7".to_string()),
                unknown_fields: Default::default(),
            }),
        ),
        &[],
    );
    let _ = subscriber.ingest_daemon_event(
        &env(
            102,
            DaemonEvent::ToolResult(ToolResultDaemonEvent {
                call_id: "call-sub-v7".to_string(),
                content: Some("ok".to_string()),
                content_full: None,
                is_error: Some(false),
                prompt_id: sub_prompt_id,
                subagent_handle: Some("sub-worker-v7".to_string()),
                write_target: Some(sub_path.clone()),
                unknown_fields: Default::default(),
            }),
        ),
        &[],
    );

    // 1. Recorded subagent EvidenceEntry carries the parent main turn's prompt_id and turn_index.
    let recorded = subscriber.evidence();
    let sub_entry = recorded
        .iter()
        .find(|e| e.call_id.as_deref() == Some("call-sub-v7"))
        .expect("subagent entry recorded")
        .clone();
    assert_eq!(sub_entry.turn_index, 1);
    assert_eq!(sub_entry.prompt_id.as_deref(), Some(p1.as_str()));
    assert_eq!(sub_entry.subagent_id.as_deref(), Some("sub-worker-v7"));
    assert_eq!(sub_entry.abs_path, sub_path);

    // 2. Survives Resync replace_baseline AND Initial replace_baseline + sync_session_evidence merge.
    let _ = subscriber
        .resync(SnapshotReplaceReason::Resync)
        .await
        .expect("resync");
    assert!(
        subscriber
            .evidence()
            .iter()
            .any(|e| e == &sub_entry),
        "subagent entry must survive Resync replace_baseline: {:?}",
        subscriber.evidence()
    );

    let persisted = subscriber.evidence();
    let reopened = SessionSubscriber::new(
        client.clone(),
        SessionMetadata::local(sim.session_id(), project_dir.path().to_string_lossy()),
    );
    reopened.seed_evidence(persisted.clone());
    let _ = reopened
        .load_baseline(SnapshotReplaceReason::Initial)
        .await
        .expect("reopened initial baseline");
    let after_sync_merge = reopened.merge_evidence_with(|current, surviving_turns| {
        merge_reopened_evidence(persisted.clone(), current, surviving_turns, false)
    });
    assert!(
        after_sync_merge.iter().any(|e| e == &sub_entry),
        "subagent entry must survive Initial replace_baseline and sync_session_evidence merge: {after_sync_merge:?}"
    );

    // 3. Rewind turn 1 and re-prompt with a new turn (p3) at turn_index 1 -> subagent entry is dropped.
    let _ = client
        .rewind(Some(&p1), None, Some(vec!["conversation".to_string()]), None)
        .await
        .expect("rewind turn 1");
    let reprompt_resp = client
        .prompt("run replacement turn 1", Vec::new())
        .await
        .expect("re-prompt");
    let p3 = reprompt_resp.prompt_id;
    assert_ne!(p3, p1);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let hist = client
            .get_history(Some("fresh"), None, Some(100))
            .await
            .expect("get history after reprompt");
        if hist.value.items.iter().any(|item| {
            item.prompt_id.as_deref() == Some(p3.as_str())
        }) && hist.value.items.len() >= 6
        {
            break;
        }
        assert!(tokio::time::Instant::now() < deadline, "timed out waiting for reprompt turn");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    let _ = reopened
        .resync(SnapshotReplaceReason::Rewind)
        .await
        .expect("rewind resync");
    let after_rewind_merge = reopened.merge_evidence_with(|current, surviving_turns| {
        merge_reopened_evidence(persisted.clone(), current, surviving_turns, true)
    });
    assert!(
        after_rewind_merge
            .iter()
            .all(|e| e.call_id.as_deref() != Some("call-sub-v7")),
        "subagent entry from rewound turn p1 must be dropped after re-prompt p3: {after_rewind_merge:?}"
    );
    assert!(
        after_rewind_merge
            .iter()
            .any(|e| e.call_id.as_deref() == Some("call-t1-new")
                && e.prompt_id.as_deref() == Some(p3.as_str())),
        "expected new turn p3 evidence to be present: {after_rewind_merge:?}"
    );

    sim.shutdown().await;
}

#[cfg(unix)]
#[tokio::test]
async fn local_symlink_escape_excluded_while_deleted_in_project_file_remains_eligible() {
    use std::os::unix::fs::symlink;

    let state_dir = TempDir::new("symlink-state");
    let data_dir = TempDir::new("symlink-data");
    let sessions_v1 = data_dir.path().join("sessions-v1");
    let project_dir = TempDir::new("symlink-repo");
    let outside_dir = TempDir::new("symlink-outside");
    std::fs::create_dir_all(&sessions_v1).expect("create sessions-v1");
    std::fs::create_dir_all(project_dir.path().join("src")).expect("create src");

    // 1. External directory symlink inside project root: /repo/generated -> /tmp/output
    let generated_link = project_dir.path().join("generated");
    symlink(outside_dir.path(), &generated_link).expect("create external dir symlink");
    let external_report = outside_dir.path().join("report.html");
    std::fs::write(&external_report, "<h1>Outside</h1>\n").expect("write external report");

    // 2. Ordinary in-project file that is edited and then deleted on disk
    let deleted_rs = project_dir.path().join("src/deleted.rs");
    std::fs::write(&deleted_rs, "pub fn old() {}\n").expect("write deleted.rs");

    let ext_write_preview =
        ScriptedDiffPreview::new("Wrote generated/report.html (+1 -0)", "generated/report.html")
            .with_lines(vec![ScriptedDiffPreviewLine::Added(
                "<h1>Outside</h1>".to_string(),
            )]);
    let deleted_edit_preview =
        ScriptedDiffPreview::new("Edited src/deleted.rs (+1 -1)", "src/deleted.rs")
            .with_old_path("src/deleted.rs")
            .with_lines(vec![
                ScriptedDiffPreviewLine::Removed("pub fn old() {}".to_string()),
                ScriptedDiffPreviewLine::Added("pub fn updated() {}".to_string()),
            ]);

    let turn0 = ScriptedTurn::new()
        .with_tool_calls(vec![
            ScriptedToolCall::new(
                "file_read",
                json!({ "path": "generated/report.html" }),
                "<h1>Outside</h1>",
            )
            .with_id("call-ext-read"),
            ScriptedToolCall::file_write(
                "generated/report.html",
                "<h1>Outside</h1>\n",
                generated_link.join("report.html").to_string_lossy(),
                ext_write_preview,
            )
            .with_id("call-ext-write"),
            ScriptedToolCall::file_edit(
                "src/deleted.rs",
                "pub fn old() {}",
                "pub fn updated() {}",
                deleted_rs.to_string_lossy(),
                deleted_edit_preview,
            )
            .with_id("call-in-project-edit"),
        ])
        .with_final_prose("done");

    let sim = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0e1sym-test")
            .with_project_path(project_dir.path().to_string_lossy()),
    )
    .await
    .expect("start sim");
    sim.controller().enqueue_scripted_turn(turn0);
    sim.write_session_files(&sessions_v1).expect("write session files");

    let session_key = format!("local:{}", sim.session_id());
    let core = Core::with_options(core_options(state_dir.path(), data_dir.path()))
        .await
        .expect("core");
    let mut events = core.subscribe();
    let _ = expect_ok(&core.rpc(json!({ "type": "get_bootstrap" })).await);
    let _ = expect_ok(
        &core
            .rpc(json!({ "type": "subscribe_session", "session_key": session_key }))
            .await,
    );

    let sent = expect_ok(
        &core
            .rpc(json!({
                "type": "send_prompt",
                "session_key": session_key,
                "client_draft_id": "d-sym",
                "text": "touch files"
            }))
            .await,
    )
    .clone();
    let pid = sent["prompt_id"].as_str().expect("prompt_id").to_string();
    let _ = recv_until(&mut events, |e| {
        e["type"] == "session_turn_delta"
            && e["turn"]["prompt_id"] == pid
            && e["turn"]["completion"]["state"] == "completed_collapsed"
    })
    .await;

    // Delete the ordinary in-project file after editing it.
    std::fs::remove_file(&deleted_rs).expect("delete src/deleted.rs");
    assert!(!deleted_rs.exists());

    // Live session_evidence: external symlink read/write excluded; deleted in-project edit + preview retained.
    let live = fetch_evidence(&core, &session_key).await;
    assert_eq!(
        live.entries.len(),
        1,
        "only in-project deleted.rs edit should remain eligible, got: {:?}",
        live.entries
    );
    assert_eq!(live.entries[0].call_id.as_deref(), Some("call-in-project-edit"));
    assert_eq!(live.entries[0].kind, EvidenceKind::Edit);
    assert_eq!(live.entries[0].abs_path, deleted_rs.to_string_lossy());
    assert_eq!(
        live.entries[0].diff_preview.as_ref().map(|d| d.added_lines),
        Some(1),
        "retained diff_preview for deleted in-project file must remain available"
    );

    // Stopped/unsubscribed session reading persisted evidence (including a pre-existing stale
    // external symlink entry injected into store): RPC still filters out the symlink escape
    // and keeps the deleted in-project file.
    drop(core);
    let mut store = ClientStore::load(state_dir.path()).expect("load store");
    let mut seeded = store.session_evidence(&session_key);
    seeded.push(EvidenceEntry {
        call_id: Some("call-stale-persisted-ext".to_string()),
        prompt_id: Some(pid.clone()),
        turn_index: 0,
        kind: EvidenceKind::Read,
        abs_path: generated_link.join("report.html").to_string_lossy().to_string(),
        diff_preview: None,
        subagent_id: None,
    });
    store
        .set_session_evidence(&session_key, seeded)
        .expect("persist stale external entry");

    let reopened_core = Core::with_options(core_options(state_dir.path(), data_dir.path()))
        .await
        .expect("reopened core");
    let _ = expect_ok(&reopened_core.rpc(json!({ "type": "get_bootstrap" })).await);
    let stopped_evidence = fetch_evidence(&reopened_core, &session_key).await;
    assert_eq!(
        stopped_evidence.entries.len(),
        1,
        "stopped session_evidence must also exclude external symlink entry: {:?}",
        stopped_evidence.entries
    );
    assert_eq!(
        stopped_evidence.entries[0].call_id.as_deref(),
        Some("call-in-project-edit")
    );
    assert!(stopped_evidence.entries[0].diff_preview.is_some());

    drop(reopened_core);
    sim.shutdown().await;
}

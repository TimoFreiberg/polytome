use std::path::{Path, PathBuf};
use std::time::Duration;

use pt_bridge::{AppMode, EvidenceKind, SessionEvidenceResponse};
use pt_client::{SessionMetadata, SessionReducer};
use pt_core::store::ClientStore;
use pt_core::{Core, CoreOptions};
use pt_sim::{
    ScriptedDiffPreview, ScriptedDiffPreviewLine, ScriptedToolCall, ScriptedTurn, SimConfig,
    SimDaemon,
};
use pt_wire::{DaemonEvent, DaemonEventEnvelope, ToolCallDaemonEvent, ToolResultDaemonEvent};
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
        dev_ui_feedback_enabled: false,
        state_dir_override: Some(state_dir.to_path_buf()),
        polytoken_data_dir_override: Some(data_dir.to_path_buf()),
        polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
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
    assert_eq!(entries[0].diff_preview.as_ref().map(|d| d.added_lines), Some(1));
}

use crate::updater::RemoteUpdater;
use pt_core::{Core, RpcError};
use serde_json::{json, Value};
use std::sync::Arc;

fn allowed(req: &Value) -> bool {
    match req["type"].as_str().unwrap_or_default() {
        "get_bootstrap"
        | "list_historical_sessions"
        | "list_projects"
        | "check_local_path"
        | "search_project_files"
        | "create_session"
        | "resume_session"
        | "archive_session"
        | "undo_archive_session"
        | "subscribe_session"
        | "unsubscribe_session"
        | "load_older_history"
        | "send_prompt"
        | "dequeue_newest_prompt"
        | "cancel_turn"
        | "background_current_tool"
        | "respond_interrogative"
        | "set_facet"
        | "set_model"
        | "set_model_option"
        | "set_permission_monitor"
        | "set_title"
        | "toggle_star"
        | "set_session_unread"
        | "get_effective_tools"
        | "set_autodrain"
        | "get_job_detail"
        | "get_job_output"
        | "get_job_result"
        | "get_subagent_history"
        | "search_session_files"
        | "read_vfs"
        | "read_local_image"
        | "read_attachment"
        | "attachment_upload_start"
        | "attachment_upload_chunk"
        | "attachment_upload_finish"
        | "attachment_upload_abort"
        | "revoke_artifact_ticket"
        | "list_vcs_workspaces"
        | "get_vcs_status"
        | "get_vcs_diff"
        | "get_vcs_file_lines"
        | "list_feedback_artifacts"
        | "fs_list"
        | "fs_read"
        | "fs_read_image"
        | "fs_catalog"
        | "session_evidence"
        | "resolve_transcript_paths"
        | "search_conversations"
        | "get_prompt_history" => true,
        // Plugin surfaces can proxy arbitrary methods to daemon endpoints.
        "open_artifact_ticket" => req["target"]["kind"] == "file",
        _ => false,
    }
}

fn encode_updater_result<T: serde::Serialize>(res: Result<T, RpcError>) -> Value {
    match res {
        Ok(data) => json!({ "ok": true, "data": data }),
        Err(error) => json!({ "ok": false, "error": error }),
    }
}

pub async fn dispatch(
    core: &Core,
    updater: &Arc<RemoteUpdater>,
    req: Value,
    origin: &str,
) -> Value {
    match req["type"].as_str().unwrap_or_default() {
        "get_update_state" => return json!({ "ok": true, "data": updater.get_state() }),
        "check_for_update" => return encode_updater_result(updater.check_for_update()),
        "install_update" => return encode_updater_result(updater.install_update()),
        "commit_update_install" => return encode_updater_result(updater.commit_update_install()),
        "abort_update_install" => {
            let reason = req
                .get("reason")
                .and_then(Value::as_str)
                .map(str::to_string);
            return encode_updater_result(updater.abort_update_install(reason));
        }
        _ => {}
    }
    if !allowed(&req) {
        return json!({"ok":false,"error":{"code":"remote_forbidden",
            "message":"This operation is unavailable on the remote host.",
            "raw":{"type":req.get("type")},"retryable":false}});
    }
    let ticket = req["type"] == "open_artifact_ticket";
    let mut res = core.rpc(req).await;
    if ticket && res["ok"] == true {
        let local = format!("http://127.0.0.1:{}/sandbox/", core.sandbox_port());
        let Some(path) = res["data"]["sandbox_url"]
            .as_str()
            .and_then(|u| u.strip_prefix(&local))
        else {
            return json!({"ok":false,"error":{"code":"invalid_ticket","message":"Unexpected sandbox URL"}});
        };
        res["data"]["sandbox_url"] = json!(format!("{origin}/sandbox/{path}"));
    }
    res
}

#[cfg(test)]
#[test]
fn phone_operations_are_forwarded() {
    for kind in [
        "get_bootstrap",
        "subscribe_session",
        "unsubscribe_session",
        "load_older_history",
        "send_prompt",
        "dequeue_newest_prompt",
        "cancel_turn",
        "respond_interrogative",
        "set_model",
        "set_model_option",
        "set_facet",
        "set_permission_monitor",
        "create_session",
        "archive_session",
        "get_vcs_diff",
        "fs_read",
        "get_job_output",
    ] {
        assert!(allowed(&json!({"type":kind})), "{kind}");
    }
}

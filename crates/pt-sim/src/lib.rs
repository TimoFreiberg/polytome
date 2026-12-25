//! Deterministic in-process mock Polytoken daemon (`pt-sim`).
//!
//! `pt-sim` exposes an axum HTTP + SSE server that mirrors Polytoken 0.10.3's daemon
//! API surface closely enough for bridge, fleet, and UI tests. A [`SimController`]
//! drives deterministic sync records, live daemon events, scripted turns, cursor
//! expiry, operation-window rotation, and daemon-epoch rotation.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::convert::Infallible;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::body::{Body, Bytes};
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{header, Request, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{broadcast, watch};
use tokio_stream::wrappers::errors::BroadcastStreamRecvError;
use tokio_stream::wrappers::BroadcastStream;
use uuid::Uuid;

use pt_wire::*;

// ============================================================================
// Errors & Cursor Arguments
// ============================================================================

#[derive(Debug, thiserror::Error)]
pub enum SimError {
    #[error("simulator I/O failed: {0}")]
    Io(#[from] std::io::Error),
    #[error("simulator JSON failed: {0}")]
    Json(#[from] serde_json::Error),
}

/// Cursor argument accepted by [`SimController::expire_cursors_before`].
///
/// Accepts numeric cursors (`u64`, `usize`) as well as wire cursors (`&str`, `String`).
pub trait SimCursorArg {
    fn into_cursor_u64(self) -> u64;
}

impl SimCursorArg for u64 {
    fn into_cursor_u64(self) -> u64 {
        self
    }
}

impl SimCursorArg for usize {
    fn into_cursor_u64(self) -> u64 {
        self as u64
    }
}

impl SimCursorArg for &str {
    fn into_cursor_u64(self) -> u64 {
        self.trim().parse::<u64>().unwrap_or(0)
    }
}

impl SimCursorArg for String {
    fn into_cursor_u64(self) -> u64 {
        self.trim().parse::<u64>().unwrap_or(0)
    }
}

impl SimCursorArg for &String {
    fn into_cursor_u64(self) -> u64 {
        self.trim().parse::<u64>().unwrap_or(0)
    }
}

// ============================================================================
// Configuration
// ============================================================================

#[derive(Debug, Clone, Default)]
pub struct SimConfig {
    pub token: Option<String>,
    pub session_id: Option<String>,
    pub project_path: Option<String>,
    pub session_dir: Option<String>,
    pub session_title: Option<String>,
    pub model: Option<String>,
    pub facet: Option<String>,
    pub version: Option<String>,
    pub daemon_epoch: Option<String>,
    pub catalog_revision: Option<String>,
    pub features: Vec<String>,
    pub facets: Vec<Value>,
    pub models: Vec<Value>,
    pub skills: Vec<Value>,
    pub subagents: Vec<Value>,
    pub tools: Vec<Value>,
    pub mcp: Vec<Value>,
    pub plugins: Vec<PluginStatusEntry>,
    pub history: Vec<PublicHistoryItemV1>,
    pub seeded_turns: Vec<(String, ScriptedTurn)>,
    pub session_starred: bool,
    pub broadcast_capacity: Option<usize>,
    pub history_page_item_limit: Option<usize>,
    pub history_page_byte_limit: Option<usize>,
    pub history_checkpoint_ttl_secs: Option<u64>,
    pub max_history_checkpoints: Option<usize>,
    /// When true, simulates Polytoken 0.10.6 `non_public` log records (`state_update`,
    /// `turn_outcome_v1`) that advance `raw_index` and `sync.history.total_items` without
    /// appearing in public `GET /history?checkpoint=...` pages.
    pub private_turn_outcomes: bool,
}

impl SimConfig {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_token(mut self, token: impl Into<String>) -> Self {
        self.token = Some(token.into());
        self
    }

    pub fn with_session_id(mut self, session_id: impl Into<String>) -> Self {
        self.session_id = Some(session_id.into());
        self
    }

    pub fn with_project_path(mut self, project_path: impl Into<String>) -> Self {
        self.project_path = Some(project_path.into());
        self
    }

    pub fn with_session_dir(mut self, session_dir: impl Into<String>) -> Self {
        self.session_dir = Some(session_dir.into());
        self
    }

    pub fn with_title(mut self, title: impl Into<String>) -> Self {
        self.session_title = Some(title.into());
        self
    }

    pub fn with_model(mut self, model: impl Into<String>) -> Self {
        self.model = Some(model.into());
        self
    }

    pub fn with_facet(mut self, facet: impl Into<String>) -> Self {
        self.facet = Some(facet.into());
        self
    }

    pub fn with_daemon_epoch(mut self, epoch: impl Into<String>) -> Self {
        self.daemon_epoch = Some(epoch.into());
        self
    }

    pub fn with_private_turn_outcomes(mut self, enabled: bool) -> Self {
        self.private_turn_outcomes = enabled;
        self
    }

    pub fn with_seeded_turn(mut self, user_prompt: impl Into<String>, turn: ScriptedTurn) -> Self {
        self.seeded_turns.push((user_prompt.into(), turn));
        self
    }

    pub fn with_broadcast_capacity(mut self, capacity: usize) -> Self {
        self.broadcast_capacity = Some(capacity.max(1));
        self
    }

    pub fn with_history_page_item_limit(mut self, limit: usize) -> Self {
        self.history_page_item_limit = Some(limit.max(1));
        self
    }

    pub fn with_history_page_byte_limit(mut self, limit: usize) -> Self {
        self.history_page_byte_limit = Some(limit.max(1));
        self
    }

    pub fn with_history_checkpoint_ttl_secs(mut self, ttl_secs: u64) -> Self {
        self.history_checkpoint_ttl_secs = Some(ttl_secs);
        self
    }

    pub fn with_max_history_checkpoints(mut self, max_checkpoints: usize) -> Self {
        self.max_history_checkpoints = Some(max_checkpoints.max(1));
        self
    }
}

// ============================================================================
// Scripted Turn / Interrogative / Cache Types
// ============================================================================

#[derive(Debug, Clone)]
pub enum ScriptedInterrogativeKind {
    AskUserQuestion,
    PlanHandoff,
    Permission,
    GoalProposal,
    Clarification,
    Confirmation,
    Capability,
    Custom(InterrogativeType),
}

impl ScriptedInterrogativeKind {
    fn interrogative_type(&self) -> InterrogativeType {
        match self {
            Self::AskUserQuestion => InterrogativeType::AskUserQuestion,
            Self::PlanHandoff => InterrogativeType::PlanHandoff,
            Self::Permission => InterrogativeType::Permission,
            Self::GoalProposal => InterrogativeType::GoalProposal,
            Self::Clarification => InterrogativeType::Clarification,
            Self::Confirmation => InterrogativeType::Confirmation,
            Self::Capability => InterrogativeType::Capability,
            Self::Custom(t) => t.clone(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct ScriptedInterrogative {
    pub id: Option<String>,
    pub kind: ScriptedInterrogativeKind,
    pub prompt_id: Option<String>,
    pub question: String,
    pub display: Option<String>,
    pub allowed_responses: Vec<String>,
    pub persistence_choices: Vec<String>,
    pub extension_context: Option<ExtensionContext>,
    pub clarification_options: Option<Vec<ClarificationOption>>,
    pub goal_proposal: Option<GoalProposalContext>,
    pub plan_handoff: Option<PlanHandoffContext>,
    pub permission_tool_call: Option<PermissionToolCallContext>,
    pub permission_candidate_rule: Option<PermissionCandidateRuleContext>,
    pub permission_classifier_unsure_report: Option<PermissionClassifierUnsureReportV1>,
    pub questions: Option<Vec<AskUserQuestion>>,
}

impl Default for ScriptedInterrogative {
    fn default() -> Self {
        Self {
            id: None,
            kind: ScriptedInterrogativeKind::Confirmation,
            prompt_id: None,
            question: "Simulated interrogative?".to_string(),
            display: None,
            allowed_responses: Vec::new(),
            persistence_choices: Vec::new(),
            extension_context: None,
            clarification_options: None,
            goal_proposal: None,
            plan_handoff: None,
            permission_tool_call: None,
            permission_candidate_rule: None,
            permission_classifier_unsure_report: None,
            questions: None,
        }
    }
}

impl ScriptedInterrogative {
    pub fn new(kind: ScriptedInterrogativeKind, question: impl Into<String>) -> Self {
        Self {
            kind,
            question: question.into(),
            ..Self::default()
        }
    }

    pub fn with_id(mut self, id: impl Into<String>) -> Self {
        self.id = Some(id.into());
        self
    }

    pub fn with_prompt_id(mut self, prompt_id: impl Into<String>) -> Self {
        self.prompt_id = Some(prompt_id.into());
        self
    }

    pub fn with_display(mut self, display: impl Into<String>) -> Self {
        self.display = Some(display.into());
        self
    }

    pub fn with_allowed_responses(mut self, responses: Vec<String>) -> Self {
        self.allowed_responses = responses;
        self
    }

    pub fn with_persistence_choices(mut self, choices: Vec<String>) -> Self {
        self.persistence_choices = choices;
        self
    }

    pub fn ask_user_question(question: impl Into<String>) -> Self {
        let question = question.into();
        let payload_question = AskUserQuestion {
            id: "q1".to_string(),
            question: question.clone(),
            mode: AskUserQuestionMode::SingleSelect,
            allow_free_text: true,
            context: None,
            options: vec![
                AskUserQuestionOption {
                    id: "opt_a".to_string(),
                    label: "Option A".to_string(),
                    description: "First simulated option".to_string(),
                    justification: None,
                    unknown_fields: BTreeMap::new(),
                },
                AskUserQuestionOption {
                    id: "opt_b".to_string(),
                    label: "Option B".to_string(),
                    description: "Second simulated option".to_string(),
                    justification: None,
                    unknown_fields: BTreeMap::new(),
                },
            ],
            unknown_fields: BTreeMap::new(),
        };
        Self {
            kind: ScriptedInterrogativeKind::AskUserQuestion,
            question,
            questions: Some(vec![payload_question]),
            ..Self::default()
        }
    }

    pub fn plan_handoff(plan_path: impl Into<String>, title: impl Into<String>) -> Self {
        let plan_path = plan_path.into();
        let title = title.into();
        let context = PlanHandoffContext {
            plan_path: plan_path.clone(),
            display_path: plan_path,
            plan_text: format!("# {title}\n\nSimulated plan body.\n"),
            target_facet: "execute".to_string(),
            title: title.clone(),
            action_labels: PlanHandoffActionLabels {
                implement_new_context: "Implement in new context".to_string(),
                implement_current_context: "Implement in current context".to_string(),
                cancel: "Cancel".to_string(),
                refuse: "Refuse".to_string(),
                unknown_fields: BTreeMap::new(),
            },
            unknown_fields: BTreeMap::new(),
        };
        Self {
            kind: ScriptedInterrogativeKind::PlanHandoff,
            question: format!("Hand off plan: {title}"),
            plan_handoff: Some(context),
            ..Self::default()
        }
    }

    pub fn permission(question: impl Into<String>) -> Self {
        Self {
            kind: ScriptedInterrogativeKind::Permission,
            question: question.into(),
            permission_tool_call: Some(PermissionToolCallContext {
                tool_use_id: "call-permission".to_string(),
                tool_name: "shell_exec".to_string(),
                input: json!({"command": "echo simulated"}),
                unknown_fields: BTreeMap::new(),
            }),
            ..Self::default()
        }
    }

    /// Permission interrogative carrying a classifier-unsure report.
    pub fn permission_with_classifier_unsure(question: impl Into<String>) -> Self {
        let mut this = Self::permission(question);
        this.permission_classifier_unsure_report = Some(PermissionClassifierUnsureReportV1 {
            risk_level: "medium".to_string(),
            user_permissiveness_level: "balanced".to_string(),
            explanation: "Simulated classifier was unsure about this action.".to_string(),
            unknown_fields: BTreeMap::new(),
        });
        this
    }

    pub fn permission_unsure(question: impl Into<String>) -> Self {
        Self::permission_with_classifier_unsure(question)
    }

    pub fn goal_proposal(title: impl Into<String>, summary: impl Into<String>) -> Self {
        let title = title.into();
        let summary = summary.into();
        let context = GoalProposalContext {
            proposed_summary: summary.clone(),
            title: title.clone(),
            proposed_file_path: None,
            action_labels: GoalProposalActionLabels {
                accept: "Accept".to_string(),
                reject: "Reject".to_string(),
                unknown_fields: BTreeMap::new(),
            },
            unknown_fields: BTreeMap::new(),
        };
        Self {
            kind: ScriptedInterrogativeKind::GoalProposal,
            question: format!("Accept goal: {title}"),
            goal_proposal: Some(context),
            ..Self::default()
        }
    }

    pub fn clarification(question: impl Into<String>) -> Self {
        Self {
            kind: ScriptedInterrogativeKind::Clarification,
            clarification_options: Some(vec![ClarificationOption {
                key: "option_a".to_string(),
                label: "Option A".to_string(),
                unknown_fields: BTreeMap::new(),
            }]),
            ..Self::new(ScriptedInterrogativeKind::Clarification, question)
        }
    }

    pub fn confirmation(question: impl Into<String>) -> Self {
        Self::new(ScriptedInterrogativeKind::Confirmation, question)
    }

    pub fn capability(question: impl Into<String>) -> Self {
        Self::new(ScriptedInterrogativeKind::Capability, question)
    }
}

/// One line in a Polytoken v0.10.4 `DiffPreviewContent` (`event-schema.json` / `openapi.json`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScriptedDiffPreviewLine {
    Added(String),
    Removed(String),
    Context(String),
    Hunk { old_start: u32, old_len: u32, new_start: u32, new_len: u32 },
}

/// Bounded diff preview matching Polytoken v0.10.4 `DiffPreviewContent`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScriptedDiffPreview {
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    pub new_path: String,
    pub lines: Vec<ScriptedDiffPreviewLine>,
    #[serde(default)]
    pub omitted_line_count: u32,
}

impl ScriptedDiffPreview {
    pub fn new(summary: impl Into<String>, new_path: impl Into<String>) -> Self {
        Self { summary: summary.into(), old_path: None, new_path: new_path.into(), lines: Vec::new(), omitted_line_count: 0 }
    }
    pub fn with_old_path(mut self, old_path: impl Into<String>) -> Self { self.old_path = Some(old_path.into()); self }
    pub fn with_lines(mut self, lines: Vec<ScriptedDiffPreviewLine>) -> Self { self.lines = lines; self }
    pub fn with_omitted_line_count(mut self, omitted: u32) -> Self { self.omitted_line_count = omitted; self }
}

/// Persisted/live display content matching Polytoken v0.10.4 `ToolLiveDisplayContent`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScriptedLiveDisplay {
    DiffPreview(ScriptedDiffPreview),
    Text(String),
}

#[derive(Debug, Clone)]
pub struct ScriptedToolCall {
    pub call_id: Option<String>,
    pub name: String,
    pub input: Value,
    pub result: String,
    pub is_error: bool,
    pub write_target: Option<String>,
    pub live_display: Option<ScriptedLiveDisplay>,
}

impl ScriptedToolCall {
    pub fn new(name: impl Into<String>, input: Value, result: impl Into<String>) -> Self {
        Self { call_id: None, name: name.into(), input, result: result.into(), is_error: false, write_target: None, live_display: None }
    }
    pub fn with_id(mut self, call_id: impl Into<String>) -> Self { self.call_id = Some(call_id.into()); self }
    pub fn with_error(mut self, is_error: bool) -> Self { self.is_error = is_error; self }
    pub fn with_write_target(mut self, write_target: impl Into<String>) -> Self { self.write_target = Some(write_target.into()); self }
    pub fn with_diff_preview(mut self, preview: ScriptedDiffPreview) -> Self { self.live_display = Some(ScriptedLiveDisplay::DiffPreview(preview)); self }
    pub fn with_live_display(mut self, display: ScriptedLiveDisplay) -> Self { self.live_display = Some(display); self }

    pub fn file_write(path: impl Into<String>, content: impl Into<String>, write_target: impl Into<String>, preview: ScriptedDiffPreview) -> Self {
        let (path, content) = (path.into(), content.into());
        Self::new("file_write", json!({ "path": path, "content": content }), format!("Wrote {} bytes to {path}", content.len()))
            .with_write_target(write_target).with_diff_preview(preview)
    }

    pub fn file_edit(path: impl Into<String>, old_string: impl Into<String>, new_string: impl Into<String>, write_target: impl Into<String>, preview: ScriptedDiffPreview) -> Self {
        let summary = preview.summary.clone();
        Self::new("file_edit_search_replace", json!({ "path": path.into(), "old_string": old_string.into(), "new_string": new_string.into() }), summary)
            .with_write_target(write_target).with_diff_preview(preview)
    }

    pub fn file_delete(path: impl Into<String>, write_target: impl Into<String>, preview: ScriptedDiffPreview) -> Self {
        let path = path.into();
        Self::new("file_delete", json!({ "path": path }), format!("Deleted {path}"))
            .with_write_target(write_target).with_diff_preview(preview)
    }

    pub fn pushd(path: impl Into<String>, result: impl Into<String>) -> Self {
        Self::new("pushd", json!({ "path": path.into() }), result)
    }
}

#[derive(Debug, Clone)]
pub struct SimCacheWarmResult {
    pub model: String,
    pub outcome: String,
    pub duration_ms: u64,
    pub cached_tokens: Option<u32>,
    pub cache_write_tokens: Option<u32>,
    pub input_tokens: Option<u32>,
    pub output_tokens: Option<u32>,
    pub error_category: Option<String>,
}

impl SimCacheWarmResult {
    pub fn new(model: impl Into<String>, outcome: impl Into<String>) -> Self {
        Self {
            model: model.into(),
            outcome: outcome.into(),
            duration_ms: 42,
            cached_tokens: Some(1024),
            cache_write_tokens: Some(256),
            input_tokens: Some(1280),
            output_tokens: Some(0),
            error_category: None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct SimCacheWarmingPaused {
    pub model: String,
    pub reason: String,
    pub refreshes_completed: u32,
}

impl SimCacheWarmingPaused {
    pub fn new(model: impl Into<String>, reason: impl Into<String>) -> Self {
        Self {
            model: model.into(),
            reason: reason.into(),
            refreshes_completed: 1,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct ScriptedTurn {
    pub prompt_id: Option<String>,
    pub user_prompt: Option<String>,
    pub prose: String,
    pub prose_chunks: Vec<String>,
    pub final_prose: Option<String>,
    pub tool_calls: Vec<ScriptedToolCall>,
    pub interrogative: Option<ScriptedInterrogative>,
    pub superseded_by: Option<String>,
    pub outcome: Option<String>,
    pub ended_at: Option<String>,
    pub generation: Option<u64>,
    pub cache_warm_result: Option<SimCacheWarmResult>,
    pub cache_warming_paused: Option<SimCacheWarmingPaused>,
    pub leave_turn_open: bool,
    pub skip_turn_outcome: bool,
}

impl ScriptedTurn {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_prompt_id(mut self, prompt_id: impl Into<String>) -> Self {
        self.prompt_id = Some(prompt_id.into());
        self
    }

    pub fn with_user_prompt(mut self, prompt: impl Into<String>) -> Self {
        self.user_prompt = Some(prompt.into());
        self
    }

    pub fn with_prose(mut self, prose: impl Into<String>) -> Self {
        self.prose = prose.into();
        self
    }

    pub fn with_text(self, prose: impl Into<String>) -> Self {
        self.with_prose(prose)
    }

    pub fn with_prose_chunks(mut self, chunks: Vec<String>) -> Self {
        self.prose = chunks.concat();
        self.prose_chunks = chunks;
        self
    }

    /// Emits a trailing text block after all tool calls (the final markdown answer).
    pub fn with_final_prose(mut self, prose: impl Into<String>) -> Self {
        self.final_prose = Some(prose.into());
        self
    }

    pub fn with_tool_call(mut self, call: ScriptedToolCall) -> Self {
        self.tool_calls.push(call);
        self
    }

    pub fn with_tool_calls(mut self, calls: Vec<ScriptedToolCall>) -> Self {
        self.tool_calls.extend(calls);
        self
    }

    pub fn with_interrogative(mut self, interrogative: ScriptedInterrogative) -> Self {
        self.interrogative = Some(interrogative);
        self
    }

    pub fn with_superseded_by(mut self, prompt_id: impl Into<String>) -> Self {
        self.superseded_by = Some(prompt_id.into());
        self
    }

    pub fn with_outcome(mut self, outcome: impl Into<String>) -> Self {
        self.outcome = Some(outcome.into());
        self
    }

    pub fn with_cache_warm_result(
        mut self,
        model: impl Into<String>,
        outcome: impl Into<String>,
    ) -> Self {
        self.cache_warm_result = Some(SimCacheWarmResult::new(model, outcome));
        self
    }

    pub fn with_cache_warming_paused(
        mut self,
        model: impl Into<String>,
        reason: impl Into<String>,
    ) -> Self {
        self.cache_warming_paused = Some(SimCacheWarmingPaused::new(model, reason));
        self
    }

    pub fn leave_open(mut self) -> Self {
        self.leave_turn_open = true;
        self
    }

    pub fn without_turn_outcome(mut self) -> Self {
        self.skip_turn_outcome = true;
        self
    }
}

impl From<&str> for ScriptedTurn {
    fn from(value: &str) -> Self {
        Self::default().with_prose(value)
    }
}

impl From<String> for ScriptedTurn {
    fn from(value: String) -> Self {
        Self::default().with_prose(value)
    }
}

impl From<&String> for ScriptedTurn {
    fn from(value: &String) -> Self {
        Self::default().with_prose(value.clone())
    }
}

impl From<&ScriptedTurn> for ScriptedTurn {
    fn from(value: &ScriptedTurn) -> Self {
        value.clone()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TurnRunResult {
    pub prompt_id: String,
    pub generation: u64,
    pub cursor: String,
    pub outcome: String,
    pub interrogative_id: Option<String>,
}

// ============================================================================
// Internal State
// ============================================================================

#[derive(Debug, Clone)]
enum LiveFrame {
    Sync(Value),
    Daemon(Value),
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct OperationKey {
    window_id: String,
    operation: String,
}

#[derive(Debug, Clone)]
struct StoredOperationResponse {
    status: u16,
    body: Value,
    payload: Value,
}

#[derive(Debug, Clone)]
struct StoredSyncRecord {
    revision: u64,
    value: Value,
}

#[derive(Debug, Clone)]
struct PendingInterrogative {
    event: DaemonEvent,
    preview: PublicInterrogativePreviewV1,
    emitted_at: String,
}

#[derive(Debug, Clone)]
struct SimJob {
    handle: String,
    tool_name: String,
    kind: String,
    status: Value,
    created_at: String,
    updated_at: String,
    command_line: Option<String>,
    stdout: String,
    stderr: String,
    result: String,
    is_error: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum SimTerminateBehavior {
    /// Cleanly reaps the companion PID, removes written `record.json`, and stops HTTP listener.
    #[default]
    Shutdown,
    /// Responds to `/terminate` without stopping the HTTP server or companion process.
    Ignore,
    /// Stops the HTTP listener on `/terminate` while leaving the companion OS process alive.
    CloseHttpKeepProcess,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct SimReloadOutcome {
    pub facets_changed: bool,
    pub hooks_changed: bool,
    pub permissions_changed: bool,
    pub context_files_reloaded: bool,
    pub extensions_changed: bool,
    pub subagents_changed: bool,
    pub skills_changed: bool,
    pub mcp_servers_changed: bool,
    pub permission_monitor_changed: bool,
    pub plugins_changed: bool,
    pub plugins_deferred: bool,
    pub failed: Vec<String>,
    pub failed_details: Vec<String>,
    pub resulting_cursor: Option<String>,
    pub target_revision: Option<String>,
    pub extra_fields: BTreeMap<String, Value>,
    pub outer_event_extra_fields: BTreeMap<String, Value>,
    pub raw_completed_response: Option<Value>,
}

impl SimReloadOutcome {
    pub fn to_response_json(&self, queued: bool) -> Value {
        if let Some(raw) = &self.raw_completed_response {
            return raw.clone();
        }
        let mut obj = serde_json::Map::new();
        obj.insert("queued".to_string(), Value::Bool(queued));
        obj.insert("facets_changed".to_string(), Value::Bool(self.facets_changed));
        obj.insert("hooks_changed".to_string(), Value::Bool(self.hooks_changed));
        obj.insert(
            "permissions_changed".to_string(),
            Value::Bool(self.permissions_changed),
        );
        obj.insert(
            "context_files_reloaded".to_string(),
            Value::Bool(self.context_files_reloaded),
        );
        obj.insert(
            "extensions_changed".to_string(),
            Value::Bool(self.extensions_changed),
        );
        obj.insert(
            "subagents_changed".to_string(),
            Value::Bool(self.subagents_changed),
        );
        obj.insert("skills_changed".to_string(), Value::Bool(self.skills_changed));
        obj.insert(
            "mcp_servers_changed".to_string(),
            Value::Bool(self.mcp_servers_changed),
        );
        obj.insert(
            "permission_monitor_changed".to_string(),
            Value::Bool(self.permission_monitor_changed),
        );
        obj.insert(
            "plugins_changed".to_string(),
            Value::Bool(self.plugins_changed),
        );
        obj.insert(
            "plugins_deferred".to_string(),
            Value::Bool(self.plugins_deferred),
        );
        obj.insert(
            "failed".to_string(),
            Value::Array(self.failed.iter().cloned().map(Value::String).collect()),
        );
        obj.insert(
            "failed_details".to_string(),
            Value::Array(
                self.failed_details
                    .iter()
                    .cloned()
                    .map(Value::String)
                    .collect(),
            ),
        );
        if let Some(cursor) = &self.resulting_cursor {
            obj.insert("resulting_cursor".to_string(), Value::String(cursor.clone()));
        }
        if let Some(rev) = &self.target_revision {
            obj.insert("target_revision".to_string(), Value::String(rev.clone()));
        }
        for (k, v) in &self.extra_fields {
            obj.insert(k.clone(), v.clone());
        }
        Value::Object(obj)
    }
}

#[derive(Debug, Clone, Default)]
pub enum SimReloadBehavior {
    /// Immediate synchronous clean reload.
    #[default]
    Immediate,
    /// Immediate synchronous reload with a custom outcome (partial failure, deferred, unknown fields, etc.).
    ImmediateOutcome(SimReloadOutcome),
    /// Read a nonsecret `variables.provider` identity from a test-only JSON file on each reload.
    FixtureProvider { path: PathBuf },
    /// Same as `FixtureProvider`, but reads the fixture file at dispatch start and then sleeps
    /// `delay_ms` before returning HTTP 200 (used to deterministically exercise config edits
    /// arriving during an in-flight HTTP reload).
    DelayedFixtureProvider { path: PathBuf, delay_ms: u64 },
    /// Queued reload: returns HTTP 200 with `queued: true`, emits `reload_queued` SSE, and either
    /// completes automatically after `delay_ms` or waits for `complete_queued_reload()`.
    Queued {
        delay_ms: Option<u64>,
        completion: SimReloadOutcome,
        queued_extra_fields: BTreeMap<String, Value>,
    },
    /// Returns an HTTP error status + `{ code, message }` body (e.g. 409, 422, 500).
    HttpError {
        status: u16,
        code: String,
        message: String,
    },
    /// Returns a raw JSON body (e.g. `{}` or `{"reloaded": true}`) to test strict contract enforcement.
    RawBody { status: u16, body: Value },
}

const DEFAULT_HISTORY_PAGE_ITEM_LIMIT: usize = 200;
const DEFAULT_HISTORY_PAGE_BYTE_LIMIT: usize = 1024 * 1024;
const DEFAULT_HISTORY_CHECKPOINT_TTL_SECS: u64 = 600;
const DEFAULT_MAX_HISTORY_CHECKPOINTS: usize = 8;

#[derive(Debug, Clone)]
struct HistoryCheckpoint {
    id: String,
    items: Arc<[PublicHistoryItemV1]>,
    expires_at: String,
    expires_at_unix: i64,
}

struct CompanionProcess {
    child: std::process::Child,
}

impl CompanionProcess {
    fn spawn() -> Option<Self> {
        std::process::Command::new("/bin/cat")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .ok()
            .map(|child| Self { child })
    }

    fn pid(&self) -> u32 {
        self.child.id()
    }

    fn terminate_and_reap(&mut self) {
        let _ = self.child.stdin.take();
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Drop for CompanionProcess {
    fn drop(&mut self) {
        self.terminate_and_reap();
    }
}

#[derive(Debug, Clone)]
struct SimToolResultMeta {
    write_target: Option<String>,
    live_display: Option<ScriptedLiveDisplay>,
}

#[derive(Debug, Clone)]
struct SimQueuedPayload {
    admission_prompt_id: String,
    content: String,
    images: Vec<PromptImagePart>,
}

struct SimState {
    session_id: String,
    version: String,
    project_path: String,
    session_dir: Option<String>,
    parent_session_id: Option<String>,
    pid: u32,
    port: u16,
    process_start_token: u64,
    started_at: String,
    last_heartbeat_at: String,
    lineage: String,
    daemon_epoch: String,
    catalog_revision: String,
    features: Vec<String>,
    cursor_seq: u64,
    min_retained_cursor: u64,
    sync_records: VecDeque<StoredSyncRecord>,
    live_seq: u64,
    emitted_events: Vec<Value>,
    facets_catalog: Vec<Value>,
    models_catalog: Vec<pt_wire::DaemonCatalogModelV1>,
    skills_catalog: Vec<Value>,
    subagents_catalog: Vec<Value>,
    tools_catalog: Vec<Value>,
    mcp_catalog: Vec<Value>,
    active_facet: String,
    active_model: String,
    active_reasoning_effort: Option<String>,
    model_options: Option<Value>,
    permission_monitor: Value,
    cwd: String,
    project_cwd: String,
    source_control: Option<SourceControlSnapshot>,
    flags: Vec<FlagEntry>,
    active_plan: Option<String>,
    conversation_updates: Vec<ConversationUpdateV1>,
    context_usage: Option<ContextUsageSnapshot>,
    last_compaction_summary: Option<String>,
    last_compaction_id: Option<String>,
    current_goal: Option<CurrentGoal>,
    goal_counter: u64,
    mcp_servers: Vec<McpServerStatusEntry>,
    session_starred: bool,
    session_title: String,
    inferred_title: String,
    title_override: Option<String>,
    title_applied: Option<bool>,
    turn_in_flight: bool,
    turn: Option<PublicTurnStateV1>,
    turn_generation: u64,
    active_blocks: Vec<PublicBlockV1>,
    queue_items: Vec<PublicQueuedInputV1>,
    queue_full_payloads: HashMap<String, SimQueuedPayload>,
    queue_revision: u64,
    pending_interrogatives: BTreeMap<String, PendingInterrogative>,
    last_interrogative_response: Option<(String, Value)>,
    history: Vec<PublicHistoryItemV1>,
    tool_result_meta: HashMap<(u64, String), SimToolResultMeta>,
    next_raw_index: u64,
    sync_history_total_items: u64,
    private_turn_outcomes: bool,
    history_get_count: u64,
    history_checkpoints: VecDeque<HistoryCheckpoint>,
    checkpoint_counter: u64,
    history_page_item_limit: usize,
    history_page_byte_limit: usize,
    history_checkpoint_ttl_secs: u64,
    max_history_checkpoints: usize,
    history_token_secret: u128,
    client_context: ClientContextResponse,
    client_context_requests: Vec<Value>,
    fail_next_client_context: bool,
    fail_next_history_continuations: usize,
    todos: Vec<TodoSnapshot>,
    jobs: BTreeMap<String, SimJob>,
    surfaces: Vec<SurfaceSnapshotV1>,
    notification_count: u64,
    notification_autodrain: bool,
    operation_window: Option<PublicOperationWindowV1>,
    operation_window_ttl_secs: u64,
    window_counter: u64,
    expired_windows: HashSet<String>,
    window_alias: HashMap<String, String>,
    operation_ledger: HashMap<OperationKey, StoredOperationResponse>,
    plugins: Vec<PluginStatusEntry>,
    plugin_surfaces: HashMap<String, String>,
    mcp_oauth_started: HashSet<String>,
    subagent_histories: HashMap<String, Vec<Value>>,
    queued_scripted_turns: VecDeque<ScriptedTurn>,
    last_prompt_id: Option<String>,
    last_assistant_text: Option<String>,
    last_rewind: Option<Value>,
    terminated: bool,
    terminate_behavior: SimTerminateBehavior,
    reload_behavior: SimReloadBehavior,
    next_model_conflict: Option<String>,
    reload_count: usize,
    fixture_provider: Option<String>,
    pending_queued_reload: Option<SimReloadOutcome>,
    sync_summary_delay_ms: u64,
    state_delay_ms: u64,
    state_error_status: Option<u16>,
    tui_attachment_delay_ms: u64,
    fail_permission_monitor_gets: usize,
    fail_autodrain_gets: usize,
    tui_attachment: Option<pt_wire::TuiAttachmentSnapshot>,
    tui_attachment_extra_fields: BTreeMap<String, Value>,
    sync_extra_fields: BTreeMap<String, Value>,
    state_extra_fields: BTreeMap<String, Value>,
    jobs_extra_fields: BTreeMap<String, Value>,
    sync_turn_phase_override: Option<String>,
    fail_tui_attachment_gets: usize,
    written_record_path: Option<PathBuf>,
    companion: Option<CompanionProcess>,
}

struct SimShared {
    token: String,
    session_id: String,
    state: Mutex<SimState>,
    live_tx: broadcast::Sender<LiveFrame>,
    shutdown_tx: watch::Sender<bool>,
}

impl SimShared {
    fn state(&self) -> MutexGuard<'_, SimState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
}

// ============================================================================
// Public Handle & Controller
// ============================================================================

pub struct SimDaemonHandle {
    shared: Arc<SimShared>,
    addr: SocketAddr,
    token: String,
    session_id: String,
    controller: SimController,
    shutdown_tx: Option<watch::Sender<bool>>,
    join: Option<tokio::task::JoinHandle<()>>,
}

impl SimDaemonHandle {
    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    pub fn base_url(&self) -> String {
        format!("http://{}", self.addr)
    }

    pub fn token(&self) -> &str {
        &self.token
    }

    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    pub fn controller(&self) -> SimController {
        self.controller.clone()
    }

    /// Writes a Polytoken-compatible session directory (`session.json`, `record.json`, and a
    /// `0600` `credential.json`) under `sessions_v1_dir/<session_id>`.
    pub fn write_session_files(&self, sessions_v1_dir: &Path) -> Result<PathBuf, SimError> {
        let base = if sessions_v1_dir.is_absolute() {
            sessions_v1_dir.to_path_buf()
        } else {
            std::env::current_dir()?.join(sessions_v1_dir)
        };
        let session_dir = base.join(&self.session_id);
        std::fs::create_dir_all(&session_dir)?;

        let credential_path = session_dir.join("credential.json");
        let credential = json!({
            "version": 1,
            "kind": "polytoken-daemon-credential",
            "token": self.token,
        });
        std::fs::write(
            &credential_path,
            format!("{}\n", serde_json::to_string_pretty(&credential)?),
        )?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(
                &credential_path,
                std::fs::Permissions::from_mode(0o600),
            )?;
        }

        let (project_path, model, effort, title, started_at, active_facet, pid, start_token) = {
            let mut st = self.shared.state();
            st.written_record_path = Some(session_dir.join("record.json"));
            (
                st.project_path.clone(),
                st.active_model.clone(),
                st.active_reasoning_effort.clone(),
                st.session_title.clone(),
                st.started_at.clone(),
                st.active_facet.clone(),
                st.pid,
                st.process_start_token,
            )
        };
        let now = now_rfc3339();

        let record = json!({
            "session_id": self.session_id,
            "pid": pid,
            "process_start_token": start_token,
            "port": self.addr.port(),
            "project_path": project_path,
            "parent_session_id": {"kind": "standalone"},
            "started_at": started_at,
            "last_heartbeat_at": now,
            "model": model,
            "session_title": title,
            "credential_file_path": credential_path.to_string_lossy(),
        });
        std::fs::write(
            session_dir.join("record.json"),
            format!("{}\n", serde_json::to_string_pretty(&record)?),
        )?;

        let session = json!({
            "version": 2,
            "session_id": self.session_id,
            "project_path": project_path,
            "created_at": started_at,
            "last_activity_at": now,
            "usage_tracking": true,
            "first_user_activity_at": Value::Null,
            "last_user_message_preview": "",
            "initial_model_name": model,
            "initial_selection": {
                "from_model": null,
                "to_model": model,
                "reasoning_effort": effort,
                "assignments": {},
                "effective_options": {},
                "nondefault_explicit": {},
                "quarantined": false,
                "created_seq": 0,
            },
            "initial_facet": {
                "name": active_facet,
            },
            "harness_type": "simulator",
            "inferred_title": title,
            "parent_session_id": {"kind": "standalone"},
        });
        std::fs::write(
            session_dir.join("session.json"),
            format!("{}\n", serde_json::to_string(&session)?),
        )?;

        Ok(session_dir)
    }

    pub async fn shutdown(mut self) {
        {
            let mut st = self.shared.state();
            if let Some(mut companion) = st.companion.take() {
                companion.terminate_and_reap();
            }
        }
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(true);
        }
        if let Some(join) = self.join.take() {
            let _ = join.await;
        }
    }
}

impl Drop for SimDaemonHandle {
    fn drop(&mut self) {
        if let Ok(mut st) = self.shared.state.lock() {
            if let Some(mut companion) = st.companion.take() {
                companion.terminate_and_reap();
            }
        }
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(true);
        }
        if let Some(join) = self.join.take() {
            join.abort();
        }
    }
}

#[derive(Clone)]
pub struct SimController {
    shared: Arc<SimShared>,
}

impl SimController {
    fn tx(&self) -> &broadcast::Sender<LiveFrame> {
        &self.shared.live_tx
    }

    pub fn client_context_requests(&self) -> Vec<Value> {
        self.shared.state().client_context_requests.clone()
    }

    pub fn fail_next_client_context(&self) {
        self.shared.state().fail_next_client_context = true;
    }

    pub fn current_cursor(&self) -> String {
        let st = self.shared.state();
        st.cursor_seq.to_string()
    }

    pub fn emitted_events(&self) -> Vec<Value> {
        self.shared.state().emitted_events.clone()
    }

    pub fn sync_records(&self) -> Vec<Value> {
        self.shared
            .state()
            .sync_records
            .iter()
            .map(|r| r.value.clone())
            .collect()
    }

    pub fn operation_window(&self) -> Option<PublicOperationWindowV1> {
        self.shared.state().operation_window.clone()
    }

    pub fn pending_interrogative_ids(&self) -> Vec<String> {
        self.shared
            .state()
            .pending_interrogatives
            .keys()
            .cloned()
            .collect()
    }

    pub fn last_interrogative_response(&self) -> Option<(String, Value)> {
        self.shared.state().last_interrogative_response.clone()
    }

    pub fn last_rewind(&self) -> Option<Value> {
        self.shared.state().last_rewind.clone()
    }

    pub fn set_terminate_behavior(&self, behavior: SimTerminateBehavior) {
        self.shared.state().terminate_behavior = behavior;
    }

    pub fn set_reload_behavior(&self, behavior: SimReloadBehavior) {
        let mut st = self.shared.state();
        st.reload_behavior = behavior;
        st.pending_queued_reload = None;
    }

    pub fn conflict_next_model_change(&self, code: &str) {
        self.shared.state().next_model_conflict = Some(code.to_owned());
    }

    pub fn reload_count(&self) -> usize {
        self.shared.state().reload_count
    }

    /// Returns the nonsecret identity last applied by the opt-in fixture reload behavior.
    pub fn fixture_provider(&self) -> Option<String> {
        self.shared.state().fixture_provider.clone()
    }

    /// Emits `reload_completed` for a pending queued reload. Returns `true` if one was pending.
    pub fn complete_queued_reload(&self) -> bool {
        let mut st = self.shared.state();
        let Some(outcome) = st.pending_queued_reload.take() else {
            return false;
        };
        let response = outcome.to_response_json(false);
        emit_event_locked(
            &mut st,
            &self.shared.live_tx,
            DaemonEvent::ReloadCompleted(ReloadCompletedDaemonEvent {
                response,
                unknown_fields: outcome.outer_event_extra_fields,
            }),
        );
        true
    }

    pub fn emit_reload_queued(&self, unknown_fields: BTreeMap<String, Value>) {
        let mut st = self.shared.state();
        emit_event_locked(
            &mut st,
            &self.shared.live_tx,
            DaemonEvent::ReloadQueued(ReloadQueuedDaemonEvent { unknown_fields }),
        );
    }

    pub fn emit_reload_completed(&self, outcome: SimReloadOutcome) {
        let mut st = self.shared.state();
        let response = outcome.to_response_json(false);
        emit_event_locked(
            &mut st,
            &self.shared.live_tx,
            DaemonEvent::ReloadCompleted(ReloadCompletedDaemonEvent {
                response,
                unknown_fields: outcome.outer_event_extra_fields,
            }),
        );
    }

    /// True once the daemon has answered a `/terminate` request, regardless of behavior.
    pub fn terminated(&self) -> bool {
        self.shared.state().terminated
    }

    pub fn set_sync_summary_delay_ms(&self, delay_ms: u64) {
        self.shared.state().sync_summary_delay_ms = delay_ms;
    }

    pub fn set_state_delay_ms(&self, delay_ms: u64) {
        self.shared.state().state_delay_ms = delay_ms;
    }

    pub fn set_state_error_status(&self, status: Option<u16>) {
        self.shared.state().state_error_status = status;
    }

    pub fn pid(&self) -> u32 {
        self.shared.state().pid
    }

    /// Number of `GET /history` HTTP requests served by this simulator instance.
    pub fn history_get_count(&self) -> u64 {
        self.shared.state().history_get_count
    }

    /// Appends `count` non-public log records (e.g. `state_update`, `turn_outcome_v1`) that
    /// advance `raw_index` and `sync.history.total_items` without appearing in public
    /// `GET /history?checkpoint=...` responses.
    pub fn append_non_public_records(&self, count: u64) -> u64 {
        let mut st = self.shared.state();
        let first_idx = st.next_raw_index;
        st.next_raw_index += count;
        st.sync_history_total_items += count;
        if count > 0 {
            emit_sync_locked(
                &mut st,
                self.tx(),
                json_record(&SyncRecordKindV1::HistoryAppended(
                    HistoryAppendedSyncRecord {
                        count,
                        first_raw_index: first_idx,
                        unknown_fields: BTreeMap::new(),
                    },
                )),
            );
        }
        first_idx
    }

    /// Emits a typed sync record into the durable replay journal and live stream.
    /// Returns the new cursor string.
    pub fn emit_sync_record(&self, record: SyncRecordKindV1) -> String {
        let value = serde_json::to_value(&record).unwrap_or(Value::Null);
        let mut st = self.shared.state();
        emit_sync_locked(&mut st, self.tx(), value)
    }

    /// Emits a raw sync record JSON value. Accepts either a record body (`{"type": ...}`)
    /// or a full envelope (`{"revision": ..., "lineage": ..., "emitted_at": ..., "record": ...}`).
    pub fn emit_raw_sync_record_json(&self, value: Value) -> String {
        let mut st = self.shared.state();
        emit_sync_locked(&mut st, self.tx(), value)
    }

    /// Emits a typed live daemon event and returns its envelope.
    pub fn emit_daemon_event(&self, event: DaemonEvent) -> DaemonEventEnvelope {
        let value = serde_json::to_value(&event).unwrap_or(Value::Null);
        let mut st = self.shared.state();
        let (_, envelope) = emit_daemon_locked(&mut st, self.tx(), value);
        serde_json::from_value(envelope).unwrap_or(DaemonEventEnvelope {
            seq: None,
            emitted_at: now_rfc3339(),
            session_id: self.shared.session_id.clone(),
            event: DaemonEvent::Unknown(UnknownVariant::from_value(
                WireStreamKind::DaemonEvent,
                None,
                None,
                Value::Null,
            )),
            unknown_fields: BTreeMap::new(),
        })
    }

    /// Emits a raw daemon event JSON value. Accepts either a full SSE envelope
    /// (`{"seq": ..., "emitted_at": ..., "session_id": ..., "event": ...}`) or an event body
    /// (`{"type": ...}`). Extra fields and unknown variants are preserved verbatim.
    pub fn emit_raw_daemon_event_json(&self, value: Value) -> Value {
        let mut st = self.shared.state();
        let (_, envelope) = emit_daemon_locked(&mut st, self.tx(), value);
        envelope
    }

    pub fn emit_cache_warm_result(
        &self,
        model: impl Into<String>,
        outcome: impl Into<String>,
    ) -> Value {
        let spec = SimCacheWarmResult::new(model, outcome);
        let event = cache_warm_event(&spec);
        let value = serde_json::to_value(&event).unwrap_or(Value::Null);
        let mut st = self.shared.state();
        emit_daemon_locked(&mut st, self.tx(), value).1
    }

    pub fn emit_cache_warming_paused(
        &self,
        model: impl Into<String>,
        reason: impl Into<String>,
    ) -> Value {
        let spec = SimCacheWarmingPaused::new(model, reason);
        let event = cache_warming_paused_event(&spec);
        let value = serde_json::to_value(&event).unwrap_or(Value::Null);
        let mut st = self.shared.state();
        emit_daemon_locked(&mut st, self.tx(), value).1
    }

    /// Queues a scripted turn to run when the next `POST /prompt` is accepted.
    pub fn enqueue_scripted_turn<T: Into<ScriptedTurn>>(&self, turn: T) {
        let mut st = self.shared.state();
        st.queued_scripted_turns.push_back(turn.into());
    }

    /// Registers a pending interrogative and emits both the sync registration record and live
    /// daemon event. Returns the interrogative id.
    pub fn register_interrogative(&self, spec: ScriptedInterrogative) -> String {
        let mut st = self.shared.state();
        register_interrogative_locked(&mut st, self.tx(), spec).interrogative_id
    }

    /// Withdraws a pending interrogative.
    pub fn withdraw_interrogative(&self, interrogative_id: &str, reason: &str) -> bool {
        let mut st = self.shared.state();
        if st
            .pending_interrogatives
            .remove(interrogative_id)
            .is_none()
        {
            return false;
        }
        emit_sync_locked(
            &mut st,
            self.tx(),
            json_record(&SyncRecordKindV1::InterrogativeWithdrawn(
                InterrogativeWithdrawnSyncRecord {
                    interrogative_id: interrogative_id.to_string(),
                    unknown_fields: BTreeMap::new(),
                },
            )),
        );
        let event = DaemonEvent::InterrogativeWithdrawn(InterrogativeWithdrawnDaemonEvent {
            interrogative_id: interrogative_id.to_string(),
            reason: reason.to_string(),
            subagent_handle: None,
            unknown_fields: BTreeMap::new(),
        });
        if let Ok(value) = serde_json::to_value(&event) {
            let _ = emit_daemon_locked(&mut st, self.tx(), value);
        }
        true
    }

    /// Causes the next `count` `GET /permission-monitor` and `GET /notification-autodrain` reads to fail with HTTP 503.
    pub fn fail_next_settings_reads(&self, count: usize) {
        let mut st = self.shared.state();
        st.fail_permission_monitor_gets = count;
        st.fail_autodrain_gets = count;
    }

    /// Sets or clears the simulated interactive TUI attachment lease returned by `GET /tui-attachment`.
    pub fn set_tui_attachment(&self, attachment: Option<pt_wire::TuiAttachmentSnapshot>) {
        let mut st = self.shared.state();
        st.tui_attachment = attachment;
    }

    /// Injects extra/unknown top-level fields into `GET /tui-attachment` responses.
    pub fn set_tui_attachment_extra_fields(&self, fields: BTreeMap<String, Value>) {
        let mut st = self.shared.state();
        st.tui_attachment_extra_fields = fields;
    }

    /// Injects extra/unknown top-level fields into `GET /sync` responses.
    pub fn set_sync_extra_fields(&self, fields: BTreeMap<String, Value>) {
        let mut st = self.shared.state();
        st.sync_extra_fields = fields;
    }

    /// Injects extra/unknown top-level fields into `GET /state` responses.
    pub fn set_state_extra_fields(&self, fields: BTreeMap<String, Value>) {
        let mut st = self.shared.state();
        st.state_extra_fields = fields;
    }

    /// Injects extra/unknown fields into each job item returned by `GET /jobs`.
    pub fn set_jobs_extra_fields(&self, fields: BTreeMap<String, Value>) {
        let mut st = self.shared.state();
        st.jobs_extra_fields = fields;
    }

    /// Overrides the `turn.phase` reported by `GET /sync` without altering `/state`.
    pub fn set_sync_turn_phase_override(&self, phase: Option<String>) {
        let mut st = self.shared.state();
        st.sync_turn_phase_override = phase;
    }

    /// Causes the next `count` `GET /tui-attachment` reads to fail with HTTP 503.
    pub fn fail_next_tui_attachment_reads(&self, count: usize) {
        let mut st = self.shared.state();
        st.fail_tui_attachment_gets = count;
    }

    /// Delays `GET /tui-attachment` responses by `delay_ms` milliseconds.
    pub fn set_tui_attachment_delay_ms(&self, delay_ms: u64) {
        self.shared.state().tui_attachment_delay_ms = delay_ms;
    }

    /// Replaces the queued inputs reported by `GET /sync` without starting a turn.
    pub fn set_queued_inputs(&self, items: Vec<PublicQueuedInputV1>) {
        let mut st = self.shared.state();
        st.queue_items = items;
        st.queue_revision += 1;
    }

    /// Finish an open turn with only the assistant reply in public history.
    /// SessionIdle is the sole terminal signal, as when outcome events are missed.
    pub fn finish_without_public_outcome(&self, reply: &str) {
        let mut st = self.shared.state();
        let prompt_id = st.turn.as_ref().and_then(|turn| turn.prompt_id.clone())
            .expect("an open scripted turn");
        let block = PublicBlockV1::Text(PublicTextBlockV1 {
            text: bounded_text(reply),
            presentation: None,
            unknown_fields: BTreeMap::new(),
        });
        st.last_assistant_text = Some(reply.to_owned());
        append_assistant_locked(&mut st, self.tx(), &prompt_id, vec![block]);
        session_idle_locked(&mut st, self.tx(), &prompt_id);
    }

    /// Runs a deterministic scripted turn, emitting sync records and live daemon events.
    pub fn run_scripted_turn<T: Into<ScriptedTurn>>(&self, script: T) -> TurnRunResult {
        let script = script.into();
        let mut st = self.shared.state();
        let tx = self.tx();

        let prompt_id = script
            .prompt_id
            .clone()
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        st.last_prompt_id = Some(prompt_id.clone());

        let generation = script.generation.unwrap_or_else(|| {
            st.turn_generation += 1;
            st.turn_generation
        });

        if let Some(user_prompt) = &script.user_prompt {
            let first_idx = push_history_item_locked(
                &mut st,
                PublicHistoryBodyV1::UserMessage(PublicUserMessageBodyV1 {
                    content: bounded_text(user_prompt),
                    kind: None,
                    attachments: Vec::new(),
                    unknown_fields: BTreeMap::new(),
                }),
                Some(prompt_id.clone()),
            );
            emit_sync_locked(
                &mut st,
                tx,
                json_record(&SyncRecordKindV1::HistoryAppended(
                    HistoryAppendedSyncRecord {
                        count: 1,
                        first_raw_index: first_idx,
                        unknown_fields: BTreeMap::new(),
                    },
                )),
            );
        }

        st.turn_in_flight = true;
        st.turn = Some(PublicTurnStateV1 {
            generation,
            phase: "streaming".to_string(),
            cancel_requested: false,
            prompt_id: Some(prompt_id.clone()),
            retry: None,
            unknown_fields: BTreeMap::new(),
        });

        emit_sync_locked(
            &mut st,
            tx,
            json_record(&SyncRecordKindV1::TurnStarted(TurnStartedSyncRecord {
                generation,
                prompt_id: prompt_id.clone(),
                unknown_fields: BTreeMap::new(),
            })),
        );
        emit_sync_locked(
            &mut st,
            tx,
            json_record(&SyncRecordKindV1::TurnPhaseChanged(
                TurnPhaseChangedSyncRecord {
                    generation,
                    phase: "streaming".to_string(),
                    prompt_id: prompt_id.clone(),
                    unknown_fields: BTreeMap::new(),
                },
            )),
        );
        emit_event_locked(
            &mut st,
            tx,
            DaemonEvent::MessageStart(MessageStartDaemonEvent {
                prompt_id: prompt_id.clone(),
                subagent_handle: None,
                unknown_fields: BTreeMap::new(),
            }),
        );

        let mut assistant_blocks: Vec<PublicBlockV1> = Vec::new();
        let chunks: Vec<String> = if !script.prose_chunks.is_empty() {
            script.prose_chunks.clone()
        } else if !script.prose.is_empty() {
            vec![script.prose.clone()]
        } else {
            Vec::new()
        };

        if !chunks.is_empty() {
            let block_id = format!("blk-{generation}-text");
            emit_sync_locked(
                &mut st,
                tx,
                json_record(&SyncRecordKindV1::StreamBlockStarted(
                    StreamBlockStartedSyncRecord {
                        block_id: block_id.clone(),
                        kind: "text".to_string(),
                        unknown_fields: BTreeMap::new(),
                    },
                )),
            );
            emit_event_locked(
                &mut st,
                tx,
                DaemonEvent::ContentBlockStart(ContentBlockStartDaemonEvent {
                    block_index: 0,
                    block_type: ContentBlockKind::Text(UnitBlockKind::default()),
                    prompt_id: prompt_id.clone(),
                    subagent_handle: None,
                    unknown_fields: BTreeMap::new(),
                }),
            );
            for chunk in &chunks {
                emit_sync_locked(
                    &mut st,
                    tx,
                    json_record(&SyncRecordKindV1::StreamBlockDelta(
                        StreamBlockDeltaSyncRecord {
                            block_id: block_id.clone(),
                            delta: chunk.clone(),
                            unknown_fields: BTreeMap::new(),
                        },
                    )),
                );
                emit_event_locked(
                    &mut st,
                    tx,
                    DaemonEvent::ContentBlockDelta(ContentBlockDeltaDaemonEvent {
                        block_index: 0,
                        delta: BlockDeltaPayload::Text(TextDeltaPayload {
                            text: chunk.clone(),
                            unknown_fields: BTreeMap::new(),
                        }),
                        prompt_id: prompt_id.clone(),
                        subagent_handle: None,
                        unknown_fields: BTreeMap::new(),
                    }),
                );
            }
            emit_event_locked(
                &mut st,
                tx,
                DaemonEvent::ContentBlockStop(ContentBlockStopDaemonEvent {
                    block_index: 0,
                    prompt_id: prompt_id.clone(),
                    subagent_handle: None,
                    unknown_fields: BTreeMap::new(),
                }),
            );
            let text_block = PublicBlockV1::Text(PublicTextBlockV1 {
                text: bounded_text(&script.prose),
                presentation: None,
                unknown_fields: BTreeMap::new(),
            });
            assistant_blocks.push(text_block.clone());
            st.last_assistant_text = Some(script.prose.clone());
            emit_sync_locked(
                &mut st,
                tx,
                json_record(&SyncRecordKindV1::StreamBlockCompleted(
                    StreamBlockCompletedSyncRecord {
                        block: Some(text_block),
                        block_id,
                        unknown_fields: BTreeMap::new(),
                    },
                )),
            );
        }

        let mut tool_result_blocks = Vec::new();
        for (tool_index, call) in script.tool_calls.iter().enumerate() {
            let call_id = call
                .call_id
                .clone()
                .unwrap_or_else(|| format!("call-{generation}-{tool_index}"));
            let block_id = format!("blk-{generation}-{call_id}");
            let next_history_index = st.next_raw_index;
            let tool_use_block = PublicBlockV1::ToolUse(PublicToolUseBlockV1 {
                id: call_id.clone(),
                name: call.name.clone(),
                input: PublicBoundedJsonV1 {
                    value: call.input.clone(),
                    truncated: false,
                    handle: None,
                    unknown_fields: BTreeMap::new(),
                },
                unknown_fields: BTreeMap::new(),
            });
            emit_sync_locked(
                &mut st,
                tx,
                json_record(&SyncRecordKindV1::StreamBlockStarted(
                    StreamBlockStartedSyncRecord {
                        block_id: block_id.clone(),
                        kind: "tool_use".to_string(),
                        unknown_fields: BTreeMap::new(),
                    },
                )),
            );
            emit_event_locked(
                &mut st,
                tx,
                DaemonEvent::ToolCall(ToolCallDaemonEvent {
                    call_id: call_id.clone(),
                    input: Some(call.input.clone()),
                    name: call.name.clone(),
                    prompt_id: prompt_id.clone(),
                    raw_history_index: Some(next_history_index),
                    subagent_handle: None,
                    unknown_fields: BTreeMap::new(),
                }),
            );
            assistant_blocks.push(tool_use_block.clone());
            emit_sync_locked(
                &mut st,
                tx,
                json_record(&SyncRecordKindV1::StreamBlockCompleted(
                    StreamBlockCompletedSyncRecord {
                        block: Some(tool_use_block),
                        block_id,
                        unknown_fields: BTreeMap::new(),
                    },
                )),
            );
            if call.name == "pushd" && !call.is_error {
                apply_pushd_cwd(&mut st, &call.input);
            }
            let content_full = call
                .live_display
                .as_ref()
                .and_then(|display| serde_json::to_value(display).ok());
            let result_meta = (call.write_target.is_some() || call.live_display.is_some())
                .then(|| SimToolResultMeta {
                    write_target: call.write_target.clone(),
                    live_display: call.live_display.clone(),
                });
            emit_event_locked(
                &mut st,
                tx,
                DaemonEvent::ToolResult(ToolResultDaemonEvent {
                    call_id: call_id.clone(),
                    content: Some(call.result.clone()),
                    content_full,
                    is_error: Some(call.is_error),
                    prompt_id: prompt_id.clone(),
                    subagent_handle: None,
                    write_target: call.write_target.clone(),
                    unknown_fields: BTreeMap::new(),
                }),
            );
            tool_result_blocks.push((
                call_id.clone(),
                PublicBlockV1::ToolResult(PublicToolResultBlockV1 {
                    tool_use_id: call_id,
                    is_error: Some(call.is_error),
                    content: vec![PublicToolResultContentV1::Text(
                        PublicToolResultTextContentV1 {
                            text: bounded_text(&call.result),
                            presentation: None,
                            unknown_fields: BTreeMap::new(),
                        },
                    )],
                    unknown_fields: BTreeMap::new(),
                }),
                result_meta,
            ));
        }

        if !tool_result_blocks.is_empty() {
            if !assistant_blocks.is_empty() {
                let first_idx = push_history_item_locked(
                    &mut st,
                    PublicHistoryBodyV1::AssistantMessage(PublicAssistantMessageBodyV1 {
                        blocks: std::mem::take(&mut assistant_blocks),
                        unknown_fields: BTreeMap::new(),
                    }),
                    Some(prompt_id.clone()),
                );
                emit_sync_locked(
                    &mut st,
                    tx,
                    json_record(&SyncRecordKindV1::HistoryAppended(
                        HistoryAppendedSyncRecord {
                            count: 1,
                            first_raw_index: first_idx,
                            unknown_fields: BTreeMap::new(),
                        },
                    )),
                );
            }
            for (call_id, tool_result_block, result_meta) in tool_result_blocks {
                let first_idx = push_history_item_locked(
                    &mut st,
                    PublicHistoryBodyV1::ToolResult(PublicToolResultBodyV1 {
                        results: vec![tool_result_block],
                        unknown_fields: BTreeMap::new(),
                    }),
                    Some(prompt_id.clone()),
                );
                if let Some(meta) = result_meta {
                    st.tool_result_meta.insert((first_idx, call_id), meta);
                }
                emit_sync_locked(
                    &mut st,
                    tx,
                    json_record(&SyncRecordKindV1::HistoryAppended(
                        HistoryAppendedSyncRecord {
                            count: 1,
                            first_raw_index: first_idx,
                            unknown_fields: BTreeMap::new(),
                        },
                    )),
                );
            }
        }

        if let Some(final_prose) = script.final_prose.clone().filter(|text| !text.is_empty()) {
            let block_id = format!("blk-{generation}-final");
            emit_sync_locked(
                &mut st,
                tx,
                json_record(&SyncRecordKindV1::StreamBlockStarted(
                    StreamBlockStartedSyncRecord {
                        block_id: block_id.clone(),
                        kind: "text".to_string(),
                        unknown_fields: BTreeMap::new(),
                    },
                )),
            );
            emit_event_locked(
                &mut st,
                tx,
                DaemonEvent::ContentBlockStart(ContentBlockStartDaemonEvent {
                    block_index: 1,
                    block_type: ContentBlockKind::Text(UnitBlockKind::default()),
                    prompt_id: prompt_id.clone(),
                    subagent_handle: None,
                    unknown_fields: BTreeMap::new(),
                }),
            );
            emit_sync_locked(
                &mut st,
                tx,
                json_record(&SyncRecordKindV1::StreamBlockDelta(
                    StreamBlockDeltaSyncRecord {
                        block_id: block_id.clone(),
                        delta: final_prose.clone(),
                        unknown_fields: BTreeMap::new(),
                    },
                )),
            );
            emit_event_locked(
                &mut st,
                tx,
                DaemonEvent::ContentBlockDelta(ContentBlockDeltaDaemonEvent {
                    block_index: 1,
                    delta: BlockDeltaPayload::Text(TextDeltaPayload {
                        text: final_prose.clone(),
                        unknown_fields: BTreeMap::new(),
                    }),
                    prompt_id: prompt_id.clone(),
                    subagent_handle: None,
                    unknown_fields: BTreeMap::new(),
                }),
            );
            emit_event_locked(
                &mut st,
                tx,
                DaemonEvent::ContentBlockStop(ContentBlockStopDaemonEvent {
                    block_index: 1,
                    prompt_id: prompt_id.clone(),
                    subagent_handle: None,
                    unknown_fields: BTreeMap::new(),
                }),
            );
            let final_block = PublicBlockV1::Text(PublicTextBlockV1 {
                text: bounded_text(&final_prose),
                presentation: None,
                unknown_fields: BTreeMap::new(),
            });
            st.last_assistant_text = Some(final_prose);
            emit_sync_locked(
                &mut st,
                tx,
                json_record(&SyncRecordKindV1::StreamBlockCompleted(
                    StreamBlockCompletedSyncRecord {
                        block: Some(final_block.clone()),
                        block_id,
                        unknown_fields: BTreeMap::new(),
                    },
                )),
            );
            assistant_blocks.push(final_block);
        }

        if !assistant_blocks.is_empty() {
            append_assistant_locked(&mut st, tx, &prompt_id, assistant_blocks.clone());
        }

        emit_event_locked(
            &mut st,
            tx,
            DaemonEvent::MessageComplete(MessageCompleteDaemonEvent {
                cache_miss_alert: None,
                prompt_id: prompt_id.clone(),
                subagent_handle: None,
                unknown_fields: BTreeMap::new(),
            }),
        );

        let mut interrogative_id = None;
        if let Some(mut spec) = script.interrogative.clone() {
            if spec.prompt_id.is_none() {
                spec.prompt_id = Some(prompt_id.clone());
            }
            let output = register_interrogative_locked(&mut st, tx, spec);
            interrogative_id = Some(output.interrogative_id);
        }

        if let Some(cache_warm) = &script.cache_warm_result {
            emit_event_locked(&mut st, tx, cache_warm_event(cache_warm));
        }
        if let Some(paused) = &script.cache_warming_paused {
            emit_event_locked(&mut st, tx, cache_warming_paused_event(paused));
        }

        let superseded_by = script.superseded_by.clone();
        let outcome = script.outcome.clone().unwrap_or_else(|| {
            if superseded_by.is_some() {
                "superseded".to_string()
            } else {
                "completed".to_string()
            }
        });
        let ended_at = script.ended_at.clone().unwrap_or_else(now_rfc3339);

        if !script.skip_turn_outcome {
            if st.private_turn_outcomes {
                // Simulate Polytoken 0.10.6 `non_public` records (`state_update` + `turn_outcome_v1`):
                // both advance raw log indices and `sync.history.total_items` via HistoryAppended,
                // while remaining absent from public `GET /history?checkpoint=...` pages.
                let first_idx = st.next_raw_index;
                st.next_raw_index += 2;
                st.sync_history_total_items += 2;
                emit_sync_locked(
                    &mut st,
                    tx,
                    json_record(&SyncRecordKindV1::HistoryAppended(
                        HistoryAppendedSyncRecord {
                            count: 2,
                            first_raw_index: first_idx,
                            unknown_fields: BTreeMap::new(),
                        },
                    )),
                );
            } else {
                let first_idx = push_history_item_locked(
                    &mut st,
                    PublicHistoryBodyV1::TurnOutcomeV1(PublicTurnOutcomeBodyV1 {
                        prompt_id: prompt_id.clone(),
                        outcome: outcome.clone(),
                        ended_at: ended_at.clone(),
                        superseded_by: superseded_by.clone(),
                        unknown_fields: BTreeMap::new(),
                    }),
                    Some(prompt_id.clone()),
                );
                emit_sync_locked(
                    &mut st,
                    tx,
                    json_record(&SyncRecordKindV1::HistoryAppended(
                        HistoryAppendedSyncRecord {
                            count: 1,
                            first_raw_index: first_idx,
                            unknown_fields: BTreeMap::new(),
                        },
                    )),
                );
            }
            emit_event_locked(
                &mut st,
                tx,
                DaemonEvent::TurnOutcomeV1(TurnOutcomeV1DaemonEvent {
                    ended_at,
                    outcome: outcome.clone(),
                    prompt_id: prompt_id.clone(),
                    superseded_by,
                    unknown_fields: BTreeMap::new(),
                }),
            );
            emit_sync_locked(
                &mut st,
                tx,
                json_record(&SyncRecordKindV1::TurnCompleted(TurnCompletedSyncRecord {
                    generation,
                    prompt_id: prompt_id.clone(),
                    unknown_fields: BTreeMap::new(),
                })),
            );
        }

        if script.leave_turn_open {
            st.turn_in_flight = true;
            st.active_blocks = assistant_blocks;
        } else {
            session_idle_locked(&mut st, tx, &prompt_id);
        }

        TurnRunResult {
            prompt_id,
            generation,
            cursor: st.cursor_seq.to_string(),
            outcome,
            interrogative_id,
        }
    }

    pub fn rotate_operation_window(&self) -> PublicOperationWindowV1 {
        let mut st = self.shared.state();
        if let Some(old) = st.operation_window.take() {
            let canonical = st
                .window_alias
                .get(&old.window_id)
                .cloned()
                .unwrap_or_else(|| old.window_id.clone());
            st.expired_windows.insert(old.window_id.clone());
            st.expired_windows.insert(old.token.clone());
            st.expired_windows.insert(canonical);
        }
        let ttl = st.operation_window_ttl_secs;
        new_operation_window_locked(&mut st, ttl)
    }

    pub fn expire_operation_window(&self) {
        let mut st = self.shared.state();
        if let Some(old) = st.operation_window.take() {
            let canonical = st
                .window_alias
                .get(&old.window_id)
                .cloned()
                .unwrap_or_else(|| old.window_id.clone());
            st.expired_windows.insert(old.window_id.clone());
            st.expired_windows.insert(old.token.clone());
            st.expired_windows.insert(canonical);
        }
    }

    pub fn expire_window(&self, window: &str) {
        let mut st = self.shared.state();
        st.expired_windows.insert(window.to_string());
        if let Some(canonical) = st.window_alias.get(window).cloned() {
            st.expired_windows.insert(canonical);
        }
    }

    pub fn rotate_daemon_epoch(&self) -> String {
        let mut st = self.shared.state();
        st.daemon_epoch = Uuid::new_v4().simple().to_string();
        st.daemon_epoch.clone()
    }

    pub fn set_daemon_epoch(&self, epoch: impl Into<String>) {
        let mut st = self.shared.state();
        st.daemon_epoch = epoch.into();
    }

    pub fn daemon_epoch(&self) -> String {
        self.shared.state().daemon_epoch.clone()
    }

    /// Expires all sync cursors strictly below `cursor`.
    pub fn expire_cursors_before<C: SimCursorArg>(&self, cursor: C) {
        let cutoff = cursor.into_cursor_u64();
        let mut st = self.shared.state();
        if cutoff > st.min_retained_cursor {
            st.min_retained_cursor = cutoff;
        }
        st.sync_records.retain(|record| record.revision >= cutoff);
    }

    /// Evicts all active public history checkpoints so in-flight `next_page` tokens
    /// return HTTP 410 `checkpoint_expired`.
    pub fn expire_history_checkpoints(&self) {
        self.shared.state().history_checkpoints.clear();
    }

    /// Forces the next `count` continuation (`next_page`) history requests to fail with
    /// HTTP 410 `checkpoint_expired` (evicting active checkpoints on each trigger).
    pub fn expire_next_history_continuations(&self, count: usize) {
        self.shared.state().fail_next_history_continuations = count;
    }

    pub fn set_history_page_item_limit(&self, limit: usize) {
        self.shared.state().history_page_item_limit = limit.max(1);
    }

    pub fn set_history_page_byte_limit(&self, limit: usize) {
        self.shared.state().history_page_byte_limit = limit.max(1);
    }

    pub fn register_plugin(&self, name: &str) {
        let html = sample_plugin_html(name);
        self.register_plugin_with_html(name, html);
    }

    pub fn register_plugin_with_html(&self, name: &str, html: impl Into<String>) {
        let mut st = self.shared.state();
        if !st.plugins.iter().any(|plugin| plugin.name == name) {
            st.plugins.push(PluginStatusEntry {
                name: name.to_string(),
                version: "1.0.0".to_string(),
                package_digest: "sim-digest".to_string(),
                state: json!({"type": "running"}),
                capabilities: vec!["http_surface".to_string()],
                provenance: json!({"kind": "local"}),
                tool_names: Vec::new(),
                skill_count: 0,
                facet_count: 0,
                subagent_count: 0,
                health: None,
            });
        }
        st.plugin_surfaces
            .insert(name.to_string(), html.into());
        let event = DaemonEvent::PluginRegistered(PluginRegisteredDaemonEvent {
            hook_count: Some(0),
            name: name.to_string(),
            package_digest: Some("sim-digest".to_string()),
            subagent_handle: None,
            tool_count: Some(0),
            version: Some("1.0.0".to_string()),
            unknown_fields: BTreeMap::new(),
        });
        if let Ok(value) = serde_json::to_value(&event) {
            let _ = emit_daemon_locked(&mut st, self.tx(), value);
        }
    }

    pub fn register_plugin_surface(&self, name: &str, html: impl Into<String>) {
        self.register_plugin_with_html(name, html);
    }

    /// Publishes a plugin HTTP surface entry in the sync snapshot.
    pub fn register_surface(&self, plugin_name: &str, surface_id: &str, http_path: &str) {
        let mut st = self.shared.state();
        st.surfaces.retain(|surface| {
            !(surface.plugin_name == plugin_name && surface.surface_id == surface_id)
        });
        st.surfaces.push(SurfaceSnapshotV1 {
            plugin_name: plugin_name.to_string(),
            surface_id: surface_id.to_string(),
            generation: "1".to_string(),
            revision: "1".to_string(),
            source: SurfaceSourceV1::PluginHttp {
                path: http_path.to_string(),
            },
            unknown_fields: BTreeMap::new(),
        });
    }

    pub fn add_todo(
        &self,
        id: u64,
        title: &str,
        description: &str,
        status: &str,
    ) -> TodoSnapshot {
        let mut st = self.shared.state();
        let todo = TodoSnapshot {
            id,
            title: title.to_string(),
            description: description.to_string(),
            status: status.to_string(),
            dependencies: Vec::new(),
            emitted_at: Some(now_rfc3339()),
            unknown_fields: BTreeMap::new(),
        };
        st.todos.retain(|existing| existing.id != id);
        st.todos.push(todo.clone());
        let count = st.todos.len() as u64;
        emit_sync_locked(
            &mut st,
            self.tx(),
            json_record(&SyncRecordKindV1::TodosChanged(TodosChangedSyncRecord {
                count,
                unknown_fields: BTreeMap::new(),
            })),
        );
        todo
    }

    pub fn add_job(
        &self,
        handle: &str,
        kind: &str,
        status: &str,
        stdout: &str,
    ) -> SimJobSnapshot {
        let mut st = self.shared.state();
        let now = now_rfc3339();
        let status_value = if status == "completed" {
            json!({"status": "completed", "exit_code": 0})
        } else {
            json!({"status": status})
        };
        let job = SimJob {
            handle: handle.to_string(),
            tool_name: kind.to_string(),
            kind: kind.to_string(),
            status: status_value,
            created_at: now.clone(),
            updated_at: now,
            command_line: Some(format!("simulated {kind}")),
            stdout: stdout.to_string(),
            stderr: String::new(),
            result: stdout.to_string(),
            is_error: false,
        };
        st.jobs.insert(handle.to_string(), job.clone());
        let jobs = st
            .jobs
            .values()
            .map(job_snapshot_value)
            .collect::<Vec<_>>();
        emit_sync_locked(
            &mut st,
            self.tx(),
            json_record(&SyncRecordKindV1::JobsChanged(JobsChangedSyncRecord {
                count: jobs.len() as u64,
                unknown_fields: BTreeMap::new(),
            })),
        );
        SimJobSnapshot {
            value: job_snapshot_value(&job),
        }
    }

    pub fn set_subagent_history(&self, handle: &str, messages: Vec<Value>) {
        let mut st = self.shared.state();
        st.subagent_histories.insert(handle.to_string(), messages);
    }

    pub fn set_history(&self, items: Vec<PublicHistoryItemV1>) {
        let mut st = self.shared.state();
        st.history = items;
        st.tool_result_meta.clear();
        st.next_raw_index = st.history.len() as u64;
        st.sync_history_total_items = st.history.len() as u64;
    }

    /// Seeds a completed scripted turn directly into session history (both public
    /// `GET /history?checkpoint=...` and internal `GET /history` with `write_target` +
    /// `live_display`) for reopened-session testing without running a live SSE turn.
    pub fn seed_completed_turn(
        &self,
        user_prompt: impl Into<String>,
        script: ScriptedTurn,
    ) -> String {
        let mut st = self.shared.state();
        seed_completed_turn_locked(&mut st, user_prompt.into(), &script)
    }
}

/// Minimal snapshot returned by [`SimController::add_job`].
#[derive(Debug, Clone)]
pub struct SimJobSnapshot {
    value: Value,
}

impl SimJobSnapshot {
    pub fn to_json(&self) -> Value {
        self.value.clone()
    }
}

// ============================================================================
// SimDaemon start / router / auth
// ============================================================================

pub struct SimDaemon;

impl SimDaemon {
    pub async fn start(config: SimConfig) -> Result<SimDaemonHandle, SimError> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;

        let token = config
            .token
            .clone()
            .unwrap_or_else(|| Uuid::new_v4().simple().to_string());
        let session_id = config
            .session_id
            .clone()
            .unwrap_or_else(|| "0s1m00-sim".to_string());
        let project_path = config
            .project_path
            .clone()
            .unwrap_or_else(|| ".".to_string());
        let selection = config.model.as_deref().unwrap_or("deepseek/deepseek-v4-flash");
        let (model, effort) = selection
            .strip_suffix(')')
            .and_then(|s| s.rsplit_once('('))
            .filter(|(name, level)| !name.is_empty() && !level.is_empty())
            .unwrap_or((selection, "medium"));
        let facet = config.facet.clone().unwrap_or_else(|| "execute".to_string());
        let daemon_epoch = config
            .daemon_epoch
            .clone()
            .unwrap_or_else(|| Uuid::new_v4().simple().to_string());
        let catalog_revision = config
            .catalog_revision
            .clone()
            .unwrap_or_else(|| "1".to_string());
        let version = config
            .version
            .clone()
            .unwrap_or_else(|| TARGET_POLYTOKEN_VERSION.to_string());
        let title = config
            .session_title
            .clone()
            .unwrap_or_else(|| "Simulated session".to_string());

        let now = now_rfc3339();
        let facets_catalog = if config.facets.is_empty() {
            vec![json!({
                "name": facet,
                "description": "Simulated facet metadata",
                "colors": {},
                "tools": [],
                "tools_deny": [],
            })]
        } else {
            config.facets.clone()
        };
        let models_catalog = if config.models.is_empty() {
            vec![json!({
                "name": model,
                "label": model,
                "provider": "sim",
                "api_type": "chat",
            })]
        } else {
            config.models.clone()
        }.into_iter().map(serde_json::from_value).collect::<Result<Vec<_>, _>>()?;
        let skills_catalog = if config.skills.is_empty() {
            vec![json!({
                "name": "sample-skill",
                "description": "Simulated skill",
                "origin": "builtin",
                "user_referenceable": true,
                "model_invocable": false,
                "tags": [],
            })]
        } else {
            config.skills.clone()
        };
        let subagents_catalog = if config.subagents.is_empty() {
            vec![json!({
                "name": "plan-reviewer",
                "description": "Simulated plan reviewer",
                "inherit_tools": true,
                "allow_subagent_spawn": false,
            })]
        } else {
            config.subagents.clone()
        };
        let tools_catalog = if config.tools.is_empty() {
            builtin_tools()
                .into_iter()
                .map(|tool| {
                    let name = tool
                        .names
                        .first()
                        .cloned()
                        .unwrap_or_else(|| "unknown".to_string());
                    json!({
                        "name": name,
                        "description": tool.description,
                        "input_schema": {"type": "object"},
                        "source": "builtin",
                    })
                })
                .collect()
        } else {
            config.tools.clone()
        };
        let mcp_catalog = config.mcp.clone();
        let features = if config.features.is_empty() {
            vec![
                "sync_records".to_string(),
                "history_checkpoints".to_string(),
                "operation_window".to_string(),
                "correlated_operations".to_string(),
            ]
        } else {
            config.features.clone()
        };

        let history_len = config.history.len() as u64;
        let companion = CompanionProcess::spawn();
        let pid = companion
            .as_ref()
            .map(CompanionProcess::pid)
            .unwrap_or_else(std::process::id);
        let mut state = SimState {
            session_id: session_id.clone(),
            version,
            project_path: project_path.clone(),
            session_dir: config.session_dir.clone(),
            parent_session_id: None,
            pid,
            port: addr.port(),
            process_start_token: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_micros() as u64,
            started_at: now.clone(),
            last_heartbeat_at: now,
            lineage: Uuid::new_v4().simple().to_string(),
            daemon_epoch,
            catalog_revision,
            features,
            cursor_seq: 0,
            min_retained_cursor: 0,
            sync_records: VecDeque::new(),
            live_seq: 0,
            emitted_events: Vec::new(),
            facets_catalog,
            models_catalog,
            skills_catalog,
            subagents_catalog,
            tools_catalog,
            mcp_catalog,
            active_facet: facet,
            active_model: model.to_string(),
            active_reasoning_effort: Some(effort.to_string()),
            model_options: None,
            permission_monitor: json!({"type": "standard"}),
            cwd: project_path.clone(),
            project_cwd: project_path,
            source_control: Some(SourceControlSnapshot {
                kind: "jj".to_string(),
                label: "main".to_string(),
                dirty: Some(false),
                ahead: Some(0),
                behind: Some(0),
                unknown_fields: BTreeMap::new(),
            }),
            flags: Vec::new(),
            active_plan: None,
            conversation_updates: Vec::new(),
            context_usage: Some(ContextUsageSnapshot {
                used_tokens: 1200,
                limit_tokens: 128_000,
                source: "provider".to_string(),
                effective_limit_tokens: None,
                fixed_overhead_tokens: None,
                usage_includes_fixed_overhead: false,
                unknown_fields: BTreeMap::new(),
            }),
            last_compaction_summary: None,
            last_compaction_id: None,
            current_goal: None,
            goal_counter: 0,
            mcp_servers: Vec::new(),
            session_starred: config.session_starred,
            session_title: title.clone(),
            inferred_title: title,
            title_override: None,
            title_applied: None,
            turn_in_flight: false,
            turn: None,
            turn_generation: 0,
            active_blocks: Vec::new(),
            queue_items: Vec::new(),
            queue_full_payloads: HashMap::new(),
            queue_revision: 0,
            pending_interrogatives: BTreeMap::new(),
            last_interrogative_response: None,
            history: config.history,
            tool_result_meta: HashMap::new(),
            next_raw_index: history_len,
            sync_history_total_items: history_len,
            private_turn_outcomes: config.private_turn_outcomes,
            history_get_count: 0,
            history_checkpoints: VecDeque::new(),
            checkpoint_counter: 0,
            history_page_item_limit: config
                .history_page_item_limit
                .unwrap_or(DEFAULT_HISTORY_PAGE_ITEM_LIMIT)
                .max(1),
            history_page_byte_limit: config
                .history_page_byte_limit
                .unwrap_or(DEFAULT_HISTORY_PAGE_BYTE_LIMIT)
                .max(1),
            history_checkpoint_ttl_secs: config
                .history_checkpoint_ttl_secs
                .unwrap_or(DEFAULT_HISTORY_CHECKPOINT_TTL_SECS),
            max_history_checkpoints: config
                .max_history_checkpoints
                .unwrap_or(DEFAULT_MAX_HISTORY_CHECKPOINTS)
                .max(1),
            history_token_secret: Uuid::new_v4().as_u128(),
            client_context: ClientContextResponse {
                harness_type: "simulator".into(),
                orchestrators: Vec::new(),
            },
            client_context_requests: Vec::new(),
            fail_next_client_context: false,
            fail_next_history_continuations: 0,
            todos: Vec::new(),
            jobs: BTreeMap::new(),
            surfaces: Vec::new(),
            notification_count: 0,
            notification_autodrain: false,
            operation_window: None,
            operation_window_ttl_secs: 600,
            window_counter: 0,
            expired_windows: HashSet::new(),
            window_alias: HashMap::new(),
            operation_ledger: HashMap::new(),
            plugins: Vec::new(),
            plugin_surfaces: HashMap::new(),
            mcp_oauth_started: HashSet::new(),
            subagent_histories: HashMap::new(),
            queued_scripted_turns: VecDeque::new(),
            last_prompt_id: None,
            last_assistant_text: None,
            last_rewind: None,
            terminated: false,
            terminate_behavior: SimTerminateBehavior::Shutdown,
            reload_behavior: SimReloadBehavior::Immediate,
            next_model_conflict: None,
            reload_count: 0,
            fixture_provider: None,
            pending_queued_reload: None,
            sync_summary_delay_ms: 0,
            state_delay_ms: 0,
            state_error_status: None,
            tui_attachment_delay_ms: 0,
            fail_permission_monitor_gets: 0,
            fail_autodrain_gets: 0,
            tui_attachment: None,
            tui_attachment_extra_fields: BTreeMap::new(),
            sync_extra_fields: BTreeMap::new(),
            state_extra_fields: BTreeMap::new(),
            jobs_extra_fields: BTreeMap::new(),
            sync_turn_phase_override: None,
            fail_tui_attachment_gets: 0,
            written_record_path: None,
            companion,
        };
        for (user_prompt, turn) in &config.seeded_turns {
            seed_completed_turn_locked(&mut state, user_prompt.clone(), turn);
        }
        // Matches Polytoken 0.10.6 startup: `sync.history.total_items` is seeded from the
        // public history item count, while subsequent `HistoryAppended` events increment by
        // raw record counts (including `non_public` records).
        state.sync_history_total_items = state.history.len() as u64;
        for plugin in &config.plugins {
            let name = plugin.name.clone();
            state.plugins.push(plugin.clone());
            state
                .plugin_surfaces
                .insert(name.clone(), sample_plugin_html(&name));
        }
        new_operation_window_locked(&mut state, 600);

        let broadcast_capacity = config.broadcast_capacity.unwrap_or(4096).max(1);
        let (live_tx, _) = broadcast::channel(broadcast_capacity);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let shared = Arc::new(SimShared {
            token: token.clone(),
            session_id: session_id.clone(),
            state: Mutex::new(state),
            live_tx,
            shutdown_tx: shutdown_tx.clone(),
        });

        let router = build_router(shared.clone());
        let join = tokio::spawn(async move {
            let mut rx = shutdown_rx;
            let _ = axum::serve(listener, router)
                .with_graceful_shutdown(async move {
                    loop {
                        if *rx.borrow() {
                            break;
                        }
                        if rx.changed().await.is_err() {
                            break;
                        }
                    }
                })
                .await;
        });

        let controller = SimController {
            shared: shared.clone(),
        };

        Ok(SimDaemonHandle {
            shared,
            addr,
            token,
            session_id,
            controller,
            shutdown_tx: Some(shutdown_tx),
            join: Some(join),
        })
    }
}

fn build_router(shared: Arc<SimShared>) -> Router {
    Router::new()
        .route("/health", get(get_health))
        .route("/version", get(get_version))
        .route("/sync", get(get_sync))
        .route("/sync/summary", get(get_sync_summary))
        .route("/state", get(get_state))
        .route("/tui-attachment", get(get_tui_attachment))
        .route("/daemon-state", get(get_daemon_state))
        .route("/history", get(get_history))
        .route("/events", get(get_events))
        .route("/prompt", post(post_prompt))
        .route(
            "/interrogative/{id}/respond",
            post(post_interrogative_respond),
        )
        .route("/facet", post(post_facet))
        .route("/model", post(post_model))
        .route("/model/options", post(post_model_options))
        .route(
            "/permission-monitor",
            get(get_permission_monitor).post(post_permission_monitor),
        )
        .route("/client-context", post(post_client_context))
        .route("/title", post(post_title))
        .route("/session/star", post(post_session_star))
        .route("/clear", post(post_clear))
        .route("/compact", post(post_compact))
        .route("/compact/{id}/cancel", post(post_compact_cancel))
        .route("/rewind", post(post_rewind))
        .route("/goal", get(get_goal).post(post_goal))
        .route("/goal/pause", post(post_goal_pause))
        .route("/goal/resume", post(post_goal_resume))
        .route("/goal/clear", post(post_goal_clear))
        .route(
            "/notification-autodrain",
            get(get_notification_autodrain).post(post_notification_autodrain),
        )
        .route("/turn/cancel", post(post_turn_cancel))
        .route(
            "/turn/background-current-tool",
            post(post_turn_background_current_tool),
        )
        .route("/turn/input/newest", delete(delete_turn_input_newest))
        .route("/terminate", post(post_terminate))
        .route("/jobs", get(get_jobs))
        .route("/job/{handle}", get(get_job))
        .route("/job/{handle}/output", get(get_job_output))
        .route("/job/{handle}/result", get(get_job_result))
        .route("/job/{handle}/cancel", post(post_job_cancel))
        .route("/subagent/{handle}/history", get(get_subagent_history))
        .route("/files", get(get_files))
        .route("/vfs", get(get_vfs))
        .route("/vfs/content", get(get_vfs_content))
        .route("/local-image", get(get_local_image))
        .route("/local-shell", post(post_local_shell))
        .route("/mcp/{server_name}/oauth/start", post(post_mcp_oauth_start))
        .route(
            "/mcp/{server_name}/oauth/callback",
            post(post_mcp_oauth_callback),
        )
        .route("/mcp/{server_name}/{action}", post(post_mcp_action))
        .route("/plugins", get(get_plugins))
        .route("/plugins/{plugin_name}/http/{*path}", get(get_plugin_http))
        .route("/lsp/status", get(get_lsp_status))
        .route("/tools/effective", get(get_tools_effective))
        .route("/todos/{id}", delete(delete_todo))
        .route("/feedback/artifacts", get(get_feedback_artifacts))
        .route("/feedback/artifacts/{id}", get(get_feedback_artifact))
        .route("/feedback/report", post(post_feedback_report))
        .route("/reload", post(post_reload))
        .route("/reset-shell", post(post_reset_shell))
        .layer(middleware::from_fn_with_state(
            shared.clone(),
            auth_middleware,
        ))
        .with_state(shared)
}

async fn auth_middleware(
    State(shared): State<Arc<SimShared>>,
    request: Request<Body>,
    next: Next,
) -> Response {
    let authorized = request
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| {
            value
                .strip_prefix("Bearer ")
                .or_else(|| value.strip_prefix("bearer "))
        })
        .map(|value| value.trim() == shared.token)
        .unwrap_or(false);
    if !authorized {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({
                "error": "unauthorized",
                "code": "unauthorized",
                "message": "missing or invalid bearer token",
            })),
        )
            .into_response();
    }
    next.run(request).await
}

// ============================================================================
// Emission Helpers
// ============================================================================

fn json_record<T: Serialize>(record: &T) -> Value {
    serde_json::to_value(record).unwrap_or(Value::Null)
}

fn normalize_sync_envelope(
    st: &SimState,
    revision: String,
    mut value: Value,
) -> Value {
    let now = now_rfc3339();
    if value
        .as_object()
        .map(|m| m.contains_key("event"))
        .unwrap_or(false)
    {
        if let Value::Object(outer) = &mut value {
            outer.entry("seq".to_string()).or_insert(Value::Null);
            outer
                .entry("emitted_at".to_string())
                .or_insert_with(|| Value::String(now.clone()));
            outer
                .entry("session_id".to_string())
                .or_insert_with(|| Value::String(st.session_id.clone()));
            if let Some(inner) = outer.remove("event") {
                let normalized_inner = normalize_sync_record_inner(st, revision, &now, inner);
                outer.insert("event".to_string(), normalized_inner);
            }
        }
        return value;
    }
    let sync_record = normalize_sync_record_inner(st, revision, &now, value);
    let emitted_at = sync_record
        .get("emitted_at")
        .and_then(Value::as_str)
        .unwrap_or(&now)
        .to_string();
    json!({
        "seq": Value::Null,
        "emitted_at": emitted_at,
        "session_id": st.session_id,
        "event": sync_record,
    })
}

fn normalize_sync_record_inner(
    st: &SimState,
    revision: String,
    now: &str,
    mut value: Value,
) -> Value {
    if let Value::Object(map) = &mut value {
        if map.contains_key("record") {
            map.insert("revision".to_string(), Value::String(revision));
            map.entry("lineage".to_string())
                .or_insert_with(|| Value::String(st.lineage.clone()));
            map.entry("emitted_at".to_string())
                .or_insert_with(|| Value::String(now.to_string()));
            return value;
        }
    }
    json!({
        "revision": revision,
        "lineage": st.lineage,
        "emitted_at": now,
        "record": value,
    })
}

fn emit_sync_locked(
    st: &mut SimState,
    tx: &broadcast::Sender<LiveFrame>,
    value: Value,
) -> String {
    st.cursor_seq += 1;
    let revision_num = st.cursor_seq;
    let revision = revision_num.to_string();
    let envelope = normalize_sync_envelope(st, revision.clone(), value);
    st.sync_records.push_back(StoredSyncRecord {
        revision: revision_num,
        value: envelope.clone(),
    });
    let _ = tx.send(LiveFrame::Sync(envelope));
    revision
}

fn normalize_daemon_envelope(
    st: &SimState,
    seq: u64,
    mut value: Value,
) -> Value {
    let now = now_rfc3339();
    let is_envelope = value
        .as_object()
        .map(|map| map.contains_key("event"))
        .unwrap_or(false);
    if is_envelope {
        if let Value::Object(map) = &mut value {
            map.insert("seq".to_string(), json!(seq));
            map.entry("emitted_at".to_string())
                .or_insert_with(|| Value::String(now));
            map.entry("session_id".to_string())
                .or_insert_with(|| Value::String(st.session_id.clone()));
        }
        value
    } else {
        json!({
            "seq": seq,
            "emitted_at": now,
            "session_id": st.session_id,
            "event": value,
        })
    }
}

fn emit_daemon_locked(
    st: &mut SimState,
    tx: &broadcast::Sender<LiveFrame>,
    value: Value,
) -> (u64, Value) {
    st.live_seq += 1;
    let seq = st.live_seq;
    let envelope = normalize_daemon_envelope(st, seq, value);
    st.emitted_events.push(envelope.clone());
    let _ = tx.send(LiveFrame::Daemon(envelope.clone()));
    (seq, envelope)
}

fn emit_event_locked(
    st: &mut SimState,
    tx: &broadcast::Sender<LiveFrame>,
    event: DaemonEvent,
) {
    if let Ok(value) = serde_json::to_value(&event) {
        let _ = emit_daemon_locked(st, tx, value);
    }
}

struct RegisterInterrogativeOutput {
    interrogative_id: String,
}

fn register_interrogative_locked(
    st: &mut SimState,
    tx: &broadcast::Sender<LiveFrame>,
    mut spec: ScriptedInterrogative,
) -> RegisterInterrogativeOutput {
    let interrogative_id = spec
        .id
        .clone()
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    spec.id = Some(interrogative_id.clone());
    let prompt_id = spec
        .prompt_id
        .clone()
        .or_else(|| st.last_prompt_id.clone())
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let emitted_at = now_rfc3339();
    let interrogative_type = spec.kind.interrogative_type();
    let kind_string = interrogative_type
        .as_str()
        .unwrap_or("unknown")
        .to_string();

    let (event, default_display) = if matches!(spec.kind, ScriptedInterrogativeKind::AskUserQuestion)
        || matches!(interrogative_type, InterrogativeType::AskUserQuestion)
    {
        let questions = spec.questions.clone().unwrap_or_else(|| {
            vec![AskUserQuestion {
                id: "q1".to_string(),
                question: spec.question.clone(),
                mode: AskUserQuestionMode::SingleSelect,
                allow_free_text: true,
                context: None,
                options: vec![
                    AskUserQuestionOption {
                        id: "opt_a".to_string(),
                        label: "Option A".to_string(),
                        description: "First simulated option".to_string(),
                        justification: None,
                        unknown_fields: BTreeMap::new(),
                    },
                    AskUserQuestionOption {
                        id: "opt_b".to_string(),
                        label: "Option B".to_string(),
                        description: "Second simulated option".to_string(),
                        justification: None,
                        unknown_fields: BTreeMap::new(),
                    },
                ],
                unknown_fields: BTreeMap::new(),
            }]
        });
        let display = questions
            .first()
            .map(|q| q.question.clone())
            .unwrap_or_else(|| spec.question.clone());
        (
            DaemonEvent::AskUserQuestion(AskUserQuestionDaemonEvent {
                interrogative_id: interrogative_id.clone(),
                payload: AskUserQuestionPayload {
                    questions,
                    unknown_fields: BTreeMap::new(),
                },
                prompt_id: prompt_id.clone(),
                subagent_handle: None,
                unknown_fields: BTreeMap::new(),
            }),
            display,
        )
    } else {
        (
            DaemonEvent::Interrogative(InterrogativeDaemonEvent {
                clarification_options: spec.clarification_options.clone(),
                extension_context: spec.extension_context.clone(),
                goal_proposal: spec.goal_proposal.clone(),
                interrogative_id: interrogative_id.clone(),
                interrogative_type: interrogative_type.clone(),
                permission_candidate_rule: spec.permission_candidate_rule.clone(),
                permission_classifier_unsure_report: spec
                    .permission_classifier_unsure_report
                    .clone(),
                permission_tool_call: spec.permission_tool_call.clone(),
                plan_handoff: spec.plan_handoff.clone(),
                prompt_id: prompt_id.clone(),
                question: spec.question.clone(),
                subagent_handle: None,
                unknown_fields: BTreeMap::new(),
            }),
            spec.question.clone(),
        )
    };

    let preview = PublicInterrogativePreviewV1 {
        kind: interrogative_type,
        display: spec.display.clone().unwrap_or(default_display),
        allowed_responses: spec.allowed_responses.clone(),
        persistence_choices: spec.persistence_choices.clone(),
        extension_context: spec.extension_context.clone(),
        unknown_fields: BTreeMap::new(),
    };

    st.pending_interrogatives.insert(
        interrogative_id.clone(),
        PendingInterrogative {
            event: event.clone(),
            preview: preview.clone(),
            emitted_at: emitted_at.clone(),
        },
    );

    emit_sync_locked(
        st,
        tx,
        json_record(&SyncRecordKindV1::InterrogativeRegistered(
            InterrogativeRegisteredSyncRecord {
                interrogative_id: interrogative_id.clone(),
                kind: kind_string,
                preview: Some(preview.clone()),
                unknown_fields: BTreeMap::new(),
            },
        )),
    );
    emit_event_locked(st, tx, event.clone());

    RegisterInterrogativeOutput { interrogative_id }
}

fn cache_warm_event(spec: &SimCacheWarmResult) -> DaemonEvent {
    DaemonEvent::CacheWarmResultV1(CacheWarmResultV1DaemonEvent {
        cache_write_tokens: spec.cache_write_tokens,
        cached_tokens: spec.cached_tokens,
        duration_ms: spec.duration_ms,
        error_category: spec.error_category.clone(),
        input_tokens: spec.input_tokens,
        model: spec.model.clone(),
        outcome: spec.outcome.clone(),
        output_tokens: spec.output_tokens,
        subagent_handle: None,
        unknown_fields: BTreeMap::new(),
    })
}

fn cache_warming_paused_event(spec: &SimCacheWarmingPaused) -> DaemonEvent {
    DaemonEvent::CacheWarmingPausedV1(CacheWarmingPausedV1DaemonEvent {
        model: spec.model.clone(),
        reason: spec.reason.clone(),
        refreshes_completed: spec.refreshes_completed,
        subagent_handle: None,
        unknown_fields: BTreeMap::new(),
    })
}

fn new_operation_window_locked(st: &mut SimState, ttl_secs: u64) -> PublicOperationWindowV1 {
    st.window_counter += 1;
    let counter = st.window_counter;
    let window_id = format!("win-{counter:04}");
    let token = format!("optok-{counter}-{}", Uuid::new_v4().simple());
    let expires_at = now_plus_secs(ttl_secs);
    let window = PublicOperationWindowV1 {
        window_id: window_id.clone(),
        token: token.clone(),
        expires_at,
        unknown_fields: BTreeMap::new(),
    };
    st.window_alias.insert(window_id.clone(), window_id.clone());
    st.window_alias.insert(token, window_id);
    st.operation_window = Some(window.clone());
    window
}

// ============================================================================
// History helpers
// ============================================================================

fn bounded_text(text: &str) -> PublicBoundedTextV1 {
    PublicBoundedTextV1 {
        text: text.to_string(),
        truncated: false,
        handle: None,
        unknown_fields: BTreeMap::new(),
    }
}

fn prompt_images_to_attachments(images: &[PromptImagePart]) -> Vec<PublicAttachmentV1> {
    images
        .iter()
        .map(|image| PublicAttachmentV1 {
            media_type: image.media_type.clone(),
            byte_length: image.data.len() as u64,
            text_fallback: None,
            availability: "unavailable".to_string(),
            artifact_id: None,
            unknown_fields: BTreeMap::new(),
        })
        .collect()
}

fn append_assistant_locked(st: &mut SimState, tx: &broadcast::Sender<LiveFrame>, prompt_id: &str, blocks: Vec<PublicBlockV1>) {
    let first_idx = push_history_item_locked(
        st,
        PublicHistoryBodyV1::AssistantMessage(PublicAssistantMessageBodyV1 {
            blocks,
            unknown_fields: BTreeMap::new(),
        }),
        Some(prompt_id.to_owned()),
    );
    emit_sync_locked(
        st,
        tx,
        json_record(&SyncRecordKindV1::HistoryAppended(
            HistoryAppendedSyncRecord {
                count: 1,
                first_raw_index: first_idx,
                unknown_fields: BTreeMap::new(),
            },
        )),
    );
}

fn session_idle_locked(st: &mut SimState, tx: &broadcast::Sender<LiveFrame>, prompt_id: &str) {
    emit_event_locked(
        st,
        tx,
        DaemonEvent::SessionIdle(SessionIdleDaemonEvent {
            prompt_id: prompt_id.to_owned(),
            unknown_fields: BTreeMap::new(),
        }),
    );
    st.turn_in_flight = false;
    st.turn = None;
    st.active_blocks.clear();
}

fn push_history_item_locked(
    st: &mut SimState,
    body: PublicHistoryBodyV1,
    prompt_id: Option<String>,
) -> u64 {
    let raw_index = st.next_raw_index;
    st.next_raw_index += 1;
    st.sync_history_total_items += 1;
    st.history.push(PublicHistoryItemV1 {
        raw_index,
        lineage: st.lineage.clone(),
        attribution: PublicAttributionV1 {
            facet: Some(st.active_facet.clone()),
            model: Some(st.active_model.clone()),
            provenance: "captured".to_string(),
            secret_coverage: "current_inventory".to_string(),
            unknown_fields: BTreeMap::new(),
        },
        prompt_id,
        emitted_at: Some(now_rfc3339()),
        body,
        unknown_fields: BTreeMap::new(),
    });
    raw_index
}

// ============================================================================
// HTTP handlers: health / snapshots / history / events
// ============================================================================

async fn get_health(State(shared): State<Arc<SimShared>>) -> Response {
    let mut st = shared.state();
    st.last_heartbeat_at = now_rfc3339();
    let response = HealthResponse {
        session_id: st.session_id.clone(),
        pid: st.pid,
        port: st.port,
        project_path: st.project_path.clone(),
        parent_session_id: st.parent_session_id.clone(),
        process_start_token: Some(st.process_start_token),
        session_title: Some(st.session_title.clone()),
        started_at: st.started_at.clone(),
        last_heartbeat_at: st.last_heartbeat_at.clone(),
    };
    json_response(StatusCode::OK, &response)
}

async fn get_version(State(shared): State<Arc<SimShared>>) -> Response {
    let st = shared.state();
    json_response(
        StatusCode::OK,
        &VersionResponse {
            version: st.version.clone(),
        },
    )
}

fn build_sync_snapshot(st: &SimState) -> SessionSyncSnapshotV1 {
    let interrogatives = st
        .pending_interrogatives
        .iter()
        .map(|(id, pending)| PublicInterrogativeV1 {
            interrogative_id: id.clone(),
            preview: pending.preview.clone(),
            emitted_at: pending.emitted_at.clone(),
            unknown_fields: BTreeMap::new(),
        })
        .collect();
    let jobs = st
        .jobs
        .values()
        .map(|job| PublicJobSummaryV1 {
            handle: job.handle.clone(),
            kind: job.kind.clone(),
            status: job_status_string(&job.status).to_string(),
            unknown_fields: BTreeMap::new(),
        })
        .collect();
    SessionSyncSnapshotV1 {
        version: 1,
        daemon_epoch: st.daemon_epoch.clone(),
        cursor: st.cursor_seq.to_string(),
        catalog_revision: st.catalog_revision.clone(),
        features: st.features.clone(),
        title: Some(st.session_title.clone()),
        title_applied: st.title_applied.or(Some(!st.session_title.is_empty())),
        actions: PublicActionAvailabilityV1 {
            can_submit_prompt: !st.terminated,
            can_cancel_turn: st.turn_in_flight,
            can_queue_input: st.turn_in_flight,
            can_dequeue_newest: !st.queue_items.is_empty(),
            can_switch_selection: true,
            can_compact: !st.turn_in_flight,
            unknown_fields: BTreeMap::new(),
        },
        queue: PublicQueueSnapshotV1 {
            revision: st.queue_revision.to_string(),
            items: st.queue_items.clone(),
            unknown_fields: BTreeMap::new(),
        },
        selections: PublicSelectionsV1 {
            facet: st.active_facet.clone(),
            model: st.active_model.clone(),
            effort: st.active_reasoning_effort.clone(),
            request_options: st.model_options.clone(),
            unknown_fields: BTreeMap::new(),
        },
        context: PublicContextStateV1 {
            last_compaction_summary: st.last_compaction_summary.clone(),
            usage: st.context_usage.clone(),
            unknown_fields: BTreeMap::new(),
        },
        turn: match &st.sync_turn_phase_override {
            Some(phase) => Some(PublicTurnStateV1 {
                generation: st.turn.as_ref().map(|t| t.generation).unwrap_or(1),
                phase: phase.clone(),
                cancel_requested: false,
                prompt_id: st
                    .turn
                    .as_ref()
                    .and_then(|t| t.prompt_id.clone())
                    .or_else(|| Some("sim-sync-turn".to_string())),
                retry: None,
                unknown_fields: BTreeMap::new(),
            }),
            None => st.turn.clone(),
        },
        active_blocks: st.active_blocks.clone(),
        interrogatives,
        jobs,
        todos: st.todos.clone(),
        surfaces: st.surfaces.clone(),
        goal: st.current_goal.clone().map(|goal| GoalStatusResponse {
            current_goal: Some(goal),
            unknown_fields: BTreeMap::new(),
        }),
        operation_window: st.operation_window.clone(),
        notification_count: st.notification_count,
        history: PublicHistoryHandleV1 {
            checkpoint_id: "sim-history".to_string(),
            expires_at: now_plus_secs(3600),
            total_items: st.sync_history_total_items,
            next_page: None,
            unknown_fields: BTreeMap::new(),
        },
        unknown_fields: st.sync_extra_fields.clone(),
    }
}

async fn get_sync(State(shared): State<Arc<SimShared>>) -> Response {
    let st = shared.state();
    let snapshot = build_sync_snapshot(&st);
    json_response(StatusCode::OK, &snapshot)
}

async fn get_sync_summary(State(shared): State<Arc<SimShared>>) -> Response {
    let delay_ms = shared.state().sync_summary_delay_ms;
    if delay_ms > 0 {
        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
    }
    let st = shared.state();
    let summary = SyncSummaryV1 {
        version: 1,
        daemon_epoch: st.daemon_epoch.clone(),
        cursor: st.cursor_seq.to_string(),
        activity_revision: Some(st.cursor_seq.to_string()),
        activity_at: Some(now_rfc3339()),
        title: Some(st.session_title.clone()),
        busy: st.turn_in_flight,
        attention: !st.pending_interrogatives.is_empty(),
        history_checkpoint: "sim-history".to_string(),
        history_total_items: st.sync_history_total_items,
        unknown_fields: BTreeMap::new(),
    };
    json_response(StatusCode::OK, &summary)
}

async fn get_state(State(shared): State<Arc<SimShared>>) -> Response {
    let (delay_ms, error_status) = {
        let st = shared.state();
        (st.state_delay_ms, st.state_error_status)
    };
    if delay_ms > 0 {
        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
    }
    if let Some(code) = error_status {
        let status = StatusCode::from_u16(code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        return (
            status,
            Json(json!({ "error": format!("simulated /state error ({code})") })),
        )
            .into_response();
    }
    let st = shared.state();
    let snapshot = SessionStateSnapshot {
        todos: st.todos.clone(),
        flags: st.flags.clone(),
        env: BTreeMap::new(),
        active_facet: st.active_facet.clone(),
        active_model: Some(st.active_model.clone()),
        active_plan: st.active_plan.clone(),
        active_reasoning_effort: st.active_reasoning_effort.clone(),
        active_backoff: None,
        active_cooldown: None,
        adventurous_handoff_active: false,
        available_models: st.models_catalog.iter().map(|model| pt_wire::AvailableModelEntry {
            label: model.label.clone(),
            name: model.name.clone(),
            reasoning: model.reasoning_capability.clone().unwrap_or(pt_wire::WireModelReasoningCapability::NoReasoning { extra: BTreeMap::new() }),
            recommend_autonomous_mode: None,
            unknown_fields: BTreeMap::new(),
        }).collect(),
        available_skills: st
            .skills_catalog
            .iter()
            .filter_map(|skill| skill.get("name").and_then(Value::as_str))
            .map(ToOwned::to_owned)
            .collect(),
        available_subagents: st
            .subagents_catalog
            .iter()
            .filter_map(|subagent| subagent.get("name").and_then(Value::as_str))
            .map(ToOwned::to_owned)
            .collect(),
        compaction_observation: None,
        config_precedence_warnings: Vec::new(),
        context_clear_disabled: false,
        context_usage: st.context_usage.clone(),
        conversation_updates: st.conversation_updates.clone(),
        current_goal: st.current_goal.clone(),
        goal_limits: Some(GoalDriverLimitsSnapshot {
            max_continuations_per_goal: 8,
            max_agent_resumes_per_goal: 3,
            unknown_fields: BTreeMap::new(),
        }),
        cwd: Some(st.cwd.clone()),
        cwd_stack_depth: Some(0),
        handoff_revision: 0,
        latest_compaction_summary: st.last_compaction_summary.clone(),
        main_provider_wait: None,
        mcp_servers: st.mcp_servers.clone(),
        model_groups: None,
        model_options: st.model_options.clone(),
        most_recent_assistant_text: st.last_assistant_text.clone(),
        native_context: None,
        notification_handoffs: Vec::new(),
        pending_interrogatives: st
            .pending_interrogatives
            .values()
            .map(|pending| pending.event.clone())
            .collect(),
        plugin_config: json!({}),
        project_cwd: Some(st.project_cwd.clone()),
        provider_notices: Vec::new(),
        runtime_acquisition: None,
        served_model: None,
        session_starred: st.session_starred,
        session_title: st.session_title.clone(),
        session_dir: st.session_dir.clone(),
        skill_load_warnings: Vec::new(),
        source_control: st.source_control.clone(),
        subagent_active_backoffs: Vec::new(),
        symlink_warnings: Vec::new(),
        systemic_failure: json!({}),
        test_provider_rule_stats: None,
        title_applied: st.title_applied,
        turn_in_flight: st.turn_in_flight,
        unknown_fields: st.state_extra_fields.clone(),
    };
    json_response(StatusCode::OK, &snapshot)
}

async fn get_tui_attachment(State(shared): State<Arc<SimShared>>) -> Response {
    let delay_ms = shared.state().tui_attachment_delay_ms;
    if delay_ms > 0 {
        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
    }
    let mut st = shared.state();
    if st.fail_tui_attachment_gets > 0 {
        st.fail_tui_attachment_gets -= 1;
        return error_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "tui_attachment_unavailable",
            "simulated /tui-attachment failure",
        );
    }
    let response = pt_wire::TuiAttachmentSnapshotResponse {
        active: st.tui_attachment.clone(),
        unknown_fields: st.tui_attachment_extra_fields.clone(),
    };
    json_response(StatusCode::OK, &response)
}

async fn get_daemon_state(State(shared): State<Arc<SimShared>>) -> Response {
    let st = shared.state();
    let catalog = DaemonCatalogV1 {
        version: 1,
        daemon_epoch: st.daemon_epoch.clone(),
        catalog_revision: st.catalog_revision.clone(),
        domains: vec![
            "facets".to_string(),
            "models".to_string(),
            "skills".to_string(),
            "subagents".to_string(),
            "tools".to_string(),
            "mcp".to_string(),
        ],
        facets: st.facets_catalog.clone(),
        models: st.models_catalog.clone(),
        skills: st.skills_catalog.clone(),
        subagents: st.subagents_catalog.clone(),
        tools: st.tools_catalog.clone(),
        mcp: st.mcp_catalog.clone(),
        extensions: Vec::new(),
        unknown_fields: BTreeMap::new(),
    };
    json_response(StatusCode::OK, &catalog)
}

#[derive(Debug, Default, Deserialize)]
struct HistoryQuery {
    checkpoint: Option<String>,
    offset: Option<u64>,
    limit: Option<u64>,
}

fn apply_pushd_cwd(st: &mut SimState, input: &Value) {
    if let Some(raw_path) = input.get("path").and_then(Value::as_str) {
        let p = Path::new(raw_path);
        let resolved = if p.is_absolute() { p.to_path_buf() } else { Path::new(&st.cwd).join(p) };
        st.cwd = resolved.to_string_lossy().into_owned();
    }
}

fn seed_completed_turn_locked(st: &mut SimState, user_prompt: String, script: &ScriptedTurn) -> String {
    st.turn_generation += 1;
    let generation = st.turn_generation;
    let prompt_id = Uuid::new_v4().to_string();
    st.last_prompt_id = Some(prompt_id.clone());

    push_history_item_locked(
        st,
        PublicHistoryBodyV1::UserMessage(PublicUserMessageBodyV1 {
            content: bounded_text(&user_prompt),
            kind: None,
            attachments: Vec::new(),
            unknown_fields: BTreeMap::new(),
        }),
        Some(prompt_id.clone()),
    );

    let mut assistant_blocks = Vec::new();
    let pre_prose = script.prose_chunks.concat();
    if !pre_prose.is_empty() {
        assistant_blocks.push(PublicBlockV1::Text(PublicTextBlockV1 {
            text: bounded_text(&pre_prose),
            presentation: None,
            unknown_fields: BTreeMap::new(),
        }));
    }

    let mut tool_results = Vec::new();
    for (idx, call) in script.tool_calls.iter().enumerate() {
        let call_id = call.call_id.clone().unwrap_or_else(|| format!("call-{generation}-{idx}"));
        assistant_blocks.push(PublicBlockV1::ToolUse(PublicToolUseBlockV1 {
            id: call_id.clone(),
            name: call.name.clone(),
            input: PublicBoundedJsonV1 {
                value: call.input.clone(),
                truncated: false,
                handle: None,
                unknown_fields: BTreeMap::new(),
            },
            unknown_fields: BTreeMap::new(),
        }));
        if call.name == "pushd" && !call.is_error {
            apply_pushd_cwd(st, &call.input);
        }
        let result_meta = (call.write_target.is_some() || call.live_display.is_some()).then(|| {
            SimToolResultMeta {
                write_target: call.write_target.clone(),
                live_display: call.live_display.clone(),
            }
        });
        tool_results.push((
            call_id.clone(),
            PublicBlockV1::ToolResult(PublicToolResultBlockV1 {
                tool_use_id: call_id,
                is_error: Some(call.is_error),
                content: vec![PublicToolResultContentV1::Text(PublicToolResultTextContentV1 {
                    text: bounded_text(&call.result),
                    presentation: None,
                    unknown_fields: BTreeMap::new(),
                })],
                unknown_fields: BTreeMap::new(),
            }),
            result_meta,
        ));
    }

    if !assistant_blocks.is_empty() {
        push_history_item_locked(
            st,
            PublicHistoryBodyV1::AssistantMessage(PublicAssistantMessageBodyV1 {
                blocks: assistant_blocks,
                unknown_fields: BTreeMap::new(),
            }),
            Some(prompt_id.clone()),
        );
    }
    for (call_id, block, result_meta) in tool_results {
        let raw_idx = push_history_item_locked(
            st,
            PublicHistoryBodyV1::ToolResult(PublicToolResultBodyV1 {
                results: vec![block],
                unknown_fields: BTreeMap::new(),
            }),
            Some(prompt_id.clone()),
        );
        if let Some(meta) = result_meta {
            st.tool_result_meta.insert((raw_idx, call_id), meta);
        }
    }
    if let Some(final_prose) = script.final_prose.clone().filter(|t| !t.is_empty()) {
        st.last_assistant_text = Some(final_prose.clone());
        push_history_item_locked(
            st,
            PublicHistoryBodyV1::AssistantMessage(PublicAssistantMessageBodyV1 {
                blocks: vec![PublicBlockV1::Text(PublicTextBlockV1 {
                    text: bounded_text(&final_prose),
                    presentation: None,
                    unknown_fields: BTreeMap::new(),
                })],
                unknown_fields: BTreeMap::new(),
            }),
            Some(prompt_id.clone()),
        );
    }
    if !script.skip_turn_outcome {
        if st.private_turn_outcomes {
            // Simulate non_public `state_update` + `turn_outcome_v1` records in log.jsonl.
            st.next_raw_index += 2;
            st.sync_history_total_items += 2;
        } else {
            push_history_item_locked(
                st,
                PublicHistoryBodyV1::TurnOutcomeV1(PublicTurnOutcomeBodyV1 {
                    prompt_id: prompt_id.clone(),
                    outcome: script.outcome.clone().unwrap_or_else(|| "completed".to_string()),
                    ended_at: script.ended_at.clone().unwrap_or_else(now_rfc3339),
                    superseded_by: script.superseded_by.clone(),
                    unknown_fields: BTreeMap::new(),
                }),
                Some(prompt_id.clone()),
            );
        }
    }
    prompt_id
}

fn projected_history_snapshot(
    st: &SimState,
    offset: u64,
    limit: Option<u64>,
) -> Result<Value, Response> {
    let mut projected = Vec::new();
    for item in &st.history {
        let prompt_id = item.prompt_id.clone().unwrap_or_default();
        let emitted_at = item.emitted_at.clone().unwrap_or_else(now_rfc3339);
        match &item.body {
            PublicHistoryBodyV1::UserMessage(body) => {
                let idx = projected.len() as u64;
                projected.push(json!({
                    "type": "user", "projected_index": idx, "item_id": format!("item-{idx}"),
                    "raw_history_index": item.raw_index, "prompt_id": prompt_id,
                    "content": body.content.text, "emitted_at": emitted_at,
                }));
            }
            PublicHistoryBodyV1::AssistantMessage(body) => {
                let idx = projected.len() as u64;
                let blocks: Vec<Value> = body
                    .blocks
                    .iter()
                    .filter_map(|b| match b {
                        PublicBlockV1::Text(t) => {
                            let mut obj = serde_json::Map::new();
                            obj.insert("type".to_string(), json!("text"));
                            obj.insert("text".to_string(), json!(t.text.text));
                            if let Some(presentation) = &t.presentation {
                                obj.insert("presentation".to_string(), json!(presentation));
                            }
                            Some(Value::Object(obj))
                        }
                        PublicBlockV1::ToolUse(u) => Some(json!({
                            "type": "tool_use",
                            "id": u.id,
                            "name": u.name,
                            "input": u.input.value,
                        })),
                        PublicBlockV1::Thinking(t) => Some(json!({
                            "type": "thinking",
                            "text": t.text.text,
                            "signature": "",
                        })),
                        _ => None,
                    })
                    .collect();
                projected.push(json!({
                    "type": "assistant", "projected_index": idx, "item_id": format!("item-{idx}"),
                    "raw_history_index": item.raw_index, "prompt_id": prompt_id,
                    "blocks": blocks, "emitted_at": emitted_at,
                }));
            }
            PublicHistoryBodyV1::ToolResult(body) => {
                for block in &body.results {
                    if let PublicBlockV1::ToolResult(result) = block {
                        let idx = projected.len() as u64;
                        let text = result.content.iter().filter_map(|c| match c {
                            PublicToolResultContentV1::Text(t) => Some(t.text.text.as_str()),
                            _ => None,
                        }).collect::<Vec<_>>().join("\n");
                        let meta = st
                            .tool_result_meta
                            .get(&(item.raw_index, result.tool_use_id.clone()));
                        projected.push(json!({
                            "type": "tool_result", "projected_index": idx, "item_id": format!("item-{idx}"),
                            "raw_history_index": item.raw_index, "prompt_id": prompt_id,
                            "call_id": result.tool_use_id, "content": { "text": text },
                            "is_error": result.is_error,
                            "write_target": meta.and_then(|m| m.write_target.clone()),
                            "live_display": meta.and_then(|m| m.live_display.as_ref()).and_then(|d| serde_json::to_value(d).ok()),
                            "emitted_at": emitted_at,
                        }));
                    }
                }
            }
            PublicHistoryBodyV1::TurnOutcomeV1(body) => {
                let idx = projected.len() as u64;
                projected.push(json!({
                    "type": "turn_outcome_v1", "projected_index": idx, "item_id": format!("item-{idx}"),
                    "raw_history_index": item.raw_index, "prompt_id": body.prompt_id,
                    "outcome": body.outcome, "ended_at": body.ended_at, "superseded_by": body.superseded_by,
                }));
            }
            _ => {}
        }
    }
    let total = projected.len() as u64;
    if offset > total {
        return Err(error_response(
            StatusCode::BAD_REQUEST,
            "invalid_history_window",
            format!("offset {offset} exceeds total_projected_items {total}"),
        ));
    }
    let start = (offset as usize).min(projected.len());
    let end = limit.map_or(projected.len(), |l| start.saturating_add(l as usize).min(projected.len()));
    let effective_limit = limit.unwrap_or(total);
    Ok(json!({
        "session_id": st.session_id, "history_revision": st.history.len() as u64,
        "total_projected_items": total, "offset": offset, "limit": effective_limit, "items": &projected[start..end],
    }))
}

#[derive(Debug, Serialize, Deserialize)]
struct SimHistoryPageTokenPayload {
    checkpoint: String,
    offset: usize,
}

#[derive(Debug, Serialize, Deserialize)]
struct SimHistoryPageToken {
    version: u32,
    scope: String,
    session_id: String,
    expires_at_unix: i64,
    payload: SimHistoryPageTokenPayload,
}

fn base64url_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        }
    }
    out
}

fn base64url_decode(input: &str) -> Option<Vec<u8>> {
    fn val(b: u8) -> Option<u32> {
        match b {
            b'A'..=b'Z' => Some((b - b'A') as u32),
            b'a'..=b'z' => Some((b - b'a' + 26) as u32),
            b'0'..=b'9' => Some((b - b'0' + 52) as u32),
            b'-' => Some(62),
            b'_' => Some(63),
            _ => None,
        }
    }
    let bytes = input.as_bytes();
    if bytes.len() % 4 == 1 {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len() * 3 / 4);
    for chunk in bytes.chunks(4) {
        let v0 = val(chunk[0])?;
        let v1 = val(chunk[1])?;
        let v2 = match chunk.get(2) {
            Some(&b) => Some(val(b)?),
            None => None,
        };
        let v3 = match chunk.get(3) {
            Some(&b) => Some(val(b)?),
            None => None,
        };
        out.push(((v0 << 2) | (v1 >> 4)) as u8);
        if let Some(v2) = v2 {
            out.push((((v1 & 0x0f) << 4) | (v2 >> 2)) as u8);
            if let Some(v3) = v3 {
                out.push((((v2 & 0x03) << 6) | v3) as u8);
            }
        }
    }
    Some(out)
}

fn history_token_mac(secret: u128, payload_b64: &str) -> String {
    let mut h1: u64 = 0xcbf2_9ce4_8422_2325 ^ (secret as u64);
    let mut h2: u64 = 0x8422_2325_cbf2_9ce4 ^ ((secret >> 64) as u64);
    for &b in payload_b64.as_bytes() {
        h1 ^= b as u64;
        h1 = h1.wrapping_mul(0x0000_0100_0000_01b3);
        h2 ^= (b as u64).rotate_left(3);
        h2 = h2.wrapping_mul(0x9e37_79b9_7f4a_7c15);
    }
    format!("{h1:016x}{h2:016x}")
}

fn sign_history_page_token(
    secret: u128,
    session_id: &str,
    checkpoint_id: &str,
    offset: usize,
    expires_at_unix: i64,
) -> String {
    let token = SimHistoryPageToken {
        version: 1,
        scope: "history_page".to_string(),
        session_id: session_id.to_string(),
        expires_at_unix,
        payload: SimHistoryPageTokenPayload {
            checkpoint: checkpoint_id.to_string(),
            offset,
        },
    };
    let json = serde_json::to_vec(&token).unwrap_or_default();
    let b64 = base64url_encode(&json);
    let sig = history_token_mac(secret, &b64);
    format!("{b64}.{sig}")
}

fn verify_history_page_token(
    secret: u128,
    session_id: &str,
    raw: &str,
) -> Option<SimHistoryPageToken> {
    let (b64, sig) = raw.split_once('.')?;
    if sig != history_token_mac(secret, b64) {
        return None;
    }
    let bytes = base64url_decode(b64)?;
    let token: SimHistoryPageToken = serde_json::from_slice(&bytes).ok()?;
    if token.version != 1 || token.scope != "history_page" || token.session_id != session_id {
        return None;
    }
    Some(token)
}

async fn get_history(
    State(shared): State<Arc<SimShared>>,
    Query(query): Query<HistoryQuery>,
) -> Response {
    let mut st = shared.state();
    st.history_get_count += 1;
    let explicit_offset = query.offset.unwrap_or(0);
    if query.checkpoint.is_none() {
        return match projected_history_snapshot(&st, explicit_offset, query.limit) {
            Ok(snapshot) => json_response(StatusCode::OK, &snapshot),
            Err(err_resp) => err_resp,
        };
    }

    // Matches real Polytoken 0.10.6: when `checkpoint` is present, `offset` and `limit`
    // are ignored; only `checkpoint=fresh` or a server-signed `next_page` token is valid.
    let now_unix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    st.history_checkpoints
        .retain(|cp| cp.expires_at_unix > now_unix);

    let (checkpoint_id, expires_at, expires_at_unix, snapshot_items, start) =
        match query.checkpoint.as_deref() {
            Some("fresh") => {
                st.checkpoint_counter += 1;
                let id = format!("cp-{}", st.checkpoint_counter);
                let exp_unix = now_unix + st.history_checkpoint_ttl_secs as i64;
                let exp_rfc3339 = rfc3339_from_unix_secs(exp_unix);
                let items: Arc<[PublicHistoryItemV1]> = Arc::from(st.history.as_slice());
                while st.history_checkpoints.len() >= st.max_history_checkpoints {
                    st.history_checkpoints.pop_front();
                }
                st.history_checkpoints.push_back(HistoryCheckpoint {
                    id: id.clone(),
                    items: items.clone(),
                    expires_at: exp_rfc3339.clone(),
                    expires_at_unix: exp_unix,
                });
                (id, exp_rfc3339, exp_unix, items, 0usize)
            }
            Some(token_str) => {
                let Some(parsed) =
                    verify_history_page_token(st.history_token_secret, &st.session_id, token_str)
                else {
                    return error_response(
                        StatusCode::BAD_REQUEST,
                        "invalid_cursor",
                        "invalid token or cursor",
                    );
                };
                if st.fail_next_history_continuations > 0 {
                    st.fail_next_history_continuations -= 1;
                    st.history_checkpoints.clear();
                    return error_response(
                        StatusCode::GONE,
                        "checkpoint_expired",
                        "history checkpoint expired",
                    );
                }
                if parsed.expires_at_unix <= now_unix {
                    return error_response(
                        StatusCode::GONE,
                        "checkpoint_expired",
                        "history checkpoint expired",
                    );
                }
                let Some(cp) = st
                    .history_checkpoints
                    .iter()
                    .find(|cp| cp.id == parsed.payload.checkpoint)
                else {
                    return error_response(
                        StatusCode::GONE,
                        "checkpoint_expired",
                        "history checkpoint expired",
                    );
                };
                (
                    cp.id.clone(),
                    cp.expires_at.clone(),
                    cp.expires_at_unix,
                    cp.items.clone(),
                    parsed.payload.offset,
                )
            }
            None => unreachable!(),
        };

    let total = snapshot_items.len();
    let start = start.min(total);
    let item_limit = st.history_page_item_limit.max(1);
    let byte_limit = st.history_page_byte_limit.max(1);
    let mut items = Vec::new();
    let mut bytes_used = 0usize;
    for item in snapshot_items.iter().skip(start) {
        if items.len() >= item_limit {
            break;
        }
        let item_bytes = serde_json::to_vec(item).map(|v| v.len()).unwrap_or(0);
        if !items.is_empty() && bytes_used.saturating_add(item_bytes) > byte_limit {
            break;
        }
        bytes_used = bytes_used.saturating_add(item_bytes);
        items.push(item.clone());
    }
    let next_offset = start + items.len();
    let has_more = next_offset < total;
    let next_page = has_more.then(|| {
        sign_history_page_token(
            st.history_token_secret,
            &st.session_id,
            &checkpoint_id,
            next_offset,
            expires_at_unix,
        )
    });
    let page = PublicHistoryPageV1 {
        checkpoint_id,
        expires_at,
        items,
        next_page,
        total_items: total as u64,
        truncated: has_more,
        unknown_fields: BTreeMap::new(),
    };
    json_response(StatusCode::OK, &page)
}

#[derive(Debug, Default, Deserialize)]
struct EventsQuery {
    after: Option<String>,
}

async fn get_events(
    State(shared): State<Arc<SimShared>>,
    Query(query): Query<EventsQuery>,
) -> Response {
    if let Some(after_str) = query.after {
        let after = match after_str.trim().parse::<u64>() {
            Ok(value) => value,
            Err(_) => {
                return error_response(
                    StatusCode::GONE,
                    "cursor_too_old",
                    "cursor expired",
                );
            }
        };
        let (replay, rx) = {
            let st = shared.state();
            if after < st.min_retained_cursor || after > st.cursor_seq {
                return error_response(
                    StatusCode::GONE,
                    "cursor_too_old",
                    "cursor expired",
                );
            }
            let replay = st
                .sync_records
                .iter()
                .filter(|record| record.revision > after)
                .map(|record| sse_frame(&record.value))
                .collect::<Vec<_>>();
            let rx = shared.live_tx.subscribe();
            (replay, rx)
        };
        let initial = futures_util::stream::iter(
            replay
                .into_iter()
                .map(|frame| Ok::<Bytes, Infallible>(Bytes::from(frame))),
        );
        let live = BroadcastStream::new(rx)
            .take_while(|item| {
                std::future::ready(!matches!(item, Err(BroadcastStreamRecvError::Lagged(_))))
            })
            .filter_map(|item| async move {
                match item {
                    Ok(LiveFrame::Sync(value)) => {
                        Some(Ok::<Bytes, Infallible>(Bytes::from(sse_frame(&value))))
                    }
                    Ok(LiveFrame::Daemon(_)) | Err(BroadcastStreamRecvError::Lagged(_)) => None,
                }
            });
        return sse_response(initial.chain(live));
    }

    let rx = shared.live_tx.subscribe();
    let live = BroadcastStream::new(rx)
        .take_while(|item| {
            std::future::ready(!matches!(item, Err(BroadcastStreamRecvError::Lagged(_))))
        })
        .filter_map(|item| async move {
            match item {
                Ok(LiveFrame::Daemon(value)) => {
                    Some(Ok::<Bytes, Infallible>(Bytes::from(sse_frame(&value))))
                }
                Ok(LiveFrame::Sync(_)) | Err(BroadcastStreamRecvError::Lagged(_)) => None,
            }
        });
    sse_response(live)
}

fn sse_frame(value: &Value) -> String {
    let json = serde_json::to_string(value).unwrap_or_else(|_| "null".to_string());
    format!("data: {json}\n\n")
}

fn sse_response<S>(stream: S) -> Response
where
    S: futures_core::Stream<Item = Result<Bytes, Infallible>> + Send + 'static,
{
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/event-stream")
        .header(header::CACHE_CONTROL, "no-cache")
        .header(header::CONNECTION, "keep-alive")
        .body(Body::from_stream(stream))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

// ============================================================================
// HTTP handlers: prompt & interrogatives
// ============================================================================

fn error_response(status: StatusCode, code: &str, message: impl Into<String>) -> Response {
    json_response(
        status,
        &ErrorBody {
            code: code.to_string(),
            message: message.into(),
            retry_after_seconds: None,
        },
    )
}

fn conflict_code_response(status: StatusCode, code: &str, message: &str) -> Response {
    json_response(
        status,
        &json!({
            "code": code,
            "message": message,
        }),
    )
}

async fn post_prompt(
    State(shared): State<Arc<SimShared>>,
    Json(body): Json<Value>,
) -> Response {
    let mut request: PromptRequest = match serde_json::from_value(body) {
        Ok(request) => request,
        Err(err) => {
            return error_response(
                StatusCode::UNPROCESSABLE_ENTITY,
                "invalid_request",
                err.to_string(),
            );
        }
    };
    if request.content.is_empty() && request.images.is_empty() {
        return error_response(
            StatusCode::UNPROCESSABLE_ENTITY,
            "empty_prompt",
            "prompt content or images are required",
        );
    }
    let operation_context = request.operation_context.take();
    let mut payload_value = serde_json::to_value(&request).unwrap_or(Value::Null);
    if let Value::Object(map) = &mut payload_value {
        map.remove("operation_context");
    }

    let (response_status, response_body, queued_script, prompt_id_for_turn) = {
        let mut st = shared.state();
        let tx = &shared.live_tx;
        let mut canonical_window: Option<String> = None;
        let mut operation_key: Option<OperationKey> = None;

        if let Some(ctx) = &operation_context {
            if ctx.daemon_epoch != st.daemon_epoch {
                return conflict_code_response(
                    StatusCode::CONFLICT,
                    "epoch_mismatch",
                    "daemon epoch does not match current epoch",
                );
            }
            let canonical = st
                .window_alias
                .get(&ctx.window)
                .cloned()
                .unwrap_or_else(|| ctx.window.clone());
            let expired = ctx.window.is_empty()
                || st.expired_windows.contains(&ctx.window)
                || st.expired_windows.contains(&canonical);
            if expired {
                return conflict_code_response(
                    StatusCode::GONE,
                    "operation_expired",
                    "operation window expired",
                );
            }
            let key = OperationKey {
                window_id: canonical.clone(),
                operation: ctx.operation.clone(),
            };
            if let Some(stored) = st.operation_ledger.get(&key) {
                if stored.payload != payload_value {
                    return conflict_code_response(
                        StatusCode::CONFLICT,
                        "operation_payload_conflict",
                        "operation payload differs from the original request",
                    );
                }
                let status = StatusCode::from_u16(stored.status).unwrap_or(StatusCode::OK);
                return json_response(status, &stored.body);
            }
            canonical_window = Some(canonical);
            operation_key = Some(key);
        }

        let prompt_id = Uuid::new_v4().to_string();
        st.last_prompt_id = Some(prompt_id.clone());
        let image_count = request.images.len() as u32;
        let mut queued_item = None;
        let mut queued_script = None;
        let is_queued = st.turn_in_flight;

        if is_queued {
            let item_id = Uuid::new_v4().to_string();
            let queued_input = PublicQueuedInputV1 {
                queue_item_id: item_id.clone(),
                content_preview: preview_text(&request.content),
                image_count,
                unknown_fields: BTreeMap::new(),
            };
            st.queue_full_payloads.insert(
                item_id.clone(),
                SimQueuedPayload {
                    admission_prompt_id: prompt_id.clone(),
                    content: request.content.clone(),
                    images: request.images.clone(),
                },
            );
            st.queue_items.push(queued_input.clone());
            st.queue_revision += 1;
            let queue_revision = st.queue_revision.to_string();
            let queue_size = st.queue_items.len() as u64;
            emit_sync_locked(
                &mut st,
                tx,
                json_record(&SyncRecordKindV1::PromptQueued(PromptQueuedSyncRecord {
                    item: Some(queued_input),
                    queue_item_id: item_id.clone(),
                    unknown_fields: BTreeMap::new(),
                })),
            );
            emit_sync_locked(
                &mut st,
                tx,
                json_record(&SyncRecordKindV1::QueueChanged(QueueChangedSyncRecord {
                    queue_revision,
                    size: queue_size,
                    unknown_fields: BTreeMap::new(),
                })),
            );
            queued_item = Some(PendingTurnInputItem {
                id: item_id,
                admission_prompt_id: prompt_id.clone(),
                content: request.content.clone(),
                images: request.images.clone(),
                unknown_fields: BTreeMap::new(),
            });
        } else {
            let first_idx = push_history_item_locked(
                &mut st,
                PublicHistoryBodyV1::UserMessage(PublicUserMessageBodyV1 {
                    content: bounded_text(&request.content),
                    kind: None,
                    attachments: prompt_images_to_attachments(&request.images),
                    unknown_fields: BTreeMap::new(),
                }),
                Some(prompt_id.clone()),
            );
            emit_sync_locked(
                &mut st,
                tx,
                json_record(&SyncRecordKindV1::PromptAccepted(
                    PromptAcceptedSyncRecord {
                        prompt_id: prompt_id.clone(),
                        unknown_fields: BTreeMap::new(),
                    },
                )),
            );
            emit_sync_locked(
                &mut st,
                tx,
                json_record(&SyncRecordKindV1::HistoryAppended(
                    HistoryAppendedSyncRecord {
                        count: 1,
                        first_raw_index: first_idx,
                        unknown_fields: BTreeMap::new(),
                    },
                )),
            );
            queued_script = st.queued_scripted_turns.pop_front();
        }

        let committed_cursor = st.cursor_seq.to_string();
        let operation_result = operation_context.as_ref().map(|ctx| {
            let window_id = canonical_window
                .clone()
                .unwrap_or_else(|| ctx.window.clone());
            ClientOperationResultV1 {
                daemon_epoch: ctx.daemon_epoch.clone(),
                window_id,
                operation: ctx.operation.clone(),
                status: "completed".to_string(),
                committed_cursor: Some(committed_cursor.clone()),
                outcome: Some(json!({
                    "prompt_id": prompt_id,
                    "queued": is_queued,
                })),
                error: None,
            }
        });

        let accepted = PromptAccepted {
            prompt_id: prompt_id.clone(),
            session_id: st.session_id.clone(),
            queued_item,
            resolved_references: Vec::new(),
            operation_result,
        };
        let body_value = serde_json::to_value(&accepted).unwrap_or(Value::Null);
        if let Some(key) = operation_key {
            st.operation_ledger.insert(
                key,
                StoredOperationResponse {
                    status: StatusCode::ACCEPTED.as_u16(),
                    body: body_value.clone(),
                    payload: payload_value,
                },
            );
        }

        (
            StatusCode::ACCEPTED,
            body_value,
            queued_script,
            prompt_id,
        )
    };

    if let Some(mut script) = queued_script {
        script.prompt_id = Some(prompt_id_for_turn);
        script.user_prompt = None;
        let controller = SimController {
            shared: shared.clone(),
        };
        let _ = controller.run_scripted_turn(script);
    }

    json_response(response_status, &response_body)
}

async fn post_interrogative_respond(
    State(shared): State<Arc<SimShared>>,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let kind = match body.get("kind").and_then(Value::as_str) {
        Some(kind) => kind.to_string(),
        None => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "missing interrogative response kind",
            );
        }
    };
    let mut st = shared.state();
    let Some(pending) = st.pending_interrogatives.remove(&id) else {
        return error_response(
            StatusCode::NOT_FOUND,
            "unknown_interrogative",
            format!("no pending interrogative with id {id}"),
        );
    };
    let _ = pending;
    st.last_interrogative_response = Some((id.clone(), body.clone()));
    emit_sync_locked(
        &mut st,
        &shared.live_tx,
        json_record(&SyncRecordKindV1::InterrogativeResolved(
            InterrogativeResolvedSyncRecord {
                interrogative_id: id.clone(),
                outcome: kind.clone(),
                unknown_fields: BTreeMap::new(),
            },
        )),
    );
    json_response(
        StatusCode::OK,
        &json!({
            "status": "resolved",
            "interrogative_id": id,
            "outcome": kind,
        }),
    )
}

// ============================================================================
// HTTP handlers: control & resource endpoints
// ============================================================================

async fn post_facet(
    State(shared): State<Arc<SimShared>>,
    Json(body): Json<Value>,
) -> Response {
    let facet = match body
        .get("facet")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
    {
        Some(facet) if !facet.trim().is_empty() => facet,
        _ => {
            return error_response(
                StatusCode::UNPROCESSABLE_ENTITY,
                "invalid_request",
                "facet is required",
            );
        }
    };
    let mut st = shared.state();
    let from = st.active_facet.clone();
    st.active_facet = facet.clone();
    let first_idx = push_history_item_locked(
        &mut st,
        PublicHistoryBodyV1::FacetSwitch(PublicFacetSwitchBodyV1 {
            from: from.clone(),
            to: facet.clone(),
            unknown_fields: BTreeMap::new(),
        }),
        None,
    );
    let cursor = emit_sync_locked(
        &mut st,
        &shared.live_tx,
        json_record(&SyncRecordKindV1::FacetChanged(FacetChangedSyncRecord {
            from: from.clone(),
            to: facet.clone(),
            unknown_fields: BTreeMap::new(),
        })),
    );
    emit_sync_locked(
        &mut st,
        &shared.live_tx,
        json_record(&SyncRecordKindV1::HistoryAppended(
            HistoryAppendedSyncRecord {
                count: 1,
                first_raw_index: first_idx,
                unknown_fields: BTreeMap::new(),
            },
        )),
    );
    emit_event_locked(
        &mut st,
        &shared.live_tx,
        DaemonEvent::FacetSwitch(FacetSwitchDaemonEvent {
            from_facet: from,
            subagent_handle: None,
            to_facet: facet,
            unknown_fields: BTreeMap::new(),
        }),
    );
    json_response(
        StatusCode::OK,
        &json!({
            "resulting_cursor": cursor,
            "target_revision": cursor,
        }),
    )
}

async fn post_model(
    State(shared): State<Arc<SimShared>>,
    Json(body): Json<Value>,
) -> Response {
    let model = match body
        .get("model")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
    {
        Some(model) if !model.trim().is_empty() => model,
        _ => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "unknown_model",
                "model is required",
            );
        }
    };
    let reasoning_effort = body
        .get("reasoning_effort")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let mut st = shared.state();
    if let Some(code) = st.next_model_conflict.take() {
        return conflict_code_response(StatusCode::CONFLICT, &code, "model change blocked");
    }
    let reasoning_effort = reasoning_effort.or_else(|| st.active_reasoning_effort.clone());
    if model == st.active_model && reasoning_effort == st.active_reasoning_effort {
        return conflict_code_response(
            StatusCode::CONFLICT,
            "no_change",
            &format!("model is already '{model}'"),
        );
    }
    let from_model = st.active_model.clone();
    let from_effort = st.active_reasoning_effort.clone();
    st.active_model = model.clone();
    st.active_reasoning_effort = reasoning_effort.clone();
    let first_idx = push_history_item_locked(
        &mut st,
        PublicHistoryBodyV1::ModelSwitch(PublicModelSwitchBodyV1 {
            from_model: from_model.clone(),
            to_model: model.clone(),
            from_effort: from_effort.clone(),
            to_effort: reasoning_effort.clone(),
            unknown_fields: BTreeMap::new(),
        }),
        None,
    );
    let cursor = emit_sync_locked(
        &mut st,
        &shared.live_tx,
        json_record(&SyncRecordKindV1::ModelChanged(ModelChangedSyncRecord {
            from: from_model.clone(),
            to: model.clone(),
            unknown_fields: BTreeMap::new(),
        })),
    );
    emit_sync_locked(
        &mut st,
        &shared.live_tx,
        json_record(&SyncRecordKindV1::HistoryAppended(
            HistoryAppendedSyncRecord {
                count: 1,
                first_raw_index: first_idx,
                unknown_fields: BTreeMap::new(),
            },
        )),
    );
    emit_event_locked(
        &mut st,
        &shared.live_tx,
        DaemonEvent::ModelSwitch(ModelSwitchDaemonEvent {
            from_model,
            from_reasoning_effort: from_effort,
            from_selection: None,
            recommend_autonomous_mode: None,
            subagent_handle: None,
            to_model: model,
            to_reasoning_effort: reasoning_effort,
            to_selection: None,
            unknown_fields: BTreeMap::new(),
        }),
    );
    json_response(
        StatusCode::OK,
        &json!({
            "resulting_cursor": cursor,
            "target_revision": cursor,
        }),
    )
}

async fn post_model_options(
    State(shared): State<Arc<SimShared>>,
    Json(body): Json<Value>,
) -> Response {
    let mut st = shared.state();
    let action = body.get("type").cloned().unwrap_or_else(|| json!("set"));
    st.model_options = Some(body.clone());
    let first_idx = push_history_item_locked(
        &mut st,
        PublicHistoryBodyV1::ModelOptionsChanged(PublicModelOptionsChangedBodyV1 {
            action: action.clone(),
            unknown_fields: BTreeMap::new(),
        }),
        None,
    );
    emit_sync_locked(
        &mut st,
        &shared.live_tx,
        json_record(&SyncRecordKindV1::HistoryAppended(
            HistoryAppendedSyncRecord {
                count: 1,
                first_raw_index: first_idx,
                unknown_fields: BTreeMap::new(),
            },
        )),
    );
    emit_event_locked(
        &mut st,
        &shared.live_tx,
        DaemonEvent::ModelOptionsChanged(ModelOptionsChangedDaemonEvent {
            action,
            selection: body.clone(),
            subagent_handle: None,
            unknown_fields: BTreeMap::new(),
        }),
    );
    json_response(
        StatusCode::OK,
        &json!({
            "selection": body,
        }),
    )
}

async fn get_permission_monitor(State(shared): State<Arc<SimShared>>) -> Response {
    let mut st = shared.state();
    if st.fail_permission_monitor_gets > 0 {
        st.fail_permission_monitor_gets -= 1;
        return error_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "transient_unavailable",
            "simulated permission-monitor read failure",
        );
    }
    json_response(
        StatusCode::OK,
        &json!({
            "monitor": st.permission_monitor,
            "config_default": {"type": "standard"},
            "configured_autonomous": Value::Null,
        }),
    )
}

async fn post_permission_monitor(
    State(shared): State<Arc<SimShared>>,
    Json(body): Json<Value>,
) -> Response {
    let mode = match body.get("mode").and_then(Value::as_str) {
        Some(mode) => mode.to_string(),
        None => {
            return error_response(
                StatusCode::UNPROCESSABLE_ENTITY,
                "invalid_request",
                "mode is required",
            );
        }
    };
    let monitor = match mode.as_str() {
        "standard" => json!({"type": "standard"}),
        "bypass" => json!({"type": "bypass"}),
        "bypass_plus" => json!({"type": "bypass_plus"}),
        "autonomous" => json!({"type": "autonomous"}),
        _ => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_mode",
                format!("unknown permission monitor mode {mode}"),
            );
        }
    };
    let mut st = shared.state();
    let from_monitor = st.permission_monitor.clone();
    st.permission_monitor = monitor.clone();
    let cursor = emit_sync_locked(
        &mut st,
        &shared.live_tx,
        json_record(&SyncRecordKindV1::MonitorChanged(MonitorChangedSyncRecord {
            mode: mode.clone(),
            unknown_fields: BTreeMap::new(),
        })),
    );
    emit_event_locked(
        &mut st,
        &shared.live_tx,
        DaemonEvent::PermissionMonitorSwitch(PermissionMonitorSwitchDaemonEvent {
            from_monitor,
            subagent_handle: None,
            to_monitor: monitor.clone(),
            unknown_fields: BTreeMap::new(),
        }),
    );
    json_response(
        StatusCode::OK,
        &json!({
            "monitor": monitor,
            "config_default": {"type": "standard"},
            "configured_autonomous": Value::Null,
            "resulting_cursor": cursor,
            "target_revision": cursor,
        }),
    )
}

fn persist_record_title(record_path: &std::path::Path, effective: &str) -> Result<(), String> {
    let raw = std::fs::read_to_string(record_path)
        .map_err(|err| format!("failed to read {}: {err}", record_path.display()))?;
    let mut record: Value = serde_json::from_str(&raw)
        .map_err(|err| format!("failed to parse {}: {err}", record_path.display()))?;
    let Some(obj) = record.as_object_mut() else {
        return Err(format!(
            "failed to update {}: expected JSON object",
            record_path.display()
        ));
    };
    obj.insert(
        "session_title".to_string(),
        Value::String(effective.to_string()),
    );
    let serialized = serde_json::to_string_pretty(&record)
        .map_err(|err| format!("failed to serialize {}: {err}", record_path.display()))?;
    std::fs::write(record_path, format!("{serialized}\n"))
        .map_err(|err| format!("failed to write {}: {err}", record_path.display()))
}

async fn post_client_context(
    State(shared): State<Arc<SimShared>>,
    Json(body): Json<Value>,
) -> Response {
    let mut st = shared.state();
    st.client_context_requests.push(body.clone());
    if std::mem::take(&mut st.fail_next_client_context) {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "write_failed",
            "Metadata write failed",
        );
    }
    let Ok(request) = serde_json::from_value::<ClientContextRequest>(body) else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_context",
            "Invalid client context",
        );
    };
    if request
        .harness_type
        .iter()
        .any(|s| s.contains(char::is_control))
        || request
            .orchestrators
            .iter()
            .flatten()
            .any(|s| s.is_empty() || s.contains(char::is_control))
    {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_context",
            "Invalid client context",
        );
    }
    if let Some(harness) = request.harness_type {
        st.client_context.harness_type = harness;
    }
    if let Some(mut names) = request.orchestrators {
        names.sort();
        names.dedup();
        st.client_context.orchestrators = names;
    }
    Json(st.client_context.clone()).into_response()
}

async fn post_title(
    State(shared): State<Arc<SimShared>>,
    Json(body): Json<Value>,
) -> Response {
    let title = body
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let mut st = shared.state();
    let overridden = !title.is_empty();
    let effective = if overridden {
        title.clone()
    } else {
        st.inferred_title.clone()
    };
    let record_path = st.written_record_path.clone().or_else(|| {
        st.session_dir
            .as_ref()
            .map(|dir| PathBuf::from(dir).join("record.json"))
            .filter(|path| path.exists())
    });
    if let Some(record_path) = record_path {
        if let Err(err) = persist_record_title(&record_path, &effective) {
            return json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                &json!({
                    "code": "title_persist_failed",
                    "message": err,
                }),
            );
        }
    }
    if overridden {
        st.title_override = Some(title);
        st.session_title = effective.clone();
    } else {
        st.title_override = None;
        st.session_title = effective.clone();
    }
    st.title_applied = Some(overridden);
    let cursor = emit_sync_locked(
        &mut st,
        &shared.live_tx,
        json_record(&SyncRecordKindV1::TitleChanged(TitleChangedSyncRecord {
            title: Some(effective.clone()),
            title_applied: Some(overridden),
            unknown_fields: BTreeMap::new(),
        })),
    );
    emit_event_locked(
        &mut st,
        &shared.live_tx,
        DaemonEvent::SessionTitleChanged(SessionTitleChangedDaemonEvent {
            fallback_reason: None,
            source: if overridden {
                "operator".to_string()
            } else {
                "inferred".to_string()
            },
            subagent_handle: None,
            title: effective.clone(),
            title_applied: Some(overridden),
            unknown_fields: BTreeMap::new(),
        }),
    );
    json_response(
        StatusCode::OK,
        &json!({
            "title": effective,
            "overridden": overridden,
            "title_applied": overridden,
            "resulting_cursor": cursor,
            "target_revision": cursor,
        }),
    )
}

async fn post_session_star(State(shared): State<Arc<SimShared>>) -> Response {
    let mut st = shared.state();
    st.session_starred = !st.session_starred;
    let starred = st.session_starred;
    json_response(StatusCode::OK, &json!({ "starred": starred }))
}

async fn post_clear(State(shared): State<Arc<SimShared>>) -> Response {
    let mut st = shared.state();
    let facet = st.active_facet.clone();
    st.active_blocks.clear();
    st.context_usage = Some(ContextUsageSnapshot {
        used_tokens: 0,
        limit_tokens: 128_000,
        source: "provider".to_string(),
        effective_limit_tokens: None,
        fixed_overhead_tokens: None,
        usage_includes_fixed_overhead: false,
        unknown_fields: BTreeMap::new(),
    });
    let usage = st.context_usage.clone();
    let plan_path = st.active_plan.clone();
    let first_idx = push_history_item_locked(
        &mut st,
        PublicHistoryBodyV1::ContextCleared(PublicContextClearedBodyV1 {
            facet: Some(facet.clone()),
            plan_path: plan_path.clone(),
            unknown_fields: BTreeMap::new(),
        }),
        None,
    );
    let cursor = emit_sync_locked(
        &mut st,
        &shared.live_tx,
        json_record(&SyncRecordKindV1::ContextChanged(
            ContextChangedSyncRecord {
                usage,
                unknown_fields: BTreeMap::new(),
            },
        )),
    );
    emit_sync_locked(
        &mut st,
        &shared.live_tx,
        json_record(&SyncRecordKindV1::HistoryAppended(
            HistoryAppendedSyncRecord {
                count: 1,
                first_raw_index: first_idx,
                unknown_fields: BTreeMap::new(),
            },
        )),
    );
    emit_event_locked(
        &mut st,
        &shared.live_tx,
        DaemonEvent::ContextCleared(ContextClearedDaemonEvent {
            facet,
            plan_path,
            subagent_handle: None,
            unknown_fields: BTreeMap::new(),
        }),
    );
    json_response(
        StatusCode::OK,
        &json!({
            "resulting_cursor": cursor,
        }),
    )
}

async fn post_compact(State(shared): State<Arc<SimShared>>) -> Response {
    let mut st = shared.state();
    let compaction_id = format!("cmp-{}", Uuid::new_v4().simple());
    st.last_compaction_id = Some(compaction_id.clone());
    let summary = "Simulated conversation compaction summary.".to_string();
    st.last_compaction_summary = Some(summary.clone());
    let first_idx = push_history_item_locked(
        &mut st,
        PublicHistoryBodyV1::Compaction(PublicCompactionBodyV1 {
            compaction_id: Some(compaction_id.clone()),
            summary: bounded_text(&summary),
            unknown_fields: BTreeMap::new(),
        }),
        None,
    );
    emit_sync_locked(
        &mut st,
        &shared.live_tx,
        json_record(&SyncRecordKindV1::CompactionStarted(
            CompactionStartedSyncRecord {
                compaction_id: compaction_id.clone(),
                unknown_fields: BTreeMap::new(),
            },
        )),
    );
    emit_event_locked(
        &mut st,
        &shared.live_tx,
        DaemonEvent::CompactionStarted(CompactionStartedDaemonEvent {
            compaction_id: compaction_id.clone(),
            compaction_revision: None,
            estimate_fired: Some(false),
            provider_fired: Some(true),
            reason: "manual".to_string(),
            subagent_handle: None,
            unknown_fields: BTreeMap::new(),
        }),
    );
    let cursor = emit_sync_locked(
        &mut st,
        &shared.live_tx,
        json_record(&SyncRecordKindV1::CompactionCompleted(
            CompactionCompletedSyncRecord {
                compaction_id: compaction_id.clone(),
                unknown_fields: BTreeMap::new(),
            },
        )),
    );
    emit_sync_locked(
        &mut st,
        &shared.live_tx,
        json_record(&SyncRecordKindV1::HistoryAppended(
            HistoryAppendedSyncRecord {
                count: 1,
                first_raw_index: first_idx,
                unknown_fields: BTreeMap::new(),
            },
        )),
    );
    let todos_count = st.todos.len() as u64;
    emit_event_locked(
        &mut st,
        &shared.live_tx,
        DaemonEvent::CompactionComplete(CompactionCompleteDaemonEvent {
            compaction_id: compaction_id.clone(),
            compaction_usage: None,
            fallback: None,
            method: Some("simulated".to_string()),
            preserved_files_count: 0,
            subagent_handle: None,
            summary_length: summary.len() as u64,
            todos_count,
            unknown_fields: BTreeMap::new(),
        }),
    );
    json_response(
        StatusCode::ACCEPTED,
        &json!({
            "compaction_id": compaction_id,
            "resulting_cursor": cursor,
        }),
    )
}

async fn post_compact_cancel(
    State(shared): State<Arc<SimShared>>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    let mut st = shared.state();
    if st.last_compaction_id.as_deref() != Some(id.as_str()) {
        return error_response(
            StatusCode::NOT_FOUND,
            "unknown_compaction",
            format!("no active compaction with id {id}"),
        );
    }
    st.last_compaction_id = None;
    emit_sync_locked(
        &mut st,
        &shared.live_tx,
        json_record(&SyncRecordKindV1::CompactionFailed(
            CompactionFailedSyncRecord {
                compaction_id: id.clone(),
                reason: "cancelled".to_string(),
                unknown_fields: BTreeMap::new(),
            },
        )),
    );
    emit_event_locked(
        &mut st,
        &shared.live_tx,
        DaemonEvent::CompactionCancelled(CompactionCancelledDaemonEvent {
            compaction_id: id.clone(),
            reason: "cancelled".to_string(),
            subagent_handle: None,
            unknown_fields: BTreeMap::new(),
        }),
    );
    json_response(
        StatusCode::OK,
        &json!({
            "compaction_id": id,
            "status": "cancelled",
        }),
    )
}

async fn post_rewind(
    State(shared): State<Arc<SimShared>>,
    Json(body): Json<Value>,
) -> Response {
    let domains = body
        .get("domains")
        .and_then(Value::as_array)
        .map(|values| {
            values
                .iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let to_prompt_id = body
        .get("to_prompt_id")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let to_message_index = body.get("to_message_index").and_then(Value::as_u64);
    let reask_call_id = match body.get("reask_question") {
        Some(Value::String(call_id)) => Some(call_id.clone()),
        Some(Value::Object(map)) => map
            .get("call_id")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        _ => None,
    };
    if reask_call_id.is_some() && !domains.iter().any(|domain| domain == "conversation") {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_rewind",
            "reask_question requires the conversation domain",
        );
    }

    let mut st = shared.state();
    let mut rewound_to = st.history.len() as u64;
    if let Some(prompt_id) = &to_prompt_id {
        let found = st
            .history
            .iter()
            .position(|item| item.prompt_id.as_deref() == Some(prompt_id.as_str()));
        match found {
            Some(index) => rewound_to = index as u64,
            None => {
                return error_response(
                    StatusCode::NOT_FOUND,
                    "unknown_prompt",
                    format!("no history item with prompt_id {prompt_id}"),
                );
            }
        }
    } else if let Some(index) = to_message_index {
        rewound_to = index.min(st.history.len() as u64);
    }
    if domains.iter().any(|domain| domain == "conversation") {
        st.history.truncate(rewound_to as usize);
        st.tool_result_meta
            .retain(|(raw_idx, _), _| *raw_idx < rewound_to);
        st.next_raw_index = st.history.len() as u64;
        st.sync_history_total_items = st.history.len() as u64;
    }
    let cursor = emit_sync_locked(
        &mut st,
        &shared.live_tx,
        json_record(&SyncRecordKindV1::HistoryRewritten(
            HistoryRewrittenSyncRecord {
                reason: "rewind".to_string(),
                unknown_fields: BTreeMap::new(),
            },
        )),
    );
    emit_event_locked(
        &mut st,
        &shared.live_tx,
        DaemonEvent::SessionRewound(SessionRewoundDaemonEvent {
            reask_submitted_call_id: reask_call_id.clone(),
            rewound_to_index: rewound_to,
            rewound_to_prompt_id: to_prompt_id.clone(),
            subagent_handle: None,
            unknown_fields: BTreeMap::new(),
        }),
    );
    let accepted = json!({
        "rewound_to": rewound_to,
        "domains_applied": domains,
        "resulting_cursor": cursor,
        "target_revision": cursor,
        "reask_submitted_call_id": reask_call_id,
    });
    st.last_rewind = Some(accepted.clone());
    json_response(StatusCode::ACCEPTED, &accepted)
}

async fn get_goal(State(shared): State<Arc<SimShared>>) -> Response {
    let st = shared.state();
    json_response(
        StatusCode::OK,
        &GoalStatusResponse {
            current_goal: st.current_goal.clone(),
            unknown_fields: BTreeMap::new(),
        },
    )
}

async fn post_goal(
    State(shared): State<Arc<SimShared>>,
    Json(body): Json<Value>,
) -> Response {
    let summary = match body
        .get("summary")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
    {
        Some(summary) if !summary.trim().is_empty() => summary,
        _ => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_goal",
                "summary is required",
            );
        }
    };
    let mut st = shared.state();
    st.goal_counter += 1;
    let now = now_rfc3339();
    let goal = CurrentGoal {
        id: format!("goal-{:03}", st.goal_counter),
        lifecycle: "active".to_string(),
        summary: summary.clone(),
        file: json!({"kind": "session", "path": format!("goal-{:03}.md", st.goal_counter)}),
        created_at: now.clone(),
        updated_at: now.clone(),
        activated_at: now,
        source: "operator".to_string(),
        continuation_count: 0,
        agent_resume_count: 0,
        blocked_at: None,
        completed_at: None,
        last_reiterated_at: None,
        terminal_reason: None,
        unknown_fields: BTreeMap::new(),
    };
    st.current_goal = Some(goal.clone());
    let cursor = emit_sync_locked(
        &mut st,
        &shared.live_tx,
        json_record(&SyncRecordKindV1::GoalChanged(GoalChangedSyncRecord {
            lifecycle: Some("active".to_string()),
            summary: Some(summary),
            unknown_fields: BTreeMap::new(),
        })),
    );
    emit_event_locked(
        &mut st,
        &shared.live_tx,
        DaemonEvent::GoalDriverUpdate(GoalDriverUpdateDaemonEvent {
            goal: Some(goal.clone()),
            proposed_summary: None,
            subagent_handle: None,
            transition: "set".to_string(),
            unknown_fields: BTreeMap::new(),
        }),
    );
    json_response(
        StatusCode::OK,
        &json!({
            "goal": goal,
            "resulting_cursor": cursor,
            "target_revision": cursor,
        }),
    )
}

async fn post_goal_pause(State(shared): State<Arc<SimShared>>) -> Response {
    let mut st = shared.state();
    let Some(mut goal) = st.current_goal.clone() else {
        return error_response(
            StatusCode::CONFLICT,
            "no_goal",
            "no active goal to pause",
        );
    };
    goal.lifecycle = "paused".to_string();
    goal.updated_at = now_rfc3339();
    st.current_goal = Some(goal.clone());
    let cursor = emit_sync_locked(
        &mut st,
        &shared.live_tx,
        json_record(&SyncRecordKindV1::GoalChanged(GoalChangedSyncRecord {
            lifecycle: Some("paused".to_string()),
            summary: Some(goal.summary.clone()),
            unknown_fields: BTreeMap::new(),
        })),
    );
    json_response(
        StatusCode::OK,
        &json!({
            "goal": goal,
            "resulting_cursor": cursor,
            "target_revision": cursor,
        }),
    )
}

async fn post_goal_resume(State(shared): State<Arc<SimShared>>) -> Response {
    let mut st = shared.state();
    let Some(mut goal) = st.current_goal.clone() else {
        return error_response(
            StatusCode::CONFLICT,
            "no_goal",
            "no active goal to resume",
        );
    };
    goal.lifecycle = "active".to_string();
    goal.blocked_at = None;
    goal.updated_at = now_rfc3339();
    st.current_goal = Some(goal.clone());
    let cursor = emit_sync_locked(
        &mut st,
        &shared.live_tx,
        json_record(&SyncRecordKindV1::GoalChanged(GoalChangedSyncRecord {
            lifecycle: Some("active".to_string()),
            summary: Some(goal.summary.clone()),
            unknown_fields: BTreeMap::new(),
        })),
    );
    json_response(
        StatusCode::OK,
        &json!({
            "goal": goal,
            "resulting_cursor": cursor,
            "target_revision": cursor,
        }),
    )
}

async fn post_goal_clear(State(shared): State<Arc<SimShared>>) -> Response {
    let mut st = shared.state();
    let Some(goal) = st.current_goal.take() else {
        return StatusCode::NO_CONTENT.into_response();
    };
    emit_sync_locked(
        &mut st,
        &shared.live_tx,
        json_record(&SyncRecordKindV1::GoalChanged(GoalChangedSyncRecord {
            lifecycle: Some("cleared".to_string()),
            summary: Some(goal.summary),
            unknown_fields: BTreeMap::new(),
        })),
    );
    StatusCode::NO_CONTENT.into_response()
}

async fn get_notification_autodrain(State(shared): State<Arc<SimShared>>) -> Response {
    let mut st = shared.state();
    if st.fail_autodrain_gets > 0 {
        st.fail_autodrain_gets -= 1;
        return error_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "transient_unavailable",
            "simulated notification-autodrain read failure",
        );
    }
    json_response(
        StatusCode::OK,
        &json!({
            "enabled": st.notification_autodrain,
            "config_default": false,
        }),
    )
}

async fn post_notification_autodrain(
    State(shared): State<Arc<SimShared>>,
    Json(body): Json<Value>,
) -> Response {
    let enabled = match body.get("enabled").and_then(Value::as_bool) {
        Some(enabled) => enabled,
        None => {
            return error_response(
                StatusCode::UNPROCESSABLE_ENTITY,
                "invalid_request",
                "enabled is required",
            );
        }
    };
    let mut st = shared.state();
    st.notification_autodrain = enabled;
    emit_event_locked(
        &mut st,
        &shared.live_tx,
        DaemonEvent::NotificationAutodrainSwitch(NotificationAutodrainSwitchDaemonEvent {
            enabled,
            unknown_fields: BTreeMap::new(),
        }),
    );
    json_response(
        StatusCode::OK,
        &json!({
            "enabled": enabled,
            "config_default": false,
        }),
    )
}

async fn post_turn_cancel(
    State(shared): State<Arc<SimShared>>,
    body: Option<Json<Value>>,
) -> Response {
    let req_body = body.map(|Json(v)| v).unwrap_or_else(|| json!({}));
    let req_gen = req_body.get("generation").and_then(Value::as_u64);
    let req_prompt = req_body
        .get("prompt_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let has_target = req_gen.is_some() || req_prompt.is_some();

    let mut drained_script: Option<(String, ScriptedTurn)> = None;
    let (generation, prompt_id, cursor) = {
        let mut st = shared.state();
        let generation = st.turn_generation;
        let prompt_id = st.turn.as_ref().and_then(|turn| turn.prompt_id.clone());

        if has_target {
            if !st.turn_in_flight {
                return error_response(
                    StatusCode::CONFLICT,
                    "no_turn_in_flight",
                    "no turn is currently in flight",
                );
            }
            if let Some(target_gen) = req_gen {
                if target_gen != generation {
                    return error_response(
                        StatusCode::CONFLICT,
                        "stale_cancel_target",
                        "turn generation no longer matches active turn",
                    );
                }
            }
            if let Some(target_prompt) = req_prompt {
                if prompt_id.as_deref() != Some(target_prompt) {
                    return error_response(
                        StatusCode::CONFLICT,
                        "stale_cancel_target",
                        "prompt_id no longer matches active turn",
                    );
                }
            }
        }

        if st.turn_in_flight {
            st.turn_in_flight = false;
            st.turn = None;
            st.active_blocks.clear();
            emit_sync_locked(
                &mut st,
                &shared.live_tx,
                json_record(&SyncRecordKindV1::TurnCancelRequested(
                    TurnCancelRequestedSyncRecord {
                        generation,
                        prompt_id: prompt_id.clone(),
                        unknown_fields: BTreeMap::new(),
                    },
                )),
            );
            if let Some(prompt_id) = &prompt_id {
                emit_event_locked(
                    &mut st,
                    &shared.live_tx,
                    DaemonEvent::TurnCancelled(TurnCancelledDaemonEvent {
                        prompt_id: prompt_id.clone(),
                        reason: "cancelled_by_operator".to_string(),
                        subagent_handle: None,
                        unknown_fields: BTreeMap::new(),
                    }),
                );
            }
            if !st.queue_items.is_empty() {
                let drained_items: Vec<PublicQueuedInputV1> = std::mem::take(&mut st.queue_items);
                let mut item_ids = Vec::with_capacity(drained_items.len());
                let mut admission_prompt_ids = Vec::with_capacity(drained_items.len());
                let mut combined_parts = Vec::with_capacity(drained_items.len());
                let mut combined_images = Vec::new();
                for item in drained_items {
                    let payload = st
                        .queue_full_payloads
                        .remove(&item.queue_item_id)
                        .unwrap_or_else(|| SimQueuedPayload {
                            admission_prompt_id: item.queue_item_id.clone(),
                            content: item.content_preview.clone(),
                            images: Vec::new(),
                        });
                    item_ids.push(item.queue_item_id);
                    admission_prompt_ids.push(payload.admission_prompt_id);
                    if !payload.content.is_empty() {
                        combined_parts.push(payload.content);
                    }
                    combined_images.extend(payload.images);
                }
                let combined_content = combined_parts.join("\n\n");
                let combined_attachments = prompt_images_to_attachments(&combined_images);
                st.queue_revision += 1;
                let queue_revision = st.queue_revision;
                let final_prompt_id = Uuid::new_v4().to_string();
                st.last_prompt_id = Some(final_prompt_id.clone());
                let raw_history_index = push_history_item_locked(
                    &mut st,
                    PublicHistoryBodyV1::UserMessage(PublicUserMessageBodyV1 {
                        content: bounded_text(&combined_content),
                        kind: None,
                        attachments: combined_attachments,
                        unknown_fields: BTreeMap::new(),
                    }),
                    Some(final_prompt_id.clone()),
                );
                emit_sync_locked(
                    &mut st,
                    &shared.live_tx,
                    json_record(&SyncRecordKindV1::QueueChanged(QueueChangedSyncRecord {
                        queue_revision: queue_revision.to_string(),
                        size: 0,
                        unknown_fields: BTreeMap::new(),
                    })),
                );
                emit_sync_locked(
                    &mut st,
                    &shared.live_tx,
                    json_record(&SyncRecordKindV1::PromptAccepted(
                        PromptAcceptedSyncRecord {
                            prompt_id: final_prompt_id.clone(),
                            unknown_fields: BTreeMap::new(),
                        },
                    )),
                );
                emit_sync_locked(
                    &mut st,
                    &shared.live_tx,
                    json_record(&SyncRecordKindV1::HistoryAppended(
                        HistoryAppendedSyncRecord {
                            count: 1,
                            first_raw_index: raw_history_index,
                            unknown_fields: BTreeMap::new(),
                        },
                    )),
                );
                emit_event_locked(
                    &mut st,
                    &shared.live_tx,
                    DaemonEvent::PendingTurnInputDrained(PendingTurnInputDrainedDaemonEvent {
                        item_ids,
                        admission_prompt_ids,
                        final_prompt_id: final_prompt_id.clone(),
                        queue_revision,
                        content: combined_content,
                        raw_history_index,
                        resolved_references: Vec::new(),
                        subagent_handle: None,
                        unknown_fields: BTreeMap::new(),
                    }),
                );
                drained_script = st
                    .queued_scripted_turns
                    .pop_front()
                    .map(|script| (final_prompt_id, script));
            }
        }
        let cursor = st.cursor_seq.to_string();
        (generation, prompt_id, cursor)
    };

    if let Some((prompt_id_for_turn, mut script)) = drained_script {
        script.prompt_id = Some(prompt_id_for_turn);
        script.user_prompt = None;
        let controller = SimController {
            shared: shared.clone(),
        };
        let _ = controller.run_scripted_turn(script);
    }

    json_response(
        StatusCode::ACCEPTED,
        &json!({
            "status": if prompt_id.is_some() { "cancelled" } else { "idle" },
            "generation": generation,
            "prompt_id": prompt_id,
            "committed_cursor": cursor,
        }),
    )
}

async fn post_turn_background_current_tool(State(shared): State<Arc<SimShared>>) -> Response {
    let st = shared.state();
    let cursor = st.cursor_seq.to_string();
    json_response(
        StatusCode::ACCEPTED,
        &json!({
            "status": "backgrounded",
            "committed_cursor": cursor,
        }),
    )
}

async fn delete_turn_input_newest(
    State(shared): State<Arc<SimShared>>,
    body: Option<Json<Value>>,
) -> Response {
    let mut st = shared.state();
    if let Some(expected_rev) = body
        .as_ref()
        .and_then(|Json(v)| v.get("expected_queue_revision"))
        .and_then(Value::as_u64)
    {
        if expected_rev != st.queue_revision {
            return json_response(
                StatusCode::CONFLICT,
                &json!({
                    "code": "queue_revision_conflict",
                    "message": format!(
                        "stale queue revision: expected {expected_rev}, current {}",
                        st.queue_revision
                    ),
                    "expected_revision": expected_rev,
                    "current_revision": st.queue_revision,
                }),
            );
        }
    }
    let dequeued = st.queue_items.pop();
    let full_payload = dequeued
        .as_ref()
        .and_then(|item| st.queue_full_payloads.remove(&item.queue_item_id));
    if let Some(item) = &dequeued {
        st.queue_revision += 1;
        let queue_revision = st.queue_revision.to_string();
        let size = st.queue_items.len() as u64;
        emit_sync_locked(
            &mut st,
            &shared.live_tx,
            json_record(&SyncRecordKindV1::QueueItemRemoved(
                QueueItemRemovedSyncRecord {
                    queue_item_id: item.queue_item_id.clone(),
                    unknown_fields: BTreeMap::new(),
                },
            )),
        );
        let _ = emit_sync_locked(
            &mut st,
            &shared.live_tx,
            json_record(&SyncRecordKindV1::QueueChanged(QueueChangedSyncRecord {
                queue_revision,
                size,
                unknown_fields: BTreeMap::new(),
            })),
        );
    }
    let remaining_items: Vec<Value> = st
        .queue_items
        .iter()
        .map(|item| {
            let payload = st.queue_full_payloads.get(&item.queue_item_id);
            json!({
                "id": item.queue_item_id,
                "admission_prompt_id": payload
                    .map(|p| p.admission_prompt_id.as_str())
                    .unwrap_or(item.queue_item_id.as_str()),
                "content": payload
                    .map(|p| p.content.as_str())
                    .unwrap_or(item.content_preview.as_str()),
                "images": payload.map(|p| p.images.as_slice()).unwrap_or(&[]),
            })
        })
        .collect();
    json_response(
        StatusCode::OK,
        &json!({
            "queue_revision": st.queue_revision,
            "items": remaining_items,
            "dequeued_item": dequeued.map(|item| {
                let payload = full_payload.unwrap_or_else(|| SimQueuedPayload {
                    admission_prompt_id: item.queue_item_id.clone(),
                    content: item.content_preview.clone(),
                    images: Vec::new(),
                });
                json!({
                    "id": item.queue_item_id,
                    "admission_prompt_id": payload.admission_prompt_id,
                    "content": payload.content,
                    "images": payload.images,
                })
            }),
        }),
    )
}

async fn post_terminate(State(shared): State<Arc<SimShared>>) -> Response {
    let behavior = {
        let mut st = shared.state();
        st.terminated = true;
        let behavior = st.terminate_behavior;
        if matches!(behavior, SimTerminateBehavior::Shutdown) {
            if let Some(mut companion) = st.companion.take() {
                companion.terminate_and_reap();
            }
            if let Some(record_path) = st.written_record_path.take() {
                let _ = std::fs::remove_file(record_path);
            }
        }
        behavior
    };
    if matches!(
        behavior,
        SimTerminateBehavior::Shutdown | SimTerminateBehavior::CloseHttpKeepProcess
    ) {
        let tx = shared.shutdown_tx.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(15)).await;
            let _ = tx.send(true);
        });
    }
    json_response(
        StatusCode::OK,
        &json!({
            "status": "terminated",
        }),
    )
}

async fn get_jobs(State(shared): State<Arc<SimShared>>) -> Response {
    let st = shared.state();
    let jobs = st
        .jobs
        .values()
        .map(|job| {
            let mut val = job_snapshot_value(job);
            if !st.jobs_extra_fields.is_empty() {
                if let Some(obj) = val.as_object_mut() {
                    for (k, v) in &st.jobs_extra_fields {
                        obj.insert(k.clone(), v.clone());
                    }
                }
            }
            val
        })
        .collect::<Vec<_>>();
    json_response(StatusCode::OK, &jobs)
}

async fn get_job(
    State(shared): State<Arc<SimShared>>,
    AxumPath(handle): AxumPath<String>,
) -> Response {
    let st = shared.state();
    match st.jobs.get(&handle) {
        Some(job) => json_response(StatusCode::OK, &job_snapshot_value(job)),
        None => error_response(
            StatusCode::NOT_FOUND,
            "unknown_job",
            format!("no job with handle {handle}"),
        ),
    }
}

#[derive(Debug, Default, Deserialize)]
struct JobOutputQuery {
    channel: Option<String>,
    offset: Option<u64>,
    limit: Option<u64>,
}

async fn get_job_output(
    State(shared): State<Arc<SimShared>>,
    AxumPath(handle): AxumPath<String>,
    Query(query): Query<JobOutputQuery>,
) -> Response {
    let st = shared.state();
    let Some(job) = st.jobs.get(&handle) else {
        return error_response(
            StatusCode::NOT_FOUND,
            "unknown_job",
            format!("no job with handle {handle}"),
        );
    };
    let channel = query.channel.unwrap_or_else(|| "stdout".to_string());
    let text = if channel == "stderr" {
        &job.stderr
    } else {
        &job.stdout
    };
    let offset = query.offset.unwrap_or(0);
    let limit = query.limit.unwrap_or(64 * 1024);
    let start = offset as usize;
    if !text.is_char_boundary(start) || limit == 0 || !matches!(channel.as_str(), "stdout" | "stderr") {
        return error_response(StatusCode::BAD_REQUEST, "invalid_window", "invalid channel or byte range");
    }
    let end = text.floor_char_boundary(start.saturating_add(limit as usize));
    if end == start && start < text.len() {
        return error_response(StatusCode::BAD_REQUEST, "invalid_window", "limit cannot fit one character");
    }
    let content = &text[start..end];
    json_response(
        StatusCode::OK,
        &json!({
            "handle": handle,
            "channel": channel,
            "offset": offset,
            "limit": limit,
            "total": text.len(),
            "content": content,
        }),
    )
}

async fn get_job_result(
    State(shared): State<Arc<SimShared>>,
    AxumPath(handle): AxumPath<String>,
) -> Response {
    let st = shared.state();
    let Some(job) = st.jobs.get(&handle) else {
        return error_response(
            StatusCode::NOT_FOUND,
            "unknown_job",
            format!("no job with handle {handle}"),
        );
    };
    json_response(
        StatusCode::OK,
        &json!({
            "handle": job.handle,
            "status": job.status,
            "content": {"text": job.result},
            "is_error": job.is_error,
        }),
    )
}

async fn post_job_cancel(
    State(shared): State<Arc<SimShared>>,
    AxumPath(handle): AxumPath<String>,
) -> Response {
    let mut st = shared.state();
    let Some(job) = st.jobs.get_mut(&handle) else {
        return error_response(
            StatusCode::NOT_FOUND,
            "unknown_job",
            format!("no job with handle {handle}"),
        );
    };
    job.status = json!({"status": "cancelled"});
    job.updated_at = now_rfc3339();
    let snapshot = job_snapshot_value(job);
    emit_event_locked(
        &mut st,
        &shared.live_tx,
        DaemonEvent::JobCancelled(JobCancelledDaemonEvent {
            job_id: handle,
            subagent_handle: None,
            unknown_fields: BTreeMap::new(),
        }),
    );
    json_response(StatusCode::OK, &snapshot)
}

#[derive(Debug, Default, Deserialize)]
struct PagingQuery {
    offset: Option<u64>,
    limit: Option<u64>,
}

async fn get_subagent_history(
    State(shared): State<Arc<SimShared>>,
    AxumPath(handle): AxumPath<String>,
    Query(query): Query<PagingQuery>,
) -> Response {
    let st = shared.state();
    let Some(messages) = st.subagent_histories.get(&handle) else {
        return error_response(
            StatusCode::NOT_FOUND,
            "unknown_subagent",
            format!("no subagent with handle {handle}"),
        );
    };
    let offset = query.offset.unwrap_or(0) as usize;
    if offset > messages.len() {
        return error_response(StatusCode::BAD_REQUEST, "invalid_window", "offset exceeds history");
    }
    let mut end = offset.saturating_add(query.limit.unwrap_or(st.history_page_item_limit as u64) as usize).min(messages.len());
    if query.limit.is_none() {
        let mut size = 0;
        for (index, item) in messages[offset..end].iter().enumerate() {
            size += item.to_string().len();
            if index > 0 && size > st.history_page_byte_limit {
                end = offset + index;
                break;
            }
        }
    }
    let mut response = json_response(StatusCode::OK, &messages[offset..end]);
    if query.limit.is_none() && end < messages.len() {
        response.headers_mut().insert("x-polytoken-history-truncated", "true".parse().unwrap());
    }
    response
}

#[derive(Debug, Default, Deserialize)]
struct FilesQuery {
    path: Option<String>,
    query: Option<String>,
    include_ignored: Option<bool>,
    limit: Option<u64>,
}

fn is_vcs_dir_name(name: &std::ffi::OsStr) -> bool {
    matches!(
        name.to_str(),
        Some(".git" | ".hg" | ".svn" | ".jj" | ".sl")
    )
}

fn has_vcs_component(rel: &Path) -> bool {
    rel.components().any(|component| {
        matches!(
            component,
            std::path::Component::Normal(name) if is_vcs_dir_name(name)
        )
    })
}

fn is_recognized_browse_prefix(path: &str) -> bool {
    path.starts_with("..")
        || path.starts_with('/')
        || path.starts_with('~')
        || path.starts_with('.')
}

fn file_query_rank(entry: &str, needle_lower: &str) -> Option<u8> {
    let trimmed = entry.trim_end_matches('/');
    let lower = trimmed.to_lowercase();
    let basename = lower.rsplit('/').next().unwrap_or(&lower);
    if basename == needle_lower {
        return Some(0);
    }
    if basename.starts_with(needle_lower) {
        return Some(1);
    }
    if lower.split('/').any(|segment| segment.starts_with(needle_lower)) {
        return Some(2);
    }
    if lower.contains(needle_lower) {
        return Some(3);
    }
    None
}

async fn get_files(
    State(shared): State<Arc<SimShared>>,
    Query(query): Query<FilesQuery>,
) -> Response {
    let include_ignored = query.include_ignored.unwrap_or(false);
    let project_path = {
        let st = shared.state();
        st.project_path.clone()
    };
    let Ok(canon_project_root) = std::fs::canonicalize(&project_path) else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_path",
            "project path does not exist",
        );
    };
    let browse_path = query.path.as_deref().filter(|p| !p.is_empty());
    let (canon_root, shallow_browse) = if let Some(path) = browse_path {
        if !is_recognized_browse_prefix(path) {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_path",
                "path must start with '..', '/', '~', or '.'",
            );
        }
        let resolved = if let Some(rest) = path.strip_prefix('~') {
            let home = std::env::var_os("HOME")
                .map(std::path::PathBuf::from)
                .unwrap_or_else(|| canon_project_root.clone());
            if rest.is_empty() {
                home
            } else {
                home.join(rest.trim_start_matches('/'))
            }
        } else if path.starts_with('/') {
            std::path::PathBuf::from(path)
        } else {
            canon_project_root.join(path)
        };
        let Ok(canon_root) = std::fs::canonicalize(&resolved) else {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_path",
                "browse path does not exist",
            );
        };
        if has_vcs_component(&canon_root) {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_path",
                "path targets VCS internals",
            );
        }
        if let Ok(rel_root) = canon_root.strip_prefix(&canon_project_root) {
            if has_vcs_component(rel_root) {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "invalid_path",
                    "path targets VCS internals",
                );
            }
        }
        (canon_root, true)
    } else {
        (canon_project_root.clone(), false)
    };

    let max_depth = if shallow_browse { 1 } else { 6 };
    let (mut files, walk_truncated, visited_entries) =
        collect_files(&canon_project_root, &canon_root, include_ignored, max_depth, shallow_browse);

    let limit = query.limit.unwrap_or(200) as usize;
    let mut truncated = walk_truncated;
    if !shallow_browse {
        if let Some(filter) = query.query.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let needle = filter.to_lowercase();
            let mut ranked: Vec<(u8, String)> = files
                .into_iter()
                .filter_map(|entry| file_query_rank(&entry, &needle).map(|tier| (tier, entry)))
                .collect();
            ranked.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
            if ranked.len() > limit {
                truncated = true;
                ranked.truncate(limit);
            }
            files = ranked.into_iter().map(|(_, entry)| entry).collect();
        } else {
            files.sort();
            if files.len() > limit {
                truncated = true;
                files.truncate(limit);
            }
        }
    } else {
        files.sort();
        if files.len() > limit {
            truncated = true;
            files.truncate(limit);
        }
    }

    json_response(
        StatusCode::OK,
        &json!({
            "files": files,
            "building": false,
            "truncated": truncated,
            "visited_entries": visited_entries,
        }),
    )
}

fn collect_files(
    canon_project_root: &Path,
    canon_root: &Path,
    include_ignored: bool,
    max_depth: usize,
    shallow_browse: bool,
) -> (Vec<String>, bool, u64) {
    let mut out = Vec::new();
    let mut visited = 0usize;
    let mut truncated = false;
    const MAX_VISITED: usize = 2500;

    let mut builder = ignore::WalkBuilder::new(canon_root);
    builder
        .follow_links(false)
        .hidden(!include_ignored)
        .git_ignore(!include_ignored)
        .ignore(!include_ignored)
        .git_exclude(!include_ignored)
        .git_global(false)
        .parents(false)
        .require_git(false)
        .max_depth(Some(max_depth))
        .sort_by_file_name(|a, b| a.cmp(b))
        .filter_entry(|entry| {
            entry.depth() == 0 || !is_vcs_dir_name(entry.file_name())
        });

    for entry in builder.build().flatten() {
        if entry.depth() == 0 {
            continue;
        }
        visited += 1;
        if visited > MAX_VISITED {
            truncated = true;
            break;
        }
        let path = entry.path();
        let is_dir = if entry.path_is_symlink() {
            let Ok(target) = std::fs::canonicalize(path) else {
                continue;
            };
            if !shallow_browse {
                let Ok(rel_target) = target.strip_prefix(canon_project_root) else {
                    continue;
                };
                if has_vcs_component(rel_target) {
                    continue;
                }
            } else if has_vcs_component(&target) {
                continue;
            }
            target.is_dir()
        } else {
            entry.file_type().is_some_and(|ft| ft.is_dir())
        };
        let Ok(rel) = path.strip_prefix(canon_root) else {
            continue;
        };
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        if is_dir {
            out.push(format!("{rel_str}/"));
        } else {
            out.push(rel_str);
        }
    }
    (out, truncated, visited.min(MAX_VISITED) as u64)
}

#[derive(Debug, Default, Deserialize)]
struct PathQuery {
    path: Option<String>,
}

async fn get_vfs(Query(query): Query<PathQuery>) -> Response {
    let normalized = query
        .path
        .as_deref()
        .map(|path| path.trim_matches('/').to_string())
        .filter(|path| !path.is_empty());
    let entries = match normalized.as_deref() {
        None => vec![
            json!({"name": "facets", "is_dir": true}),
            json!({"name": "skills", "is_dir": true}),
            json!({"name": "subagents", "is_dir": true}),
            json!({"name": "themes", "is_dir": true}),
        ],
        Some("facets") => vec![
            json!({"name": "execute.md", "is_dir": false}),
            json!({"name": "plan.md", "is_dir": false}),
        ],
        Some("skills") => vec![json!({"name": "sample-skill.md", "is_dir": false})],
        Some("subagents") => vec![json!({"name": "plan-reviewer.md", "is_dir": false})],
        Some("themes") => vec![json!({"name": "default.json", "is_dir": false})],
        Some(_) => {
            return error_response(
                StatusCode::NOT_FOUND,
                "unknown_vfs_path",
                "VFS path not found",
            );
        }
    };
    json_response(
        StatusCode::OK,
        &json!({
            "entries": entries,
            "path": normalized,
        }),
    )
}

async fn get_vfs_content(Query(query): Query<PathQuery>) -> Response {
    let path = match query.path {
        Some(path) if !path.trim().is_empty() => path.trim_matches('/').to_string(),
        _ => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_path",
                "path is required",
            );
        }
    };
    let content = match path.as_str() {
        "facets/execute.md" => "# execute\n\nSimulated execute facet.\n",
        "facets/plan.md" => "# plan\n\nSimulated plan facet.\n",
        "skills/sample-skill.md" => "# sample-skill\n\nSimulated skill instructions.\n",
        "subagents/plan-reviewer.md" => "# plan-reviewer\n\nSimulated subagent.\n",
        "themes/default.json" => "{\n  \"name\": \"default\",\n  \"accent\": \"#c9a227\"\n}\n",
        _ => {
            return error_response(
                StatusCode::NOT_FOUND,
                "unknown_vfs_path",
                "VFS file not found",
            );
        }
    };
    json_response(
        StatusCode::OK,
        &json!({
            "path": path,
            "content": content,
        }),
    )
}

async fn get_local_image(Query(query): Query<PathQuery>) -> Response {
    let path = match query.path {
        Some(path) if !path.trim().is_empty() => path,
        _ => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_path",
                "path is required",
            );
        }
    };
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(_) => {
            return error_response(
                StatusCode::NOT_FOUND,
                "image_not_found",
                format!("no image at {path}"),
            );
        }
    };
    let media_type = match Path::new(&path)
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_lowercase())
        .as_deref()
    {
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        _ => "application/octet-stream",
    };
    json_response(
        StatusCode::OK,
        &json!({
            "media_type": media_type,
            "data": base64_encode(&bytes),
        }),
    )
}

async fn post_local_shell(
    State(shared): State<Arc<SimShared>>,
    Json(body): Json<Value>,
) -> Response {
    let command = match body
        .get("command")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
    {
        Some(command) if !command.trim().is_empty() => command,
        _ => {
            return error_response(
                StatusCode::UNPROCESSABLE_ENTITY,
                "invalid_request",
                "command is required",
            );
        }
    };
    let shared_with_agent = body
        .get("shared_with_agent")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let output = match tokio::time::timeout(
        Duration::from_secs(10),
        tokio::process::Command::new("sh")
            .arg("-c")
            .arg(&command)
            .output(),
    )
    .await
    {
        Ok(Ok(output)) => {
            let exit_code = output.status.code().unwrap_or(-1);
            let stdout = tail_truncate(&String::from_utf8_lossy(&output.stdout), 4096);
            let stderr = tail_truncate(&String::from_utf8_lossy(&output.stderr), 4096);
            (Some(exit_code), stdout, stderr)
        }
        Ok(Err(err)) => (Some(127), String::new(), err.to_string()),
        Err(_) => (
            Some(124),
            String::new(),
            "command timed out after 10 seconds".to_string(),
        ),
    };

    if shared_with_agent {
        let (exit_code, stdout, stderr) = &output;
        let mut st = shared.state();
        let first_idx = push_history_item_locked(
            &mut st,
            PublicHistoryBodyV1::LocalCommand(PublicLocalCommandBodyV1 {
                command: command.clone(),
                exit_code: *exit_code,
                stdout: bounded_text(stdout),
                stderr: bounded_text(stderr),
                unknown_fields: BTreeMap::new(),
            }),
            None,
        );
        emit_sync_locked(
            &mut st,
            &shared.live_tx,
            json_record(&SyncRecordKindV1::HistoryAppended(
                HistoryAppendedSyncRecord {
                    count: 1,
                    first_raw_index: first_idx,
                    unknown_fields: BTreeMap::new(),
                },
            )),
        );
    }

    json_response(
        StatusCode::OK,
        &json!({
            "command": command,
            "stdout": output.1,
            "stderr": output.2,
            "exit_code": output.0,
            "shared_with_agent": shared_with_agent,
        }),
    )
}

async fn post_mcp_action(
    State(shared): State<Arc<SimShared>>,
    AxumPath((server_name, action)): AxumPath<(String, String)>,
) -> Response {
    let mut st = shared.state();
    let transport = "stdio".to_string();
    let event = match action.as_str() {
        "enable" => DaemonEvent::McpServerConnected(McpServerConnectedDaemonEvent {
            resource_count: 0,
            server_name: server_name.clone(),
            tool_count: 0,
            transport: transport.clone(),
            unknown_fields: BTreeMap::new(),
        }),
        "disable" => DaemonEvent::McpServerDisabled(McpServerDisabledDaemonEvent {
            reason: "operator".to_string(),
            server_name: server_name.clone(),
            transport: transport.clone(),
            unknown_fields: BTreeMap::new(),
        }),
        "disconnect" => DaemonEvent::McpServerDisconnected(McpServerDisconnectedDaemonEvent {
            reason: "operator".to_string(),
            server_name: server_name.clone(),
            transport: transport.clone(),
            unknown_fields: BTreeMap::new(),
        }),
        "reconnect" => DaemonEvent::McpServerReconnecting(McpServerReconnectingDaemonEvent {
            attempt: 1,
            next_retry_in_ms: 0,
            server_name: server_name.clone(),
            transport: transport.clone(),
            unknown_fields: BTreeMap::new(),
        }),
        _ => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "unknown_mcp_action",
                format!("unknown MCP action {action}"),
            );
        }
    };
    let state_label = match action.as_str() {
        "enable" | "reconnect" => "connected",
        "disable" => "disabled",
        "disconnect" => "disconnected",
        _ => "unknown",
    };
    if let Some(entry) = st
        .mcp_servers
        .iter_mut()
        .find(|entry| entry.server_name == server_name)
    {
        entry.status = json!({"state": state_label});
    } else {
        st.mcp_servers.push(McpServerStatusEntry {
            server_name: server_name.clone(),
            status: json!({"state": state_label}),
            tool_count: 0,
            unknown_fields: BTreeMap::new(),
        });
    }
    emit_event_locked(&mut st, &shared.live_tx, event);
    json_response(
        StatusCode::OK,
        &json!({
            "server_name": server_name,
            "action": action,
            "status": state_label,
        }),
    )
}

async fn post_mcp_oauth_start(
    State(shared): State<Arc<SimShared>>,
    AxumPath(server_name): AxumPath<String>,
) -> Response {
    let mut st = shared.state();
    st.mcp_oauth_started.insert(server_name.clone());
    json_response(
        StatusCode::OK,
        &json!({
            "authorization_url": format!("https://example.invalid/oauth/authorize?server={server_name}"),
            "redirect_uri": "http://127.0.0.1/oauth/callback",
            "local_callback": true,
        }),
    )
}

async fn post_mcp_oauth_callback(
    State(shared): State<Arc<SimShared>>,
    AxumPath(server_name): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let has_redirect = body
        .get("redirect_url")
        .and_then(Value::as_str)
        .map(|url| !url.is_empty())
        .unwrap_or(false);
    if !has_redirect {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "redirect_url is required",
        );
    }
    let st = shared.state();
    let started = st.mcp_oauth_started.contains(&server_name);
    if !started {
        return error_response(
            StatusCode::NOT_FOUND,
            "oauth_not_started",
            format!("no OAuth flow started for server {server_name}"),
        );
    }
    json_response(
        StatusCode::OK,
        &json!({
            "access_token_available": true,
        }),
    )
}

async fn get_plugins(State(shared): State<Arc<SimShared>>) -> Response {
    let st = shared.state();
    json_response(
        StatusCode::OK,
        &json!({
            "plugins": st.plugins,
            "approval_path_fingerprint": Value::Null,
        }),
    )
}

async fn get_plugin_http(
    State(shared): State<Arc<SimShared>>,
    AxumPath((plugin_name, path)): AxumPath<(String, String)>,
) -> Response {
    let _ = path;
    let st = shared.state();
    let Some(html) = st.plugin_surfaces.get(&plugin_name) else {
        return error_response(
            StatusCode::NOT_FOUND,
            "unknown_plugin",
            format!("no plugin surface for {plugin_name}"),
        );
    };
    Html(html.clone()).into_response()
}

async fn get_lsp_status() -> Response {
    json_response(
        StatusCode::OK,
        &json!({
            "active": [],
            "installed": [],
            "missing": [],
            "failure_history": [],
        }),
    )
}

#[derive(Debug, Default, Deserialize)]
struct ToolsEffectiveQuery {
    facet: Option<String>,
}

async fn get_tools_effective(
    State(shared): State<Arc<SimShared>>,
    Query(query): Query<ToolsEffectiveQuery>,
) -> Response {
    let st = shared.state();
    let facet = query.facet.unwrap_or_else(|| st.active_facet.clone());
    let tool_names = st
        .tools_catalog
        .iter()
        .filter_map(|tool| tool.get("name").and_then(Value::as_str))
        .map(ToOwned::to_owned)
        .collect::<Vec<_>>();
    json_response(
        StatusCode::OK,
        &json!({
            "facet": facet,
            "model": st.active_model,
            "model_selection": Value::Null,
            "plan": {
                "tools": tool_names,
                "exposed": tool_names,
                "deferred": [],
                "catalog_count": st.tools_catalog.len(),
            },
        }),
    )
}

async fn delete_todo(
    State(shared): State<Arc<SimShared>>,
    AxumPath(id): AxumPath<u64>,
) -> Response {
    let mut st = shared.state();
    let before = st.todos.len();
    st.todos.retain(|todo| todo.id != id);
    if st.todos.len() == before {
        return error_response(
            StatusCode::NOT_FOUND,
            "unknown_todo",
            format!("no todo with id {id}"),
        );
    }
    let count = st.todos.len() as u64;
    emit_sync_locked(
        &mut st,
        &shared.live_tx,
        json_record(&SyncRecordKindV1::TodosChanged(TodosChangedSyncRecord {
            count,
            unknown_fields: BTreeMap::new(),
        })),
    );
    json_response(
        StatusCode::OK,
        &json!({
            "deleted_id": id,
            "todos": st.todos,
        }),
    )
}

async fn get_feedback_artifacts() -> Response {
    json_response(StatusCode::OK, &json!({ "entries": [] }))
}

async fn get_feedback_artifact(AxumPath(id): AxumPath<String>) -> Response {
    error_response(
        StatusCode::NOT_FOUND,
        "unknown_artifact",
        format!("no feedback artifact with id {id}"),
    )
}

async fn post_feedback_report(Json(body): Json<Value>) -> Response {
    let attachments = body
        .get("diagnostics")
        .and_then(Value::as_array)
        .map(Vec::len)
        .unwrap_or(0)
        + body
            .get("screenshots")
            .and_then(Value::as_array)
            .map(Vec::len)
            .unwrap_or(0);
    json_response(
        StatusCode::OK,
        &json!({
            "outcome": "submitted",
            "attachments": vec!["simulated".to_string(); attachments],
        }),
    )
}

fn complete_reload_locked(
    state: &mut SimState,
    shared: &SimShared,
    outcome: SimReloadOutcome,
) -> Response {
    let response = outcome.to_response_json(false);
    emit_event_locked(
        state,
        &shared.live_tx,
        DaemonEvent::ReloadCompleted(ReloadCompletedDaemonEvent {
            response: response.clone(),
            unknown_fields: outcome.outer_event_extra_fields,
        }),
    );
    json_response(StatusCode::OK, &response)
}

async fn post_reload(State(shared): State<Arc<SimShared>>) -> Response {
    let behavior = {
        let mut st = shared.state();
        st.reload_count += 1;
        st.reload_behavior.clone()
    };
    match behavior {
        SimReloadBehavior::Immediate => {
            complete_reload_locked(&mut shared.state(), &shared, SimReloadOutcome::default())
        }
        SimReloadBehavior::ImmediateOutcome(outcome) => {
            complete_reload_locked(&mut shared.state(), &shared, outcome)
        }
        SimReloadBehavior::FixtureProvider { path } => {
            let provider = std::fs::read(&path)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                .and_then(|value| {
                    value.get("variables")?.get("provider")?.as_str().map(str::to_owned)
                })
                .filter(|provider| !provider.is_empty());
            let mut st = shared.state();
            let outcome = if let Some(provider) = provider {
                st.fixture_provider = Some(provider);
                SimReloadOutcome::default()
            } else {
                SimReloadOutcome {
                    failed: vec!["fixture_config".to_string()],
                    ..SimReloadOutcome::default()
                }
            };
            complete_reload_locked(&mut st, &shared, outcome)
        }
        SimReloadBehavior::DelayedFixtureProvider { path, delay_ms } => {
            // Read the file at dispatch start so a newer edit during `delay_ms` is NOT
            // accidentally absorbed by the earlier reload!
            let provider = std::fs::read(&path)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                .and_then(|value| {
                    value.get("variables")?.get("provider")?.as_str().map(str::to_owned)
                })
                .filter(|provider| !provider.is_empty());
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            let mut st = shared.state();
            let outcome = if let Some(provider) = provider {
                st.fixture_provider = Some(provider);
                SimReloadOutcome::default()
            } else {
                SimReloadOutcome {
                    failed: vec!["fixture_config".to_string()],
                    ..SimReloadOutcome::default()
                }
            };
            complete_reload_locked(&mut st, &shared, outcome)
        }
        SimReloadBehavior::Queued {
            delay_ms,
            completion,
            queued_extra_fields,
        } => {
            let queued_response = SimReloadOutcome::default().to_response_json(true);
            {
                let mut st = shared.state();
                if delay_ms.is_none() {
                    st.pending_queued_reload = Some(completion.clone());
                }
                emit_event_locked(
                    &mut st,
                    &shared.live_tx,
                    DaemonEvent::ReloadQueued(ReloadQueuedDaemonEvent {
                        unknown_fields: queued_extra_fields,
                    }),
                );
            }
            if let Some(delay) = delay_ms {
                let shared_bg = shared.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(delay)).await;
                    let mut st = shared_bg.state();
                    let response = completion.to_response_json(false);
                    emit_event_locked(
                        &mut st,
                        &shared_bg.live_tx,
                        DaemonEvent::ReloadCompleted(ReloadCompletedDaemonEvent {
                            response,
                            unknown_fields: completion.outer_event_extra_fields,
                        }),
                    );
                });
            }
            json_response(StatusCode::OK, &queued_response)
        }
        SimReloadBehavior::HttpError {
            status,
            code,
            message,
        } => {
            let status_code =
                StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
            json_response(
                status_code,
                &json!({
                    "code": code,
                    "message": message,
                }),
            )
        }
        SimReloadBehavior::RawBody { status, body } => {
            let status_code = StatusCode::from_u16(status).unwrap_or(StatusCode::OK);
            json_response(status_code, &body)
        }
    }
}

async fn post_reset_shell() -> Response {
    json_response(
        StatusCode::OK,
        &json!({
            "status": "reset",
        }),
    )
}

// ============================================================================
// Small utilities
// ============================================================================

fn json_response<T: Serialize + ?Sized>(status: StatusCode, value: &T) -> Response {
    match serde_json::to_value(value) {
        Ok(json) => (status, Json(json)).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({
                "code": "serialization_error",
                "message": err.to_string(),
            })),
        )
            .into_response(),
    }
}

fn job_snapshot_value(job: &SimJob) -> Value {
    json!({
        "handle": job.handle,
        "tool_name": job.tool_name,
        "kind": job.kind,
        "status": job.status,
        "created_at": job.created_at,
        "updated_at": job.updated_at,
        "command_line": job.command_line,
        "output_channels": [
            {"channel":"stdout","available":true,"bytes":job.stdout.len()},
            {"channel":"stderr","available":true,"bytes":job.stderr.len()}
        ],
        "ended_at": matches!(job_status_string(&job.status), "completed" | "cancelled" | "failed").then_some(&job.updated_at),
        "stalled": false,
        "expiring": false,
    })
}

fn job_status_string(status: &Value) -> &str {
    status
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("unknown")
}

fn preview_text(text: &str) -> String {
    let mut out = text.chars().take(120).collect::<String>();
    if text.chars().count() > 120 {
        out.push('…');
    }
    out
}

fn tail_truncate(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }
    let mut start = text.len() - max_bytes;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    text[start..].to_string()
}

fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0];
        let b1 = *chunk.get(1).unwrap_or(&0);
        let b2 = *chunk.get(2).unwrap_or(&0);
        out.push(TABLE[(b0 >> 2) as usize] as char);
        out.push(TABLE[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(b2 & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn sample_plugin_html(name: &str) -> String {
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>{name}</title></head>\
         <body><main><h1>Simulated plugin: {name}</h1>\
         <p>This HTML surface is served by pt-sim.</p></main></body></html>"
    )
}

fn now_rfc3339() -> String {
    rfc3339_from_unix_secs(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs() as i64,
    )
}

fn now_plus_secs(seconds: u64) -> String {
    let base = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    rfc3339_from_unix_secs(base + seconds as i64)
}

fn rfc3339_from_unix_secs(secs: i64) -> String {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = rem / 3600;
    let minute = (rem % 3600) / 60;
    let second = rem % 60;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

fn civil_from_days(days_since_epoch: i64) -> (i64, u32, u32) {
    let z = days_since_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if month <= 2 { y + 1 } else { y }, month, day)
}

// ============================================================================
// Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::StreamExt;

    fn auth_get(
        client: &reqwest::Client,
        handle: &SimDaemonHandle,
        path: &str,
    ) -> reqwest::RequestBuilder {
        client
            .get(format!("{}{path}", handle.base_url()))
            .bearer_auth(handle.token())
    }

    fn auth_post(
        client: &reqwest::Client,
        handle: &SimDaemonHandle,
        path: &str,
    ) -> reqwest::RequestBuilder {
        client
            .post(format!("{}{path}", handle.base_url()))
            .bearer_auth(handle.token())
    }

    #[tokio::test]
    async fn sim_fixture_reload_preserves_provider_on_invalid_config() {
        struct FixtureDir(PathBuf);
        impl Drop for FixtureDir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }

        let root = FixtureDir(std::env::temp_dir().join(format!("pt-sim-reload-{}", Uuid::new_v4())));
        std::fs::create_dir_all(&root.0).unwrap();
        let path = root.0.join("fixture.json");
        std::fs::write(&path, r#"{"variables":{"provider":"A"}}"#).unwrap();
        let sim = SimDaemon::start(SimConfig::default()).await.unwrap();
        sim.controller().set_reload_behavior(SimReloadBehavior::FixtureProvider {
            path: path.clone(),
        });
        let client = reqwest::Client::new();
        let response: Value = auth_post(&client, &sim, "/reload")
            .send().await.unwrap().json().await.unwrap();
        assert_eq!(response["failed"], json!([]));
        assert_eq!(sim.controller().fixture_provider().as_deref(), Some("A"));
        std::fs::write(&path, b"invalid").unwrap();
        let response: Value = auth_post(&client, &sim, "/reload")
            .send().await.unwrap().json().await.unwrap();
        assert_eq!(response["failed"], json!(["fixture_config"]));
        assert_eq!(sim.controller().fixture_provider().as_deref(), Some("A"));
        std::fs::write(&path, r#"{"variables":{"provider":"B"}}"#).unwrap();
        let response: Value = auth_post(&client, &sim, "/reload")
            .send().await.unwrap().json().await.unwrap();
        assert_eq!(response["failed"], json!([]));
        assert_eq!(sim.controller().fixture_provider().as_deref(), Some("B"));
        assert_eq!(sim.controller().reload_count(), 3);
    }

    async fn read_sse_until<F>(
        response: reqwest::Response,
        mut ready: F,
    ) -> Vec<String>
    where
        F: FnMut(&[String]) -> bool,
    {
        let mut stream = response.bytes_stream();
        let mut buffer = String::new();
        let mut frames = Vec::new();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            if ready(&frames) {
                return frames;
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return frames;
            }
            let next = tokio::time::timeout(remaining, stream.next()).await;
            let Ok(Some(chunk)) = next else {
                return frames;
            };
            let chunk = chunk.expect("chunk");
            buffer.push_str(&String::from_utf8_lossy(&chunk));
            while let Some(index) = buffer.find("\n\n") {
                let raw = buffer[..index].to_string();
                buffer.drain(..index + 2);
                for line in raw.lines() {
                    if let Some(data) = line.strip_prefix("data:") {
                        frames.push(data.trim().to_string());
                    }
                }
                if ready(&frames) {
                    return frames;
                }
            }
        }
    }

    async fn read_sse_count(response: reqwest::Response, count: usize) -> Vec<String> {
        read_sse_until(response, |frames| frames.len() >= count).await
    }

    #[tokio::test]
    async fn bearer_auth_rejects_missing_and_mismatched_tokens() {
        let handle = SimDaemon::start(SimConfig::default())
            .await
            .expect("starts simulator");
        let client = reqwest::Client::new();

        let missing = client
            .get(format!("{}/health", handle.base_url()))
            .send()
            .await
            .expect("request");
        assert_eq!(missing.status(), StatusCode::UNAUTHORIZED);
        let body: Value = missing.json().await.expect("json");
        assert_eq!(body["code"], "unauthorized");
        assert_eq!(body["error"], "unauthorized");

        let wrong = client
            .get(format!("{}/health", handle.base_url()))
            .bearer_auth("wrong-token")
            .send()
            .await
            .expect("request");
        assert_eq!(wrong.status(), StatusCode::UNAUTHORIZED);

        let ok = auth_get(&client, &handle, "/health")
            .send()
            .await
            .expect("request");
        assert_eq!(ok.status(), StatusCode::OK);
        let health: HealthResponse = ok.json().await.expect("health json");
        assert_eq!(health.session_id, handle.session_id());
        assert_eq!(health.port, handle.addr().port());

        let version = auth_get(&client, &handle, "/version")
            .send()
            .await
            .expect("request")
            .json::<VersionResponse>()
            .await
            .expect("version json");
        assert_eq!(version.version, TARGET_POLYTOKEN_VERSION);

        handle.shutdown().await;
    }

    #[tokio::test]
    async fn sync_events_replay_and_cursor_expiry() {
        let handle = SimDaemon::start(SimConfig::default())
            .await
            .expect("starts simulator");
        let client = reqwest::Client::new();
        let controller = handle.controller();

        let sync = auth_get(&client, &handle, "/sync")
            .send()
            .await
            .expect("sync request")
            .json::<Value>()
            .await
            .expect("sync json");
        let decoded = decode_strict::<SessionSyncSnapshotV1>(
            WireStreamKind::HttpResponse,
            &sync.to_string(),
        )
        .expect("strict sync decode");
        assert!(decoded.is_clean(), "diagnostics: {:?}", decoded.diagnostics);
        assert_eq!(decoded.value.version, 1);
        assert!(!decoded.value.daemon_epoch.is_empty());
        assert!(decoded.value.operation_window.is_some());
        let start_cursor = decoded.value.cursor.clone();

        let rev1 = controller.emit_sync_record(SyncRecordKindV1::TitleChanged(
            TitleChangedSyncRecord {
                title: Some("Sim title".to_string()),
                title_applied: Some(true),
                unknown_fields: BTreeMap::new(),
            },
        ));
        let rev2 = controller.emit_sync_record(SyncRecordKindV1::Heartbeat(HeartbeatSyncRecord {
            at: "2026-12-14T10:00:00Z".to_string(),
            unknown_fields: BTreeMap::new(),
        }));
        assert_eq!(rev1, "1");
        assert_eq!(rev2, "2");

        let raw_unknown = controller.emit_raw_sync_record_json(json!({
            "type": "future_quantum_checkpoint_v9",
            "qubit_count": 128
        }));
        assert_eq!(raw_unknown, "3");
        let raw_extra = controller.emit_raw_sync_record_json(json!({
            "revision": "ignored",
            "lineage": "old",
            "emitted_at": "2026-12-14T10:00:00Z",
            "extra_envelope_field": true,
            "record": {
                "type": "heartbeat",
                "at": "2026-12-14T10:00:01Z",
                "extra_record_field": "yes"
            }
        }));
        assert_eq!(raw_extra, "4");

        let response = auth_get(
            &client,
            &handle,
            &format!("/events?after={start_cursor}"),
        )
        .send()
        .await
        .expect("events replay");
        assert_eq!(response.status(), StatusCode::OK);
        let frames = read_sse_count(response, 4).await;
        assert_eq!(frames.len(), 4);

        let decoded_sync = decode_strict::<SyncEventEnvelope>(WireStreamKind::Sync, &frames[0])
            .expect("decodes title record");
        assert!(decoded_sync.is_clean());
        assert_eq!(decoded_sync.value.seq, None);
        assert!(matches!(
            decoded_sync.value.event.record,
            SyncRecordKindV1::TitleChanged(_)
        ));
        let decoded_heartbeat =
            decode_strict::<SyncEventEnvelope>(WireStreamKind::Sync, &frames[1])
                .expect("decodes heartbeat");
        assert!(decoded_heartbeat.is_clean());

        let decoded_unknown = decode_strict::<SyncEventEnvelope>(WireStreamKind::Sync, &frames[2])
            .expect("decodes unknown variant");
        assert_eq!(decoded_unknown.diagnostics.len(), 1);
        assert_eq!(
            decoded_unknown.diagnostics[0].wire_type.as_deref(),
            Some("future_quantum_checkpoint_v9")
        );
        assert!(matches!(
            decoded_unknown.value.event.record,
            SyncRecordKindV1::Unknown(_)
        ));

        let decoded_extra = decode_strict::<SyncEventEnvelope>(WireStreamKind::Sync, &frames[3])
            .expect("decodes extra fields");
        assert_eq!(decoded_extra.diagnostics.len(), 1);
        assert_eq!(
            decoded_extra.diagnostics[0].reason,
            UnknownWireReason::UnhandledFields
        );
        let paths = &decoded_extra.diagnostics[0].unhandled_field_paths;
        assert!(paths.contains(&"event.extra_envelope_field".to_string()));
        assert!(paths.contains(&"event.record.extra_record_field".to_string()));

        controller.expire_cursors_before("3");
        let expired = auth_get(&client, &handle, "/events?after=1")
            .send()
            .await
            .expect("expired cursor");
        assert_eq!(expired.status(), StatusCode::GONE);
        let expired_body: Value = expired.json().await.expect("expired body");
        assert_eq!(expired_body["code"], "cursor_too_old");

        let invalid = auth_get(&client, &handle, "/events?after=not-a-cursor")
            .send()
            .await
            .expect("invalid cursor");
        assert_eq!(invalid.status(), StatusCode::GONE);

        handle.shutdown().await;
    }

    #[tokio::test]
    async fn state_and_live_daemon_events_include_turn_and_cache_variants() {
        let handle = SimDaemon::start(SimConfig::default())
            .await
            .expect("starts simulator");
        let client = reqwest::Client::new();
        let controller = handle.controller();

        let state = auth_get(&client, &handle, "/state")
            .send()
            .await
            .expect("state")
            .json::<Value>()
            .await
            .expect("state json");
        let state_decoded =
            decode_strict::<SessionStateSnapshot>(WireStreamKind::HttpResponse, &state.to_string())
                .expect("decodes state");
        assert!(
            state_decoded.is_clean(),
            "state diagnostics: {:?}",
            state_decoded.diagnostics
        );
        assert_eq!(state_decoded.value.active_facet, "execute");
        assert!(!state_decoded.value.turn_in_flight);

        let daemon_state = auth_get(&client, &handle, "/daemon-state")
            .send()
            .await
            .expect("daemon-state")
            .json::<Value>()
            .await
            .expect("daemon-state json");
        let catalog =
            decode_strict::<DaemonCatalogV1>(WireStreamKind::HttpResponse, &daemon_state.to_string())
                .expect("decodes catalog");
        assert!(catalog.is_clean());
        assert!(!catalog.value.facets.is_empty());
        assert!(!catalog.value.models.is_empty());
        assert!(!catalog.value.tools.is_empty());

        let live = auth_get(&client, &handle, "/events")
            .send()
            .await
            .expect("live stream");
        assert_eq!(live.status(), StatusCode::OK);

        let result = controller.run_scripted_turn(
            ScriptedTurn::default()
                .with_prose_chunks(vec!["Hello ".to_string(), "world".to_string()])
                .with_tool_call(ScriptedToolCall::new(
                    "shell_exec",
                    json!({"command": "echo hi"}),
                    "hi\n",
                ))
                .with_cache_warm_result("deepseek/deepseek-v4-flash", "warmed")
                .with_cache_warming_paused("deepseek/deepseek-v4-flash", "idle"),
        );
        assert_eq!(result.outcome, "completed");

        controller.emit_raw_daemon_event_json(json!({
            "type": "future_telemetry_ping_v2",
            "latency_ns": 9900
        }));
        controller.emit_raw_daemon_event_json(json!({
            "type": "heartbeat",
            "timestamp": "2026-12-14T10:00:00Z",
            "extra_event_field": 1
        }));

        let frames = read_sse_until(live, |frames| {
            let has_turn_outcome = frames.iter().any(|f| f.contains("\"turn_outcome_v1\""));
            let has_cache = frames.iter().any(|f| f.contains("\"cache_warm_result_v1\""));
            let has_paused = frames.iter().any(|f| f.contains("\"cache_warming_paused_v1\""));
            let has_unknown = frames.iter().any(|f| f.contains("future_telemetry_ping_v2"));
            let has_extra = frames.iter().any(|f| f.contains("extra_event_field"));
            has_turn_outcome && has_cache && has_paused && has_unknown && has_extra
        })
        .await;

        let mut saw_turn_outcome = false;
        let mut saw_cache = false;
        let mut saw_paused = false;
        let mut saw_unknown = false;
        let mut saw_extra = false;
        for frame in &frames {
            let decoded =
                decode_strict::<DaemonEventEnvelope>(WireStreamKind::DaemonEvent, frame)
                    .expect("strict daemon event decode");
            match &decoded.value.event {
                DaemonEvent::TurnOutcomeV1(event) => {
                    assert_eq!(event.outcome, "completed");
                    assert_eq!(event.prompt_id, result.prompt_id);
                    saw_turn_outcome = true;
                }
                DaemonEvent::CacheWarmResultV1(event) => {
                    assert_eq!(event.outcome, "warmed");
                    saw_cache = true;
                }
                DaemonEvent::CacheWarmingPausedV1(event) => {
                    assert_eq!(event.reason, "idle");
                    saw_paused = true;
                }
                DaemonEvent::Unknown(_) => {
                    assert_eq!(
                        decoded.diagnostics[0].wire_type.as_deref(),
                        Some("future_telemetry_ping_v2")
                    );
                    saw_unknown = true;
                }
                DaemonEvent::Heartbeat(_) if !decoded.diagnostics.is_empty() => {
                    assert_eq!(
                        decoded.diagnostics[0].reason,
                        UnknownWireReason::UnhandledFields
                    );
                    assert!(decoded.diagnostics[0]
                        .unhandled_field_paths
                        .contains(&"event.extra_event_field".to_string()));
                    saw_extra = true;
                }
                _ => {}
            }
        }
        assert!(saw_turn_outcome);
        assert!(saw_cache);
        assert!(saw_paused);
        assert!(saw_unknown);
        assert!(saw_extra);

        let history_page = auth_get(&client, &handle, "/history?checkpoint=fresh&limit=100")
            .send()
            .await
            .expect("history")
            .json::<Value>()
            .await
            .expect("history json");
        let history_decoded = decode_strict::<PublicHistoryPageV1>(
            WireStreamKind::History,
            &history_page.to_string(),
        )
        .expect("history decode");
        assert!(history_decoded.is_clean());
        assert!(history_decoded
            .value
            .items
            .iter()
            .any(|item| matches!(item.body, PublicHistoryBodyV1::TurnOutcomeV1(_))));

        handle.shutdown().await;
    }

    #[tokio::test]
    async fn correlated_prompt_deduplicates_and_reports_conflicts_and_expiry() {
        let handle = SimDaemon::start(SimConfig::default())
            .await
            .expect("starts simulator");
        let client = reqwest::Client::new();
        let controller = handle.controller();

        let sync: SessionSyncSnapshotV1 = auth_get(&client, &handle, "/sync")
            .send()
            .await
            .expect("sync")
            .json()
            .await
            .expect("sync json");
        let window = sync.operation_window.expect("operation window");
        let operation = Uuid::new_v4().to_string();
        let request = json!({
            "content": "hello",
            "operation_context": {
                "daemon_epoch": sync.daemon_epoch,
                "window": window.token,
                "operation": operation,
            }
        });

        let first = auth_post(&client, &handle, "/prompt")
            .json(&request)
            .send()
            .await
            .expect("prompt");
        assert_eq!(first.status(), StatusCode::ACCEPTED);
        let first_body: Value = first.json().await.expect("body");
        assert!(first_body["prompt_id"].is_string());
        assert_eq!(
            first_body["operation_result"]["operation"],
            Value::String(operation.clone())
        );

        let retry = auth_post(&client, &handle, "/prompt")
            .json(&request)
            .send()
            .await
            .expect("retry");
        assert_eq!(retry.status(), StatusCode::ACCEPTED);
        let retry_body: Value = retry.json().await.expect("retry body");
        assert_eq!(retry_body, first_body);

        let mut conflict_request = request.clone();
        conflict_request["content"] = json!("different payload");
        let conflict = auth_post(&client, &handle, "/prompt")
            .json(&conflict_request)
            .send()
            .await
            .expect("conflict");
        assert_eq!(conflict.status(), StatusCode::CONFLICT);
        let conflict_body: Value = conflict.json().await.expect("conflict body");
        assert_eq!(conflict_body["code"], "operation_payload_conflict");

        let wrong_epoch = auth_post(&client, &handle, "/prompt")
            .json(&json!({
                "content": "epoch test",
                "operation_context": {
                    "daemon_epoch": "not-the-epoch",
                    "window": window.token,
                    "operation": Uuid::new_v4().to_string(),
                }
            }))
            .send()
            .await
            .expect("epoch mismatch");
        assert_eq!(wrong_epoch.status(), StatusCode::CONFLICT);
        let wrong_epoch_body: Value = wrong_epoch.json().await.expect("epoch body");
        assert_eq!(wrong_epoch_body["code"], "epoch_mismatch");

        controller.expire_operation_window();
        let expired = auth_post(&client, &handle, "/prompt")
            .json(&json!({
                "content": "expired test",
                "operation_context": {
                    "daemon_epoch": sync.daemon_epoch,
                    "window": window.token,
                    "operation": Uuid::new_v4().to_string(),
                }
            }))
            .send()
            .await
            .expect("expired");
        assert_eq!(expired.status(), StatusCode::GONE);
        let expired_body: Value = expired.json().await.expect("expired body");
        assert_eq!(expired_body["code"], "operation_expired");

        let new_window = controller.rotate_operation_window();
        let old_window = auth_post(&client, &handle, "/prompt")
            .json(&json!({
                "content": "rotated test",
                "operation_context": {
                    "daemon_epoch": controller.daemon_epoch(),
                    "window": new_window.token,
                    "operation": Uuid::new_v4().to_string(),
                }
            }))
            .send()
            .await
            .expect("new window");
        assert_eq!(old_window.status(), StatusCode::ACCEPTED);

        let new_epoch = controller.rotate_daemon_epoch();
        assert_ne!(new_epoch, sync.daemon_epoch);
        let sync_after: SessionSyncSnapshotV1 = auth_get(&client, &handle, "/sync")
            .send()
            .await
            .expect("sync after")
            .json()
            .await
            .expect("sync after json");
        assert_eq!(sync_after.daemon_epoch, new_epoch);

        handle.shutdown().await;
    }

    #[tokio::test]
    async fn interrogatives_register_and_resolve_and_missing_returns_404() {
        let handle = SimDaemon::start(SimConfig::default())
            .await
            .expect("starts simulator");
        let client = reqwest::Client::new();
        let controller = handle.controller();

        let ask_id = controller.register_interrogative(
            ScriptedInterrogative::ask_user_question("Which architecture?")
                .with_id("ask-1"),
        );
        assert_eq!(ask_id, "ask-1");

        let plan_id = controller.register_interrogative(
            ScriptedInterrogative::plan_handoff("plans/001.md", "Plan 1").with_id("plan-1"),
        );
        assert_eq!(plan_id, "plan-1");
        let permission_id = controller.register_interrogative(
            ScriptedInterrogative::permission_with_classifier_unsure("Run shell?")
                .with_id("perm-1"),
        );
        assert_eq!(permission_id, "perm-1");
        let goal_id = controller.register_interrogative(
            ScriptedInterrogative::goal_proposal("Goal", "Ship the simulator").with_id("goal-1"),
        );
        assert_eq!(goal_id, "goal-1");
        let clarification_id = controller.register_interrogative(
            ScriptedInterrogative::clarification("Clarify?").with_id("clarify-1"),
        );
        assert_eq!(clarification_id, "clarify-1");
        let confirmation_id = controller.register_interrogative(
            ScriptedInterrogative::confirmation("Proceed?").with_id("confirm-1"),
        );
        assert_eq!(confirmation_id, "confirm-1");
        let capability_id = controller.register_interrogative(
            ScriptedInterrogative::capability("Allow network?").with_id("cap-1"),
        );
        assert_eq!(capability_id, "cap-1");

        let mut decoded_permission = false;
        for raw in controller.emitted_events() {
            if raw.to_string().contains("permission_classifier_unsure_report") {
                let decoded = decode_strict::<DaemonEventEnvelope>(
                    WireStreamKind::DaemonEvent,
                    &raw.to_string(),
                )
                .expect("decode permission event");
                assert!(decoded.is_clean());
                if let DaemonEvent::Interrogative(event) = decoded.value.event {
                    let report = event
                        .permission_classifier_unsure_report
                        .expect("classifier unsure report");
                    assert_eq!(report.risk_level, "medium");
                    decoded_permission = true;
                }
            }
        }
        assert!(decoded_permission);

        let sync: SessionSyncSnapshotV1 = auth_get(&client, &handle, "/sync")
            .send()
            .await
            .expect("sync")
            .json()
            .await
            .expect("sync json");
        assert_eq!(sync.interrogatives.len(), 7);
        assert!(sync
            .interrogatives
            .iter()
            .any(|interrogative| interrogative.interrogative_id == "ask-1"));

        let state: SessionStateSnapshot = auth_get(&client, &handle, "/state")
            .send()
            .await
            .expect("state")
            .json()
            .await
            .expect("state json");
        assert_eq!(state.pending_interrogatives.len(), 7);

        let respond = auth_post(&client, &handle, "/interrogative/ask-1/respond")
            .json(&json!({
                "kind": "ask_user_question_answers",
                "answers": [{
                    "question_id": "q1",
                    "selected_option_ids": ["opt_a"]
                }]
            }))
            .send()
            .await
            .expect("respond");
        assert_eq!(respond.status(), StatusCode::OK);
        assert!(controller.last_interrogative_response().is_some());

        let missing = auth_post(&client, &handle, "/interrogative/ask-1/respond")
            .json(&json!({"kind": "cancel"}))
            .send()
            .await
            .expect("missing");
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);

        let sync_after: SessionSyncSnapshotV1 = auth_get(&client, &handle, "/sync")
            .send()
            .await
            .expect("sync after")
            .json()
            .await
            .expect("sync after json");
        assert_eq!(sync_after.interrogatives.len(), 6);
        assert!(!sync_after
            .interrogatives
            .iter()
            .any(|interrogative| interrogative.interrogative_id == "ask-1"));

        let has_resolved_record = controller.sync_records().iter().any(|envelope| {
            let inner = envelope.get("event").unwrap_or(envelope);
            inner
                .get("record")
                .and_then(|r| r.get("type"))
                .and_then(Value::as_str)
                == Some("interrogative_resolved")
                && inner
                    .get("record")
                    .and_then(|r| r.get("interrogative_id"))
                    .and_then(Value::as_str)
                    == Some("ask-1")
        });
        assert!(has_resolved_record);

        handle.shutdown().await;
    }

    #[tokio::test]
    async fn scripted_turn_superseded_and_zero_prose_and_rewind_and_plugin_route() {
        let handle = SimDaemon::start(SimConfig::default())
            .await
            .expect("starts simulator");
        let client = reqwest::Client::new();
        let controller = handle.controller();

        let superseded = controller.run_scripted_turn(
            ScriptedTurn::default()
                .with_prose("Partial answer")
                .with_superseded_by("newer-prompt"),
        );
        assert_eq!(superseded.outcome, "superseded");

        let zero = controller.run_scripted_turn(ScriptedTurn::default());
        assert_eq!(zero.outcome, "completed");

        let mut saw_superseded_by = false;
        let mut saw_zero_prose_outcome = false;
        for raw in controller.emitted_events() {
            let decoded = decode_strict::<DaemonEventEnvelope>(
                WireStreamKind::DaemonEvent,
                &raw.to_string(),
            )
            .expect("decode event");
            if let DaemonEvent::TurnOutcomeV1(event) = decoded.value.event {
                if event.prompt_id == superseded.prompt_id {
                    assert_eq!(event.superseded_by.as_deref(), Some("newer-prompt"));
                    saw_superseded_by = true;
                }
                if event.prompt_id == zero.prompt_id {
                    assert_eq!(event.outcome, "completed");
                    saw_zero_prose_outcome = true;
                }
            }
        }
        assert!(saw_superseded_by);
        assert!(saw_zero_prose_outcome);

        let rewind = auth_post(&client, &handle, "/rewind")
            .json(&json!({
                "domains": ["conversation"],
                "to_message_index": 1,
                "reask_question": {"call_id": "ask-call-1"}
            }))
            .send()
            .await
            .expect("rewind");
        assert_eq!(rewind.status(), StatusCode::ACCEPTED);
        let rewind_body: Value = rewind.json().await.expect("rewind json");
        assert_eq!(rewind_body["rewound_to"], 1);
        assert_eq!(rewind_body["reask_submitted_call_id"], "ask-call-1");
        assert!(controller.last_rewind().is_some());

        controller.register_plugin_with_html("demo", "<html><body>Demo surface</body></html>");
        let plugins: Value = auth_get(&client, &handle, "/plugins")
            .send()
            .await
            .expect("plugins")
            .json()
            .await
            .expect("plugins json");
        assert_eq!(plugins["plugins"][0]["name"], "demo");

        let surface = auth_get(&client, &handle, "/plugins/demo/http/index.html")
            .send()
            .await
            .expect("plugin surface");
        assert_eq!(surface.status(), StatusCode::OK);
        let html = surface.text().await.expect("html");
        assert!(html.contains("Demo surface"));

        let unknown_plugin = auth_get(&client, &handle, "/plugins/missing/http/index.html")
            .send()
            .await
            .expect("unknown plugin");
        assert_eq!(unknown_plugin.status(), StatusCode::NOT_FOUND);

        handle.shutdown().await;
    }

    #[tokio::test]
    async fn write_session_files_creates_0600_credential_and_discoverable_record() {
        let session_id = "0s1m00-case";
        assert!(
            is_valid_v0_10_4_session_id(session_id),
            "test session_id `{session_id}` must match v0.10.4 OpenAPI SessionId pattern"
        );
        let handle = SimDaemon::start(SimConfig::default().with_session_id(session_id))
            .await
            .expect("starts simulator");
        let root = std::env::temp_dir().join(format!("pt-sim-test-{}", Uuid::new_v4().simple()));
        std::fs::create_dir_all(&root).expect("temp root");

        let session_dir = handle
            .write_session_files(&root)
            .expect("writes session files");
        assert_eq!(session_dir, root.join("0s1m00-case"));
        assert!(session_dir.join("session.json").exists());

        let credential_path = session_dir.join("credential.json");
        let credential: Value =
            serde_json::from_str(&std::fs::read_to_string(&credential_path).expect("credential"))
                .expect("credential json");
        assert_eq!(credential["version"], 1);
        assert_eq!(credential["kind"], "polytoken-daemon-credential");
        assert_eq!(credential["token"], handle.token());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&credential_path)
                .expect("metadata")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }

        let record: Value = serde_json::from_str(
            &std::fs::read_to_string(session_dir.join("record.json")).expect("record"),
        )
        .expect("record json");
        assert_eq!(record["session_id"], "0s1m00-case");
        assert_eq!(record["port"], handle.addr().port());
        assert_eq!(
            record["credential_file_path"],
            credential_path.to_string_lossy().as_ref()
        );

        let session: Value = serde_json::from_str(
            &std::fs::read_to_string(session_dir.join("session.json")).expect("session"),
        )
        .expect("session json");
        assert_eq!(session["session_id"], "0s1m00-case");
        assert_eq!(session["version"], 2);

        let _ = std::fs::remove_dir_all(&root);
        handle.shutdown().await;
    }

    #[tokio::test]
    async fn unchanged_model_and_effective_effort_conflict_without_history() {
        let handle = SimDaemon::start(SimConfig::new().with_model("neon(high)"))
            .await
            .unwrap();
        let client = reqwest::Client::new();
        for body in [
            json!({"model": "neon", "reasoning_effort": "high"}),
            json!({"model": "neon"}),
        ] {
            let response = auth_post(&client, &handle, "/model")
                .json(&body)
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::CONFLICT);
            assert_eq!(response.json::<Value>().await.unwrap()["code"], "no_change");
        }
        assert!(handle.shared.state().history.is_empty());
        handle.shutdown().await;
    }

    #[tokio::test]
    async fn client_context_preserves_omitted_fields() {
        let handle = SimDaemon::start(SimConfig::default()).await.unwrap();
        let client = reqwest::Client::new();
        let post = |body: Value| auth_post(&client, &handle, "/client-context").json(&body);
        post(json!({"orchestrators": ["zellij", "tmux", "tmux"]}))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
        let response = post(json!({"harness_type": "polytome"}))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(
            response,
            json!({"harness_type": "polytome", "orchestrators": ["tmux", "zellij"]})
        );
    }

    #[tokio::test]
    async fn control_routes_and_resource_endpoints_respond() {
        let handle = SimDaemon::start(SimConfig::default())
            .await
            .expect("starts simulator");
        let client = reqwest::Client::new();
        let controller = handle.controller();

        assert_eq!(
            auth_post(&client, &handle, "/facet")
                .json(&json!({"facet": "plan"}))
                .send()
                .await
                .expect("facet")
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            auth_post(&client, &handle, "/model")
                .json(&json!({"model": "other/model", "reasoning_effort": "high"}))
                .send()
                .await
                .expect("model")
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            auth_post(&client, &handle, "/permission-monitor")
                .json(&json!({"mode": "bypass"}))
                .send()
                .await
                .expect("monitor")
                .status(),
            StatusCode::OK
        );
        let title: Value = auth_post(&client, &handle, "/title")
            .json(&json!({"title": "Renamed"}))
            .send()
            .await
            .expect("title")
            .json()
            .await
            .expect("title json");
        assert_eq!(title["title"], "Renamed");
        let star: Value = auth_post(&client, &handle, "/session/star")
            .send()
            .await
            .expect("star")
            .json()
            .await
            .expect("star json");
        assert_eq!(star["starred"], true);

        assert_eq!(
            auth_post(&client, &handle, "/goal")
                .json(&json!({"summary": "Finish tests"}))
                .send()
                .await
                .expect("goal")
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            auth_post(&client, &handle, "/goal/pause")
                .send()
                .await
                .expect("pause")
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            auth_post(&client, &handle, "/goal/resume")
                .send()
                .await
                .expect("resume")
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            auth_post(&client, &handle, "/goal/clear")
                .send()
                .await
                .expect("clear goal")
                .status(),
            StatusCode::NO_CONTENT
        );

        assert_eq!(
            auth_post(&client, &handle, "/compact")
                .send()
                .await
                .expect("compact")
                .status(),
            StatusCode::ACCEPTED
        );
        assert_eq!(
            auth_post(&client, &handle, "/clear")
                .send()
                .await
                .expect("clear")
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            auth_post(&client, &handle, "/notification-autodrain")
                .json(&json!({"enabled": true}))
                .send()
                .await
                .expect("autodrain")
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            auth_get(&client, &handle, "/notification-autodrain")
                .send()
                .await
                .expect("autodrain get")
                .json::<Value>()
                .await
                .expect("json")["enabled"],
            true
        );

        controller.add_todo(1, "First", "Do a thing", "pending");
        let delete_todo = client
            .delete(format!("{}/todos/1", handle.base_url()))
            .bearer_auth(handle.token())
            .send()
            .await
            .expect("delete todo");
        assert_eq!(delete_todo.status(), StatusCode::OK);

        let job = controller.add_job("job-1", "shell", "completed", "hello output");
        assert_eq!(job.to_json()["handle"], "job-1");
        let jobs = auth_get(&client, &handle, "/jobs")
            .send()
            .await
            .expect("jobs")
            .json::<Value>()
            .await
            .expect("jobs json");
        assert_eq!(jobs.as_array().map(Vec::len), Some(1));
        let output: Value = auth_get(&client, &handle, "/job/job-1/output")
            .send()
            .await
            .expect("job output")
            .json()
            .await
            .expect("job output json");
        assert_eq!(output["content"], "hello output");
        let result: Value = auth_get(&client, &handle, "/job/job-1/result")
            .send()
            .await
            .expect("job result")
            .json()
            .await
            .expect("job result json");
        assert_eq!(result["is_error"], false);
        assert_eq!(
            auth_post(&client, &handle, "/job/job-1/cancel")
                .send()
                .await
                .expect("cancel job")
                .status(),
            StatusCode::OK
        );

        controller.set_subagent_history("sub-1", vec![json!({"type": "assistant", "prompt_id": Uuid::new_v4(), "blocks":[{"type":"text","text":"done"}]})]);
        let subagent_history: Value = auth_get(&client, &handle, "/subagent/sub-1/history")
            .send()
            .await
            .expect("subagent history")
            .json()
            .await
            .expect("subagent json");
        assert_eq!(subagent_history.as_array().map(Vec::len), Some(1));

        let vfs: Value = auth_get(&client, &handle, "/vfs")
            .send()
            .await
            .expect("vfs")
            .json()
            .await
            .expect("vfs json");
        assert!(!vfs["entries"].as_array().expect("entries").is_empty());
        let content: Value = auth_get(&client, &handle, "/vfs/content?path=themes/default.json")
            .send()
            .await
            .expect("vfs content")
            .json()
            .await
            .expect("vfs content json");
        assert!(content["content"].as_str().expect("content").contains("default"));

        let files: Value = auth_get(&client, &handle, "/files")
            .send()
            .await
            .expect("files")
            .json()
            .await
            .expect("files json");
        assert!(files["files"].is_array());

        let shell: Value = auth_post(&client, &handle, "/local-shell")
            .json(&json!({"command": "printf sim-shell", "shared_with_agent": true}))
            .send()
            .await
            .expect("local shell")
            .json()
            .await
            .expect("local shell json");
        assert_eq!(shell["stdout"], "sim-shell");
        assert_eq!(shell["exit_code"], 0);

        assert_eq!(
            auth_post(&client, &handle, "/mcp/demo/enable")
                .send()
                .await
                .expect("mcp enable")
                .status(),
            StatusCode::OK
        );
        let oauth: Value = auth_post(&client, &handle, "/mcp/demo/oauth/start")
            .send()
            .await
            .expect("oauth start")
            .json()
            .await
            .expect("oauth start json");
        assert!(oauth["authorization_url"].is_string());
        assert_eq!(
            auth_post(&client, &handle, "/mcp/demo/oauth/callback")
                .json(&json!({"redirect_url": "http://127.0.0.1/cb?code=1"}))
                .send()
                .await
                .expect("oauth callback")
                .status(),
            StatusCode::OK
        );

        assert_eq!(
            auth_get(&client, &handle, "/lsp/status")
                .send()
                .await
                .expect("lsp")
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            auth_get(&client, &handle, "/tools/effective")
                .send()
                .await
                .expect("tools")
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            auth_get(&client, &handle, "/feedback/artifacts")
                .send()
                .await
                .expect("feedback artifacts")
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            auth_post(&client, &handle, "/feedback/report")
                .json(&json!({"text": "nice", "daemon_log_selected": false}))
                .send()
                .await
                .expect("feedback report")
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            auth_post(&client, &handle, "/reload")
                .send()
                .await
                .expect("reload")
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            auth_post(&client, &handle, "/reset-shell")
                .send()
                .await
                .expect("reset-shell")
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            auth_post(&client, &handle, "/turn/cancel")
                .send()
                .await
                .expect("cancel turn")
                .status(),
            StatusCode::ACCEPTED
        );
        assert_eq!(
            auth_post(&client, &handle, "/turn/background-current-tool")
                .send()
                .await
                .expect("background tool")
                .status(),
            StatusCode::ACCEPTED
        );
        assert_eq!(
            auth_post(&client, &handle, "/terminate")
                .send()
                .await
                .expect("terminate")
                .status(),
            StatusCode::OK
        );

        handle.shutdown().await;
    }

    #[tokio::test]
    async fn queued_scripted_turn_runs_on_prompt_and_history_paginates() {
        let handle = SimDaemon::start(SimConfig::default())
            .await
            .expect("starts simulator");
        let client = reqwest::Client::new();
        let controller = handle.controller();

        controller.enqueue_scripted_turn(
            ScriptedTurn::default()
                .with_prose("Scripted reply")
                .with_interrogative(ScriptedInterrogative::confirmation("Continue?")),
        );

        let accepted = auth_post(&client, &handle, "/prompt")
            .json(&json!({"content": "Start please"}))
            .send()
            .await
            .expect("prompt")
            .json::<PromptAccepted>()
            .await
            .expect("prompt json");
        assert!(accepted.prompt_id.len() > 10);

        let sync: SessionSyncSnapshotV1 = auth_get(&client, &handle, "/sync")
            .send()
            .await
            .expect("sync")
            .json()
            .await
            .expect("sync json");
        assert_eq!(sync.interrogatives.len(), 1);

        handle.controller().set_history_page_item_limit(2);
        let page1: Value = auth_get(&client, &handle, "/history?checkpoint=fresh")
            .send()
            .await
            .expect("page1")
            .json()
            .await
            .expect("page1 json");
        assert_eq!(page1["items"].as_array().map(Vec::len), Some(2));
        assert!(page1["next_page"].is_string());
        let next_page = page1["next_page"].as_str().expect("next_page");
        let page2: Value = auth_get(
            &client,
            &handle,
            &format!("/history?checkpoint={next_page}"),
        )
        .send()
        .await
        .expect("page2")
        .json()
        .await
        .expect("page2 json");
        assert!(!page2["items"].as_array().expect("page2 items").is_empty());

        handle.shutdown().await;
    }

    #[tokio::test]
    async fn scripted_file_tools_emit_write_target_and_diff_preview_live_and_reopened() {
        let write_preview = ScriptedDiffPreview::new("Created generated.md (+2 -0)", "generated.md")
            .with_lines(vec![
                ScriptedDiffPreviewLine::Hunk { old_start: 0, old_len: 0, new_start: 1, new_len: 2 },
                ScriptedDiffPreviewLine::Added("# Workspace A".to_string()),
                ScriptedDiffPreviewLine::Added("Created in workspace a.".to_string()),
            ]);
        let edit_preview = ScriptedDiffPreview::new("Edited notes.md (+1 -1)", "notes.md")
            .with_old_path("notes.md")
            .with_lines(vec![
                ScriptedDiffPreviewLine::Context("# Notes".to_string()),
                ScriptedDiffPreviewLine::Removed("old".to_string()),
                ScriptedDiffPreviewLine::Added("new".to_string()),
            ]);
        let delete_preview = ScriptedDiffPreview::new("Deleted src/obsolete.ts (+0 -1)", "src/obsolete.ts")
            .with_old_path("src/obsolete.ts")
            .with_lines(vec![ScriptedDiffPreviewLine::Removed("export const obsolete = true;".to_string())]);

        let turn = ScriptedTurn::new()
            .with_prose_chunks(vec!["Updating files in workspace a.\n".to_string()])
            .with_tool_calls(vec![
                ScriptedToolCall::pushd(".workspaces/a", "Changed directory to /tmp/repo/.workspaces/a").with_id("call-pushd"),
                ScriptedToolCall::file_write("generated.md", "# Workspace A\n", "/tmp/repo/.workspaces/a/generated.md", write_preview.clone()).with_id("call-write"),
                ScriptedToolCall::file_edit("notes.md", "old", "new", "/tmp/repo/.workspaces/a/notes.md", edit_preview.clone()).with_id("call-edit"),
                ScriptedToolCall::file_delete("src/obsolete.ts", "/tmp/repo/src/obsolete.ts", delete_preview.clone()).with_id("call-delete"),
            ])
            .with_final_prose("Finished writing, editing, and deleting files.");

        let handle = SimDaemon::start(SimConfig::new().with_project_path("/tmp/repo")).await.expect("start");
        handle.controller().enqueue_scripted_turn(turn.clone());

        let client = reqwest::Client::new();
        let sse_resp = auth_get(&client, &handle, "/events").send().await.expect("sse");
        let _ = auth_post(&client, &handle, "/prompt").json(&json!({"content": "Run"})).send().await.expect("prompt");

        let frames = read_sse_until(sse_resp, |items| items.iter().any(|i| i.contains("\"turn_outcome_v1\""))).await;
        let mut live: BTreeMap<String, ToolResultDaemonEvent> = BTreeMap::new();
        for frame in &frames {
            let decoded = decode_strict::<DaemonEventEnvelope>(WireStreamKind::DaemonEvent, frame).expect("decode");
            assert!(decoded.is_clean(), "wire diagnostics: {:?}", decoded.diagnostics);
            if let DaemonEvent::ToolResult(tr) = decoded.value.event {
                live.insert(tr.call_id.clone(), tr);
            }
        }
        assert_eq!(live.len(), 4);
        assert_eq!(live["call-pushd"].write_target, None);
        assert_eq!(live["call-write"].write_target.as_deref(), Some("/tmp/repo/.workspaces/a/generated.md"));
        assert_eq!(live["call-write"].content_full, Some(json!({ "diff_preview": write_preview })));
        assert_eq!(live["call-edit"].write_target.as_deref(), Some("/tmp/repo/.workspaces/a/notes.md"));
        assert_eq!(live["call-edit"].content_full, Some(json!({ "diff_preview": edit_preview })));
        assert_eq!(live["call-delete"].write_target.as_deref(), Some("/tmp/repo/src/obsolete.ts"));
        assert_eq!(live["call-delete"].content_full, Some(json!({ "diff_preview": delete_preview })));

        let state: Value = auth_get(&client, &handle, "/state").send().await.unwrap().json().await.unwrap();
        assert_eq!(state["cwd"], "/tmp/repo/.workspaces/a");

        let pub_page: Value = auth_get(&client, &handle, "/history?checkpoint=fresh&limit=50").send().await.unwrap().json().await.unwrap();
        let decoded_pub = decode_strict::<PublicHistoryPageV1>(WireStreamKind::History, &pub_page.to_string()).expect("pub");
        assert!(decoded_pub.is_clean());
        let first_asst = decoded_pub.value.items.iter().position(|i| matches!(i.body, PublicHistoryBodyV1::AssistantMessage(_))).unwrap();
        let first_tr = decoded_pub.value.items.iter().position(|i| matches!(i.body, PublicHistoryBodyV1::ToolResult(_))).unwrap();
        assert!(first_asst < first_tr);

        let projected: Value = auth_get(&client, &handle, "/history").send().await.unwrap().json().await.unwrap();
        let tr_by_id: BTreeMap<&str, &Value> = projected["items"].as_array().unwrap().iter()
            .filter(|i| i["type"] == "tool_result")
            .map(|i| (i["call_id"].as_str().unwrap(), i))
            .collect();
        assert_eq!(tr_by_id["call-write"]["write_target"], "/tmp/repo/.workspaces/a/generated.md");
        assert_eq!(tr_by_id["call-edit"]["live_display"], json!({ "diff_preview": edit_preview }));
        assert_eq!(tr_by_id["call-delete"]["write_target"], "/tmp/repo/src/obsolete.ts");
        assert!(tr_by_id["call-pushd"]["write_target"].is_null());
        handle.shutdown().await;

        let seeded = SimDaemon::start(SimConfig::new().with_project_path("/tmp/repo").with_seeded_turn("Run", turn)).await.unwrap();
        let seeded_proj: Value = auth_get(&client, &seeded, "/history").send().await.unwrap().json().await.unwrap();
        assert_eq!(seeded_proj["items"].as_array().unwrap().iter().filter(|i| i["type"] == "tool_result" && i["live_display"]["diff_preview"].is_object()).count(), 3);
        seeded.shutdown().await;
    }

    #[tokio::test]
    async fn projected_history_matches_v0_10_4_content_block_and_snapshot_contract() {
        let preview = ScriptedDiffPreview::new("Created out.txt (+1 -0)", "out.txt")
            .with_lines(vec![ScriptedDiffPreviewLine::Added("hello".to_string())]);
        let turn = ScriptedTurn::new()
            .with_prose_chunks(vec!["Writing out.txt now.\n".to_string()])
            .with_tool_calls(vec![
                ScriptedToolCall::file_write(
                    "out.txt",
                    "hello\n",
                    "/tmp/repo/out.txt",
                    preview.clone(),
                )
                .with_id("call-write-out"),
            ])
            .with_final_prose("Done writing out.txt.");

        let handle = SimDaemon::start(
            SimConfig::new()
                .with_project_path("/tmp/repo")
                .with_seeded_turn("Write out.txt", turn),
        )
        .await
        .expect("start");
        let client = reqwest::Client::new();

        // Validate SessionHistorySnapshot envelope against pt-wire (with explicit limit).
        let snapshot_resp: pt_wire::SessionHistorySnapshot =
            auth_get(&client, &handle, "/history?offset=0&limit=50")
                .send()
                .await
                .expect("history snapshot")
                .json()
                .await
                .expect("decode SessionHistorySnapshot");
        assert!(
            snapshot_resp.unknown_fields.is_empty(),
            "unexpected top-level fields: {:?}",
            snapshot_resp.unknown_fields
        );
        assert_eq!(snapshot_resp.offset, 0);
        assert_eq!(snapshot_resp.limit, 50);
        assert_eq!(
            snapshot_resp.total_projected_items as usize,
            snapshot_resp.items.len()
        );
        // Expected items: user, assistant (text + tool_use), tool_result, assistant (final text), turn_outcome_v1
        assert_eq!(snapshot_resp.items.len(), 5);

        for (expected_idx, item) in snapshot_resp.items.iter().enumerate() {
            assert_eq!(item["projected_index"].as_u64(), Some(expected_idx as u64));
            assert!(item["item_id"].as_str().is_some());
            assert!(item["raw_history_index"].as_u64().is_some());
            assert!(item["prompt_id"].as_str().is_some_and(|s| !s.is_empty()));
        }

        // User item
        let user = &snapshot_resp.items[0];
        assert_eq!(user["type"], "user");
        assert_eq!(user["content"], "Write out.txt");
        assert!(user["emitted_at"].as_str().is_some());

        // Assistant item with v0.10.4 ContentBlock discriminated union (text + tool_use)
        let assistant = &snapshot_resp.items[1];
        assert_eq!(assistant["type"], "assistant");
        let blocks = assistant["blocks"].as_array().expect("assistant blocks");
        assert_eq!(blocks.len(), 2);

        assert_eq!(blocks[0]["type"], "text");
        assert_eq!(blocks[0]["text"], "Writing out.txt now.\n");

        assert_eq!(blocks[1]["type"], "tool_use");
        assert_eq!(blocks[1]["id"], "call-write-out");
        assert_eq!(blocks[1]["name"], "file_write");
        assert_eq!(blocks[1]["input"]["path"], "out.txt");
        assert!(
            blocks[1].get("tool_use").is_none(),
            "tool_use fields must be top-level per v0.10.4 ContentBlock, not nested"
        );

        // Tool result item
        let tr = &snapshot_resp.items[2];
        assert_eq!(tr["type"], "tool_result");
        assert_eq!(tr["call_id"], "call-write-out");
        assert!(tr["content"]["text"].as_str().is_some());
        assert_eq!(tr["is_error"], false);
        assert_eq!(tr["write_target"], "/tmp/repo/out.txt");
        assert_eq!(tr["live_display"], json!({ "diff_preview": preview }));

        // Final assistant prose item
        let final_asst = &snapshot_resp.items[3];
        assert_eq!(final_asst["type"], "assistant");
        let final_blocks = final_asst["blocks"].as_array().expect("final blocks");
        assert_eq!(final_blocks.len(), 1);
        assert_eq!(final_blocks[0]["type"], "text");
        assert_eq!(final_blocks[0]["text"], "Done writing out.txt.");

        // Turn outcome item
        let outcome = &snapshot_resp.items[4];
        assert_eq!(outcome["type"], "turn_outcome_v1");
        assert_eq!(outcome["outcome"], "completed");
        assert!(outcome["ended_at"].as_str().is_some());

        assert!(
            is_valid_v0_10_4_session_id(&snapshot_resp.session_id),
            "default session_id `{}` must match v0.10.4 OpenAPI SessionId pattern",
            snapshot_resp.session_id
        );

        handle.shutdown().await;
    }

    /// Matches the upstream Polytoken v0.10.4 OpenAPI `SessionId` pattern:
    /// `^[0-9abcdefghjkmnpqrstvwxyz]{6}-[a-z][a-z0-9_]*(?:-[a-z][a-z0-9_]*)?$`
    fn is_valid_v0_10_4_session_id(id: &str) -> bool {
        const PREFIX_ALPHABET: &[u8] = b"0123456789abcdefghjkmnpqrstvwxyz";
        let is_slug = |seg: &str| {
            let mut bytes = seg.bytes();
            matches!(bytes.next(), Some(b'a'..=b'z'))
                && bytes.all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'_'))
        };
        let mut parts = id.split('-');
        let Some(prefix) = parts.next() else {
            return false;
        };
        let Some(first) = parts.next() else {
            return false;
        };
        let second = parts.next();
        if parts.next().is_some() {
            return false;
        }
        prefix.len() == 6
            && prefix.bytes().all(|b| PREFIX_ALPHABET.contains(&b))
            && is_slug(first)
            && second.is_none_or(is_slug)
    }

    #[tokio::test]
    async fn default_projected_history_decodes_as_snapshot_with_valid_session_id() {
        let turn = ScriptedTurn::new().with_final_prose("Default history check.");
        let handle = SimDaemon::start(
            SimConfig::new()
                .with_project_path("/tmp/repo")
                .with_seeded_turn("Check default history", turn),
        )
        .await
        .expect("start");
        let client = reqwest::Client::new();

        // Request GET /history with no limit query param and decode into pt_wire::SessionHistorySnapshot.
        let snapshot: pt_wire::SessionHistorySnapshot = auth_get(&client, &handle, "/history")
            .send()
            .await
            .expect("default history snapshot")
            .json()
            .await
            .expect("decode default SessionHistorySnapshot");
        assert!(
            snapshot.unknown_fields.is_empty(),
            "unexpected top-level fields: {:?}",
            snapshot.unknown_fields
        );
        assert!(
            is_valid_v0_10_4_session_id(&snapshot.session_id),
            "default session_id `{}` must match v0.10.4 OpenAPI SessionId pattern",
            snapshot.session_id
        );
        assert_eq!(snapshot.offset, 0);
        assert_eq!(snapshot.limit, snapshot.total_projected_items);
        assert_eq!(snapshot.items.len(), snapshot.total_projected_items as usize);
        assert_eq!(snapshot.items.len(), 3);

        handle.shutdown().await;
    }

    #[tokio::test]
    async fn seeded_turns_reusing_call_id_preserve_per_result_metadata() {
        let preview_first = ScriptedDiffPreview::new("Created first (+1 -0)", "first")
            .with_lines(vec![ScriptedDiffPreviewLine::Added("one".to_string())]);
        let preview_second = ScriptedDiffPreview::new("Created second (+1 -0)", "second")
            .with_lines(vec![ScriptedDiffPreviewLine::Added("two".to_string())]);

        let turn1 = ScriptedTurn::new().with_tool_calls(vec![
            ScriptedToolCall::file_write("first", "one\n", "/first", preview_first.clone())
                .with_id("reused-call-id"),
        ]);
        let turn2 = ScriptedTurn::new().with_tool_calls(vec![
            ScriptedToolCall::file_write("second", "two\n", "/second", preview_second.clone())
                .with_id("reused-call-id"),
        ]);

        let handle = SimDaemon::start(
            SimConfig::new()
                .with_project_path("/tmp/repo")
                .with_seeded_turn("First write", turn1)
                .with_seeded_turn("Second write", turn2),
        )
        .await
        .expect("start");
        let client = reqwest::Client::new();

        let projected: Value = auth_get(&client, &handle, "/history")
            .send()
            .await
            .expect("history")
            .json()
            .await
            .expect("history json");
        let tool_results: Vec<&Value> = projected["items"]
            .as_array()
            .expect("items")
            .iter()
            .filter(|i| i["type"] == "tool_result")
            .collect();
        assert_eq!(tool_results.len(), 2);
        assert_eq!(tool_results[0]["call_id"], "reused-call-id");
        assert_eq!(tool_results[0]["write_target"], "/first");
        assert_eq!(
            tool_results[0]["live_display"],
            json!({ "diff_preview": preview_first })
        );
        assert_eq!(tool_results[1]["call_id"], "reused-call-id");
        assert_eq!(tool_results[1]["write_target"], "/second");
        assert_eq!(
            tool_results[1]["live_display"],
            json!({ "diff_preview": preview_second })
        );

        handle.shutdown().await;
    }

    #[tokio::test]
    async fn files_endpoint_honors_include_ignored_excludes_vcs_and_blocks_symlink_escape() {
        let base = std::env::temp_dir().join(format!("pt-sim-files-{}", Uuid::new_v4()));
        let repo = base.join("repo");
        let outside = base.join("outside");
        std::fs::create_dir_all(repo.join("src")).expect("src");
        std::fs::create_dir_all(repo.join("sub")).expect("sub");
        std::fs::create_dir_all(repo.join("nested")).expect("nested");
        std::fs::create_dir_all(repo.join("dist")).expect("dist");
        std::fs::create_dir_all(repo.join(".git/objects")).expect(".git");
        std::fs::create_dir_all(repo.join(".jj/store")).expect(".jj");
        std::fs::create_dir_all(&outside).expect("outside");

        std::fs::write(repo.join(".gitignore"), "sub/ignored.txt\ndist/\n*.log\n")
            .expect("gitignore");
        std::fs::write(repo.join("nested/.gitignore"), "local.out\n").expect("nested gitignore");
        std::fs::write(repo.join("src/main.rs"), "fn main() {}\n").expect("main.rs");
        std::fs::write(repo.join("sub/ignored.txt"), "ignored\n").expect("ignored.txt");
        std::fs::write(repo.join("nested/local.out"), "nested ignored\n").expect("local.out");
        std::fs::write(repo.join("dist/bundle.js"), "console.log(1);\n").expect("dist");
        std::fs::write(repo.join(".env"), "API_KEY=secret\n").expect(".env");
        std::fs::write(repo.join(".env.local"), "LOCAL_SECRET=1\n").expect(".env.local");
        std::fs::write(repo.join(".git/HEAD"), "ref: refs/heads/main\n").expect(".git/HEAD");
        std::fs::write(repo.join(".jj/store/type"), "git\n").expect(".jj/store");
        std::fs::write(outside.join("leak.txt"), "outside\n").expect("outside file");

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

        let handle = SimDaemon::start(
            SimConfig::new().with_project_path(repo.to_string_lossy().to_string()),
        )
        .await
        .expect("start");
        let client = reqwest::Client::new();

        // 1. Default (include_ignored omitted / false): only tracked non-hidden files.
        let default_res: Value = auth_get(&client, &handle, "/files")
            .send()
            .await
            .expect("default files")
            .json()
            .await
            .expect("default files json");
        let default_files: Vec<String> = default_res["files"]
            .as_array()
            .expect("files array")
            .iter()
            .filter_map(|v| v.as_str().map(String::from))
            .collect();
        assert!(default_files.contains(&"src/main.rs".to_string()));
        assert!(!default_files.contains(&"sub/ignored.txt".to_string()));
        assert!(!default_files.contains(&"nested/local.out".to_string()));
        assert!(!default_files.contains(&"dist/bundle.js".to_string()));
        assert!(!default_files.contains(&".env".to_string()));
        assert!(!default_files.contains(&".env.local".to_string()));
        assert!(!default_files.iter().any(|p| {
            p == ".git" || p.starts_with(".git/") || p == ".jj" || p.starts_with(".jj/")
        }));
        assert!(!default_files
            .iter()
            .any(|p| p.contains("escape") || p.contains("leak") || p.contains("vcs-")));

        // 2. include_ignored=true: includes nested ignored file, nested .gitignore match,
        //    build output, dotfiles, tracked path, but STILL excludes VCS internals and symlinks.
        let ignored_res: Value = auth_get(&client, &handle, "/files?include_ignored=true")
            .send()
            .await
            .expect("ignored files")
            .json()
            .await
            .expect("ignored files json");
        let ignored_files: Vec<String> = ignored_res["files"]
            .as_array()
            .expect("files array")
            .iter()
            .filter_map(|v| v.as_str().map(String::from))
            .collect();
        assert!(ignored_files.contains(&"src/main.rs".to_string()));
        assert!(ignored_files.contains(&"sub/ignored.txt".to_string()));
        assert!(ignored_files.contains(&"nested/local.out".to_string()));
        assert!(ignored_files.contains(&"dist/bundle.js".to_string()));
        assert!(ignored_files.contains(&".env".to_string()));
        assert!(ignored_files.contains(&".env.local".to_string()));
        assert!(!ignored_files.iter().any(|p| {
            p == ".git" || p.starts_with(".git/") || p == ".jj" || p.starts_with(".jj/")
        }));
        assert!(!ignored_files
            .iter()
            .any(|p| p.contains("escape") || p.contains("leak") || p.contains("vcs-")));

        // 3. Direct path=.git / path=.jj requests must be rejected.
        for vcs_path in [".git", ".jj", ".git/objects"] {
            let status = auth_get(
                &client,
                &handle,
                &format!("/files?path={vcs_path}&include_ignored=true"),
            )
            .send()
            .await
            .expect("vcs path request")
            .status();
            assert_eq!(status, StatusCode::BAD_REQUEST, "must reject path={vcs_path}");
        }

        // 4. Bounded result limit is respected.
        let limited_res: Value =
            auth_get(&client, &handle, "/files?include_ignored=true&limit=3")
                .send()
                .await
                .expect("limited files")
                .json()
                .await
                .expect("limited files json");
        assert_eq!(limited_res["files"].as_array().expect("array").len(), 3);

        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn sse_stream_terminates_on_broadcast_lag() {
        let handle = SimDaemon::start(SimConfig::new().with_broadcast_capacity(4))
            .await
            .expect("start sim");
        let client = reqwest::Client::new();

        // Open both sync (/events?after=0) and daemon (/events) SSE streams and
        // stall reading their bodies while overflowing the broadcast channel.
        let mut sync_resp = auth_get(&client, &handle, "/events?after=0")
            .send()
            .await
            .expect("open sync sse");
        assert_eq!(sync_resp.status(), StatusCode::OK);

        let mut daemon_resp = auth_get(&client, &handle, "/events")
            .send()
            .await
            .expect("open daemon sse");
        assert_eq!(daemon_resp.status(), StatusCode::OK);

        // Synchronously emit far more than capacity (4) without yielding so both
        // subscribed receivers deterministically observe BroadcastStreamRecvError::Lagged.
        for idx in 0..32u64 {
            handle.controller().emit_sync_record(SyncRecordKindV1::NotificationCountChanged(
                NotificationCountChangedSyncRecord {
                    count: idx + 1,
                    unknown_fields: BTreeMap::new(),
                },
            ));
            handle.controller().emit_daemon_event(DaemonEvent::SessionStateChanged(
                SessionStateChangedDaemonEvent {
                    domains: vec![format!("domain-{idx}")],
                    source_subagent_handle: None,
                    unknown_fields: BTreeMap::new(),
                },
            ));
        }

        let sync_body = tokio::time::timeout(Duration::from_secs(2), async {
            let mut body = Vec::new();
            while let Some(chunk) = sync_resp.chunk().await.expect("read sync sse chunk") {
                body.extend_from_slice(&chunk);
            }
            String::from_utf8_lossy(&body).into_owned()
        })
        .await
        .expect("sync SSE stream must terminate cleanly on broadcast lag");
        assert!(
            !sync_body.contains("\"count\":32"),
            "sync SSE stream must terminate instead of silently skipping records and continuing; got: {sync_body}"
        );

        let daemon_body = tokio::time::timeout(Duration::from_secs(2), async {
            let mut body = Vec::new();
            while let Some(chunk) = daemon_resp.chunk().await.expect("read daemon sse chunk") {
                body.extend_from_slice(&chunk);
            }
            String::from_utf8_lossy(&body).into_owned()
        })
        .await
        .expect("daemon SSE stream must terminate cleanly on broadcast lag");
        assert!(
            daemon_body.lines().filter(|line| line.starts_with("data:")).count() < 32,
            "daemon SSE stream must terminate on lag instead of delivering post-lag events; got: {daemon_body}"
        );

        handle.shutdown().await;
    }

    #[tokio::test]
    async fn turn_cancel_drains_all_queued_inputs_into_one_combined_prompt() {
        let handle = SimDaemon::start(SimConfig::new()).await.expect("start sim");
        let client = reqwest::Client::new();

        // Start an open running turn.
        let running = handle
            .controller()
            .run_scripted_turn(
                ScriptedTurn::new()
                    .with_user_prompt("first running prompt")
                    .leave_open(),
            );

        // Queue two prompts with attachments while the turn is running.
        let q1: Value = auth_post(&client, &handle, "/prompt")
            .json(&json!({
                "content": "queued line one",
                "images": [
                    { "media_type": "image/png", "data": "iVBORw0KGgoAAAANSUhEUg==" }
                ]
            }))
            .send()
            .await
            .expect("queue 1")
            .json()
            .await
            .expect("queue 1 json");
        let q2: Value = auth_post(&client, &handle, "/prompt")
            .json(&json!({
                "content": "queued line two",
                "images": [
                    { "media_type": "image/webp", "data": "UklGRh4AAABXRUJQVlA4" },
                    { "media_type": "image/jpeg", "data": "/9j/4AAQSkZJRg==" }
                ]
            }))
            .send()
            .await
            .expect("queue 2")
            .json()
            .await
            .expect("queue 2 json");
        let q1_item_id = q1["queued_item"]["id"]
            .as_str()
            .expect("q1 queued_item.id")
            .to_string();
        let q1_admission_id = q1["queued_item"]["admission_prompt_id"]
            .as_str()
            .expect("q1 queued_item.admission_prompt_id")
            .to_string();
        let q2_item_id = q2["queued_item"]["id"]
            .as_str()
            .expect("q2 queued_item.id")
            .to_string();
        let q2_admission_id = q2["queued_item"]["admission_prompt_id"]
            .as_str()
            .expect("q2 queued_item.admission_prompt_id")
            .to_string();
        assert_eq!(q1["prompt_id"].as_str(), Some(q1_admission_id.as_str()));
        assert_eq!(q2["prompt_id"].as_str(), Some(q2_admission_id.as_str()));
        assert_ne!(q1_item_id, q1_admission_id);
        assert_ne!(q2_item_id, q2_admission_id);

        let sync_before: Value = auth_get(&client, &handle, "/sync")
            .send()
            .await
            .expect("sync before")
            .json()
            .await
            .expect("sync before json");
        assert_eq!(sync_before["queue"]["items"].as_array().unwrap().len(), 2);
        assert_eq!(sync_before["queue"]["revision"], "2");

        // Cancel the running turn -> daemon atomically drains both queued items into one combined prompt.
        let cancel_res = auth_post(&client, &handle, "/turn/cancel")
            .json(&json!({
                "generation": running.generation,
                "prompt_id": running.prompt_id,
            }))
            .send()
            .await
            .expect("cancel");
        assert_eq!(cancel_res.status(), StatusCode::ACCEPTED);

        let sync_after: Value = auth_get(&client, &handle, "/sync")
            .send()
            .await
            .expect("sync after")
            .json()
            .await
            .expect("sync after json");
        assert!(
            sync_after["queue"]["items"].as_array().unwrap().is_empty(),
            "queue must be empty after cancel drains pending inputs"
        );
        assert_eq!(sync_after["queue"]["revision"], "3");

        let drained_event = handle
            .controller()
            .emitted_events()
            .into_iter()
            .filter_map(|raw| {
                let decoded = decode_strict::<DaemonEventEnvelope>(
                    WireStreamKind::DaemonEvent,
                    &raw.to_string(),
                )
                .ok()?;
                assert!(decoded.is_clean());
                match decoded.value.event {
                    DaemonEvent::PendingTurnInputDrained(ev) => Some(ev),
                    _ => None,
                }
            })
            .last()
            .expect("PendingTurnInputDrained event emitted");
        assert_eq!(drained_event.item_ids, vec![q1_item_id, q2_item_id]);
        assert_eq!(
            drained_event.admission_prompt_ids,
            vec![q1_admission_id, q2_admission_id]
        );
        assert_eq!(drained_event.content, "queued line one\n\nqueued line two");
        assert_eq!(drained_event.queue_revision, 3);

        let history: Value = auth_get(&client, &handle, "/history?checkpoint=fresh&limit=10")
            .send()
            .await
            .expect("history")
            .json()
            .await
            .expect("history json");
        let items = history["items"].as_array().expect("history items");
        let last_item = items.last().expect("combined user message in history");
        assert_eq!(
            last_item["prompt_id"].as_str(),
            Some(drained_event.final_prompt_id.as_str())
        );
        assert_eq!(
            last_item["body"]["content"]["text"].as_str(),
            Some("queued line one\n\nqueued line two")
        );
        let attachments = last_item["body"]["attachments"]
            .as_array()
            .expect("combined attachments in history");
        assert_eq!(attachments.len(), 3);
        assert_eq!(attachments[0]["media_type"], "image/png");
        assert_eq!(
            attachments[0]["byte_length"],
            "iVBORw0KGgoAAAANSUhEUg==".len() as u64
        );
        assert_eq!(attachments[1]["media_type"], "image/webp");
        assert_eq!(
            attachments[1]["byte_length"],
            "UklGRh4AAABXRUJQVlA4".len() as u64
        );
        assert_eq!(attachments[2]["media_type"], "image/jpeg");
        assert_eq!(attachments[2]["byte_length"], "/9j/4AAQSkZJRg==".len() as u64);

        handle.shutdown().await;
    }

    #[tokio::test]
    async fn history_matches_polytoken_0_10_6_checkpoint_and_projected_semantics() {
        let mut cfg = SimConfig::new().with_history_page_item_limit(2);
        for idx in 1..=3 {
            cfg = cfg.with_seeded_turn(
                format!("prompt {idx}"),
                ScriptedTurn::new().with_prose(format!("answer {idx}")),
            );
        }
        let handle = SimDaemon::start(cfg).await.expect("start sim");
        let client = reqwest::Client::new();

        // 1. checkpoint=fresh ignores offset & limit and returns page 0 with configured item limit.
        let p1_resp = auth_get(&client, &handle, "/history?checkpoint=fresh&offset=99&limit=1")
            .send()
            .await
            .expect("fresh page");
        assert_eq!(p1_resp.status(), StatusCode::OK);
        let p1: PublicHistoryPageV1 = p1_resp.json().await.expect("decode p1");
        assert_eq!(p1.items.len(), 2);
        assert_eq!(p1.items[0].raw_index, 0);
        assert!(p1.truncated);
        let next_token = p1.next_page.clone().expect("signed next_page token");
        assert!(next_token.contains('.'));

        // 2. Bare checkpoint_id and synthetic cp:offset tokens are rejected with 400 invalid_cursor.
        for bad in [
            format!("/history?checkpoint={}", p1.checkpoint_id),
            format!("/history?checkpoint={}:2", p1.checkpoint_id),
            "/history?checkpoint=not-a-valid-token".to_string(),
        ] {
            let resp = auth_get(&client, &handle, &bad).send().await.expect("bad cursor");
            assert_eq!(resp.status(), StatusCode::BAD_REQUEST, "for {bad}");
            let body: Value = resp.json().await.expect("err body");
            assert_eq!(body["code"], "invalid_cursor", "for {bad}");
        }

        // 3. Valid signed next_page token paginates cleanly forward.
        let p2_resp = auth_get(&client, &handle, &format!("/history?checkpoint={next_token}"))
            .send()
            .await
            .expect("page 2");
        assert_eq!(p2_resp.status(), StatusCode::OK);
        let p2: PublicHistoryPageV1 = p2_resp.json().await.expect("decode p2");
        assert_eq!(p2.checkpoint_id, p1.checkpoint_id);
        assert_eq!(p2.items.len(), 2);
        assert_eq!(p2.items[0].raw_index, p1.items[1].raw_index + 1);

        // 4. 8-checkpoint FIFO eviction: 8 more fresh checkpoints evict p1's checkpoint -> 410.
        for _ in 0..8 {
            let resp = auth_get(&client, &handle, "/history?checkpoint=fresh")
                .send()
                .await
                .expect("fresh");
            assert!(resp.status().is_success(), "unexpected prompt status {}", resp.status());
        }
        let evicted_resp = auth_get(&client, &handle, &format!("/history?checkpoint={next_token}"))
            .send()
            .await
            .expect("evicted");
        assert_eq!(evicted_resp.status(), StatusCode::GONE);
        let evicted_body: Value = evicted_resp.json().await.expect("evicted body");
        assert_eq!(evicted_body["code"], "checkpoint_expired");

        // 5. Byte-limit page splitting respects history_page_byte_limit.
        handle.controller().set_history_page_item_limit(200);
        handle.controller().set_history_page_byte_limit(1);
        let byte_resp = auth_get(&client, &handle, "/history?checkpoint=fresh")
            .send()
            .await
            .expect("byte limited");
        assert_eq!(byte_resp.status(), StatusCode::OK);
        let byte_page: PublicHistoryPageV1 = byte_resp.json().await.expect("decode byte page");
        assert_eq!(byte_page.items.len(), 1);
        assert!(byte_page.next_page.is_some());

        // 6. Projected history (no checkpoint) returns 400 on out-of-range offset.
        let proj_bad = auth_get(&client, &handle, "/history?offset=999&limit=5")
            .send()
            .await
            .expect("projected oob");
        assert_eq!(proj_bad.status(), StatusCode::BAD_REQUEST);
        let proj_body: Value = proj_bad.json().await.expect("proj err");
        assert_eq!(proj_body["code"], "invalid_history_window");

        handle.shutdown().await;
    }

    #[tokio::test]
    async fn m22_m23_l1_sim_parity_files_ranking_browse_dequeue_and_utf8_output() {
        let base = std::env::temp_dir().join(format!("pt-sim-m22-{}", Uuid::new_v4()));
        let repo = base.join("repo");
        std::fs::create_dir_all(repo.join("src/foo")).unwrap();
        std::fs::create_dir_all(repo.join("a")).unwrap();
        std::fs::create_dir_all(repo.join(".hg")).unwrap();
        std::fs::create_dir_all(repo.join(".svn")).unwrap();
        std::fs::create_dir_all(repo.join(".sl")).unwrap();
        std::fs::write(repo.join("src/foo.rs"), "// exact").unwrap();
        std::fs::write(repo.join("src/foo_bar.rs"), "// prefix").unwrap();
        std::fs::write(repo.join("src/foo/baz.rs"), "// segment").unwrap();
        std::fs::write(repo.join("a/myfoo.rs"), "// substring").unwrap();
        std::fs::write(repo.join(".hg/dirstate"), "vcs").unwrap();
        std::fs::write(repo.join(".svn/entries"), "vcs").unwrap();
        std::fs::write(repo.join(".sl/store"), "vcs").unwrap();

        let handle = SimDaemon::start(
            SimConfig::new().with_project_path(repo.to_string_lossy().to_string()),
        )
        .await
        .expect("start sim");
        let client = reqwest::Client::new();

        // M22: ranked matching (basename-exact > basename-prefix > segment-prefix > substring)
        let ranked: Value = auth_get(&client, &handle, "/files?query=foo.rs")
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let files: Vec<&str> = ranked["files"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(files, vec!["src/foo.rs", "a/myfoo.rs"]);
        assert_eq!(ranked["building"], json!(false));
        assert_eq!(ranked["truncated"], json!(false));

        let ranked_foo: Value = auth_get(&client, &handle, "/files?query=foo&limit=2")
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let foo_files: Vec<&str> = ranked_foo["files"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(foo_files[0], "src/foo/");
        assert_eq!(ranked_foo["truncated"], json!(true));

        // M22: shallow browse for recognized prefix `./src` returns bare child names; unrecognized `src` returns 400.
        let browse: Value = auth_get(&client, &handle, "/files?path=./src")
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let browse_files: Vec<&str> = browse["files"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(browse_files, vec!["foo.rs", "foo/", "foo_bar.rs"]);

        let bad_path = auth_get(&client, &handle, "/files?path=src")
            .send()
            .await
            .unwrap();
        assert_eq!(bad_path.status(), StatusCode::BAD_REQUEST);

        // M22: VCS metadata dirs excluded even with include_ignored=true and rejected directly.
        let all: Value = auth_get(&client, &handle, "/files?include_ignored=true")
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let all_files: Vec<&str> = all["files"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert!(!all_files.iter().any(|p| {
            p.starts_with(".hg") || p.starts_with(".svn") || p.starts_with(".sl")
        }));
        for vcs in [".hg", ".svn", ".sl"] {
            let resp = auth_get(&client, &handle, &format!("/files?path={vcs}&include_ignored=true"))
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::BAD_REQUEST, "must reject {vcs}");
        }

        // M23: dequeue returns full PendingTurnInputSnapshot (items from queue_full_payloads, no resulting_cursor).
        handle.controller().enqueue_scripted_turn(
            ScriptedTurn::new().with_text("hold").leave_open(),
        );
        let long_one = format!("full payload one {}", "x".repeat(200));
        let long_two = format!("full payload two {}", "y".repeat(200));
        for content in ["trigger active turn", long_one.as_str(), long_two.as_str()] {
            let resp = client
                .post(format!("{}/prompt", handle.base_url()))
                .bearer_auth(handle.token())
                .json(&json!({ "content": content }))
                .send()
                .await
                .unwrap();
            assert!(resp.status().is_success(), "unexpected prompt status {}", resp.status());
        }
        let deq: Value = client
            .delete(format!("{}/turn/input/newest", handle.base_url()))
            .bearer_auth(handle.token())
            .json(&json!({}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(deq.get("resulting_cursor").is_none(), "M23: must not include resulting_cursor");
        assert_eq!(deq["dequeued_item"]["content"], long_two);
        let remaining = deq["items"].as_array().unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0]["content"], long_one);
        assert!(remaining[0].get("id").and_then(Value::as_str).is_some());
        assert!(remaining[0].get("admission_prompt_id").and_then(Value::as_str).is_some());

        // L1: job output slices multi-byte UTF-8 on valid boundaries and rejects mid-char offset or too-small limit.
        handle.controller().add_job("job-utf8", "shell", "completed", "a😀b"); // 'a'(1) + '😀'(4) + 'b'(1) = 6 bytes

        let p1: Value = auth_get(&client, &handle, "/job/job-utf8/output?channel=stdout&offset=0&limit=3")
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(p1["content"], "a");
        assert_eq!(p1["total"], 6);

        let bad_mid = auth_get(&client, &handle, "/job/job-utf8/output?channel=stdout&offset=2&limit=4")
            .send()
            .await
            .unwrap();
        assert_eq!(bad_mid.status(), StatusCode::BAD_REQUEST);

        let bad_tiny = auth_get(&client, &handle, "/job/job-utf8/output?channel=stdout&offset=1&limit=2")
            .send()
            .await
            .unwrap();
        assert_eq!(bad_tiny.status(), StatusCode::BAD_REQUEST);

        let p2: Value = auth_get(&client, &handle, "/job/job-utf8/output?channel=stdout&offset=1&limit=4")
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(p2["content"], "😀");

        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&base);
    }
}

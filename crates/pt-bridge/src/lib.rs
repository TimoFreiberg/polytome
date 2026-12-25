//! Shared Rust <-> SolidJS Typed Bridge Contract (`v1`).
//!
//! Mirrors `artifacts/bridge-contract.ts` and `artifacts/responses.ts` with 100% JSON wire
//! fidelity over both Tauri v2 IPC (`pt_rpc` / `pt_event`) and loopback WebSocket.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub use pt_wire::{
    SlashCommandMeta, ToolMeta, TuiActionMeta, UnknownWireDiagnostic, UnknownWireReason,
    WireStreamKind,
};

pub type SessionKey = String;
pub type HostId = String;

// ============================================================================
// RPC Envelope & Error
// ============================================================================

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RpcError {
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retryable: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw: Option<Value>,
}

/// Discriminated `{ "ok": true, "data": T } | { "ok": false, "error": RpcError }` envelope.
#[derive(Debug, Clone, PartialEq)]
pub enum RpcEnvelopeResult<T> {
    Ok { data: T },
    Err { error: RpcError },
}

impl<T> RpcEnvelopeResult<T> {
    pub fn ok(data: T) -> Self {
        Self::Ok { data }
    }

    pub fn err(error: RpcError) -> Self {
        Self::Err { error }
    }

    pub fn is_ok(&self) -> bool {
        matches!(self, Self::Ok { .. })
    }
}

impl<T: Serialize> Serialize for RpcEnvelopeResult<T> {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        #[derive(Serialize)]
        struct OkWire<'a, T> {
            ok: bool,
            data: &'a T,
        }
        #[derive(Serialize)]
        struct ErrWire<'a> {
            ok: bool,
            error: &'a RpcError,
        }

        match self {
            Self::Ok { data } => OkWire { ok: true, data }.serialize(serializer),
            Self::Err { error } => ErrWire { ok: false, error }.serialize(serializer),
        }
    }
}

impl<'de, T: serde::de::DeserializeOwned> Deserialize<'de> for RpcEnvelopeResult<T> {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let mut obj = Map::<String, Value>::deserialize(deserializer)?;
        let ok = obj
            .get("ok")
            .and_then(Value::as_bool)
            .ok_or_else(|| serde::de::Error::missing_field("ok"))?;
        if ok {
            let data_val = obj.remove("data").unwrap_or(Value::Null);
            let data = serde_json::from_value(data_val).map_err(serde::de::Error::custom)?;
            Ok(Self::Ok { data })
        } else {
            let err_val = obj
                .remove("error")
                .ok_or_else(|| serde::de::Error::missing_field("error"))?;
            let error = serde_json::from_value(err_val).map_err(serde::de::Error::custom)?;
            Ok(Self::Err { error })
        }
    }
}

// ============================================================================
// 1. BOOTSTRAP, FLEET & SIDEBAR SUMMARIES
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AppMode {
    Desktop,
    HeadlessDev,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConfigWatcherStatus {
    pub active: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl ConfigWatcherStatus {
    pub fn disabled() -> Self {
        Self {
            active: false,
            config_path: None,
            error: None,
        }
    }

    pub fn active(config_path: String) -> Self {
        Self {
            active: true,
            config_path: Some(config_path),
            error: None,
        }
    }

    pub fn failed(config_path: Option<String>, error: String) -> Self {
        Self {
            active: false,
            config_path,
            error: Some(error),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoreRecoveryWarning {
    pub affected_data: String,
    pub message: String,
    pub quarantine_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StorePersistenceWarning {
    pub affected_data: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BootstrapSnapshot {
    pub app_mode: AppMode,
    pub polytoken_binary_version: String,
    #[serde(default)]
    pub backend_incarnation_id: String,
    #[serde(default)]
    pub client_epoch: u64,
    pub hosts: Vec<HostSummary>,
    pub sessions: Vec<SessionSummary>,
    pub archived_recent: Vec<ArchivedSessionEntry>,
    pub themes: Vec<ThemeCatalogEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub configured_theme_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub configured_theme_variant: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_watcher_status: Option<ConfigWatcherStatus>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub store_recovery_warnings: Vec<StoreRecoveryWarning>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub store_persistence_warnings: Vec<StorePersistenceWarning>,
    pub slash_commands: Vec<SlashCommandMeta>,
    pub tui_actions: Vec<TuiActionMeta>,
    pub tools: Vec<ToolMeta>,
    pub client_store: ClientStoreSnapshot,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HostConnectionState {
    Connected,
    Connecting,
    Reconnecting,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum SshHelperStatus {
    Ready {
        protocol_version: u32,
        binary_path: String,
    },
    Missing,
    Outdated {
        remote_protocol: u32,
        required_protocol: u32,
    },
    Installing,
    ProbeFailed {
        reason: String,
    },
    Unavailable {
        reason: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostSummary {
    pub host_id: HostId,
    pub label: String,
    pub is_local: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_target: Option<String>,
    pub connection_state: HostConnectionState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub helper_status: Option<SshHelperStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_root: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InterrogativeKindTag {
    AskUserQuestion,
    Permission,
    PlanHandoff,
    GoalProposal,
    Confirmation,
    Clarification,
    Capability,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum WarmCacheStatus {
    Warm {
        expires_at_ms: i64,
        last_refreshed_at_ms: i64,
        cached_tokens: Option<u64>,
        model: String,
    },
    UnknownOrCold {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pause_reason: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArchiveRiskSummary {
    pub requires_double_confirm: bool,
    pub at_risk_items: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionLifecycleState {
    Live,
    Stopping,
    Stopped,
    Disconnected,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WaitingInterrogativeSummary {
    pub id: String,
    pub kind: InterrogativeKindTag,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionErrorDomain {
    Turn,
    History,
    Jobs,
    Resync,
    Systemic,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionErrorDomains {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub jobs: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resync: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub systemic: Option<String>,
}

impl SessionErrorDomains {
    pub fn is_empty(&self) -> bool {
        self.turn.is_none()
            && self.history.is_none()
            && self.jobs.is_none()
            && self.resync.is_none()
            && self.systemic.is_none()
    }

    pub fn get(&self, domain: SessionErrorDomain) -> Option<&str> {
        match domain {
            SessionErrorDomain::Turn => self.turn.as_deref(),
            SessionErrorDomain::History => self.history.as_deref(),
            SessionErrorDomain::Jobs => self.jobs.as_deref(),
            SessionErrorDomain::Resync => self.resync.as_deref(),
            SessionErrorDomain::Systemic => self.systemic.as_deref(),
        }
    }

    pub fn set(&mut self, domain: SessionErrorDomain, message: Option<String>) -> bool {
        let normalized = message.and_then(|s| {
            let trimmed = s.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_string())
        });
        let slot = match domain {
            SessionErrorDomain::Turn => &mut self.turn,
            SessionErrorDomain::History => &mut self.history,
            SessionErrorDomain::Jobs => &mut self.jobs,
            SessionErrorDomain::Resync => &mut self.resync,
            SessionErrorDomain::Systemic => &mut self.systemic,
        };
        if *slot == normalized {
            return false;
        }
        *slot = normalized;
        true
    }

    pub fn clear(&mut self, domain: SessionErrorDomain) -> bool {
        self.set(domain, None)
    }

    /// Deterministic projection of typed error domains into the legacy `discreet_error` summary.
    pub fn primary_error(&self) -> Option<String> {
        self.systemic
            .clone()
            .or_else(|| self.turn.clone())
            .or_else(|| self.resync.clone())
            .or_else(|| self.history.clone())
            .or_else(|| self.jobs.clone())
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReadState {
    #[default]
    Read,
    Manual,
    Completion,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TurnResult {
    Completed,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionActivitySummary {
    pub turn_in_flight: bool,
    pub active_job_count: u32,
    pub active_service_count: u32,
    pub waiting_interrogative: Option<WaitingInterrogativeSummary>,
    /// Only pt-core assigns a durable revision. The flags below are projections.
    #[serde(default)]
    pub read_state: ReadState,
    #[serde(default)]
    pub read_revision: u64,
    /// Reducer input for pt-core, never a second wire source of read state.
    #[serde(skip)]
    pub last_outcome: Option<(String, TurnResult)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_completed_turn_id: Option<String>,
    pub unread_completion: bool,
    #[serde(default)]
    pub unread_error: bool,
    pub discreet_error: Option<String>,
    #[serde(default, skip_serializing_if = "SessionErrorDomains::is_empty")]
    pub error_domains: SessionErrorDomains,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionSummary {
    pub session_key: SessionKey,
    pub host_id: HostId,
    pub remote_host_label: Option<String>,
    pub session_id: String,
    pub project_path: String,
    pub project_name: String,
    pub title: String,
    pub starred: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_user_prompt_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_active_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_fyi: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harness_type: Option<String>,
    pub lifecycle: SessionLifecycleState,
    pub activity: SessionActivitySummary,
    pub warm_cache: WarmCacheStatus,
    pub archive_risk: ArchiveRiskSummary,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ArchiveStopOutcome {
    /// Shutdown verified on the host (or daemon already confirmed absent).
    Stopped,
    /// Archive accepted; daemon termination is still being verified in the background.
    Stopping,
    StopUncertain,
    StopFailed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArchivedSessionEntry {
    pub undo_token: String,
    pub session_key: SessionKey,
    pub host_id: HostId,
    pub session_id: String,
    pub project_path: String,
    pub project_name: String,
    pub title: String,
    pub archived_at_ms: i64,
    pub stop_outcome: ArchiveStopOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HistoricalSessionEntry {
    pub host_id: HostId,
    pub session_id: String,
    pub project_path: String,
    pub project_name: String,
    pub title: String,
    pub starred: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_active_at: Option<String>,
    pub is_live: bool,
}

// ============================================================================
// 2. SUBSCRIBED SESSION VIEW, TRANSCRIPT & PROTOCOL STRICTNESS
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContextUsageGauge {
    pub used_tokens: u32,
    pub limit_tokens: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_limit_tokens: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fixed_overhead_tokens: Option<u32>,
    #[serde(default)]
    pub usage_includes_fixed_overhead: bool,
    pub source: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QueuedGoalControl {
    Resume,
    Clear,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HeaderGoalSummary {
    pub lifecycle: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continuations_used: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continuations_max: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queued_control: Option<QueuedGoalControl>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionReloadPhase {
    Reloading,
    WaitingForIdle,
    NeedsAttention,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionReloadStatus {
    pub phase: SessionReloadPhase,
    pub label: String,
    pub detail: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub failed: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub failed_details: Vec<String>,
    #[serde(default)]
    pub deferred: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unknown_fields: Vec<String>,
    #[serde(default)]
    pub can_retry: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionHeaderState {
    pub title: String,
    pub title_is_manual: bool,
    pub starred: bool,
    pub cwd: String,
    pub project_cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_control: Option<String>,
    pub active_facet: String,
    pub active_model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub served_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub model_options: BTreeMap<String, Value>,
    pub permission_monitor: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_usage: Option<ContextUsageGauge>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_goal: Option<HeaderGoalSummary>,
    pub notification_autodrain: bool,
    #[serde(default = "default_true")]
    pub notification_autodrain_known: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub systemic_failure: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reload_status: Option<SessionReloadStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harness_type: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CatalogFacetEntry {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned_model: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CatalogModelEntry {
    pub locator: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub family: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_efforts: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_reasoning: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub can_disable: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_options: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CatalogModelGroupEntry {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub members: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CatalogNamedEntry {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CatalogMcpServerEntry {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transport: Option<String>,
    pub state: String,
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oauth_required: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CatalogPluginEntry {
    pub name: String,
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionCatalogState {
    pub catalog_revision: String,
    pub context_clear_disabled: bool,
    pub facets: Vec<CatalogFacetEntry>,
    pub models: Vec<CatalogModelEntry>,
    pub model_groups: Vec<CatalogModelGroupEntry>,
    pub skills: Vec<CatalogNamedEntry>,
    pub subagents: Vec<CatalogNamedEntry>,
    pub mcp_servers: Vec<CatalogMcpServerEntry>,
    pub plugins: Vec<CatalogPluginEntry>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActivityRowKind {
    Read,
    Search,
    Edit,
    Shell,
    Subagent,
    Job,
    Plan,
    Goal,
    Mcp,
    ToolFlow,
    Decision,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolInvocationStatus {
    Running,
    Ok,
    Error,
    Interrupted,
    Backgrounded,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolImageAttachment {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_base64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachment_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ToolInvocationDetail {
    pub tool_use_id: String,
    pub tool_name: String,
    pub category: ActivityRowKind,
    pub status: ToolInvocationStatus,
    pub summary_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    pub input_json: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diff_preview: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub images: Option<Vec<ToolImageAttachment>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub promoted_job_handle: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DeterministicActivityGroup {
    pub group_id: String,
    pub kind: ActivityRowKind,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metric: Option<String>,
    pub in_progress: bool,
    pub items: Vec<ToolInvocationDetail>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum TurnCompletionState {
    InProgress {
        started_at_ms: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        phase: Option<String>,
    },
    CompletedCollapsed {
        duration_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        superseded_by: Option<String>,
    },
    Cancelled {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        duration_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    Failed {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        duration_ms: Option<u64>,
        error_message: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        raw: Option<Value>,
    },
}

/// Preserves interleaved chronological ordering of `pre_answer_prose[prose_index]`
/// and `activity_groups` (`group_id`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum TurnContentOrderItem {
    Prose { prose_index: usize },
    ActivityGroup { group_id: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UserPromptAttachment {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachment_id: Option<String>,
    pub media_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub byte_length: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub availability: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_fallback: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UserPromptSummary {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submitted_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub images_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<UserPromptAttachment>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct TurnKindTag;

impl Serialize for TurnKindTag {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str("turn")
    }
}

impl<'de> Deserialize<'de> for TurnKindTag {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let s = Option::<String>::deserialize(deserializer)?;
        match s.as_deref() {
            None | Some("turn") => Ok(Self),
            Some(other) => Err(serde::de::Error::custom(format!(
                "expected kind=\"turn\", got {other:?}"
            ))),
        }
    }
}

/// Matches `Extract<TranscriptItem, { kind: "turn" }>` (including `"kind": "turn"` when serialized
/// standalone inside `BridgeEvent::SessionTurnDelta` as well as inside `TranscriptItem::Turn`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TranscriptTurn {
    #[serde(default)]
    pub kind: TurnKindTag,
    pub turn_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_index: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rewind_target_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_prompt: Option<UserPromptSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at_ms: Option<i64>,
    pub pre_answer_prose: Vec<String>,
    pub activity_groups: Vec<DeterministicActivityGroup>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_order: Option<Vec<TurnContentOrderItem>>,
    pub final_answer_markdown: Option<String>,
    pub completion: TurnCompletionState,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LifecycleMarkerType {
    FacetSwitch,
    ModelSwitch,
    Compaction,
    ContextCleared,
    SessionRewound,
    GoalUpdate,
    SystemNotice,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SystemNoticeKind {
    SystemReminder,
    SessionLifecycle,
    HistoryWarning,
    HookWarning,
    UnknownLifecycle,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum CompactionPhase {
    Queued,
    Running { reason: Option<String> },
    Retrying { attempt: u32, max_attempts: u32, reason: String },
    Completed {
        preserved_files_count: Option<u64>,
        todos_count: Option<u64>,
        after_pct: Option<u32>,
    },
    Cancelled { reason: String },
    Failed { reason: String, auto_retry: bool },
    Discarded { reason: String },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CompactionStatus {
    pub compaction_id: Option<String>,
    pub started_at_ms: Option<i64>,
    pub elapsed_ms: Option<i64>,
    pub before_pct: Option<u32>,
    #[serde(flatten)]
    pub phase: CompactionPhase,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LifecycleMarkerItem {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compaction: Option<CompactionStatus>,
    pub id: String,
    pub marker_type: LifecycleMarkerType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notice_kind: Option<SystemNoticeKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rewind_target_id: Option<String>,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<Value>,
}

#[allow(clippy::large_enum_variant)]
#[derive(Debug, Clone, PartialEq)]
pub enum TranscriptItem {
    Turn(TranscriptTurn),
    LifecycleMarker(LifecycleMarkerItem),
    UnknownWire { diagnostic: UnknownWireDiagnostic },
}

impl Serialize for TranscriptItem {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        #[derive(Serialize)]
        struct UnknownWireEnvelope<'a> {
            kind: &'static str,
            diagnostic: &'a UnknownWireDiagnostic,
        }

        match self {
            Self::Turn(turn) => turn.serialize(serializer),
            Self::LifecycleMarker(marker) => {
                let mut val = serde_json::to_value(marker).map_err(serde::ser::Error::custom)?;
                if let Value::Object(ref mut map) = val {
                    map.insert(
                        "kind".to_string(),
                        Value::String("lifecycle_marker".to_string()),
                    );
                }
                val.serialize(serializer)
            }
            Self::UnknownWire { diagnostic } => UnknownWireEnvelope {
                kind: "unknown_wire",
                diagnostic,
            }
            .serialize(serializer),
        }
    }
}

impl<'de> Deserialize<'de> for TranscriptItem {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let raw = Value::deserialize(deserializer)?;
        let kind = raw
            .get("kind")
            .and_then(Value::as_str)
            .ok_or_else(|| serde::de::Error::missing_field("kind"))?;
        match kind {
            "turn" => serde_json::from_value(raw)
                .map(Self::Turn)
                .map_err(serde::de::Error::custom),
            "lifecycle_marker" => serde_json::from_value(raw)
                .map(Self::LifecycleMarker)
                .map_err(serde::de::Error::custom),
            "unknown_wire" => {
                let diag_val = raw
                    .get("diagnostic")
                    .cloned()
                    .ok_or_else(|| serde::de::Error::missing_field("diagnostic"))?;
                let diagnostic =
                    serde_json::from_value(diag_val).map_err(serde::de::Error::custom)?;
                Ok(Self::UnknownWire { diagnostic })
            }
            other => Err(serde::de::Error::unknown_variant(
                other,
                &["turn", "lifecycle_marker", "unknown_wire"],
            )),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AskUserQuestionOptionWire {
    pub id: String,
    pub label: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub justification: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AskUserQuestionItemWire {
    pub id: String,
    pub question: String,
    pub mode: pt_wire::AskUserQuestionMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_free_text: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<AskUserQuestionOptionWire>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlanHandoffActionLabelsWire {
    pub implement_new_context: String,
    pub implement_current_context: String,
    pub cancel: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refuse: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlanHandoffContextWire {
    pub plan_path: String,
    pub display_path: String,
    pub plan_text: String,
    pub target_facet: String,
    pub title: String,
    pub action_labels: PlanHandoffActionLabelsWire,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GoalProposalActionLabelsWire {
    pub accept: String,
    pub reject: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GoalProposalContextWire {
    pub title: String,
    pub proposed_summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proposed_file_path: Option<String>,
    pub action_labels: GoalProposalActionLabelsWire,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PendingInterrogative {
    pub id: String,
    pub kind: InterrogativeKindTag,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagent_handle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registered_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub question: Option<String>,
    pub payload: Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JobSummary {
    pub handle: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_handle: Option<String>,
    pub job_kind: String,
    pub status: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command_or_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FlaggedFileEntry {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactKind {
    Html,
    Markdown,
    Mermaid,
    Plan,
    Image,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactSource {
    Scratch,
    Flagged,
    Plan,
    ToolOutput,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArtifactEntry {
    pub artifact_key: String,
    #[serde(default)]
    pub mentioned: bool,
    pub kind: ArtifactKind,
    pub title: String,
    pub path: String,
    pub source: ArtifactSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginSurfaceEntry {
    pub plugin: String,
    pub surface_id: String,
    pub generation: String,
    pub revision: String,
    pub http_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TodoEntry {
    pub id: String,
    pub title: String,
    pub status: String,
    pub depends_on: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActivePlanSnapshot {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub content: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionAttachedState {
    pub jobs: Vec<JobSummary>,
    pub flags: Vec<FlaggedFileEntry>,
    pub artifacts: Vec<ArtifactEntry>,
    pub surfaces: Vec<PluginSurfaceEntry>,
    pub todos: Vec<TodoEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_plan: Option<ActivePlanSnapshot>,
}

const fn is_zero_u32(v: &u32) -> bool {
    *v == 0
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QueuedInputPreview {
    pub id: String,
    pub preview: String,
    #[serde(default, skip_serializing_if = "is_zero_u32")]
    pub image_count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queue_revision: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionViewSnapshot {
    pub session_key: SessionKey,
    pub daemon_epoch: String,
    pub cursor: String,
    pub has_older_history: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oldest_history_token: Option<String>,
    pub header: SessionHeaderState,
    pub catalog: SessionCatalogState,
    pub fyi_updates: Vec<String>,
    pub queued_inputs: Vec<QueuedInputPreview>,
    pub interrogatives: Vec<PendingInterrogative>,
    pub transcript: Vec<TranscriptItem>,
    pub attached: SessionAttachedState,
}

// ============================================================================
// 3. VCS DIFFS, ISOLATED ARTIFACT SANDBOX & DURABLE CLIENT STORE
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum VcsDiffSpec {
    Branch,
    WorkingCopy,
    Revision { rev: String },
    Range { from: String, to: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiffFileStatus {
    Added,
    Modified,
    Deleted,
    Renamed,
    Copied,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VcsFileStatus {
    Added,
    Modified,
    Deleted,
    Renamed,
    Copied,
    Untracked,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VcsStatusEntry {
    pub path: String,
    pub status: VcsFileStatus,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct VcsStatusResponse {
    pub files: Vec<VcsStatusEntry>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiffLineKind {
    Context,
    Add,
    Del,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VcsDiffLine {
    pub kind: DiffLineKind,
    pub old_line: Option<u32>,
    pub new_line: Option<u32>,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VcsDiffHunk {
    pub header: String,
    pub lines: Vec<VcsDiffLine>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VcsDiffFile {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    pub status: DiffFileStatus,
    pub additions: u32,
    pub deletions: u32,
    #[serde(default)]
    pub is_binary: bool,
    pub mode_changed: bool,
    pub truncated_reason: Option<String>,
    pub hunks: Vec<VcsDiffHunk>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct VcsSnapshot {
    pub resolved_from_commit: Option<String>,
    pub resolved_to_commit: Option<String>,
    pub operation_id: Option<String>,
    /// Immutable temporary tree for unsnapshotted files.
    pub live_tree: Option<String>,
    pub live_side: Option<VcsDiffSide>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VcsCommitSummary {
    pub commit_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub change_id: Option<String>,
    pub short_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    pub subject: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VcsDiffDocument {
    pub spec_label: String,
    #[serde(flatten)]
    pub snapshot: VcsSnapshot,
    #[serde(default)]
    pub snapshot_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncated_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub commits: Vec<VcsCommitSummary>,
    pub files: Vec<VcsDiffFile>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VcsDiffSide {
    Old,
    New,
}

fn default_vcs_diff_side_new() -> VcsDiffSide {
    VcsDiffSide::New
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VcsFileLinesResponse {
    pub path: String,
    pub start_line: u32,
    pub end_line: u32,
    pub lines: Vec<String>,
    pub total_lines: u32,
    pub truncated: bool,
    pub has_more: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SandboxContentKind {
    Html,
    PluginSurface,
    Markdown,
    Image,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArtifactSandboxTicket {
    pub sandbox_url: String,
    pub frame_nonce: String,
    pub content_kind: SandboxContentKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_rel_path: Option<String>,
    #[serde(default)]
    pub is_scratch: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SshHostConfig {
    pub alias: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub polytoken_bin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_path: Option<String>,
}

fn default_project_roots() -> Vec<String> {
    vec!["~/src".to_string()]
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecentProjectEntry {
    pub host_id: HostId,
    pub project_path: String,
    pub project_name: String,
    #[serde(default)]
    pub last_used_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectCandidateEntry {
    pub host_id: HostId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_host_label: Option<String>,
    pub project_path: String,
    pub project_name: String,
    pub source: String,
    #[serde(default)]
    pub last_used_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListProjectsResponse {
    pub projects: Vec<ProjectCandidateEntry>,
    pub roots: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PickProjectFolderResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CheckLocalPathResponse {
    pub exists: bool,
    pub is_dir: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canonical_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClientPreferences {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub theme_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub theme_variant: Option<String>,
    #[serde(default)]
    pub keymap_overrides: BTreeMap<String, Vec<String>>,
    #[serde(default)]
    pub ssh_hosts: Vec<SshHostConfig>,
    #[serde(default = "default_project_roots")]
    pub project_roots: Vec<String>,
    #[serde(default)]
    pub recent_projects: Vec<RecentProjectEntry>,
    #[serde(default)]
    pub pinned_session_order: Vec<String>,
    #[serde(default)]
    pub pinned_projects: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font_size_px: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notifications_turn_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notifications_permissions_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notifications_questions_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notifications_sound: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prevent_sleep_while_running: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bundle_polytome_skills: Option<bool>,
}

impl Default for ClientPreferences {
    fn default() -> Self {
        Self {
            theme_id: None,
            theme_variant: None,
            keymap_overrides: BTreeMap::new(),
            ssh_hosts: Vec::new(),
            project_roots: default_project_roots(),
            recent_projects: Vec::new(),
            pinned_session_order: Vec::new(),
            pinned_projects: Vec::new(),
            font_size_px: None,
            notifications_turn_mode: None,
            notifications_permissions_enabled: None,
            notifications_questions_enabled: None,
            notifications_sound: None,
            prevent_sleep_while_running: None,
            bundle_polytome_skills: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct PartialClientPreferences {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub theme_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub theme_variant: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keymap_overrides: Option<BTreeMap<String, Vec<String>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_hosts: Option<Vec<SshHostConfig>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_roots: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recent_projects: Option<Vec<RecentProjectEntry>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned_session_order: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned_projects: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font_size_px: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notifications_turn_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notifications_permissions_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notifications_questions_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notifications_sound: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prevent_sleep_while_running: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bundle_polytome_skills: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkbenchTabKind {
    Job,
    Subagent,
    Diff,
    Artifact,
    Plan,
    Todos,
    File,
    Terminal,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WorkbenchTabState {
    pub id: String,
    pub kind: WorkbenchTabKind,
    pub title: String,
    #[serde(default)]
    pub scroll_top: f64,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct SessionWorkbenchState {
    #[serde(default)]
    pub open: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_tab_id: Option<String>,
    #[serde(default)]
    pub tabs: Vec<WorkbenchTabState>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EvidenceKind {
    Write,
    Edit,
    Delete,
    Read,
    Cwd,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DiffPreviewLineSummary {
    Added {
        text: String,
    },
    Removed {
        text: String,
    },
    Context {
        text: String,
    },
    Hunk {
        old_start: u64,
        old_len: u64,
        new_start: u64,
        new_len: u64,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffPreviewSummary {
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    pub new_path: String,
    #[serde(default)]
    pub added_lines: u32,
    #[serde(default)]
    pub removed_lines: u32,
    #[serde(default)]
    pub omitted_line_count: u64,
    #[serde(default)]
    pub lines: Vec<DiffPreviewLineSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EvidenceEntry {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_id: Option<String>,
    pub turn_index: u64,
    pub kind: EvidenceKind,
    pub abs_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diff_preview: Option<DiffPreviewSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagent_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct SessionEvidenceResponse {
    pub session_key: SessionKey,
    #[serde(default)]
    pub entries: Vec<EvidenceEntry>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileLinkSource {
    Explicit,
    TurnWriteTarget,
    SessionEvidence,
    Catalog,
    WorkspaceFallback,
    DeletedDiffPreview,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResolvedFileTarget {
    pub rel_path: String,
    pub abs_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub col: Option<u32>,
    pub source: FileLinkSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResolvedTranscriptPath {
    pub candidate: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub best: Option<ResolvedFileTarget>,
    #[serde(default)]
    pub alternatives: Vec<ResolvedFileTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rel_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_banner: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted_workspace: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retained_diff_preview: Option<DiffPreviewSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct ResolveTranscriptPathsResponse {
    #[serde(default)]
    pub matches: Vec<ResolvedTranscriptPath>,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct ClientStoreSnapshot {
    #[serde(default)]
    pub prompt_drafts: BTreeMap<String, Value>,
    #[serde(default)]
    pub interview_drafts: BTreeMap<String, Value>,
    #[serde(default)]
    pub dirty_buffers: BTreeMap<String, Value>,
    #[serde(default)]
    pub comment_drafts: BTreeMap<String, Value>,
    #[serde(default)]
    pub view_strips: BTreeMap<String, Value>,
    #[serde(default)]
    pub workbench_tabs: BTreeMap<String, Value>,
    #[serde(default)]
    pub preferences: ClientPreferences,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThemeSource {
    GuiPreset,
    PolytokenBuiltin,
    PolytokenUser,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThemeCatalogEntry {
    pub id: String,
    pub title: String,
    pub source: ThemeSource,
    pub tokens: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub dark_tokens: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub light_tokens: BTreeMap<String, String>,
}

// ============================================================================
// 4. TAGGED BRIDGE REQUESTS & SERVER-PUSH EVENTS
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Base64ImageInput {
    pub media_type: String,
    pub data_base64: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum GoalControlAction {
    Set { text: String },
    Pause,
    Resume,
    Clear,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpControlAction {
    Enable,
    Disable,
    Reconnect,
    Disconnect,
    OauthStart,
    OauthCallback,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JobOutputStream {
    Stdout,
    Stderr,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ArtifactTicketTarget {
    File {
        path: String,
    },
    PluginSurface {
        plugin: String,
        surface_id: String,
        http_path: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClientStoreNamespace {
    PromptDrafts,
    InterviewDrafts,
    DirtyBuffers,
    CommentDrafts,
    ViewStrips,
    WorkbenchTabs,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum BridgeRequest {
    GetBootstrap,
    ConfigureSshHosts {
        hosts: Vec<SshHostConfig>,
    },
    InstallSshHelper {
        host_id: HostId,
    },
    RecheckSshHelper {
        host_id: HostId,
    },
    CreateSession {
        host_id: HostId,
        project_path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reasoning_effort: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        facet: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        initial_prompt: Option<String>,
    },
    ResumeSession {
        host_id: HostId,
        session_id: String,
    },
    ArchiveSession {
        session_key: SessionKey,
        confirmed_active_work: bool,
    },
    UndoArchiveSession {
        undo_token: String,
    },
    ListHistoricalSessions {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        host_id: Option<HostId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        query: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<u32>,
    },
    ListProjects,
    PickProjectFolder,
    CheckLocalPath {
        path: String,
    },
    RevealInFinder {
        path: String,
    },
    SearchProjectFiles {
        host_id: HostId,
        project_path: String,
        query: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        include_ignored: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<u32>,
    },
    SubscribeSession {
        session_key: SessionKey,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        client_epoch: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        generation: Option<u64>,
    },
    UnsubscribeSession {
        session_key: SessionKey,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        client_epoch: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        generation: Option<u64>,
    },
    LoadOlderHistory {
        session_key: SessionKey,
        before_token: String,
    },
    SendPrompt {
        session_key: SessionKey,
        client_draft_id: String,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        images: Option<Vec<Base64ImageInput>>,
    },
    DequeueNewestPrompt {
        session_key: SessionKey,
        expected_item_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected_queue_revision: Option<u64>,
    },
    CancelTurn {
        session_key: SessionKey,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        generation: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        prompt_id: Option<String>,
    },
    OpenExternalUrl {
        url: String,
    },
    OpenInEditor {
        host_id: HostId,
        root: String,
        rel_path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        line: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        editor: Option<String>,
    },
    OpenInTerminal {
        host_id: HostId,
        root: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rel_path: Option<String>,
    },
    BackgroundCurrentTool {
        session_key: SessionKey,
    },
    RespondInterrogative {
        session_key: SessionKey,
        interrogative_id: String,
        response: Value,
    },
    SetFacet {
        session_key: SessionKey,
        facet: String,
    },
    SetModel {
        session_key: SessionKey,
        model: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reasoning_effort: Option<String>,
    },
    SetModelOption {
        session_key: SessionKey,
        key: String,
        value: Value,
    },
    SetPermissionMonitor {
        session_key: SessionKey,
        mode: String,
    },
    SetTitle {
        session_key: SessionKey,
        title: Option<String>,
    },
    ToggleStar {
        session_key: SessionKey,
    },
    SetSessionUnread {
        session_key: SessionKey,
        unread: bool,
        /// A delayed acknowledgement only applies to the decision the caller saw.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected_revision: Option<u64>,
    },
    ClearContext {
        session_key: SessionKey,
    },
    CompactContext {
        session_key: SessionKey,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        instructions: Option<String>,
    },
    CancelCompact {
        session_key: SessionKey,
        compaction_id: String,
    },
    RewindSession {
        session_key: SessionKey,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        to_message_index: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        domains: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reask_question_call_id: Option<String>,
    },
    LspStatus {
        session_key: SessionKey,
    },
    GetEffectiveTools {
        session_key: SessionKey,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        facet: Option<String>,
    },
    GoalControl {
        session_key: SessionKey,
        action: GoalControlAction,
    },
    SetAutodrain {
        session_key: SessionKey,
        enabled: bool,
    },
    ReloadDaemon {
        session_key: SessionKey,
    },
    ResetShell {
        session_key: SessionKey,
    },
    RunLocalShell {
        session_key: SessionKey,
        command: String,
    },
    McpControl {
        session_key: SessionKey,
        server_name: String,
        action: McpControlAction,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        callback_url: Option<String>,
    },
    DeleteTodo {
        session_key: SessionKey,
        todo_id: String,
    },
    ExportSession {
        session_key: SessionKey,
        #[serde(default)]
        format: ExportSessionFormat,
    },
    GetJobDetail {
        session_key: SessionKey,
        handle: String,
    },
    GetJobOutput {
        session_key: SessionKey,
        handle: String,
        stream: JobOutputStream,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        page_token: Option<String>,
    },
    GetJobResult {
        session_key: SessionKey,
        handle: String,
    },
    CancelJob {
        session_key: SessionKey,
        handle: String,
    },
    GetSubagentHistory {
        session_key: SessionKey,
        handle: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        offset: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<u64>,
    },
    SearchSessionFiles {
        session_key: SessionKey,
        query: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        include_ignored: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<u32>,
    },
    ReadVfs {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session_key: Option<SessionKey>,
        path: String,
    },
    ReadLocalImage {
        session_key: SessionKey,
        path: String,
    },
    ReadAttachment {
        session_key: SessionKey,
        artifact_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        offset: Option<u64>,
    },
    AttachmentUploadStart {
        session_key: SessionKey,
        filename: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected_bytes: Option<u64>,
    },
    AttachmentUploadChunk {
        upload_id: String,
        data_base64: String,
    },
    AttachmentUploadFinish {
        upload_id: String,
    },
    AttachmentUploadAbort {
        upload_id: String,
    },
    OpenArtifactTicket {
        session_key: SessionKey,
        target: ArtifactTicketTarget,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        enable_pointing_overlay: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        inline_embed: Option<bool>,
    },
    RevokeArtifactTicket {
        sandbox_url: String,
    },
    ListVcsWorkspaces { session_key: SessionKey },
    GetVcsStatus {
        session_key: SessionKey,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        workspace: Option<String>,
    },
    GetVcsDiff {
        session_key: SessionKey,
        spec: VcsDiffSpec,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        paths: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        workspace: Option<String>,
    },
    GetVcsFileLines {
        session_key: SessionKey,
        #[serde(flatten)]
        snapshot: VcsSnapshot,
        #[serde(default = "default_vcs_diff_side_new")]
        side: VcsDiffSide,
        path: String,
        start_line: u32,
        end_line: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        workspace: Option<String>,

    },
    ListFeedbackArtifacts {
        session_key: SessionKey,
    },
    SubmitFeedbackReport {
        session_key: SessionKey,
        message: String,
        artifact_ids: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        images: Option<Vec<Base64ImageInput>>,
    },
    PutClientStoreEntry {
        namespace: ClientStoreNamespace,
        key: String,
        value: Option<Value>,
    },
    SavePreferences {
        preferences: PartialClientPreferences,
    },
    FsList {
        #[serde(flatten)]
        target: FsTarget,
        #[serde(default)]
        rel_path: String,
    },
    FsRead {
        #[serde(flatten)]
        target: FsTarget,
        rel_path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_bytes: Option<u64>,
    },
    FsWrite {
        #[serde(flatten)]
        target: FsTarget,
        rel_path: String,
        content: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected_sha256: Option<String>,
    },
    FsReadImage {
        #[serde(flatten)]
        target: FsTarget,
        rel_path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_bytes: Option<u64>,
    },
    FsCatalog {
        #[serde(flatten)]
        target: FsTarget,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_entries: Option<u32>,
    },
    FsWatchStart {
        #[serde(flatten)]
        target: FsTarget,
        paths: Vec<String>,
    },
    FsWatchUpdate {
        watch_id: String,
        paths: Vec<String>,
    },
    FsWatchStop {
        watch_id: String,
    },
    TerminalCreate {
        session_key: SessionKey,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        host_id: Option<HostId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        project_root: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cwd: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cols: Option<u16>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rows: Option<u16>,
    },
    TerminalWrite {
        terminal_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        data: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        data_base64: Option<String>,
    },
    TerminalResize {
        terminal_id: String,
        cols: u16,
        rows: u16,
    },
    TerminalClose {
        terminal_id: String,
    },
    TerminalList {
        session_key: SessionKey,
    },
    TerminalAttach {
        terminal_id: String,
    },
    SessionEvidence {
        session_key: SessionKey,
    },
    ResolveTranscriptPaths {
        #[serde(flatten)]
        target: FsTarget,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        turn_index: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        prompt_id: Option<String>,
        candidates: Vec<String>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        literal: bool,
    },
    SearchConversations {
        query: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<usize>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_stream: Option<String>,
    },
    GetPromptHistory {
        project_path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        host_id: Option<HostId>,
    },
    AppendPromptHistory {
        project_path: String,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        host_id: Option<HostId>,
    },
    ShowDesktopNotification {
        title: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        subtitle: Option<String>,
        body: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session_key: Option<SessionKey>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sound: Option<String>,
        #[serde(default)]
        require_interaction: bool,
    },
    ClearSessionNotifications {
        session_key: SessionKey,
    },
    PreviewNotificationSound {
        sound: String,
    },
    SetDirtyBufferCount {
        count: usize,
    },
    AckQuitProbe {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        probe_gen: Option<u64>,
    },
    ConfirmQuit {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        probe_gen: Option<u64>,
    },
    HideWindow,
    SyncMenuAccelerators {
        #[serde(default)]
        accelerators: BTreeMap<String, String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        epoch: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        generation: Option<u64>,
    },
    GetUpdateState,
    CheckForUpdate,
    InstallUpdate,
    CommitUpdateInstall,
    AbortUpdateInstall {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdateStatus {
    Disabled,
    Idle,
    Checking,
    Available,
    Downloading,
    ReadyToInstall,
    Installing,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateStateSnapshot {
    #[serde(default)]
    pub state_revision: u64,
    pub current_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_sha: Option<String>,
    pub status: UpdateStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disabled_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress_percent: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub downloaded_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AckQuitProbeResponse {
    pub acknowledged: bool,
    pub probe_gen: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShowDesktopNotificationResponse {
    pub delivered_native: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClearSessionNotificationsResponse {
    pub cleared: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PreviewNotificationSoundResponse {
    pub played: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HideWindowResponse {
    pub hidden: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SnapshotReplaceReason {
    Initial,
    Resync,
    Rewind,
    Clear,
    Compaction,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PromptDisposition {
    Accepted,
    Queued,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum BridgeEvent {
    HostsUpdated {
        hosts: Vec<HostSummary>,
    },
    SessionsUpdated {
        sessions: Vec<SessionSummary>,
        archived_recent: Vec<ArchivedSessionEntry>,
    },
    SessionSnapshotReplaced {
        session_key: SessionKey,
        snapshot: Box<SessionViewSnapshot>,
        reason: SnapshotReplaceReason,
    },
    SessionHeaderUpdated {
        session_key: SessionKey,
        header: SessionHeaderState,
    },
    SessionCatalogUpdated {
        session_key: SessionKey,
        catalog: SessionCatalogState,
    },
    SessionTurnDelta {
        session_key: SessionKey,
        turn: TranscriptTurn,
        fyi_updates: Vec<String>,
        queued_inputs: Vec<QueuedInputPreview>,
    },
    SessionQueueUpdated {
        session_key: SessionKey,
        queued_inputs: Vec<QueuedInputPreview>,
    },
    SessionCompactionUpdated {
        session_key: SessionKey,
        marker_id: String,
        marker: Option<LifecycleMarkerItem>,
    },
    SessionTranscriptAppended {
        session_key: SessionKey,
        items: Vec<TranscriptItem>,
    },
    SessionInterrogativesUpdated {
        session_key: SessionKey,
        interrogatives: Vec<PendingInterrogative>,
    },
    SessionAttachedUpdated {
        session_key: SessionKey,
        attached: SessionAttachedState,
    },
    SessionUnknownWire {
        session_key: SessionKey,
        diagnostic: UnknownWireDiagnostic,
    },
    PromptAcknowledged {
        session_key: SessionKey,
        client_draft_id: String,
        disposition: PromptDisposition,
    },
    NotificationActivated {
        session_key: SessionKey,
    },
    MenuAction {
        action: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        probe_gen: Option<u64>,
    },
    ConfigWatcherStatus {
        active: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        config_path: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    StorePersistenceWarning {
        affected_data: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
    UpdateStateChanged {
        state: UpdateStateSnapshot,
    },
    BridgeLagged,
}

// ============================================================================
// 5. TYPED RPC RESPONSES (`artifacts/responses.ts`)
// ============================================================================

const fn bool_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConfigureSshHostsResponse {
    pub hosts: Vec<HostSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstallSshHelperResponse {
    pub host_id: HostId,
    pub helper_status: SshHelperStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecheckSshHelperResponse {
    pub host_id: HostId,
    pub helper_status: SshHelperStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateOrResumeSessionResponse {
    pub session: SessionSummary,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ArchiveRejectReason {
    ActiveWorkUnconfirmed,
}

/// Discriminated `{ "accepted": true, ... } | { "accepted": false, ... }` archive response.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ArchiveSessionResponse {
    Accepted {
        archived: ArchivedSessionEntry,
        sessions: Vec<SessionSummary>,
        archived_recent: Vec<ArchivedSessionEntry>,
    },
    ActiveWorkUnconfirmed {
        reason: ArchiveRejectReason,
        archive_risk: ArchiveRiskSummary,
        session: SessionSummary,
    },
}

impl Serialize for ArchiveSessionResponse {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        #[derive(Serialize)]
        struct AcceptedWire<'a> {
            accepted: bool,
            archived: &'a ArchivedSessionEntry,
            sessions: &'a [SessionSummary],
            archived_recent: &'a [ArchivedSessionEntry],
        }
        #[derive(Serialize)]
        struct RejectedWire<'a> {
            accepted: bool,
            reason: &'a ArchiveRejectReason,
            archive_risk: &'a ArchiveRiskSummary,
            session: &'a SessionSummary,
        }

        match self {
            Self::Accepted {
                archived,
                sessions,
                archived_recent,
            } => AcceptedWire {
                accepted: true,
                archived,
                sessions,
                archived_recent,
            }
            .serialize(serializer),
            Self::ActiveWorkUnconfirmed {
                reason,
                archive_risk,
                session,
            } => RejectedWire {
                accepted: false,
                reason,
                archive_risk,
                session,
            }
            .serialize(serializer),
        }
    }
}

impl<'de> Deserialize<'de> for ArchiveSessionResponse {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let mut obj = Map::<String, Value>::deserialize(deserializer)?;
        let accepted = obj
            .get("accepted")
            .and_then(Value::as_bool)
            .ok_or_else(|| serde::de::Error::missing_field("accepted"))?;
        if accepted {
            let archived = serde_json::from_value(
                obj.remove("archived")
                    .ok_or_else(|| serde::de::Error::missing_field("archived"))?,
            )
            .map_err(serde::de::Error::custom)?;
            let sessions = serde_json::from_value(
                obj.remove("sessions")
                    .ok_or_else(|| serde::de::Error::missing_field("sessions"))?,
            )
            .map_err(serde::de::Error::custom)?;
            let archived_recent = serde_json::from_value(
                obj.remove("archived_recent")
                    .ok_or_else(|| serde::de::Error::missing_field("archived_recent"))?,
            )
            .map_err(serde::de::Error::custom)?;
            Ok(Self::Accepted {
                archived,
                sessions,
                archived_recent,
            })
        } else {
            let reason = serde_json::from_value(
                obj.remove("reason")
                    .ok_or_else(|| serde::de::Error::missing_field("reason"))?,
            )
            .map_err(serde::de::Error::custom)?;
            let archive_risk = serde_json::from_value(
                obj.remove("archive_risk")
                    .ok_or_else(|| serde::de::Error::missing_field("archive_risk"))?,
            )
            .map_err(serde::de::Error::custom)?;
            let session = serde_json::from_value(
                obj.remove("session")
                    .ok_or_else(|| serde::de::Error::missing_field("session"))?,
            )
            .map_err(serde::de::Error::custom)?;
            Ok(Self::ActiveWorkUnconfirmed {
                reason,
                archive_risk,
                session,
            })
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UndoArchiveSessionResponse {
    pub restored_session: SessionSummary,
    pub sessions: Vec<SessionSummary>,
    pub archived_recent: Vec<ArchivedSessionEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListHistoricalSessionsResponse {
    pub entries: Vec<HistoricalSessionEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnsubscribeSessionResponse {
    #[serde(default = "bool_true")]
    pub unsubscribed: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LoadOlderHistoryResponse {
    pub session_key: SessionKey,
    pub prepended_items: Vec<TranscriptItem>,
    pub has_older_history: bool,
    pub oldest_history_token: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SendPromptResponse {
    pub client_draft_id: String,
    pub disposition: PromptDisposition,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queue_item_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DequeuedInputPayload {
    pub id: String,
    pub content: String,
    #[serde(default)]
    pub images: Vec<Base64ImageInput>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DequeueNewestPromptResponse {
    #[serde(default = "bool_true")]
    pub applied: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dequeued_item: Option<DequeuedInputPayload>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AckResponse {
    #[serde(default = "bool_true")]
    pub applied: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queued_for_turn_boundary: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub header: Option<SessionHeaderState>,
}

impl Default for AckResponse {
    fn default() -> Self {
        Self {
            applied: true,
            queued_for_turn_boundary: None,
            header: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackgroundCurrentToolResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub promoted_job_handle: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToggleStarResponse {
    pub starred: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompactContextResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compaction_id: Option<String>,
    #[serde(default)]
    pub queued: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queued_compaction_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetAutodrainResponse {
    pub notification_autodrain: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReloadDaemonResponse {
    #[serde(default)]
    pub queued: bool,
    pub facets_changed: bool,
    pub hooks_changed: bool,
    pub permissions_changed: bool,
    pub context_files_reloaded: bool,
    #[serde(default)]
    pub extensions_changed: bool,
    #[serde(default)]
    pub subagents_changed: bool,
    #[serde(default)]
    pub skills_changed: bool,
    #[serde(default)]
    pub mcp_servers_changed: bool,
    #[serde(default)]
    pub permission_monitor_changed: bool,
    #[serde(default)]
    pub plugins_changed: bool,
    #[serde(default)]
    pub plugins_deferred: bool,
    #[serde(default)]
    pub failed: Vec<String>,
    #[serde(default)]
    pub failed_details: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resulting_cursor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_revision: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unknown_fields: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalShellResponse {
    pub command: String,
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timed_out: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct McpControlResponse {
    pub server_name: String,
    pub state: String,
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub authorization_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requires_manual_callback_paste: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub catalog: Option<SessionCatalogState>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExportSessionFormat {
    #[default]
    Html,
    Tar,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExportSessionResponse {
    pub saved_path: String,
    pub format: ExportSessionFormat,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JobDetailResponse {
    pub job: JobSummary,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub children: Vec<JobSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JobOutputResponse {
    pub handle: String,
    pub stream: JobOutputStream,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_page_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prev_page_token: Option<String>,
    pub is_complete: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JobResultResponse {
    #[serde(default)]
    pub is_error: bool,
    pub handle: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub structured_result: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SubagentToolResult {
    pub prompt_id: String,
    pub tool_use_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_error: Option<bool>,
    pub output_text: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SubagentHistoryResponse {
    #[serde(default)]
    pub truncated: bool,
    #[serde(default)]
    pub offset: u64,
    #[serde(default)]
    pub message_count: u64,
    #[serde(default)]
    pub cumulative: bool,
    #[serde(default)]
    pub unchanged: bool,
    pub handle: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagent_type: Option<String>,
    pub status: String,
    /// Results for invocations on earlier pages when projecting a standalone continuation.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unmatched_tool_results: Vec<SubagentToolResult>,
    pub items: Vec<TranscriptItem>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionSearchEntryKind {
    File,
    Dir,
    Skill,
    Subagent,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionSearchEntry {
    pub path: String,
    pub kind: SessionSearchEntryKind,
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchSessionFilesResponse {
    pub entries: Vec<SessionSearchEntry>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub unavailable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unavailable_reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConversationSearchHit {
    pub session_id: String,
    pub session_key: SessionKey,
    pub title: String,
    pub project_cwd: String,
    pub turn_index: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_id: Option<String>,
    pub role: String,
    pub snippet: String,
    pub matched_text: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub highlight_ranges: Vec<[usize; 2]>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchConversationsResponse {
    pub hits: Vec<ConversationSearchHit>,
    #[serde(default)]
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VfsNodeKind {
    Directory,
    File,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VfsDirectoryEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReadVfsResponse {
    pub path: String,
    pub kind: VfsNodeKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entries: Option<Vec<VfsDirectoryEntry>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReadLocalImageResponse {
    pub path: String,
    pub media_type: String,
    pub data_base64: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReadAttachmentResponse {
    pub artifact_id: String,
    pub offset: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_type: Option<String>,
    pub data_base64: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AttachmentUploadStartResponse {
    pub upload_id: String,
    pub chunk_bytes: u32,
    pub max_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AttachmentUploadChunkResponse {
    pub upload_id: String,
    pub bytes_received: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AttachmentUploadFinishResponse {
    pub rel_path: String,
    pub bytes_written: u64,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FeedbackArtifactEntry {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    pub available: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FeedbackArtifactListResponse {
    pub catalog_version: String,
    pub artifacts: Vec<FeedbackArtifactEntry>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LspStatusBridgeResponse {
    pub active: Vec<Value>,
    pub installed: Vec<Value>,
    pub missing: Vec<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_history: Option<Vec<Value>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EffectiveToolsBridgeResponse {
    pub facet: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_selection: Option<String>,
    pub plan: Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubmitFeedbackReportResponse {
    #[serde(default = "bool_true")]
    pub submitted: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SavedAckResponse {
    #[serde(default = "bool_true")]
    pub saved: bool,
}

// ============================================================================
// 8. HOST FILESYSTEM (`HostFs`)
// ============================================================================

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsTarget {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_key: Option<SessionKey>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_id: Option<HostId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_root: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FsEntryKind {
    File,
    Dir,
    Symlink,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsEntry {
    pub name: String,
    pub rel_path: String,
    pub kind: FsEntryKind,
    pub size: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mtime_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsListResponse {
    pub rel_path: String,
    pub entries: Vec<FsEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsReadResponse {
    pub rel_path: String,
    pub content: String,
    pub sha256: String,
    pub size: u64,
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub read_only: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsWriteResponse {
    pub rel_path: String,
    pub sha256: String,
    pub size: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsReadImageResponse {
    pub rel_path: String,
    pub mime: String,
    pub data_base64: String,
    pub sha256: String,
    pub size: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsCatalogEntry {
    pub rel_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsCatalogResponse {
    pub entries: Vec<FsCatalogEntry>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FsWatchEventKind {
    Changed,
    Created,
    Removed,
    Rescan,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsWatchEvent {
    pub kind: FsWatchEventKind,
    pub paths: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsWatchResponse {
    pub watch_id: String,
    pub stream_name: String,
}

// ============================================================================
// 8b. INTEGRATED TERMINAL (`PtyManager`)
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalInfo {
    pub terminal_id: String,
    pub stream_name: String,
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
    pub alive: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalListResponse {
    pub terminals: Vec<TerminalInfo>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalAttachResponse {
    pub terminal: TerminalInfo,
    pub scrollback_base64: String,
    pub scrollback_seq: u64,
}

// ============================================================================
// 8c. SHARED UPSTREAM PROMPT HISTORY
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct PromptHistoryResponse {
    #[serde(default)]
    pub entries: Vec<String>,
    #[serde(default)]
    pub read_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppendPromptHistoryResponse {
    pub appended: bool,
    #[serde(default)]
    pub read_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
}

// ============================================================================
// 9. BULK STREAMING CHANNEL (`StreamHub`)
// ============================================================================

/// Ordered frame delivered on a named bulk stream (separate from `BridgeEvent`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum StreamFrame {
    /// Ordered raw bytes payload (base64-encoded on the JSON/WS/Channel wire).
    Bytes { seq: u64, data_base64: String },
    /// Ordered structured JSON payload.
    Json { seq: u64, data: Value },
    /// Backpressure overflow notice: `dropped` frames were dropped before delivery resumed.
    Overflow { seq: u64, dropped: u64 },
    /// Terminal frame: the stream was closed by its producer.
    Closed {
        seq: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
}

impl StreamFrame {
    pub fn seq(&self) -> u64 {
        match self {
            Self::Bytes { seq, .. }
            | Self::Json { seq, .. }
            | Self::Overflow { seq, .. }
            | Self::Closed { seq, .. } => *seq,
        }
    }
}

// ============================================================================
// Unit Tests: Exact Wire Compatibility with `bridge-contract.ts` & `responses.ts`
// ============================================================================

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn sample_session_summary() -> SessionSummary {
        SessionSummary {
            session_key: "local:0ge5z3-crate".to_string(),
            host_id: "local".to_string(),
            remote_host_label: None,
            session_id: "0ge5z3-crate".to_string(),
            project_path: "/Users/timo/src/polytoken-gui".to_string(),
            project_name: "polytoken-gui".to_string(),
            title: "Wave 1 wire contract".to_string(),
            starred: true,
            started_at: Some("2026-12-14T10:45:00Z".to_string()),
            last_active_at_ms: Some(1_765_709_500_000),
            last_user_prompt_at_ms: None,
            latest_fyi: None,
            harness_type: None,
            lifecycle: SessionLifecycleState::Live,
            activity: SessionActivitySummary {
                turn_in_flight: true,
                active_job_count: 2,
                active_service_count: 1,
                waiting_interrogative: Some(WaitingInterrogativeSummary {
                    id: "int-1".to_string(),
                    kind: InterrogativeKindTag::Confirmation,
                    summary: Some("Confirm destructive rewind".to_string()),
                }),
                read_state: ReadState::Read,
                read_revision: 0,
                last_outcome: None,
                last_completed_turn_id: None,
                unread_completion: false,
                unread_error: false,
                discreet_error: None,
                error_domains: SessionErrorDomains::default(),
            },
            warm_cache: WarmCacheStatus::Warm {
                expires_at_ms: 1_765_709_500_000,
                last_refreshed_at_ms: 1_765_709_200_000,
                cached_tokens: Some(48_512),
                model: "anthropic/claude-opus-4-6".to_string(),
            },
            archive_risk: ArchiveRiskSummary {
                requires_double_confirm: true,
                at_risk_items: vec!["active turn".to_string(), "2 running jobs".to_string()],
            },
        }
    }

    #[test]
    fn session_summary_serializes_and_deserializes_latest_fyi() {
        let mut summary = sample_session_summary();
        let without_fyi = serde_json::to_value(&summary).expect("serializes without latest_fyi");
        assert!(without_fyi.get("latest_fyi").is_none());
        let parsed_none: SessionSummary =
            serde_json::from_value(without_fyi).expect("deserializes without latest_fyi");
        assert_eq!(parsed_none.latest_fyi, None);

        summary.latest_fyi = Some("Checking cache warm window".to_string());
        let with_fyi = serde_json::to_value(&summary).expect("serializes with latest_fyi");
        assert_eq!(
            with_fyi.get("latest_fyi").and_then(|v| v.as_str()),
            Some("Checking cache warm window")
        );
        let parsed_some: SessionSummary =
            serde_json::from_value(with_fyi).expect("deserializes with latest_fyi");
        assert_eq!(
            parsed_some.latest_fyi.as_deref(),
            Some("Checking cache warm window")
        );
    }

    #[test]
    fn rpc_envelope_result_ok_and_err_roundtrip_exact_ts_shape() {
        let ok_json = json!({
            "ok": true,
            "data": {
                "applied": true,
                "queued_for_turn_boundary": true
            }
        });
        let parsed_ok: RpcEnvelopeResult<AckResponse> =
            serde_json::from_value(ok_json.clone()).expect("parses ok envelope");
        assert_eq!(
            serde_json::to_value(&parsed_ok).expect("serializes"),
            ok_json
        );

        let err_json = json!({
            "ok": false,
            "error": {
                "code": "operation_payload_conflict",
                "message": "mutated payload on retry",
                "http_status": 409,
                "retryable": false
            }
        });
        let parsed_err: RpcEnvelopeResult<AckResponse> =
            serde_json::from_value(err_json.clone()).expect("parses err envelope");
        assert_eq!(
            serde_json::to_value(&parsed_err).expect("serializes"),
            err_json
        );
    }

    #[test]
    fn bridge_requests_roundtrip_all_tagged_variants_including_addenda() {
        let cases = vec![
            json!({ "type": "get_bootstrap" }),
            json!({
                "type": "set_session_unread",
                "session_key": "local:badge",
                "unread": false,
                "expected_revision": 5
            }),
            json!({
                "type": "create_session",
                "host_id": "ssh:mac-mini",
                "project_path": "/srv/repo",
                "model": "openai/gpt-5.4",
                "reasoning_effort": "high",
                "facet": "plan",
                "title": "Design Plan"
            }),
            json!({
                "type": "dequeue_newest_prompt",
                "session_key": "local:0ge5z3-crate",
                "expected_item_id": "q-item-1",
                "expected_queue_revision": 3
            }),
            json!({
                "type": "rewind_session",
                "session_key": "local:0ge5z3-crate",
                "target_id": "prompt-42",
                "to_message_index": 7,
                "domains": ["conversation", "todos"],
                "reask_question_call_id": "toolu_01"
            }),
            json!({
                "type": "lsp_status",
                "session_key": "local:0ge5z3-crate"
            }),
            json!({
                "type": "get_effective_tools",
                "session_key": "local:0ge5z3-crate",
                "facet": "execute"
            }),
            json!({
                "type": "goal_control",
                "session_key": "local:0ge5z3-crate",
                "action": { "kind": "set", "text": "Finish Wave 1 cleanly" }
            }),
            json!({
                "type": "open_artifact_ticket",
                "session_key": "local:0ge5z3-crate",
                "target": {
                    "kind": "plugin_surface",
                    "plugin": "metrics-dash",
                    "surface_id": "main",
                    "http_path": "index.html"
                },
                "enable_pointing_overlay": true
            }),
            json!({
                "type": "get_vcs_status",
                "session_key": "local:0ge5z3-crate"
            }),
            json!({
                "type": "get_vcs_diff",
                "session_key": "local:0ge5z3-crate",
                "spec": { "kind": "range", "from": "1a3f55e2", "to": "@" },
                "paths": ["crates/pt-wire/src/lib.rs"]
            }),
            json!({
                "type": "put_client_store_entry",
                "namespace": "interview_drafts",
                "key": "local:0ge5z3-crate:int-1",
                "value": null
            }),
            json!({
                "type": "fs_list",
                "host_id": "local",
                "project_root": "/tmp/repo",
                "rel_path": "src"
            }),
            json!({
                "type": "fs_read",
                "session_key": "local:0ge5z3-crate",
                "rel_path": "README.md",
                "max_bytes": 65536
            }),
            json!({
                "type": "fs_write",
                "host_id": "local",
                "project_root": "/tmp/repo",
                "rel_path": "notes.md",
                "content": "hello",
                "expected_sha256": "abc123"
            }),
            json!({
                "type": "fs_read_image",
                "session_key": "local:0ge5z3-crate",
                "rel_path": "logo.png"
            }),
            json!({
                "type": "fs_catalog",
                "host_id": "local",
                "project_root": "/tmp/repo",
                "max_entries": 5000
            }),
            json!({
                "type": "fs_watch_start",
                "host_id": "local",
                "project_root": "/tmp/repo",
                "paths": ["", "src", "src/main.rs"]
            }),
            json!({
                "type": "fs_watch_update",
                "watch_id": "watch-1",
                "paths": ["", "src"]
            }),
            json!({
                "type": "fs_watch_stop",
                "watch_id": "watch-1"
            }),
            json!({
                "type": "terminal_create",
                "session_key": "local:0ge5z3-crate",
                "cwd": ".workspaces/a",
                "cols": 100,
                "rows": 35
            }),
            json!({
                "type": "terminal_write",
                "terminal_id": "term-1",
                "data": "echo hello\n"
            }),
            json!({
                "type": "terminal_write",
                "terminal_id": "term-1",
                "data_base64": "aGVsbG8K"
            }),
            json!({
                "type": "terminal_resize",
                "terminal_id": "term-1",
                "cols": 120,
                "rows": 40
            }),
            json!({
                "type": "terminal_close",
                "terminal_id": "term-1"
            }),
            json!({
                "type": "terminal_list",
                "session_key": "local:0ge5z3-crate"
            }),
            json!({
                "type": "terminal_attach",
                "terminal_id": "term-1"
            }),
            json!({
                "type": "get_prompt_history",
                "project_path": "/Users/timo/src/polytoken-gui",
                "host_id": "local"
            }),
            json!({
                "type": "append_prompt_history",
                "project_path": "/Users/timo/src/polytoken-gui",
                "text": "Inspect prompt history",
                "host_id": "local"
            }),
        ];

        for raw in cases {
            let req: BridgeRequest = serde_json::from_value(raw.clone()).expect("decodes request");
            let round = serde_json::to_value(&req).expect("encodes request");
            assert_eq!(round, raw);
        }
    }

    #[test]
    fn transcript_turn_interleaved_order_and_bridge_event_roundtrip() {
        let turn_json = json!({
            "kind": "turn",
            "turn_id": "turn-1",
            "prompt_id": "55555555-5555-5555-5555-555555555555",
            "user_prompt": {
                "text": "Inspect the schemas",
                "submitted_at": "2026-12-14T10:48:00Z",
                "images_count": 0
            },
            "pre_answer_prose": ["Let me read the OpenAPI file."],
            "activity_groups": [
                {
                    "group_id": "grp-1",
                    "kind": "read",
                    "label": "Read openapi.json",
                    "metric": "383 KB",
                    "in_progress": false,
                    "items": []
                }
            ],
            "content_order": [
                { "prose_index": 0 },
                { "group_id": "grp-1" }
            ],
            "final_answer_markdown": null,
            "completion": {
                "state": "completed_collapsed",
                "duration_ms": 1840,
                "superseded_by": "66666666-6666-6666-6666-666666666666"
            }
        });

        // Roundtrips as TranscriptItem
        let item: TranscriptItem =
            serde_json::from_value(turn_json.clone()).expect("decodes TranscriptItem::Turn");
        assert_eq!(serde_json::to_value(&item).expect("encodes"), turn_json);

        // Also roundtrips inside BridgeEvent::SessionTurnDelta WITH `"kind": "turn"` intact!
        let ev_json = json!({
            "type": "session_turn_delta",
            "session_key": "local:0ge5z3-crate",
            "turn": turn_json,
            "fyi_updates": ["Reading schemas"],
            "queued_inputs": [{ "id": "q-1", "preview": "Next task" }]
        });
        let ev: BridgeEvent =
            serde_json::from_value(ev_json.clone()).expect("decodes BridgeEvent");
        assert_eq!(serde_json::to_value(&ev).expect("encodes"), ev_json);
    }

    #[test]
    fn archive_session_response_boolean_discriminator_roundtrips() {
        let session = sample_session_summary();
        let rejected = ArchiveSessionResponse::ActiveWorkUnconfirmed {
            reason: ArchiveRejectReason::ActiveWorkUnconfirmed,
            archive_risk: session.archive_risk.clone(),
            session: session.clone(),
        };
        let rej_val = serde_json::to_value(&rejected).expect("serializes rejected");
        assert_eq!(rej_val["accepted"], false);
        assert_eq!(rej_val["reason"], "active_work_unconfirmed");
        let parsed_rej: ArchiveSessionResponse =
            serde_json::from_value(rej_val).expect("deserializes rejected");
        assert_eq!(parsed_rej, rejected);

        let accepted = ArchiveSessionResponse::Accepted {
            archived: ArchivedSessionEntry {
                undo_token: "undo-123".to_string(),
                session_key: session.session_key.clone(),
                host_id: session.host_id.clone(),
                session_id: session.session_id.clone(),
                project_path: session.project_path.clone(),
                project_name: session.project_name.clone(),
                title: session.title.clone(),
                archived_at_ms: 1_765_709_600_000,
                stop_outcome: ArchiveStopOutcome::Stopped,
                stop_detail: None,
            },
            sessions: vec![],
            archived_recent: vec![],
        };
        let acc_val = serde_json::to_value(&accepted).expect("serializes accepted");
        assert_eq!(acc_val["accepted"], true);
        let parsed_acc: ArchiveSessionResponse =
            serde_json::from_value(acc_val).expect("deserializes accepted");
        assert_eq!(parsed_acc, accepted);
    }

    #[test]
    fn stream_frame_variants_roundtrip() {
        let cases = vec![
            (
                StreamFrame::Bytes {
                    seq: 1,
                    data_base64: "aGVsbG8=".to_string(),
                },
                json!({ "kind": "bytes", "seq": 1, "data_base64": "aGVsbG8=" }),
            ),
            (
                StreamFrame::Json {
                    seq: 2,
                    data: json!({ "path": "src/main.rs", "event": "modified" }),
                },
                json!({ "kind": "json", "seq": 2, "data": { "path": "src/main.rs", "event": "modified" } }),
            ),
            (
                StreamFrame::Overflow { seq: 10, dropped: 7 },
                json!({ "kind": "overflow", "seq": 10, "dropped": 7 }),
            ),
            (
                StreamFrame::Closed {
                    seq: 11,
                    reason: Some("eof".to_string()),
                },
                json!({ "kind": "closed", "seq": 11, "reason": "eof" }),
            ),
            (
                StreamFrame::Closed {
                    seq: 12,
                    reason: None,
                },
                json!({ "kind": "closed", "seq": 12 }),
            ),
        ];

        for (frame, expected) in cases {
            let encoded = serde_json::to_value(&frame).expect("encodes StreamFrame");
            assert_eq!(encoded, expected);
            let decoded: StreamFrame =
                serde_json::from_value(encoded).expect("decodes StreamFrame");
            assert_eq!(decoded, frame);
            assert_eq!(decoded.seq(), frame.seq());
        }
    }

    #[test]
    fn workbench_tabs_namespace_and_backward_compat_store_roundtrip() {
        let req_json = json!({
            "type": "put_client_store_entry",
            "namespace": "workbench_tabs",
            "key": "local:0ge5z3-crate",
            "value": {
                "open": true,
                "active_tab_id": "jj",
                "tabs": [
                    { "id": "jj", "kind": "diff", "title": "Diff", "scroll_top": 120.5 },
                    { "id": "file:art-1", "kind": "artifact", "title": "report.html", "scroll_top": 0.0 }
                ]
            }
        });
        let req: BridgeRequest =
            serde_json::from_value(req_json.clone()).expect("decodes workbench_tabs request");
        assert_eq!(serde_json::to_value(&req).expect("encodes"), req_json);

        let wb: SessionWorkbenchState = serde_json::from_value(req_json["value"].clone())
            .expect("decodes SessionWorkbenchState");
        assert!(wb.open);
        assert_eq!(wb.active_tab_id.as_deref(), Some("jj"));
        assert_eq!(wb.tabs.len(), 2);
        assert_eq!(wb.tabs[0].kind, WorkbenchTabKind::Diff);

        // Legacy client-store.json without `workbench_tabs` loads cleanly with default empty map.
        let legacy_store = json!({
            "prompt_drafts": {},
            "interview_drafts": {},
            "view_strips": {},
            "preferences": {}
        });
        let snap: ClientStoreSnapshot =
            serde_json::from_value(legacy_store).expect("decodes legacy ClientStoreSnapshot");
        assert!(snap.workbench_tabs.is_empty());
    }

    #[test]
    fn resolve_transcript_paths_request_and_response_roundtrip() {
        let req_json = json!({
            "type": "resolve_transcript_paths",
            "session_key": "local:0ge5z3-crate",
            "turn_index": 2,
            "prompt_id": "prompt-2",
            "candidates": ["notes.md", "src/long_file.ts:40:5"]
        });
        let req: BridgeRequest =
            serde_json::from_value(req_json.clone()).expect("decodes resolve_transcript_paths");
        assert_eq!(serde_json::to_value(&req).expect("encodes"), req_json);

        let literal_req_json = json!({
            "type": "resolve_transcript_paths",
            "session_key": "local:0ge5z3-crate",
            "candidates": ["/tmp/report/report.md:12"],
            "literal": true
        });
        let literal_req: BridgeRequest = serde_json::from_value(literal_req_json.clone())
            .expect("decodes literal resolve_transcript_paths");
        assert_eq!(
            serde_json::to_value(&literal_req).expect("encodes"),
            literal_req_json
        );

        let resp_json = json!({
            "matches": [
                {
                    "candidate": "notes.md",
                    "best": {
                        "rel_path": ".workspaces/a/notes.md",
                        "abs_path": "/tmp/repo/.workspaces/a/notes.md",
                        "source": "turn_write_target",
                        "workspace": "a"
                    },
                    "alternatives": [
                        {
                            "rel_path": "notes.md",
                            "abs_path": "/tmp/repo/notes.md",
                            "source": "catalog"
                        }
                    ]
                }
            ]
        });
        let resp: ResolveTranscriptPathsResponse =
            serde_json::from_value(resp_json.clone()).expect("decodes response");
        assert_eq!(serde_json::to_value(&resp).expect("encodes"), resp_json);
    }

    #[test]
    fn search_conversations_request_and_response_roundtrip() {
        let req_json = json!({
            "type": "search_conversations",
            "query": "latency spike",
            "limit": 20
        });
        let req: BridgeRequest =
            serde_json::from_value(req_json.clone()).expect("decodes search_conversations");
        assert_eq!(serde_json::to_value(&req).expect("encodes"), req_json);

        let stream_req_json = json!({
            "type": "search_conversations",
            "query": "latency spike",
            "limit": 20,
            "request_stream": "palette:stream-1"
        });
        let stream_req: BridgeRequest = serde_json::from_value(stream_req_json.clone())
            .expect("decodes search_conversations with request_stream");
        assert_eq!(
            serde_json::to_value(&stream_req).expect("encodes"),
            stream_req_json
        );

        let resp_json = json!({
            "hits": [
                {
                    "session_id": "0fxtr0-wave4",
                    "session_key": "local:0fxtr0-wave4",
                    "title": "Latency dashboard review",
                    "project_cwd": "/tmp/repo",
                    "turn_index": 1,
                    "prompt_id": "prompt-2",
                    "role": "assistant",
                    "snippet": "Investigating the latency spike in worker pool",
                    "matched_text": "latency spike"
                }
            ],
            "warnings": ["session bad-log: unsupported log.jsonl format version 99"]
        });
        let resp: SearchConversationsResponse =
            serde_json::from_value(resp_json.clone()).expect("decodes search response");
        assert_eq!(serde_json::to_value(&resp).expect("encodes"), resp_json);
    }

    #[test]
    fn desktop_notification_and_preferences_roundtrip() {
        let req_json = json!({
            "type": "show_desktop_notification",
            "title": "Build finished",
            "subtitle": "Completed",
            "body": "Turn completed in polytoken-gui",
            "session_key": "local:abc",
            "sound": "Glass",
            "require_interaction": false
        });
        let req: BridgeRequest =
            serde_json::from_value(req_json.clone()).expect("decodes show_desktop_notification");
        assert_eq!(serde_json::to_value(&req).expect("encodes"), req_json);

        let clear_json = json!({
            "type": "clear_session_notifications",
            "session_key": "local:abc"
        });
        let clear_req: BridgeRequest = serde_json::from_value(clear_json.clone())
            .expect("decodes clear_session_notifications");
        assert_eq!(serde_json::to_value(&clear_req).expect("encodes"), clear_json);

        let preview_json = json!({
            "type": "preview_notification_sound",
            "sound": "Glass"
        });
        let preview_req: BridgeRequest = serde_json::from_value(preview_json.clone())
            .expect("decodes preview_notification_sound");
        assert_eq!(
            serde_json::to_value(&preview_req).expect("encodes"),
            preview_json
        );

        let resp = ShowDesktopNotificationResponse {
            delivered_native: true,
        };
        let encoded = serde_json::to_value(&resp).expect("encodes response");
        assert_eq!(encoded, json!({ "delivered_native": true }));

        assert_eq!(
            serde_json::to_value(ClearSessionNotificationsResponse { cleared: true })
                .expect("encodes clear response"),
            json!({ "cleared": true })
        );
        assert_eq!(
            serde_json::to_value(PreviewNotificationSoundResponse { played: true })
                .expect("encodes preview response"),
            json!({ "played": true })
        );

        let prefs_json = json!({
            "notifications_turn_mode": "always",
            "notifications_permissions_enabled": false,
            "notifications_questions_enabled": true,
            "notifications_sound": "Ping",
            "prevent_sleep_while_running": true,
            "bundle_polytome_skills": false
        });
        let partial: PartialClientPreferences =
            serde_json::from_value(prefs_json.clone()).expect("decodes partial prefs");
        assert_eq!(serde_json::to_value(&partial).expect("encodes"), prefs_json);

        let mut prefs = ClientPreferences::default();
        assert_eq!(prefs.bundle_polytome_skills, None);
        prefs.bundle_polytome_skills = partial.bundle_polytome_skills;
        let decoded: ClientPreferences = serde_json::from_value(json!(prefs)).unwrap();
        assert_eq!(decoded.bundle_polytome_skills, Some(false));

        let activated_json = json!({
            "type": "notification_activated",
            "session_key": "local:abc"
        });
        let activated: BridgeEvent =
            serde_json::from_value(activated_json.clone()).expect("decodes notification_activated");
        assert_eq!(
            serde_json::to_value(&activated).expect("encodes"),
            activated_json
        );

        let watcher_status_json = json!({
            "type": "config_watcher_status",
            "active": false,
            "config_path": "/tmp/cfg/config.yaml",
            "error": "watch limit exceeded"
        });
        let watcher_status: BridgeEvent = serde_json::from_value(watcher_status_json.clone())
            .expect("decodes config_watcher_status");
        assert_eq!(
            serde_json::to_value(&watcher_status).expect("encodes"),
            watcher_status_json
        );
    }

    #[test]
    fn open_in_editor_and_terminal_roundtrip() {
        let editor_json = json!({
            "type": "open_in_editor",
            "host_id": "local",
            "root": "/tmp/repo",
            "rel_path": "src/main.rs",
            "line": 42,
            "editor": "cursor"
        });
        let editor_req: BridgeRequest =
            serde_json::from_value(editor_json.clone()).expect("decodes open_in_editor");
        assert_eq!(
            serde_json::to_value(&editor_req).expect("encodes"),
            editor_json
        );

        let editor_min_json = json!({
            "type": "open_in_editor",
            "host_id": "ssh:devbox",
            "root": "/home/dev/repo",
            "rel_path": "README.md"
        });
        let editor_min_req: BridgeRequest =
            serde_json::from_value(editor_min_json.clone()).expect("decodes minimal open_in_editor");
        assert_eq!(
            serde_json::to_value(&editor_min_req).expect("encodes"),
            editor_min_json
        );

        let term_json = json!({
            "type": "open_in_terminal",
            "host_id": "local",
            "root": "/tmp/repo",
            "rel_path": "src/main.rs"
        });
        let term_req: BridgeRequest =
            serde_json::from_value(term_json.clone()).expect("decodes open_in_terminal");
        assert_eq!(serde_json::to_value(&term_req).expect("encodes"), term_json);

        let term_root_json = json!({
            "type": "open_in_terminal",
            "host_id": "local",
            "root": "/tmp/repo"
        });
        let term_root_req: BridgeRequest = serde_json::from_value(term_root_json.clone())
            .expect("decodes open_in_terminal without rel_path");
        assert_eq!(
            serde_json::to_value(&term_root_req).expect("encodes"),
            term_root_json
        );
    }

    #[test]
    fn export_session_roundtrip() {
        let html_json = json!({
            "type": "export_session",
            "session_key": "local:sess-1",
            "format": "html"
        });
        let html_req: BridgeRequest =
            serde_json::from_value(html_json.clone()).expect("decodes html export_session");
        assert_eq!(serde_json::to_value(&html_req).expect("encodes"), html_json);

        let tar_json = json!({
            "type": "export_session",
            "session_key": "local:sess-1",
            "format": "tar"
        });
        let tar_req: BridgeRequest =
            serde_json::from_value(tar_json.clone()).expect("decodes tar export_session");
        assert_eq!(serde_json::to_value(&tar_req).expect("encodes"), tar_json);

        let default_req: BridgeRequest = serde_json::from_value(json!({
            "type": "export_session",
            "session_key": "local:sess-1"
        }))
        .expect("decodes default format export_session");
        assert_eq!(default_req, html_req);

        let resp_json = json!({
            "saved_path": "/tmp/exports/sess-1.tar.gz",
            "format": "tar"
        });
        let resp: ExportSessionResponse =
            serde_json::from_value(resp_json.clone()).expect("decodes ExportSessionResponse");
        assert_eq!(serde_json::to_value(&resp).expect("encodes"), resp_json);
    }

    #[test]
    fn updater_requests_and_events_roundtrip() {
        for (req, expected) in [
            (
                BridgeRequest::GetUpdateState,
                json!({ "type": "get_update_state" }),
            ),
            (
                BridgeRequest::CheckForUpdate,
                json!({ "type": "check_for_update" }),
            ),
            (
                BridgeRequest::InstallUpdate,
                json!({ "type": "install_update" }),
            ),
            (
                BridgeRequest::CommitUpdateInstall,
                json!({ "type": "commit_update_install" }),
            ),
            (
                BridgeRequest::AbortUpdateInstall {
                    reason: Some("persistence failed".to_string()),
                },
                json!({ "type": "abort_update_install", "reason": "persistence failed" }),
            ),
        ] {
            let encoded = serde_json::to_value(&req).expect("encodes updater request");
            assert_eq!(encoded, expected);
            let decoded: BridgeRequest =
                serde_json::from_value(expected).expect("decodes updater request");
            assert_eq!(decoded, req);
        }

        let snapshot = UpdateStateSnapshot {
            state_revision: 7,
            current_version: "0.1.0".to_string(),
            commit_sha: Some("abc1234".to_string()),
            status: UpdateStatus::Downloading,
            disabled_reason: None,
            target_version: Some("0.1.1".to_string()),
            progress_percent: Some(42),
            downloaded_bytes: Some(420_000),
            total_bytes: Some(1_000_000),
            error: None,
        };
        let event = BridgeEvent::UpdateStateChanged {
            state: snapshot.clone(),
        };
        let expected_event = json!({
            "type": "update_state_changed",
            "state": {
                "state_revision": 7,
                "current_version": "0.1.0",
                "commit_sha": "abc1234",
                "status": "downloading",
                "target_version": "0.1.1",
                "progress_percent": 42,
                "downloaded_bytes": 420_000,
                "total_bytes": 1_000_000
            }
        });
        let encoded_event = serde_json::to_value(&event).expect("encodes update_state_changed");
        assert_eq!(encoded_event, expected_event);
        let decoded_event: BridgeEvent =
            serde_json::from_value(expected_event).expect("decodes update_state_changed");
        assert_eq!(decoded_event, event);

        for (status, wire) in [
            (UpdateStatus::Disabled, "disabled"),
            (UpdateStatus::Idle, "idle"),
            (UpdateStatus::Checking, "checking"),
            (UpdateStatus::Available, "available"),
            (UpdateStatus::Downloading, "downloading"),
            (UpdateStatus::ReadyToInstall, "ready_to_install"),
            (UpdateStatus::Installing, "installing"),
            (UpdateStatus::Error, "error"),
        ] {
            assert_eq!(serde_json::to_value(status).unwrap(), json!(wire));
            assert_eq!(
                serde_json::from_value::<UpdateStatus>(json!(wire)).unwrap(),
                status
            );
        }
    }

    #[test]
    fn harness_type_round_trips_and_omits_when_none() {
        let mut summary = sample_session_summary();
        let encoded_none = serde_json::to_value(&summary).expect("encodes summary without harness_type");
        assert!(encoded_none.get("harness_type").is_none());

        summary.harness_type = Some("tui".to_string());
        let encoded_some = serde_json::to_value(&summary).expect("encodes summary with harness_type");
        assert_eq!(encoded_some.get("harness_type"), Some(&json!("tui")));
        let decoded: SessionSummary =
            serde_json::from_value(encoded_some).expect("decodes summary with harness_type");
        assert_eq!(decoded.harness_type.as_deref(), Some("tui"));

        let header_json = json!({
            "title": "CLI Session",
            "title_is_manual": false,
            "starred": false,
            "cwd": "/tmp/proj",
            "project_cwd": "/tmp/proj",
            "active_facet": "execute",
            "active_model": "sonnet",
            "permission_monitor": "default",
            "notification_autodrain": false,
            "harness_type": "cli"
        });
        let header: SessionHeaderState =
            serde_json::from_value(header_json).expect("decodes header with harness_type");
        assert_eq!(header.harness_type.as_deref(), Some("cli"));
        assert_eq!(
            serde_json::to_value(&header).expect("encodes header").get("harness_type"),
            Some(&json!("cli"))
        );
    }
}

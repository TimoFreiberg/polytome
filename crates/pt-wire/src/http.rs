//! Polytoken 0.10.6 HTTP payloads. Raw subagent messages have their own
//! discriminators and unbounded content, separate from public session history.
use crate::{join_field_path, WireIssueCollector, WireStrict};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ClientContextRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub harness_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub orchestrators: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ClientContextResponse {
    pub harness_type: String,
    pub orchestrators: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MessageUserKind {
    Human,
    Reiterated,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JobOutputChannel {
    Stdout,
    Stderr,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ParentKind {
    Subagent,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ServiceKind {
    Running,
    Restarting,
    Stopped,
    Failed,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JobSnapshot {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command_line: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub copy_url: Option<String>,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_tool: Option<JobSnapshotCurrentTool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expiring: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_chunk_pending: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_turn_started_at: Option<String>,
    pub handle: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_activity_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_group: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_selection: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_channels: Option<Vec<JobOutputChannelSnapshot>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<ParentRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_attempt: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_wait: Option<SnapshotRetryWait>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_state: Option<JobServiceState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stalled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    pub status: JobStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagent_activity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagent_handle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagent_progress: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagent_progress_header: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagent_type: Option<String>,
    pub tool_name: String,
    pub updated_at: String,
    #[serde(flatten, default)]
    pub unknown_fields: BTreeMap<String, Value>,
}
impl WireStrict for JobSnapshot {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
        self.current_tool
            .collect_issues(&join_field_path(prefix, "current_tool"), collector);
        self.output_channels
            .collect_issues(&join_field_path(prefix, "output_channels"), collector);
        self.parent
            .collect_issues(&join_field_path(prefix, "parent"), collector);
        self.retry_wait
            .collect_issues(&join_field_path(prefix, "retry_wait"), collector);
        self.service_state
            .collect_issues(&join_field_path(prefix, "service_state"), collector);
        self.status
            .collect_issues(&join_field_path(prefix, "status"), collector);
    }
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JobOutputChannelSnapshot {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub available: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    pub channel: JobOutputChannel,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tail: Option<String>,
    #[serde(flatten, default)]
    pub unknown_fields: BTreeMap<String, Value>,
}
impl WireStrict for JobOutputChannelSnapshot {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JobSnapshotCurrentTool {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brief: Option<String>,
    pub started_at: String,
    pub tool_name: String,
    #[serde(flatten, default)]
    pub unknown_fields: BTreeMap<String, Value>,
}
impl WireStrict for JobSnapshotCurrentTool {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SnapshotRetryWait {
    pub attempt: u64,
    pub delay_ms: u64,
    pub error_summary: String,
    pub error_type: String,
    pub max_retries: u64,
    #[serde(flatten, default)]
    pub unknown_fields: BTreeMap<String, Value>,
}
impl WireStrict for SnapshotRetryWait {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ParentRef {
    pub handle: String,
    pub r#type: ParentKind,
    #[serde(flatten, default)]
    pub unknown_fields: BTreeMap<String, Value>,
}
impl WireStrict for ParentRef {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JobStatus {
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timed_out_after_secs: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(flatten, default)]
    pub unknown_fields: BTreeMap<String, Value>,
}
impl WireStrict for JobStatus {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JobServiceState {
    pub r#type: ServiceKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max: Option<u64>,
    #[serde(flatten, default)]
    pub unknown_fields: BTreeMap<String, Value>,
}
impl WireStrict for JobServiceState {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModelGroupCatalogEntry {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub candidates: Option<Vec<String>>,
    pub name: String,
    #[serde(flatten, default)]
    pub unknown_fields: BTreeMap<String, Value>,
}
impl WireStrict for ModelGroupCatalogEntry {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModelGroupCatalogV1 {
    pub generation: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub groups: Option<Vec<ModelGroupCatalogEntry>>,
    pub version: u64,
    #[serde(flatten, default)]
    pub unknown_fields: BTreeMap<String, Value>,
}
impl WireStrict for ModelGroupCatalogV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
        self.groups
            .collect_issues(&join_field_path(prefix, "groups"), collector);
    }
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DaemonCatalogModelV1 {
    pub api_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub autonomous_hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edit_format: Option<String>,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<u64>,
    pub name: String,
    pub provider: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_capability: Option<WireModelReasoningCapability>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_options: Option<serde_json::Map<String, Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supports_vision: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_loading: Option<String>,
    #[serde(flatten, default)]
    pub unknown_fields: BTreeMap<String, Value>,
}
impl WireStrict for DaemonCatalogModelV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
        self.reasoning_capability.collect_issues(
            &join_field_path(prefix, "reasoning_capability"),
            collector,
        );
    }
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AvailableModelEntry {
    pub label: String,
    pub name: String,
    pub reasoning: WireModelReasoningCapability,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recommend_autonomous_mode: Option<bool>,
    #[serde(flatten, default)]
    pub unknown_fields: BTreeMap<String, Value>,
}
impl WireStrict for AvailableModelEntry {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
        self.reasoning
            .collect_issues(&join_field_path(prefix, "reasoning"), collector);
    }
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VfsIndexEntry {
    pub is_dir: bool,
    pub name: String,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VfsIndexResponse {
    pub entries: Vec<VfsIndexEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VfsContentResponse {
    pub content: String,
    pub path: String,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PublicAttachmentChunkV1 {
    pub artifact_id: String,
    pub data_base64: String,
    pub media_type: String,
    pub offset: u64,
    pub total_length: u64,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct JobOutputPage {
    pub channel: JobOutputChannel,
    pub content: String,
    pub handle: String,
    pub limit: u64,
    pub offset: u64,
    pub total: u64,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ToolResult {
    pub content: ToolResultContent,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_error: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live_display: Option<serde_json::Map<String, Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub returned_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    pub tool_use_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub write_target: Option<String>,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ThinkingRunDuration {
    pub duration_ms: u64,
    pub first_block_index: u64,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ToolResultImage {
    pub data: String,
    pub media_type: String,
    pub text_fallback: String,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, tag = "type", rename_all = "snake_case")]
pub enum Message {
    SessionLifecycle {
        emitted_at: String,
        kind: String,
        session_id: String,
    },
    User {
        content: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        emitted_at: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        kind: Option<MessageUserKind>,
        prompt_id: String,
    },
    Assistant {
        blocks: Vec<ContentBlock>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        emitted_at: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        harness_generated: Option<bool>,
        prompt_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        thinking_run_durations: Option<Vec<ThinkingRunDuration>>,
    },
    ToolResult {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        emitted_at: Option<String>,
        prompt_id: String,
        results: Vec<ToolResult>,
    },
    StateUpdate {
        delta: serde_json::Map<String, Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        emitted_at: Option<String>,
    },
    FacetSwitch {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        emitted_at: Option<String>,
        from_facet: String,
        prompt_id: String,
        to_facet: String,
    },
    ModelSwitch {
        emitted_at: String,
        from_model: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        from_reasoning_effort: Option<String>,
        to_model: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        to_reasoning_effort: Option<String>,
    },
    ModelSwitchV1 {
        emitted_at: String,
        selection: serde_json::Map<String, Value>,
    },
    ModelSwitchV2 {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        edit_format_snapshot: Option<serde_json::Map<String, Value>>,
        emitted_at: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        facet_from: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        facet_to: Option<String>,
        selection: serde_json::Map<String, Value>,
    },
    ModelOptionsChangedV1 {
        action: serde_json::Map<String, Value>,
        emitted_at: String,
        selection: serde_json::Map<String, Value>,
    },
    PermissionModeSwitchV1 {
        emitted_at: String,
        monitor: serde_json::Map<String, Value>,
        source: String,
    },
    McpServerSwitchV1 {
        action_seq: u64,
        enabled: bool,
        server_name: String,
        switched_at: String,
    },
    RewindReaskDisclosureV1 {
        correlation_id: String,
        emitted_at: String,
        question_call_id: String,
        rewound_to_index: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rewound_to_prompt_id: Option<String>,
    },
    ModelRoutingV1 {
        emitted_at: String,
        snapshot: serde_json::Map<String, Value>,
    },
    ContextCleared {
        emitted_at: String,
        facet: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        plan_path: Option<String>,
    },
    Notification {
        emitted_at: String,
        notifications: Vec<serde_json::Map<String, Value>>,
    },
    PluginCardV1 {
        emitted_at: String,
        id: String,
        markdown: String,
        plugin: String,
    },
    CompactionFencepost {
        compaction_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        compaction_projection: Option<serde_json::Map<String, Value>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        compaction_prompt: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        continuation_prompt: Option<String>,
        emitted_at: String,
        reattachment: serde_json::Map<String, Value>,
        summary: String,
    },
    NativeCompactionBoundaryV1 {
        boundary: serde_json::Map<String, Value>,
    },
    PortableContextTransitionV1 {
        transition: serde_json::Map<String, Value>,
    },
    NativeMeasurementMarkerV1 {
        marker: serde_json::Map<String, Value>,
    },
    NativeMeasurementObservationV1 {
        observation: serde_json::Map<String, Value>,
    },
    ToolExposureReminder {
        emitted_at: String,
        text: String,
    },
    SystemReminder {
        reminder: serde_json::Map<String, Value>,
    },
    ClassifierDecision {
        call_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        command: Option<String>,
        emitted_at: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        explanation: Option<String>,
        outcome: String,
        prompt_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        risk_level: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        subagent_handle: Option<String>,
        tool_name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        user_permissiveness_level: Option<String>,
    },
    ClassifierDecisionV1 {
        call_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        command: Option<String>,
        emitted_at: String,
        explanation: String,
        outcome: String,
        prompt_id: String,
        risk_level: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        subagent_handle: Option<String>,
        tool_name: String,
        user_permissiveness_level: String,
    },
    ImageReference {
        data: String,
        emitted_at: String,
        file_size_bytes: u64,
        media_type: String,
        path: String,
        prompt_id: String,
    },
    SubagentSpawn {
        emitted_at: String,
        handle: String,
        model: String,
        subagent_type: String,
    },
    SubagentSpawnV1 {
        emitted_at: String,
        handle: String,
        model: String,
        selection: serde_json::Map<String, Value>,
        subagent_type: String,
    },
    SubagentSpawnV2 {
        emitted_at: String,
        handle: String,
        launch: serde_json::Map<String, Value>,
        model: String,
        selection: serde_json::Map<String, Value>,
        subagent_type: String,
    },
    InferenceOutcomeV1 {
        emitted_at: String,
        outcome: serde_json::Map<String, Value>,
        prompt_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        subagent_handle: Option<String>,
    },
    TurnOutcomeV1 {
        ended_at: String,
        outcome: String,
        prompt_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        superseded_by: Option<String>,
    },
    SubagentComplete {
        emitted_at: String,
        handle: String,
        outcome: serde_json::Map<String, Value>,
        result_summary: String,
    },
    LocalCommand {
        command: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        emitted_at: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        exit_code: Option<i64>,
        prompt_id: String,
        shared_with_agent: bool,
        stderr: String,
        stdout: String,
    },
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, tag = "type", rename_all = "snake_case")]
pub enum ContentBlock {
    Text {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        presentation: Option<String>,
        text: String,
    },
    ToolUse {
        id: String,
        input: Value,
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        provider_metadata: Option<Value>,
    },
    Thinking {
        signature: String,
        text: String,
    },
    RedactedThinking {
        data: String,
    },
    OpenAiReasoningOpaque {
        data: String,
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        summary: Option<String>,
    },
    CopilotReasoningV1 {
        record: serde_json::Map<String, Value>,
    },
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, untagged)]
pub enum ToolResultContent {
    Text { text: String },
    Blocks { blocks: Vec<ContentBlock> },
    Image { image: ToolResultImage },
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WireModelReasoningCapability {
    NoReasoning {
        #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
        extra: BTreeMap<String, Value>,
    },
    Effort {
        can_disable: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        default_level: Option<String>,
        effort_set: String,
        levels: Vec<String>,
        #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
        extra: BTreeMap<String, Value>,
    },
    Thinking {
        can_disable: bool,
        #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
        extra: BTreeMap<String, Value>,
    },
}

impl WireStrict for WireModelReasoningCapability {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        let extra = match self {
            Self::NoReasoning { extra }
            | Self::Effort { extra, .. }
            | Self::Thinking { extra, .. } => extra,
        };
        collector.record_unknown_fields(prefix, extra);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TuiAttachmentSnapshot {
    pub active_pid: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_process_start_token: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_terminal_label: Option<String>,
    pub expires_at: String,
    pub last_seen_at: String,
    #[serde(flatten, default)]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for TuiAttachmentSnapshot {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TuiAttachmentSnapshotResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active: Option<TuiAttachmentSnapshot>,
    #[serde(flatten, default)]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for TuiAttachmentSnapshotResponse {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
        self.active
            .collect_issues(&join_field_path(prefix, "active"), collector);
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use crate::{
        decode_strict, DaemonCatalogV1, SessionStateSnapshot, UnknownWireReason,
        WireModelReasoningCapability, WireStreamKind,
    };

    #[test]
    fn unknown_reasoning_fields_in_session_state_and_catalog_load_cleanly_with_redacted_diagnostics() {
        // 1. SessionStateSnapshot with unknown fields inside `available_models[0].reasoning`
        let state_raw = json!({
            "active_facet": "default",
            "available_models": [
                {
                    "name": "claude-opus-4-7",
                    "label": "Claude Opus 4.7",
                    "reasoning": {
                        "type": "effort",
                        "can_disable": true,
                        "default_level": "medium",
                        "effort_set": "standard",
                        "levels": ["low", "medium", "high"],
                        "adaptive_budget": {
                            "max_tokens": 32000,
                            "secret_token": "sk-reasoning-secret-123"
                        }
                    }
                },
                {
                    "name": "claude-sonnet-4-6",
                    "label": "Claude Sonnet 4.6",
                    "reasoning": {
                        "type": "thinking",
                        "can_disable": false,
                        "future_flag": true
                    }
                }
            ]
        })
        .to_string();

        let state_decoded =
            decode_strict::<SessionStateSnapshot>(WireStreamKind::HttpResponse, &state_raw)
                .expect("session state snapshot must load despite unknown reasoning fields");

        assert_eq!(state_decoded.value.available_models.len(), 2);
        assert!(matches!(
            &state_decoded.value.available_models[0].reasoning,
            WireModelReasoningCapability::Effort {
                can_disable: true,
                levels,
                extra,
                ..
            } if levels == &vec!["low", "medium", "high"] && extra.contains_key("adaptive_budget")
        ));
        assert_eq!(state_decoded.diagnostics.len(), 1);
        let state_diag = &state_decoded.diagnostics[0];
        assert_eq!(state_diag.reason, UnknownWireReason::UnhandledFields);
        assert!(state_diag
            .unhandled_field_paths
            .contains(&"available_models[0].reasoning.adaptive_budget".to_string()));
        assert!(state_diag
            .unhandled_field_paths
            .contains(&"available_models[0].reasoning.adaptive_budget.max_tokens".to_string()));
        assert!(state_diag
            .unhandled_field_paths
            .contains(&"available_models[0].reasoning.adaptive_budget.secret_token".to_string()));
        assert!(state_diag
            .unhandled_field_paths
            .contains(&"available_models[1].reasoning.future_flag".to_string()));
        assert!(
            !state_diag.raw_json.contains("sk-reasoning-secret-123"),
            "diagnostic must redact secret values: {}",
            state_diag.raw_json
        );

        // 2. DaemonCatalogV1 with unknown fields inside `models[0].reasoning_capability`
        let catalog_raw = json!({
            "version": 1,
            "daemon_epoch": "epoch-1",
            "catalog_revision": "rev-1",
            "models": [
                {
                    "name": "gpt-5",
                    "label": "GPT-5",
                    "provider": "openai",
                    "api_type": "responses",
                    "reasoning_capability": {
                        "type": "no_reasoning",
                        "future_mode": "auto",
                        "api_key_hint": "sk-catalog-secret-456"
                    }
                }
            ]
        })
        .to_string();

        let catalog_decoded =
            decode_strict::<DaemonCatalogV1>(WireStreamKind::HttpResponse, &catalog_raw)
                .expect("daemon catalog must load despite unknown reasoning_capability fields");

        assert_eq!(catalog_decoded.value.models.len(), 1);
        assert_eq!(catalog_decoded.diagnostics.len(), 1);
        let cat_diag = &catalog_decoded.diagnostics[0];
        assert_eq!(cat_diag.reason, UnknownWireReason::UnhandledFields);
        assert!(cat_diag
            .unhandled_field_paths
            .contains(&"models[0].reasoning_capability.future_mode".to_string()));
        assert!(cat_diag
            .unhandled_field_paths
            .contains(&"models[0].reasoning_capability.api_key_hint".to_string()));
        assert!(
            !cat_diag.raw_json.contains("sk-catalog-secret-456"),
            "diagnostic must redact secret values: {}",
            cat_diag.raw_json
        );
    }
}

//! Deterministic projection of daemon wire data into the shared bridge view model.

mod compaction;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use pt_bridge::{
    ActivityRowKind, ActivePlanSnapshot, ArchiveRiskSummary, ArtifactEntry, ArtifactKind,
    ArtifactSource, BridgeEvent, CatalogFacetEntry, CatalogMcpServerEntry, CatalogModelEntry,
    CatalogModelGroupEntry, CatalogNamedEntry, CatalogPluginEntry, ContextUsageGauge,
    DeterministicActivityGroup, DiffPreviewLineSummary, DiffPreviewSummary, EvidenceEntry,
    EvidenceKind, FlaggedFileEntry, HeaderGoalSummary, HostId, InterrogativeKindTag,
    JobSummary, LifecycleMarkerItem, LifecycleMarkerType, LoadOlderHistoryResponse,
    PendingInterrogative, PluginSurfaceEntry,
    QueuedInputPreview, SessionActivitySummary, SessionAttachedState, SessionCatalogState,
    SessionErrorDomain, SessionHeaderState, SessionKey, SessionLifecycleState,
    SessionReloadStatus, SessionSummary,
    SessionViewSnapshot, SnapshotReplaceReason, SystemNoticeKind, TodoEntry, ToolInvocationDetail,
    ToolInvocationStatus, TranscriptItem, TranscriptTurn, TurnCompletionState,
    TurnContentOrderItem, TurnKindTag, UnknownWireDiagnostic, UserPromptAttachment,
    UserPromptSummary, WaitingInterrogativeSummary, WarmCacheStatus,
};
use pt_wire::{
    BlockDeltaPayload, ContentBlockKind, DaemonCatalogV1, DaemonEvent, DaemonEventEnvelope,
    InterrogativeType, PublicBlockV1, PublicHistoryBodyV1, PublicHistoryItemV1,
    PublicHistoryPageV1, PublicInterrogativePreviewV1, PublicToolResultBlockV1,
    PublicToolResultContentV1, SessionStateSnapshot, SessionSyncSnapshotV1, SyncRecordKindV1,
    SyncRecordV1, ToolCallDaemonEvent, ToolResultDaemonEvent, WireStreamKind,
};

use crate::activity::{
    classify_turn_outcome, is_generic_turn_failure_message, summarize_systemic_failure,
    ActivityTransition, SessionActivityMachine, TurnOutcomeClass,
};
use crate::client::Fetched;
use crate::evidence::{filter_contained_evidence, merge_reopened_evidence, ProjectContainment};
use crate::reload::{
    parse_reload_response, redact_reload_decode_diagnostic, redact_reload_event_diagnostics,
    reload_status_from_error, reload_status_from_response, reload_status_from_unknown_event,
    reload_status_waiting_for_idle,
};
use crate::scratch_mentions::ScratchMentions;

/// Session identity and lifecycle metadata supplied by the host/fleet layer.
#[derive(Debug, Clone)]
pub struct SessionMetadata {
    pub session_key: SessionKey,
    pub host_id: HostId,
    pub remote_host_label: Option<String>,
    pub session_id: String,
    pub project_path: String,
    pub project_name: String,
    pub started_at: Option<String>,
    pub last_active_at_ms: Option<u64>,
    pub last_user_prompt_at_ms: Option<u64>,
    pub harness_type: Option<String>,
    pub lifecycle: SessionLifecycleState,
}

impl SessionMetadata {
    pub fn local(session_id: impl Into<String>, project_path: impl Into<String>) -> Self {
        let session_id = session_id.into();
        let project_path = project_path.into();
        let project_name = project_path
            .trim_end_matches('/')
            .rsplit('/')
            .next()
            .unwrap_or(&project_path)
            .to_string();
        Self {
            session_key: format!("local:{session_id}"),
            host_id: "local".to_string(),
            remote_host_label: None,
            session_id,
            project_path,
            project_name,
            started_at: None,
            last_active_at_ms: None,
            last_user_prompt_at_ms: None,
            harness_type: None,
            lifecycle: SessionLifecycleState::Live,
        }
    }
}

/// Fallback timestamps extracted from a local `sessions-v1/<id>/log.jsonl` file.
///
/// In Polytoken `0.10.6+`, `public_payload.item.emitted_at` is `None` on
/// `assistant_message` records and `turn_outcome_v1` is `non_public`, while the
/// outer log envelope carries `committed_at` and `message` carries `ended_at`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HistoryTimestampFallbacks {
    /// Outer `committed_at` (epoch ms) keyed by `(raw_index, lineage)`.
    pub item_committed_at_ms: HashMap<(u64, String), i64>,
    /// `turn_outcome_v1` `ended_at` (or outer `committed_at`) in epoch ms, keyed by `prompt_id`.
    pub turn_ended_at_ms: HashMap<String, i64>,
}

/// Returns `true` if `history_items` contains any turn or message missing
/// timestamps that a local `log.jsonl` can enrich.
pub fn needs_log_timestamp_fallback(items: &[PublicHistoryItemV1]) -> bool {
    if items.is_empty() {
        return false;
    }
    let mut turns_with_messages: HashSet<&str> = HashSet::new();
    let mut turns_with_outcomes: HashSet<&str> = HashSet::new();
    for item in items {
        match &item.body {
            PublicHistoryBodyV1::UserMessage(_) | PublicHistoryBodyV1::AssistantMessage(_) => {
                if item.emitted_at.is_none() {
                    return true;
                }
                if let Some(pid) = item.prompt_id.as_deref() {
                    turns_with_messages.insert(pid);
                }
            }
            PublicHistoryBodyV1::TurnOutcomeV1(body) => {
                turns_with_outcomes.insert(body.prompt_id.as_str());
            }
            _ => {}
        }
    }
    turns_with_messages
        .iter()
        .any(|pid| !turns_with_outcomes.contains(pid))
}

/// Extract fallback timestamps from a local Polytoken `log.jsonl` byte stream.
///
/// Best-effort: streams line-by-line via `read_until(b'\n')` and skips blank,
/// malformed, or partially-written lines (including truncated multibyte UTF-8
/// tails from concurrent daemon appends) without failing or loading the entire
/// file into a single `String`.
pub fn extract_log_jsonl_timestamps_from_reader<R: std::io::BufRead>(
    mut reader: R,
) -> HistoryTimestampFallbacks {
    let mut out = HistoryTimestampFallbacks::default();
    let mut line_buf = Vec::new();
    loop {
        line_buf.clear();
        match reader.read_until(b'\n', &mut line_buf) {
            Ok(0) => break,
            Ok(_) => {}
            Err(_) => break,
        }
        if line_buf.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let Ok(val) = serde_json::from_slice::<serde_json::Value>(&line_buf) else {
            continue;
        };
        let Some(obj) = val.as_object() else {
            continue;
        };
        let committed_at_ms = obj
            .get("committed_at")
            .and_then(serde_json::Value::as_str)
            .and_then(parse_rfc3339_ms);
        let outer_index = obj.get("index").and_then(serde_json::Value::as_u64);
        let outer_lineage = obj
            .get("lineage")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("");
        let outer_prompt_id = obj
            .get("prompt_id")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());

        if let Some(payload_obj) = obj
            .get("public_payload")
            .and_then(serde_json::Value::as_object)
        {
            if payload_obj.get("state").and_then(serde_json::Value::as_str) == Some("present") {
                if let Some(item_obj) = payload_obj
                    .get("item")
                    .and_then(serde_json::Value::as_object)
                {
                    let raw_index = item_obj
                        .get("raw_index")
                        .and_then(serde_json::Value::as_u64)
                        .or(outer_index);
                    let lineage = item_obj
                        .get("lineage")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or(outer_lineage);
                    let item_emitted_ms = item_obj
                        .get("emitted_at")
                        .and_then(serde_json::Value::as_str)
                        .and_then(parse_rfc3339_ms)
                        .or(committed_at_ms);
                    if let (Some(idx), Some(ms)) = (raw_index, item_emitted_ms) {
                        out.item_committed_at_ms
                            .insert((idx, lineage.to_string()), ms);
                    }
                    if let Some(body) = item_obj
                        .get("body")
                        .and_then(serde_json::Value::as_object)
                    {
                        if body.get("type").and_then(serde_json::Value::as_str)
                            == Some("turn_outcome_v1")
                        {
                            let prompt_id = body
                                .get("prompt_id")
                                .and_then(serde_json::Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .or(outer_prompt_id);
                            let ended_ms = body
                                .get("ended_at")
                                .and_then(serde_json::Value::as_str)
                                .and_then(parse_rfc3339_ms)
                                .or(item_emitted_ms);
                            if let (Some(pid), Some(ms)) = (prompt_id, ended_ms) {
                                out.turn_ended_at_ms.insert(pid.to_string(), ms);
                            }
                        }
                    }
                }
            }
        } else if let (Some(idx), Some(ms)) = (outer_index, committed_at_ms) {
            out.item_committed_at_ms
                .insert((idx, outer_lineage.to_string()), ms);
        }

        // Capture `turn_outcome_v1` from the private `message` payload (marked `non_public`
        // in Polytoken 0.10.6+).
        if let Some(msg_obj) = obj.get("message").and_then(serde_json::Value::as_object) {
            if msg_obj.get("type").and_then(serde_json::Value::as_str) == Some("turn_outcome_v1") {
                let prompt_id = msg_obj
                    .get("prompt_id")
                    .and_then(serde_json::Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .or(outer_prompt_id);
                let ended_ms = msg_obj
                    .get("ended_at")
                    .and_then(serde_json::Value::as_str)
                    .and_then(parse_rfc3339_ms)
                    .or(committed_at_ms);
                if let (Some(pid), Some(ms)) = (prompt_id, ended_ms) {
                    out.turn_ended_at_ms.insert(pid.to_string(), ms);
                }
            }
        }
    }
    out
}

/// Extract fallback timestamps from a local Polytoken `log.jsonl` file on disk
/// by streaming bytes through a `BufReader`.
pub fn extract_log_jsonl_timestamps_from_path(path: &std::path::Path) -> HistoryTimestampFallbacks {
    let Ok(file) = std::fs::File::open(path) else {
        return HistoryTimestampFallbacks::default();
    };
    extract_log_jsonl_timestamps_from_reader(std::io::BufReader::new(file))
}

/// Extract fallback timestamps from an in-memory Polytoken `log.jsonl` string.
pub fn extract_log_jsonl_timestamps(raw: &str) -> HistoryTimestampFallbacks {
    extract_log_jsonl_timestamps_from_reader(raw.as_bytes())
}

/// Per-tool-result metadata extracted from internal projected history (`GET /history`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProjectedToolResultMeta {
    pub write_target: Option<String>,
    pub diff_preview: Option<DiffPreviewSummary>,
}

/// Default number of whole turns materialized in `SessionViewSnapshot` on baseline/resync.
pub const DEFAULT_SNAPSHOT_WINDOW_TURNS: usize = 50;

/// Default number of preceding whole turns materialized per `LoadOlderHistory` page.
pub const DEFAULT_OLDER_HISTORY_PAGE_TURNS: usize = 50;

/// Default maximum number of reduced turns retained in memory by `SessionReducer`.
pub const DEFAULT_MAX_RETAINED_TURNS: usize = 2_000;

/// Error returned when `SessionReducer::load_older_history` receives a stale or invalid cursor.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum LoadOlderHistoryError {
    #[error("stale or invalid history cursor")]
    StaleCursor,
}

/// Explicit metadata recorded when baseline history loading hits its page cap
/// while the daemon still advertises additional forward pages (`next_page`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BaselineHistoryTruncation {
    pub loaded_items: usize,
    pub total_items: Option<u64>,
    pub max_pages: usize,
    pub continuation_token: String,
}

fn active_turn_id_from_sync(sync: &SessionSyncSnapshotV1) -> Option<String> {
    sync.turn
        .as_ref()
        .filter(|t| t.phase != "idle")
        .map(|turn_state| {
            turn_state
                .prompt_id
                .clone()
                .unwrap_or_else(|| format!("turn-{}", turn_state.generation))
        })
}

/// Returns `true` only when a post-history `/sync` snapshot confirms the daemon is still idle
/// at the exact same `(daemon_epoch, cursor, history.total_items)` as the pre-history `/sync`.
pub fn idle_sync_confirmed_after_history(
    pre_sync: &SessionSyncSnapshotV1,
    post_sync: Option<&SessionSyncSnapshotV1>,
) -> bool {
    let Some(post) = post_sync else {
        return false;
    };
    let post_live_turn = post.turn.as_ref().is_some_and(|t| t.phase != "idle");
    !post_live_turn
        && post.daemon_epoch == pre_sync.daemon_epoch
        && post.cursor == pre_sync.cursor
        && post.history.total_items == pre_sync.history.total_items
}

/// Returns `true` only when a post-history `/sync` snapshot confirms the daemon is still
/// in the same epoch with the same active turn as the pre-history `/sync`.
pub fn active_sync_confirmed_after_history(
    pre_sync: &SessionSyncSnapshotV1,
    post_sync: Option<&SessionSyncSnapshotV1>,
) -> bool {
    let Some(post) = post_sync else {
        return false;
    };
    let Some(pre_turn_id) = active_turn_id_from_sync(pre_sync) else {
        return false;
    };
    let Some(post_turn_id) = active_turn_id_from_sync(post) else {
        return false;
    };
    post.daemon_epoch == pre_sync.daemon_epoch && post_turn_id == pre_turn_id
}

/// One full baseline fetch used to replace the reducer state.
#[derive(Debug, Clone)]
pub struct BaselineInput {
    pub sync: Fetched<SessionSyncSnapshotV1>,
    /// Post-history `/sync` snapshot used to confirm an idle pre-history snapshot before
    /// seeding unresolved turns as finalized or inferring idle turn completion.
    pub post_history_sync: Option<SessionSyncSnapshotV1>,
    pub state: Fetched<SessionStateSnapshot>,
    pub daemon_state: Fetched<DaemonCatalogV1>,
    pub history_items: Vec<PublicHistoryItemV1>,
    pub history_diagnostics: Vec<UnknownWireDiagnostic>,
    pub history_truncation: Option<BaselineHistoryTruncation>,
    pub projected_tool_meta: HashMap<(u64, String), ProjectedToolResultMeta>,
    pub jobs: Vec<JobSummary>,
    pub jobs_diagnostics: Vec<UnknownWireDiagnostic>,
    pub permission_monitor: Option<String>,
    pub notification_autodrain: Option<bool>,
    pub monitor_seq_before: u64,
    pub autodrain_seq_before: u64,
}

#[derive(Debug, Clone)]
enum TranscriptSlot {
    Turn(String),
    Marker(String),
    Unknown(String),
}

#[derive(Debug, Clone)]
enum StepBlock {
    Text(String),
    Tool(String),
}

#[derive(Debug, Clone, Default)]
struct CommittedStep {
    blocks: Vec<StepBlock>,
}

#[derive(Debug, Clone)]
enum LiveSegmentBlock {
    Text {
        block_index: Option<u32>,
        text: String,
        open: bool,
    },
    Tool(String),
}

#[derive(Debug, Clone, Default)]
struct LiveSegment {
    blocks: Vec<LiveSegmentBlock>,
    anchor: Option<u64>,
    has_tools: bool,
    closed: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum LiveFloor {
    #[default]
    Uninitialized,
    FromStart,
    After(Option<u64>),
}

#[derive(Debug, Clone, Default)]
struct LiveOverlay {
    segments: Vec<LiveSegment>,
    floor: LiveFloor,
}

#[derive(Debug, Clone)]
struct StoredTool {
    detail: ToolInvocationDetail,
    committed_input: Option<(serde_json::Value, bool)>,
    live_input: Option<(serde_json::Value, bool)>,
}

#[derive(Debug, Clone, Default)]
struct StoredToolResult {
    content: Option<String>,
    content_from_committed: bool,
    content_truncated: bool,
    is_error: Option<bool>,
    is_error_from_committed: bool,
}

#[derive(Debug, Clone)]
struct TurnTracker {
    turn_id: String,
    turn_index: u64,
    prompt_id: Option<String>,
    generation: Option<u64>,
    user_prompt: Option<UserPromptSummary>,
    committed: BTreeMap<u64, CommittedStep>,
    live: LiveOverlay,
    tools: HashMap<String, StoredTool>,
    tool_results: HashMap<String, StoredToolResult>,
    tool_started_ms: HashMap<String, i64>,
    active_thinking: Option<String>,
    active_thinking_block: Option<u32>,
    active_thinking_bindable: bool,
    started_at_ms: Option<i64>,
    last_activity_ms: Option<i64>,
    last_assistant_emitted_ms: Option<i64>,
    ended_at_ms: Option<i64>,
    completion: TurnCompletionState,
    last_error_message: Option<String>,
    last_error_raw: Option<serde_json::Value>,
    has_outcome: bool,
    inferred_outcome: bool,
}

impl TurnTracker {
    fn new(turn_id: String, turn_index: u64, started_ms: Option<i64>) -> Self {
        let started = started_ms.unwrap_or_else(now_ms);
        Self {
            turn_id,
            turn_index,
            prompt_id: None,
            generation: None,
            user_prompt: None,
            committed: BTreeMap::new(),
            live: LiveOverlay::default(),
            tools: HashMap::new(),
            tool_results: HashMap::new(),
            tool_started_ms: HashMap::new(),
            active_thinking: None,
            active_thinking_block: None,
            active_thinking_bindable: false,
            started_at_ms: started_ms,
            last_activity_ms: None,
            last_assistant_emitted_ms: None,
            ended_at_ms: None,
            completion: TurnCompletionState::InProgress {
                started_at_ms: started,
                phase: None,
            },
            last_error_message: None,
            last_error_raw: None,
            has_outcome: false,
            inferred_outcome: false,
        }
    }

    fn mark_observed_from_start(&mut self) {
        if self.live.floor == LiveFloor::Uninitialized
            && self.committed.is_empty()
            && self.live.segments.is_empty()
        {
            self.live.floor = LiveFloor::FromStart;
        }
    }

    fn close_all_open_text_blocks(&mut self) {
        for seg in &mut self.live.segments {
            for block in &mut seg.blocks {
                if let LiveSegmentBlock::Text { open, .. } = block {
                    *open = false;
                }
            }
        }
    }

    fn invalidate_seeded_continuations(&mut self) {
        self.active_thinking_bindable = false;
        for seg in &mut self.live.segments {
            for block in &mut seg.blocks {
                if let LiveSegmentBlock::Text {
                    block_index: None,
                    open,
                    ..
                } = block
                {
                    *open = false;
                }
            }
        }
    }

    fn begin_live_message(&mut self) {
        self.close_all_open_text_blocks();
        self.invalidate_seeded_continuations();
        if let Some(last) = self.live.segments.last_mut() {
            if last.has_tools {
                last.closed = true;
            }
        }
    }

    fn end_live_message(&mut self) {
        self.close_all_open_text_blocks();
        self.invalidate_seeded_continuations();
        if let Some(last) = self.live.segments.last_mut() {
            if last.has_tools {
                last.closed = true;
            }
        }
    }

    fn touch_activity(&mut self, at_ms: Option<i64>) {
        if let Some(ms) = at_ms {
            self.last_activity_ms = Some(self.last_activity_ms.map_or(ms, |prev| prev.max(ms)));
        }
    }

    fn clear_active_thinking(&mut self) {
        self.active_thinking = None;
        self.active_thinking_block = None;
        self.active_thinking_bindable = false;
    }

    fn set_active_thinking(&mut self, text: &str, bindable: bool) {
        if !text.trim().is_empty() {
            self.active_thinking = Some(text.to_string());
            self.active_thinking_block = None;
            self.active_thinking_bindable = bindable;
        }
    }

    fn finalize_inferred_with(&mut self, completion: TurnCompletionState) -> bool {
        if self.has_outcome || self.inferred_outcome {
            return false;
        }
        self.close_all_open_text_blocks();
        self.clear_active_thinking();
        self.ended_at_ms = self.ended_at_ms.or(self.last_assistant_emitted_ms);
        self.completion = completion;
        self.inferred_outcome = true;
        true
    }

    fn finalize_inferred_completed(&mut self) -> bool {
        if self.has_outcome || self.inferred_outcome {
            return false;
        }
        let elapsed_end = self.ended_at_ms.or(self.last_activity_ms);
        let duration_ms = self.duration_ms(elapsed_end);
        self.finalize_inferred_with(TurnCompletionState::CompletedCollapsed {
            duration_ms,
            superseded_by: None,
        })
    }

    fn reopen_if_inferred(&mut self, fallback_started_ms: i64, phase: Option<String>) {
        if !self.has_outcome && self.inferred_outcome {
            self.inferred_outcome = false;
            self.ended_at_ms = None;
            self.completion = TurnCompletionState::InProgress {
                started_at_ms: self.started_at_ms.unwrap_or(fallback_started_ms),
                phase,
            };
        }
    }

    fn set_started(&mut self, started_ms: i64) {
        if self.started_at_ms.is_none() {
            self.started_at_ms = Some(started_ms);
        }
        self.touch_activity(Some(started_ms));
        if let TurnCompletionState::InProgress {
            started_at_ms, ..
        } = &mut self.completion
        {
            *started_at_ms = self.started_at_ms.unwrap_or(started_ms);
        }
    }

    fn set_phase(&mut self, phase: impl Into<String>) {
        if let TurnCompletionState::InProgress {
            started_at_ms,
            phase: current_phase,
        } = &mut self.completion
        {
            *started_at_ms = self.started_at_ms.unwrap_or(*started_at_ms);
            *current_phase = Some(phase.into());
        }
    }

    fn committed_raw_index_for_call_id(&self, call_id: &str) -> Option<u64> {
        self.committed.iter().find_map(|(&raw_index, step)| {
            step.blocks
                .iter()
                .any(|block| matches!(block, StepBlock::Tool(id) if id == call_id))
                .then_some(raw_index)
        })
    }

    fn ensure_open_tail_segment(&mut self) -> &mut LiveSegment {
        if self.live.floor == LiveFloor::Uninitialized {
            self.live.floor = LiveFloor::After(self.committed.keys().next_back().copied());
        }
        if self
            .live
            .segments
            .last()
            .is_none_or(|seg| seg.has_tools || seg.anchor.is_some())
        {
            self.live.segments.push(LiveSegment::default());
        }
        self.live
            .segments
            .last_mut()
            .expect("tail segment was just pushed")
    }

    fn append_text_delta(&mut self, block_index: u32, text: &str) -> bool {
        if !text.is_empty() {
            self.clear_active_thinking();
        }
        let seg = self.ensure_open_tail_segment();
        if let Some(LiveSegmentBlock::Text { text: buf, .. }) =
            seg.blocks.iter_mut().rev().find(|block| {
                matches!(
                    block,
                    LiveSegmentBlock::Text {
                        block_index: Some(idx),
                        open: true,
                        ..
                    } if *idx == block_index
                )
            })
        {
            buf.push_str(text);
            return !text.is_empty();
        }
        // Bind a trailing open seeded block from sync.active_blocks to the first live delta.
        if let Some(LiveSegmentBlock::Text {
            block_index: idx @ None,
            text: buf,
            open: true,
        }) = seg.blocks.last_mut()
        {
            *idx = Some(block_index);
            buf.push_str(text);
            return !text.is_empty();
        }
        if text.is_empty() {
            return false;
        }
        seg.blocks.push(LiveSegmentBlock::Text {
            block_index: Some(block_index),
            text: text.to_string(),
            open: true,
        });
        true
    }

    fn close_text_block(&mut self, block_index: u32) {
        if let Some(seg) = self.live.segments.last_mut() {
            if !seg.has_tools && seg.anchor.is_none() {
                for block in seg.blocks.iter_mut().rev() {
                    if let LiveSegmentBlock::Text {
                        block_index: Some(idx),
                        open,
                        ..
                    } = block
                    {
                        if *idx == block_index && *open {
                            *open = false;
                            return;
                        }
                    }
                }
                if let Some(LiveSegmentBlock::Text {
                    block_index: None,
                    open,
                    ..
                }) = seg.blocks.last_mut()
                {
                    if *open {
                        *open = false;
                    }
                }
            }
        }
    }

    fn apply_stored_result_to_detail(detail: &mut ToolInvocationDetail, stored: &StoredToolResult) {
        detail.status = if stored.is_error == Some(true) {
            ToolInvocationStatus::Error
        } else {
            ToolInvocationStatus::Ok
        };
        if stored.content.is_some() {
            detail.output_text = stored.content.clone();
        }
    }

    fn upsert_tool_detail(
        &mut self,
        mut detail: ToolInvocationDetail,
        from_committed: bool,
        input_truncated: bool,
    ) {
        if let Some(stored_res) = self.tool_results.get(&detail.tool_use_id) {
            Self::apply_stored_result_to_detail(&mut detail, stored_res);
        }
        if let Some(stored) = self.tools.get_mut(&detail.tool_use_id) {
            let existing = &mut stored.detail;
            if existing.tool_name.is_empty() || (from_committed && !detail.tool_name.is_empty()) {
                existing.tool_name = detail.tool_name;
            }
            if from_committed {
                update_source_tool_input(
                    &mut stored.committed_input,
                    detail.input_json,
                    input_truncated,
                );
            } else {
                update_source_tool_input(
                    &mut stored.live_input,
                    detail.input_json,
                    input_truncated,
                );
            }
            existing.input_json = resolve_merged_tool_input(
                stored.committed_input.as_ref(),
                stored.live_input.as_ref(),
            );
            existing.category = categorize_tool(&existing.tool_name, &existing.input_json);
            existing.summary_label =
                item_summary_label(existing.category, &existing.tool_name, &existing.input_json);

            if let Some(stored_res) = self.tool_results.get(&existing.tool_use_id) {
                Self::apply_stored_result_to_detail(existing, stored_res);
            } else if existing.status == ToolInvocationStatus::Running
                && detail.status != ToolInvocationStatus::Running
            {
                existing.status = detail.status;
            }
            if existing.duration_ms.is_none() && detail.duration_ms.is_some() {
                existing.duration_ms = detail.duration_ms;
            }
            if existing.diff_preview.is_none() && detail.diff_preview.is_some() {
                existing.diff_preview = detail.diff_preview;
            }
            if existing.images.is_none() && detail.images.is_some() {
                existing.images = detail.images;
            }
            if existing.promoted_job_handle.is_none() && detail.promoted_job_handle.is_some() {
                existing.promoted_job_handle = detail.promoted_job_handle;
            }
            return;
        }
        let call_id = detail.tool_use_id.clone();
        let initial_slot = (!detail.input_json.is_null())
            .then(|| (detail.input_json.clone(), input_truncated));
        let (committed_input, live_input) = if from_committed {
            (initial_slot, None)
        } else {
            (None, initial_slot)
        };
        self.tools.insert(
            call_id,
            StoredTool {
                detail,
                committed_input,
                live_input,
            },
        );
    }

    fn record_live_tool_call(
        &mut self,
        detail: ToolInvocationDetail,
        raw_history_index: Option<u64>,
        input_truncated: bool,
    ) {
        self.clear_active_thinking();
        let call_id = detail.tool_use_id.clone();
        self.upsert_tool_detail(detail, false, input_truncated);
        let anchor = raw_history_index.or_else(|| self.committed_raw_index_for_call_id(&call_id));
        if let Some(a) = anchor {
            if let Some(last) = self.live.segments.last_mut() {
                if last.anchor == Some(a) {
                    if !last
                        .blocks
                        .iter()
                        .any(|b| matches!(b, LiveSegmentBlock::Tool(id) if id == &call_id))
                    {
                        last.blocks.push(LiveSegmentBlock::Tool(call_id));
                    }
                    last.has_tools = true;
                    return;
                }
            }
        }
        if let Some(last) = self.live.segments.last_mut() {
            if !last.has_tools && last.anchor.is_none() {
                for block in &mut last.blocks {
                    if let LiveSegmentBlock::Text { open, .. } = block {
                        *open = false;
                    }
                }
                last.blocks.push(LiveSegmentBlock::Tool(call_id));
                last.has_tools = true;
                last.anchor = anchor;
                last.closed = false;
                return;
            }
            if anchor.is_none() && last.has_tools && last.anchor.is_none() && !last.closed {
                if !last
                    .blocks
                    .iter()
                    .any(|b| matches!(b, LiveSegmentBlock::Tool(id) if id == &call_id))
                {
                    last.blocks.push(LiveSegmentBlock::Tool(call_id));
                }
                return;
            }
        }
        self.live.segments.push(LiveSegment {
            blocks: vec![LiveSegmentBlock::Tool(call_id)],
            anchor,
            has_tools: true,
            closed: false,
        });
    }

    fn seed_live_from_active_blocks(&mut self, blocks: &[PublicBlockV1]) {
        self.live.floor = LiveFloor::After(self.committed.keys().next_back().copied());
        let last_idx = blocks.len().saturating_sub(1);
        for (idx, block) in blocks.iter().enumerate() {
            let is_final = idx == last_idx;
            match block {
                PublicBlockV1::Text(text) => {
                    if text.text.text.is_empty() {
                        continue;
                    }
                    self.clear_active_thinking();
                    let seg = self.ensure_open_tail_segment();
                    for existing in &mut seg.blocks {
                        if let LiveSegmentBlock::Text { open, .. } = existing {
                            *open = false;
                        }
                    }
                    seg.blocks.push(LiveSegmentBlock::Text {
                        block_index: None,
                        text: text.text.text.clone(),
                        open: is_final,
                    });
                }
                PublicBlockV1::Thinking(thinking) => {
                    self.close_all_open_text_blocks();
                    self.set_active_thinking(&thinking.text.text, is_final);
                }
                PublicBlockV1::ToolUse(tool_use) => {
                    let detail = tool_detail_from_parts(
                        tool_use.id.clone(),
                        tool_use.name.clone(),
                        tool_use.input.value.clone(),
                        None,
                    );
                    self.record_live_tool_call(detail, None, tool_use.input.truncated);
                }
                PublicBlockV1::ToolResult(result) => {
                    let (text, is_error, truncated) = tool_result_block_parts(result);
                    self.apply_tool_result_by_id(
                        &result.tool_use_id,
                        text,
                        is_error,
                        false,
                        truncated,
                    );
                }
                PublicBlockV1::Image(_) | PublicBlockV1::Unknown(_) => {}
            }
        }
    }

    fn apply_tool_result_by_id(
        &mut self,
        call_id: &str,
        content: Option<String>,
        is_error: Option<bool>,
        from_committed: bool,
        content_truncated: bool,
    ) -> bool {
        if !from_committed {
            self.clear_active_thinking();
            if let Some(last) = self.live.segments.last_mut() {
                if last.has_tools {
                    last.closed = true;
                }
            }
        }
        let stored = self.tool_results.entry(call_id.to_string()).or_default();
        let incoming_nonempty = content.as_deref().is_some_and(|s| !s.is_empty());
        let existing_nonempty = stored.content.as_deref().is_some_and(|s| !s.is_empty());
        if incoming_nonempty {
            let should_replace = !existing_nonempty
                || (stored.content_truncated && !content_truncated)
                || (stored.content_truncated == content_truncated
                    && ((from_committed && !stored.content_from_committed)
                        || (from_committed == stored.content_from_committed
                            && content.as_deref().map_or(0, str::len)
                                > stored.content.as_deref().map_or(0, str::len))));
            if should_replace {
                stored.content = content;
                stored.content_from_committed = from_committed;
                stored.content_truncated = content_truncated;
            }
        } else if !existing_nonempty && stored.content.is_none() && content.is_some() {
            stored.content = content;
            stored.content_from_committed = from_committed;
            stored.content_truncated = content_truncated;
        }
        if let Some(err) = is_error {
            let should_replace = stored.is_error.is_none()
                || (from_committed && !stored.is_error_from_committed)
                || (from_committed == stored.is_error_from_committed && err);
            if should_replace {
                stored.is_error = Some(err);
                stored.is_error_from_committed = from_committed;
            }
        }
        let snapshot = stored.clone();
        if let Some(stored_tool) = self.tools.get_mut(call_id) {
            let item = &mut stored_tool.detail;
            Self::apply_stored_result_to_detail(item, &snapshot);
            if item.duration_ms.is_none() {
                if let Some(started) = self.tool_started_ms.get(call_id).copied() {
                    let elapsed = now_ms().saturating_sub(started);
                    item.duration_ms = Some(elapsed.max(0) as u64);
                }
            }
            return true;
        }
        false
    }

    fn seal_retained_tool_segments(&mut self) {
        for seg in &mut self.live.segments {
            if seg.has_tools {
                seg.closed = true;
            }
        }
    }

    fn on_retry_wait(&mut self) -> bool {
        let had_thinking = self.active_thinking.is_some();
        self.clear_active_thinking();
        let dropped_tail = if self
            .live
            .segments
            .last()
            .is_some_and(|seg| !seg.has_tools && seg.anchor.is_none())
        {
            self.live.segments.pop();
            true
        } else {
            false
        };
        self.seal_retained_tool_segments();
        had_thinking || dropped_tail
    }

    fn on_stream_discontinuity(&mut self) -> bool {
        let had_thinking = self.active_thinking.is_some();
        self.clear_active_thinking();
        let dropped_tail = if self
            .live
            .segments
            .last()
            .is_some_and(|seg| !seg.has_tools && seg.anchor.is_none())
        {
            self.live.segments.pop();
            true
        } else {
            false
        };
        self.seal_retained_tool_segments();
        self.live.floor = LiveFloor::After(self.committed.keys().next_back().copied());
        had_thinking || dropped_tail
    }

    fn append_thinking_delta(&mut self, block_index: u32, text: &str) -> bool {
        if text.is_empty() {
            return false;
        }
        if self.active_thinking_block == Some(block_index) {
            self.active_thinking
                .get_or_insert_with(String::new)
                .push_str(text);
        } else if self.active_thinking_bindable && self.active_thinking.is_some() {
            self.active_thinking_block = Some(block_index);
            self.active_thinking_bindable = false;
            if let Some(thinking) = self.active_thinking.as_mut() {
                thinking.push_str(text);
            }
        } else {
            self.active_thinking = Some(text.to_string());
            self.active_thinking_block = Some(block_index);
            self.active_thinking_bindable = false;
        }
        true
    }

    fn close_thinking_block(&mut self, block_index: u32) {
        if self.active_thinking_block == Some(block_index) || self.active_thinking_bindable {
            self.active_thinking_block = None;
            self.active_thinking_bindable = false;
        }
    }

    fn apply_history_assistant_blocks(&mut self, raw_index: u64, blocks: &[PublicBlockV1]) {
        if self.committed.contains_key(&raw_index) {
            return;
        }
        let mut step = CommittedStep::default();
        for block in blocks {
            match block {
                PublicBlockV1::Text(text) => {
                    if text.text.text.is_empty() {
                        continue;
                    }
                    step.blocks.push(StepBlock::Text(text.text.text.clone()));
                }
                PublicBlockV1::Thinking(_) => {
                    // Incremental history must not clobber live streaming thinking.
                }
                PublicBlockV1::ToolUse(tool_use) => {
                    let detail = tool_detail_from_parts(
                        tool_use.id.clone(),
                        tool_use.name.clone(),
                        tool_use.input.value.clone(),
                        None,
                    );
                    self.upsert_tool_detail(detail, true, tool_use.input.truncated);
                    step.blocks.push(StepBlock::Tool(tool_use.id.clone()));
                }
                PublicBlockV1::ToolResult(result) => {
                    let (text, is_error, truncated) = tool_result_block_parts(result);
                    self.apply_tool_result_by_id(
                        &result.tool_use_id,
                        text,
                        is_error,
                        true,
                        truncated,
                    );
                }
                PublicBlockV1::Image(_) | PublicBlockV1::Unknown(_) => {}
            }
        }
        self.committed.insert(raw_index, step);
    }

    fn duration_ms(&self, end_ms: Option<i64>) -> Option<u64> {
        let end = end_ms?;
        let start = self.started_at_ms?;
        if end >= start {
            Some((end - start) as u64)
        } else {
            None
        }
    }

    fn visible_steps(&self) -> Vec<Vec<VisibleBlock<'_>>> {
        // Keyed by (sort_raw_index, layer_tiebreak, seg_idx):
        //   (n, 0, seg_idx)    -> unindexed segment with prev_anchor=None and next_anchor=Some(n)
        //   (r, 1, 0)          -> committed step at raw_index r
        //   (r, 2, seg_idx)    -> unresolved numerically anchored live segment at anchor r
        //   (p, 3, seg_idx)    -> unresolved call-ID-only segment after preceding anchor p
        //   (u64::MAX, 0, idx) -> unresolved call-ID-only segment with neither prev nor next anchor
        //   (u64::MAX, 1, idx) -> eligible open unanchored tail
        let mut keyed: Vec<((u64, u8, usize), Vec<VisibleBlock<'_>>)> = Vec::new();

        for (&raw_index, step) in &self.committed {
            let mut blocks = Vec::new();
            for block in &step.blocks {
                match block {
                    StepBlock::Text(text) if !text.is_empty() => {
                        blocks.push(VisibleBlock::Text(text.as_str()));
                    }
                    StepBlock::Tool(call_id) if self.tools.contains_key(call_id) => {
                        blocks.push(VisibleBlock::Tool(call_id.as_str()));
                    }
                    _ => {}
                }
            }
            if !blocks.is_empty() {
                keyed.push(((raw_index, 1, 0), blocks));
            }
        }

        // Precompute each segment's resolved anchor so unindexed segments with prev_anchor=None
        // can be bounded before the next resolved anchor.
        let resolved_anchors: Vec<Option<u64>> = self
            .live
            .segments
            .iter()
            .map(|seg| {
                if let Some(r) = seg.anchor {
                    Some(r)
                } else if seg.has_tools {
                    seg.blocks
                        .iter()
                        .filter_map(|b| match b {
                            LiveSegmentBlock::Tool(call_id) => {
                                self.committed_raw_index_for_call_id(call_id)
                            }
                            LiveSegmentBlock::Text { .. } => None,
                        })
                        .max()
                } else {
                    None
                }
            })
            .collect();

        let established_floor = match self.live.floor {
            LiveFloor::Uninitialized | LiveFloor::FromStart => None,
            LiveFloor::After(floor) => floor,
        };
        let mut last_resolved_anchor: Option<u64> = None;

        for (seg_idx, seg) in self.live.segments.iter().enumerate() {
            if seg.has_tools || seg.anchor.is_some() {
                if let Some(r) = seg.anchor {
                    last_resolved_anchor =
                        Some(last_resolved_anchor.map_or(r, |prev| prev.max(r)));
                    if self.committed.contains_key(&r) {
                        continue;
                    }
                    let mut blocks = Vec::new();
                    for block in &seg.blocks {
                        match block {
                            LiveSegmentBlock::Text { text, .. } if !text.is_empty() => {
                                blocks.push(VisibleBlock::Text(text.as_str()));
                            }
                            LiveSegmentBlock::Tool(call_id)
                                if self.tools.contains_key(call_id) =>
                            {
                                blocks.push(VisibleBlock::Tool(call_id.as_str()));
                            }
                            _ => {}
                        }
                    }
                    if !blocks.is_empty() {
                        keyed.push(((r, 2, seg_idx), blocks));
                    }
                } else {
                    // Unindexed tool-bearing segment: only suppress entirely if ALL tool calls are committed.
                    // On partial match, suppress prose (already in committed) and emit unresolved tools
                    // before/after the first matched tool to preserve original tool order.
                    let prev_anchor = last_resolved_anchor;
                    let mut total_tools = 0usize;
                    let mut committed_tools = 0usize;
                    let mut max_matched_anchor: Option<u64> = None;
                    let mut first_match: Option<(usize, u64)> = None;
                    for (block_idx, block) in seg.blocks.iter().enumerate() {
                        if let LiveSegmentBlock::Tool(call_id) = block {
                            total_tools += 1;
                            if let Some(r) = self.committed_raw_index_for_call_id(call_id) {
                                committed_tools += 1;
                                if first_match.is_none() {
                                    first_match = Some((block_idx, r));
                                }
                                max_matched_anchor =
                                    Some(max_matched_anchor.map_or(r, |prev| prev.max(r)));
                            }
                        }
                    }
                    if let Some(r) = max_matched_anchor {
                        last_resolved_anchor =
                            Some(last_resolved_anchor.map_or(r, |prev| prev.max(r)));
                    }
                    if total_tools > 0 && committed_tools == total_tools {
                        continue;
                    }
                    if let Some((first_pos, first_r)) = first_match {
                        let mut before_blocks = Vec::new();
                        let mut after_blocks = Vec::new();
                        for (block_idx, block) in seg.blocks.iter().enumerate() {
                            if let LiveSegmentBlock::Tool(call_id) = block {
                                if self.tools.contains_key(call_id)
                                    && self.committed_raw_index_for_call_id(call_id).is_none()
                                {
                                    if block_idx < first_pos {
                                        before_blocks.push(VisibleBlock::Tool(call_id.as_str()));
                                    } else {
                                        after_blocks.push(VisibleBlock::Tool(call_id.as_str()));
                                    }
                                }
                            }
                        }
                        if !before_blocks.is_empty() {
                            keyed.push(((first_r, 0, seg_idx), before_blocks));
                        }
                        if !after_blocks.is_empty() {
                            let after_r = max_matched_anchor.unwrap_or(first_r);
                            keyed.push(((after_r, 3, seg_idx), after_blocks));
                        }
                    } else {
                        let mut blocks = Vec::new();
                        for block in &seg.blocks {
                            match block {
                                LiveSegmentBlock::Text { text, .. } if !text.is_empty() => {
                                    blocks.push(VisibleBlock::Text(text.as_str()));
                                }
                                LiveSegmentBlock::Tool(call_id)
                                    if self.tools.contains_key(call_id) =>
                                {
                                    blocks.push(VisibleBlock::Tool(call_id.as_str()));
                                }
                                _ => {}
                            }
                        }
                        if !blocks.is_empty() {
                            let key = if let Some(p) = prev_anchor {
                                (p, 3, seg_idx)
                            } else if let Some(n) = resolved_anchors[seg_idx + 1..]
                                .iter()
                                .copied()
                                .flatten()
                                .next()
                            {
                                (n, 0, seg_idx)
                            } else {
                                (u64::MAX, 0, seg_idx)
                            };
                            keyed.push((key, blocks));
                        }
                    }
                }
            } else {
                let tail_floor = match (last_resolved_anchor, established_floor) {
                    (Some(a), Some(b)) => Some(a.max(b)),
                    (a, b) => a.or(b),
                };
                let superseded_by_committed = match tail_floor {
                    Some(floor) => self
                        .committed
                        .keys()
                        .next_back()
                        .is_some_and(|&max_r| max_r > floor),
                    None => !self.committed.is_empty(),
                };
                if superseded_by_committed {
                    continue;
                }
                let mut blocks = Vec::new();
                for block in &seg.blocks {
                    if let LiveSegmentBlock::Text { text, .. } = block {
                        if !text.is_empty() {
                            blocks.push(VisibleBlock::Text(text.as_str()));
                        }
                    }
                }
                if !blocks.is_empty() {
                    keyed.push(((u64::MAX, 1, seg_idx), blocks));
                }
            }
        }

        keyed.sort_by_key(|(key, _)| *key);
        keyed.into_iter().map(|(_, blocks)| blocks).collect()
    }

    // Share the final-answer boundary with scratch indexing, without cloning
    // tool payloads or building activity groups for off-screen history.
    fn split_answer(&self) -> (Vec<Vec<VisibleBlock<'_>>>, Option<String>) {
        let mut steps = self.visible_steps();
        if !matches!(self.completion, TurnCompletionState::CompletedCollapsed { .. }) {
            return (steps, None);
        }
        let Some(last) = steps.last_mut() else {
            return (steps, None);
        };
        let start = last.iter().rposition(|b| matches!(b, VisibleBlock::Tool(_)))
            .map_or(0, |i| i + 1);
        let answer = (start < last.len()).then(|| {
            last.drain(start..)
                .filter_map(|block| match block {
                    VisibleBlock::Text(text) => Some(text),
                    VisibleBlock::Tool(_) => None,
                })
                .collect::<Vec<_>>()
                .join("\n\n")
        });
        (steps, answer)
    }

    fn index_mentions(&self, mentions: &mut ScratchMentions) {
        let (steps, answer) = self.split_answer();
        let prose = steps.into_iter().flatten().filter_map(|block| match block {
            VisibleBlock::Text(text) => Some(text),
            VisibleBlock::Tool(_) => None,
        });
        mentions.index(prose, answer.as_deref());
    }

    fn materialize(&self) -> TranscriptTurn {
        let (steps, final_answer) = self.split_answer();
        let mut pre_answer_prose = Vec::new();
        let mut activity_groups: Vec<DeterministicActivityGroup> = Vec::new();
        let mut content_order = Vec::new();
        let mut emitted_tools: HashSet<&str> = HashSet::new();
        let mut last_group_index: Option<usize> = None;

        for step in &steps {
            for block in step {
                match *block {
                    VisibleBlock::Text(text) => {
                        let prose_index = pre_answer_prose.len();
                        pre_answer_prose.push(text.to_string());
                        content_order.push(TurnContentOrderItem::Prose { prose_index });
                        last_group_index = None;
                    }
                    VisibleBlock::Tool(call_id) => {
                        if !emitted_tools.insert(call_id) {
                            continue;
                        }
                        let Some(detail) = self.tools.get(call_id).map(|s| s.detail.clone()) else {
                            continue;
                        };
                        if let Some(group_index) = last_group_index {
                            activity_groups[group_index].items.push(detail);
                            refresh_group(&mut activity_groups[group_index]);
                        } else {
                            let group_index = activity_groups.len();
                            let mut group = DeterministicActivityGroup {
                                group_id: format!("grp-{}-{group_index}", self.turn_id),
                                kind: detail.category,
                                label: String::new(),
                                metric: None,
                                in_progress: false,
                                items: vec![detail],
                            };
                            refresh_group(&mut group);
                            let group_id = group.group_id.clone();
                            activity_groups.push(group);
                            content_order.push(TurnContentOrderItem::ActivityGroup { group_id });
                            last_group_index = Some(group_index);
                        }
                    }
                }
            }
        }

        if !self.has_outcome
            && matches!(self.completion, TurnCompletionState::InProgress { .. })
        {
            if let Some(thinking_text) = &self.active_thinking {
                let group_id = format!("grp-{}-thinking-live", self.turn_id);
                activity_groups.push(DeterministicActivityGroup {
                    group_id: group_id.clone(),
                    kind: ActivityRowKind::Other,
                    label: "Thinking".to_string(),
                    metric: None,
                    in_progress: true,
                    items: vec![ToolInvocationDetail {
                        tool_use_id: group_id.clone(),
                        tool_name: "thinking".to_string(),
                        category: ActivityRowKind::Other,
                        summary_label: "Thinking".to_string(),
                        status: ToolInvocationStatus::Running,
                        duration_ms: None,
                        input_json: serde_json::Value::Null,
                        output_text: Some(thinking_text.clone()),
                        diff_preview: None,
                        images: None,
                        promoted_job_handle: None,
                    }],
                });
                content_order.push(TurnContentOrderItem::ActivityGroup { group_id });
            }
        }

        TranscriptTurn {
            kind: TurnKindTag,
            turn_id: self.turn_id.clone(),
            turn_index: Some(self.turn_index),
            prompt_id: self.prompt_id.clone(),
            generation: self.generation,
            rewind_target_id: self.prompt_id.clone(),
            user_prompt: self.user_prompt.clone(),
            started_at_ms: self.started_at_ms,
            ended_at_ms: self.ended_at_ms,
            pre_answer_prose,
            activity_groups,
            content_order: if content_order.is_empty() {
                None
            } else {
                Some(content_order)
            },
            final_answer_markdown: final_answer,
            completion: self.completion.clone(),
        }
    }
}

#[derive(Debug, Clone, Copy)]
enum VisibleBlock<'a> {
    Text(&'a str),
    Tool(&'a str),
}

#[derive(Debug, Clone)]
struct PendingEvidenceCall {
    call_id: String,
    tool_name: String,
    input: serde_json::Value,
    prompt_id: Option<String>,
    turn_index: u64,
    subagent_id: Option<String>,
}

pub struct SessionReducer {
    metadata: SessionMetadata,
    daemon_epoch: String,
    cursor: String,
    sync: Option<SessionSyncSnapshotV1>,
    state: Option<SessionStateSnapshot>,
    catalog: Option<DaemonCatalogV1>,
    jobs: Vec<JobSummary>,
    title_override: Option<(String, bool)>,
    permission_monitor: String,
    notification_autodrain: bool,
    notification_autodrain_known: bool,
    monitor_event_seq: u64,
    autodrain_event_seq: u64,
    warm_cache: WarmCacheStatus,
    cache_ttl_ms: i64,
    last_cached_tokens: Option<u64>,
    activity_machine: SessionActivityMachine,
    activity_seeded: bool,
    last_history_delta_error: Option<String>,
    slots: Vec<TranscriptSlot>,
    turns: HashMap<String, TurnTracker>,
    preserved_non_success_outcomes: HashMap<String, TurnCompletionState>,
    scratch_mentions: ScratchMentions,
    remote_scratch_artifacts: Vec<ArtifactEntry>,
    dirty_turns: Vec<String>,
    markers: HashMap<String, LifecycleMarkerItem>,
    hook_warning_counts: HashMap<String, u64>,
    anonymous_compaction_ids: HashMap<u64, String>,
    unknown_order: Vec<String>,
    unknown_by_id: HashMap<String, UnknownWireDiagnostic>,
    history_seen: HashSet<u64>,
    history_item_fingerprints: BTreeMap<u64, u64>,
    history_item_count: usize,
    history_truncation: Option<BaselineHistoryTruncation>,
    history_window_gen: u64,
    window_start_slot: usize,
    snapshot_window_turns: usize,
    older_history_page_turns: usize,
    max_retained_turns: usize,
    evicted_turn_count: usize,
    evicted_turns: Vec<(u64, Option<String>)>,
    next_turn_index: u64,
    interrogatives: Vec<PendingInterrogative>,
    pending_resync: Option<(String, SnapshotReplaceReason)>,
    state_refresh_requested: bool,
    jobs_refresh_requested: bool,
    catalog_refresh_requested: bool,
    evidence: Vec<EvidenceEntry>,
    evidence_revision: u64,
    pending_evidence_calls: HashMap<(Option<String>, String), PendingEvidenceCall>,
    projected_tool_meta: HashMap<(u64, String), ProjectedToolResultMeta>,
    projected_history_cursor: u64,
    timestamp_fallbacks: HistoryTimestampFallbacks,
    tracked_cwd: String,
    cwd_stack: Vec<String>,
    subagent_cwds: HashMap<String, Vec<String>>,
    subagent_parent_turns: HashMap<String, (u64, Option<String>)>,
    removed_queue_item_revisions: HashMap<String, u64>,
    reload_status: Option<SessionReloadStatus>,
    reload_event_seq: u64,
    reload_completed_seq: u64,
}

/// Compute a compact deterministic fingerprint for a single history item, shared by
/// `SessionReducer` and background poll trackers to detect same-epoch history replacement.
pub fn history_item_fingerprint(item: &PublicHistoryItemV1) -> u64 {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    item.raw_index.hash(&mut hasher);
    item.lineage.hash(&mut hasher);
    item.prompt_id.hash(&mut hasher);
    item.emitted_at.hash(&mut hasher);
    item.body.wire_type().hash(&mut hasher);
    match &item.body {
        PublicHistoryBodyV1::UserMessage(body) => {
            body.content.text.hash(&mut hasher);
            body.kind.hash(&mut hasher);
        }
        PublicHistoryBodyV1::TurnOutcomeV1(body) => {
            body.prompt_id.hash(&mut hasher);
            body.outcome.hash(&mut hasher);
            body.ended_at.hash(&mut hasher);
            body.superseded_by.hash(&mut hasher);
        }
        _ => {
            if let Ok(encoded) = serde_json::to_vec(&item.body) {
                encoded.hash(&mut hasher);
            }
        }
    }
    hasher.finish()
}

// ============================================================================
// Time & outcome helpers
// ============================================================================

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let year_of_era = year - era * 400;
    let day_of_year = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

pub fn parse_uuid_v7_ms(input: &str) -> Option<i64> {
    let parsed = uuid::Uuid::parse_str(input.trim()).ok()?;
    if parsed.get_version() != Some(uuid::Version::SortRand)
        || parsed.get_variant() != uuid::Variant::RFC4122
    {
        return None;
    }
    let b = parsed.as_bytes();
    let ms = ((b[0] as u64) << 40)
        | ((b[1] as u64) << 32)
        | ((b[2] as u64) << 24)
        | ((b[3] as u64) << 16)
        | ((b[4] as u64) << 8)
        | (b[5] as u64);
    // Reject implausible pre-2020 values.
    if ms < 1_577_836_800_000 {
        return None;
    }
    i64::try_from(ms).ok()
}

pub fn parse_rfc3339_ms(input: &str) -> Option<i64> {
    let trimmed = input.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() < 20 {
        return None;
    }
    let year: i64 = trimmed.get(0..4)?.parse().ok()?;
    let month: i64 = trimmed.get(5..7)?.parse().ok()?;
    let day: i64 = trimmed.get(8..10)?.parse().ok()?;
    let hour: i64 = trimmed.get(11..13)?.parse().ok()?;
    let minute: i64 = trimmed.get(14..16)?.parse().ok()?;
    let second: i64 = trimmed.get(17..19)?.parse().ok()?;
    if !(b'T' == bytes[10] || b't' == bytes[10] || b' ' == bytes[10]) {
        return None;
    }
    let mut index = 19;
    let mut millis = 0i64;
    if bytes.get(index) == Some(&b'.') {
        index += 1;
        let start = index;
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            index += 1;
        }
        let fraction = trimmed.get(start..index)?;
        let mut value = 0i64;
        let mut scale = 100i64;
        for digit in fraction.chars().take(3) {
            value += digit.to_digit(10)? as i64 * scale;
            scale /= 10;
        }
        millis = value;
    }
    let mut offset_seconds = 0i64;
    if index < bytes.len() {
        match bytes[index] {
            b'Z' | b'z' => {}
            b'+' | b'-' => {
                let sign = if bytes[index] == b'-' { -1 } else { 1 };
                let remainder = trimmed.get(index + 1..)?;
                let (offset_hour, offset_minute) = if let Some((hh, mm)) = remainder.split_once(':')
                {
                    (hh.parse::<i64>().ok()?, mm.parse::<i64>().ok()?)
                } else if remainder.len() >= 4 {
                    (
                        remainder.get(0..2)?.parse::<i64>().ok()?,
                        remainder.get(2..4)?.parse::<i64>().ok()?,
                    )
                } else {
                    return None;
                };
                offset_seconds = sign * (offset_hour * 3600 + offset_minute * 60);
            }
            _ => return None,
        }
    }
    let days = days_from_civil(year, month, day);
    let seconds = days * 86_400 + hour * 3600 + minute * 60 + second - offset_seconds;
    Some(seconds * 1000 + millis)
}

fn is_completed_outcome(outcome: &str) -> bool {
    matches!(
        outcome.to_ascii_lowercase().as_str(),
        "completed" | "succeeded" | "success" | "ok"
    )
}

fn completion_from_outcome(
    outcome: &str,
    superseded_by: Option<String>,
    duration_ms: Option<u64>,
    prior_error_message: Option<&str>,
    prior_error_raw: Option<&serde_json::Value>,
) -> TurnCompletionState {
    let lower = outcome.to_ascii_lowercase();
    match lower.as_str() {
        "completed" | "succeeded" | "success" | "ok" => {
            TurnCompletionState::CompletedCollapsed {
                duration_ms,
                superseded_by,
            }
        }
        "superseded" => TurnCompletionState::CompletedCollapsed {
            duration_ms,
            superseded_by: Some(superseded_by.unwrap_or_else(|| "superseded".to_string())),
        },
        "cancelled" | "canceled" | "interrupted" => TurnCompletionState::Cancelled {
            duration_ms,
            reason: Some(outcome.to_string()),
        },
        "failed" | "error" | "errored" => {
            let detailed = prior_error_message
                .map(str::trim)
                .filter(|s| !s.is_empty());
            TurnCompletionState::Failed {
                duration_ms,
                error_message: detailed
                    .map(str::to_string)
                    .unwrap_or_else(|| outcome.to_string()),
                raw: if detailed.is_some() {
                    prior_error_raw.cloned()
                } else {
                    None
                },
            }
        }
        _ => TurnCompletionState::Failed {
            duration_ms,
            error_message: format!("turn outcome: {outcome}"),
            raw: Some(serde_json::json!({ "outcome": outcome })),
        },
    }
}

fn format_model_error(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                value.to_string()
            } else {
                trimmed.to_string()
            }
        }
        serde_json::Value::Object(map) => {
            let detail = ["message", "reason", "error", "detail", "summary"]
                .iter()
                .find_map(|key| {
                    map.get(*key)
                        .and_then(serde_json::Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                });
            let kind = ["type", "kind", "code", "name", "state"]
                .iter()
                .find_map(|key| {
                    map.get(*key)
                        .and_then(serde_json::Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                });
            match (kind, detail) {
                (Some(k), Some(d)) if !d.contains(k) => format!("{k}: {d}"),
                (_, Some(d)) => d.to_string(),
                (Some(k), None) if map.len() == 1 => k.to_string(),
                (None, None) if map.len() == 1 => {
                    if let Some((k, serde_json::Value::String(v))) = map.iter().next() {
                        let trimmed = v.trim();
                        if !trimmed.is_empty() {
                            return format!("{k}: {trimmed}");
                        }
                    }
                    value.to_string()
                }
                _ => value.to_string(),
            }
        }
        _ => value.to_string(),
    }
}

fn is_blocking_or_error_hook(event: &pt_wire::HookFiredDaemonEvent) -> bool {
    if event
        .pre_model_block
        .as_ref()
        .is_some_and(|v| !v.is_null())
    {
        return true;
    }
    let outcome = event.outcome.trim().to_ascii_lowercase();
    matches!(
        outcome.as_str(),
        "block"
            | "blocked"
            | "pre_model_block"
            | "deny"
            | "denied"
            | "reject"
            | "rejected"
            | "error"
            | "errored"
            | "fail"
            | "failed"
            | "failure"
            | "timeout"
            | "timed_out"
            | "abort"
            | "aborted"
    ) || outcome.contains("block")
        || outcome.contains("error")
        || outcome.contains("fail")
        || outcome.contains("deny")
        || outcome.contains("timeout")
}

fn extract_hook_block_reason(event: &pt_wire::HookFiredDaemonEvent) -> Option<String> {
    if let Some(block) = event.pre_model_block.as_ref().filter(|v| !v.is_null()) {
        let formatted = format_model_error(block);
        let trimmed = formatted.trim();
        if !trimmed.is_empty() && trimmed != "{}" {
            return Some(trimmed.to_string());
        }
    }
    event
        .additional_context
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn truncate_single_line(text: &str, max_chars: usize) -> String {
    let collapsed: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = collapsed.chars();
    let prefix: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{prefix}…")
    } else {
        prefix
    }
}

// ============================================================================
// Tool categorization, grouping labels and edit metrics
// ============================================================================

fn categorize_tool(name: &str, _input: &serde_json::Value) -> ActivityRowKind {
    let lower = name.to_ascii_lowercase();
    if lower.starts_with("mcp__") || lower.starts_with("mcp_") {
        return ActivityRowKind::Mcp;
    }
    match lower.as_str() {
        "file_read" | "file_read_hashline" | "scratch_file_read" | "scratch_file_read_hashline" => {
            ActivityRowKind::Read
        }
        "file_edit_search_replace"
        | "file_edit_hashline"
        | "patch_edit"
        | "scratch_file_edit_search_replace"
        | "scratch_file_edit_hashline"
        | "scratch_patch_edit"
        | "file_write"
        | "scratch_file_write"
        | "file_delete" => ActivityRowKind::Edit,
        "glob" | "grep" => ActivityRowKind::Search,
        "shell_exec" | "shell_monitor" | "shell_service" | "pushd" | "popd" => {
            ActivityRowKind::Shell
        }
        "subagent" | "message_subagent" => ActivityRowKind::Subagent,
        "job_status" | "job_block" | "job_result" | "job_cancel" | "list_jobs" => {
            ActivityRowKind::Job
        }
        "write_plan" | "edit_plan" | "handoff_plan" => ActivityRowKind::Plan,
        "propose_goal" | "read_goal" | "complete_goal" | "block_goal" | "resume_goal" => {
            ActivityRowKind::Goal
        }
        "tool_flow" => ActivityRowKind::ToolFlow,
        "decision_agent" => ActivityRowKind::Decision,
        _ => ActivityRowKind::Other,
    }
}

fn input_string(input: &serde_json::Value, keys: &[&str]) -> Option<String> {
    let object = input.as_object()?;
    for key in keys {
        if let Some(value) = object.get(*key).and_then(serde_json::Value::as_str) {
            if !value.trim().is_empty() {
                return Some(value.to_string());
            }
        }
    }
    None
}

fn basename_from_input(input: &serde_json::Value) -> Option<String> {
    let path = input_string(
        input,
        &["path", "file_path", "filePath", "file", "target", "source"],
    )?;
    let trimmed = path.trim_end_matches('/');
    let name = trimmed
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(trimmed)
        .trim();
    if name.is_empty() {
        None
    } else {
        Some(name.to_string())
    }
}

fn line_count(text: &str) -> u32 {
    if text.is_empty() {
        0
    } else {
        text.lines().count().max(1) as u32
    }
}

fn edit_counts(input: &serde_json::Value) -> (u32, u32) {
    let mut additions = 0u32;
    let mut deletions = 0u32;
    if let Some(object) = input.as_object() {
        if let Some(edits) = object.get("edits").and_then(serde_json::Value::as_array) {
            for edit in edits {
                let (add, del) = edit_counts(edit);
                additions += add;
                deletions += del;
            }
        }
        let old = ["old_string", "old_text", "old_content", "old"]
            .iter()
            .find_map(|key| object.get(*key).and_then(serde_json::Value::as_str));
        let new = ["new_string", "new_text", "new_content", "new"]
            .iter()
            .find_map(|key| object.get(*key).and_then(serde_json::Value::as_str));
        if let Some(old) = old {
            deletions += line_count(old);
        }
        if let Some(new) = new {
            additions += line_count(new);
        }
        if old.is_none() && new.is_none() {
            if let Some(content) = object
                .get("content")
                .and_then(serde_json::Value::as_str)
            {
                additions += line_count(content);
            }
        }
    }
    (additions, deletions)
}

fn files_label(verb: &str, items: &[ToolInvocationDetail]) -> String {
    let names: Vec<String> = items
        .iter()
        .filter_map(|item| basename_from_input(&item.input_json))
        .collect();
    if items.len() > 3 {
        format!("{verb} {} files", items.len())
    } else if !names.is_empty() {
        format!("{verb} {}", names.join(", "))
    } else if items.len() == 1 {
        format!("{verb} 1 file")
    } else {
        format!("{verb} {} files", items.len())
    }
}

fn category_count_segment(kind: ActivityRowKind, count: usize) -> String {
    match kind {
        ActivityRowKind::Shell => {
            if count == 1 {
                "1 command".to_string()
            } else {
                format!("{count} commands")
            }
        }
        ActivityRowKind::Read => {
            if count == 1 {
                "1 file read".to_string()
            } else {
                format!("{count} file reads")
            }
        }
        ActivityRowKind::Edit => {
            if count == 1 {
                "1 file edit".to_string()
            } else {
                format!("{count} file edits")
            }
        }
        ActivityRowKind::Search => {
            if count == 1 {
                "1 search".to_string()
            } else {
                format!("{count} searches")
            }
        }
        ActivityRowKind::Subagent => {
            if count == 1 {
                "1 subagent".to_string()
            } else {
                format!("{count} subagents")
            }
        }
        ActivityRowKind::Job => {
            if count == 1 {
                "1 job".to_string()
            } else {
                format!("{count} jobs")
            }
        }
        ActivityRowKind::Plan => {
            if count == 1 {
                "1 plan step".to_string()
            } else {
                format!("{count} plan steps")
            }
        }
        ActivityRowKind::Goal => {
            if count == 1 {
                "1 goal update".to_string()
            } else {
                format!("{count} goal updates")
            }
        }
        ActivityRowKind::Mcp => {
            if count == 1 {
                "1 MCP call".to_string()
            } else {
                format!("{count} MCP calls")
            }
        }
        ActivityRowKind::ToolFlow => {
            if count == 1 {
                "1 tool flow".to_string()
            } else {
                format!("{count} tool flows")
            }
        }
        ActivityRowKind::Decision => {
            if count == 1 {
                "1 decision".to_string()
            } else {
                format!("{count} decisions")
            }
        }
        ActivityRowKind::Other => {
            if count == 1 {
                "1 tool call".to_string()
            } else {
                format!("{count} tool calls")
            }
        }
    }
}

fn refresh_group(group: &mut DeterministicActivityGroup) {
    let count = group.items.len();
    let mut categories: Vec<(ActivityRowKind, usize)> = Vec::new();
    let (mut additions, mut deletions) = (0u32, 0u32);
    let mut has_edit = false;
    for item in &group.items {
        if item.category == ActivityRowKind::Edit {
            has_edit = true;
            let (add, del) = edit_counts(&item.input_json);
            additions += add;
            deletions += del;
        }
        if let Some(entry) = categories.iter_mut().find(|(k, _)| *k == item.category) {
            entry.1 += 1;
        } else {
            categories.push((item.category, 1));
        }
    }
    let metric = if has_edit {
        Some(format!("+{additions} -{deletions}"))
    } else {
        None
    };
    if let Some(&(primary_kind, _)) = categories.first() {
        group.kind = primary_kind;
    }
    let label = if categories.len() > 1 {
        categories
            .iter()
            .map(|(kind, n)| category_count_segment(*kind, *n))
            .collect::<Vec<_>>()
            .join(", ")
    } else {
        match group.kind {
            ActivityRowKind::Read => files_label("Read", &group.items),
            ActivityRowKind::Edit => files_label("Edit", &group.items),
            ActivityRowKind::Search => {
                let query = group
                    .items
                    .iter()
                    .find_map(|item| input_string(&item.input_json, &["query", "pattern"]));
                match query {
                    Some(query) if count == 1 => format!("Search {query}"),
                    _ if count == 1 => "Search".to_string(),
                    _ => format!("{count} searches"),
                }
            }
            ActivityRowKind::Shell => {
                if count == 1 {
                    group
                        .items
                        .first()
                        .and_then(|item| input_string(&item.input_json, &["command", "cmd", "script"]))
                        .unwrap_or_else(|| "Shell".to_string())
                } else {
                    format!("{count} commands")
                }
            }
            ActivityRowKind::Subagent => {
                if count == 1 {
                    match group
                        .items
                        .first()
                        .and_then(|item| input_string(&item.input_json, &["subagent_type", "name", "agent"]))
                    {
                        Some(name) => format!("Subagent {name}"),
                        None => "Subagent".to_string(),
                    }
                } else {
                    format!("{count} subagents")
                }
            }
            ActivityRowKind::Job => {
                if count == 1 {
                    match group
                        .items
                        .first()
                        .and_then(|item| input_string(&item.input_json, &["handle", "job_id", "id"]))
                    {
                        Some(handle) => format!("Job {handle}"),
                        None => "Job".to_string(),
                    }
                } else {
                    format!("{count} jobs")
                }
            }
            ActivityRowKind::Plan => {
                if count == 1 {
                    "Plan".to_string()
                } else {
                    format!("{count} plan steps")
                }
            }
            ActivityRowKind::Goal => {
                if count == 1 {
                    "Goal".to_string()
                } else {
                    format!("{count} goal updates")
                }
            }
            ActivityRowKind::Mcp => {
                if count == 1 {
                    format!("MCP {}", group.items[0].tool_name)
                } else {
                    format!("{count} MCP calls")
                }
            }
            ActivityRowKind::ToolFlow => {
                if count == 1 {
                    "Tool flow".to_string()
                } else {
                    format!("{count} tool flows")
                }
            }
            ActivityRowKind::Decision => {
                if count == 1 {
                    "Decision".to_string()
                } else {
                    format!("{count} decisions")
                }
            }
            ActivityRowKind::Other => {
                if group
                    .items
                    .iter()
                    .all(|item| item.tool_name == "thinking")
                {
                    if count <= 1 {
                        "Thinking".to_string()
                    } else {
                        format!("Thinking · {count} steps")
                    }
                } else if count == 1 {
                    let name = group.items[0].tool_name.clone();
                    if name.is_empty() {
                        "Tool".to_string()
                    } else {
                        name
                    }
                } else {
                    format!("{count} tool calls")
                }
            }
        }
    };
    group.label = label;
    group.metric = metric;
    group.in_progress = group
        .items
        .iter()
        .any(|item| item.status == ToolInvocationStatus::Running);
}

fn item_summary_label(category: ActivityRowKind, tool_name: &str, input: &serde_json::Value) -> String {
    match category {
        ActivityRowKind::Read
        | ActivityRowKind::Edit
        | ActivityRowKind::Plan
        | ActivityRowKind::Goal => basename_from_input(input).unwrap_or_else(|| tool_name.to_string()),
        ActivityRowKind::Search => {
            input_string(input, &["query", "pattern"]).unwrap_or_else(|| tool_name.to_string())
        }
        ActivityRowKind::Shell => input_string(input, &["command", "cmd", "script"])
            .unwrap_or_else(|| tool_name.to_string()),
        ActivityRowKind::Subagent
        | ActivityRowKind::Job
        | ActivityRowKind::Mcp
        | ActivityRowKind::ToolFlow
        | ActivityRowKind::Decision
        | ActivityRowKind::Other => tool_name.to_string(),
    }
}

fn tool_detail_from_parts(
    call_id: String,
    name: String,
    input_json: serde_json::Value,
    started_ms: Option<i64>,
) -> ToolInvocationDetail {
    let category = categorize_tool(&name, &input_json);
    let summary_label = item_summary_label(category, &name, &input_json);
    let mut detail = ToolInvocationDetail {
        tool_use_id: call_id,
        tool_name: name,
        category,
        status: ToolInvocationStatus::Running,
        summary_label,
        duration_ms: None,
        input_json,
        output_text: None,
        diff_preview: None,
        images: None,
        promoted_job_handle: None,
    };
    if started_ms.is_some() {
        detail.status = ToolInvocationStatus::Running;
    }
    detail
}

fn update_source_tool_input(
    slot: &mut Option<(serde_json::Value, bool)>,
    incoming: serde_json::Value,
    incoming_truncated: bool,
) {
    if incoming.is_null() {
        return;
    }
    let Some((existing, existing_truncated)) = slot.as_mut() else {
        *slot = Some((incoming, incoming_truncated));
        return;
    };
    if existing.is_null() {
        *existing = incoming;
        *existing_truncated = incoming_truncated;
        return;
    }
    let incoming_preferred = if *existing_truncated != incoming_truncated {
        !incoming_truncated
    } else {
        true
    };
    match (existing.as_object_mut(), incoming) {
        (Some(existing_map), serde_json::Value::Object(incoming_map)) => {
            for (k, v) in incoming_map {
                match existing_map.get(&k) {
                    None => {
                        existing_map.insert(k, v);
                    }
                    Some(prev) => {
                        if incoming_preferred && (!v.is_null() || prev.is_null()) {
                            existing_map.insert(k, v);
                        }
                    }
                }
            }
            if *existing_truncated && !incoming_truncated {
                *existing_truncated = false;
            }
        }
        (_, incoming) if incoming_preferred => {
            *existing = incoming;
            *existing_truncated = incoming_truncated;
        }
        _ => {}
    }
}

fn merge_json_with_primary(
    primary: &serde_json::Value,
    secondary: &serde_json::Value,
) -> serde_json::Value {
    match (primary, secondary) {
        (serde_json::Value::Object(p_map), serde_json::Value::Object(s_map)) => {
            let mut merged = p_map.clone();
            for (k, v) in s_map {
                match merged.get(k) {
                    None => {
                        merged.insert(k.clone(), v.clone());
                    }
                    Some(existing) if existing.is_null() && !v.is_null() => {
                        merged.insert(k.clone(), v.clone());
                    }
                    _ => {}
                }
            }
            serde_json::Value::Object(merged)
        }
        (serde_json::Value::Null, _) => secondary.clone(),
        _ => primary.clone(),
    }
}

fn resolve_merged_tool_input(
    committed: Option<&(serde_json::Value, bool)>,
    live: Option<&(serde_json::Value, bool)>,
) -> serde_json::Value {
    match (committed, live) {
        (Some((c_val, c_trunc)), Some((l_val, l_trunc))) => {
            if *c_trunc && !*l_trunc {
                merge_json_with_primary(l_val, c_val)
            } else {
                merge_json_with_primary(c_val, l_val)
            }
        }
        (Some((v, _)), None) | (None, Some((v, _))) => v.clone(),
        (None, None) => serde_json::Value::Null,
    }
}

fn tool_result_block_parts(block: &PublicToolResultBlockV1) -> (Option<String>, Option<bool>, bool) {
    let mut text = String::new();
    let mut truncated = false;
    for content in &block.content {
        if let PublicToolResultContentV1::Text(part) = content {
            if !text.is_empty() {
                text.push('\n');
            }
            text.push_str(&part.text.text);
            if part.text.truncated {
                truncated = true;
            }
        }
    }
    (
        if text.is_empty() { None } else { Some(text) },
        block.is_error,
        truncated,
    )
}

fn value_to_string(value: &serde_json::Value) -> Option<String> {
    match value {
        serde_json::Value::String(text) => Some(text.clone()),
        serde_json::Value::Object(map) => map
            .get("type")
            .or_else(|| map.get("state"))
            .or_else(|| map.get("name"))
            .and_then(serde_json::Value::as_str)
            .map(str::to_string),
        _ => None,
    }
}

fn value_to_map(value: Option<&serde_json::Value>) -> Option<BTreeMap<String, serde_json::Value>> {
    value.and_then(|value| {
        value.as_object().map(|object| {
            object
                .iter()
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect::<BTreeMap<_, _>>()
        })
    })
}

fn reason_for_alert(alert: &serde_json::Value) -> String {
    alert
        .as_str()
        .map(str::to_string)
        .or_else(|| value_to_string(alert))
        .unwrap_or_else(|| "cache_miss_alert".to_string())
}

// ============================================================================
// Interrogative projection
// ============================================================================

fn kind_tag_for_interrogative_type(kind: &InterrogativeType) -> InterrogativeKindTag {
    match kind {
        InterrogativeType::AskUserQuestion => InterrogativeKindTag::AskUserQuestion,
        InterrogativeType::Permission => InterrogativeKindTag::Permission,
        InterrogativeType::PlanHandoff => InterrogativeKindTag::PlanHandoff,
        InterrogativeType::GoalProposal => InterrogativeKindTag::GoalProposal,
        InterrogativeType::Confirmation => InterrogativeKindTag::Confirmation,
        InterrogativeType::Clarification => InterrogativeKindTag::Clarification,
        InterrogativeType::Capability => InterrogativeKindTag::Capability,
        InterrogativeType::Unknown(_) => InterrogativeKindTag::Unknown,
    }
}

fn kind_tag_from_str(kind: &str) -> InterrogativeKindTag {
    match kind {
        "ask_user_question" => InterrogativeKindTag::AskUserQuestion,
        "permission" => InterrogativeKindTag::Permission,
        "plan_handoff" => InterrogativeKindTag::PlanHandoff,
        "goal_proposal" => InterrogativeKindTag::GoalProposal,
        "confirmation" => InterrogativeKindTag::Confirmation,
        "clarification" => InterrogativeKindTag::Clarification,
        "capability" => InterrogativeKindTag::Capability,
        _ => InterrogativeKindTag::Unknown,
    }
}

fn pending_interrogative_from_event(
    daemon_event: &DaemonEvent,
    registered_at: Option<&str>,
) -> Option<PendingInterrogative> {
    match daemon_event {
        DaemonEvent::AskUserQuestion(event) => {
            let question = event
                .payload
                .questions
                .first()
                .map(|item| item.question.clone());
            let questions =
                serde_json::to_value(&event.payload.questions).unwrap_or(serde_json::Value::Array(vec![]));
            let payload = serde_json::json!({
                "questions": questions,
                "question": question,
                "text": question,
            });
            Some(PendingInterrogative {
                id: event.interrogative_id.clone(),
                kind: InterrogativeKindTag::AskUserQuestion,
                prompt_id: Some(event.prompt_id.clone()),
                subagent_handle: event.subagent_handle.clone(),
                registered_at: registered_at.map(str::to_string),
                question,
                payload,
            })
        }
        DaemonEvent::Interrogative(event) => {
            let kind = kind_tag_for_interrogative_type(&event.interrogative_type);
            let mut payload = serde_json::Map::new();
            payload.insert(
                "question".to_string(),
                serde_json::Value::String(event.question.clone()),
            );
            payload.insert(
                "text".to_string(),
                serde_json::Value::String(event.question.clone()),
            );
            if let Some(interrogative_type) = event.interrogative_type.as_str() {
                payload.insert(
                    "interrogative_type".to_string(),
                    serde_json::Value::String(interrogative_type.to_string()),
                );
            }
            if let Some(plan) = &event.plan_handoff {
                payload.insert(
                    "plan_path".to_string(),
                    serde_json::Value::String(plan.plan_path.clone()),
                );
                payload.insert(
                    "display_path".to_string(),
                    serde_json::Value::String(plan.display_path.clone()),
                );
                payload.insert(
                    "plan_text".to_string(),
                    serde_json::Value::String(plan.plan_text.clone()),
                );
                payload.insert(
                    "target_facet".to_string(),
                    serde_json::Value::String(plan.target_facet.clone()),
                );
                payload.insert(
                    "title".to_string(),
                    serde_json::Value::String(plan.title.clone()),
                );
                if let Ok(value) = serde_json::to_value(&plan.action_labels) {
                    payload.insert("action_labels".to_string(), value);
                }
                if let Ok(value) = serde_json::to_value(plan) {
                    payload.insert("plan_handoff".to_string(), value);
                }
            }
            if let Some(goal) = &event.goal_proposal {
                payload.insert(
                    "title".to_string(),
                    serde_json::Value::String(goal.title.clone()),
                );
                payload.insert(
                    "proposed_summary".to_string(),
                    serde_json::Value::String(goal.proposed_summary.clone()),
                );
                if let Some(path) = &goal.proposed_file_path {
                    payload.insert(
                        "proposed_file_path".to_string(),
                        serde_json::Value::String(path.clone()),
                    );
                }
                if let Ok(value) = serde_json::to_value(&goal.action_labels) {
                    payload.insert("action_labels".to_string(), value);
                }
                if let Ok(value) = serde_json::to_value(goal) {
                    payload.insert("goal_proposal".to_string(), value);
                }
            }
            if let Some(options) = &event.clarification_options {
                if let Ok(value) = serde_json::to_value(options) {
                    payload.insert("clarification_options".to_string(), value);
                }
            }
            if let Some(permission) = &event.permission_tool_call {
                if let Ok(value) = serde_json::to_value(permission) {
                    payload.insert("permission_tool_call".to_string(), value);
                }
            }
            if let Some(rule) = &event.permission_candidate_rule {
                if let Ok(value) = serde_json::to_value(rule) {
                    payload.insert("permission_candidate_rule".to_string(), value);
                }
            }
            if let Some(report) = &event.permission_classifier_unsure_report {
                if let Ok(value) = serde_json::to_value(report) {
                    payload.insert("permission_classifier_unsure_report".to_string(), value);
                }
            }
            if let Some(extension) = &event.extension_context {
                if let Ok(value) = serde_json::to_value(extension) {
                    payload.insert("extension_context".to_string(), value);
                }
            }
            if kind == InterrogativeKindTag::Unknown || !event.unknown_fields.is_empty() {
                let raw_event = serde_json::to_value(daemon_event)
                    .or_else(|_| serde_json::to_value(event))
                    .unwrap_or(serde_json::Value::Null);
                payload.insert("raw_event".to_string(), raw_event);
            }
            Some(PendingInterrogative {
                id: event.interrogative_id.clone(),
                kind,
                prompt_id: Some(event.prompt_id.clone()),
                subagent_handle: event.subagent_handle.clone(),
                registered_at: registered_at.map(str::to_string),
                question: Some(event.question.clone()),
                payload: serde_json::Value::Object(payload),
            })
        }
        _ => None,
    }
}

fn pending_from_preview(
    id: &str,
    kind_hint: &str,
    preview: Option<&PublicInterrogativePreviewV1>,
    registered_at: Option<&str>,
) -> PendingInterrogative {
    let kind = preview
        .map(|preview| kind_tag_for_interrogative_type(&preview.kind))
        .unwrap_or_else(|| kind_tag_from_str(kind_hint));
    let display = preview.map(|preview| preview.display.clone()).unwrap_or_default();
    let interrogative_type = preview
        .and_then(|preview| preview.kind.as_str())
        .or_else(|| (!kind_hint.is_empty()).then_some(kind_hint));
    let mut payload = serde_json::Map::new();
    payload.insert("question".to_string(), serde_json::Value::String(display.clone()));
    payload.insert("text".to_string(), serde_json::Value::String(display.clone()));
    if let Some(interrogative_type) = interrogative_type {
        payload.insert(
            "interrogative_type".to_string(),
            serde_json::Value::String(interrogative_type.to_string()),
        );
    }
    payload.insert(
        "preview".to_string(),
        preview
            .and_then(|preview| serde_json::to_value(preview).ok())
            .unwrap_or(serde_json::Value::Null),
    );
    PendingInterrogative {
        id: id.to_string(),
        kind,
        prompt_id: None,
        subagent_handle: None,
        registered_at: registered_at.map(str::to_string),
        question: if display.is_empty() {
            None
        } else {
            Some(display)
        },
        payload: serde_json::Value::Object(payload),
    }
}

// ============================================================================
// Scratch artifact scanning
// ============================================================================

pub(crate) fn artifact_kind_for_extension(extension: &str) -> Option<ArtifactKind> {
    match extension.to_ascii_lowercase().as_str() {
        "html" | "htm" => Some(ArtifactKind::Html),
        "md" => Some(ArtifactKind::Markdown),
        "mmd" | "mermaid" => Some(ArtifactKind::Mermaid),
        "svg" | "png" | "jpg" | "jpeg" | "webp" => Some(ArtifactKind::Image),
        _ => None,
    }
}

fn collect_scratch_files(base: &Path, current: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if depth > 6 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(current) else {
        return;
    };
    for entry in entries.flatten() {
        if depth == 0 && entry.file_name() == "uploads" {
            continue;
        }
        let path = entry.path();
        if path.is_dir() {
            if depth == 0 && entry.file_name() == "uploads" {
                continue;
            }
            collect_scratch_files(base, &path, depth + 1, out);
        } else if path.is_file() && path.starts_with(base) {
            out.push(path);
        }
    }
}

/// Scan a session `scratch/` directory for renderable artifacts.
pub fn scan_scratch_artifacts(scratch_dir: &Path) -> Vec<ArtifactEntry> {
    let mut files = Vec::new();
    collect_scratch_files(scratch_dir, scratch_dir, 0, &mut files);
    files.sort();
    files
        .into_iter()
        .filter_map(|path| {
            let extension = path.extension()?.to_str()?;
            let kind = artifact_kind_for_extension(extension)?;
            let relative = path
                .strip_prefix(scratch_dir)
                .ok()
                .map(|relative| relative.to_string_lossy().into_owned())
                .unwrap_or_else(|| path.to_string_lossy().into_owned());
            let title = path
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or(&relative)
                .to_string();
            let updated_at_ms = std::fs::metadata(&path)
                .ok()
                .and_then(|metadata| metadata.modified().ok())
                .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
                .map(|duration| duration.as_millis() as i64);
            Some(ArtifactEntry {
                artifact_key: relative,
                mentioned: false,
                kind,
                title,
                path: path.to_string_lossy().into_owned(),
                source: ArtifactSource::Scratch,
                updated_at_ms,
            })
        })
        .collect()
}

/// Derive archive risk from the session activity summary.
pub fn archive_risk_from_activity(activity: &SessionActivitySummary) -> ArchiveRiskSummary {
    let mut at_risk_items = Vec::new();
    if activity.turn_in_flight {
        at_risk_items.push("active turn".to_string());
    }
    if let Some(interrogative) = &activity.waiting_interrogative {
        let label = interrogative
            .summary
            .clone()
            .unwrap_or_else(|| format!("{:?}", interrogative.kind).to_ascii_lowercase());
        at_risk_items.push(format!("waiting interrogative: {label}"));
    }
    if activity.active_job_count > 0 {
        let plural = if activity.active_job_count == 1 { "" } else { "s" };
        at_risk_items.push(format!("{} running job{plural}", activity.active_job_count));
    }
    if activity.active_service_count > 0 {
        let plural = if activity.active_service_count == 1 {
            ""
        } else {
            "s"
        };
        at_risk_items.push(format!(
            "{} active service{plural}",
            activity.active_service_count
        ));
    }
    ArchiveRiskSummary {
        requires_double_confirm: !at_risk_items.is_empty(),
        at_risk_items,
    }
}

fn job_is_active(status: &str) -> bool {
    matches!(
        status.to_ascii_lowercase().as_str(),
        "running"
            | "queued"
            | "reserved"
            | "pending"
            | "starting"
            | "reconnecting"
            | "in_progress"
            | "stopping"
    )
}

// ============================================================================
// SessionReducer
// ============================================================================

impl SessionReducer {
    pub fn new(metadata: SessionMetadata) -> Self {
        let initial_cwd = normalize_abs_path(&metadata.project_path, &metadata.project_path)
            .unwrap_or_else(|| metadata.project_path.clone());
        let cwd_stack = if initial_cwd.is_empty() {
            Vec::new()
        } else {
            vec![initial_cwd.clone()]
        };
        Self {
            metadata,
            daemon_epoch: String::new(),
            cursor: String::new(),
            sync: None,
            state: None,
            catalog: None,
            jobs: Vec::new(),
            title_override: None,
            permission_monitor: "unknown".to_string(),
            notification_autodrain: false,
            notification_autodrain_known: false,
            monitor_event_seq: 0,
            autodrain_event_seq: 0,
            warm_cache: WarmCacheStatus::UnknownOrCold { pause_reason: None },
            cache_ttl_ms: 300_000,
            last_cached_tokens: None,
            activity_machine: SessionActivityMachine::new(),
            activity_seeded: false,
            last_history_delta_error: None,
            slots: Vec::new(),
            turns: HashMap::new(),
            preserved_non_success_outcomes: HashMap::new(),
            scratch_mentions: ScratchMentions::default(),
            remote_scratch_artifacts: Vec::new(),
            dirty_turns: Vec::new(),
            markers: HashMap::new(),
            hook_warning_counts: HashMap::new(),
            anonymous_compaction_ids: HashMap::new(),
            unknown_order: Vec::new(),
            unknown_by_id: HashMap::new(),
            history_seen: HashSet::new(),
            history_item_fingerprints: BTreeMap::new(),
            history_item_count: 0,
            history_truncation: None,
            history_window_gen: 0,
            window_start_slot: 0,
            snapshot_window_turns: DEFAULT_SNAPSHOT_WINDOW_TURNS,
            older_history_page_turns: DEFAULT_OLDER_HISTORY_PAGE_TURNS,
            max_retained_turns: DEFAULT_MAX_RETAINED_TURNS,
            evicted_turn_count: 0,
            evicted_turns: Vec::new(),
            next_turn_index: 0,
            interrogatives: Vec::new(),
            pending_resync: None,
            state_refresh_requested: false,
            jobs_refresh_requested: false,
            catalog_refresh_requested: false,
            evidence: Vec::new(),
            evidence_revision: 0,
            pending_evidence_calls: HashMap::new(),
            projected_tool_meta: HashMap::new(),
            projected_history_cursor: 0,
            timestamp_fallbacks: HistoryTimestampFallbacks::default(),
            tracked_cwd: initial_cwd,
            cwd_stack,
            subagent_cwds: HashMap::new(),
            subagent_parent_turns: HashMap::new(),
            removed_queue_item_revisions: HashMap::new(),
            reload_status: None,
            reload_event_seq: 0,
            reload_completed_seq: 0,
        }
    }

    pub fn reload_status(&self) -> Option<SessionReloadStatus> {
        self.reload_status.clone()
    }

    pub fn history_truncation(&self) -> Option<&BaselineHistoryTruncation> {
        self.history_truncation.as_ref()
    }

    /// Return the session directory reported by the daemon state snapshot, if any.
    pub fn session_dir(&self) -> Option<String> {
        self.state.as_ref().and_then(|s| s.session_dir.clone())
    }

    /// Inject scratch artifacts scanned remotely (via `pt-ssh-helper`) for a non-local session.
    /// Returns a `SessionAttachedUpdated` event if the injected list changed.
    pub fn set_remote_scratch_artifacts(
        &mut self,
        artifacts: Vec<ArtifactEntry>,
    ) -> Option<BridgeEvent> {
        if self.metadata.host_id == "local" {
            return None;
        }
        if self.remote_scratch_artifacts == artifacts {
            return None;
        }
        self.remote_scratch_artifacts = artifacts;
        Some(BridgeEvent::SessionAttachedUpdated {
            session_key: self.metadata.session_key.clone(),
            attached: self.attached(),
        })
    }

    /// Replay only public assistant steps and outcomes for a stopped session.
    pub fn index_saved_output(&mut self, item: &PublicHistoryItemV1) {
        if matches!(
            item.body,
            PublicHistoryBodyV1::AssistantMessage(_) | PublicHistoryBodyV1::TurnOutcomeV1(_)
        ) {
            self.apply_history_item(item, false, false);
        }
    }

    fn index_replayed_output(&mut self) {
        for turn in self.turns.values() {
            turn.index_mentions(&mut self.scratch_mentions);
        }
    }

    pub fn mark_saved_artifacts(&mut self, artifacts: &mut [ArtifactEntry]) {
        self.finalize_inactive_turns(None);
        self.index_replayed_output();
        self.scratch_mentions.mark(artifacts);
    }

    pub fn set_snapshot_window_turns(&mut self, turns: usize) {
        self.snapshot_window_turns = turns.max(1);
    }

    pub fn set_older_history_page_turns(&mut self, turns: usize) {
        self.older_history_page_turns = turns.max(1);
    }

    pub fn set_max_retained_turns(&mut self, turns: usize) {
        self.max_retained_turns = turns.max(1);
    }

    pub fn evicted_turn_count(&self) -> usize {
        self.evicted_turn_count
    }

    pub fn history_window_gen(&self) -> u64 {
        self.history_window_gen
    }

    pub fn reload_event_seq(&self) -> u64 {
        self.reload_event_seq
    }

    pub fn reload_completed_seq(&self) -> u64 {
        self.reload_completed_seq
    }

    pub fn seed_reload_status(&mut self, status: Option<SessionReloadStatus>) {
        self.reload_status = status;
    }

    pub fn set_reload_status(
        &mut self,
        status: Option<SessionReloadStatus>,
    ) -> Option<BridgeEvent> {
        if self.reload_status == status {
            return None;
        }
        self.reload_status = status;
        Some(BridgeEvent::SessionHeaderUpdated {
            session_key: self.metadata.session_key.clone(),
            header: self.header(),
        })
    }

    pub fn evidence(&self) -> Vec<EvidenceEntry> {
        self.evidence.clone()
    }

    pub fn evidence_revision(&self) -> u64 {
        self.evidence_revision
    }

    fn effective_project_path(&self) -> &str {
        self.state
            .as_ref()
            .and_then(|s| s.project_cwd.as_deref())
            .filter(|p| !p.trim().is_empty())
            .unwrap_or(self.metadata.project_path.as_str())
    }

    pub fn seed_evidence(&mut self, entries: Vec<EvidenceEntry>) {
        self.evidence = filter_contained_evidence(
            &entries,
            &self.metadata.host_id,
            self.effective_project_path(),
        );
    }

    pub fn set_evidence(&mut self, entries: Vec<EvidenceEntry>) {
        let filtered = filter_contained_evidence(
            &entries,
            &self.metadata.host_id,
            self.effective_project_path(),
        );
        if self.evidence != filtered {
            self.evidence = filtered;
            self.evidence_revision = self.evidence_revision.wrapping_add(1);
        }
    }

    fn project_containment(&self) -> ProjectContainment {
        ProjectContainment::new(&self.metadata.host_id, self.effective_project_path())
    }

    pub fn merge_projected_tool_meta(
        &mut self,
        meta: HashMap<(u64, String), ProjectedToolResultMeta>,
    ) {
        self.projected_tool_meta.extend(meta);
    }

    pub fn projected_history_cursor(&self) -> u64 {
        self.projected_history_cursor
    }

    pub fn set_projected_history_cursor(&mut self, cursor: u64) {
        self.projected_history_cursor = cursor;
    }

    pub fn replace_projected_tool_meta(
        &mut self,
        meta: HashMap<(u64, String), ProjectedToolResultMeta>,
        cursor: u64,
    ) {
        self.projected_tool_meta = meta;
        self.projected_history_cursor = cursor;
    }

    pub fn invalidate_projected_history_cursor(&mut self) {
        self.projected_history_cursor = 0;
        self.projected_tool_meta.clear();
    }

    pub fn activity_machine(&self) -> &SessionActivityMachine {
        &self.activity_machine
    }

    pub fn seed_activity_machine(&mut self, machine: SessionActivityMachine) {
        self.activity_machine = machine;
        self.activity_seeded = true;
    }

    pub fn apply_activity_transition(&mut self, transition: ActivityTransition) -> bool {
        self.activity_machine.apply(transition)
    }

    pub fn sync_read_state(&mut self, activity: &pt_bridge::SessionActivitySummary) {
        self.activity_machine.sync_read_state(activity);
    }

    pub fn last_history_delta_error(&self) -> Option<&str> {
        self.last_history_delta_error.as_deref()
    }

    pub fn note_history_delta_error(&mut self, error: &crate::error::ClientError) {
        let message = error.to_string();
        self.last_history_delta_error = Some(message.clone());
        self.activity_machine
            .apply(ActivityTransition::SetDomainError {
                domain: SessionErrorDomain::History,
                message: Some(format!("history delta fetch failed: {message}")),
            });
        self.pending_resync = Some((
            "history_delta_failed".to_string(),
            SnapshotReplaceReason::Resync,
        ));
    }

    pub fn record_history_delta_error(
        &mut self,
        error: &crate::error::ClientError,
    ) -> Vec<BridgeEvent> {
        self.note_history_delta_error(error);
        let message = error.to_string();
        let mut events = Vec::new();
        if matches!(error, crate::error::ClientError::Decode(_)) {
            let diagnostic = UnknownWireDiagnostic::decode_error(
                WireStreamKind::History,
                Some("history_delta".to_string()),
                None,
                serde_json::json!({ "error": message }).to_string(),
            );
            events.extend(self.record_unknown_diagnostics(&[diagnostic]));
        }
        events.extend(self.header_updated_event());
        events
    }

    pub fn record_jobs_refresh_error(
        &mut self,
        error: &crate::error::ClientError,
    ) -> Vec<BridgeEvent> {
        let message = error.to_string();
        self.activity_machine
            .apply(ActivityTransition::SetDomainError {
                domain: SessionErrorDomain::Jobs,
                message: Some(format!("jobs refresh failed: {message}")),
            });
        let mut events = Vec::new();
        if matches!(error, crate::error::ClientError::Decode(_)) {
            let diagnostic = UnknownWireDiagnostic::decode_error(
                WireStreamKind::HttpResponse,
                Some("jobs".to_string()),
                None,
                serde_json::json!({ "error": message }).to_string(),
            );
            events.extend(self.record_unknown_diagnostics(&[diagnostic]));
        }
        events.extend(self.header_updated_event());
        events
    }

    pub fn record_resync_decode_error(
        &mut self,
        error: &crate::error::ClientError,
    ) -> Vec<BridgeEvent> {
        self.record_resync_decode_error_for(error, SnapshotReplaceReason::Resync)
    }

    pub fn record_resync_decode_error_for(
        &mut self,
        error: &crate::error::ClientError,
        reason: SnapshotReplaceReason,
    ) -> Vec<BridgeEvent> {
        let message = error.to_string();
        match &mut self.pending_resync {
            Some((_, existing_reason)) => {
                if reason == SnapshotReplaceReason::Rewind {
                    *existing_reason = SnapshotReplaceReason::Rewind;
                }
            }
            None => {
                self.pending_resync = Some(("resync_decode_failed".to_string(), reason));
            }
        }
        self.activity_machine
            .apply(ActivityTransition::SetDomainError {
                domain: SessionErrorDomain::Resync,
                message: Some(format!("resync decode failed: {message}")),
            });
        let wire_type = if message.contains("GET /jobs") {
            "jobs"
        } else {
            "resync"
        };
        let diagnostic = UnknownWireDiagnostic::decode_error(
            WireStreamKind::HttpResponse,
            Some(wire_type.to_string()),
            None,
            serde_json::json!({ "error": message }).to_string(),
        );
        let mut events = self.record_unknown_diagnostics(&[diagnostic]);
        events.extend(self.header_updated_event());
        events
    }

    pub fn surviving_turns(&self) -> Vec<(u64, Option<String>)> {
        let mut out = Vec::with_capacity(self.evicted_turns.len() + self.turns.len());
        out.extend(self.evicted_turns.iter().cloned());
        for slot in &self.slots {
            if let TranscriptSlot::Turn(id) = slot {
                if let Some(turn) = self.turns.get(id) {
                    let prompt_id = turn.prompt_id.clone().or_else(|| Some(id.clone()));
                    out.push((turn.turn_index, prompt_id));
                }
            }
        }
        out
    }

    fn turn_index_for(&self, turn_id: &str) -> Option<u64> {
        if let Some(turn) = self.turns.get(turn_id) {
            return Some(turn.turn_index);
        }
        self.turns
            .values()
            .find(|turn| turn.prompt_id.as_deref() == Some(turn_id))
            .map(|turn| turn.turn_index)
    }

    fn latest_turn_index(&self) -> u64 {
        self.latest_main_turn()
            .map(|(idx, _)| idx)
            .unwrap_or_else(|| self.next_turn_index.saturating_sub(1))
    }

    fn latest_main_turn(&self) -> Option<(u64, Option<String>)> {
        for slot in self.slots.iter().rev() {
            if let TranscriptSlot::Turn(id) = slot {
                if let Some(turn) = self.turns.get(id) {
                    let prompt_id = turn.prompt_id.clone().or_else(|| Some(id.clone()));
                    return Some((turn.turn_index, prompt_id));
                }
            }
        }
        None
    }

    fn turn_prompt_id_at(&self, turn_index: u64) -> Option<String> {
        for slot in &self.slots {
            if let TranscriptSlot::Turn(id) = slot {
                if let Some(turn) = self.turns.get(id) {
                    if turn.turn_index == turn_index {
                        return turn.prompt_id.clone().or_else(|| Some(id.clone()));
                    }
                }
            }
        }
        None
    }

    fn resolve_subagent_parent_turn(
        &self,
        subagent_handle: &str,
        event_prompt_id: &str,
    ) -> (u64, Option<String>) {
        if let Some((turn_index, recorded_prompt_id)) =
            self.subagent_parent_turns.get(subagent_handle)
        {
            let prompt_id = recorded_prompt_id
                .clone()
                .or_else(|| self.turn_prompt_id_at(*turn_index));
            return (*turn_index, prompt_id);
        }
        if let Some(turn_index) = self.turn_index_for(event_prompt_id) {
            return (turn_index, self.turn_prompt_id_at(turn_index));
        }
        if let Some((turn_index, prompt_id)) = self.latest_main_turn() {
            return (turn_index, prompt_id);
        }
        (0, None)
    }

    pub fn set_cache_ttl_ms(&mut self, cache_ttl_ms: i64) {
        self.cache_ttl_ms = cache_ttl_ms.max(0);
    }

    pub fn cache_ttl_ms(&self) -> i64 {
        self.cache_ttl_ms
    }

    pub fn metadata(&self) -> &SessionMetadata {
        &self.metadata
    }

    pub fn daemon_epoch(&self) -> &str {
        &self.daemon_epoch
    }

    pub fn cursor(&self) -> &str {
        &self.cursor
    }

    pub fn known_history_count(&self) -> usize {
        self.history_item_count
    }

    pub fn history_item_fingerprints(&self) -> BTreeMap<u64, u64> {
        self.history_item_fingerprints.clone()
    }

    pub fn setting_event_seqs(&self) -> (u64, u64) {
        (self.monitor_event_seq, self.autodrain_event_seq)
    }

    pub fn take_resync_request(&mut self) -> Option<(String, SnapshotReplaceReason)> {
        self.pending_resync.take()
    }

    pub fn take_state_refresh_request(&mut self) -> bool {
        std::mem::take(&mut self.state_refresh_requested)
    }

    pub fn take_jobs_refresh_request(&mut self) -> bool {
        std::mem::take(&mut self.jobs_refresh_requested)
    }

    pub fn take_catalog_refresh_request(&mut self) -> bool {
        std::mem::take(&mut self.catalog_refresh_requested)
    }

    pub fn warm_cache_status(&self) -> WarmCacheStatus {
        self.warm_cache_at(now_ms())
    }

    pub fn warm_cache_at(&self, at_ms: i64) -> WarmCacheStatus {
        match &self.warm_cache {
            WarmCacheStatus::Warm { expires_at_ms, .. } if at_ms >= *expires_at_ms => {
                WarmCacheStatus::UnknownOrCold {
                    pause_reason: Some("cache_ttl_expired".to_string()),
                }
            }
            other => other.clone(),
        }
    }

    fn current_active_model(&self) -> Option<String> {
        self.sync
            .as_ref()
            .map(|sync| sync.selections.model.clone())
            .filter(|model| !model.is_empty())
            .or_else(|| {
                self.state
                    .as_ref()
                    .and_then(|state| state.active_model.clone())
                    .filter(|model| !model.is_empty())
            })
    }

    fn mark_warm(&mut self, model: Option<String>, cached_tokens: Option<u64>, at_ms: i64) {
        if let Some(tokens) = cached_tokens {
            self.last_cached_tokens = Some(tokens);
        }
        let model = model
            .filter(|model| !model.is_empty())
            .or_else(|| self.current_active_model())
            .unwrap_or_else(|| "unknown".to_string());
        self.warm_cache = WarmCacheStatus::Warm {
            expires_at_ms: at_ms + self.cache_ttl_ms,
            last_refreshed_at_ms: at_ms,
            cached_tokens: self.last_cached_tokens,
            model,
        };
    }

    // ------------------------------------------------------------------
    // Snapshot projections
    // ------------------------------------------------------------------

    pub fn header(&self) -> SessionHeaderState {
        let sync = self.sync.as_ref();
        let state = self.state.as_ref();
        let title = self
            .title_override
            .as_ref()
            .map(|(title, _)| title.clone())
            .or_else(|| sync.and_then(|sync| sync.title.clone()))
            .or_else(|| state.map(|state| state.session_title.clone()))
            .unwrap_or_else(|| self.metadata.project_name.clone());
        let title_is_manual = self
            .title_override
            .as_ref()
            .map(|(_, manual)| *manual)
            .or_else(|| sync.and_then(|sync| sync.title_applied))
            .unwrap_or(false);
        let starred = state.map(|state| state.session_starred).unwrap_or(false);
        let cwd = state
            .and_then(|state| state.cwd.clone())
            .or_else(|| state.and_then(|state| state.project_cwd.clone()))
            .unwrap_or_else(|| self.metadata.project_path.clone());
        let project_cwd = state
            .and_then(|state| state.project_cwd.clone())
            .unwrap_or_else(|| cwd.clone());
        let source_control = state
            .and_then(|state| state.source_control.as_ref())
            .map(|source| {
                if source.kind.is_empty() {
                    source.label.clone()
                } else if source.label.is_empty() {
                    source.kind.clone()
                } else {
                    format!("{} {}", source.kind, source.label)
                }
            });
        let active_facet = sync
            .map(|sync| sync.selections.facet.clone())
            .filter(|facet| !facet.is_empty())
            .unwrap_or_else(|| {
                state
                    .map(|state| state.active_facet.clone())
                    .unwrap_or_else(|| "execute".to_string())
            });
        let active_model = sync
            .map(|sync| sync.selections.model.clone())
            .filter(|model| !model.is_empty())
            .or_else(|| state.and_then(|state| state.active_model.clone()))
            .unwrap_or_default();
        let served_model = state
            .and_then(|state| state.served_model.as_ref())
            .and_then(value_to_string);
        let reasoning_effort = sync
            .and_then(|sync| sync.selections.effort.clone())
            .or_else(|| state.and_then(|state| state.active_reasoning_effort.clone()));
        let model_options = value_to_map(
            sync.and_then(|sync| sync.selections.request_options.as_ref())
                .or_else(|| state.and_then(|state| state.model_options.as_ref())),
        )
        .unwrap_or_default();
        let context_usage = sync
            .and_then(|sync| sync.context.usage.as_ref())
            .or_else(|| state.and_then(|state| state.context_usage.as_ref()))
            .map(|usage| ContextUsageGauge {
                used_tokens: usage.used_tokens,
                limit_tokens: usage.limit_tokens,
                effective_limit_tokens: usage.effective_limit_tokens,
                fixed_overhead_tokens: usage.fixed_overhead_tokens,
                usage_includes_fixed_overhead: usage.usage_includes_fixed_overhead,
                source: usage.source.clone(),
            });
        let goal = state
            .and_then(|state| state.current_goal.as_ref())
            .map(|goal| {
                (
                    goal.lifecycle.clone(),
                    goal.summary.clone(),
                    Some(goal.continuation_count),
                    state
                        .and_then(|state| state.goal_limits.as_ref())
                        .map(|limits| limits.max_continuations_per_goal),
                )
            })
            .or_else(|| {
                sync.and_then(|sync| sync.goal.as_ref())
                    .and_then(|goal| goal.current_goal.as_ref())
                    .map(|goal| {
                        (
                            goal.lifecycle.clone(),
                            goal.summary.clone(),
                            Some(goal.continuation_count),
                            state
                                .and_then(|state| state.goal_limits.as_ref())
                                .map(|limits| limits.max_continuations_per_goal),
                        )
                    })
            });
        let current_goal = goal.map(
            |(lifecycle, text, continuations_used, continuations_max)| HeaderGoalSummary {
                lifecycle,
                text,
                continuations_used,
                continuations_max,
                queued_control: None,
            },
        );
        let systemic_failure = state.and_then(|state| {
            let value = &state.systemic_failure;
            if value.is_null() {
                return None;
            }
            if let Some(map) = value.as_object() {
                if map.is_empty() {
                    return None;
                }
                if map.contains_key("revision")
                    && map
                        .get("reason")
                        .is_none_or(serde_json::Value::is_null)
                {
                    return None;
                }
            }
            Some(value.clone())
        });
        SessionHeaderState {
            title,
            title_is_manual,
            starred,
            cwd,
            project_cwd,
            source_control,
            active_facet,
            active_model,
            served_model,
            reasoning_effort,
            model_options,
            permission_monitor: self.permission_monitor.clone(),
            context_usage,
            current_goal,
            notification_autodrain: self.notification_autodrain,
            notification_autodrain_known: self.notification_autodrain_known,
            systemic_failure,
            reload_status: self.reload_status.clone(),
            harness_type: self.metadata.harness_type.clone(),
        }
    }

    pub fn catalog(&self) -> SessionCatalogState {
        let sync = self.sync.as_ref();
        let state = self.state.as_ref();
        let daemon_catalog = self.catalog.as_ref();
        let catalog_revision = sync
            .map(|sync| sync.catalog_revision.clone())
            .filter(|revision| !revision.is_empty())
            .or_else(|| daemon_catalog.map(|catalog| catalog.catalog_revision.clone()))
            .unwrap_or_else(|| "1".to_string());

        let facets = daemon_catalog
            .map(|catalog| {
                catalog
                    .facets
                    .iter()
                    .filter_map(catalog_facet_entry)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();

        let available = state.map(|s| s.available_models.as_slice()).unwrap_or_default();
        let models = match daemon_catalog {
            Some(catalog) if !catalog.models.is_empty() => catalog.models.iter().map(|model| {
                let capability = model.reasoning_capability.as_ref().or_else(|| {
                    available.iter().find(|m| m.name == model.name).map(|m| &m.reasoning)
                });
                let mut entry = catalog_model_entry(&model.name, capability);
                entry.provider = Some(model.provider.clone());
                entry.request_options = model.request_options.clone().map(serde_json::Value::Object);
                entry
            }).collect(),
            _ => available.iter().map(|model| catalog_model_entry(&model.name, Some(&model.reasoning))).collect(),
        };
        let model_groups = state.and_then(|s| s.model_groups.as_ref())
            .and_then(|catalog| catalog.groups.as_deref()).unwrap_or_default()
            .iter().map(|group| CatalogModelGroupEntry {
                name: group.name.clone(),
                members: group.candidates.clone(),
            }).collect();

        let named_entries = |values: &[serde_json::Value]| {
            values
                .iter()
                .filter_map(|value| {
                    let name = value.get("name").and_then(serde_json::Value::as_str)?;
                    Some(CatalogNamedEntry {
                        name: name.to_string(),
                        description: value
                            .get("description")
                            .and_then(serde_json::Value::as_str)
                            .map(str::to_string),
                    })
                })
                .collect::<Vec<_>>()
        };
        let mut skills = daemon_catalog
            .map(|catalog| named_entries(&catalog.skills))
            .unwrap_or_default();
        if skills.is_empty() {
            if let Some(state) = state {
                skills = state
                    .available_skills
                    .iter()
                    .filter(|name| !name.trim().is_empty())
                    .map(|name| CatalogNamedEntry {
                        name: name.clone(),
                        description: None,
                    })
                    .collect();
            }
        }
        let mut subagents = daemon_catalog
            .map(|catalog| named_entries(&catalog.subagents))
            .unwrap_or_default();
        if subagents.is_empty() {
            if let Some(state) = state {
                subagents = state
                    .available_subagents
                    .iter()
                    .filter(|name| !name.trim().is_empty())
                    .map(|name| CatalogNamedEntry {
                        name: name.clone(),
                        description: None,
                    })
                    .collect();
            }
        }
        let mcp_servers = self.mcp_catalog_entries();
        let plugins = daemon_catalog
            .map(|catalog| {
                catalog
                    .extensions
                    .iter()
                    .filter_map(|extension| {
                        let name = extension
                            .get("name")
                            .or_else(|| extension.get("plugin"))
                            .and_then(serde_json::Value::as_str)?;
                        let state = extension
                            .get("state")
                            .and_then(value_to_string)
                            .unwrap_or_else(|| "unknown".to_string());
                        Some(CatalogPluginEntry {
                            name: name.to_string(),
                            state,
                            detail: Some(extension.clone()),
                        })
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();

        SessionCatalogState {
            catalog_revision,
            context_clear_disabled: state
                .map(|state| state.context_clear_disabled)
                .unwrap_or(false),
            facets,
            models,
            model_groups,
            skills,
            subagents,
            mcp_servers,
            plugins,
        }
    }

    fn mcp_catalog_entries(&self) -> Vec<CatalogMcpServerEntry> {
        let mut entries: Vec<CatalogMcpServerEntry> = Vec::new();
        if let Some(catalog) = &self.catalog {
            for value in &catalog.mcp {
                let name = value
                    .get("name")
                    .or_else(|| value.get("server_name"))
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or_default();
                if name.is_empty() {
                    continue;
                }
                entries.push(CatalogMcpServerEntry {
                    name: name.to_string(),
                    transport: value
                        .get("transport")
                        .and_then(serde_json::Value::as_str)
                        .map(str::to_string),
                    state: value
                        .get("state")
                        .and_then(value_to_string)
                        .unwrap_or_else(|| "disconnected".to_string()),
                    enabled: value
                        .get("enabled")
                        .and_then(serde_json::Value::as_bool)
                        .unwrap_or(true),
                    tool_count: value
                        .get("tool_count")
                        .and_then(serde_json::Value::as_u64)
                        .map(|count| count as u32),
                    oauth_required: value
                        .get("oauth_required")
                        .and_then(serde_json::Value::as_bool),
                });
            }
        }
        if let Some(state) = &self.state {
            for server in &state.mcp_servers {
                let state_label = server
                    .status
                    .as_str()
                    .map(str::to_string)
                    .or_else(|| server.status.get("state").and_then(value_to_string))
                    .unwrap_or_else(|| "unknown".to_string());
                if let Some(existing) = entries
                    .iter_mut()
                    .find(|entry| entry.name == server.server_name)
                {
                    existing.state = state_label.clone();
                    existing.enabled = state_label != "disabled";
                    existing.tool_count = Some(server.tool_count);
                } else {
                    entries.push(CatalogMcpServerEntry {
                        name: server.server_name.clone(),
                        transport: None,
                        state: state_label.clone(),
                        enabled: state_label != "disabled",
                        tool_count: Some(server.tool_count),
                        oauth_required: None,
                    });
                }
            }
        }
        entries
    }

    pub fn attached(&self) -> SessionAttachedState {
        let state = self.state.as_ref();
        let sync = self.sync.as_ref();
        let mut jobs = self.jobs.clone();
        if jobs.is_empty() {
            if let Some(sync) = sync {
                jobs = sync
                    .jobs
                    .iter()
                    .map(|job| JobSummary {
                        handle: job.handle.clone(),
                        parent_handle: None,
                        job_kind: job.kind.clone(),
                        status: job.status.clone(),
                        label: job.handle.clone(),
                        command_or_model: None,
                        started_at: None,
                        duration_ms: None,
                    })
                    .collect();
            }
        }
        let project_root = self.effective_project_path();
        let containment = self.project_containment();
        let flags = state
            .map(|state| {
                state
                    .flags
                    .iter()
                    .filter_map(|flag| {
                        let path = if containment.has_local_root() {
                            let resolved = containment.resolve_abs_path(&flag.path, project_root)?;
                            if !containment.is_allowed_for_session(&resolved) {
                                return None;
                            }
                            containment.strip_project_root(&resolved)?
                        } else {
                            flag.path.clone()
                        };
                        Some(FlaggedFileEntry {
                            path,
                            mode: Some(flag.mode.clone()),
                            note: None,
                        })
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let mut artifacts = if self.metadata.host_id == "local" {
            state
                .and_then(|state| state.session_dir.as_ref())
                .map(|session_dir| {
                    scan_scratch_artifacts(&PathBuf::from(session_dir).join("scratch"))
                })
                .unwrap_or_default()
        } else {
            self.remote_scratch_artifacts.clone()
        };
        self.scratch_mentions.mark(&mut artifacts);
        let surfaces = sync
            .map(|sync| {
                sync.surfaces
                    .iter()
                    .map(|surface| {
                        let http_path = match &surface.source {
                            pt_wire::SurfaceSourceV1::PluginHttp { path } => path.clone(),
                        };
                        PluginSurfaceEntry {
                            plugin: surface.plugin_name.clone(),
                            surface_id: surface.surface_id.clone(),
                            generation: surface.generation.clone(),
                            revision: surface.revision.clone(),
                            http_path,
                        }
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let todos = match state {
            Some(state) if !state.todos.is_empty() => state.todos.as_slice(),
            Some(state) => state.todos.as_slice(),
            None => sync.map(|sync| sync.todos.as_slice()).unwrap_or(&[]),
        };
        let todos = todos
            .iter()
            .map(|todo| TodoEntry {
                id: todo.id.to_string(),
                title: todo.title.clone(),
                status: todo.status.clone(),
                depends_on: todo
                    .dependencies
                    .iter()
                    .map(|id| id.to_string())
                    .collect(),
            })
            .collect();
        let active_plan = state
            .and_then(|state| state.active_plan.as_ref())
            .map(|plan| {
                if plan.contains('\n') {
                    ActivePlanSnapshot {
                        path: None,
                        content: plan.clone(),
                    }
                } else {
                    let content = if self.metadata.host_id == "local" {
                        std::fs::read_to_string(plan).unwrap_or_default()
                    } else {
                        String::new()
                    };
                    ActivePlanSnapshot {
                        path: Some(plan.clone()),
                        content,
                    }
                }
            });
        SessionAttachedState {
            jobs,
            flags,
            artifacts,
            surfaces,
            todos,
            active_plan,
        }
    }

    fn fyi_updates(&self) -> Vec<String> {
        self.state
            .as_ref()
            .map(|state| {
                state
                    .conversation_updates
                    .iter()
                    .map(|update| update.text.clone())
                    .collect()
            })
            .unwrap_or_default()
    }

    fn latest_fyi(&self) -> Option<String> {
        self.state.as_ref().and_then(|state| {
            state
                .conversation_updates
                .iter()
                .rev()
                .map(|update| update.text.trim())
                .find(|text| !text.is_empty())
                .map(str::to_string)
        })
    }

    fn queued_inputs(&self) -> Vec<QueuedInputPreview> {
        self.sync
            .as_ref()
            .map(|sync| {
                let rev = sync.queue.revision.parse::<u64>().ok();
                sync.queue
                    .items
                    .iter()
                    .map(|item| QueuedInputPreview {
                        id: item.queue_item_id.clone(),
                        preview: item.content_preview.clone(),
                        image_count: item.image_count,
                        queue_revision: rev,
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    fn encode_history_cursor(&self, slot_index: usize) -> String {
        format!("w:{}:{slot_index}", self.history_window_gen)
    }

    fn decode_history_cursor(token: &str) -> Option<(u64, usize)> {
        let rest = token.strip_prefix("w:")?;
        let (gen_str, slot_str) = rest.split_once(':')?;
        let gen = gen_str.parse::<u64>().ok()?;
        let slot = slot_str.parse::<usize>().ok()?;
        Some((gen, slot))
    }

    fn materialize_slot_range(&self, start: usize, end: usize) -> Vec<TranscriptItem> {
        let len = self.slots.len();
        let start = start.min(len);
        let end = end.min(len).max(start);
        let mut items = Vec::with_capacity(end - start);
        for slot in &self.slots[start..end] {
            match slot {
                TranscriptSlot::Turn(turn_id) => {
                    if let Some(turn) = self.turns.get(turn_id) {
                        items.push(TranscriptItem::Turn(turn.materialize()));
                    }
                }
                TranscriptSlot::Marker(marker_id) => {
                    if let Some(marker) = self.markers.get(marker_id) {
                        items.push(TranscriptItem::LifecycleMarker(marker.clone()));
                    }
                }
                TranscriptSlot::Unknown(diagnostic_id) => {
                    if let Some(diagnostic) = self.unknown_by_id.get(diagnostic_id) {
                        items.push(TranscriptItem::UnknownWire {
                            diagnostic: diagnostic.clone(),
                        });
                    }
                }
            }
        }
        items
    }

    fn recompute_tail_window(&mut self) {
        let mut seen_turns = 0usize;
        let mut start = 0usize;
        for (idx, slot) in self.slots.iter().enumerate().rev() {
            if matches!(slot, TranscriptSlot::Turn(_)) {
                seen_turns += 1;
                if seen_turns == self.snapshot_window_turns {
                    start = idx;
                    break;
                }
            }
        }
        if start > 0
            && !self.slots[..start]
                .iter()
                .any(|slot| matches!(slot, TranscriptSlot::Turn(_)))
        {
            start = 0;
        }
        self.window_start_slot = start;
    }

    fn enforce_retained_turn_cap(&mut self) -> bool {
        let total_turns = self
            .slots
            .iter()
            .filter(|slot| matches!(slot, TranscriptSlot::Turn(_)))
            .count();
        if total_turns <= self.max_retained_turns {
            return false;
        }
        let to_evict = total_turns - self.max_retained_turns;
        let had_evicted_marker = matches!(
            self.slots.first(),
            Some(TranscriptSlot::Marker(id)) if id == "history-evicted"
        );
        let scan_start = usize::from(had_evicted_marker);
        let mut evicted_so_far = 0usize;
        let mut cut_end = scan_start;
        for (idx, slot) in self.slots.iter().enumerate().skip(scan_start) {
            if matches!(slot, TranscriptSlot::Turn(_)) {
                evicted_so_far += 1;
                if evicted_so_far == to_evict {
                    cut_end = idx + 1;
                    break;
                }
            }
        }
        if cut_end <= scan_start {
            return false;
        }

        let removed_slots: Vec<TranscriptSlot> = self.slots.drain(scan_start..cut_end).collect();
        let removed_count = removed_slots.len();
        for slot in removed_slots {
            match slot {
                TranscriptSlot::Turn(turn_id) => {
                    self.preserved_non_success_outcomes.remove(&turn_id);
                    self.activity_machine.clear_non_success_outcome(&turn_id);
                    if let Some(turn) = self.turns.remove(&turn_id) {
                        // An incremental history page can evict a turn before its delta flushes.
                        turn.index_mentions(&mut self.scratch_mentions);
                        if let Some(pid) = turn.prompt_id.as_deref() {
                            if pid != turn_id {
                                self.preserved_non_success_outcomes.remove(pid);
                                self.activity_machine.clear_non_success_outcome(pid);
                            }
                        }
                        let prompt_id = turn.prompt_id.or_else(|| Some(turn_id));
                        self.evicted_turns.push((turn.turn_index, prompt_id));
                    }
                    self.evicted_turn_count += 1;
                }
                TranscriptSlot::Marker(marker_id) => {
                    if marker_id != "history-evicted" {
                        self.markers.remove(&marker_id);
                        self.hook_warning_counts.remove(&marker_id);
                    }
                }
                TranscriptSlot::Unknown(_) => {}
            }
        }

        let marker = build_history_evicted_marker(self.evicted_turn_count, self.max_retained_turns);
        self.markers.insert(marker.id.clone(), marker);
        if !had_evicted_marker {
            self.slots
                .insert(0, TranscriptSlot::Marker("history-evicted".to_string()));
            if self.window_start_slot > 0 {
                self.window_start_slot = self
                    .window_start_slot
                    .saturating_sub(removed_count)
                    .saturating_add(1)
                    .min(self.slots.len());
            }
        } else if self.window_start_slot > 1 {
            self.window_start_slot = self
                .window_start_slot
                .saturating_sub(removed_count)
                .max(1)
                .min(self.slots.len());
        } else {
            self.window_start_slot = 0;
        }

        if self.window_start_slot > 0
            && !self.slots[..self.window_start_slot]
                .iter()
                .any(|slot| matches!(slot, TranscriptSlot::Turn(_)))
        {
            self.window_start_slot = 0;
        }
        self.history_window_gen = self.history_window_gen.wrapping_add(1);
        true
    }

    pub fn transcript(&self) -> Vec<TranscriptItem> {
        let start = self.window_start_slot.min(self.slots.len());
        self.materialize_slot_range(start, self.slots.len())
    }

    pub fn full_transcript(&self) -> Vec<TranscriptItem> {
        self.materialize_slot_range(0, self.slots.len())
    }

    pub fn load_older_history(
        &mut self,
        before_token: &str,
        max_turns: Option<usize>,
    ) -> Result<LoadOlderHistoryResponse, LoadOlderHistoryError> {
        let Some((gen, cursor_slot)) = Self::decode_history_cursor(before_token) else {
            return Err(LoadOlderHistoryError::StaleCursor);
        };
        if gen != self.history_window_gen || cursor_slot > self.slots.len() {
            return Err(LoadOlderHistoryError::StaleCursor);
        }
        let end = cursor_slot;
        if end == 0 {
            self.window_start_slot = 0;
            return Ok(LoadOlderHistoryResponse {
                session_key: self.metadata.session_key.clone(),
                prepended_items: Vec::new(),
                has_older_history: false,
                oldest_history_token: None,
            });
        }

        let page_turns = max_turns.unwrap_or(self.older_history_page_turns).max(1);
        let mut seen_turns = 0usize;
        let mut new_start = 0usize;
        for idx in (0..end).rev() {
            if matches!(self.slots[idx], TranscriptSlot::Turn(_)) {
                seen_turns += 1;
                if seen_turns == page_turns {
                    new_start = idx;
                    break;
                }
            }
        }
        if new_start > 0
            && !self.slots[..new_start]
                .iter()
                .any(|slot| matches!(slot, TranscriptSlot::Turn(_)))
        {
            new_start = 0;
        }

        let prepended_items = self.materialize_slot_range(new_start, end);
        self.window_start_slot = self.window_start_slot.min(new_start);
        let has_older_history = new_start > 0;
        let oldest_history_token = has_older_history.then(|| self.encode_history_cursor(new_start));
        Ok(LoadOlderHistoryResponse {
            session_key: self.metadata.session_key.clone(),
            prepended_items,
            has_older_history,
            oldest_history_token,
        })
    }

    pub fn snapshot(&self) -> SessionViewSnapshot {
        let window_start = self.window_start_slot.min(self.slots.len());
        let has_older_history = window_start > 0;
        let oldest_history_token =
            has_older_history.then(|| self.encode_history_cursor(window_start));
        SessionViewSnapshot {
            session_key: self.metadata.session_key.clone(),
            daemon_epoch: self.daemon_epoch.clone(),
            cursor: self.cursor.clone(),
            has_older_history,
            oldest_history_token,
            header: self.header(),
            catalog: self.catalog(),
            fyi_updates: self.fyi_updates(),
            queued_inputs: self.queued_inputs(),
            interrogatives: self.interrogatives.clone(),
            transcript: self.materialize_slot_range(window_start, self.slots.len()),
            attached: self.attached(),
        }
    }

    pub fn activity(&self) -> SessionActivitySummary {
        let mut active_job_count = 0u32;
        let mut active_service_count = 0u32;
        for job in &self.jobs {
            if job_is_active(&job.status) {
                if job.job_kind == "service" {
                    active_service_count += 1;
                } else {
                    active_job_count += 1;
                }
            }
        }
        let waiting_interrogative = self.interrogatives.first().map(|interrogative| {
            WaitingInterrogativeSummary {
                id: interrogative.id.clone(),
                kind: interrogative.kind,
                summary: interrogative.question.clone().or_else(|| {
                    interrogative
                        .payload
                        .get("text")
                        .and_then(serde_json::Value::as_str)
                        .map(str::to_string)
                }),
            }
        });
        self.activity_machine
            .summary(active_job_count, active_service_count, waiting_interrogative)
    }

    pub fn summary(&self) -> SessionSummary {
        let header = self.header();
        let activity = self.activity();
        let archive_risk = archive_risk_from_activity(&activity);
        let latest_turn_ms = self
            .turns
            .values()
            .filter_map(|t| t.ended_at_ms.or(t.last_activity_ms).or(t.started_at_ms))
            .filter_map(|ms| u64::try_from(ms).ok())
            .max();
        let started_ms = self
            .metadata
            .started_at
            .as_deref()
            .and_then(parse_rfc3339_ms)
            .and_then(|ms| u64::try_from(ms).ok());
        let last_active_at_ms = [self.metadata.last_active_at_ms, started_ms, latest_turn_ms]
            .into_iter()
            .flatten()
            .max();
        SessionSummary {
            session_key: self.metadata.session_key.clone(),
            host_id: self.metadata.host_id.clone(),
            remote_host_label: self.metadata.remote_host_label.clone(),
            session_id: self.metadata.session_id.clone(),
            project_path: self.metadata.project_path.clone(),
            project_name: self.metadata.project_name.clone(),
            title: header.title,
            starred: header.starred,
            started_at: self.metadata.started_at.clone(),
            last_active_at_ms,
            last_user_prompt_at_ms: self.metadata.last_user_prompt_at_ms,
            latest_fyi: self.latest_fyi(),
            harness_type: self.metadata.harness_type.clone(),
            lifecycle: self.metadata.lifecycle,
            activity,
            warm_cache: self.warm_cache_status(),
            archive_risk,
        }
    }

    // ------------------------------------------------------------------
    // Baseline replacement and diagnostics
    // ------------------------------------------------------------------

    fn record_unknown_diagnostics(
        &mut self,
        diagnostics: &[UnknownWireDiagnostic],
    ) -> Vec<BridgeEvent> {
        let mut events = Vec::new();
        for diagnostic in diagnostics {
            if self.unknown_by_id.contains_key(&diagnostic.id) {
                continue;
            }
            if events.is_empty() {
                events.extend(self.flush_dirty_turns());
            }
            self.unknown_by_id
                .insert(diagnostic.id.clone(), diagnostic.clone());
            self.unknown_order.push(diagnostic.id.clone());
            self.slots
                .push(TranscriptSlot::Unknown(diagnostic.id.clone()));
            events.push(BridgeEvent::SessionUnknownWire {
                session_key: self.metadata.session_key.clone(),
                diagnostic: diagnostic.clone(),
            });
        }
        events
    }

    pub fn ingest_unknown_diagnostics(
        &mut self,
        diagnostics: &[UnknownWireDiagnostic],
    ) -> Vec<BridgeEvent> {
        self.record_unknown_diagnostics(diagnostics)
    }

    pub fn replace_baseline(
        &mut self,
        input: BaselineInput,
        reason: SnapshotReplaceReason,
    ) -> Vec<BridgeEvent> {
        let mut pre_events = self.flush_dirty_turns();
        let BaselineInput {
            sync,
            post_history_sync,
            state,
            daemon_state,
            history_items,
            history_diagnostics,
            history_truncation,
            projected_tool_meta,
            jobs,
            jobs_diagnostics,
            permission_monitor,
            notification_autodrain,
            monitor_seq_before,
            autodrain_seq_before,
        } = input;
        let Fetched {
            value: sync_value,
            diagnostics: sync_diags,
        } = sync;
        let Fetched {
            value: state_value,
            diagnostics: state_diags,
        } = state;
        let Fetched {
            value: catalog_value,
            diagnostics: catalog_diags,
        } = daemon_state;

        let new_epoch = sync_value.daemon_epoch.clone();
        let epoch_changed = !self.daemon_epoch.is_empty() && self.daemon_epoch != new_epoch;
        if epoch_changed {
            self.reload_status = None;
        }
        if epoch_changed || self.daemon_epoch.is_empty() {
            self.warm_cache = WarmCacheStatus::UnknownOrCold {
                pause_reason: None,
            };
            self.last_cached_tokens = None;
        }
        self.daemon_epoch = new_epoch;
        self.cursor = sync_value.cursor.clone();
        self.match_compaction_history(&history_items, reason);
        self.slots.clear();
        self.turns.clear();
        self.scratch_mentions = ScratchMentions::default();
        self.evicted_turns.clear();
        self.evicted_turn_count = 0;
        let previous_markers = std::mem::take(&mut self.markers);
        self.hook_warning_counts.clear();
        self.history_seen.clear();
        self.history_item_fingerprints.clear();
        self.history_item_count = 0;
        self.next_turn_index = 0;
        self.history_truncation = history_truncation.clone();
        self.title_override = None;
        if self.monitor_event_seq == monitor_seq_before {
            self.permission_monitor =
                permission_monitor.unwrap_or_else(|| "unknown".to_string());
        }
        if self.autodrain_event_seq == autodrain_seq_before {
            match notification_autodrain {
                Some(enabled) => {
                    self.notification_autodrain = enabled;
                    self.notification_autodrain_known = true;
                }
                None => {
                    self.notification_autodrain = false;
                    self.notification_autodrain_known = false;
                }
            }
        }
        self.pending_resync = None;
        self.state_refresh_requested = false;
        self.jobs_refresh_requested = false;
        self.catalog_refresh_requested = false;

        self.sync = Some(sync_value.clone());
        self.removed_queue_item_revisions.clear();
        self.state = Some(state_value.clone());
        self.catalog = Some(catalog_value);
        self.jobs = jobs;

        let prior_evidence = std::mem::take(&mut self.evidence);
        self.pending_evidence_calls.clear();
        self.subagent_cwds.clear();
        self.subagent_parent_turns.clear();
        self.projected_tool_meta = projected_tool_meta;
        self.projected_history_cursor = 0;
        let initial_replay_cwd = state_value
            .project_cwd
            .as_deref()
            .filter(|p| !p.trim().is_empty())
            .or_else(|| {
                (!self.metadata.project_path.trim().is_empty())
                    .then_some(self.metadata.project_path.as_str())
            })
            .or(state_value.cwd.as_deref())
            .unwrap_or("");
        self.tracked_cwd = normalize_abs_path(initial_replay_cwd, initial_replay_cwd)
            .unwrap_or_else(|| initial_replay_cwd.to_string());
        self.cwd_stack = if self.tracked_cwd.is_empty() {
            Vec::new()
        } else {
            vec![self.tracked_cwd.clone()]
        };

        let mut confirmed_outcomes: Vec<(String, TurnOutcomeClass)> = Vec::new();
        for item in &history_items {
            let _ = self.apply_history_item(item, false, false);
            if let PublicHistoryBodyV1::TurnOutcomeV1(body) = &item.body {
                let detail = self.turns.get(&body.prompt_id).and_then(|t| match &t.completion {
                    TurnCompletionState::Failed { error_message, .. }
                        if !is_generic_turn_failure_message(error_message) =>
                    {
                        Some(error_message.as_str())
                    }
                    _ => None,
                });
                confirmed_outcomes.push((
                    body.prompt_id.clone(),
                    classify_turn_outcome(&body.outcome, detail),
                ));
            }
        }
        self.restore_compactions(previous_markers, &state_value, reason);
        if reason == SnapshotReplaceReason::Rewind || history_truncation.is_none() {
            self.preserved_non_success_outcomes
                .retain(|id, _| self.turns.contains_key(id));
            self.activity_machine
                .retain_non_success_outcomes(|id| self.turns.contains_key(id));
        }

        if let Some(trunc) = &history_truncation {
            let marker = build_history_truncated_marker(trunc);
            let _ = self.add_marker(marker.id.clone(), marker, false);
        }

        if let Some(state_cwd) = state_value.cwd.as_deref().filter(|p| !p.trim().is_empty()) {
            if let Some(norm) = normalize_abs_path(state_cwd, &self.tracked_cwd) {
                self.tracked_cwd = norm;
            }
        }

        let confirmed_outcome_ids: HashSet<&str> = confirmed_outcomes
            .iter()
            .map(|(id, _)| id.as_str())
            .collect();
        let use_reconcile = reason != SnapshotReplaceReason::Initial || self.activity_seeded;
        let is_turn_already_finalized = |id: &str| {
            if use_reconcile {
                self.activity_machine
                    .is_turn_finalized_in_baseline(id, &confirmed_outcome_ids)
            } else {
                confirmed_outcome_ids.contains(id)
            }
        };
        let active_turn_state = sync_value.turn.as_ref().filter(|t| t.phase != "idle");
        let raw_active_turn_id = active_turn_state.map(|turn_state| {
            turn_state
                .prompt_id
                .clone()
                .unwrap_or_else(|| format!("turn-{}", turn_state.generation))
        });
        let active_turn_already_finalized = raw_active_turn_id
            .as_deref()
            .is_some_and(&is_turn_already_finalized);
        let active_turn_id = if active_turn_already_finalized {
            None
        } else {
            raw_active_turn_id
        };

        let anonymous_turn_in_flight =
            state_value.turn_in_flight && active_turn_id.is_none() && !active_turn_already_finalized;
        let systemic_error = summarize_systemic_failure(&state_value.systemic_failure);
        let pre_idle = active_turn_state.is_none() && !state_value.turn_in_flight;
        let idle_snapshot_confirmed = pre_idle
            && idle_sync_confirmed_after_history(&sync_value, post_history_sync.as_ref());
        let active_snapshot_confirmed = !pre_idle
            && !active_turn_already_finalized
            && active_sync_confirmed_after_history(&sync_value, post_history_sync.as_ref());
        // History can race ahead of /sync: a prompt appended after an idle snapshot, or a
        // queued turn started after an active turn finished, may still be waiting for its
        // TurnStarted event to replay. Because non_public records can inflate
        // sync.history.total_items above the public count, we validate both idle and active
        // snapshots against a post-history /sync before seeding unresolved turns as finalized.
        let protected_turn_id = active_turn_id.as_deref().or_else(|| {
            let item = history_items.last()?;
            let id = item.prompt_id.as_deref()?;
            ((history_items.len() as u64) > sync_value.history.total_items
                && matches!(item.body, PublicHistoryBodyV1::UserMessage(_))
                && !is_turn_already_finalized(id))
            .then_some(id)
        });
        let allow_finalize_unresolved =
            !anonymous_turn_in_flight && (idle_snapshot_confirmed || active_snapshot_confirmed);

        // Reconciliation excludes turns still active or awaiting an outcome after replay.
        // While an anonymous turn is in flight, or when an idle snapshot was not confirmed
        // against a post-history /sync, unresolved prompts must not be seeded as finalized.
        let finalized_turn_ids: Vec<String> = self
            .slots
            .iter()
            .filter_map(|slot| match slot {
                TranscriptSlot::Turn(id)
                    if protected_turn_id != Some(id.as_str())
                        && (allow_finalize_unresolved
                            || is_turn_already_finalized(id.as_str())) =>
                {
                    Some(id.clone())
                }
                _ => None,
            })
            .collect();
        if use_reconcile {
            self.activity_machine
                .apply(ActivityTransition::ReconcileBaseline {
                    finalized_turn_ids,
                    confirmed_outcomes,
                    active_turn_id: active_turn_id.clone(),
                    anonymous_turn_in_flight,
                    systemic_error,
                });
        } else {
            self.activity_machine
                .apply(ActivityTransition::SeedBaseline {
                    finalized_turn_ids,
                    active_turn_id: active_turn_id.clone(),
                    anonymous_turn_in_flight,
                    systemic_error,
                });
        }
        if let Some(turn) = sync_value.turn.as_ref().filter(|turn| turn.cancel_requested) {
            self.activity_machine.record_cancellation(turn.prompt_id.as_deref());
        }
        if idle_snapshot_confirmed && history_truncation.is_none() {
            let pending = self.activity_machine.pending_outcome_turn_id().map(str::to_owned);
            let inferred = self.activity_machine.finalize_idle_turn();
            if let (Some(turn_id), Some(outcome)) = (pending, inferred) {
                if let Some(turn) = self.turns.get_mut(&turn_id) {
                    if turn.ended_at_ms.is_none() {
                        if let Some(fallback_ended_ms) =
                            self.timestamp_fallbacks.turn_ended_at_ms.get(&turn_id).copied()
                        {
                            turn.ended_at_ms = Some(fallback_ended_ms);
                        }
                    }
                    let elapsed_end = turn
                        .ended_at_ms
                        .or(turn.last_assistant_emitted_ms)
                        .or(turn.last_activity_ms);
                    let duration_ms = turn.duration_ms(elapsed_end);
                    match outcome {
                        TurnOutcomeClass::Failed { message } => {
                            let completion = TurnCompletionState::Failed {
                                duration_ms,
                                error_message: message,
                                raw: None,
                            };
                            if turn.finalize_inferred_with(completion.clone()) {
                                self.record_preserved_non_success_outcome(&turn_id, &completion);
                            }
                        }
                        TurnOutcomeClass::Cancelled => {
                            let completion = TurnCompletionState::Cancelled {
                                duration_ms,
                                reason: None,
                            };
                            if turn.finalize_inferred_with(completion.clone()) {
                                self.record_preserved_non_success_outcome(&turn_id, &completion);
                            }
                        }
                        TurnOutcomeClass::Completed => {
                            turn.finalize_inferred_completed();
                            self.preserved_non_success_outcomes.remove(&turn_id);
                            self.activity_machine.clear_non_success_outcome(&turn_id);
                        }
                    }
                }
            }
        }
        self.activity_seeded = true;

        if let (Some(turn_state), Some(turn_id)) = (active_turn_state, active_turn_id.as_ref()) {
            let started = parse_uuid_v7_ms(turn_id).unwrap_or_else(now_ms);
            {
                let turn = self.ensure_turn(turn_id, Some(started));
                turn.generation = Some(turn_state.generation);
                if turn.prompt_id.is_none() {
                    turn.prompt_id = turn_state.prompt_id.clone();
                }
                turn.set_started(started);
                turn.set_phase(turn_state.phase.clone());
                turn.seed_live_from_active_blocks(&sync_value.active_blocks);
            }
        }

        let _ = self.finalize_inactive_turns(protected_turn_id);
        self.timestamp_fallbacks = HistoryTimestampFallbacks::default();

        let surviving_turns = self.surviving_turns();
        let fresh_evidence = std::mem::take(&mut self.evidence);
        let merged = merge_reopened_evidence(
            prior_evidence,
            fresh_evidence,
            &surviving_turns,
            reason == SnapshotReplaceReason::Rewind,
        );
        self.evidence = filter_contained_evidence(
            &merged,
            &self.metadata.host_id,
            self.effective_project_path(),
        );
        self.evidence_revision = self.evidence_revision.wrapping_add(1);

        self.interrogatives = self.build_baseline_interrogatives(&state_value, &sync_value);

        for id in self.unknown_order.clone() {
            self.slots.push(TranscriptSlot::Unknown(id));
        }

        let mut all_diagnostics = Vec::new();
        all_diagnostics.extend(sync_diags);
        all_diagnostics.extend(state_diags);
        all_diagnostics.extend(catalog_diags);
        all_diagnostics.extend(history_diagnostics);
        all_diagnostics.extend(jobs_diagnostics);
        pre_events.extend(self.record_unknown_diagnostics(&all_diagnostics));
        let evicted = self.enforce_retained_turn_cap();
        // Eviction indexes removed turns. Include all retained turns before windowing.
        self.index_replayed_output();
        if !evicted {
            self.history_window_gen = self.history_window_gen.wrapping_add(1);
        }
        self.recompute_tail_window();
        let snapshot = self.snapshot();
        pre_events.push(BridgeEvent::SessionSnapshotReplaced {
            session_key: self.metadata.session_key.clone(),
            snapshot: Box::new(snapshot),
            reason,
        });
        pre_events
    }

    fn build_baseline_interrogatives(
        &self,
        state: &SessionStateSnapshot,
        sync: &SessionSyncSnapshotV1,
    ) -> Vec<PendingInterrogative> {
        let mut by_id: HashMap<String, PendingInterrogative> = HashMap::new();
        let mut state_order: Vec<String> = Vec::new();
        for event in &state.pending_interrogatives {
            if let Some(pending) = pending_interrogative_from_event(event, None) {
                state_order.push(pending.id.clone());
                by_id.insert(pending.id.clone(), pending);
            }
        }
        let mut ordered = Vec::new();
        let mut used: HashSet<String> = HashSet::new();
        for preview in &sync.interrogatives {
            let id = &preview.interrogative_id;
            used.insert(id.clone());
            if let Some(mut existing) = by_id.remove(id) {
                if existing.registered_at.is_none() {
                    existing.registered_at = Some(preview.emitted_at.clone());
                }
                ordered.push(existing);
            } else {
                ordered.push(pending_from_preview(
                    id,
                    preview.preview.kind.as_str().unwrap_or("unknown"),
                    Some(&preview.preview),
                    Some(&preview.emitted_at),
                ));
            }
        }
        for id in state_order {
            if used.contains(&id) {
                continue;
            }
            if let Some(pending) = by_id.remove(&id) {
                ordered.push(pending);
            }
        }
        ordered
    }

    pub fn set_timestamp_fallbacks(&mut self, fallbacks: HistoryTimestampFallbacks) {
        self.timestamp_fallbacks = fallbacks;
    }

    pub fn finalize_inactive_turns(&mut self, active_turn_id: Option<&str>) -> Vec<String> {
        let machine_active = self.activity_machine.active_turn_id().map(str::to_string);
        let machine_pending = self
            .activity_machine
            .pending_outcome_turn_id()
            .map(str::to_string);
        let anonymous_active_or_pending = self.activity_machine.has_anonymous_activity();
        let mut finalized = Vec::new();
        for slot in &self.slots {
            let TranscriptSlot::Turn(turn_id) = slot else {
                continue;
            };
            if active_turn_id == Some(turn_id.as_str())
                || machine_active.as_deref() == Some(turn_id.as_str())
                || machine_pending.as_deref() == Some(turn_id.as_str())
            {
                continue;
            }
            if anonymous_active_or_pending && !self.activity_machine.is_turn_finalized(turn_id) {
                continue;
            }
            if let Some(turn) = self.turns.get_mut(turn_id) {
                if turn.ended_at_ms.is_none() {
                    if let Some(fallback_ended_ms) =
                        self.timestamp_fallbacks.turn_ended_at_ms.get(turn_id).copied()
                    {
                        turn.ended_at_ms = Some(fallback_ended_ms);
                    }
                }
                let finalized_turn = if let Some(preserved) =
                    self.preserved_non_success_outcomes.get(turn_id).cloned()
                {
                    turn.finalize_inferred_with(preserved)
                } else if let Some(outcome) =
                    self.activity_machine.non_success_turn_outcome(turn_id).cloned()
                {
                    let elapsed_end = turn
                        .ended_at_ms
                        .or(turn.last_assistant_emitted_ms)
                        .or(turn.last_activity_ms);
                    let duration_ms = turn.duration_ms(elapsed_end);
                    match outcome {
                        TurnOutcomeClass::Cancelled => {
                            turn.finalize_inferred_with(TurnCompletionState::Cancelled {
                                duration_ms,
                                reason: None,
                            })
                        }
                        TurnOutcomeClass::Failed { message } => {
                            turn.finalize_inferred_with(TurnCompletionState::Failed {
                                duration_ms,
                                error_message: message,
                                raw: None,
                            })
                        }
                        TurnOutcomeClass::Completed => turn.finalize_inferred_completed(),
                    }
                } else {
                    turn.finalize_inferred_completed()
                };
                if finalized_turn {
                    finalized.push(turn_id.clone());
                }
            }
        }
        finalized
    }

    fn record_preserved_non_success_outcome(
        &mut self,
        turn_id: &str,
        completion: &TurnCompletionState,
    ) {
        match completion {
            TurnCompletionState::Cancelled { .. } => {
                self.preserved_non_success_outcomes
                    .insert(turn_id.to_string(), completion.clone());
                self.activity_machine
                    .record_non_success_outcome(turn_id, TurnOutcomeClass::Cancelled);
            }
            TurnCompletionState::Failed { error_message, .. } => {
                self.preserved_non_success_outcomes
                    .insert(turn_id.to_string(), completion.clone());
                self.activity_machine.record_non_success_outcome(
                    turn_id,
                    TurnOutcomeClass::Failed {
                        message: error_message.clone(),
                    },
                );
            }
            TurnCompletionState::CompletedCollapsed { .. } => {
                self.preserved_non_success_outcomes.remove(turn_id);
                self.activity_machine.clear_non_success_outcome(turn_id);
            }
            TurnCompletionState::InProgress { .. } => {}
        }
    }

    fn ensure_turn(&mut self, turn_id: &str, started_ms: Option<i64>) -> &mut TurnTracker {
        if !self.turns.contains_key(turn_id) {
            let turn_index = self.next_turn_index;
            self.next_turn_index = self.next_turn_index.saturating_add(1);
            self.turns.insert(
                turn_id.to_string(),
                TurnTracker::new(turn_id.to_string(), turn_index, started_ms),
            );
            self.slots
                .push(TranscriptSlot::Turn(turn_id.to_string()));
        }
        self.turns
            .get_mut(turn_id)
            .expect("turn was just inserted")
    }

    fn mark_turn_dirty(&mut self, turn_id: &str) {
        if !self.dirty_turns.iter().any(|id| id == turn_id) {
            self.dirty_turns.push(turn_id.to_string());
        }
    }

    pub fn has_dirty_turns(&self) -> bool {
        !self.dirty_turns.is_empty()
    }

    pub fn flush_dirty_turns(&mut self) -> Vec<BridgeEvent> {
        if self.dirty_turns.is_empty() {
            return Vec::new();
        }
        let dirty = std::mem::take(&mut self.dirty_turns);
        let mut events = Vec::with_capacity(dirty.len());
        for turn_id in dirty {
            events.extend(self.turn_delta_events(&turn_id));
        }
        events
    }

    fn turn_delta_events(&mut self, turn_id: &str) -> Vec<BridgeEvent> {
        let Some(turn) = self.turns.get(turn_id) else {
            return Vec::new();
        };
        let turn = turn.materialize();
        let changed = self.scratch_mentions.index(
            turn.pre_answer_prose.iter().map(String::as_str),
            turn.final_answer_markdown.as_deref(),
        );
        let mut events = vec![BridgeEvent::SessionTurnDelta {
            session_key: self.metadata.session_key.clone(),
            turn,
            fyi_updates: self.fyi_updates(),
            queued_inputs: self.queued_inputs(),
        }];
        if changed {
            let attached = self.attached();
            if attached.artifacts.iter().any(|entry| entry.mentioned) {
                events.push(BridgeEvent::SessionAttachedUpdated {
                    session_key: self.metadata.session_key.clone(),
                    attached,
                });
            }
        }
        events
    }

    fn queue_updated_events(&mut self) -> Vec<BridgeEvent> {
        let mut events = self.flush_dirty_turns();
        events.push(BridgeEvent::SessionQueueUpdated {
            session_key: self.metadata.session_key.clone(),
            queued_inputs: self.queued_inputs(),
        });
        events
    }

    fn current_queue_revision(&self) -> u64 {
        self.sync
            .as_ref()
            .and_then(|sync| sync.queue.revision.parse::<u64>().ok())
            .unwrap_or(0)
    }

    fn advance_queue_revision(&mut self, revision: &str) -> bool {
        let Some(sync) = self.sync.as_mut() else {
            return false;
        };
        let is_current_or_newer = match (
            sync.queue.revision.parse::<u64>().ok(),
            revision.parse::<u64>().ok(),
        ) {
            (Some(cur), Some(next)) => next >= cur,
            _ => !revision.is_empty(),
        };
        if is_current_or_newer {
            sync.queue.revision = revision.to_string();
        }
        is_current_or_newer
    }

    fn record_removed_queue_item(&mut self, item_id: String, revision: u64) {
        self.removed_queue_item_revisions
            .entry(item_id)
            .and_modify(|existing| {
                if revision > *existing {
                    *existing = revision;
                }
            })
            .or_insert(revision);
    }

    fn upsert_queued_item(
        &mut self,
        item: pt_wire::PublicQueuedInputV1,
        incoming_revision: Option<u64>,
    ) {
        if let Some(&removed_rev) = self.removed_queue_item_revisions.get(&item.queue_item_id) {
            match incoming_revision {
                Some(rev) if rev > removed_rev => {
                    self.removed_queue_item_revisions.remove(&item.queue_item_id);
                }
                _ => return,
            }
        }
        let Some(sync) = self.sync.as_mut() else {
            return;
        };
        if let Some(existing) = sync
            .queue
            .items
            .iter_mut()
            .find(|entry| entry.queue_item_id == item.queue_item_id)
        {
            if existing.content_preview.is_empty() && !item.content_preview.is_empty() {
                existing.content_preview = item.content_preview;
            }
            if existing.image_count == 0 && item.image_count > 0 {
                existing.image_count = item.image_count;
            }
            return;
        }
        sync.queue.items.push(item);
    }

    fn remove_queued_items(&mut self, item_ids: &[String], revision: u64) {
        for id in item_ids {
            self.record_removed_queue_item(id.clone(), revision);
        }
        if let Some(sync) = self.sync.as_mut() {
            sync.queue
                .items
                .retain(|item| !item_ids.iter().any(|id| id == &item.queue_item_id));
        }
    }

    fn header_updated_event(&mut self) -> Vec<BridgeEvent> {
        let mut events = self.flush_dirty_turns();
        events.push(BridgeEvent::SessionHeaderUpdated {
            session_key: self.metadata.session_key.clone(),
            header: self.header(),
        });
        events
    }

    fn attached_updated_event(&mut self) -> Vec<BridgeEvent> {
        let mut events = self.flush_dirty_turns();
        events.push(BridgeEvent::SessionAttachedUpdated {
            session_key: self.metadata.session_key.clone(),
            attached: self.attached(),
        });
        events
    }

    fn catalog_updated_event(&mut self) -> Vec<BridgeEvent> {
        let mut events = self.flush_dirty_turns();
        events.push(BridgeEvent::SessionCatalogUpdated {
            session_key: self.metadata.session_key.clone(),
            catalog: self.catalog(),
        });
        events
    }

    fn interrogatives_updated_event(&mut self) -> Vec<BridgeEvent> {
        let mut events = self.flush_dirty_turns();
        events.push(BridgeEvent::SessionInterrogativesUpdated {
            session_key: self.metadata.session_key.clone(),
            interrogatives: self.interrogatives.clone(),
        });
        events
    }

    fn upsert_interrogative(&mut self, incoming: PendingInterrogative) -> bool {
        if let Some(existing) = self
            .interrogatives
            .iter_mut()
            .find(|interrogative| interrogative.id == incoming.id)
        {
            let incoming_is_preview = incoming.payload.get("preview").is_some()
                && incoming.payload.get("questions").is_none();
            let existing_is_preview = existing.payload.get("preview").is_some()
                && existing.payload.get("questions").is_none();
            let before = existing.clone();
            if incoming_is_preview && !existing_is_preview {
                if existing.registered_at.is_none() {
                    existing.registered_at = incoming.registered_at;
                }
                return *existing != before;
            }
            existing.kind = incoming.kind;
            if incoming.prompt_id.is_some() {
                existing.prompt_id = incoming.prompt_id;
            }
            if !incoming_is_preview || incoming.subagent_handle.is_some() {
                existing.subagent_handle = incoming.subagent_handle;
            }
            if existing.registered_at.is_none() {
                existing.registered_at = incoming.registered_at;
            }
            if !incoming_is_preview || incoming.question.is_some() {
                existing.question = incoming.question;
            }
            existing.payload = incoming.payload;
            return *existing != before;
        }
        self.interrogatives.push(incoming);
        true
    }

    fn remove_interrogative(&mut self, id: &str) -> bool {
        let before = self.interrogatives.len();
        self.interrogatives
            .retain(|interrogative| interrogative.id != id);
        self.interrogatives.len() != before
    }

    fn add_marker(&mut self, id: String, marker: LifecycleMarkerItem, emit: bool) -> Vec<BridgeEvent> {
        if self.markers.contains_key(&id) {
            return Vec::new();
        }
        self.markers.insert(id.clone(), marker.clone());
        self.slots.push(TranscriptSlot::Marker(id));
        if emit {
            let mut events = self.flush_dirty_turns();
            events.push(BridgeEvent::SessionTranscriptAppended {
                session_key: self.metadata.session_key.clone(),
                items: vec![TranscriptItem::LifecycleMarker(marker)],
            });
            events
        } else {
            Vec::new()
        }
    }

    fn record_hook_fired(&mut self, event: &pt_wire::HookFiredDaemonEvent) -> Vec<BridgeEvent> {
        if event.subagent_handle.is_some() || !is_blocking_or_error_hook(event) {
            return Vec::new();
        }
        let turn_scope = self
            .activity_machine
            .active_turn_id()
            .or_else(|| self.activity_machine.pending_outcome_turn_id())
            .map(str::to_string)
            .or_else(|| {
                self.sync
                    .as_ref()
                    .and_then(|s| s.turn.as_ref())
                    .and_then(|t| t.prompt_id.clone())
            })
            .or_else(|| self.latest_main_turn().and_then(|(_, pid)| pid));
        let reason = extract_hook_block_reason(event);

        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        turn_scope.as_deref().unwrap_or("").hash(&mut hasher);
        event.hook_name.hash(&mut hasher);
        event.event_type.hash(&mut hasher);
        event.outcome.hash(&mut hasher);
        reason.as_deref().unwrap_or("").hash(&mut hasher);
        let marker_id = format!("hook-warning-{:016x}", hasher.finish());

        let count = {
            let entry = self.hook_warning_counts.entry(marker_id.clone()).or_insert(0);
            *entry = entry.saturating_add(1);
            *entry
        };

        let hook_name = event.hook_name.trim();
        let hook_name = if hook_name.is_empty() {
            "unknown"
        } else {
            hook_name
        };
        let event_type = event.event_type.trim();
        let is_block = event
            .pre_model_block
            .as_ref()
            .is_some_and(|v| !v.is_null())
            || event.outcome.to_ascii_lowercase().contains("block");
        let prefix = if is_block {
            if event_type.is_empty() {
                format!("Hook '{hook_name}' blocked")
            } else {
                format!("Hook '{hook_name}' blocked ({event_type})")
            }
        } else {
            let outcome = event.outcome.trim();
            let outcome = if outcome.is_empty() { "error" } else { outcome };
            if event_type.is_empty() {
                format!("Hook '{hook_name}' {outcome}")
            } else {
                format!("Hook '{hook_name}' {outcome} ({event_type})")
            }
        };
        let base_label = match reason.as_deref() {
            Some(r) => format!("{prefix}: {}", truncate_single_line(r, 140)),
            None => prefix,
        };
        let label = if count > 1 {
            format!("{base_label} (×{count})")
        } else {
            base_label
        };

        let marker = LifecycleMarkerItem {
            id: marker_id.clone(),
            compaction: None,
            marker_type: LifecycleMarkerType::SystemNotice,
            notice_kind: Some(SystemNoticeKind::HookWarning),
            rewind_target_id: turn_scope,
            label,
            detail: Some(serde_json::json!({
                "kind": "hook_warning",
                "hook_name": event.hook_name,
                "event_type": event.event_type,
                "outcome": event.outcome,
                "count": count,
                "pre_model_block": event.pre_model_block,
                "additional_context": event.additional_context,
            })),
        };

        if self.markers.contains_key(&marker_id) {
            self.markers.insert(marker_id, marker.clone());
            let mut events = self.flush_dirty_turns();
            events.push(BridgeEvent::SessionTranscriptAppended {
                session_key: self.metadata.session_key.clone(),
                items: vec![TranscriptItem::LifecycleMarker(marker)],
            });
            events
        } else {
            self.add_marker(marker_id, marker, true)
        }
    }

    // ------------------------------------------------------------------
    // History projection
    // ------------------------------------------------------------------

    fn observe_prompt(&mut self, ms: Option<i64>) {
        self.metadata.last_user_prompt_at_ms = self
            .metadata
            .last_user_prompt_at_ms
            .max(ms.and_then(|ts| u64::try_from(ts).ok()));
    }

    fn apply_history_item(
        &mut self,
        item: &PublicHistoryItemV1,
        emit: bool,
        mark_warm_on_complete: bool,
    ) -> Vec<BridgeEvent> {
        if !self.history_seen.insert(item.raw_index) {
            return Vec::new();
        }
        self.history_item_fingerprints
            .insert(item.raw_index, history_item_fingerprint(item));
        self.history_item_count = self.history_seen.len();
        let emitted_ms = item
            .emitted_at
            .as_deref()
            .and_then(parse_rfc3339_ms)
            .or_else(|| {
                self.timestamp_fallbacks
                    .item_committed_at_ms
                    .get(&(item.raw_index, item.lineage.clone()))
                    .copied()
            });
        match &item.body {
            PublicHistoryBodyV1::UserMessage(body) => {
                let turn_id = item
                    .prompt_id
                    .clone()
                    .unwrap_or_else(|| format!("turn-{}", item.raw_index));
                let user_ts_ms =
                    emitted_ms.or_else(|| item.prompt_id.as_deref().and_then(parse_uuid_v7_ms));
                self.observe_prompt(user_ts_ms);
                let prior_finalized = if emit && !self.turns.contains_key(&turn_id) {
                    self.finalize_inactive_turns(Some(&turn_id))
                } else {
                    Vec::new()
                };
                let attachments = body
                    .attachments
                    .iter()
                    .map(prompt_attachment)
                    .collect::<Vec<_>>();
                let user_prompt = UserPromptSummary {
                    text: body.content.text.clone(),
                    submitted_at: item.emitted_at.clone(),
                    images_count: if attachments.is_empty() {
                        None
                    } else {
                        Some(attachments.len() as u32)
                    },
                    attachments,
                };
                let turn = self.ensure_turn(&turn_id, user_ts_ms);
                turn.mark_observed_from_start();
                if let Some(ts) = user_ts_ms {
                    if turn.started_at_ms.is_none() {
                        turn.started_at_ms = Some(ts);
                    }
                    if let TurnCompletionState::InProgress { started_at_ms, .. } =
                        &mut turn.completion
                    {
                        *started_at_ms = turn.started_at_ms.unwrap_or(ts);
                    }
                }
                turn.prompt_id = Some(turn_id.clone());
                turn.user_prompt = Some(user_prompt);
                if emit {
                    for id in prior_finalized {
                        self.mark_turn_dirty(&id);
                    }
                    self.mark_turn_dirty(&turn_id);
                }
                Vec::new()
            }
            PublicHistoryBodyV1::AssistantMessage(body) => {
                let turn_id = item
                    .prompt_id
                    .clone()
                    .unwrap_or_else(|| format!("turn-{}", item.raw_index));
                let start_hint = item
                    .prompt_id
                    .as_deref()
                    .and_then(parse_uuid_v7_ms)
                    .or(emitted_ms);
                let turn = self.ensure_turn(&turn_id, start_hint);
                if let Some(ts) = start_hint {
                    if turn.started_at_ms.is_none() {
                        turn.started_at_ms = Some(ts);
                    }
                }
                if emitted_ms.is_some() {
                    turn.touch_activity(emitted_ms);
                }
                turn.last_assistant_emitted_ms = emitted_ms;
                turn.prompt_id = Some(turn_id.clone());
                turn.apply_history_assistant_blocks(item.raw_index, &body.blocks);
                let turn_index = self.turn_index_for(&turn_id).unwrap_or(0);
                for block in &body.blocks {
                    if let PublicBlockV1::ToolUse(tool_use) = block {
                        self.record_pending_evidence_call(
                            tool_use.id.clone(),
                            tool_use.name.clone(),
                            tool_use.input.value.clone(),
                            Some(turn_id.clone()),
                            turn_index,
                            None,
                        );
                    }
                }
                if emit {
                    self.mark_turn_dirty(&turn_id);
                }
                Vec::new()
            }
            PublicHistoryBodyV1::ToolResult(body) => {
                let turn_id = item
                    .prompt_id
                    .clone()
                    .unwrap_or_else(|| format!("turn-{}", item.raw_index));
                let start_hint = item
                    .prompt_id
                    .as_deref()
                    .and_then(parse_uuid_v7_ms)
                    .or(emitted_ms);
                let turn = self.ensure_turn(&turn_id, start_hint);
                if emitted_ms.is_some() {
                    turn.touch_activity(emitted_ms);
                }
                turn.prompt_id = Some(turn_id.clone());
                for block in &body.results {
                    if let PublicBlockV1::ToolResult(result) = block {
                        let (text, is_error, truncated) = tool_result_block_parts(result);
                        turn.apply_tool_result_by_id(
                            &result.tool_use_id,
                            text,
                            is_error,
                            true,
                            truncated,
                        );
                    }
                }
                for block in &body.results {
                    if let PublicBlockV1::ToolResult(result) = block {
                        let is_error = result.is_error.unwrap_or(false);
                        let (write_target, diff_preview) = match self
                            .projected_tool_meta
                            .get(&(item.raw_index, result.tool_use_id.clone()))
                            .cloned()
                        {
                            Some(meta) => (meta.write_target, meta.diff_preview),
                            None => (None, None),
                        };
                        self.resolve_evidence_tool_result(
                            &result.tool_use_id,
                            is_error,
                            write_target.as_deref(),
                            diff_preview,
                            None,
                        );
                    }
                }
                if emit {
                    self.mark_turn_dirty(&turn_id);
                }
                Vec::new()
            }
            PublicHistoryBodyV1::TurnOutcomeV1(body) => {
                let mut events = if emit {
                    self.flush_dirty_turns()
                } else {
                    Vec::new()
                };
                let turn_id = body.prompt_id.clone();
                let ended_ms = parse_rfc3339_ms(&body.ended_at).or(emitted_ms);
                let start_hint = parse_uuid_v7_ms(&turn_id);
                let completed = is_completed_outcome(&body.outcome);
                let preserved_error = match self.preserved_non_success_outcomes.get(&turn_id) {
                    Some(TurnCompletionState::Failed {
                        error_message,
                        raw,
                        ..
                    }) => Some((error_message.clone(), raw.clone())),
                    _ => None,
                };
                let activity_error = self
                    .activity_machine
                    .turn_error_for(&turn_id)
                    .map(str::to_string);
                let detail_for_activity;
                let detailed_failure_to_preserve;
                {
                    let turn = self.ensure_turn(&turn_id, start_hint);
                    turn.close_all_open_text_blocks();
                    turn.clear_active_thinking();
                    turn.prompt_id = Some(turn_id.clone());
                    let duration_ms = turn.duration_ms(ended_ms);
                    turn.ended_at_ms = ended_ms;
                    let (prior_msg, prior_raw) = if let Some(msg) = turn.last_error_message.clone()
                    {
                        (Some(msg), turn.last_error_raw.clone())
                    } else if let Some((msg, raw)) = preserved_error {
                        (Some(msg), raw)
                    } else if let Some(msg) = activity_error {
                        (Some(msg), None)
                    } else {
                        (None, None)
                    };
                    turn.completion = completion_from_outcome(
                        &body.outcome,
                        body.superseded_by.clone(),
                        duration_ms,
                        prior_msg.as_deref(),
                        prior_raw.as_ref(),
                    );
                    if !matches!(turn.completion, TurnCompletionState::Failed { .. }) {
                        turn.last_error_message = None;
                        turn.last_error_raw = None;
                    }
                    detail_for_activity = match &turn.completion {
                        TurnCompletionState::Failed { error_message, .. }
                            if !is_generic_turn_failure_message(error_message) =>
                        {
                            Some(error_message.clone())
                        }
                        _ => None,
                    };
                    detailed_failure_to_preserve = match &turn.completion {
                        TurnCompletionState::Failed {
                            error_message,
                            raw,
                            ..
                        } if !is_generic_turn_failure_message(error_message) || raw.is_some() => {
                            Some(turn.completion.clone())
                        }
                        _ => None,
                    };
                    turn.inferred_outcome = false;
                    turn.has_outcome = true;
                }
                if let Some(detailed_failure) = detailed_failure_to_preserve {
                    self.record_preserved_non_success_outcome(&turn_id, &detailed_failure);
                } else {
                    self.preserved_non_success_outcomes.remove(&turn_id);
                    self.activity_machine.clear_non_success_outcome(&turn_id);
                }
                if mark_warm_on_complete && completed {
                    self.mark_warm(None, None, ended_ms.unwrap_or_else(now_ms));
                }
                if emit {
                    self.activity_machine.apply(ActivityTransition::TurnOutcome {
                        turn_id: turn_id.clone(),
                        outcome: classify_turn_outcome(
                            &body.outcome,
                            detail_for_activity.as_deref(),
                        ),
                    });
                    events.extend(self.turn_delta_events(&turn_id));
                    events
                } else {
                    Vec::new()
                }
            }
            PublicHistoryBodyV1::FacetSwitch(body) => {
                let marker = LifecycleMarkerItem {
                    id: format!("marker-{}", item.raw_index),
                    compaction: None,
                    marker_type: LifecycleMarkerType::FacetSwitch,
                    notice_kind: None,
                    rewind_target_id: item.prompt_id.clone(),
                    label: format!("Facet: {} -> {}", body.from, body.to),
                    detail: Some(serde_json::to_value(body).unwrap_or(serde_json::Value::Null)),
                };
                self.add_marker(marker.id.clone(), marker, emit)
            }
            PublicHistoryBodyV1::ModelSwitch(body) => {
                let marker = LifecycleMarkerItem {
                    id: format!("marker-{}", item.raw_index),
                    compaction: None,
                    marker_type: LifecycleMarkerType::ModelSwitch,
                    notice_kind: None,
                    rewind_target_id: item.prompt_id.clone(),
                    label: format!("Model: {} -> {}", body.from_model, body.to_model),
                    detail: Some(serde_json::to_value(body).unwrap_or(serde_json::Value::Null)),
                };
                self.add_marker(marker.id.clone(), marker, emit)
            }
            PublicHistoryBodyV1::Compaction(body) => {
                self.compaction_history(item, body, emit)
            }
            PublicHistoryBodyV1::ContextCleared(body) => {
                let marker = LifecycleMarkerItem {
                    id: format!("marker-{}", item.raw_index),
                    compaction: None,
                    marker_type: LifecycleMarkerType::ContextCleared,
                    notice_kind: None,
                    rewind_target_id: item.prompt_id.clone(),
                    label: "Context cleared".to_string(),
                    detail: Some(serde_json::to_value(body).unwrap_or(serde_json::Value::Null)),
                };
                self.add_marker(marker.id.clone(), marker, emit)
            }
            PublicHistoryBodyV1::SystemReminder(body) => {
                let marker = LifecycleMarkerItem {
                    id: format!("marker-{}", item.raw_index),
                    compaction: None,
                    marker_type: LifecycleMarkerType::SystemNotice,
                    notice_kind: Some(SystemNoticeKind::SystemReminder),
                    rewind_target_id: item.prompt_id.clone(),
                    label: if body.display_name.is_empty() {
                        body.reason.clone()
                    } else {
                        body.display_name.clone()
                    },
                    detail: Some(serde_json::json!({
                        "slug": body.slug,
                        "reason": body.reason,
                        "body": body.body.text,
                    })),
                };
                self.add_marker(marker.id.clone(), marker, emit)
            }
            PublicHistoryBodyV1::SessionLifecycle(body) => {
                let is_known_routine = is_known_routine_session_lifecycle_kind(&body.kind);
                let raw_label = body
                    .text
                    .clone()
                    .filter(|text| !text.is_empty())
                    .unwrap_or_else(|| body.kind.clone());
                let label = if is_known_routine {
                    raw_label
                } else if raw_label.is_empty() {
                    "Unrecognized session lifecycle notice".to_string()
                } else {
                    format!("Unrecognized session lifecycle notice: {raw_label}")
                };
                let marker = LifecycleMarkerItem {
                    id: format!("marker-{}", item.raw_index),
                    compaction: None,
                    marker_type: LifecycleMarkerType::SystemNotice,
                    notice_kind: Some(if is_known_routine {
                        SystemNoticeKind::SessionLifecycle
                    } else {
                        SystemNoticeKind::UnknownLifecycle
                    }),
                    rewind_target_id: None,
                    label,
                    detail: Some(serde_json::to_value(body).unwrap_or(serde_json::Value::Null)),
                };
                self.add_marker(marker.id.clone(), marker, emit)
            }
            PublicHistoryBodyV1::SubagentSpawn(spawn) => {
                if let Some(parent_turn) = self.latest_main_turn() {
                    self.subagent_parent_turns
                        .insert(spawn.handle.clone(), parent_turn);
                }
                Vec::new()
            }
            PublicHistoryBodyV1::McpServerSwitch(_)
            | PublicHistoryBodyV1::ModelOptionsChanged(_)
            | PublicHistoryBodyV1::NotificationBatch(_)
            | PublicHistoryBodyV1::SubagentComplete(_)
            | PublicHistoryBodyV1::PluginCard(_)
            | PublicHistoryBodyV1::ClassifierDecision(_)
            | PublicHistoryBodyV1::ImageReference(_)
            | PublicHistoryBodyV1::LocalCommand(_)
            | PublicHistoryBodyV1::Unknown(_) => Vec::new(),
        }
    }

    pub fn apply_history_page_incremental(
        &mut self,
        page: &PublicHistoryPageV1,
        diagnostics: &[UnknownWireDiagnostic],
    ) -> Vec<BridgeEvent> {
        let mut events = Vec::new();
        let before_activity = self.activity();
        self.last_history_delta_error = None;
        let cleared_history_error = self
            .activity_machine
            .apply(ActivityTransition::SetDomainError {
                domain: SessionErrorDomain::History,
                message: None,
            });
        for item in &page.items {
            events.extend(self.apply_history_item(item, true, true));
        }
        events.extend(self.record_unknown_diagnostics(diagnostics));
        if cleared_history_error || self.activity() != before_activity {
            events.extend(self.header_updated_event());
        }
        let evicted = self.enforce_retained_turn_cap();
        if let Some(trunc) = self.history_truncation.as_mut() {
            match page.next_page.as_ref() {
                None => {
                    self.history_truncation = None;
                    let removed = self.markers.remove("history-truncated").is_some();
                    self.slots.retain(|slot| {
                        !matches!(slot, TranscriptSlot::Marker(id) if id == "history-truncated")
                    });
                    if removed {
                        if !evicted {
                            self.history_window_gen = self.history_window_gen.wrapping_add(1);
                        }
                        events.extend(self.flush_dirty_turns());
                        let snapshot = self.snapshot();
                        events.push(BridgeEvent::SessionSnapshotReplaced {
                            session_key: self.metadata.session_key.clone(),
                            snapshot: Box::new(snapshot),
                            reason: SnapshotReplaceReason::Resync,
                        });
                    }
                }
                Some(next) => {
                    trunc.loaded_items = self.history_item_count;
                    trunc.total_items = Some(page.total_items);
                    trunc.continuation_token = next.clone();
                    let updated_marker = build_history_truncated_marker(trunc);
                    if self.markers.contains_key("history-truncated") {
                        self.markers
                            .insert("history-truncated".to_string(), updated_marker);
                    }
                }
            }
        }
        if evicted
            && !events
                .iter()
                .any(|e| matches!(e, BridgeEvent::SessionSnapshotReplaced { .. }))
        {
            events.extend(self.flush_dirty_turns());
            let snapshot = self.snapshot();
            events.push(BridgeEvent::SessionSnapshotReplaced {
                session_key: self.metadata.session_key.clone(),
                snapshot: Box::new(snapshot),
                reason: SnapshotReplaceReason::Resync,
            });
        }
        events
    }

    // ------------------------------------------------------------------
    // Live sync records
    // ------------------------------------------------------------------

    fn note_idle_signal(&mut self, prompt_id: &str) {
        if self.activity_machine.is_turn_finalized(prompt_id)
            || self.activity_machine.active_turn_id().is_some_and(|id| id != prompt_id)
        {
            return;
        }
        // The daemon stream can beat TurnStarted on the independent sync stream.
        if !self.activity_machine.turn_in_flight() {
            self.activity_machine.apply(ActivityTransition::TurnStarted {
                turn_id: prompt_id.to_owned(),
            });
        }
        self.activity_machine.apply(ActivityTransition::TurnDisappearedWithoutOutcome);
    }

    pub fn apply_sync_record(
        &mut self,
        record: &SyncRecordV1,
        diagnostics: &[UnknownWireDiagnostic],
    ) -> Vec<BridgeEvent> {
        let mut events = self.record_unknown_diagnostics(diagnostics);
        if matches!(&record.record, SyncRecordKindV1::Unknown(_)) && diagnostics.is_empty() {
            if let SyncRecordKindV1::Unknown(variant) = &record.record {
                events.extend(self.record_unknown_diagnostics(std::slice::from_ref(&variant.diagnostic)));
            }
        }
        if self.pending_resync.is_some() {
            if let SyncRecordKindV1::HistoryRewritten(body) = &record.record {
                self.invalidate_projected_history_cursor();
                if body.reason == "rewind" {
                    if let Some((_, existing_reason)) = &mut self.pending_resync {
                        *existing_reason = SnapshotReplaceReason::Rewind;
                    }
                }
            }
            return events;
        }
        self.cursor = record.revision.clone();
        let timestamp = parse_rfc3339_ms(&record.emitted_at);
        if matches!(
            record.record,
            SyncRecordKindV1::PromptAccepted(_) | SyncRecordKindV1::TurnStarted(_)
        ) {
            self.observe_prompt(timestamp);
        }
        let emitted_ms = timestamp.unwrap_or_else(now_ms);
        match &record.record {
            SyncRecordKindV1::EpochStarted(body) => {
                if !self.daemon_epoch.is_empty() && body.epoch != self.daemon_epoch {
                    self.invalidate_projected_history_cursor();
                    self.pending_resync =
                        Some(("epoch_started".to_string(), SnapshotReplaceReason::Resync));
                }
            }
            SyncRecordKindV1::PromptAccepted(body) => {
                if self
                    .sync
                    .as_ref()
                    .is_some_and(|sync| sync.queue.items.iter().any(|i| i.queue_item_id == body.prompt_id))
                {
                    let rev = self.current_queue_revision();
                    self.remove_queued_items(std::slice::from_ref(&body.prompt_id), rev);
                }
                for id in self.finalize_inactive_turns(Some(&body.prompt_id)) {
                    self.mark_turn_dirty(&id);
                }
                let turn = self.ensure_turn(&body.prompt_id, Some(emitted_ms));
                turn.mark_observed_from_start();
                turn.prompt_id = Some(body.prompt_id.clone());
                turn.touch_activity(Some(emitted_ms));
                turn.reopen_if_inferred(emitted_ms, None);
                self.mark_turn_dirty(&body.prompt_id);
            }
            SyncRecordKindV1::PromptQueued(body) => {
                let item = body.item.clone().unwrap_or_else(|| pt_wire::PublicQueuedInputV1 {
                    queue_item_id: body.queue_item_id.clone(),
                    content_preview: String::new(),
                    image_count: 0,
                    unknown_fields: BTreeMap::new(),
                });
                self.upsert_queued_item(item, None);
                events.extend(self.queue_updated_events());
            }
            SyncRecordKindV1::QueueChanged(body) => {
                let current_or_newer = self.advance_queue_revision(&body.queue_revision);
                if current_or_newer {
                    if body.size == 0 {
                        let rev = body
                            .queue_revision
                            .parse::<u64>()
                            .ok()
                            .unwrap_or_else(|| self.current_queue_revision());
                        let drained_ids: Vec<String> = self
                            .sync
                            .as_mut()
                            .map(|sync| {
                                sync.queue
                                    .items
                                    .drain(..)
                                    .map(|item| item.queue_item_id)
                                    .collect()
                            })
                            .unwrap_or_default();
                        for id in drained_ids {
                            self.record_removed_queue_item(id, rev);
                        }
                    } else if self
                        .sync
                        .as_ref()
                        .is_some_and(|sync| sync.queue.items.len() != body.size as usize)
                    {
                        self.pending_resync = Some((
                            "queue_size_mismatch".to_string(),
                            SnapshotReplaceReason::Resync,
                        ));
                    }
                }
                events.extend(self.queue_updated_events());
            }
            SyncRecordKindV1::QueueItemRemoved(body) => {
                let rev = self.current_queue_revision();
                self.remove_queued_items(std::slice::from_ref(&body.queue_item_id), rev);
                events.extend(self.queue_updated_events());
            }
            SyncRecordKindV1::HistoryAppended(_) => {}
            SyncRecordKindV1::HistoryRewritten(body) => {
                self.invalidate_projected_history_cursor();
                let reason = if body.reason == "rewind" {
                    SnapshotReplaceReason::Rewind
                } else {
                    SnapshotReplaceReason::Resync
                };
                self.pending_resync = Some((body.reason.clone(), reason));
            }
            SyncRecordKindV1::TurnStarted(body) => {
                for id in self.finalize_inactive_turns(Some(&body.prompt_id)) {
                    self.mark_turn_dirty(&id);
                }
                if let Some(sync) = self.sync.as_mut() {
                    sync.turn = Some(pt_wire::PublicTurnStateV1 {
                        generation: body.generation,
                        phase: "starting".to_string(),
                        prompt_id: Some(body.prompt_id.clone()),
                        cancel_requested: false,
                        retry: None,
                        unknown_fields: BTreeMap::new(),
                    });
                }
                let turn = self.ensure_turn(&body.prompt_id, Some(emitted_ms));
                turn.mark_observed_from_start();
                turn.set_started(emitted_ms);
                turn.prompt_id = Some(body.prompt_id.clone());
                turn.generation = Some(body.generation);
                turn.reopen_if_inferred(emitted_ms, Some("started".to_string()));
                if !turn.has_outcome {
                    turn.completion = TurnCompletionState::InProgress {
                        started_at_ms: turn.started_at_ms.unwrap_or(emitted_ms),
                        phase: Some("started".to_string()),
                    };
                }
                if self.activity_machine.pending_outcome_turn_id() != Some(&body.prompt_id) {
                    self.activity_machine.apply(ActivityTransition::TurnStarted {
                        turn_id: body.prompt_id.clone(),
                    });
                }
                self.mark_turn_dirty(&body.prompt_id);
            }
            SyncRecordKindV1::TurnPhaseChanged(body) => {
                if body.phase == "idle" {
                    self.note_idle_signal(&body.prompt_id);
                }
                if let Some(sync) = self.sync.as_mut() {
                    if let Some(sync_turn) = sync.turn.as_mut() {
                        sync_turn.phase = body.phase.clone();
                        sync_turn.generation = body.generation;
                        sync_turn.prompt_id = Some(body.prompt_id.clone());
                    }
                }
                let turn = self.ensure_turn(&body.prompt_id, Some(emitted_ms));
                turn.mark_observed_from_start();
                turn.prompt_id = Some(body.prompt_id.clone());
                turn.generation = Some(body.generation);
                turn.touch_activity(Some(emitted_ms));
                turn.reopen_if_inferred(emitted_ms, None);
                if !turn.has_outcome {
                    turn.set_phase(body.phase.clone());
                }
                self.mark_turn_dirty(&body.prompt_id);
            }
            SyncRecordKindV1::RetryScheduled(body) => {
                if let Some(prompt_id) = &body.prompt_id {
                    let turn = self.ensure_turn(prompt_id, Some(emitted_ms));
                    turn.reopen_if_inferred(emitted_ms, None);
                    if !turn.has_outcome {
                        turn.set_phase(format!("retrying ({}/{})", body.attempt, body.max_retries));
                    }
                    self.mark_turn_dirty(prompt_id);
                }
            }
            SyncRecordKindV1::TurnCancelRequested(body) => {
                self.activity_machine.record_cancellation(body.prompt_id.as_deref());
                if let Some(prompt_id) = &body.prompt_id {
                    let turn = self.ensure_turn(prompt_id, Some(emitted_ms));
                    turn.reopen_if_inferred(emitted_ms, None);
                    if !turn.has_outcome {
                        turn.set_phase("cancelling");
                    }
                    self.mark_turn_dirty(prompt_id);
                }
            }
            SyncRecordKindV1::TurnCompleted(body) => {
                events.extend(self.flush_dirty_turns());
                let mut completed_now = false;
                {
                    let turn = self.ensure_turn(&body.prompt_id, Some(emitted_ms));
                    turn.close_all_open_text_blocks();
                    turn.clear_active_thinking();
                    turn.prompt_id = Some(body.prompt_id.clone());
                    turn.generation = Some(body.generation);
                    if !turn.has_outcome {
                        let duration_ms = turn.duration_ms(Some(emitted_ms));
                        turn.ended_at_ms = Some(emitted_ms);
                        turn.completion = TurnCompletionState::CompletedCollapsed {
                            duration_ms,
                            superseded_by: None,
                        };
                        turn.inferred_outcome = false;
                        turn.has_outcome = true;
                        completed_now = true;
                    }
                }
                if let Some(sync) = self.sync.as_mut() {
                    if sync
                        .turn
                        .as_ref()
                        .is_some_and(|t| t.prompt_id.as_deref() == Some(body.prompt_id.as_str()))
                    {
                        sync.turn = None;
                    }
                }
                if completed_now {
                    self.preserved_non_success_outcomes.remove(&body.prompt_id);
                    self.activity_machine
                        .clear_non_success_outcome(&body.prompt_id);
                    self.mark_warm(None, None, emitted_ms);
                    self.activity_machine.apply(ActivityTransition::TurnOutcome {
                        turn_id: body.prompt_id.clone(),
                        outcome: TurnOutcomeClass::Completed,
                    });
                }
                events.extend(self.turn_delta_events(&body.prompt_id));
            }
            SyncRecordKindV1::TurnFailed(body) => {
                events.extend(self.flush_dirty_turns());
                let last_error;
                let completion;
                {
                    let turn = self.ensure_turn(&body.prompt_id, Some(emitted_ms));
                    turn.close_all_open_text_blocks();
                    turn.clear_active_thinking();
                    turn.prompt_id = Some(body.prompt_id.clone());
                    turn.generation = Some(body.generation);
                    let duration_ms = turn.duration_ms(Some(emitted_ms));
                    turn.ended_at_ms = Some(emitted_ms);
                    completion = TurnCompletionState::Failed {
                        duration_ms,
                        error_message: body.reason.clone(),
                        raw: None,
                    };
                    turn.completion = completion.clone();
                    turn.inferred_outcome = false;
                    turn.has_outcome = true;
                    last_error = body.reason.clone();
                }
                self.record_preserved_non_success_outcome(&body.prompt_id, &completion);
                if let Some(sync) = self.sync.as_mut() {
                    if sync
                        .turn
                        .as_ref()
                        .is_some_and(|t| t.prompt_id.as_deref() == Some(body.prompt_id.as_str()))
                    {
                        sync.turn = None;
                    }
                }
                self.activity_machine.apply(ActivityTransition::TurnOutcome {
                    turn_id: body.prompt_id.clone(),
                    outcome: TurnOutcomeClass::Failed {
                        message: last_error,
                    },
                });
                events.extend(self.turn_delta_events(&body.prompt_id));
            }
            SyncRecordKindV1::SlotReleased(_) => {}
            SyncRecordKindV1::InterrogativeRegistered(body) => {
                let pending = pending_from_preview(
                    &body.interrogative_id,
                    &body.kind,
                    body.preview.as_ref(),
                    Some(&record.emitted_at),
                );
                if self.upsert_interrogative(pending) {
                    events.extend(self.interrogatives_updated_event());
                }
            }
            SyncRecordKindV1::InterrogativeResolved(body) => {
                if self.remove_interrogative(&body.interrogative_id) {
                    events.extend(self.interrogatives_updated_event());
                }
            }
            SyncRecordKindV1::InterrogativeWithdrawn(body) => {
                if self.remove_interrogative(&body.interrogative_id) {
                    events.extend(self.interrogatives_updated_event());
                }
            }
            SyncRecordKindV1::TitleChanged(body) => {
                if let Some(title) = &body.title {
                    self.title_override = Some((
                        title.clone(),
                        body.title_applied.unwrap_or(!title.is_empty()),
                    ));
                }
                events.extend(self.header_updated_event());
            }
            SyncRecordKindV1::FacetChanged(body) => {
                if let Some(sync) = self.sync.as_mut() {
                    sync.selections.facet = body.to.clone();
                }
                if let Some(state) = self.state.as_mut() {
                    state.active_facet = body.to.clone();
                }
                events.extend(self.header_updated_event());
            }
            SyncRecordKindV1::ModelChanged(body) => {
                if let Some(sync) = self.sync.as_mut() {
                    sync.selections.model = body.to.clone();
                }
                if let Some(state) = self.state.as_mut() {
                    state.active_model = Some(body.to.clone());
                }
                events.extend(self.header_updated_event());
            }
            SyncRecordKindV1::MonitorChanged(body) => {
                self.permission_monitor = body.mode.clone();
                self.monitor_event_seq = self.monitor_event_seq.wrapping_add(1);
                events.extend(self.header_updated_event());
            }
            SyncRecordKindV1::CwdChanged(body) => {
                if let Some(state) = self.state.as_mut() {
                    state.cwd = Some(body.current.clone());
                }
                if let Some(norm) = normalize_abs_path(&body.current, &self.tracked_cwd) {
                    self.tracked_cwd = norm;
                }
                events.extend(self.header_updated_event());
            }
            SyncRecordKindV1::ContextChanged(body) => {
                if let Some(usage) = &body.usage {
                    if let Some(sync) = self.sync.as_mut() {
                        sync.context.usage = Some(usage.clone());
                    }
                    if let Some(state) = self.state.as_mut() {
                        state.context_usage = Some(usage.clone());
                    }
                }
                events.extend(self.header_updated_event());
            }
            SyncRecordKindV1::GoalChanged(body) => {
                if body.lifecycle.as_deref() == Some("cleared") {
                    if let Some(state) = self.state.as_mut() {
                        state.current_goal = None;
                    }
                } else if let Some(state) = self.state.as_mut() {
                    if let Some(goal) = state.current_goal.as_mut() {
                        if let Some(lifecycle) = &body.lifecycle {
                            goal.lifecycle = lifecycle.clone();
                        }
                        if let Some(summary) = &body.summary {
                            goal.summary = summary.clone();
                        }
                    }
                }
                events.extend(self.header_updated_event());
            }
            SyncRecordKindV1::TodosChanged(_) => {
                self.state_refresh_requested = true;
            }
            SyncRecordKindV1::JobsChanged(_) => {
                self.jobs_refresh_requested = true;
            }
            SyncRecordKindV1::CatalogPublished(body) => {
                if let Some(sync) = self.sync.as_mut() {
                    sync.catalog_revision = body.catalog_revision.clone();
                }
                self.catalog_refresh_requested = true;
            }
            SyncRecordKindV1::ResetRequired(body) => {
                self.pending_resync =
                    Some((body.reason.clone(), SnapshotReplaceReason::Resync));
            }
            SyncRecordKindV1::CompactionStarted(_)
            | SyncRecordKindV1::CompactionCompleted(_)
            | SyncRecordKindV1::CompactionFailed(_)
            | SyncRecordKindV1::StreamBlockStarted(_)
            | SyncRecordKindV1::StreamBlockDelta(_)
            | SyncRecordKindV1::StreamBlockCompleted(_)
            | SyncRecordKindV1::SubagentChanged(_)
            | SyncRecordKindV1::SubagentModelFailover(_)
            | SyncRecordKindV1::NotificationCountChanged(_)
            | SyncRecordKindV1::PluginEvent(_)
            | SyncRecordKindV1::Heartbeat(_)
            | SyncRecordKindV1::Unknown(_) => {}
        }
        events
    }

    // ------------------------------------------------------------------
    // Live daemon events
    // ------------------------------------------------------------------

    pub fn apply_daemon_event(
        &mut self,
        envelope: &DaemonEventEnvelope,
        diagnostics: &[UnknownWireDiagnostic],
    ) -> Vec<BridgeEvent> {
        let event_ms = parse_rfc3339_ms(&envelope.emitted_at).unwrap_or_else(now_ms);
        let is_reload_event = matches!(
            &envelope.event,
            DaemonEvent::ReloadQueued(_) | DaemonEvent::ReloadCompleted(_)
        );
        let mut events = if is_reload_event {
            Vec::new()
        } else {
            self.record_unknown_diagnostics(diagnostics)
        };
        if matches!(&envelope.event, DaemonEvent::Unknown(_)) && diagnostics.is_empty() {
            if let DaemonEvent::Unknown(variant) = &envelope.event {
                events.extend(self.record_unknown_diagnostics(std::slice::from_ref(&variant.diagnostic)));
            }
        }
        let emitted_at = Some(envelope.emitted_at.as_str());
        match &envelope.event {
            DaemonEvent::MessageStart(event) => {
                if event.subagent_handle.is_none() {
                    let turn = self.ensure_turn(&event.prompt_id, Some(event_ms));
                    turn.mark_observed_from_start();
                    turn.prompt_id = Some(event.prompt_id.clone());
                    turn.set_started(event_ms);
                    turn.begin_live_message();
                    if !turn.has_outcome {
                        turn.set_phase("streaming");
                    }
                    self.activity_machine
                        .apply(ActivityTransition::TurnStarted {
                            turn_id: event.prompt_id.clone(),
                        });
                    self.mark_turn_dirty(&event.prompt_id);
                }
            }
            DaemonEvent::ContentBlockStart(event) => {
                if event.subagent_handle.is_none() {
                    if matches!(&event.block_type, ContentBlockKind::Text(_)) {
                        let turn = self.ensure_turn(&event.prompt_id, Some(event_ms));
                        turn.prompt_id = Some(event.prompt_id.clone());
                        turn.invalidate_seeded_continuations();
                    } else if let Some(turn) = self.turns.get_mut(&event.prompt_id) {
                        turn.invalidate_seeded_continuations();
                    }
                }
            }
            DaemonEvent::ContentBlockDelta(event) => {
                if event.subagent_handle.is_none() {
                    match &event.delta {
                        BlockDeltaPayload::Text(payload) => {
                            let turn = self.ensure_turn(&event.prompt_id, Some(event_ms));
                            turn.prompt_id = Some(event.prompt_id.clone());
                            let changed = turn.append_text_delta(event.block_index, &payload.text);
                            if changed {
                                self.mark_turn_dirty(&event.prompt_id);
                            }
                        }
                        BlockDeltaPayload::Thinking(payload)
                        | BlockDeltaPayload::OpenAiReasoningSummary(payload)
                        | BlockDeltaPayload::CopilotReasoningTextV1(payload) => {
                            let turn = self.ensure_turn(&event.prompt_id, Some(event_ms));
                            turn.prompt_id = Some(event.prompt_id.clone());
                            let changed =
                                turn.append_thinking_delta(event.block_index, &payload.text);
                            if changed {
                                self.mark_turn_dirty(&event.prompt_id);
                            }
                        }
                        _ => {}
                    }
                }
            }
            DaemonEvent::ContentBlockStop(event) => {
                if event.subagent_handle.is_none() {
                    if let Some(turn) = self.turns.get_mut(&event.prompt_id) {
                        turn.close_text_block(event.block_index);
                        turn.close_thinking_block(event.block_index);
                    }
                }
            }
            DaemonEvent::ToolCall(event) => {
                if event.subagent_handle.is_none() {
                    self.apply_tool_call_event(event, event_ms);
                    self.mark_turn_dirty(&event.prompt_id);
                }
                let (turn_index, evidence_prompt_id) =
                    if let Some(handle) = event.subagent_handle.as_deref() {
                        self.resolve_subagent_parent_turn(handle, &event.prompt_id)
                    } else {
                        let turn_index = self
                            .turn_index_for(&event.prompt_id)
                            .unwrap_or_else(|| self.latest_turn_index());
                        (turn_index, Some(event.prompt_id.clone()))
                    };
                self.record_pending_evidence_call(
                    event.call_id.clone(),
                    event.name.clone(),
                    event.input.clone().unwrap_or(serde_json::Value::Null),
                    evidence_prompt_id,
                    turn_index,
                    event.subagent_handle.clone(),
                );
            }
            DaemonEvent::ToolResult(event) => {
                if event.subagent_handle.is_none() {
                    self.apply_tool_result_event(event);
                    self.mark_turn_dirty(&event.prompt_id);
                }
                let diff_preview = event
                    .content_full
                    .as_ref()
                    .and_then(parse_diff_preview_value);
                self.resolve_evidence_tool_result(
                    &event.call_id,
                    event.is_error.unwrap_or(false),
                    event.write_target.as_deref(),
                    diff_preview,
                    event.subagent_handle.as_deref(),
                );
            }
            DaemonEvent::MessageComplete(event) => {
                if event.subagent_handle.is_none() {
                    if let Some(turn) = self.turns.get_mut(&event.prompt_id) {
                        turn.end_live_message();
                    }
                    if let Some(alert) = &event.cache_miss_alert {
                        self.warm_cache = WarmCacheStatus::UnknownOrCold {
                            pause_reason: Some(reason_for_alert(alert)),
                        };
                    }
                    // Never collapse here: only turn_outcome_v1 / turn_completed / history confirm.
                }
            }
            DaemonEvent::TurnOutcomeV1(event) => {
                events.extend(self.flush_dirty_turns());
                let ended_ms = parse_rfc3339_ms(&event.ended_at).unwrap_or(event_ms);
                let completed = is_completed_outcome(&event.outcome);
                let activity_error = self
                    .activity_machine
                    .turn_error_for(&event.prompt_id)
                    .map(str::to_string);
                let completion;
                let detail_for_activity;
                {
                    let turn = self.ensure_turn(&event.prompt_id, Some(event_ms));
                    turn.close_all_open_text_blocks();
                    turn.clear_active_thinking();
                    turn.prompt_id = Some(event.prompt_id.clone());
                    let duration_ms = turn.duration_ms(Some(ended_ms));
                    turn.ended_at_ms = Some(ended_ms);
                    let prior_msg = turn.last_error_message.clone().or(activity_error);
                    let prior_raw = turn.last_error_raw.clone();
                    completion = completion_from_outcome(
                        &event.outcome,
                        event.superseded_by.clone(),
                        duration_ms,
                        prior_msg.as_deref(),
                        prior_raw.as_ref(),
                    );
                    if !matches!(completion, TurnCompletionState::Failed { .. }) {
                        turn.last_error_message = None;
                        turn.last_error_raw = None;
                    }
                    detail_for_activity = match &completion {
                        TurnCompletionState::Failed { error_message, .. }
                            if !is_generic_turn_failure_message(error_message) =>
                        {
                            Some(error_message.clone())
                        }
                        _ => None,
                    };
                    turn.completion = completion.clone();
                    turn.inferred_outcome = false;
                    turn.has_outcome = true;
                }
                self.record_preserved_non_success_outcome(&event.prompt_id, &completion);
                if let Some(sync) = self.sync.as_mut() {
                    if sync
                        .turn
                        .as_ref()
                        .is_some_and(|t| t.prompt_id.as_deref() == Some(event.prompt_id.as_str()))
                    {
                        sync.turn = None;
                    }
                }
                if completed {
                    self.mark_warm(None, None, ended_ms);
                }
                self.activity_machine.apply(ActivityTransition::TurnOutcome {
                    turn_id: event.prompt_id.clone(),
                    outcome: classify_turn_outcome(&event.outcome, detail_for_activity.as_deref()),
                });
                events.extend(self.turn_delta_events(&event.prompt_id));
            }
            DaemonEvent::RetryWait(event) => {
                if event.subagent_handle.is_none() {
                    if let Some(turn) = self.turns.get_mut(&event.prompt_id) {
                        if !turn.has_outcome
                            && matches!(turn.completion, TurnCompletionState::InProgress { .. })
                            && turn.on_retry_wait()
                        {
                            self.mark_turn_dirty(&event.prompt_id);
                        }
                    }
                }
            }
            DaemonEvent::StreamDiscontinuity(event) => {
                if event.subagent_handle.is_none() {
                    events.extend(self.on_daemon_disconnected());
                }
            }
            DaemonEvent::SessionIdle(event) => {
                self.note_idle_signal(&event.prompt_id);
                events.extend(self.flush_dirty_turns());
            }
            DaemonEvent::TurnCancelled(event) => {
                if event.subagent_handle.is_none() {
                    events.extend(self.flush_dirty_turns());
                    let completion;
                    {
                        let turn = self.ensure_turn(&event.prompt_id, Some(event_ms));
                        turn.clear_active_thinking();
                        turn.prompt_id = Some(event.prompt_id.clone());
                        let duration_ms = turn.duration_ms(Some(event_ms));
                        turn.ended_at_ms = Some(event_ms);
                        completion = TurnCompletionState::Cancelled {
                            duration_ms,
                            reason: Some(event.reason.clone()),
                        };
                        turn.completion = completion.clone();
                        turn.inferred_outcome = false;
                        turn.has_outcome = true;
                    }
                    self.record_preserved_non_success_outcome(&event.prompt_id, &completion);
                    if let Some(sync) = self.sync.as_mut() {
                        if sync
                            .turn
                            .as_ref()
                            .is_some_and(|t| t.prompt_id.as_deref() == Some(event.prompt_id.as_str()))
                        {
                            sync.turn = None;
                        }
                    }
                    self.activity_machine.apply(ActivityTransition::TurnOutcome {
                        turn_id: event.prompt_id.clone(),
                        outcome: TurnOutcomeClass::Cancelled,
                    });
                    events.extend(self.turn_delta_events(&event.prompt_id));
                }
            }
            DaemonEvent::HarnessError(event) => {
                if event.subagent_handle.is_none() {
                    events.extend(self.flush_dirty_turns());
                    let completion;
                    {
                        let turn = self.ensure_turn(&event.prompt_id, Some(event_ms));
                        turn.clear_active_thinking();
                        turn.prompt_id = Some(event.prompt_id.clone());
                        let duration_ms = turn.duration_ms(Some(event_ms));
                        turn.ended_at_ms = Some(event_ms);
                        let raw = serde_json::to_value(event).ok();
                        turn.last_error_message = Some(event.reason.clone());
                        turn.last_error_raw = raw.clone();
                        completion = TurnCompletionState::Failed {
                            duration_ms,
                            error_message: event.reason.clone(),
                            raw,
                        };
                        turn.completion = completion.clone();
                        turn.inferred_outcome = false;
                        turn.has_outcome = true;
                    }
                    self.record_preserved_non_success_outcome(&event.prompt_id, &completion);
                    if let Some(sync) = self.sync.as_mut() {
                        if sync
                            .turn
                            .as_ref()
                            .is_some_and(|t| t.prompt_id.as_deref() == Some(event.prompt_id.as_str()))
                        {
                            sync.turn = None;
                        }
                    }
                    self.activity_machine.apply(ActivityTransition::TurnOutcome {
                        turn_id: event.prompt_id.clone(),
                        outcome: TurnOutcomeClass::Failed {
                            message: event.reason.clone(),
                        },
                    });
                    events.extend(self.turn_delta_events(&event.prompt_id));
                }
            }
            DaemonEvent::PendingTurnInputQueued(event) => {
                if event.subagent_handle.is_none()
                    && self.advance_queue_revision(&event.queue_revision.to_string())
                {
                    self.upsert_queued_item(
                        pt_wire::PublicQueuedInputV1 {
                            queue_item_id: event.item_id.clone(),
                            content_preview: event.content.clone(),
                            image_count: event.images.len() as u32,
                            unknown_fields: BTreeMap::new(),
                        },
                        Some(event.queue_revision),
                    );
                    events.extend(self.queue_updated_events());
                }
            }
            DaemonEvent::PendingTurnInputDequeued(event) => {
                if event.subagent_handle.is_none()
                    && self.advance_queue_revision(&event.queue_revision.to_string())
                {
                    self.remove_queued_items(
                        std::slice::from_ref(&event.item_id),
                        event.queue_revision,
                    );
                    events.extend(self.queue_updated_events());
                }
            }
            DaemonEvent::PendingTurnInputDrained(event) => {
                if event.subagent_handle.is_none()
                    && self.advance_queue_revision(&event.queue_revision.to_string())
                {
                    self.remove_queued_items(&event.item_ids, event.queue_revision);
                    events.extend(self.queue_updated_events());
                }
            }
            DaemonEvent::PendingTurnInputDiscarded(event) => {
                if event.subagent_handle.is_none()
                    && self.advance_queue_revision(&event.queue_revision.to_string())
                {
                    self.remove_queued_items(&event.item_ids, event.queue_revision);
                    events.extend(self.queue_updated_events());
                }
            }
            DaemonEvent::ModelError(event) => {
                if event.subagent_handle.is_none() {
                    let message = format_model_error(&event.error);
                    let turn_id = (!event.prompt_id.is_empty()).then(|| event.prompt_id.clone());
                    let target_turn_id = turn_id
                        .clone()
                        .or_else(|| self.activity_machine.active_turn_id().map(str::to_string))
                        .or_else(|| {
                            self.activity_machine
                                .pending_outcome_turn_id()
                                .map(str::to_string)
                        });
                    self.activity_machine.apply(ActivityTransition::TurnError {
                        turn_id,
                        message: message.clone(),
                    });
                    if let Some(tid) = target_turn_id.as_deref() {
                        if !self.activity_machine.is_turn_finalized(tid)
                            && self
                                .activity_machine
                                .active_turn_id()
                                .is_none_or(|active| active == tid)
                        {
                            if let Some(turn) = self.turns.get_mut(tid) {
                                if !turn.has_outcome {
                                    turn.last_error_message = Some(message);
                                    turn.last_error_raw = Some(event.error.clone());
                                }
                            }
                        }
                    }
                    events.extend(self.flush_dirty_turns());
                }
            }
            DaemonEvent::HookFired(event) => {
                events.extend(self.record_hook_fired(event));
            }
            DaemonEvent::Interrogative(_) | DaemonEvent::AskUserQuestion(_) => {
                if let Some(pending) =
                    pending_interrogative_from_event(&envelope.event, emitted_at)
                {
                    self.upsert_interrogative(pending);
                    events.extend(self.interrogatives_updated_event());
                }
            }
            DaemonEvent::InterrogativeWithdrawn(event) => {
                if self.remove_interrogative(&event.interrogative_id) {
                    events.extend(self.interrogatives_updated_event());
                }
            }
            DaemonEvent::CacheWarmResultV1(event) => {
                if event.subagent_handle.is_none() {
                    let outcome = event.outcome.to_ascii_lowercase();
                    if matches!(
                        outcome.as_str(),
                        "completed" | "succeeded" | "success" | "warmed" | "warm" | "ok"
                    ) {
                        self.mark_warm(
                            Some(event.model.clone()),
                            event.cached_tokens.map(|tokens| tokens as u64),
                            event_ms,
                        );
                    } else {
                        self.warm_cache = WarmCacheStatus::UnknownOrCold {
                            pause_reason: Some(format!("cache_warm_{}", event.outcome)),
                        };
                    }
                }
            }
            DaemonEvent::CacheWarmingPausedV1(event) => {
                if event.subagent_handle.is_none() {
                    self.warm_cache = WarmCacheStatus::UnknownOrCold {
                        pause_reason: Some(event.reason.clone()),
                    };
                }
            }
            DaemonEvent::SessionTitleChanged(event) => {
                if event.subagent_handle.is_none() {
                    self.title_override = Some((
                        event.title.clone(),
                        event
                            .title_applied
                            .unwrap_or(!event.title.is_empty()),
                    ));
                    if let Some(sync) = self.sync.as_mut() {
                        sync.title = Some(event.title.clone());
                        sync.title_applied = event.title_applied;
                    }
                    events.extend(self.header_updated_event());
                }
            }
            DaemonEvent::FacetSwitch(event) => {
                if event.subagent_handle.is_none() {
                    if let Some(sync) = self.sync.as_mut() {
                        sync.selections.facet = event.to_facet.clone();
                    }
                    if let Some(state) = self.state.as_mut() {
                        state.active_facet = event.to_facet.clone();
                    }
                    events.extend(self.header_updated_event());
                }
            }
            DaemonEvent::ModelSwitch(event) => {
                if event.subagent_handle.is_none() {
                    if let Some(sync) = self.sync.as_mut() {
                        sync.selections.model = event.to_model.clone();
                        if event.to_reasoning_effort.is_some() {
                            sync.selections.effort = event.to_reasoning_effort.clone();
                        }
                    }
                    if let Some(state) = self.state.as_mut() {
                        state.active_model = Some(event.to_model.clone());
                    }
                    events.extend(self.header_updated_event());
                }
            }
            DaemonEvent::ModelOptionsChanged(event) => {
                if event.subagent_handle.is_none() {
                    if let Some(sync) = self.sync.as_mut() {
                        sync.selections.request_options = Some(event.selection.clone());
                    }
                    events.extend(self.header_updated_event());
                }
            }
            DaemonEvent::PermissionMonitorSwitch(event) => {
                if event.subagent_handle.is_none() {
                    self.permission_monitor =
                        crate::client::permission_monitor_label(&event.to_monitor);
                    self.monitor_event_seq = self.monitor_event_seq.wrapping_add(1);
                    events.extend(self.header_updated_event());
                }
            }
            DaemonEvent::NotificationAutodrainSwitch(event) => {
                self.notification_autodrain = event.enabled;
                self.notification_autodrain_known = true;
                self.autodrain_event_seq = self.autodrain_event_seq.wrapping_add(1);
                events.extend(self.header_updated_event());
            }
            DaemonEvent::GoalDriverUpdate(event) => {
                if event.subagent_handle.is_none() {
                    if let Some(state) = self.state.as_mut() {
                        if let Some(goal) = &event.goal {
                            state.current_goal = Some(goal.clone());
                        } else if event.transition == "cleared" {
                            state.current_goal = None;
                        }
                    }
                    events.extend(self.header_updated_event());
                }
            }
            DaemonEvent::JobPromoted(event) => {
                self.upsert_job_status(&event.job_id, "running");
                events.extend(self.attached_updated_event());
            }
            DaemonEvent::JobCompleted(event) => {
                self.upsert_job_status(&event.job_id, "completed");
                events.extend(self.attached_updated_event());
            }
            DaemonEvent::JobCancelled(event) => {
                self.upsert_job_status(&event.job_id, "cancelled");
                events.extend(self.attached_updated_event());
            }
            DaemonEvent::JobUpdated(_) => {
                self.jobs_refresh_requested = true;
            }
            DaemonEvent::SessionRewound(event) => {
                if event.subagent_handle.is_none() {
                    self.truncate_evidence_on_rewind(
                        event.rewound_to_index,
                        event.rewound_to_prompt_id.as_deref(),
                    );
                    let sequence = envelope.seq.unwrap_or(0);
                    let marker = LifecycleMarkerItem {
                        id: format!("rewound-{}-{sequence}", event.rewound_to_index),
                        compaction: None,
                        marker_type: LifecycleMarkerType::SessionRewound,
                        notice_kind: None,
                        rewind_target_id: event.rewound_to_prompt_id.clone(),
                        label: "Session rewound".to_string(),
                        detail: Some(serde_json::json!({
                            "rewound_to_index": event.rewound_to_index,
                            "rewound_to_prompt_id": event.rewound_to_prompt_id,
                            "reask_submitted_call_id": event.reask_submitted_call_id,
                        })),
                    };
                    events.extend(self.add_marker(marker.id.clone(), marker, true));
                }
            }
            DaemonEvent::DaemonCatalogChanged(_) => {
                self.catalog_refresh_requested = true;
            }
            DaemonEvent::SessionStateChanged(_) => {
                self.state_refresh_requested = true;
                self.jobs_refresh_requested = true;
            }
            DaemonEvent::SubagentStarted(event) => {
                if let Some(parent_turn) = self.latest_main_turn() {
                    self.subagent_parent_turns
                        .insert(event.handle.clone(), parent_turn);
                }
                self.jobs_refresh_requested = true;
            }
            DaemonEvent::SubagentMessaged(event) => {
                if let Some(parent_turn) = self.latest_main_turn() {
                    self.subagent_parent_turns
                        .insert(event.handle.clone(), parent_turn);
                }
                self.jobs_refresh_requested = true;
            }
            DaemonEvent::SubagentCompleted(_)
            | DaemonEvent::SubagentModelFailover(_)
            | DaemonEvent::ServiceStateChanged(_) => {
                self.jobs_refresh_requested = true;
            }
            DaemonEvent::ContextCleared(_) => {
                self.state_refresh_requested = true;
            }
            DaemonEvent::CompactionQueued(_)
            | DaemonEvent::CompactionDiscarded(_)
            | DaemonEvent::CompactionStarted(_)
            | DaemonEvent::CompactionRetry(_)
            | DaemonEvent::CompactionComplete(_)
            | DaemonEvent::CompactionCancelled(_)
            | DaemonEvent::CompactionFailed(_) => {
                events.extend(self.compaction_event(&envelope.event, event_ms));
            }
            DaemonEvent::ReloadQueued(event) => {
                self.reload_event_seq = self.reload_event_seq.saturating_add(1);
                let (redacted_diag, unknown_keys) = redact_reload_event_diagnostics(
                    "reload_queued",
                    emitted_at.map(str::to_string),
                    diagnostics,
                    &event.unknown_fields,
                );
                if let Some(diag) = redacted_diag {
                    events.extend(self.record_unknown_diagnostics(std::slice::from_ref(&diag)));
                    let keys = if unknown_keys.is_empty() {
                        vec!["reload_queued".to_string()]
                    } else {
                        unknown_keys
                    };
                    if let Some(ev) = self.set_reload_status(Some(
                        reload_status_from_unknown_event("reload_queued", keys),
                    )) {
                        events.extend(self.flush_dirty_turns());
                        events.push(ev);
                    }
                } else if let Some(ev) = self.set_reload_status(Some(
                    reload_status_waiting_for_idle(
                        "Reload queued; waiting for the current turn or active work to finish.",
                    ),
                )) {
                    events.extend(self.flush_dirty_turns());
                    events.push(ev);
                }
            }
            DaemonEvent::ReloadCompleted(event) => {
                self.reload_event_seq = self.reload_event_seq.saturating_add(1);
                self.reload_completed_seq = self.reload_completed_seq.saturating_add(1);
                let (redacted_diag, mut outer_unknown) = redact_reload_event_diagnostics(
                    "reload_completed",
                    emitted_at.map(str::to_string),
                    diagnostics,
                    &event.unknown_fields,
                );
                if let Some(diag) = redacted_diag {
                    events.extend(self.record_unknown_diagnostics(std::slice::from_ref(&diag)));
                    if outer_unknown.is_empty() {
                        outer_unknown.push("reload_completed".to_string());
                    }
                }
                match parse_reload_response(
                    &event.response,
                    WireStreamKind::DaemonEvent,
                    "reload_completed",
                    emitted_at.map(str::to_string),
                ) {
                    Ok(fetched) => {
                        if !fetched.diagnostics.is_empty() {
                            events.extend(self.record_unknown_diagnostics(&fetched.diagnostics));
                        }
                        let next_status =
                            reload_status_from_response(&fetched.value, &outer_unknown);
                        if next_status.is_none() {
                            self.catalog_refresh_requested = true;
                            self.state_refresh_requested = true;
                        }
                        if let Some(ev) = self.set_reload_status(next_status) {
                            events.extend(self.flush_dirty_turns());
                            events.push(ev);
                        }
                    }
                    Err(err) => {
                        let diag = redact_reload_decode_diagnostic(
                            WireStreamKind::DaemonEvent,
                            "reload_completed",
                            emitted_at.map(str::to_string),
                            &event.response,
                        );
                        events.extend(self.record_unknown_diagnostics(std::slice::from_ref(&diag)));
                        let next_status = reload_status_from_error(&err);
                        if let Some(ev) = self.set_reload_status(Some(next_status)) {
                            events.extend(self.flush_dirty_turns());
                            events.push(ev);
                        }
                    }
                }
            }
            _ => {}
        }
        events
    }

    pub fn on_daemon_disconnected(&mut self) -> Vec<BridgeEvent> {
        // The non-replayable stream may miss SessionIdle during reconnect.
        self.activity_machine.apply(ActivityTransition::TurnDisappearedWithoutOutcome);
        let active_turn_ids: Vec<String> = self
            .slots
            .iter()
            .filter_map(|slot| match slot {
                TranscriptSlot::Turn(turn_id) => Some(turn_id.clone()),
                _ => None,
            })
            .filter(|turn_id| {
                self.turns.get(turn_id).is_some_and(|turn| {
                    !turn.has_outcome
                        && matches!(turn.completion, TurnCompletionState::InProgress { .. })
                })
            })
            .collect();
        for turn_id in active_turn_ids {
            let changed = self
                .turns
                .get_mut(&turn_id)
                .is_some_and(|turn| turn.on_stream_discontinuity());
            if changed {
                self.mark_turn_dirty(&turn_id);
            }
        }
        self.flush_dirty_turns()
    }

    fn apply_tool_call_event(&mut self, event: &ToolCallDaemonEvent, event_ms: i64) {
        let input = event.input.clone().unwrap_or(serde_json::Value::Null);
        if event.name == "conversation_update" {
            self.state_refresh_requested = true;
            if let Some(text) = input_string(&input, &["text", "message", "update"]) {
                if let Some(state) = self.state.as_mut() {
                    state.conversation_updates.push(pt_wire::ConversationUpdateV1 {
                        text,
                        emitted_at: String::new(),
                        unknown_fields: BTreeMap::new(),
                    });
                }
            }
        }
        let detail = tool_detail_from_parts(
            event.call_id.clone(),
            event.name.clone(),
            input,
            Some(event_ms),
        );
        let turn = self.ensure_turn(&event.prompt_id, Some(event_ms));
        turn.prompt_id = Some(event.prompt_id.clone());
        turn.touch_activity(Some(event_ms));
        turn.tool_started_ms.insert(event.call_id.clone(), event_ms);
        turn.record_live_tool_call(detail, event.raw_history_index, false);
    }

    fn apply_tool_result_event(&mut self, event: &ToolResultDaemonEvent) {
        let turn = self.ensure_turn(&event.prompt_id, None);
        turn.prompt_id = Some(event.prompt_id.clone());
        turn.apply_tool_result_by_id(
            &event.call_id,
            event.content.clone(),
            event.is_error,
            false,
            false,
        );
    }

    fn record_pending_evidence_call(
        &mut self,
        call_id: String,
        tool_name: String,
        input: serde_json::Value,
        prompt_id: Option<String>,
        turn_index: u64,
        subagent_id: Option<String>,
    ) {
        if classify_tool_evidence_kind(&tool_name).is_some() {
            self.pending_evidence_calls.insert(
                (subagent_id.clone(), call_id.clone()),
                PendingEvidenceCall { call_id, tool_name, input, prompt_id, turn_index, subagent_id },
            );
        }
    }

    fn resolve_evidence_tool_result(
        &mut self,
        call_id: &str,
        is_error: bool,
        write_target: Option<&str>,
        diff_preview: Option<DiffPreviewSummary>,
        subagent_handle: Option<&str>,
    ) {
        let key = (subagent_handle.map(str::to_string), call_id.to_string());
        if let Some(existing_idx) = self.evidence.iter().position(|e| {
            e.call_id.as_deref() == Some(call_id) && e.subagent_id.as_deref() == subagent_handle
        }) {
            self.pending_evidence_calls.remove(&key);
            if is_error {
                return;
            }
            let mut changed = false;
            let active_cwd = subagent_handle
                .and_then(|h| self.subagent_cwds.get(h).and_then(|s| s.last()))
                .map(String::as_str)
                .unwrap_or(self.tracked_cwd.as_str());
            let mut remove_existing = false;
            if let Some(target) = write_target.filter(|p| !p.trim().is_empty()) {
                let containment = self.project_containment();
                if self.evidence[existing_idx].kind == EvidenceKind::Cwd {
                    if let Some(norm) = containment.resolve_abs_path(target, active_cwd) {
                        if self.evidence[existing_idx].abs_path != norm {
                            self.evidence[existing_idx].abs_path = norm;
                            changed = true;
                        }
                    }
                } else if let Some(norm) = containment.resolve_abs_path(target, active_cwd) {
                    if !containment.is_allowed_for_session(&norm) {
                        remove_existing = true;
                    } else if self.evidence[existing_idx].abs_path != norm {
                        self.evidence[existing_idx].abs_path = norm;
                        changed = true;
                    }
                } else if containment.has_local_root()
                    && (Path::new(target.trim()).is_absolute()
                        || Path::new(active_cwd.trim()).is_absolute())
                {
                    remove_existing = true;
                }
            }
            if remove_existing {
                self.evidence.remove(existing_idx);
                self.evidence_revision = self.evidence_revision.wrapping_add(1);
                return;
            }
            if self.evidence[existing_idx].diff_preview.is_none() && diff_preview.is_some() {
                self.evidence[existing_idx].diff_preview = diff_preview;
                changed = true;
            }
            if changed {
                self.evidence_revision = self.evidence_revision.wrapping_add(1);
            }
            return;
        }
        let Some(pending) = self.pending_evidence_calls.remove(&key) else {
            return;
        };
        if is_error {
            return;
        }
        let Some(kind) = classify_tool_evidence_kind(&pending.tool_name) else {
            return;
        };
        let subagent_id = pending.subagent_id.or_else(|| subagent_handle.map(str::to_string));
        let active_cwd = subagent_id
            .as_deref()
            .and_then(|h| self.subagent_cwds.get(h).and_then(|s| s.last()))
            .cloned()
            .unwrap_or_else(|| self.tracked_cwd.clone());

        let containment = self.project_containment();
        let abs_path = if kind == EvidenceKind::Cwd {
            let stack = match &subagent_id {
                Some(h) => self.subagent_cwds.entry(h.clone()).or_insert_with(|| vec![self.tracked_cwd.clone()]),
                None => &mut self.cwd_stack,
            };
            let next = if pending.tool_name == "popd" {
                if stack.len() > 1 {
                    stack.pop();
                }
                stack.last().cloned().filter(|p| !p.is_empty())
            } else {
                let resolved = extract_tool_evidence_path(&pending.tool_name, &pending.input)
                    .as_deref()
                    .and_then(|p| containment.resolve_abs_path(p, &active_cwd));
                if let Some(ref dir) = resolved {
                    stack.push(dir.clone());
                }
                resolved
            };
            if subagent_id.is_none() {
                if let Some(ref dir) = next {
                    self.tracked_cwd = dir.clone();
                }
            }
            next
        } else {
            write_target
                .filter(|p| !p.trim().is_empty())
                .map(str::to_string)
                .or_else(|| extract_tool_evidence_path(&pending.tool_name, &pending.input))
                .as_deref()
                .and_then(|p| containment.resolve_abs_path(p, &active_cwd))
        };

        let Some(abs_path) = abs_path else {
            return;
        };
        if kind != EvidenceKind::Cwd && !containment.is_allowed_for_session(&abs_path) {
            return;
        }
        self.upsert_evidence_entry(EvidenceEntry {
            call_id: Some(pending.call_id),
            prompt_id: pending.prompt_id,
            turn_index: pending.turn_index,
            kind,
            abs_path,
            diff_preview,
            subagent_id,
        });
    }

    fn upsert_evidence_entry(&mut self, incoming: EvidenceEntry) {
        if let Some(existing) = self.evidence.iter_mut().find(|existing| {
            match (&existing.call_id, &incoming.call_id) {
                (Some(a), Some(b)) => a == b && existing.subagent_id == incoming.subagent_id,
                _ => {
                    existing.prompt_id == incoming.prompt_id
                        && existing.turn_index == incoming.turn_index
                        && existing.kind == incoming.kind
                        && existing.abs_path == incoming.abs_path
                        && existing.subagent_id == incoming.subagent_id
                }
            }
        }) {
            if existing.diff_preview.is_none() && incoming.diff_preview.is_some() {
                existing.diff_preview = incoming.diff_preview;
                self.evidence_revision = self.evidence_revision.wrapping_add(1);
            }
            return;
        }
        self.evidence.push(incoming);
        self.evidence_revision = self.evidence_revision.wrapping_add(1);
    }

    fn truncate_evidence_on_rewind(&mut self, rewound_to_index: u64, rewound_to_prompt_id: Option<&str>) {
        let before = self.evidence.len();
        if rewound_to_index == 0 {
            self.evidence.clear();
            self.subagent_parent_turns.clear();
            self.preserved_non_success_outcomes.clear();
            self.activity_machine.clear_non_success_outcomes();
        } else if let Some(target_turn) = rewound_to_prompt_id.and_then(|pid| self.turn_index_for(pid)) {
            self.evidence.retain(|entry| entry.turn_index < target_turn);
            self.subagent_parent_turns
                .retain(|_, (turn_idx, _)| *turn_idx < target_turn);
            let turns = &self.turns;
            let keep = |id: &str| {
                turns
                    .get(id)
                    .or_else(|| {
                        turns
                            .values()
                            .find(|turn| turn.prompt_id.as_deref() == Some(id))
                    })
                    .is_none_or(|turn| turn.turn_index < target_turn)
            };
            self.preserved_non_success_outcomes.retain(|id, _| keep(id));
            self.activity_machine.retain_non_success_outcomes(keep);
        }
        if self.evidence.len() != before {
            self.evidence_revision = self.evidence_revision.wrapping_add(1);
        }
    }

    fn upsert_job_status(&mut self, handle: &str, status: &str) {
        if let Some(job) = self.jobs.iter_mut().find(|job| job.handle == handle) {
            job.status = status.to_string();
            return;
        }
        self.jobs.push(JobSummary {
            handle: handle.to_string(),
            parent_handle: None,
            job_kind: "unknown".to_string(),
            status: status.to_string(),
            label: handle.to_string(),
            command_or_model: None,
            started_at: None,
            duration_ms: None,
        });
    }

    // ------------------------------------------------------------------
    // State / jobs / catalog refresh
    // ------------------------------------------------------------------

    pub fn apply_state_snapshot(
        &mut self,
        state: SessionStateSnapshot,
        diagnostics: &[UnknownWireDiagnostic],
    ) -> Vec<BridgeEvent> {
        let incoming = state.pending_interrogatives.clone();
        let systemic_error = summarize_systemic_failure(&state.systemic_failure);
        self.activity_machine
            .apply(ActivityTransition::SetDomainError {
                domain: SessionErrorDomain::Systemic,
                message: systemic_error,
            });
        let mut events = self.observe_compactions(&state, true);
        self.state = Some(state);
        events.extend(self.record_unknown_diagnostics(diagnostics));
        if !incoming.is_empty() {
            let ids: HashSet<String> = incoming
                .iter()
                .filter_map(|event| pending_interrogative_from_event(event, None))
                .map(|pending| pending.id)
                .collect();
            let before = self.interrogatives.clone();
            self.interrogatives
                .retain(|interrogative| ids.contains(&interrogative.id));
            for event in &incoming {
                if let Some(pending) = pending_interrogative_from_event(event, None) {
                    self.upsert_interrogative(pending);
                }
            }
            if before != self.interrogatives {
                events.extend(self.interrogatives_updated_event());
            }
        }
        events.extend(self.header_updated_event());
        events.extend(self.attached_updated_event());
        events.extend(self.catalog_updated_event());
        events
    }

    pub fn apply_jobs(
        &mut self,
        jobs: Vec<JobSummary>,
        diagnostics: &[UnknownWireDiagnostic],
    ) -> Vec<BridgeEvent> {
        self.jobs = jobs;
        let cleared_jobs_error = self
            .activity_machine
            .apply(ActivityTransition::SetDomainError {
                domain: SessionErrorDomain::Jobs,
                message: None,
            });
        let mut events = self.record_unknown_diagnostics(diagnostics);
        if cleared_jobs_error {
            events.extend(self.header_updated_event());
        }
        events.extend(self.attached_updated_event());
        events
    }

    pub fn apply_catalog(
        &mut self,
        catalog: DaemonCatalogV1,
        diagnostics: &[UnknownWireDiagnostic],
    ) -> Vec<BridgeEvent> {
        self.catalog = Some(catalog);
        let mut events = self.record_unknown_diagnostics(diagnostics);
        events.extend(self.catalog_updated_event());
        events
    }
}

/// Known routine `SessionLifecycleKind` values in Polytoken v0.10.5+.
/// Any other `SessionLifecycle.kind` is flagged as `SystemNoticeKind::UnknownLifecycle`
/// so the UI surfaces it as an inspectable error rather than hiding it as routine context.
const KNOWN_ROUTINE_SESSION_LIFECYCLE_KINDS: &[&str] = &["created"];

fn is_known_routine_session_lifecycle_kind(kind: &str) -> bool {
    KNOWN_ROUTINE_SESSION_LIFECYCLE_KINDS.contains(&kind)
}

fn build_history_evicted_marker(
    evicted_turns: usize,
    max_retained_turns: usize,
) -> LifecycleMarkerItem {
    let plural = if evicted_turns == 1 { "" } else { "s" };
    LifecycleMarkerItem {
        id: "history-evicted".to_string(),
        compaction: None,
        marker_type: LifecycleMarkerType::SystemNotice,
        notice_kind: Some(SystemNoticeKind::HistoryWarning),
        rewind_target_id: None,
        label: format!(
            "Older history evicted ({evicted_turns} turn{plural} omitted to stay within memory limit of {max_retained_turns})"
        ),
        detail: Some(serde_json::json!({
            "kind": "history_evicted",
            "evicted_turns": evicted_turns,
            "max_retained_turns": max_retained_turns,
        })),
    }
}

fn build_history_truncated_marker(trunc: &BaselineHistoryTruncation) -> LifecycleMarkerItem {
    let label = match trunc.total_items {
        Some(total) => format!(
            "History truncated after {} of {} items (page limit {} reached)",
            trunc.loaded_items, total, trunc.max_pages
        ),
        None => format!(
            "History truncated after {} items (page limit {} reached)",
            trunc.loaded_items, trunc.max_pages
        ),
    };
    LifecycleMarkerItem {
        id: "history-truncated".to_string(),
        compaction: None,
        marker_type: LifecycleMarkerType::SystemNotice,
        notice_kind: Some(SystemNoticeKind::HistoryWarning),
        rewind_target_id: None,
        label,
        detail: Some(serde_json::json!({
            "kind": "history_truncated",
            "loaded_items": trunc.loaded_items,
            "total_items": trunc.total_items,
            "max_pages": trunc.max_pages,
            "continuation_token": trunc.continuation_token,
        })),
    }
}

fn catalog_facet_entry(value: &serde_json::Value) -> Option<CatalogFacetEntry> {
    let name = value
        .get("name")
        .or_else(|| value.get("id"))
        .and_then(serde_json::Value::as_str)?;
    Some(CatalogFacetEntry {
        name: name.to_string(),
        description: value
            .get("description")
            .and_then(serde_json::Value::as_str)
            .map(str::to_string),
        pinned_model: value
            .get("pinned_model")
            .or_else(|| value.get("model"))
            .and_then(serde_json::Value::as_str)
            .map(str::to_string),
    })
}

fn catalog_model_entry(name: &str, capability: Option<&pt_wire::WireModelReasoningCapability>) -> CatalogModelEntry {
    use pt_wire::WireModelReasoningCapability::*;
    let (reasoning_efforts, default_reasoning, can_disable) = match capability {
        Some(Effort { levels, default_level, can_disable, .. }) =>
            (Some(levels.clone()), default_level.clone(), Some(*can_disable)),
        Some(Thinking { can_disable, .. }) => (None, None, Some(*can_disable)),
        Some(NoReasoning { .. }) | None => (None, None, None),
    };
    CatalogModelEntry {
        locator: name.to_string(),
        provider: None,
        family: None,
        reasoning_efforts,
        default_reasoning,
        can_disable,
        request_options: None,
    }
}

fn subagent_bounded_text(text: String) -> pt_wire::PublicBoundedTextV1 {
    pt_wire::PublicBoundedTextV1 {
        text,
        truncated: false,
        handle: None,
        unknown_fields: BTreeMap::new(),
    }
}

fn subagent_attribution(provenance: &str) -> pt_wire::PublicAttributionV1 {
    pt_wire::PublicAttributionV1 {
        facet: None,
        model: None,
        provenance: provenance.to_string(),
        secret_coverage: "none".to_string(),
        unknown_fields: BTreeMap::new(),
    }
}

fn subagent_history_item(
    raw_index: u64,
    provenance: &str,
    prompt_id: Option<String>,
    emitted_at: Option<String>,
    body: PublicHistoryBodyV1,
) -> PublicHistoryItemV1 {
    PublicHistoryItemV1 {
        raw_index,
        lineage: "subagent".to_string(),
        attribution: subagent_attribution(provenance),
        prompt_id,
        emitted_at,
        body,
        unknown_fields: BTreeMap::new(),
    }
}

fn subagent_content_blocks(blocks: Vec<pt_wire::ContentBlock>) -> Vec<PublicBlockV1> {
    blocks
        .into_iter()
        .filter_map(|block| match block {
            pt_wire::ContentBlock::Text { presentation, text } => {
                Some(PublicBlockV1::Text(pt_wire::PublicTextBlockV1 {
                    text: subagent_bounded_text(text),
                    presentation,
                    unknown_fields: BTreeMap::new(),
                }))
            }
            pt_wire::ContentBlock::ToolUse {
                id,
                input,
                name,
                provider_metadata: _,
            } => Some(PublicBlockV1::ToolUse(pt_wire::PublicToolUseBlockV1 {
                id,
                name,
                input: pt_wire::PublicBoundedJsonV1 {
                    value: input,
                    truncated: false,
                    handle: None,
                    unknown_fields: BTreeMap::new(),
                },
                unknown_fields: BTreeMap::new(),
            })),
            pt_wire::ContentBlock::Thinking { signature: _, text } => {
                Some(PublicBlockV1::Thinking(pt_wire::PublicThinkingBlockV1 {
                    text: subagent_bounded_text(text),
                    unknown_fields: BTreeMap::new(),
                }))
            }
            pt_wire::ContentBlock::OpenAiReasoningOpaque {
                summary: Some(summary),
                ..
            } => Some(PublicBlockV1::Thinking(pt_wire::PublicThinkingBlockV1 {
                text: subagent_bounded_text(summary),
                unknown_fields: BTreeMap::new(),
            })),
            pt_wire::ContentBlock::RedactedThinking { .. }
            | pt_wire::ContentBlock::OpenAiReasoningOpaque { summary: None, .. }
            | pt_wire::ContentBlock::CopilotReasoningV1 { .. } => None,
        })
        .collect()
}

fn subagent_tool_result_content(
    content: pt_wire::ToolResultContent,
) -> Vec<pt_wire::PublicToolResultContentV1> {
    match content {
        pt_wire::ToolResultContent::Text { text } => {
            vec![pt_wire::PublicToolResultContentV1::Text(
                pt_wire::PublicToolResultTextContentV1 {
                    text: subagent_bounded_text(text),
                    presentation: None,
                    unknown_fields: BTreeMap::new(),
                },
            )]
        }
        pt_wire::ToolResultContent::Image { image } => {
            vec![pt_wire::PublicToolResultContentV1::Image(
                pt_wire::PublicToolResultImageContentV1 {
                    attachment: pt_wire::PublicAttachmentV1 {
                        artifact_id: None,
                        media_type: image.media_type,
                        byte_length: image.data.len() as u64,
                        availability: "inline".to_string(),
                        text_fallback: Some(image.text_fallback),
                        unknown_fields: BTreeMap::new(),
                    },
                    unknown_fields: BTreeMap::new(),
                },
            )]
        }
        pt_wire::ToolResultContent::Blocks { blocks } => blocks
            .into_iter()
            .filter_map(|block| match block {
                pt_wire::ContentBlock::Text { presentation, text } => {
                    Some(pt_wire::PublicToolResultContentV1::Text(
                        pt_wire::PublicToolResultTextContentV1 {
                            text: subagent_bounded_text(text),
                            presentation,
                            unknown_fields: BTreeMap::new(),
                        },
                    ))
                }
                pt_wire::ContentBlock::ToolUse { .. }
                | pt_wire::ContentBlock::Thinking { .. }
                | pt_wire::ContentBlock::RedactedThinking { .. }
                | pt_wire::ContentBlock::OpenAiReasoningOpaque { .. }
                | pt_wire::ContentBlock::CopilotReasoningV1 { .. } => None,
            })
            .collect(),
    }
}

fn is_known_raw_message_type(tag: &str) -> bool {
    matches!(
        tag,
        "session_lifecycle"
            | "user"
            | "assistant"
            | "tool_result"
            | "state_update"
            | "facet_switch"
            | "model_switch"
            | "model_switch_v1"
            | "model_switch_v2"
            | "model_options_changed_v1"
            | "permission_mode_switch_v1"
            | "mcp_server_switch_v1"
            | "rewind_reask_disclosure_v1"
            | "model_routing_v1"
            | "context_cleared"
            | "notification"
            | "plugin_card_v1"
            | "compaction_fencepost"
            | "native_compaction_boundary_v1"
            | "portable_context_transition_v1"
            | "native_measurement_marker_v1"
            | "native_measurement_observation_v1"
            | "tool_exposure_reminder"
            | "system_reminder"
            | "classifier_decision"
            | "classifier_decision_v1"
            | "image_reference"
            | "subagent_spawn"
            | "subagent_spawn_v1"
            | "subagent_spawn_v2"
            | "inference_outcome_v1"
            | "turn_outcome_v1"
            | "subagent_complete"
            | "local_command"
    )
}

fn prompt_attachment(attachment: &pt_wire::PublicAttachmentV1) -> UserPromptAttachment {
    UserPromptAttachment {
        attachment_id: attachment.artifact_id.clone(),
        media_type: attachment.media_type.clone(),
        byte_length: Some(attachment.byte_length),
        availability: Some(attachment.availability.clone()),
        text_fallback: attachment.text_fallback.clone(),
    }
}

mod subagent_memory;

/// Incremental projector for paginated `GET /subagent/{handle}/history` responses.
///
/// Retains `SessionReducer` state and pending `ImageReference` attachments across
/// continuation pages so each page applies only the newly fetched raw messages
/// instead of re-decoding and re-projecting the full accumulated history.
pub struct SubagentHistoryProjector {
    handle: String,
    reducer: SessionReducer,
    image_refs_by_prompt: HashMap<String, Vec<pt_wire::PublicAttachmentV1>>,
    model: Option<String>,
    subagent_type: Option<String>,
    status: String,
    next_offset: u64,
}

impl SubagentHistoryProjector {
    pub fn new(handle: impl Into<String>) -> Self {
        let handle = handle.into();
        let metadata = SessionMetadata::local(format!("subagent-{handle}"), "");
        Self {
            handle,
            reducer: SessionReducer::new(metadata),
            image_refs_by_prompt: HashMap::new(),
            model: None,
            subagent_type: None,
            status: "unknown".to_string(),
            next_offset: 0,
        }
    }

    pub fn next_offset(&self) -> u64 {
        self.next_offset
    }

    /// Build a lightweight response for an empty continuation poll when the projector
    /// already covers `offset`, avoiding cloning and re-serializing `items`.
    pub fn unchanged_response(
        &self,
        offset: u64,
        truncated: bool,
    ) -> pt_bridge::SubagentHistoryResponse {
        pt_bridge::SubagentHistoryResponse {
            truncated,
            offset,
            message_count: 0,
            cumulative: true,
            unchanged: true,
            unmatched_tool_results: Vec::new(),
            handle: self.handle.clone(),
            model: self.model.clone(),
            subagent_type: self.subagent_type.clone(),
            status: self.status.clone(),
            items: Vec::new(),
        }
    }

    /// Incrementally apply a page of raw `Message` objects starting at `offset` and
    /// materialize the cumulative transcript.
    pub fn apply_page(
        &mut self,
        raw: &[serde_json::Value],
        offset: u64,
        truncated: bool,
    ) -> pt_bridge::SubagentHistoryResponse {
        for (idx, value) in raw.iter().enumerate() {
            let raw_index = offset.saturating_add(idx as u64);
            let message = match serde_json::from_value::<pt_wire::Message>(value.clone()) {
                Ok(message) => message,
                Err(_) => {
                    let wire_type = value
                        .get("type")
                        .and_then(serde_json::Value::as_str)
                        .map(str::to_string);
                    let emitted_at = value
                        .get("emitted_at")
                        .and_then(serde_json::Value::as_str)
                        .map(str::to_string);
                    let raw_json = value.to_string();
                    let diagnostic = match wire_type.as_deref() {
                        Some(tag) if !is_known_raw_message_type(tag) => {
                            UnknownWireDiagnostic::unknown_variant(
                                pt_wire::WireStreamKind::History,
                                wire_type,
                                emitted_at,
                                raw_json,
                            )
                        }
                        _ => UnknownWireDiagnostic::decode_error(
                            pt_wire::WireStreamKind::History,
                            wire_type,
                            emitted_at,
                            raw_json,
                        ),
                    };
                    let _ = self.reducer.record_unknown_diagnostics(&[diagnostic]);
                    continue;
                }
            };
            let projected_item = match message {
                pt_wire::Message::ImageReference {
                    file_size_bytes,
                    media_type,
                    path,
                    prompt_id,
                    ..
                } => {
                    let attachment = pt_wire::PublicAttachmentV1 {
                        artifact_id: None,
                        media_type,
                        byte_length: file_size_bytes,
                        availability: "inline".to_string(),
                        text_fallback: (!path.is_empty()).then_some(path),
                        unknown_fields: BTreeMap::new(),
                    };
                    if let Some(prompt) = self
                        .reducer
                        .turns
                        .get_mut(&prompt_id)
                        .and_then(|turn| turn.user_prompt.as_mut())
                    {
                        prompt.attachments.push(prompt_attachment(&attachment));
                        prompt.images_count = Some(prompt.attachments.len() as u32);
                    } else {
                        self.image_refs_by_prompt
                            .entry(prompt_id)
                            .or_default()
                            .push(attachment);
                    }
                    None
                }
                pt_wire::Message::User {
                    content,
                    emitted_at,
                    kind,
                    prompt_id,
                } => {
                    let attachments = self
                        .image_refs_by_prompt
                        .remove(&prompt_id)
                        .unwrap_or_default();
                    Some(subagent_history_item(
                        raw_index,
                        "operator",
                        Some(prompt_id),
                        emitted_at,
                        PublicHistoryBodyV1::UserMessage(pt_wire::PublicUserMessageBodyV1 {
                            content: subagent_bounded_text(content),
                            kind: kind.map(|k| match k {
                                pt_wire::MessageUserKind::Human => "human".to_string(),
                                pt_wire::MessageUserKind::Reiterated => "reiterated".to_string(),
                            }),
                            attachments,
                            unknown_fields: BTreeMap::new(),
                        }),
                    ))
                }
                pt_wire::Message::Assistant {
                    blocks,
                    emitted_at,
                    harness_generated: _,
                    prompt_id,
                    thinking_run_durations: _,
                } => Some(subagent_history_item(
                    raw_index,
                    "model",
                    Some(prompt_id),
                    emitted_at,
                    PublicHistoryBodyV1::AssistantMessage(pt_wire::PublicAssistantMessageBodyV1 {
                        blocks: subagent_content_blocks(blocks),
                        unknown_fields: BTreeMap::new(),
                    }),
                )),
                pt_wire::Message::ToolResult {
                    emitted_at,
                    prompt_id,
                    results,
                } => {
                    let blocks = results
                        .into_iter()
                        .map(|result| {
                            PublicBlockV1::ToolResult(pt_wire::PublicToolResultBlockV1 {
                                tool_use_id: result.tool_use_id,
                                is_error: result.is_error,
                                content: subagent_tool_result_content(result.content),
                                unknown_fields: BTreeMap::new(),
                            })
                        })
                        .collect();
                    Some(subagent_history_item(
                        raw_index,
                        "tool",
                        Some(prompt_id),
                        emitted_at,
                        PublicHistoryBodyV1::ToolResult(pt_wire::PublicToolResultBodyV1 {
                            results: blocks,
                            unknown_fields: BTreeMap::new(),
                        }),
                    ))
                }
                pt_wire::Message::TurnOutcomeV1 {
                    ended_at,
                    outcome,
                    prompt_id,
                    superseded_by,
                } => {
                    self.status = outcome.clone();
                    Some(subagent_history_item(
                        raw_index,
                        "system",
                        Some(prompt_id.clone()),
                        Some(ended_at.clone()),
                        PublicHistoryBodyV1::TurnOutcomeV1(pt_wire::PublicTurnOutcomeBodyV1 {
                            prompt_id,
                            outcome,
                            ended_at,
                            superseded_by,
                            unknown_fields: BTreeMap::new(),
                        }),
                    ))
                }
                pt_wire::Message::FacetSwitch {
                    emitted_at,
                    from_facet,
                    prompt_id,
                    to_facet,
                } => Some(subagent_history_item(
                    raw_index,
                    "system",
                    Some(prompt_id),
                    emitted_at,
                    PublicHistoryBodyV1::FacetSwitch(pt_wire::PublicFacetSwitchBodyV1 {
                        from: from_facet,
                        to: to_facet,
                        unknown_fields: BTreeMap::new(),
                    }),
                )),
                pt_wire::Message::ModelSwitch {
                    emitted_at,
                    from_model,
                    from_reasoning_effort,
                    to_model,
                    to_reasoning_effort,
                } => {
                    self.model = Some(to_model.clone());
                    Some(subagent_history_item(
                        raw_index,
                        "system",
                        None,
                        Some(emitted_at),
                        PublicHistoryBodyV1::ModelSwitch(pt_wire::PublicModelSwitchBodyV1 {
                            from_model,
                            to_model,
                            from_effort: from_reasoning_effort,
                            to_effort: to_reasoning_effort,
                            unknown_fields: BTreeMap::new(),
                        }),
                    ))
                }
                pt_wire::Message::ModelSwitchV1 {
                    emitted_at: _,
                    selection,
                }
                | pt_wire::Message::ModelSwitchV2 {
                    emitted_at: _,
                    selection,
                    ..
                } => {
                    if let Some(m) = selection.get("model").and_then(serde_json::Value::as_str) {
                        self.model = Some(m.to_string());
                    }
                    None
                }
                pt_wire::Message::CompactionFencepost {
                    compaction_id,
                    emitted_at,
                    summary,
                    ..
                } => Some(subagent_history_item(
                    raw_index,
                    "system",
                    None,
                    Some(emitted_at),
                    PublicHistoryBodyV1::Compaction(pt_wire::PublicCompactionBodyV1 {
                        compaction_id: Some(compaction_id),
                        summary: subagent_bounded_text(summary),
                        unknown_fields: BTreeMap::new(),
                    }),
                )),
                pt_wire::Message::ContextCleared {
                    emitted_at,
                    facet,
                    plan_path,
                } => Some(subagent_history_item(
                    raw_index,
                    "system",
                    None,
                    Some(emitted_at),
                    PublicHistoryBodyV1::ContextCleared(pt_wire::PublicContextClearedBodyV1 {
                        facet: Some(facet),
                        plan_path,
                        unknown_fields: BTreeMap::new(),
                    }),
                )),
                pt_wire::Message::SessionLifecycle {
                    emitted_at,
                    kind,
                    session_id,
                } => Some(subagent_history_item(
                    raw_index,
                    "system",
                    None,
                    Some(emitted_at),
                    PublicHistoryBodyV1::SessionLifecycle(pt_wire::PublicSessionLifecycleBodyV1 {
                        kind,
                        text: None,
                        session_id: Some(session_id),
                        unknown_fields: BTreeMap::new(),
                    }),
                )),
                pt_wire::Message::SubagentSpawn {
                    emitted_at,
                    handle: spawn_handle,
                    model: spawn_model,
                    subagent_type: spawn_type,
                }
                | pt_wire::Message::SubagentSpawnV1 {
                    emitted_at,
                    handle: spawn_handle,
                    model: spawn_model,
                    subagent_type: spawn_type,
                    ..
                }
                | pt_wire::Message::SubagentSpawnV2 {
                    emitted_at,
                    handle: spawn_handle,
                    model: spawn_model,
                    subagent_type: spawn_type,
                    ..
                } => {
                    if spawn_handle == self.handle {
                        self.model = Some(spawn_model.clone());
                        self.subagent_type = Some(spawn_type.clone());
                    }
                    Some(subagent_history_item(
                        raw_index,
                        "system",
                        None,
                        Some(emitted_at),
                        PublicHistoryBodyV1::SubagentSpawn(pt_wire::PublicSubagentSpawnBodyV1 {
                            handle: spawn_handle,
                            subagent_type: spawn_type,
                            model: Some(spawn_model),
                            unknown_fields: BTreeMap::new(),
                        }),
                    ))
                }
                pt_wire::Message::SubagentComplete {
                    handle: complete_handle,
                    outcome,
                    ..
                } => {
                    if complete_handle == self.handle {
                        if let Some(kind) = outcome
                            .get("type")
                            .or_else(|| outcome.get("status"))
                            .and_then(serde_json::Value::as_str)
                        {
                            self.status = kind.to_string();
                        }
                    }
                    None
                }
                pt_wire::Message::StateUpdate { .. }
                | pt_wire::Message::ModelOptionsChangedV1 { .. }
                | pt_wire::Message::PermissionModeSwitchV1 { .. }
                | pt_wire::Message::McpServerSwitchV1 { .. }
                | pt_wire::Message::RewindReaskDisclosureV1 { .. }
                | pt_wire::Message::ModelRoutingV1 { .. }
                | pt_wire::Message::Notification { .. }
                | pt_wire::Message::PluginCardV1 { .. }
                | pt_wire::Message::NativeCompactionBoundaryV1 { .. }
                | pt_wire::Message::PortableContextTransitionV1 { .. }
                | pt_wire::Message::NativeMeasurementMarkerV1 { .. }
                | pt_wire::Message::NativeMeasurementObservationV1 { .. }
                | pt_wire::Message::ToolExposureReminder { .. }
                | pt_wire::Message::SystemReminder { .. }
                | pt_wire::Message::ClassifierDecision { .. }
                | pt_wire::Message::ClassifierDecisionV1 { .. }
                | pt_wire::Message::InferenceOutcomeV1 { .. }
                | pt_wire::Message::LocalCommand { .. } => None,
            };
            if let Some(item) = projected_item {
                if let Some(prompt_id) = item.prompt_id.as_deref() {
                    if let Some(turn) = self.reducer.turns.get_mut(prompt_id) {
                        turn.reopen_if_inferred(turn.started_at_ms.unwrap_or(0), None);
                    }
                }
                let _ = self.reducer.apply_history_item(&item, false, false);
            }
        }
        let _ = self.reducer.finalize_inactive_turns(None);
        self.next_offset = offset.saturating_add(raw.len() as u64);
        let items = self.reducer.transcript();
        pt_bridge::SubagentHistoryResponse {
            truncated,
            offset,
            message_count: raw.len() as u64,
            cumulative: true,
            unchanged: false,
            unmatched_tool_results: Vec::new(),
            handle: self.handle.clone(),
            model: self.model.clone(),
            subagent_type: self.subagent_type.clone(),
            status: self.status.clone(),
            items,
        }
    }
}

/// Project a page of raw `GET /subagent/{handle}/history` `Message` objects into transcript items.
/// Malformed or unknown messages are surfaced as redacted `UnknownWireDiagnostic` entries rather
/// than silently dropped.
pub fn project_subagent_page(
    handle: &str,
    raw: &[serde_json::Value],
    offset: u64,
    truncated: bool,
) -> pt_bridge::SubagentHistoryResponse {
    let mut projector = SubagentHistoryProjector::new(handle);
    let mut response = projector.apply_page(raw, offset, truncated);
    if offset > 0 {
        // A cache miss leaves the invocation in the caller's prior pages.
        // Use the reducer's resolved result, including its content/error precedence.
        for (prompt_id, turn) in projector.reducer.turns {
            for (tool_use_id, result) in turn.tool_results {
                if !turn.tools.contains_key(&tool_use_id) {
                    response
                        .unmatched_tool_results
                        .push(pt_bridge::SubagentToolResult {
                            prompt_id: prompt_id.clone(),
                            tool_use_id,
                            is_error: result.is_error,
                            output_text: result.content,
                        });
                }
            }
        }
        namespace_subagent_page_group_ids(&mut response.items, offset);
        response.cumulative = false;
    }
    response
}

fn namespace_subagent_page_group_ids(items: &mut [TranscriptItem], offset: u64) {
    let suffix = format!("-o{offset}");
    for item in items {
        if let TranscriptItem::Turn(turn) = item {
            for group in &mut turn.activity_groups {
                group.group_id.push_str(&suffix);
            }
            if let Some(content_order) = &mut turn.content_order {
                for entry in content_order {
                    if let TurnContentOrderItem::ActivityGroup { group_id } = entry {
                        group_id.push_str(&suffix);
                    }
                }
            }
        }
    }
}

/// Convenience wrapper projecting a raw subagent history slice starting at offset 0.
pub fn project_subagent_history(
    handle: &str,
    raw: &[serde_json::Value],
) -> pt_bridge::SubagentHistoryResponse {
    project_subagent_page(handle, raw, 0, false)
}

/// Classify a Polytoken v0.10.4 built-in tool name into an `EvidenceKind`.
/// Explicitly excludes shell tools (`shell_exec`, `shell_monitor`, `shell_service`).
pub fn classify_tool_evidence_kind(tool_name: &str) -> Option<EvidenceKind> {
    match tool_name {
        "file_write" | "scratch_file_write" => Some(EvidenceKind::Write),
        "file_edit_search_replace"
        | "file_edit_hashline"
        | "patch_edit"
        | "scratch_file_edit_search_replace"
        | "scratch_file_edit_hashline"
        | "scratch_patch_edit" => Some(EvidenceKind::Edit),
        "file_delete" => Some(EvidenceKind::Delete),
        "file_read"
        | "file_read_hashline"
        | "scratch_file_read"
        | "scratch_file_read_hashline" => Some(EvidenceKind::Read),
        "pushd" | "popd" => Some(EvidenceKind::Cwd),
        _ => None,
    }
}

fn extract_tool_evidence_path(tool_name: &str, input: &serde_json::Value) -> Option<String> {
    let keys: &[&str] = match tool_name {
        "pushd" => &["path", "dir", "directory"],
        _ => &["path", "file_path", "target_path"],
    };
    input_string(input, keys)
}

/// Lexically normalize `raw` into a clean absolute path using `active_cwd` for relative paths.
pub fn normalize_abs_path(raw: &str, active_cwd: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let raw_path = Path::new(trimmed);
    let combined = if raw_path.is_absolute() {
        raw_path.to_path_buf()
    } else {
        let base = active_cwd.trim();
        if base.is_empty() || !Path::new(base).is_absolute() {
            return None;
        }
        Path::new(base).join(raw_path)
    };
    let mut normalized = PathBuf::new();
    for component in combined.components() {
        match component {
            Component::Prefix(prefix) => normalized.push(prefix.as_os_str()),
            Component::RootDir => normalized.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(normalized.components().next_back(), Some(Component::Normal(_))) {
                    normalized.pop();
                }
            }
            Component::Normal(seg) => normalized.push(seg),
        }
    }
    let out = normalized.to_string_lossy().to_string();
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

/// Parse a Polytoken v0.10.4 `ToolLiveDisplayContent` JSON value into a `DiffPreviewSummary`.
/// Returns `None` unless the payload explicitly carries a `diff_preview` object.
pub fn parse_diff_preview_value(value: &serde_json::Value) -> Option<DiffPreviewSummary> {
    let preview = value.get("diff_preview")?;
    let summary = preview.get("summary")?.as_str()?.to_string();
    let new_path = preview.get("new_path")?.as_str()?.to_string();
    let old_path = preview
        .get("old_path")
        .and_then(serde_json::Value::as_str)
        .map(str::to_string);
    let omitted_line_count = preview
        .get("omitted_line_count")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0);
    let mut added_lines = 0u32;
    let mut removed_lines = 0u32;
    let mut lines = Vec::new();
    if let Some(raw_lines) = preview.get("lines").and_then(serde_json::Value::as_array) {
        for raw_line in raw_lines {
            if let Some(text) = raw_line.get("added").and_then(serde_json::Value::as_str) {
                added_lines = added_lines.saturating_add(1);
                lines.push(DiffPreviewLineSummary::Added {
                    text: text.to_string(),
                });
            } else if let Some(text) = raw_line.get("removed").and_then(serde_json::Value::as_str) {
                removed_lines = removed_lines.saturating_add(1);
                lines.push(DiffPreviewLineSummary::Removed {
                    text: text.to_string(),
                });
            } else if let Some(text) = raw_line.get("context").and_then(serde_json::Value::as_str) {
                lines.push(DiffPreviewLineSummary::Context {
                    text: text.to_string(),
                });
            } else if let Some(hunk) = raw_line.get("hunk") {
                lines.push(DiffPreviewLineSummary::Hunk {
                    old_start: hunk.get("old_start").and_then(serde_json::Value::as_u64).unwrap_or(0),
                    old_len: hunk.get("old_len").and_then(serde_json::Value::as_u64).unwrap_or(0),
                    new_start: hunk.get("new_start").and_then(serde_json::Value::as_u64).unwrap_or(0),
                    new_len: hunk.get("new_len").and_then(serde_json::Value::as_u64).unwrap_or(0),
                });
            }
        }
    }
    Some(DiffPreviewSummary {
        summary,
        old_path,
        new_path,
        added_lines,
        removed_lines,
        omitted_line_count,
        lines,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use pt_wire::{
        PublicAttachmentV1, PublicAttributionV1, PublicBoundedTextV1, PublicUserMessageBodyV1,
    };

    fn make_user_history_item(
        raw_index: u64,
        prompt_id: &str,
        text: &str,
        attachments: Vec<PublicAttachmentV1>,
    ) -> PublicHistoryItemV1 {
        PublicHistoryItemV1 {
            raw_index,
            lineage: "main".to_string(),
            attribution: PublicAttributionV1 {
                facet: None,
                model: None,
                provenance: "user".to_string(),
                secret_coverage: "none".to_string(),
                unknown_fields: BTreeMap::new(),
            },
            prompt_id: Some(prompt_id.to_string()),
            emitted_at: Some("2026-12-19T20:00:00Z".to_string()),
            body: PublicHistoryBodyV1::UserMessage(PublicUserMessageBodyV1 {
                content: PublicBoundedTextV1 {
                    text: text.to_string(),
                    truncated: false,
                    handle: None,
                    unknown_fields: BTreeMap::new(),
                },
                kind: None,
                attachments,
                unknown_fields: BTreeMap::new(),
            }),
            unknown_fields: BTreeMap::new(),
        }
    }

    #[test]
    fn prompt_time_tracks_newest_user_history_only() {
        let mut reducer = SessionReducer::new(SessionMetadata::local("test", "/tmp"));
        let mut item = make_user_history_item(0, "a", "hello", vec![]);
        reducer.apply_history_item(&item, false, false);
        item.raw_index = 1;
        item.emitted_at = Some("2026-12-18T10:00:00Z".into());
        reducer.apply_history_item(&item, false, false);
        assert_eq!(
            reducer.summary().last_user_prompt_at_ms,
            Some(parse_rfc3339_ms("2026-12-19T20:00:00Z").unwrap() as u64)
        );
    }

    #[test]
    fn live_turn_start_updates_prompt_time_but_reply_does_not() {
        let mut reducer = SessionReducer::new(SessionMetadata::local("test", "/tmp"));
        send_turn_started(&mut reducer, "p1");
        let started = parse_rfc3339_ms("2026-12-20T21:00:00Z").unwrap() as u64;
        assert_eq!(reducer.summary().last_user_prompt_at_ms, Some(started));
        send_history(
            &mut reducer,
            1,
            "p1",
            serde_json::json!({
                "type": "assistant_message",
                "blocks": [text_block("Done.")],
            }),
        );
        assert_eq!(reducer.summary().last_user_prompt_at_ms, Some(started));
    }

    #[test]
    fn summary_populates_latest_fyi_from_conversation_updates() {
        let mut reducer = SessionReducer::new(SessionMetadata {
            session_key: "local:fyi-test".to_string(),
            host_id: "local".to_string(),
            remote_host_label: None,
            session_id: "fyi-test".to_string(),
            project_path: "/tmp/proj".to_string(),
            project_name: "proj".to_string(),
            started_at: None,
            last_active_at_ms: None,
            last_user_prompt_at_ms: None,
            harness_type: None,
            lifecycle: SessionLifecycleState::Live,
        });
        assert_eq!(reducer.summary().latest_fyi, None);

        let mut state: pt_wire::SessionStateSnapshot = serde_json::from_value(serde_json::json!({
            "session_id": "fyi-test",
            "active_facet": "default",
            "conversation_updates": [
                { "text": "First status", "emitted_at": "2026-12-19T20:00:00Z" },
                { "text": "  Current FYI status  ", "emitted_at": "2026-12-19T20:01:00Z" },
                { "text": "   ", "emitted_at": "2026-12-19T20:02:00Z" }
            ]
        }))
        .expect("parses minimal SessionStateSnapshot");
        state.session_title = "FYI test".to_string();
        reducer.state = Some(state);
        assert_eq!(
            reducer.summary().latest_fyi.as_deref(),
            Some("Current FYI status")
        );

        let tool_ev = ToolCallDaemonEvent {
            call_id: "call-fyi-1".to_string(),
            name: "conversation_update".to_string(),
            input: Some(serde_json::json!({ "text": "Live streaming FYI update" })),
            prompt_id: "p1".to_string(),
            raw_history_index: None,
            subagent_handle: None,
            unknown_fields: BTreeMap::new(),
        };
        reducer.apply_tool_call_event(&tool_ev, 1_765_709_600_000);
        assert_eq!(
            reducer.summary().latest_fyi.as_deref(),
            Some("Live streaming FYI update")
        );
    }

    #[test]
    fn user_message_preserves_attachment_metadata() {
        let items = vec![
            make_user_history_item(
                0,
                "prompt-with-images",
                "Look at these screenshots",
                vec![
                    PublicAttachmentV1 {
                        media_type: "image/png".to_string(),
                        byte_length: 4096,
                        text_fallback: None,
                        availability: "available".to_string(),
                        artifact_id: Some("att-png-1".to_string()),
                        unknown_fields: BTreeMap::new(),
                    },
                    PublicAttachmentV1 {
                        media_type: "image/webp".to_string(),
                        byte_length: 2048,
                        text_fallback: Some("diagram.webp".to_string()),
                        availability: "unavailable".to_string(),
                        artifact_id: None,
                        unknown_fields: BTreeMap::new(),
                    },
                ],
            ),
            make_user_history_item(1, "prompt-text-only", "No images here", Vec::new()),
        ];

        let mut reducer = SessionReducer::new(SessionMetadata::local("sess-1", "/tmp/project"));
        for item in &items {
            reducer.apply_history_item(item, false, false);
        }

        let snapshot = reducer.snapshot();
        let turns: Vec<&TranscriptTurn> = snapshot
            .transcript
            .iter()
            .filter_map(|item| match item {
                TranscriptItem::Turn(turn) => Some(turn),
                _ => None,
            })
            .collect();
        assert_eq!(turns.len(), 2);

        let with_images = turns[0].user_prompt.as_ref().expect("user_prompt present");
        assert_eq!(with_images.text, "Look at these screenshots");
        assert_eq!(with_images.images_count, Some(2));
        assert_eq!(
            with_images.attachments,
            vec![
                UserPromptAttachment {
                    attachment_id: Some("att-png-1".to_string()),
                    media_type: "image/png".to_string(),
                    byte_length: Some(4096),
                    availability: Some("available".to_string()),
                    text_fallback: None,
                },
                UserPromptAttachment {
                    attachment_id: None,
                    media_type: "image/webp".to_string(),
                    byte_length: Some(2048),
                    availability: Some("unavailable".to_string()),
                    text_fallback: Some("diagram.webp".to_string()),
                },
            ]
        );

        let text_only = turns[1].user_prompt.as_ref().expect("user_prompt present");
        assert_eq!(text_only.images_count, None);
        assert!(text_only.attachments.is_empty());

        // Subagent projection decodes raw 0.10.6 Message objects and attaches image_reference entries.
        let raw_items = vec![
            serde_json::json!({
                "type": "image_reference",
                "prompt_id": "p-sub-img",
                "emitted_at": "2026-12-20T21:00:00Z",
                "path": "shot.png",
                "media_type": "image/png",
                "data": "iVBORw0KGgo=",
                "file_size_bytes": 4096
            }),
            serde_json::json!({
                "type": "user",
                "prompt_id": "p-sub-img",
                "emitted_at": "2026-12-20T21:00:00Z",
                "content": "Look at this screenshot"
            }),
        ];
        let subagent = project_subagent_history("sub-1", &raw_items);
        let sub_turn = match &subagent.items[0] {
            TranscriptItem::Turn(turn) => turn,
            other => panic!("expected turn, got {other:?}"),
        };
        assert_eq!(
            sub_turn.user_prompt.as_ref().map(|p| &p.attachments),
            Some(&vec![UserPromptAttachment {
                attachment_id: None,
                media_type: "image/png".to_string(),
                byte_length: Some(4096),
                availability: Some("inline".to_string()),
                text_fallback: Some("shot.png".to_string()),
            }])
        );
    }

    mod compaction_tests {
        use super::*;
        use pt_bridge::CompactionPhase as Phase;
        use serde_json::{json, Value};

        fn send(r: &mut SessionReducer, value: Value) {
            send_daemon(r, serde_json::from_value(value).unwrap());
        }

        fn status(r: &SessionReducer) -> &pt_bridge::CompactionStatus {
            assert_eq!(r.snapshot().transcript.len(), 1);
            r.markers
                .values()
                .next()
                .unwrap()
                .compaction
                .as_ref()
                .unwrap()
        }

        #[test]
        fn completion_merges_history_in_either_order_and_survives_refresh() {
            for history_first in [true, false] {
                let mut r = test_reducer();
                send(&mut r, json!({"type":"compaction_queued"}));
                assert_eq!(status(&r).phase, Phase::Queued);
                send(
                    &mut r,
                    json!({"type":"compaction_started","compaction_id":"a","reason":"manual"}),
                );
                let start = status(&r).started_at_ms.unwrap();
                send(
                    &mut r,
                    json!({"type":"compaction_retry","compaction_id":"a","attempt":2,"max_attempts":3,"reason":{"type":"provider_error","detail":"timeout"}}),
                );
                assert_eq!(status(&r).started_at_ms, Some(start));
                assert!(matches!(
                    status(&r).phase,
                    Phase::Retrying {
                        attempt: 2,
                        max_attempts: 3,
                        ..
                    }
                ));
                let mut item = make_user_history_item(0, "p", "", vec![]);
                item.body = serde_json::from_value(json!({
                    "type": "compaction", "compaction_id": "a",
                    "summary": {"text": "Kept decisions", "truncated": false}
                })).unwrap();
                if history_first {
                    r.apply_history_item(&item, true, false);
                }
                let mut done = envelope(serde_json::from_value(json!({
                    "type": "compaction_complete", "compaction_id": "a",
                    "preserved_files_count": 3, "todos_count": 2, "summary_length": 14
                })).unwrap());
                done.emitted_at = "2026-12-20T21:00:14Z".into();
                r.apply_daemon_event(&done, &[]);
                assert!(r.take_state_refresh_request());
                assert_eq!(
                    r.take_resync_request().unwrap().1,
                    SnapshotReplaceReason::Compaction
                );
                if !history_first {
                    r.apply_history_item(&item, true, false);
                }
                assert_eq!(status(&r).elapsed_ms, Some(14000));
                let mut baseline = make_idle_baseline(0, Value::Null);
                baseline.history_items.push(item);
                r.replace_baseline(baseline, SnapshotReplaceReason::Compaction);
                assert!(matches!(
                    status(&r).phase,
                    Phase::Completed {
                        preserved_files_count: Some(3),
                        todos_count: Some(2),
                        ..
                    }
                ));
                assert_eq!(
                    r.markers["compaction-a"].detail.as_ref().unwrap()["summary"],
                    "Kept decisions"
                );
            }
        }

        #[test]
        fn anonymous_summary_rejoins_live_marker_across_baselines() {
            for incremental in [true, false] {
                let mut r = test_reducer();
                let mut initial = make_idle_baseline(0, Value::Null);
                initial.state.value.context_usage = serde_json::from_value(json!({
                    "used_tokens": 70, "fixed_overhead_tokens": 8, "limit_tokens": 100
                })).unwrap();
                r.replace_baseline(initial, SnapshotReplaceReason::Initial);
                send(&mut r, json!({"type":"compaction_started","compaction_id":"a","reason":"manual"}));
                let mut item = make_user_history_item(0, "p", "", vec![]);
                item.body = serde_json::from_value(json!({
                    "type": "compaction", "summary": {"text": "Decisions", "truncated": false}
                })).unwrap();
                if incremental {
                    r.apply_history_item(&item, true, false);
                    assert_eq!(status(&r).compaction_id.as_deref(), Some("a"));
                }
                send(&mut r, json!({
                    "type": "compaction_complete", "compaction_id": "a",
                    "preserved_files_count": 1, "todos_count": 2, "summary_length": 9
                }));
                for reason in [SnapshotReplaceReason::Compaction, SnapshotReplaceReason::Resync] {
                    let mut baseline = make_idle_baseline(0, Value::Null);
                    baseline.state.value.context_usage = serde_json::from_value(json!({
                        "used_tokens": 24, "limit_tokens": 100
                    })).unwrap();
                    baseline.history_items.push(item.clone());
                    r.replace_baseline(baseline, reason);
                    assert_eq!(status(&r).before_pct, Some(78));
                    assert!(matches!(status(&r).phase, Phase::Completed { after_pct: Some(24), .. }));
                    assert_eq!(r.markers["compaction-a"].detail.as_ref().unwrap()["summary"], "Decisions");
                }
            }
        }

        #[test]
        fn hydrate_active_and_queued_then_settle() {
            let mut r = test_reducer();
            let mut baseline = make_idle_baseline(0, Value::Null);
            baseline.state.value.compaction_observation = Some(
                serde_json::from_value(
                    json!({"type":"active","revision":2,"compaction_id":"a","queued_manual":"b"}),
                )
                .unwrap(),
            );
            r.replace_baseline(baseline, SnapshotReplaceReason::Resync);
            assert!(matches!(
                r.markers["compaction-a"].compaction.as_ref().unwrap().phase,
                Phase::Running { .. }
            ));
            assert_eq!(
                r.markers["compaction-b"].compaction.as_ref().unwrap().phase,
                Phase::Queued
            );
            send(
                &mut r,
                json!({"type":"compaction_cancelled","compaction_id":"a","reason":"user_requested"}),
            );
            send(
                &mut r,
                json!({"type":"compaction_discarded","compaction_id":"b","reason":"satisfied_by_automatic"}),
            );
            assert!(matches!(
                r.markers["compaction-a"].compaction.as_ref().unwrap().phase,
                Phase::Cancelled { .. }
            ));
            assert!(
                matches!(&r.markers["compaction-b"].compaction.as_ref().unwrap().phase,Phase::Discarded{reason} if reason.contains("Automatic"))
            );
            let mut state = make_idle_baseline(0, Value::Null).state.value;
            state.compaction_observation = Some(
                serde_json::from_value(json!({"type":"idle","revision":3,"queued_manual":"c"}))
                    .unwrap(),
            );
            r.apply_state_snapshot(state, &[]);
            assert_eq!(
                r.markers["compaction-c"].compaction.as_ref().unwrap().phase,
                Phase::Queued
            );
        }

        #[test]
        fn ignore_scoped_events_and_explain_threshold_failure() {
            let mut r = test_reducer();
            for mut event in [
                json!({"type":"compaction_started","reason":"manual"}),
                json!({"type":"compaction_complete","preserved_files_count":0,"todos_count":0,"summary_length":1}),
                json!({"type":"compaction_retry","attempt":2,"max_attempts":3,"reason":"timeout"}),
                json!({"type":"compaction_cancelled","reason":"user"}),
                json!({"type":"compaction_failed","reason":"timeout"}),
            ] {
                event["subagent_handle"] = json!("child");
                event["compaction_id"] = json!("a");
                send(&mut r, event);
            }
            assert!(r.markers.is_empty());
            assert!(!r.take_state_refresh_request());
            send(
                &mut r,
                json!({"type":"compaction_started","compaction_id":"a","reason":"threshold"}),
            );
            send(
                &mut r,
                json!({"type":"compaction_failed","compaction_id":"a","reason":{"type":"provider_error","detail":"Provider timeout"},"threshold_retry":{"attempt_spent":true}}),
            );
            assert!(
                matches!(&status(&r).phase,Phase::Failed{reason,auto_retry:true} if reason=="Provider timeout")
            );
        }
    }

    fn test_reducer() -> SessionReducer {
        SessionReducer::new(SessionMetadata::local("sess-turn-tracker", "/tmp/project"))
    }

    fn envelope(event: DaemonEvent) -> DaemonEventEnvelope {
        DaemonEventEnvelope {
            seq: None,
            emitted_at: "2026-12-20T21:00:00Z".to_string(),
            session_id: "sess-turn-tracker".to_string(),
            event,
            unknown_fields: BTreeMap::new(),
        }
    }

    fn send_daemon(reducer: &mut SessionReducer, event: DaemonEvent) {
        let _ = reducer.apply_daemon_event(&envelope(event), &[]);
    }

    fn send_turn_started(reducer: &mut SessionReducer, prompt_id: &str) {
        let record: SyncRecordV1 = serde_json::from_value(serde_json::json!({
            "revision": "1",
            "lineage": "main",
            "emitted_at": "2026-12-20T21:00:00Z",
            "record": {
                "type": "turn_started",
                "prompt_id": prompt_id,
                "generation": 1
            }
        }))
        .expect("turn_started record");
        let _ = reducer.apply_sync_record(&record, &[]);
    }

    fn send_history(reducer: &mut SessionReducer, raw_index: u64, prompt_id: &str, body: serde_json::Value) {
        let page: PublicHistoryPageV1 = serde_json::from_value(serde_json::json!({
            "checkpoint_id": "cp",
            "expires_at": "",
            "items": [{
                "raw_index": raw_index,
                "lineage": "main",
                "prompt_id": prompt_id,
                "emitted_at": "2026-12-20T21:00:01Z",
                "attribution": { "provenance": "model", "secret_coverage": "none" },
                "body": body,
            }],
            "total_items": raw_index + 1,
            "truncated": false,
        }))
        .expect("history page");
        let _ = reducer.apply_history_page_incremental(&page, &[]);
    }

    fn text_block(s: &str) -> serde_json::Value {
        serde_json::json!({ "type": "text", "text": { "text": s, "truncated": false } })
    }

    fn tool_use_block(id: &str, name: &str, input: serde_json::Value) -> serde_json::Value {
        serde_json::json!({
            "type": "tool_use",
            "id": id,
            "name": name,
            "input": { "value": input, "truncated": false }
        })
    }

    fn tool_result_history(id: &str, text: &str) -> serde_json::Value {
        serde_json::json!({
            "type": "tool_result",
            "results": [{
                "type": "tool_result",
                "tool_use_id": id,
                "is_error": false,
                "content": [{ "type": "text", "text": { "text": text, "truncated": false } }]
            }]
        })
    }

    fn text_delta(prompt_id: &str, block_index: u32, text: &str) -> DaemonEvent {
        DaemonEvent::ContentBlockDelta(pt_wire::ContentBlockDeltaDaemonEvent {
            block_index,
            delta: BlockDeltaPayload::Text(pt_wire::TextDeltaPayload {
                text: text.to_string(),
                unknown_fields: BTreeMap::new(),
            }),
            prompt_id: prompt_id.to_string(),
            subagent_handle: None,
            unknown_fields: BTreeMap::new(),
        })
    }

    fn block_stop(prompt_id: &str, block_index: u32) -> DaemonEvent {
        DaemonEvent::ContentBlockStop(pt_wire::ContentBlockStopDaemonEvent {
            block_index,
            prompt_id: prompt_id.to_string(),
            subagent_handle: None,
            unknown_fields: BTreeMap::new(),
        })
    }

    fn message_start(prompt_id: &str) -> DaemonEvent {
        DaemonEvent::MessageStart(pt_wire::MessageStartDaemonEvent {
            prompt_id: prompt_id.to_string(),
            subagent_handle: None,
            unknown_fields: BTreeMap::new(),
        })
    }

    fn tool_call_ev(
        prompt_id: &str,
        call_id: &str,
        name: &str,
        input: Option<serde_json::Value>,
        raw_history_index: Option<u64>,
    ) -> DaemonEvent {
        DaemonEvent::ToolCall(ToolCallDaemonEvent {
            call_id: call_id.to_string(),
            input,
            name: name.to_string(),
            prompt_id: prompt_id.to_string(),
            raw_history_index,
            subagent_handle: None,
            unknown_fields: BTreeMap::new(),
        })
    }

    fn tool_result_ev(prompt_id: &str, call_id: &str, content: &str) -> DaemonEvent {
        DaemonEvent::ToolResult(ToolResultDaemonEvent {
            call_id: call_id.to_string(),
            content: Some(content.to_string()),
            content_full: None,
            is_error: Some(false),
            prompt_id: prompt_id.to_string(),
            subagent_handle: None,
            write_target: None,
            unknown_fields: BTreeMap::new(),
        })
    }

    fn turn_outcome_ev(prompt_id: &str, outcome: &str) -> DaemonEvent {
        DaemonEvent::TurnOutcomeV1(pt_wire::TurnOutcomeV1DaemonEvent {
            ended_at: "2026-12-20T21:00:05Z".to_string(),
            outcome: outcome.to_string(),
            prompt_id: prompt_id.to_string(),
            superseded_by: None,
            unknown_fields: BTreeMap::new(),
        })
    }

    fn get_turn(reducer: &SessionReducer, prompt_id: &str) -> TranscriptTurn {
        reducer
            .snapshot()
            .transcript
            .into_iter()
            .find_map(|item| match item {
                TranscriptItem::Turn(t) if t.turn_id == prompt_id => Some(t),
                _ => None,
            })
            .expect("turn present")
    }

    #[test]
    fn turn_tracker_live_before_history_suppresses_anchored_segment_without_duplication() {
        let mut r = test_reducer();
        send_turn_started(&mut r, "p1");
        send_daemon(&mut r, text_delta("p1", 0, "Working"));
        send_daemon(&mut r, text_delta("p1", 0, " on it."));
        send_daemon(&mut r, block_stop("p1", 0));
        send_daemon(
            &mut r,
            tool_call_ev(
                "p1",
                "c1",
                "shell_exec",
                Some(serde_json::json!({ "command": "echo hi" })),
                Some(1),
            ),
        );

        let before = get_turn(&r, "p1");
        assert_eq!(before.pre_answer_prose, vec!["Working on it."]);
        assert_eq!(before.activity_groups.len(), 1);
        assert_eq!(before.activity_groups[0].items.len(), 1);
        assert_eq!(
            before.activity_groups[0].items[0].status,
            ToolInvocationStatus::Running
        );

        send_history(
            &mut r,
            1,
            "p1",
            serde_json::json!({
                "type": "assistant_message",
                "blocks": [
                    text_block("Working on it."),
                    tool_use_block("c1", "shell_exec", serde_json::json!({ "command": "echo hi" }))
                ]
            }),
        );
        send_history(&mut r, 2, "p1", tool_result_history("c1", "hi\n"));

        let after = get_turn(&r, "p1");
        assert_eq!(after.pre_answer_prose, vec!["Working on it."]);
        assert_eq!(after.activity_groups.len(), 1);
        assert_eq!(after.activity_groups[0].items.len(), 1);
        assert_eq!(after.activity_groups[0].items[0].status, ToolInvocationStatus::Ok);
        assert_eq!(
            after.activity_groups[0].items[0].output_text.as_deref(),
            Some("hi\n")
        );
    }

    #[test]
    fn turn_tracker_history_before_live_preserves_tool_result_and_renders_trailing_prose() {
        let mut r = test_reducer();
        send_turn_started(&mut r, "p2");
        send_history(
            &mut r,
            1,
            "p2",
            serde_json::json!({
                "type": "assistant_message",
                "blocks": [
                    text_block("Working on it."),
                    tool_use_block("c1", "shell_exec", serde_json::json!({ "command": "echo hi" }))
                ]
            }),
        );
        send_history(&mut r, 2, "p2", tool_result_history("c1", "hi\n"));

        // Delayed live stream replay for committed step 1 (with sparse input on ToolCall).
        send_daemon(&mut r, message_start("p2"));
        send_daemon(&mut r, text_delta("p2", 0, "Working"));
        assert_eq!(get_turn(&r, "p2").pre_answer_prose, vec!["Working on it."]);
        send_daemon(&mut r, text_delta("p2", 0, " on it."));
        assert_eq!(get_turn(&r, "p2").pre_answer_prose, vec!["Working on it."]);
        send_daemon(&mut r, block_stop("p2", 0));
        send_daemon(&mut r, tool_call_ev("p2", "c1", "shell_exec", None, Some(1)));

        let mid = get_turn(&r, "p2");
        assert_eq!(mid.pre_answer_prose, vec!["Working on it."]);
        assert_eq!(mid.activity_groups.len(), 1);
        assert_eq!(mid.activity_groups[0].label, "echo hi");
        assert_eq!(mid.activity_groups[0].items[0].status, ToolInvocationStatus::Ok);
        assert_eq!(
            mid.activity_groups[0].items[0].output_text.as_deref(),
            Some("hi\n")
        );

        // Trailing live prose after the anchored tool batch must render and promote on outcome.
        send_daemon(&mut r, text_delta("p2", 1, "Done."));
        send_daemon(&mut r, block_stop("p2", 1));
        assert_eq!(
            get_turn(&r, "p2").pre_answer_prose,
            vec!["Working on it.", "Done."]
        );

        send_daemon(&mut r, turn_outcome_ev("p2", "completed"));
        let done = get_turn(&r, "p2");
        assert_eq!(done.pre_answer_prose, vec!["Working on it."]);
        assert_eq!(done.final_answer_markdown.as_deref(), Some("Done."));
    }

    #[test]
    fn turn_tracker_history_between_live_text_chunks_never_duplicates_suffix() {
        let mut r = test_reducer();
        send_turn_started(&mut r, "p3");
        send_daemon(&mut r, text_delta("p3", 0, "Working"));
        assert_eq!(get_turn(&r, "p3").pre_answer_prose, vec!["Working"]);

        // History commits full AssistantMessage before the second live chunk arrives.
        send_history(
            &mut r,
            1,
            "p3",
            serde_json::json!({
                "type": "assistant_message",
                "blocks": [
                    text_block("Working on it."),
                    tool_use_block("c1", "file_read", serde_json::json!({ "path": "a.rs" }))
                ]
            }),
        );
        assert_eq!(get_turn(&r, "p3").pre_answer_prose, vec!["Working on it."]);

        // Second live chunk arrives after history commit — must NOT emit " on it." as a second slot.
        send_daemon(&mut r, text_delta("p3", 0, " on it."));
        send_daemon(&mut r, block_stop("p3", 0));
        assert_eq!(get_turn(&r, "p3").pre_answer_prose, vec!["Working on it."]);

        send_daemon(
            &mut r,
            tool_call_ev(
                "p3",
                "c1",
                "file_read",
                Some(serde_json::json!({ "path": "a.rs" })),
                Some(1),
            ),
        );
        send_daemon(&mut r, text_delta("p3", 0, "All set."));
        assert_eq!(
            get_turn(&r, "p3").pre_answer_prose,
            vec!["Working on it.", "All set."]
        );
    }

    #[test]
    fn turn_tracker_preserves_repeated_identical_prose_across_separate_tool_steps() {
        let mut r = test_reducer();
        send_turn_started(&mut r, "p4");

        // Step 1: "Checking now." + tool 1
        send_daemon(&mut r, text_delta("p4", 0, "Checking now."));
        send_daemon(
            &mut r,
            tool_call_ev(
                "p4",
                "c1",
                "file_read",
                Some(serde_json::json!({ "path": "a.rs" })),
                Some(1),
            ),
        );
        send_history(
            &mut r,
            1,
            "p4",
            serde_json::json!({
                "type": "assistant_message",
                "blocks": [
                    text_block("Checking now."),
                    tool_use_block("c1", "file_read", serde_json::json!({ "path": "a.rs" }))
                ]
            }),
        );
        send_history(&mut r, 2, "p4", tool_result_history("c1", "a"));

        // Step 2: identical prose "Checking now." + tool 2
        send_daemon(&mut r, text_delta("p4", 0, "Checking now."));
        send_daemon(
            &mut r,
            tool_call_ev(
                "p4",
                "c2",
                "file_read",
                Some(serde_json::json!({ "path": "b.rs" })),
                Some(3),
            ),
        );
        let live_step2 = get_turn(&r, "p4");
        assert_eq!(
            live_step2.pre_answer_prose,
            vec!["Checking now.", "Checking now."]
        );
        assert_eq!(live_step2.activity_groups.len(), 2);

        send_history(
            &mut r,
            3,
            "p4",
            serde_json::json!({
                "type": "assistant_message",
                "blocks": [
                    text_block("Checking now."),
                    tool_use_block("c2", "file_read", serde_json::json!({ "path": "b.rs" }))
                ]
            }),
        );
        let committed_step2 = get_turn(&r, "p4");
        assert_eq!(
            committed_step2.pre_answer_prose,
            vec!["Checking now.", "Checking now."]
        );
        assert_eq!(committed_step2.activity_groups.len(), 2);
    }

    #[test]
    fn turn_tracker_retry_wait_clears_abandoned_open_tail_without_touching_committed_steps() {
        let mut r = test_reducer();
        send_turn_started(&mut r, "p5");
        send_history(
            &mut r,
            1,
            "p5",
            serde_json::json!({
                "type": "assistant_message",
                "blocks": [
                    text_block("Committed step."),
                    tool_use_block("c1", "file_read", serde_json::json!({ "path": "a.rs" }))
                ]
            }),
        );
        send_daemon(
            &mut r,
            tool_call_ev(
                "p5",
                "c1",
                "file_read",
                Some(serde_json::json!({ "path": "a.rs" })),
                Some(1),
            ),
        );
        send_daemon(&mut r, text_delta("p5", 0, "Abandoned partial answer"));
        assert_eq!(
            get_turn(&r, "p5").pre_answer_prose,
            vec!["Committed step.", "Abandoned partial answer"]
        );

        send_daemon(
            &mut r,
            DaemonEvent::RetryWait(pt_wire::RetryWaitDaemonEvent {
                attempt: 1,
                delay_ms: 500,
                error_summary: "rate limit".to_string(),
                error_type: "rate_limit".to_string(),
                max_retries: 3,
                prompt_id: "p5".to_string(),
                subagent_handle: None,
                unknown_fields: BTreeMap::new(),
            }),
        );
        assert_eq!(get_turn(&r, "p5").pre_answer_prose, vec!["Committed step."]);

        // Retry succeeds with fresh prose.
        send_daemon(&mut r, text_delta("p5", 0, "Clean retry answer."));
        assert_eq!(
            get_turn(&r, "p5").pre_answer_prose,
            vec!["Committed step.", "Clean retry answer."]
        );
    }

    #[test]
    fn turn_tracker_stream_discontinuity_and_disconnect_drop_tail_and_set_floor() {
        let mut r = test_reducer();
        send_turn_started(&mut r, "p6");
        send_daemon(&mut r, text_delta("p6", 0, "Step 1."));
        send_daemon(
            &mut r,
            tool_call_ev(
                "p6",
                "c1",
                "file_read",
                Some(serde_json::json!({ "path": "a.rs" })),
                Some(1),
            ),
        );
        // Anchored segment 0 is uncommitted so far; open tail begins streaming.
        send_daemon(&mut r, text_delta("p6", 0, "Truncated tail"));
        assert_eq!(
            get_turn(&r, "p6").pre_answer_prose,
            vec!["Step 1.", "Truncated tail"]
        );

        send_daemon(
            &mut r,
            DaemonEvent::StreamDiscontinuity(pt_wire::StreamDiscontinuityDaemonEvent {
                missed: 4,
                subagent_handle: None,
                unknown_fields: BTreeMap::new(),
            }),
        );
        // Open tail is dropped; anchored segment 0 stays intact.
        let after_disc = get_turn(&r, "p6");
        assert_eq!(after_disc.pre_answer_prose, vec!["Step 1."]);
        assert_eq!(after_disc.activity_groups.len(), 1);

        // Commit step 1 and step 2, then simulate daemon disconnect and later step 3 prose.
        send_history(
            &mut r,
            1,
            "p6",
            serde_json::json!({
                "type": "assistant_message",
                "blocks": [
                    text_block("Step 1."),
                    tool_use_block("c1", "file_read", serde_json::json!({ "path": "a.rs" }))
                ]
            }),
        );
        send_history(
            &mut r,
            2,
            "p6",
            serde_json::json!({
                "type": "assistant_message",
                "blocks": [text_block("Step 2.")]
            }),
        );
        send_daemon(&mut r, text_delta("p6", 0, "Stale partial"));
        let _ = r.on_daemon_disconnected();
        assert_eq!(
            get_turn(&r, "p6").pre_answer_prose,
            vec!["Step 1.", "Step 2."]
        );

        // Post-reconnect live prose for step 3 renders above floor=2 and deduplicates on commit 3.
        send_daemon(&mut r, text_delta("p6", 0, "Step 3."));
        assert_eq!(
            get_turn(&r, "p6").pre_answer_prose,
            vec!["Step 1.", "Step 2.", "Step 3."]
        );
        send_history(
            &mut r,
            3,
            "p6",
            serde_json::json!({
                "type": "assistant_message",
                "blocks": [text_block("Step 3.")]
            }),
        );
        assert_eq!(
            get_turn(&r, "p6").pre_answer_prose,
            vec!["Step 1.", "Step 2.", "Step 3."]
        );
    }

    #[test]
    fn turn_tracker_tool_call_without_raw_history_index_anchors_via_call_id() {
        let mut r = test_reducer();
        send_turn_started(&mut r, "p7");
        send_daemon(&mut r, text_delta("p7", 0, "Inspecting."));
        send_daemon(
            &mut r,
            tool_call_ev(
                "p7",
                "c-no-idx",
                "file_read",
                Some(serde_json::json!({ "path": "lib.rs" })),
                None,
            ),
        );
        send_daemon(&mut r, tool_result_ev("p7", "c-no-idx", "fn main() {}"));
        send_daemon(&mut r, text_delta("p7", 0, "Finished."));

        let before = get_turn(&r, "p7");
        assert_eq!(before.pre_answer_prose, vec!["Inspecting.", "Finished."]);
        assert_eq!(before.activity_groups.len(), 1);
        assert_eq!(before.activity_groups[0].items.len(), 1);

        // History commits step 1 with the matching call_id: segment 0 anchors dynamically to 1
        // and suppresses itself, while trailing "Finished." stays visible with tail_floor = 1.
        send_history(
            &mut r,
            1,
            "p7",
            serde_json::json!({
                "type": "assistant_message",
                "blocks": [
                    text_block("Inspecting."),
                    tool_use_block("c-no-idx", "file_read", serde_json::json!({ "path": "lib.rs" }))
                ]
            }),
        );
        let after_commit1 = get_turn(&r, "p7");
        assert_eq!(
            after_commit1.pre_answer_prose,
            vec!["Inspecting.", "Finished."]
        );
        assert_eq!(after_commit1.activity_groups.len(), 1);
        assert_eq!(after_commit1.activity_groups[0].items.len(), 1);

        // When step 2 commits, trailing "Finished." is superseded without duplication.
        send_history(
            &mut r,
            2,
            "p7",
            serde_json::json!({
                "type": "assistant_message",
                "blocks": [text_block("Finished.")]
            }),
        );
        send_daemon(&mut r, turn_outcome_ev("p7", "completed"));
        let final_turn = get_turn(&r, "p7");
        assert_eq!(final_turn.pre_answer_prose, vec!["Inspecting."]);
        assert_eq!(final_turn.final_answer_markdown.as_deref(), Some("Finished."));
    }

    fn thinking_delta(prompt_id: &str, block_index: u32, text: &str) -> DaemonEvent {
        DaemonEvent::ContentBlockDelta(pt_wire::ContentBlockDeltaDaemonEvent {
            block_index,
            delta: BlockDeltaPayload::Thinking(pt_wire::TextDeltaPayload {
                text: text.to_string(),
                unknown_fields: BTreeMap::new(),
            }),
            prompt_id: prompt_id.to_string(),
            subagent_handle: None,
            unknown_fields: BTreeMap::new(),
        })
    }

    fn make_baseline(
        prompt_id: &str,
        history_items: Vec<PublicHistoryItemV1>,
        active_blocks: Vec<PublicBlockV1>,
    ) -> BaselineInput {
        let sync: SessionSyncSnapshotV1 = serde_json::from_value(serde_json::json!({
            "version": 1,
            "daemon_epoch": "ep-1",
            "cursor": "10",
            "catalog_revision": "1",
            "actions": {
                "can_submit_prompt": true,
                "can_cancel_turn": true,
                "can_queue_input": true,
                "can_dequeue_newest": false,
                "can_switch_selection": true,
                "can_compact": true
            },
            "turn": {
                "generation": 1,
                "phase": "streaming",
                "prompt_id": prompt_id,
                "cancel_requested": false
            },
            "active_blocks": active_blocks,
            "queue": { "revision": "0", "items": [] },
            "interrogatives": [],
            "selections": { "facet": "default", "model": "test-model" },
            "context": {},
            "notification_count": 0,
            "history": {
                "checkpoint_id": "cp-1",
                "lineage": "main",
                "total_items": history_items.len(),
                "expires_at": "2099-01-01T00:00:00Z"
            }
        }))
        .expect("sync snapshot");
        let state: SessionStateSnapshot = serde_json::from_value(serde_json::json!({
            "session_id": "sess-turn-tracker",
            "active_facet": "default",
            "session_title": "Test"
        }))
        .expect("state snapshot");
        let daemon_state: DaemonCatalogV1 = serde_json::from_value(serde_json::json!({
            "version": 1,
            "daemon_epoch": "ep-1",
            "catalog_revision": "1"
        }))
        .expect("catalog snapshot");
        let post_history_sync = Some(sync.clone());
        BaselineInput {
            sync: Fetched {
                value: sync,
                diagnostics: Vec::new(),
            },
            post_history_sync,
            state: Fetched {
                value: state,
                diagnostics: Vec::new(),
            },
            daemon_state: Fetched {
                value: daemon_state,
                diagnostics: Vec::new(),
            },
            history_items,
            history_diagnostics: Vec::new(),
            history_truncation: None,
            projected_tool_meta: HashMap::new(),
            jobs: Vec::new(),
            jobs_diagnostics: Vec::new(),
            permission_monitor: None,
            notification_autodrain: None,
            monitor_seq_before: 0,
            autodrain_seq_before: 0,
        }
    }

    #[test]
    fn turn_tracker_out_of_order_committed_step_preserves_chronological_order_and_final_answer() {
        let mut r = test_reducer();
        send_turn_started(&mut r, "p-ooo");

        // Live segment anchored at raw_index = 1 arrives before history commits raw_index = 1.
        send_daemon(&mut r, text_delta("p-ooo", 0, "Inspecting."));
        send_daemon(
            &mut r,
            tool_call_ev(
                "p-ooo",
                "c1",
                "file_read",
                Some(serde_json::json!({ "path": "a.rs" })),
                Some(1),
            ),
        );
        let step1_live = get_turn(&r, "p-ooo");
        assert_eq!(step1_live.pre_answer_prose, vec!["Inspecting."]);
        assert_eq!(
            step1_live.content_order,
            Some(vec![
                TurnContentOrderItem::Prose { prose_index: 0 },
                TurnContentOrderItem::ActivityGroup {
                    group_id: "grp-p-ooo-0".to_string()
                },
            ])
        );

        // Committed step 3 arrives before committed step 1.
        send_history(
            &mut r,
            3,
            "p-ooo",
            serde_json::json!({
                "type": "assistant_message",
                "blocks": [text_block("Done.")]
            }),
        );
        let mid = get_turn(&r, "p-ooo");
        assert_eq!(mid.pre_answer_prose, vec!["Inspecting.", "Done."]);
        assert_eq!(
            mid.content_order,
            Some(vec![
                TurnContentOrderItem::Prose { prose_index: 0 },
                TurnContentOrderItem::ActivityGroup {
                    group_id: "grp-p-ooo-0".to_string()
                },
                TurnContentOrderItem::Prose { prose_index: 1 },
            ])
        );

        // Completing the turn promotes step 3 ("Done.") to final_answer_markdown.
        send_daemon(&mut r, turn_outcome_ev("p-ooo", "completed"));
        let done = get_turn(&r, "p-ooo");
        assert_eq!(done.pre_answer_prose, vec!["Inspecting."]);
        assert_eq!(done.final_answer_markdown.as_deref(), Some("Done."));
        assert_eq!(
            done.content_order,
            Some(vec![
                TurnContentOrderItem::Prose { prose_index: 0 },
                TurnContentOrderItem::ActivityGroup {
                    group_id: "grp-p-ooo-0".to_string()
                },
            ])
        );

        // Late committed step 1 suppresses anchored live segment 1 without changing output.
        send_history(
            &mut r,
            1,
            "p-ooo",
            serde_json::json!({
                "type": "assistant_message",
                "blocks": [
                    text_block("Inspecting."),
                    tool_use_block("c1", "file_read", serde_json::json!({ "path": "a.rs" }))
                ]
            }),
        );
        let settled = get_turn(&r, "p-ooo");
        assert_eq!(settled.pre_answer_prose, vec!["Inspecting."]);
        assert_eq!(settled.final_answer_markdown.as_deref(), Some("Done."));
        assert_eq!(settled.content_order, done.content_order);
    }

    #[test]
    fn turn_tracker_explicit_floor_from_baseline_is_not_bumped_by_late_deltas() {
        let mut r = test_reducer();
        let hist_item: PublicHistoryItemV1 = serde_json::from_value(serde_json::json!({
            "raw_index": 1,
            "lineage": "main",
            "prompt_id": "p-floor",
            "emitted_at": "2026-12-20T21:00:01Z",
            "attribution": { "provenance": "model", "secret_coverage": "none" },
            "body": {
                "type": "assistant_message",
                "blocks": [
                    text_block("Step 1."),
                    tool_use_block("c1", "file_read", serde_json::json!({ "path": "a.rs" }))
                ]
            }
        }))
        .expect("history item");

        // Baseline establishes floor = After(Some(1)) with NO active_blocks.
        let _ = r.replace_baseline(
            make_baseline("p-floor", vec![hist_item], Vec::new()),
            SnapshotReplaceReason::Initial,
        );
        let after_base = get_turn(&r, "p-floor");
        assert_eq!(after_base.pre_answer_prose, vec!["Step 1."]);
        assert_eq!(after_base.content_order.as_ref().map(Vec::len), Some(2));

        // History commits step 2 before delayed live deltas for step 2 arrive.
        send_history(
            &mut r,
            2,
            "p-floor",
            serde_json::json!({
                "type": "assistant_message",
                "blocks": [text_block("Done.")]
            }),
        );
        let after_commit = get_turn(&r, "p-floor");
        assert_eq!(after_commit.pre_answer_prose, vec!["Step 1.", "Done."]);
        assert_eq!(after_commit.content_order.as_ref().map(Vec::len), Some(3));

        // Delayed live deltas for step 2 must NOT bump floor to 2 or duplicate "Done.".
        send_daemon(&mut r, text_delta("p-floor", 0, "Done."));
        send_daemon(&mut r, block_stop("p-floor", 0));
        let after_late = get_turn(&r, "p-floor");
        assert_eq!(after_late.pre_answer_prose, vec!["Step 1.", "Done."]);
        assert_eq!(after_late.content_order.as_ref().map(Vec::len), Some(3));
    }

    #[test]
    fn turn_tracker_monotonic_tool_enrichment_and_history_preserves_live_thinking() {
        let mut r = test_reducer();
        send_turn_started(&mut r, "p-mono");

        // Start live tool call to establish tool_started_ms, then commit richer history.
        send_daemon(
            &mut r,
            tool_call_ev(
                "p-mono",
                "c1",
                "shell_exec",
                Some(serde_json::json!({ "cwd": "/live" })),
                Some(1),
            ),
        );
        send_history(
            &mut r,
            1,
            "p-mono",
            serde_json::json!({
                "type": "assistant_message",
                "blocks": [tool_use_block(
                    "c1",
                    "shell_exec",
                    serde_json::json!({ "command": "cargo test", "cwd": "/repo" })
                )]
            }),
        );
        send_history(
            &mut r,
            2,
            "p-mono",
            serde_json::json!({
                "type": "tool_result",
                "results": [{
                    "type": "tool_result",
                    "tool_use_id": "c1",
                    "is_error": true,
                    "content": [{ "type": "text", "text": { "text": "failed: 1 error", "truncated": false } }]
                }]
            }),
        );

        let committed_turn = get_turn(&r, "p-mono");
        let first_duration = committed_turn.activity_groups[0].items[0].duration_ms;
        assert!(first_duration.is_some());
        assert_eq!(committed_turn.activity_groups[0].label, "cargo test");
        assert_eq!(
            committed_turn.activity_groups[0].items[0].status,
            ToolInvocationStatus::Error
        );
        assert_eq!(
            committed_turn.activity_groups[0].items[0]
                .output_text
                .as_deref(),
            Some("failed: 1 error")
        );

        // Delayed partial live ToolCall must preserve committed keys and merge complementary keys.
        send_daemon(
            &mut r,
            tool_call_ev(
                "p-mono",
                "c1",
                "shell_exec",
                Some(serde_json::json!({ "cwd": "/stale", "extra": true })),
                Some(1),
            ),
        );
        // Delayed live ToolResult with empty output and omitted is_error must NOT erase output,
        // downgrade Error -> Ok, or overwrite duration_ms.
        send_daemon(
            &mut r,
            DaemonEvent::ToolResult(ToolResultDaemonEvent {
                call_id: "c1".to_string(),
                content: Some(String::new()),
                content_full: None,
                is_error: None,
                prompt_id: "p-mono".to_string(),
                subagent_handle: None,
                write_target: None,
                unknown_fields: BTreeMap::new(),
            }),
        );

        let after_sparse = get_turn(&r, "p-mono");
        let item = &after_sparse.activity_groups[0].items[0];
        assert_eq!(after_sparse.activity_groups[0].label, "cargo test");
        assert_eq!(
            item.input_json,
            serde_json::json!({ "command": "cargo test", "cwd": "/repo", "extra": true })
        );
        assert_eq!(item.status, ToolInvocationStatus::Error);
        assert_eq!(item.output_text.as_deref(), Some("failed: 1 error"));
        assert_eq!(item.duration_ms, first_duration);

        // Live thinking streaming for a newer step must NOT be clobbered by delayed history items.
        send_daemon(&mut r, thinking_delta("p-mono", 0, "Analyzing failure..."));
        assert!(get_turn(&r, "p-mono")
            .activity_groups
            .iter()
            .any(|g| g.label == "Thinking"));
        send_history(
            &mut r,
            3,
            "p-mono",
            serde_json::json!({
                "type": "assistant_message",
                "blocks": [
                    { "type": "thinking", "text": { "text": "Old thinking", "truncated": false } },
                    text_block("Earlier note.")
                ]
            }),
        );
        let with_thinking = get_turn(&r, "p-mono");
        let thinking_group = with_thinking
            .activity_groups
            .iter()
            .find(|g| g.label == "Thinking")
            .expect("live thinking preserved across incremental history");
        assert_eq!(
            thinking_group.items[0].output_text.as_deref(),
            Some("Analyzing failure...")
        );
    }

    #[test]
    fn turn_tracker_retry_wait_seals_tool_segment_and_is_noop_after_completion() {
        let mut r = test_reducer();
        send_turn_started(&mut r, "p-retry");

        send_daemon(
            &mut r,
            tool_call_ev(
                "p-retry",
                "c1",
                "file_read",
                Some(serde_json::json!({ "path": "a.rs" })),
                None,
            ),
        );
        // RetryWait seals the retained unindexed tool segment so a later unindexed call cannot merge into it.
        send_daemon(
            &mut r,
            DaemonEvent::RetryWait(pt_wire::RetryWaitDaemonEvent {
                attempt: 1,
                delay_ms: 200,
                error_summary: "transient".to_string(),
                error_type: "transient".to_string(),
                max_retries: 3,
                prompt_id: "p-retry".to_string(),
                subagent_handle: None,
                unknown_fields: BTreeMap::new(),
            }),
        );
        send_daemon(
            &mut r,
            tool_call_ev(
                "p-retry",
                "c2",
                "file_read",
                Some(serde_json::json!({ "path": "b.rs" })),
                None,
            ),
        );

        // Commit only c1: c2 must remain visible (no premature suppression) and c1 must not duplicate.
        send_history(
            &mut r,
            1,
            "p-retry",
            serde_json::json!({
                "type": "assistant_message",
                "blocks": [tool_use_block("c1", "file_read", serde_json::json!({ "path": "a.rs" }))]
            }),
        );
        let partial = get_turn(&r, "p-retry");
        assert_eq!(partial.activity_groups.len(), 1);
        let ids: Vec<&str> = partial.activity_groups[0]
            .items
            .iter()
            .map(|i| i.tool_use_id.as_str())
            .collect();
        assert_eq!(ids, vec!["c1", "c2"]);

        // Complete with uncommitted trailing prose, then send late RetryWait -> must be a no-op.
        send_daemon(&mut r, text_delta("p-retry", 0, "Final."));
        send_daemon(&mut r, turn_outcome_ev("p-retry", "completed"));
        assert_eq!(
            get_turn(&r, "p-retry").final_answer_markdown.as_deref(),
            Some("Final.")
        );
        send_daemon(
            &mut r,
            DaemonEvent::RetryWait(pt_wire::RetryWaitDaemonEvent {
                attempt: 2,
                delay_ms: 400,
                error_summary: "late".to_string(),
                error_type: "late".to_string(),
                max_retries: 3,
                prompt_id: "p-retry".to_string(),
                subagent_handle: None,
                unknown_fields: BTreeMap::new(),
            }),
        );
        assert_eq!(
            get_turn(&r, "p-retry").final_answer_markdown.as_deref(),
            Some("Final.")
        );
    }

    #[test]
    fn turn_tracker_baseline_active_blocks_continue_text_and_thinking_seamlessly() {
        // Case A: thinking continuation from sync.active_blocks
        let mut r_think = test_reducer();
        let active_thinking_block: PublicBlockV1 = serde_json::from_value(serde_json::json!({
            "type": "thinking",
            "text": { "text": "Plan", "truncated": false }
        }))
        .expect("thinking block");
        let _ = r_think.replace_baseline(
            make_baseline("p-cont-think", Vec::new(), vec![active_thinking_block]),
            SnapshotReplaceReason::Initial,
        );
        send_daemon(&mut r_think, thinking_delta("p-cont-think", 0, "ning."));
        let turn_think = get_turn(&r_think, "p-cont-think");
        assert_eq!(turn_think.activity_groups.len(), 1);
        assert_eq!(turn_think.activity_groups[0].label, "Thinking");
        assert_eq!(
            turn_think.activity_groups[0].items[0]
                .output_text
                .as_deref(),
            Some("Planning.")
        );

        // Case B: text continuation from sync.active_blocks
        let mut r_text = test_reducer();
        let active_text_block: PublicBlockV1 =
            serde_json::from_value(text_block("Hel")).expect("text block");
        let _ = r_text.replace_baseline(
            make_baseline("p-cont-text", Vec::new(), vec![active_text_block]),
            SnapshotReplaceReason::Initial,
        );
        send_daemon(&mut r_text, text_delta("p-cont-text", 0, "lo"));
        let turn_text = get_turn(&r_text, "p-cont-text");
        assert_eq!(turn_text.pre_answer_prose, vec!["Hello"]);
        assert_eq!(
            turn_text.content_order,
            Some(vec![TurnContentOrderItem::Prose { prose_index: 0 }])
        );
    }

    #[test]
    fn turn_tracker_unindexed_segment_before_later_indexed_segment_preserves_order() {
        let mut r = test_reducer();
        send_turn_started(&mut r, "p-unidx-order");

        send_daemon(&mut r, text_delta("p-unidx-order", 0, "First"));
        send_daemon(
            &mut r,
            tool_call_ev(
                "p-unidx-order",
                "c1",
                "file_read",
                Some(serde_json::json!({ "path": "a.rs" })),
                None,
            ),
        );
        send_daemon(&mut r, text_delta("p-unidx-order", 0, "Second"));
        send_daemon(
            &mut r,
            tool_call_ev(
                "p-unidx-order",
                "c2",
                "file_read",
                Some(serde_json::json!({ "path": "b.rs" })),
                Some(3),
            ),
        );

        let turn = get_turn(&r, "p-unidx-order");
        assert_eq!(turn.pre_answer_prose, vec!["First", "Second"]);
        assert_eq!(turn.activity_groups.len(), 2);
        assert_eq!(turn.activity_groups[0].items[0].tool_use_id, "c1");
        assert_eq!(turn.activity_groups[1].items[0].tool_use_id, "c2");
        assert_eq!(
            turn.content_order,
            Some(vec![
                TurnContentOrderItem::Prose { prose_index: 0 },
                TurnContentOrderItem::ActivityGroup {
                    group_id: turn.activity_groups[0].group_id.clone()
                },
                TurnContentOrderItem::Prose { prose_index: 1 },
                TurnContentOrderItem::ActivityGroup {
                    group_id: turn.activity_groups[1].group_id.clone()
                },
            ])
        );
    }

    #[test]
    fn turn_tracker_partial_reconciled_unindexed_segment_does_not_duplicate_prose() {
        let mut r = test_reducer();
        send_turn_started(&mut r, "p-partial");

        send_daemon(&mut r, text_delta("p-partial", 0, "Working"));
        send_daemon(
            &mut r,
            tool_call_ev(
                "p-partial",
                "c1",
                "file_read",
                Some(serde_json::json!({ "path": "a.rs" })),
                None,
            ),
        );
        send_daemon(
            &mut r,
            tool_call_ev(
                "p-partial",
                "c2",
                "file_read",
                Some(serde_json::json!({ "path": "b.rs" })),
                None,
            ),
        );

        // History commits [Text("Working"), Tool(c1)] only; c2 is still uncommitted.
        send_history(
            &mut r,
            1,
            "p-partial",
            serde_json::json!({
                "type": "assistant_message",
                "blocks": [
                    text_block("Working"),
                    tool_use_block("c1", "file_read", serde_json::json!({ "path": "a.rs" }))
                ]
            }),
        );

        let turn = get_turn(&r, "p-partial");
        assert_eq!(turn.pre_answer_prose, vec!["Working"]);
        assert_eq!(turn.activity_groups.len(), 1);
        let ids: Vec<&str> = turn.activity_groups[0]
            .items
            .iter()
            .map(|i| i.tool_use_id.as_str())
            .collect();
        assert_eq!(ids, vec!["c1", "c2"]);

        // Reverse permutation: history commits [Text("Working"), Tool(c2)] while c1 is still uncommitted.
        // Order must stay c1 -> c2 without duplicating "Working".
        let mut r_rev = test_reducer();
        send_turn_started(&mut r_rev, "p-partial-rev");
        send_daemon(&mut r_rev, text_delta("p-partial-rev", 0, "Working"));
        send_daemon(
            &mut r_rev,
            tool_call_ev(
                "p-partial-rev",
                "c1",
                "file_read",
                Some(serde_json::json!({ "path": "a.rs" })),
                None,
            ),
        );
        send_daemon(
            &mut r_rev,
            tool_call_ev(
                "p-partial-rev",
                "c2",
                "file_read",
                Some(serde_json::json!({ "path": "b.rs" })),
                None,
            ),
        );
        send_history(
            &mut r_rev,
            1,
            "p-partial-rev",
            serde_json::json!({
                "type": "assistant_message",
                "blocks": [
                    text_block("Working"),
                    tool_use_block("c2", "file_read", serde_json::json!({ "path": "b.rs" }))
                ]
            }),
        );
        let turn_rev = get_turn(&r_rev, "p-partial-rev");
        assert_eq!(turn_rev.pre_answer_prose, vec!["Working"]);
        let ids_rev: Vec<&str> = turn_rev
            .activity_groups
            .iter()
            .flat_map(|g| g.items.iter().map(|i| i.tool_use_id.as_str()))
            .collect();
        assert_eq!(ids_rev, vec!["c1", "c2"]);
    }

    #[test]
    fn turn_tracker_tool_input_provenance_allows_complete_live_to_replace_truncated_committed() {
        let mut r = test_reducer();
        send_turn_started(&mut r, "p-prov");

        // 1. Truncated committed input: {"command": "cargo..."}
        send_history(
            &mut r,
            1,
            "p-prov",
            serde_json::json!({
                "type": "assistant_message",
                "blocks": [{
                    "type": "tool_use",
                    "id": "c1",
                    "name": "shell_exec",
                    "input": { "value": { "command": "cargo..." }, "truncated": true }
                }]
            }),
        );
        assert_eq!(get_turn(&r, "p-prov").activity_groups[0].label, "cargo...");

        // 2. Complete complementary live input: {"cwd": "/repo"}
        send_daemon(
            &mut r,
            tool_call_ev(
                "p-prov",
                "c1",
                "shell_exec",
                Some(serde_json::json!({ "cwd": "/repo" })),
                Some(1),
            ),
        );
        let mid = get_turn(&r, "p-prov");
        assert_eq!(
            mid.activity_groups[0].items[0].input_json,
            serde_json::json!({ "command": "cargo...", "cwd": "/repo" })
        );

        // 3. Subsequent complete live input: {"command": "cargo test", "cwd": "/repo"}
        // Must replace the truncated committed "command" value!
        send_daemon(
            &mut r,
            tool_call_ev(
                "p-prov",
                "c1",
                "shell_exec",
                Some(serde_json::json!({ "command": "cargo test", "cwd": "/repo" })),
                Some(1),
            ),
        );
        let after = get_turn(&r, "p-prov");
        assert_eq!(after.activity_groups[0].label, "cargo test");
        assert_eq!(
            after.activity_groups[0].items[0].input_json,
            serde_json::json!({ "command": "cargo test", "cwd": "/repo" })
        );
    }

    #[test]
    fn turn_tracker_complete_live_tool_output_beats_truncated_committed_in_both_orders() {
        let truncated_result = serde_json::json!({
            "type": "tool_result",
            "results": [{
                "type": "tool_result",
                "tool_use_id": "c1",
                "is_error": false,
                "content": [{ "type": "text", "text": { "text": "short...", "truncated": true } }]
            }]
        });

        // Order A: complete live output first, then truncated committed history.
        let mut r_live_first = test_reducer();
        send_turn_started(&mut r_live_first, "p-trunc-a");
        send_daemon(
            &mut r_live_first,
            tool_call_ev(
                "p-trunc-a",
                "c1",
                "shell_exec",
                Some(serde_json::json!({ "command": "echo full" })),
                Some(1),
            ),
        );
        send_daemon(&mut r_live_first, tool_result_ev("p-trunc-a", "c1", "full complete output"));
        send_history(&mut r_live_first, 2, "p-trunc-a", truncated_result.clone());
        assert_eq!(
            get_turn(&r_live_first, "p-trunc-a").activity_groups[0].items[0]
                .output_text
                .as_deref(),
            Some("full complete output")
        );

        // Order B: truncated committed history first, then complete live output.
        let mut r_hist_first = test_reducer();
        send_turn_started(&mut r_hist_first, "p-trunc-b");
        send_history(
            &mut r_hist_first,
            1,
            "p-trunc-b",
            serde_json::json!({
                "type": "assistant_message",
                "blocks": [tool_use_block("c1", "shell_exec", serde_json::json!({ "command": "echo full" }))]
            }),
        );
        send_history(&mut r_hist_first, 2, "p-trunc-b", truncated_result);
        assert_eq!(
            get_turn(&r_hist_first, "p-trunc-b").activity_groups[0].items[0]
                .output_text
                .as_deref(),
            Some("short...")
        );
        send_daemon(&mut r_hist_first, tool_result_ev("p-trunc-b", "c1", "full complete output"));
        assert_eq!(
            get_turn(&r_hist_first, "p-trunc-b").activity_groups[0].items[0]
                .output_text
                .as_deref(),
            Some("full complete output")
        );
    }

    #[test]
    fn turn_tracker_seeded_continuation_invalidated_on_message_and_block_boundaries() {
        let earlier_text: PublicBlockV1 =
            serde_json::from_value(text_block("Earlier")).expect("text block");
        let plan_thinking: PublicBlockV1 = serde_json::from_value(serde_json::json!({
            "type": "thinking",
            "text": { "text": "Plan", "truncated": false }
        }))
        .expect("thinking block");

        // (a) Baseline [Text("Earlier"), Thinking("Plan")] followed by MessageStart + thinking delta:
        // must NOT append to "Plan".
        let mut r_a = test_reducer();
        let _ = r_a.replace_baseline(
            make_baseline(
                "p-bound-a",
                Vec::new(),
                vec![earlier_text.clone(), plan_thinking.clone()],
            ),
            SnapshotReplaceReason::Initial,
        );
        send_daemon(&mut r_a, message_start("p-bound-a"));
        send_daemon(&mut r_a, thinking_delta("p-bound-a", 0, "Fresh thought"));
        let turn_a = get_turn(&r_a, "p-bound-a");
        let thinking_a = turn_a
            .activity_groups
            .iter()
            .find(|g| g.label == "Thinking")
            .expect("thinking group");
        assert_eq!(
            thinking_a.items[0].output_text.as_deref(),
            Some("Fresh thought")
        );

        // (b) Baseline [Text("Earlier"), Thinking("Plan")] followed by ContentBlockStart(Text) + text delta:
        // must create a separate prose block instead of appending to "Earlier".
        let mut r_b = test_reducer();
        let _ = r_b.replace_baseline(
            make_baseline(
                "p-bound-b",
                Vec::new(),
                vec![earlier_text.clone(), plan_thinking],
            ),
            SnapshotReplaceReason::Initial,
        );
        send_daemon(
            &mut r_b,
            DaemonEvent::ContentBlockStart(pt_wire::ContentBlockStartDaemonEvent {
                block_index: 0,
                block_type: ContentBlockKind::Text(pt_wire::UnitBlockKind::default()),
                prompt_id: "p-bound-b".to_string(),
                subagent_handle: None,
                unknown_fields: BTreeMap::new(),
            }),
        );
        send_daemon(&mut r_b, text_delta("p-bound-b", 0, "Later"));
        let turn_b = get_turn(&r_b, "p-bound-b");
        assert_eq!(turn_b.pre_answer_prose, vec!["Earlier", "Later"]);
        assert_eq!(
            turn_b.content_order,
            Some(vec![
                TurnContentOrderItem::Prose { prose_index: 0 },
                TurnContentOrderItem::Prose { prose_index: 1 },
            ])
        );

        // (c) Baseline containing ONLY [Text("Earlier")] (open/bindable) followed by
        // ContentBlockStart(Text) + text delta: must invalidate seeded continuation and
        // create a separate prose block instead of appending to "Earlier".
        let mut r_c = test_reducer();
        let _ = r_c.replace_baseline(
            make_baseline("p-bound-c", Vec::new(), vec![earlier_text]),
            SnapshotReplaceReason::Initial,
        );
        send_daemon(
            &mut r_c,
            DaemonEvent::ContentBlockStart(pt_wire::ContentBlockStartDaemonEvent {
                block_index: 0,
                block_type: ContentBlockKind::Text(pt_wire::UnitBlockKind::default()),
                prompt_id: "p-bound-c".to_string(),
                subagent_handle: None,
                unknown_fields: BTreeMap::new(),
            }),
        );
        send_daemon(&mut r_c, text_delta("p-bound-c", 0, "Later"));
        let turn_c = get_turn(&r_c, "p-bound-c");
        assert_eq!(turn_c.pre_answer_prose, vec!["Earlier", "Later"]);
        assert_eq!(
            turn_c.content_order,
            Some(vec![
                TurnContentOrderItem::Prose { prose_index: 0 },
                TurnContentOrderItem::Prose { prose_index: 1 },
            ])
        );
    }

    fn make_idle_baseline(notification_count: u64, systemic_failure: serde_json::Value) -> BaselineInput {
        let sync: SessionSyncSnapshotV1 = serde_json::from_value(serde_json::json!({
            "version": 1,
            "daemon_epoch": "ep-1",
            "cursor": "1",
            "catalog_revision": "cat-1",
            "actions": {
                "can_submit_prompt": true,
                "can_cancel_turn": false,
                "can_queue_input": true,
                "can_dequeue_newest": false,
                "can_switch_selection": true,
                "can_compact": true
            },
            "active_blocks": [],
            "queue": { "revision": "0", "items": [] },
            "interrogatives": [],
            "selections": { "facet": "default", "model": "test-model" },
            "context": {},
            "notification_count": notification_count,
            "history": {
                "checkpoint_id": "cp-1",
                "lineage": "main",
                "total_items": 0,
                "expires_at": "2099-01-01T00:00:00Z"
            }
        }))
        .expect("sync");
        let state: SessionStateSnapshot = serde_json::from_value(serde_json::json!({
            "session_id": "s-1",
            "active_facet": "default",
            "active_model": "test-model",
            "session_title": "Test",
            "turn_in_flight": false,
            "systemic_failure": systemic_failure,
        }))
        .expect("state");
        let catalog: DaemonCatalogV1 = serde_json::from_value(serde_json::json!({
            "version": 1,
            "daemon_epoch": "ep-1",
            "catalog_revision": "cat-1",
        }))
        .expect("catalog");
        let post_history_sync = Some(sync.clone());
        BaselineInput {
            sync: Fetched {
                value: sync,
                diagnostics: Vec::new(),
            },
            post_history_sync,
            state: Fetched {
                value: state,
                diagnostics: Vec::new(),
            },
            daemon_state: Fetched {
                value: catalog,
                diagnostics: Vec::new(),
            },
            history_items: Vec::new(),
            history_diagnostics: Vec::new(),
            history_truncation: None,
            projected_tool_meta: HashMap::new(),
            jobs: Vec::new(),
            jobs_diagnostics: Vec::new(),
            permission_monitor: None,
            notification_autodrain: None,
            monitor_seq_before: 0,
            autodrain_seq_before: 0,
        }
    }

    fn send_sync_json(reducer: &mut SessionReducer, revision: &str, record: serde_json::Value) {
        let rec: SyncRecordV1 = serde_json::from_value(serde_json::json!({
            "revision": revision,
            "lineage": "main",
            "emitted_at": "2026-12-20T12:00:00Z",
            "record": record,
        }))
        .expect("sync record");
        let _ = reducer.apply_sync_record(&rec, &[]);
    }

    fn send_sync_turn_started(reducer: &mut SessionReducer, revision: &str, generation: u64, prompt_id: &str) {
        send_sync_json(
            reducer,
            revision,
            serde_json::json!({
                "type": "turn_started",
                "generation": generation,
                "prompt_id": prompt_id,
            }),
        );
    }

    fn send_turn_completed(reducer: &mut SessionReducer, revision: &str, generation: u64, prompt_id: &str) {
        send_sync_json(
            reducer,
            revision,
            serde_json::json!({
                "type": "turn_completed",
                "generation": generation,
                "prompt_id": prompt_id,
            }),
        );
    }

    fn send_turn_failed(
        reducer: &mut SessionReducer,
        revision: &str,
        generation: u64,
        prompt_id: &str,
        reason: &str,
    ) {
        send_sync_json(
            reducer,
            revision,
            serde_json::json!({
                "type": "turn_failed",
                "generation": generation,
                "prompt_id": prompt_id,
                "reason": reason,
            }),
        );
    }

    #[test]
    fn subscribed_turn_start_preserves_unread() {
        let mut r = test_reducer();
        let _ = r.replace_baseline(
            make_idle_baseline(0, serde_json::Value::Null),
            SnapshotReplaceReason::Initial,
        );

        // Turn 1 fails -> turn error + unread_error.
        send_sync_turn_started(&mut r, "2", 1, "t1");
        send_turn_failed(&mut r, "3", 1, "t1", "boom");
        let act = r.activity();
        assert!(!act.turn_in_flight);
        assert!(act.unread_error);
        assert_eq!(act.discreet_error.as_deref(), Some("boom"));
        assert_eq!(act.error_domains.turn.as_deref(), Some("boom"));

        // An observed start is not an operator acknowledgement.
        send_sync_turn_started(&mut r, "4", 2, "t2");
        let act = r.activity();
        assert!(act.turn_in_flight);
        assert!(act.unread_error);
        assert!(!act.unread_completion);
        assert_eq!(act.discreet_error, None);
        assert_eq!(act.error_domains.turn, None);

        // Completing turn 2 marks unread_completion; starting turn 3 preserves it.
        send_turn_completed(&mut r, "5", 2, "t2");
        assert!(r.activity().unread_completion);
        send_sync_turn_started(&mut r, "6", 3, "t3");
        assert!(r.activity().turn_in_flight);
        assert!(r.activity().unread_completion);
    }

    #[test]
    fn subscribed_activity_completion_marks_unread_once_independent_of_notification_count() {
        let mut r = test_reducer();
        // Even when sync.notification_count > 0 at baseline, unread_completion MUST stay false.
        let _ = r.replace_baseline(
            make_idle_baseline(7, serde_json::Value::Null),
            SnapshotReplaceReason::Initial,
        );
        assert!(!r.activity().unread_completion);

        // Confirmed completion marks unread once even with notification_count == 0.
        let _ = r.replace_baseline(
            make_idle_baseline(0, serde_json::Value::Null),
            SnapshotReplaceReason::Initial,
        );
        send_sync_turn_started(&mut r, "2", 1, "t1");
        send_turn_completed(&mut r, "3", 1, "t1");
        assert!(r.activity().unread_completion);

        // Clearing unread and replaying the same turn outcome via daemon event must NOT re-mark unread.
        r.apply_activity_transition(ActivityTransition::SetUnread { unread: false });
        assert!(!r.activity().unread_completion);
        send_daemon(
            &mut r,
            DaemonEvent::TurnOutcomeV1(pt_wire::TurnOutcomeV1DaemonEvent {
                prompt_id: "t1".into(),
                outcome: "completed".into(),
                superseded_by: None,
                ended_at: "2026-12-20T12:00:01Z".into(),
                unknown_fields: BTreeMap::new(),
            }),
        );
        assert!(!r.activity().unread_completion);
    }

    #[test]
    fn subscribed_activity_cancellation_clears_turn_error_without_unread() {
        let mut r = test_reducer();
        let _ = r.replace_baseline(
            make_idle_baseline(0, serde_json::Value::Null),
            SnapshotReplaceReason::Initial,
        );
        send_sync_turn_started(&mut r, "2", 1, "t1");
        send_daemon(
            &mut r,
            serde_json::from_value(serde_json::json!({
                "type": "model_error",
                "prompt_id": "t1",
                "error": "rate limit",
            }))
            .expect("model_error"),
        );
        // Working turn with error still counts as working!
        assert!(r.activity().turn_in_flight);
        assert_eq!(r.activity().discreet_error.as_deref(), Some("rate limit"));

        send_daemon(
            &mut r,
            DaemonEvent::TurnCancelled(pt_wire::TurnCancelledDaemonEvent {
                prompt_id: "t1".into(),
                reason: "user_cancelled".into(),
                subagent_handle: None,
                unknown_fields: BTreeMap::new(),
            }),
        );
        let act = r.activity();
        assert!(!act.turn_in_flight);
        assert!(!act.unread_completion);
        assert!(!act.unread_error);
        assert_eq!(act.discreet_error, None);
        assert_eq!(act.error_domains.turn, None);
    }

    #[test]
    fn subscribed_activity_ignores_older_outcomes_and_keeps_disappearing_turn_pending() {
        let mut r = test_reducer();
        let _ = r.replace_baseline(
            make_idle_baseline(0, serde_json::Value::Null),
            SnapshotReplaceReason::Initial,
        );
        send_sync_turn_started(&mut r, "2", 1, "t1");
        send_sync_turn_started(&mut r, "3", 2, "t2");
        // Late failure for older t1 must be ignored while t2 is active.
        send_turn_failed(&mut r, "4", 1, "t1", "stale t1 failure");
        assert!(r.activity().turn_in_flight);
        assert_eq!(r.activity().error_domains.turn, None);

        // SessionIdle arrives before outcome -> t2 stays pending without inferring success!
        send_daemon(
            &mut r,
            serde_json::from_value(serde_json::json!({
                "type": "session_idle",
                "prompt_id": "t2",
            }))
            .expect("session_idle"),
        );
        assert!(r.activity_machine().is_outcome_pending());
        assert!(r.activity().turn_in_flight);
        assert!(!r.activity().unread_completion);

        // Actual outcome for t2 resolves the pending turn cleanly.
        send_daemon(
            &mut r,
            DaemonEvent::TurnOutcomeV1(pt_wire::TurnOutcomeV1DaemonEvent {
                prompt_id: "t2".into(),
                outcome: "completed".into(),
                superseded_by: None,
                ended_at: "2026-12-20T12:00:05Z".into(),
                unknown_fields: BTreeMap::new(),
            }),
        );
        assert!(!r.activity_machine().is_outcome_pending());
        assert!(!r.activity().turn_in_flight);
        assert!(r.activity().unread_completion);
    }

    #[test]
    fn subscribed_activity_typed_error_domains_never_use_prefix_clearing_and_preserve_working() {
        let mut r = test_reducer();
        let _ = r.replace_baseline(
            make_idle_baseline(0, serde_json::Value::Null),
            SnapshotReplaceReason::Initial,
        );
        send_sync_turn_started(&mut r, "2", 1, "t1");
        // Set jobs and history errors while turn is in-flight -> turn still counts as working.
        let _ = r.record_jobs_refresh_error(&crate::error::ClientError::Decode("bad jobs".into()));
        let act = r.activity();
        assert!(act.turn_in_flight);
        assert!(act.error_domains.jobs.is_some());
        assert!(act.discreet_error.is_some());

        // Turn fails with a message that happens to start with "jobs refresh failed:".
        send_turn_failed(&mut r, "3", 1, "t1", "jobs refresh failed: lookalike turn error");
        r.note_history_delta_error(&crate::error::ClientError::Decode("bad history".into()));
        let _ = r.record_resync_decode_error(&crate::error::ClientError::Decode("bad resync".into()));
        assert!(r.activity().error_domains.history.is_some());
        assert!(r.activity().error_domains.resync.is_some());

        // Successful apply_jobs clears ONLY the jobs domain — never clobbers turn, history, or resync.
        let _ = r.apply_jobs(Vec::new(), &[]);
        let act = r.activity();
        assert_eq!(act.error_domains.jobs, None);
        assert_eq!(
            act.error_domains.turn.as_deref(),
            Some("jobs refresh failed: lookalike turn error")
        );
        assert!(act.error_domains.history.is_some());
        assert!(act.error_domains.resync.is_some());

        // Successful incremental history page clears ONLY history domain.
        let empty_page: PublicHistoryPageV1 = serde_json::from_value(serde_json::json!({
            "checkpoint_id": "cp-1",
            "expires_at": "2099-01-01T00:00:00Z",
            "total_items": 0,
            "truncated": false,
            "items": [],
        }))
        .expect("page");
        let _ = r.apply_history_page_incremental(&empty_page, &[]);
        let act = r.activity();
        assert_eq!(act.error_domains.history, None);
        assert_eq!(
            act.error_domains.turn.as_deref(),
            Some("jobs refresh failed: lookalike turn error")
        );
        assert!(act.error_domains.resync.is_some());

        // Starting a new turn clears ONLY the turn domain (resync remains).
        r.pending_resync = None;
        send_sync_turn_started(&mut r, "4", 2, "t2");
        let act = r.activity();
        assert!(act.turn_in_flight);
        assert_eq!(act.error_domains.turn, None);
        assert!(act.error_domains.resync.is_some());
    }

    #[test]
    fn delayed_model_error_for_finalized_or_superseded_prompt_is_ignored() {
        let mut r = test_reducer();
        let _ = r.replace_baseline(
            make_idle_baseline(0, serde_json::Value::Null),
            SnapshotReplaceReason::Initial,
        );
        send_sync_turn_started(&mut r, "2", 1, "t1");
        send_daemon(
            &mut r,
            DaemonEvent::TurnOutcomeV1(pt_wire::TurnOutcomeV1DaemonEvent {
                prompt_id: "t1".into(),
                outcome: "completed".into(),
                superseded_by: None,
                ended_at: "2026-12-20T12:00:05Z".into(),
                unknown_fields: BTreeMap::new(),
            }),
        );
        assert!(!r.activity().turn_in_flight);
        assert_eq!(r.activity().error_domains.turn, None);

        // Delayed ModelError for finalized t1 must not resurrect a turn error.
        send_daemon(
            &mut r,
            DaemonEvent::ModelError(pt_wire::ModelErrorDaemonEvent {
                prompt_id: "t1".into(),
                error: serde_json::json!("delayed t1 rate limit"),
                subagent_handle: None,
                unknown_fields: BTreeMap::new(),
            }),
        );
        assert_eq!(r.activity().error_domains.turn, None);
        assert!(!r.activity().unread_error);

        // Start t2 then supersede with t3; delayed ModelError for t2 must not contaminate t3.
        send_sync_turn_started(&mut r, "3", 2, "t2");
        send_sync_turn_started(&mut r, "4", 3, "t3");
        send_daemon(
            &mut r,
            DaemonEvent::ModelError(pt_wire::ModelErrorDaemonEvent {
                prompt_id: "t2".into(),
                error: serde_json::json!("stale t2 model error"),
                subagent_handle: None,
                unknown_fields: BTreeMap::new(),
            }),
        );
        assert_eq!(r.activity().error_domains.turn, None);

        // ModelError for active t3 applies while keeping t3 in-flight.
        send_daemon(
            &mut r,
            DaemonEvent::ModelError(pt_wire::ModelErrorDaemonEvent {
                prompt_id: "t3".into(),
                error: serde_json::json!("live t3 model error"),
                subagent_handle: None,
                unknown_fields: BTreeMap::new(),
            }),
        );
        assert!(r.activity().turn_in_flight);
        assert_eq!(
            r.activity().error_domains.turn.as_deref(),
            Some("live t3 model error")
        );
    }

    #[test]
    fn resync_reconciles_turns_finishing_during_disconnect_and_preserves_turn_error() {
        fn make_outcome_item(raw_index: u64, prompt_id: &str, outcome: &str) -> PublicHistoryItemV1 {
            PublicHistoryItemV1 {
                raw_index,
                lineage: "main".into(),
                attribution: pt_wire::PublicAttributionV1 {
                    facet: None,
                    model: None,
                    provenance: "assistant".into(),
                    secret_coverage: "none".into(),
                    unknown_fields: BTreeMap::new(),
                },
                prompt_id: Some(prompt_id.into()),
                emitted_at: Some("2026-12-20T12:00:05Z".into()),
                body: PublicHistoryBodyV1::TurnOutcomeV1(pt_wire::PublicTurnOutcomeBodyV1 {
                    prompt_id: prompt_id.into(),
                    outcome: outcome.into(),
                    ended_at: "2026-12-20T12:00:05Z".into(),
                    superseded_by: None,
                    unknown_fields: BTreeMap::new(),
                }),
                unknown_fields: BTreeMap::new(),
            }
        }

        let mut r = test_reducer();
        let _ = r.replace_baseline(
            make_idle_baseline(0, serde_json::Value::Null),
            SnapshotReplaceReason::Initial,
        );
        send_sync_turn_started(&mut r, "2", 1, "t1");
        assert!(r.activity().turn_in_flight);

        // While disconnected, t1 completed and appears in the resync baseline history.
        let mut resync_completed = make_idle_baseline(0, serde_json::Value::Null);
        resync_completed
            .history_items
            .push(make_outcome_item(0, "t1", "completed"));
        let _ = r.replace_baseline(resync_completed, SnapshotReplaceReason::Resync);
        assert!(!r.activity().turn_in_flight);
        assert!(r.activity().unread_completion);
        assert!(!r.activity().unread_error);

        // Start t2, then resync after t2 failed while disconnected.
        send_sync_turn_started(&mut r, "3", 2, "t2");
        let mut resync_failed = make_idle_baseline(0, serde_json::Value::Null);
        resync_failed
            .history_items
            .push(make_outcome_item(0, "t1", "completed"));
        resync_failed
            .history_items
            .push(make_outcome_item(1, "t2", "failed"));
        let _ = r.replace_baseline(resync_failed, SnapshotReplaceReason::Resync);
        assert!(!r.activity().turn_in_flight);
        assert!(!r.activity().unread_completion);
        assert!(r.activity().unread_error);
        assert_eq!(r.activity().error_domains.turn.as_deref(), Some("Turn failed"));

        // An ordinary resync afterwards preserves the existing turn failure and unread state.
        let mut resync_again = make_idle_baseline(0, serde_json::Value::Null);
        resync_again
            .history_items
            .push(make_outcome_item(0, "t1", "completed"));
        resync_again
            .history_items
            .push(make_outcome_item(1, "t2", "failed"));
        let _ = r.replace_baseline(resync_again, SnapshotReplaceReason::Resync);
        assert_eq!(r.activity().error_domains.turn.as_deref(), Some("Turn failed"));
        assert!(r.activity().unread_error);
    }

    #[test]
    fn scratch_mentions_survive_paging_eviction_and_baseline_replay() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let scratch = dir.join("scratch");
        std::fs::create_dir_all(scratch.join("out")).unwrap();
        for name in ["embed.html", "image.png", "out/a b.md", "out/report.md", "bare.md",
                     "absolute.md", "prompt.md", "tool.md", "result.md", "early.md",
                     "partial.md", "report.md", "child.md", "later.md"] {
            std::fs::write(scratch.join(name), "").unwrap();
        }
        let assistant = |raw_index, blocks| -> PublicHistoryItemV1 {
            serde_json::from_value(serde_json::json!({
                "raw_index": raw_index, "lineage": "main", "prompt_id": "p",
                "attribution": { "provenance": "model", "secret_coverage": "none" },
                "body": { "type": "assistant_message", "blocks": blocks }
            })).unwrap()
        };
        let mut baseline = make_idle_baseline(0, serde_json::Value::Null);
        baseline.state.value.session_dir = Some(dir.display().to_string());
        let mut result = make_user_history_item(2, "p", "", vec![]);
        result.body = serde_json::from_value(tool_result_history("call", "[link](result.md)")).unwrap();
        baseline.history_items = vec![
            make_user_history_item(0, "p", "[private](prompt.md)", vec![]),
            assistant(1, vec![
                text_block(&format!(r#"early.md <agent-embed src="{}/embed.html" />
                    ![plot](image.png "Plot") [doc](<file://{}/out/a b.md> "Title")"#,
                    scratch.display(), scratch.display())),
                tool_use_block("call", "shell_exec", serde_json::json!({"cmd":"[x](tool.md)"})),
            ]),
            result,
            assistant(3, vec![text_block(&format!(
                "See `out/./report.md`, bare.md and {}/absolute.md. Not partial.md.bak or /elsewhere/report.md",
                scratch.display()
            ))]),
            make_user_history_item(4, "next", "Next", vec![]),
        ];
        baseline.sync.value.history.total_items = 5;
        let promoted = |r: &SessionReducer| r.attached().artifacts.into_iter()
            .filter(|a| a.mentioned).map(|a| a.artifact_key).collect::<Vec<_>>();
        let mut r = test_reducer();
        r.set_snapshot_window_turns(1);
        r.replace_baseline(baseline.clone(), SnapshotReplaceReason::Initial);
        let snap = r.snapshot();
        assert!(snap.has_older_history);
        let expected = ["absolute.md", "bare.md", "embed.html", "image.png", "out/a b.md", "out/report.md"];
        assert_eq!(promoted(&r), expected);
        r.load_older_history(&snap.oldest_history_token.unwrap(), None).unwrap();
        assert_eq!(promoted(&r), expected);

        let mut reopened = test_reducer();
        reopened.set_max_retained_turns(1);
        reopened.replace_baseline(baseline, SnapshotReplaceReason::Initial);
        assert_eq!(reopened.evicted_turn_count(), 1);
        assert_eq!(promoted(&reopened), expected);

        send_turn_started(&mut r, "live");
        let mut child = text_delta("live", 0, "[internal](child.md)");
        if let DaemonEvent::ContentBlockDelta(event) = &mut child {
            event.subagent_handle = Some("child".into());
        }
        send_daemon(&mut r, child);
        send_daemon(&mut r, text_delta("live", 0, "later.md"));
        r.flush_dirty_turns();
        assert_eq!(promoted(&r), expected);
        send_daemon(&mut r, turn_outcome_ev("live", "completed"));
        assert!(promoted(&r).iter().any(|name| name == "later.md"));
        assert!(!promoted(&r).iter().any(|name| name == "child.md"));

        let mut rewound = make_idle_baseline(0, serde_json::Value::Null);
        rewound.state.value.session_dir = Some(dir.display().to_string());
        r.replace_baseline(rewound, SnapshotReplaceReason::Rewind);
        assert!(promoted(&r).is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn scratch_mentions_uri_normalization_matches_across_live_and_replay() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let scratch = dir.join("scratch");
        std::fs::create_dir_all(scratch.join("out")).unwrap();
        for name in [
            "out/a b.md",
            "out/c d.md",
            "out/my chart.html",
            "out/embed abs.html",
            "out/remote.md",
            "out/lit%20name.md",
        ] {
            std::fs::write(scratch.join(name), "").unwrap();
        }
        let assistant = |raw_index, blocks| -> PublicHistoryItemV1 {
            serde_json::from_value(serde_json::json!({
                "raw_index": raw_index, "lineage": "main", "prompt_id": "p",
                "attribution": { "provenance": "model", "secret_coverage": "none" },
                "body": { "type": "assistant_message", "blocks": blocks }
            }))
            .unwrap()
        };
        let scratch_str = scratch.display();
        let body = format!(
            concat!(
                r#"[report](file://{s}/out/a%20b.md#L2) "#,
                r#"<agent-embed src="out/my%20chart.html#top" /> "#,
                r#"<agent-embed src="file://{s}/out/embed%20abs.html" /> "#,
                r#"[remote](file://remote-host{s}/out/remote.md) "#,
                r#"file://localhost{s}/out/c%20d.md?foo=1#L10 and `out/lit%20name.md`."#
            ),
            s = scratch_str,
        );
        let expected = vec![
            "out/a b.md",
            "out/c d.md",
            "out/embed abs.html",
            "out/lit%20name.md",
            "out/my chart.html",
        ];
        let promoted = |r: &SessionReducer| {
            r.attached()
                .artifacts
                .into_iter()
                .filter(|a| a.mentioned)
                .map(|a| a.artifact_key)
                .collect::<Vec<_>>()
        };

        // Replay / baseline hydration path.
        let mut baseline = make_idle_baseline(0, serde_json::Value::Null);
        baseline.state.value.session_dir = Some(dir.display().to_string());
        let item = assistant(1, vec![text_block(&body)]);
        baseline.history_items = vec![make_user_history_item(0, "p", "go", vec![]), item.clone()];
        baseline.sync.value.history.total_items = 2;

        let mut replayed = test_reducer();
        replayed.replace_baseline(baseline, SnapshotReplaceReason::Initial);
        assert_eq!(promoted(&replayed), expected);

        // Saved-output offline hydration path.
        let mut saved = test_reducer();
        saved.index_saved_output(&item);
        let mut saved_artifacts = replayed.attached().artifacts;
        for entry in &mut saved_artifacts {
            entry.mentioned = false;
        }
        saved.mark_saved_artifacts(&mut saved_artifacts);
        let saved_promoted: Vec<_> = saved_artifacts
            .into_iter()
            .filter(|a| a.mentioned)
            .map(|a| a.artifact_key)
            .collect();
        assert_eq!(saved_promoted, expected);

        // Live streaming path.
        let mut empty_baseline = make_idle_baseline(0, serde_json::Value::Null);
        empty_baseline.state.value.session_dir = Some(dir.display().to_string());
        let mut live = test_reducer();
        live.replace_baseline(empty_baseline, SnapshotReplaceReason::Initial);
        send_turn_started(&mut live, "live-uri");
        send_daemon(&mut live, text_delta("live-uri", 0, &body));
        send_daemon(&mut live, turn_outcome_ev("live-uri", "completed"));
        assert_eq!(promoted(&live), expected);

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn private_outcome_resync_waits_for_complete_history_and_settles_once() {
        let mut r = test_reducer();
        r.replace_baseline(make_idle_baseline(0, serde_json::Value::Null), SnapshotReplaceReason::Initial);
        send_sync_turn_started(&mut r, "2", 1, "t1");
        let mut baseline = make_idle_baseline(0, serde_json::Value::Null);
        // Simulate non_public records making sync.history.total_items (4) > public history len (2).
        baseline.sync.value.history.total_items = 4;
        baseline.post_history_sync = Some(baseline.sync.value.clone());
        baseline.history_items.push(make_user_history_item(0, "t1", "hi", vec![]));
        baseline.history_items.push(serde_json::from_value(serde_json::json!({
            "raw_index": 2, "lineage": "main", "prompt_id": "t1",
            "attribution": { "provenance": "model", "secret_coverage": "none" },
            "body": { "type": "assistant_message", "blocks": [text_block("Hi")] }
        })).unwrap());
        baseline.history_truncation = Some(BaselineHistoryTruncation {
            loaded_items: 2, total_items: Some(3), max_pages: 1, continuation_token: "more".into(),
        });
        r.replace_baseline(baseline.clone(), SnapshotReplaceReason::Resync);
        assert!(r.activity_machine().is_outcome_pending());
        baseline.history_truncation = None;
        r.replace_baseline(baseline.clone(), SnapshotReplaceReason::Resync);
        assert!(!r.activity().turn_in_flight);
        assert!(r.activity().unread_completion);
        assert!(r.activity_machine().is_turn_finalized("t1"));
        assert!(matches!(get_turn(&r, "t1").completion, TurnCompletionState::CompletedCollapsed { .. }));
        r.apply_activity_transition(ActivityTransition::SetUnread { unread: false });
        r.replace_baseline(baseline, SnapshotReplaceReason::Resync);
        send_daemon(&mut r, turn_outcome_ev("t1", "completed"));
        assert!(!r.activity().unread_completion);
    }

    #[test]
    fn private_outcome_resync_preserves_failure_and_cancellation() {
        for failed in [false, true] {
            let mut r = test_reducer();
            r.replace_baseline(make_idle_baseline(0, serde_json::Value::Null), SnapshotReplaceReason::Initial);
            send_sync_turn_started(&mut r, "2", 1, "t1");
            send_sync_json(&mut r, "3", serde_json::json!({
                "type": "turn_cancel_requested", "generation": 1, "prompt_id": "t1"
            }));
            if failed {
                send_daemon(&mut r, DaemonEvent::ModelError(pt_wire::ModelErrorDaemonEvent {
                    prompt_id: "t1".into(),
                    error: serde_json::json!("rate limit"),
                    subagent_handle: None,
                    unknown_fields: BTreeMap::new(),
                }));
            }
            let mut baseline = make_idle_baseline(0, serde_json::Value::Null);
            baseline.sync.value.history.total_items = 1;
            baseline.post_history_sync = Some(baseline.sync.value.clone());
            baseline.history_items.push(make_user_history_item(0, "t1", "hi", vec![]));
            r.replace_baseline(baseline, SnapshotReplaceReason::Resync);
            assert!(!r.activity().turn_in_flight);
            assert!(!r.activity().unread_completion);
            assert_eq!(r.activity().unread_error, failed);
            let turn = get_turn(&r, "t1");
            if failed {
                assert!(matches!(turn.completion, TurnCompletionState::Failed { .. }));
                assert_eq!(r.activity().error_domains.turn.as_deref(), Some("rate limit"));
            } else {
                assert!(matches!(turn.completion, TurnCompletionState::Cancelled { .. }));
            }
        }
    }

    #[test]
    fn private_cancellation_and_failure_survive_second_idle_baseline_and_clear_on_rewind_or_public_outcome() {
        // Two consecutive idle baselines after a private cancellation keep Cancelled.
        let mut r = test_reducer();
        r.replace_baseline(
            make_idle_baseline(0, serde_json::Value::Null),
            SnapshotReplaceReason::Initial,
        );
        send_sync_turn_started(&mut r, "2", 1, "t1");
        send_sync_json(
            &mut r,
            "3",
            serde_json::json!({
                "type": "turn_cancel_requested",
                "generation": 1,
                "prompt_id": "t1"
            }),
        );
        let mut baseline = make_idle_baseline(0, serde_json::Value::Null);
        baseline.sync.value.history.total_items = 1;
        baseline.post_history_sync = Some(baseline.sync.value.clone());
        baseline
            .history_items
            .push(make_user_history_item(0, "t1", "hi", vec![]));
        r.replace_baseline(baseline.clone(), SnapshotReplaceReason::Resync);
        assert!(matches!(
            get_turn(&r, "t1").completion,
            TurnCompletionState::Cancelled { .. }
        ));
        assert!(!r.activity().unread_completion);

        // Second consecutive idle baseline with no public TurnOutcomeV1 must stay Cancelled.
        r.replace_baseline(baseline.clone(), SnapshotReplaceReason::Resync);
        assert!(matches!(
            get_turn(&r, "t1").completion,
            TurnCompletionState::Cancelled { .. }
        ));
        assert!(!r.activity().unread_completion);

        // Authoritative public TurnOutcomeV1 replaces the preserved outcome.
        let mut with_public_outcome = baseline.clone();
        with_public_outcome.sync.value.history.total_items = 2;
        with_public_outcome.post_history_sync = Some(with_public_outcome.sync.value.clone());
        with_public_outcome
            .history_items
            .push(PublicHistoryItemV1 {
                raw_index: 1,
                lineage: "main".into(),
                attribution: pt_wire::PublicAttributionV1 {
                    facet: None,
                    model: None,
                    provenance: "assistant".into(),
                    secret_coverage: "none".into(),
                    unknown_fields: BTreeMap::new(),
                },
                prompt_id: Some("t1".into()),
                emitted_at: Some("2026-12-20T12:00:05Z".into()),
                body: PublicHistoryBodyV1::TurnOutcomeV1(pt_wire::PublicTurnOutcomeBodyV1 {
                    prompt_id: "t1".into(),
                    outcome: "completed".into(),
                    ended_at: "2026-12-20T12:00:05Z".into(),
                    superseded_by: None,
                    unknown_fields: BTreeMap::new(),
                }),
                unknown_fields: BTreeMap::new(),
            });
        r.replace_baseline(with_public_outcome, SnapshotReplaceReason::Resync);
        assert!(matches!(
            get_turn(&r, "t1").completion,
            TurnCompletionState::CompletedCollapsed { .. }
        ));
        assert!(!r.preserved_non_success_outcomes.contains_key("t1"));

        // Rewind drops preserved outcomes for rewound turns while preserving surviving ones.
        let mut r2 = test_reducer();
        r2.replace_baseline(
            make_idle_baseline(0, serde_json::Value::Null),
            SnapshotReplaceReason::Initial,
        );
        send_sync_turn_started(&mut r2, "2", 1, "t1");
        send_sync_json(
            &mut r2,
            "3",
            serde_json::json!({
                "type": "turn_cancel_requested",
                "generation": 1,
                "prompt_id": "t1"
            }),
        );
        let mut b1 = make_idle_baseline(0, serde_json::Value::Null);
        b1.sync.value.history.total_items = 1;
        b1.post_history_sync = Some(b1.sync.value.clone());
        b1.history_items
            .push(make_user_history_item(0, "t1", "first", vec![]));
        r2.replace_baseline(b1.clone(), SnapshotReplaceReason::Resync);
        assert!(matches!(
            get_turn(&r2, "t1").completion,
            TurnCompletionState::Cancelled { .. }
        ));

        send_sync_turn_started(&mut r2, "4", 2, "t2");
        send_daemon(
            &mut r2,
            DaemonEvent::HarnessError(pt_wire::HarnessErrorDaemonEvent {
                prompt_id: "t2".into(),
                reason: "harness crash".into(),
                subagent_handle: None,
                unknown_fields: BTreeMap::new(),
            }),
        );
        let mut b2 = b1.clone();
        b2.sync.value.history.total_items = 2;
        b2.post_history_sync = Some(b2.sync.value.clone());
        b2.history_items
            .push(make_user_history_item(1, "t2", "second", vec![]));
        r2.replace_baseline(b2, SnapshotReplaceReason::Resync);
        assert!(matches!(
            get_turn(&r2, "t1").completion,
            TurnCompletionState::Cancelled { .. }
        ));
        assert!(matches!(
            get_turn(&r2, "t2").completion,
            TurnCompletionState::Failed { .. }
        ));

        // Rewind past t2 drops t2's preserved failure while keeping t1's preserved cancellation.
        r2.replace_baseline(b1, SnapshotReplaceReason::Rewind);
        assert!(matches!(
            get_turn(&r2, "t1").completion,
            TurnCompletionState::Cancelled { .. }
        ));
        assert!(!r2.preserved_non_success_outcomes.contains_key("t2"));
    }

    #[test]
    fn private_outcome_survives_unsubscribe_and_fresh_reducer_handoff() {
        // Case A: Private cancellation inferred by idle baseline survives unsubscribe -> fresh reducer.
        let mut r1 = test_reducer();
        r1.replace_baseline(
            make_idle_baseline(0, serde_json::Value::Null),
            SnapshotReplaceReason::Initial,
        );
        send_sync_turn_started(&mut r1, "2", 1, "t1");
        send_sync_json(
            &mut r1,
            "3",
            serde_json::json!({
                "type": "turn_cancel_requested",
                "generation": 1,
                "prompt_id": "t1"
            }),
        );
        let mut cancel_baseline = make_idle_baseline(0, serde_json::Value::Null);
        cancel_baseline.sync.value.history.total_items = 1;
        cancel_baseline.post_history_sync = Some(cancel_baseline.sync.value.clone());
        cancel_baseline
            .history_items
            .push(make_user_history_item(0, "t1", "cancel me", vec![]));
        r1.replace_baseline(cancel_baseline.clone(), SnapshotReplaceReason::Resync);
        assert!(matches!(
            get_turn(&r1, "t1").completion,
            TurnCompletionState::Cancelled { .. }
        ));

        // Simulate unsubscribe -> bg_tracker handoff -> fresh subscriber/reducer on resubscribe.
        let handoff_cancel = r1.activity_machine().clone();
        let mut r1_reopened = test_reducer();
        r1_reopened.seed_activity_machine(handoff_cancel);
        r1_reopened.replace_baseline(cancel_baseline.clone(), SnapshotReplaceReason::Initial);
        assert!(
            matches!(
                get_turn(&r1_reopened, "t1").completion,
                TurnCompletionState::Cancelled { .. }
            ),
            "rebuilt turn after unsubscribe/resubscribe must stay Cancelled, got {:?}",
            get_turn(&r1_reopened, "t1").completion
        );
        assert!(!r1_reopened.activity().unread_completion);

        // Case B: Private daemon failure (no public TurnOutcomeV1) survives unsubscribe -> fresh reducer.
        let mut r2 = test_reducer();
        r2.replace_baseline(
            make_idle_baseline(0, serde_json::Value::Null),
            SnapshotReplaceReason::Initial,
        );
        send_sync_turn_started(&mut r2, "2", 1, "t2");
        send_daemon(
            &mut r2,
            DaemonEvent::HarnessError(pt_wire::HarnessErrorDaemonEvent {
                prompt_id: "t2".into(),
                reason: "daemon private crash".into(),
                subagent_handle: None,
                unknown_fields: BTreeMap::new(),
            }),
        );
        assert!(matches!(
            get_turn(&r2, "t2").completion,
            TurnCompletionState::Failed { ref error_message, .. } if error_message == "daemon private crash"
        ));

        let mut fail_baseline = make_idle_baseline(0, serde_json::Value::Null);
        fail_baseline.sync.value.history.total_items = 1;
        fail_baseline.post_history_sync = Some(fail_baseline.sync.value.clone());
        fail_baseline
            .history_items
            .push(make_user_history_item(0, "t2", "fail me", vec![]));
        let handoff_fail = r2.activity_machine().clone();
        let mut r2_reopened = test_reducer();
        r2_reopened.seed_activity_machine(handoff_fail);
        r2_reopened.replace_baseline(fail_baseline.clone(), SnapshotReplaceReason::Initial);
        assert!(
            matches!(
                get_turn(&r2_reopened, "t2").completion,
                TurnCompletionState::Failed { ref error_message, .. } if error_message == "daemon private crash"
            ),
            "rebuilt turn after unsubscribe/resubscribe must stay Failed, got {:?}",
            get_turn(&r2_reopened, "t2").completion
        );
        assert!(r2_reopened.activity().unread_error);
        assert!(!r2_reopened.activity().unread_completion);

        // Authoritative public TurnOutcomeV1 replaces the preserved failure and clears it on the machine.
        let mut public_completed = fail_baseline;
        public_completed.sync.value.history.total_items = 2;
        public_completed.post_history_sync = Some(public_completed.sync.value.clone());
        public_completed
            .history_items
            .push(PublicHistoryItemV1 {
                raw_index: 1,
                lineage: "main".into(),
                attribution: pt_wire::PublicAttributionV1 {
                    facet: None,
                    model: None,
                    provenance: "assistant".into(),
                    secret_coverage: "none".into(),
                    unknown_fields: BTreeMap::new(),
                },
                prompt_id: Some("t2".into()),
                emitted_at: Some("2026-12-20T12:00:05Z".into()),
                body: PublicHistoryBodyV1::TurnOutcomeV1(pt_wire::PublicTurnOutcomeBodyV1 {
                    prompt_id: "t2".into(),
                    outcome: "completed".into(),
                    ended_at: "2026-12-20T12:00:05Z".into(),
                    superseded_by: None,
                    unknown_fields: BTreeMap::new(),
                }),
                unknown_fields: BTreeMap::new(),
            });
        r2_reopened.replace_baseline(public_completed, SnapshotReplaceReason::Resync);
        assert!(matches!(
            get_turn(&r2_reopened, "t2").completion,
            TurnCompletionState::CompletedCollapsed { .. }
        ));
        assert_eq!(
            r2_reopened.activity_machine().non_success_turn_outcome("t2"),
            None
        );

        // Rewind drops rewound non-success outcomes from activity_machine too so a subsequent
        // handoff does not resurrect them.
        let mut r3 = test_reducer();
        r3.seed_activity_machine(r1_reopened.activity_machine().clone());
        r3.replace_baseline(
            make_idle_baseline(0, serde_json::Value::Null),
            SnapshotReplaceReason::Rewind,
        );
        assert_eq!(r3.activity_machine().non_success_turn_outcome("t1"), None);
    }

    #[test]
    fn ignored_sync_completion_after_private_cancel_or_failure_preserves_handoff_outcome() {
        // Case 1: DaemonEvent::TurnCancelled -> ignored sync TurnCompleted -> fresh reducer handoff
        // without a public TurnOutcomeV1 must stay Cancelled.
        let mut r1 = test_reducer();
        r1.replace_baseline(
            make_idle_baseline(0, serde_json::Value::Null),
            SnapshotReplaceReason::Initial,
        );
        send_sync_turn_started(&mut r1, "2", 1, "t1");
        send_daemon(
            &mut r1,
            DaemonEvent::TurnCancelled(pt_wire::TurnCancelledDaemonEvent {
                prompt_id: "t1".into(),
                reason: "user cancelled".into(),
                subagent_handle: None,
                unknown_fields: BTreeMap::new(),
            }),
        );
        send_sync_json(
            &mut r1,
            "3",
            serde_json::json!({
                "type": "turn_completed",
                "generation": 1,
                "prompt_id": "t1"
            }),
        );
        assert!(matches!(
            get_turn(&r1, "t1").completion,
            TurnCompletionState::Cancelled { .. }
        ));
        assert_eq!(
            r1.activity_machine().non_success_turn_outcome("t1"),
            Some(&TurnOutcomeClass::Cancelled)
        );

        let mut cancel_baseline = make_idle_baseline(0, serde_json::Value::Null);
        cancel_baseline.sync.value.history.total_items = 1;
        cancel_baseline.post_history_sync = Some(cancel_baseline.sync.value.clone());
        cancel_baseline
            .history_items
            .push(make_user_history_item(0, "t1", "cancel me", vec![]));
        let mut r1_reopened = test_reducer();
        r1_reopened.seed_activity_machine(r1.activity_machine().clone());
        r1_reopened.replace_baseline(cancel_baseline, SnapshotReplaceReason::Initial);
        assert!(
            matches!(
                get_turn(&r1_reopened, "t1").completion,
                TurnCompletionState::Cancelled { .. }
            ),
            "rebuilt turn after ignored sync completion must stay Cancelled, got {:?}",
            get_turn(&r1_reopened, "t1").completion
        );
        assert!(!r1_reopened.activity().unread_completion);

        // Case 2: DaemonEvent::HarnessError -> ignored sync TurnCompleted -> fresh reducer handoff
        // without a public TurnOutcomeV1 must stay Failed.
        let mut r2 = test_reducer();
        r2.replace_baseline(
            make_idle_baseline(0, serde_json::Value::Null),
            SnapshotReplaceReason::Initial,
        );
        send_sync_turn_started(&mut r2, "2", 1, "t2");
        send_daemon(
            &mut r2,
            DaemonEvent::HarnessError(pt_wire::HarnessErrorDaemonEvent {
                prompt_id: "t2".into(),
                reason: "daemon private crash".into(),
                subagent_handle: None,
                unknown_fields: BTreeMap::new(),
            }),
        );
        send_sync_json(
            &mut r2,
            "3",
            serde_json::json!({
                "type": "turn_completed",
                "generation": 1,
                "prompt_id": "t2"
            }),
        );
        assert!(matches!(
            get_turn(&r2, "t2").completion,
            TurnCompletionState::Failed { ref error_message, .. } if error_message == "daemon private crash"
        ));
        assert_eq!(
            r2.activity_machine().non_success_turn_outcome("t2"),
            Some(&TurnOutcomeClass::Failed {
                message: "daemon private crash".into(),
            })
        );

        let mut fail_baseline = make_idle_baseline(0, serde_json::Value::Null);
        fail_baseline.sync.value.history.total_items = 1;
        fail_baseline.post_history_sync = Some(fail_baseline.sync.value.clone());
        fail_baseline
            .history_items
            .push(make_user_history_item(0, "t2", "fail me", vec![]));
        let mut r2_reopened = test_reducer();
        r2_reopened.seed_activity_machine(r2.activity_machine().clone());
        r2_reopened.replace_baseline(fail_baseline, SnapshotReplaceReason::Initial);
        assert!(
            matches!(
                get_turn(&r2_reopened, "t2").completion,
                TurnCompletionState::Failed { ref error_message, .. } if error_message == "daemon private crash"
            ),
            "rebuilt turn after ignored sync completion must stay Failed, got {:?}",
            get_turn(&r2_reopened, "t2").completion
        );
        assert!(r2_reopened.activity().unread_error);
        assert!(!r2_reopened.activity().unread_completion);
    }

    #[test]
    fn delayed_daemon_failure_and_cancel_override_inferred_idle_completion() {
        // Ordering 1: inferred idle completion first, delayed authoritative HarnessError /
        // TurnCancelled second.
        for is_failure in [true, false] {
            let mut r = test_reducer();
            r.replace_baseline(
                make_idle_baseline(0, serde_json::Value::Null),
                SnapshotReplaceReason::Initial,
            );
            send_sync_turn_started(&mut r, "2", 1, "t1");
            let mut baseline = make_idle_baseline(0, serde_json::Value::Null);
            baseline.sync.value.history.total_items = 1;
            baseline.post_history_sync = Some(baseline.sync.value.clone());
            baseline
                .history_items
                .push(make_user_history_item(0, "t1", "hi", vec![]));
            r.replace_baseline(baseline.clone(), SnapshotReplaceReason::Resync);
            assert!(r.activity().unread_completion);
            assert!(!r.activity().unread_error);

            if is_failure {
                send_daemon(
                    &mut r,
                    DaemonEvent::HarnessError(pt_wire::HarnessErrorDaemonEvent {
                        prompt_id: "t1".into(),
                        reason: "delayed crash".into(),
                        subagent_handle: None,
                        unknown_fields: BTreeMap::new(),
                    }),
                );
                assert!(!r.activity().unread_completion);
                assert!(r.activity().unread_error);
                assert_eq!(
                    r.activity().error_domains.turn.as_deref(),
                    Some("delayed crash")
                );
                assert!(matches!(
                    get_turn(&r, "t1").completion,
                    TurnCompletionState::Failed { .. }
                ));
            } else {
                send_daemon(
                    &mut r,
                    DaemonEvent::TurnCancelled(pt_wire::TurnCancelledDaemonEvent {
                        prompt_id: "t1".into(),
                        reason: "user_cancelled".into(),
                        subagent_handle: None,
                        unknown_fields: BTreeMap::new(),
                    }),
                );
                assert!(!r.activity().unread_completion);
                assert!(!r.activity().unread_error);
                assert!(matches!(
                    get_turn(&r, "t1").completion,
                    TurnCompletionState::Cancelled { .. }
                ));
            }

            // Subsequent idle baseline without public outcome preserves the corrected state.
            r.replace_baseline(baseline, SnapshotReplaceReason::Resync);
            assert!(!r.activity().unread_completion);
            if is_failure {
                assert!(r.activity().unread_error);
                assert!(matches!(
                    get_turn(&r, "t1").completion,
                    TurnCompletionState::Failed { .. }
                ));
            } else {
                assert!(!r.activity().unread_error);
                assert!(matches!(
                    get_turn(&r, "t1").completion,
                    TurnCompletionState::Cancelled { .. }
                ));
            }
        }

        // Ordering 2: authoritative HarnessError / TurnCancelled first, idle baseline second.
        for is_failure in [true, false] {
            let mut r = test_reducer();
            r.replace_baseline(
                make_idle_baseline(0, serde_json::Value::Null),
                SnapshotReplaceReason::Initial,
            );
            send_sync_turn_started(&mut r, "2", 1, "t1");
            if is_failure {
                send_daemon(
                    &mut r,
                    DaemonEvent::HarnessError(pt_wire::HarnessErrorDaemonEvent {
                        prompt_id: "t1".into(),
                        reason: "early crash".into(),
                        subagent_handle: None,
                        unknown_fields: BTreeMap::new(),
                    }),
                );
            } else {
                send_daemon(
                    &mut r,
                    DaemonEvent::TurnCancelled(pt_wire::TurnCancelledDaemonEvent {
                        prompt_id: "t1".into(),
                        reason: "user_cancelled".into(),
                        subagent_handle: None,
                        unknown_fields: BTreeMap::new(),
                    }),
                );
            }
            let mut baseline = make_idle_baseline(0, serde_json::Value::Null);
            baseline.sync.value.history.total_items = 1;
            baseline.post_history_sync = Some(baseline.sync.value.clone());
            baseline
                .history_items
                .push(make_user_history_item(0, "t1", "hi", vec![]));
            r.replace_baseline(baseline, SnapshotReplaceReason::Resync);
            assert!(!r.activity().unread_completion);
            assert_eq!(r.activity().unread_error, is_failure);
            if is_failure {
                assert_eq!(
                    r.activity().error_domains.turn.as_deref(),
                    Some("early crash")
                );
                assert!(matches!(
                    get_turn(&r, "t1").completion,
                    TurnCompletionState::Failed { .. }
                ));
            } else {
                assert!(matches!(
                    get_turn(&r, "t1").completion,
                    TurnCompletionState::Cancelled { .. }
                ));
            }
        }
    }

    #[test]
    fn tracker_seeded_idle_baseline_finalizes_history_without_outcome() {
        let mut r = test_reducer();
        r.seed_activity_machine(SessionActivityMachine::new());
        let mut baseline = make_idle_baseline(0, serde_json::Value::Null);
        baseline.sync.value.history.total_items = 2;
        baseline.post_history_sync = Some(baseline.sync.value.clone());
        baseline.history_items = vec![
            make_user_history_item(0, "t1", "Hello", Vec::new()),
            serde_json::from_value(serde_json::json!({
                "raw_index": 1,
                "lineage": "main",
                "prompt_id": "t1",
                "emitted_at": "2026-12-19T20:00:05Z",
                "attribution": { "provenance": "model", "secret_coverage": "none" },
                "body": { "type": "assistant_message", "blocks": [text_block("Hi")] }
            }))
            .expect("assistant history item"),
        ];

        let _ = r.replace_baseline(baseline, SnapshotReplaceReason::Initial);

        assert!(matches!(
            get_turn(&r, "t1").completion,
            TurnCompletionState::CompletedCollapsed {
                duration_ms: Some(5_000),
                ..
            }
        ));
        assert!(r.activity_machine().is_turn_finalized("t1"));
        assert!(!r.activity().unread_completion);
    }

    #[test]
    fn resync_does_not_infer_completion_for_unresolved_pending_turn_in_transcript() {
        fn make_user_item(raw_index: u64, prompt_id: &str) -> PublicHistoryItemV1 {
            serde_json::from_value(serde_json::json!({
                "raw_index": raw_index,
                "lineage": "main",
                "prompt_id": prompt_id,
                "emitted_at": "2026-12-20T12:00:00Z",
                "attribution": { "provenance": "user", "secret_coverage": "none" },
                "body": {
                    "type": "user_message",
                    "content": { "text": format!("Prompt {prompt_id}"), "truncated": false },
                    "attachments": []
                }
            }))
            .expect("user history item")
        }
        fn make_outcome_item(raw_index: u64, prompt_id: &str, outcome: &str) -> PublicHistoryItemV1 {
            PublicHistoryItemV1 {
                raw_index,
                lineage: "main".into(),
                attribution: pt_wire::PublicAttributionV1 {
                    facet: None,
                    model: None,
                    provenance: "assistant".into(),
                    secret_coverage: "none".into(),
                    unknown_fields: BTreeMap::new(),
                },
                prompt_id: Some(prompt_id.into()),
                emitted_at: Some("2026-12-20T12:00:05Z".into()),
                body: PublicHistoryBodyV1::TurnOutcomeV1(pt_wire::PublicTurnOutcomeBodyV1 {
                    prompt_id: prompt_id.into(),
                    outcome: outcome.into(),
                    ended_at: "2026-12-20T12:00:05Z".into(),
                    superseded_by: None,
                    unknown_fields: BTreeMap::new(),
                }),
                unknown_fields: BTreeMap::new(),
            }
        }

        let mut r = test_reducer();
        let _ = r.replace_baseline(
            make_idle_baseline(0, serde_json::Value::Null),
            SnapshotReplaceReason::Initial,
        );
        send_sync_turn_started(&mut r, "2", 1, "t1");
        assert!(r.activity().turn_in_flight);

        // Resync when /sync is idle and /history is truncated (incomplete) without TurnOutcomeV1.
        // Activity machine keeps t1 pending, and transcript must NOT infer CompletedCollapsed.
        let mut resync_pending = make_idle_baseline(0, serde_json::Value::Null);
        resync_pending.history_items.push(make_user_item(0, "t1"));
        resync_pending.history_truncation = Some(BaselineHistoryTruncation {
            loaded_items: 1,
            total_items: Some(2),
            max_pages: 1,
            continuation_token: "more".into(),
        });
        let _ = r.replace_baseline(resync_pending, SnapshotReplaceReason::Resync);

        assert!(r.activity_machine().is_outcome_pending());
        assert_eq!(r.activity_machine().pending_outcome_turn_id(), Some("t1"));
        assert!(r.activity().turn_in_flight);
        assert!(!r.activity().unread_completion);
        let turn_pending = r
            .snapshot()
            .transcript
            .into_iter()
            .find_map(|item| match item {
                TranscriptItem::Turn(t) if t.turn_id == "t1" => Some(t),
                _ => None,
            })
            .expect("t1 in transcript");
        assert!(
            matches!(turn_pending.completion, TurnCompletionState::InProgress { .. }),
            "unresolved pending turn must stay InProgress, got {:?}",
            turn_pending.completion
        );

        // When the confirmed failed outcome arrives via incremental history, transcript derives
        // Failed directly from TurnOutcomeV1 and settles activity state.
        let page = pt_wire::PublicHistoryPageV1 {
            checkpoint_id: "cp-1".into(),
            expires_at: "2099-01-01T00:00:00Z".into(),
            items: vec![make_outcome_item(1, "t1", "failed")],
            total_items: 2,
            next_page: None,
            truncated: false,
            unknown_fields: BTreeMap::new(),
        };
        let _ = r.apply_history_page_incremental(&page, &[]);
        assert!(!r.activity_machine().is_outcome_pending());
        assert!(!r.activity().turn_in_flight);
        assert!(r.activity().unread_error);
        let turn_failed = r
            .snapshot()
            .transcript
            .into_iter()
            .find_map(|item| match item {
                TranscriptItem::Turn(t) if t.turn_id == "t1" => Some(t),
                _ => None,
            })
            .expect("t1 in transcript");
        assert!(
            matches!(turn_failed.completion, TurnCompletionState::Failed { .. }),
            "confirmed failed outcome must set Failed completion, got {:?}",
            turn_failed.completion
        );

        // Resync where /sync still reports t2 active while /history already has t2's outcome
        // must settle t2 cleanly instead of resurrecting it.
        send_sync_turn_started(&mut r, "3", 2, "t2");
        let mut resync_race = make_idle_baseline(0, serde_json::Value::Null);
        resync_race.sync.value.turn = Some(pt_wire::PublicTurnStateV1 {
            generation: 2,
            phase: "streaming".into(),
            prompt_id: Some("t2".into()),
            cancel_requested: false,
            retry: None,
            unknown_fields: BTreeMap::new(),
        });
        resync_race.state.value.turn_in_flight = true;
        resync_race.history_items.push(make_user_item(0, "t1"));
        resync_race
            .history_items
            .push(make_outcome_item(1, "t1", "failed"));
        resync_race.history_items.push(make_user_item(2, "t2"));
        resync_race
            .history_items
            .push(make_outcome_item(3, "t2", "completed"));
        let _ = r.replace_baseline(resync_race, SnapshotReplaceReason::Resync);
        assert!(!r.activity().turn_in_flight);
        assert!(r.activity().unread_completion);
        assert_eq!(r.activity_machine().active_turn_id(), None);
    }

    #[test]
    fn initial_anonymous_in_flight_turn_does_not_seed_unresolved_prompt_as_finalized() {
        fn make_user_item(raw_index: u64, prompt_id: &str) -> PublicHistoryItemV1 {
            serde_json::from_value(serde_json::json!({
                "raw_index": raw_index,
                "lineage": "main",
                "prompt_id": prompt_id,
                "emitted_at": "2026-12-20T12:00:00Z",
                "attribution": { "provenance": "user", "secret_coverage": "none" },
                "body": {
                    "type": "user_message",
                    "content": { "text": format!("Prompt {prompt_id}"), "truncated": false },
                    "attachments": []
                }
            }))
            .expect("user history item")
        }
        fn make_outcome_item(raw_index: u64, prompt_id: &str, outcome: &str) -> PublicHistoryItemV1 {
            PublicHistoryItemV1 {
                raw_index,
                lineage: "main".into(),
                attribution: pt_wire::PublicAttributionV1 {
                    facet: None,
                    model: None,
                    provenance: "assistant".into(),
                    secret_coverage: "none".into(),
                    unknown_fields: BTreeMap::new(),
                },
                prompt_id: Some(prompt_id.into()),
                emitted_at: Some("2026-12-20T12:00:05Z".into()),
                body: PublicHistoryBodyV1::TurnOutcomeV1(pt_wire::PublicTurnOutcomeBodyV1 {
                    prompt_id: prompt_id.into(),
                    outcome: outcome.into(),
                    ended_at: "2026-12-20T12:00:05Z".into(),
                    superseded_by: None,
                    unknown_fields: BTreeMap::new(),
                }),
                unknown_fields: BTreeMap::new(),
            }
        }

        // Initial baseline where /state reports turn_in_flight=true, /sync has no active turn
        // (anonymous in-flight), and /history has completed t1 plus unresolved candidate t2.
        let mut r = test_reducer();
        let mut initial = make_idle_baseline(0, serde_json::Value::Null);
        initial.state.value.turn_in_flight = true;
        initial.history_items.push(make_user_item(0, "t1"));
        initial
            .history_items
            .push(make_outcome_item(1, "t1", "completed"));
        initial.history_items.push(make_user_item(2, "t2"));
        let _ = r.replace_baseline(initial, SnapshotReplaceReason::Initial);

        assert!(r.activity().turn_in_flight);
        assert!(r.activity_machine().is_turn_finalized("t1"));
        assert!(
            !r.activity_machine().is_turn_finalized("t2"),
            "unresolved candidate t2 must not be seeded as finalized while anonymous turn is in flight"
        );
        let t2_initial = r
            .snapshot()
            .transcript
            .into_iter()
            .find_map(|item| match item {
                TranscriptItem::Turn(t) if t.turn_id == "t2" => Some(t),
                _ => None,
            })
            .expect("t2 in transcript");
        assert!(
            matches!(t2_initial.completion, TurnCompletionState::InProgress { .. }),
            "unresolved candidate t2 must stay InProgress, got {:?}",
            t2_initial.completion
        );

        // When t2's TurnOutcomeV1 arrives, the anonymous in-flight turn must settle cleanly.
        let page = pt_wire::PublicHistoryPageV1 {
            checkpoint_id: "cp-anon".into(),
            expires_at: "2099-01-01T00:00:00Z".into(),
            items: vec![make_outcome_item(3, "t2", "completed")],
            total_items: 4,
            next_page: None,
            truncated: false,
            unknown_fields: BTreeMap::new(),
        };
        let _ = r.apply_history_page_incremental(&page, &[]);

        assert!(!r.activity().turn_in_flight);
        assert!(!r.activity_machine().is_outcome_pending());
        assert!(r.activity().unread_completion);
        assert!(r.activity_machine().is_turn_finalized("t2"));
    }

    #[test]
    fn resync_with_stale_sync_does_not_recreate_already_finalized_turn_as_in_progress() {
        fn make_user_item(raw_index: u64, prompt_id: &str) -> PublicHistoryItemV1 {
            serde_json::from_value(serde_json::json!({
                "raw_index": raw_index,
                "lineage": "main",
                "prompt_id": prompt_id,
                "emitted_at": "2026-12-20T12:00:00Z",
                "attribution": { "provenance": "user", "secret_coverage": "none" },
                "body": {
                    "type": "user_message",
                    "content": { "text": format!("Prompt {prompt_id}"), "truncated": false },
                    "attachments": []
                }
            }))
            .expect("user history item")
        }
        fn make_outcome_item(raw_index: u64, prompt_id: &str, outcome: &str) -> PublicHistoryItemV1 {
            PublicHistoryItemV1 {
                raw_index,
                lineage: "main".into(),
                attribution: pt_wire::PublicAttributionV1 {
                    facet: None,
                    model: None,
                    provenance: "assistant".into(),
                    secret_coverage: "none".into(),
                    unknown_fields: BTreeMap::new(),
                },
                prompt_id: Some(prompt_id.into()),
                emitted_at: Some("2026-12-20T12:00:05Z".into()),
                body: PublicHistoryBodyV1::TurnOutcomeV1(pt_wire::PublicTurnOutcomeBodyV1 {
                    prompt_id: prompt_id.into(),
                    outcome: outcome.into(),
                    ended_at: "2026-12-20T12:00:05Z".into(),
                    superseded_by: None,
                    unknown_fields: BTreeMap::new(),
                }),
                unknown_fields: BTreeMap::new(),
            }
        }

        let mut r = test_reducer();
        let _ = r.replace_baseline(
            make_idle_baseline(0, serde_json::Value::Null),
            SnapshotReplaceReason::Initial,
        );
        send_sync_turn_started(&mut r, "2", 1, "t1");
        let page = pt_wire::PublicHistoryPageV1 {
            checkpoint_id: "cp-1".into(),
            expires_at: "2099-01-01T00:00:00Z".into(),
            items: vec![
                make_user_item(0, "t1"),
                make_outcome_item(1, "t1", "completed"),
            ],
            total_items: 2,
            next_page: None,
            truncated: false,
            unknown_fields: BTreeMap::new(),
        };
        let _ = r.apply_history_page_incremental(&page, &[]);
        assert!(r.activity_machine().is_turn_finalized("t1"));
        assert!(!r.activity().turn_in_flight);

        // Stale resync: /sync still claims t1 is streaming, while fetched history lacks t1's
        // TurnOutcomeV1 (e.g. stale/truncated snapshot). Both activity and transcript must agree
        // that t1 is already finalized and NOT in-progress.
        let mut stale_resync = make_idle_baseline(0, serde_json::Value::Null);
        stale_resync.sync.value.turn = Some(pt_wire::PublicTurnStateV1 {
            generation: 1,
            phase: "streaming".into(),
            prompt_id: Some("t1".into()),
            cancel_requested: false,
            retry: None,
            unknown_fields: BTreeMap::new(),
        });
        stale_resync.state.value.turn_in_flight = true;
        stale_resync.history_items.push(make_user_item(0, "t1"));
        let _ = r.replace_baseline(stale_resync, SnapshotReplaceReason::Resync);

        assert!(!r.activity().turn_in_flight);
        assert_eq!(r.activity_machine().active_turn_id(), None);
        let t1 = r
            .snapshot()
            .transcript
            .into_iter()
            .find_map(|item| match item {
                TranscriptItem::Turn(t) if t.turn_id == "t1" => Some(t),
                _ => None,
            })
            .expect("t1 in transcript");
        assert!(
            !matches!(t1.completion, TurnCompletionState::InProgress { .. }),
            "stale /sync must not recreate already-finalized turn as InProgress, got {:?}",
            t1.completion
        );
    }

    #[test]
    fn surviving_turns_retains_evicted_turn_identities_for_evidence_validation() {
        fn make_user_item(raw_index: u64, prompt_id: &str) -> PublicHistoryItemV1 {
            serde_json::from_value(serde_json::json!({
                "raw_index": raw_index,
                "lineage": "main",
                "prompt_id": prompt_id,
                "emitted_at": "2026-12-20T12:00:00Z",
                "attribution": { "provenance": "user", "secret_coverage": "none" },
                "body": {
                    "type": "user_message",
                    "content": { "text": format!("Prompt {prompt_id}"), "truncated": false },
                    "attachments": []
                }
            }))
            .expect("user history item")
        }
        fn make_outcome_item(raw_index: u64, prompt_id: &str, outcome: &str) -> PublicHistoryItemV1 {
            PublicHistoryItemV1 {
                raw_index,
                lineage: "main".into(),
                attribution: pt_wire::PublicAttributionV1 {
                    facet: None,
                    model: None,
                    provenance: "assistant".into(),
                    secret_coverage: "none".into(),
                    unknown_fields: BTreeMap::new(),
                },
                prompt_id: Some(prompt_id.into()),
                emitted_at: Some("2026-12-20T12:00:05Z".into()),
                body: PublicHistoryBodyV1::TurnOutcomeV1(pt_wire::PublicTurnOutcomeBodyV1 {
                    prompt_id: prompt_id.into(),
                    outcome: outcome.into(),
                    ended_at: "2026-12-20T12:00:05Z".into(),
                    superseded_by: None,
                    unknown_fields: BTreeMap::new(),
                }),
                unknown_fields: BTreeMap::new(),
            }
        }

        let mut r = test_reducer();
        r.set_max_retained_turns(2);
        let mut baseline = make_idle_baseline(0, serde_json::Value::Null);
        for idx in 0..5u64 {
            let pid = format!("p{idx}-branch-b");
            baseline.history_items.push(make_user_item(idx * 2, &pid));
            baseline
                .history_items
                .push(make_outcome_item(idx * 2 + 1, &pid, "completed"));
        }
        let _ = r.replace_baseline(baseline, SnapshotReplaceReason::Initial);

        assert_eq!(r.evicted_turn_count(), 3);
        assert_eq!(
            r.surviving_turns(),
            vec![
                (0, Some("p0-branch-b".to_string())),
                (1, Some("p1-branch-b".to_string())),
                (2, Some("p2-branch-b".to_string())),
                (3, Some("p3-branch-b".to_string())),
                (4, Some("p4-branch-b".to_string())),
            ],
            "surviving_turns must retain compact (logical_turn_index, prompt_id) for evicted turns"
        );

        // Replacing baseline with a shorter rewound session must reset evicted turn identities.
        let mut rewound = make_idle_baseline(0, serde_json::Value::Null);
        rewound.history_items.push(make_user_item(0, "p0-branch-c"));
        rewound
            .history_items
            .push(make_outcome_item(1, "p0-branch-c", "completed"));
        let _ = r.replace_baseline(rewound, SnapshotReplaceReason::Rewind);

        assert_eq!(r.evicted_turn_count(), 0);
        assert_eq!(
            r.surviving_turns(),
            vec![(0, Some("p0-branch-c".to_string()))]
        );
    }

    #[test]
    fn h1_project_subagent_page_decodes_raw_messages_and_surfaces_malformed_unknowns() {
        let raw = vec![
            serde_json::json!({
                "type": "subagent_spawn",
                "emitted_at": "2026-12-24T10:00:00Z",
                "handle": "worker:1",
                "subagent_type": "reviewer",
                "model": "anthropic/claude-sonnet-4-5"
            }),
            serde_json::json!({
                "type": "user",
                "prompt_id": "p-1",
                "emitted_at": "2026-12-24T10:00:01Z",
                "content": "Review the diff"
            }),
            serde_json::json!({
                "type": "assistant",
                "prompt_id": "p-1",
                "emitted_at": "2026-12-24T10:00:02Z",
                "blocks": [
                    { "type": "text", "text": "Looks good." }
                ]
            }),
            serde_json::json!({
                "type": "turn_outcome_v1",
                "prompt_id": "p-1",
                "outcome": "completed",
                "ended_at": "2026-12-24T10:00:03Z"
            }),
            serde_json::json!({
                "type": "future_unknown_message",
                "emitted_at": "2026-12-24T10:00:04Z",
                "env": { "SECRET_TOKEN": "sk-secret-subagent" }
            }),
            serde_json::json!({
                "type": "user",
                "emitted_at": "2026-12-24T10:00:05Z"
            }),
        ];

        let page = project_subagent_page("worker:1", &raw, 10, true);
        assert_eq!(page.handle, "worker:1");
        assert_eq!(page.offset, 10);
        assert!(page.truncated);
        assert_eq!(page.message_count, 6);
        assert_eq!(page.model.as_deref(), Some("anthropic/claude-sonnet-4-5"));
        assert_eq!(page.subagent_type.as_deref(), Some("reviewer"));
        assert_eq!(page.status, "completed");

        let turns: Vec<_> = page
            .items
            .iter()
            .filter_map(|item| match item {
                TranscriptItem::Turn(t) => Some(t),
                _ => None,
            })
            .collect();
        assert_eq!(turns.len(), 1);
        assert_eq!(turns[0].final_answer_markdown.as_deref(), Some("Looks good."));

        let unknowns: Vec<_> = page
            .items
            .iter()
            .filter_map(|item| match item {
                TranscriptItem::UnknownWire { diagnostic } => Some(diagnostic),
                _ => None,
            })
            .collect();
        assert_eq!(unknowns.len(), 2, "must surface both unknown variant and malformed message");
        assert_eq!(unknowns[0].reason, pt_wire::UnknownWireReason::UnknownVariant);
        assert!(!unknowns[0].raw_json.contains("sk-secret-subagent"));
        assert_eq!(unknowns[1].reason, pt_wire::UnknownWireReason::DecodeError);
    }

    #[test]
    fn m8_catalog_projects_0106_model_groups_and_reasoning_capabilities() {
        let mut r = test_reducer();
        let mut baseline = make_idle_baseline(0, serde_json::Value::Null);
        baseline.state.value.available_models = serde_json::from_value(serde_json::json!([
            {
                "name": "anthropic/claude-sonnet-4-5",
                "label": "Claude Sonnet 4.5",
                "reasoning": {
                    "type": "effort",
                    "effort_set": "anthropic",
                    "levels": ["low", "medium", "high"],
                    "default_level": "medium",
                    "can_disable": true
                }
            },
            {
                "name": "openai/o3-thinking",
                "label": "O3 Thinking",
                "reasoning": {
                    "type": "thinking",
                    "can_disable": false
                }
            }
        ]))
        .expect("valid 0.10.6 available_models");
        baseline.state.value.model_groups = Some(
            serde_json::from_value(serde_json::json!({
                "version": 1,
                "generation": 7,
                "groups": [
                    {
                        "name": "fast",
                        "candidates": ["anthropic/claude-sonnet-4-5", "openai/o3-thinking"]
                    }
                ]
            }))
            .expect("valid 0.10.6 ModelGroupCatalogV1"),
        );
        baseline.daemon_state.value.models = serde_json::from_value(serde_json::json!([
            {
                "name": "anthropic/claude-sonnet-4-5",
                "label": "Claude Sonnet 4.5",
                "provider": "anthropic",
                "api_type": "messages",
                "reasoning_capability": {
                    "type": "effort",
                    "effort_set": "anthropic",
                    "levels": ["low", "medium", "high"],
                    "default_level": "medium",
                    "can_disable": true
                }
            },
            {
                "name": "openai/o3-thinking",
                "label": "O3 Thinking",
                "provider": "openai",
                "api_type": "responses"
            }
        ]))
        .expect("valid 0.10.6 DaemonCatalogModelV1 list");
        let _ = r.replace_baseline(baseline, SnapshotReplaceReason::Initial);

        let catalog = r.catalog();
        assert_eq!(catalog.models.len(), 2);
        assert_eq!(catalog.models[0].locator, "anthropic/claude-sonnet-4-5");
        assert_eq!(catalog.models[0].provider.as_deref(), Some("anthropic"));
        assert_eq!(
            catalog.models[0].reasoning_efforts,
            Some(vec!["low".into(), "medium".into(), "high".into()])
        );
        assert_eq!(catalog.models[0].default_reasoning.as_deref(), Some("medium"));
        assert_eq!(catalog.models[0].can_disable, Some(true));

        // Second model falls back to available_models.reasoning (Thinking { can_disable: false }).
        assert_eq!(catalog.models[1].locator, "openai/o3-thinking");
        assert_eq!(catalog.models[1].reasoning_efforts, None);
        assert_eq!(catalog.models[1].can_disable, Some(false));

        assert_eq!(catalog.model_groups.len(), 1);
        assert_eq!(catalog.model_groups[0].name, "fast");
        assert_eq!(
            catalog.model_groups[0].members,
            Some(vec![
                "anthropic/claude-sonnet-4-5".to_string(),
                "openai/o3-thinking".to_string()
            ])
        );
    }

    #[test]
    fn unknown_interrogative_preserves_raw_event_without_flattening_unknown_fields() {
        let raw_event = serde_json::json!({
            "type": "interrogative",
            "interrogative_id": "req-future-1",
            "prompt_id": "prompt-99",
            "interrogative_type": "budget_approval",
            "question": "Approve extra $25 spend?",
            "text": "Original wire text field",
            "title": { "nested": "non-string-title" },
            "questions": [{ "id": "spoof", "question": "Spoofed wizard?", "mode": "text" }],
            "plan_text": "# Spoofed plan",
            "estimated_cost_usd": 25.5,
            "budget_context": {
                "scope": "workspace",
                "currency": "USD"
            }
        });
        let daemon_event: DaemonEvent =
            serde_json::from_value(raw_event).expect("decode unknown interrogative event");
        let pending = pending_interrogative_from_event(&daemon_event, Some("2026-12-24T14:00:00Z"))
            .expect("project unknown interrogative");

        assert_eq!(pending.id, "req-future-1");
        assert_eq!(pending.kind, InterrogativeKindTag::Unknown);
        assert_eq!(
            pending.question.as_deref(),
            Some("Approve extra $25 spend?")
        );
        // Normalized display fields stay top-level.
        assert_eq!(
            pending.payload.get("interrogative_type").and_then(|v| v.as_str()),
            Some("budget_approval")
        );
        assert_eq!(
            pending.payload.get("text").and_then(|v| v.as_str()),
            Some("Approve extra $25 spend?")
        );
        // Unknown wire fields are NOT flattened into top-level payload.
        assert!(pending.payload.get("questions").is_none());
        assert!(pending.payload.get("plan_text").is_none());
        assert!(pending.payload.get("title").is_none());
        assert!(pending.payload.get("estimated_cost_usd").is_none());
        assert!(pending.payload.get("budget_context").is_none());

        // Original wire fields (including colliding `text`) are preserved losslessly in `raw_event`.
        let inspected = pending
            .payload
            .get("raw_event")
            .expect("raw_event should be preserved for unknown interrogatives");
        assert_eq!(
            inspected.get("text").and_then(|v| v.as_str()),
            Some("Original wire text field")
        );
        assert_eq!(
            inspected.get("estimated_cost_usd").and_then(|v| v.as_f64()),
            Some(25.5)
        );
        assert_eq!(
            inspected
                .get("budget_context")
                .and_then(|v| v.get("scope"))
                .and_then(|v| v.as_str()),
            Some("workspace")
        );
        assert_eq!(
            inspected.get("plan_text").and_then(|v| v.as_str()),
            Some("# Spoofed plan")
        );
        assert!(inspected.get("questions").and_then(|v| v.as_array()).is_some());
    }

    #[test]
    fn unknown_structured_interrogative_type_preserves_full_wire_value() {
        let raw_event = serde_json::json!({
            "type": "interrogative",
            "interrogative_id": "req-future-structured",
            "prompt_id": "prompt-100",
            "interrogative_type": {
                "type": "budget_approval",
                "limit": 25
            },
            "question": "Approve structured budget limit?"
        });
        let daemon_event: DaemonEvent =
            serde_json::from_value(raw_event).expect("decode structured unknown interrogative");
        let pending = pending_interrogative_from_event(&daemon_event, None)
            .expect("project structured unknown interrogative");

        assert_eq!(pending.kind, InterrogativeKindTag::Unknown);
        assert_eq!(
            pending.payload.get("interrogative_type").and_then(|v| v.as_str()),
            Some("budget_approval")
        );
        let inspected = pending
            .payload
            .get("raw_event")
            .expect("raw_event should be present for structured unknown interrogative");
        assert_eq!(
            inspected.get("interrogative_type"),
            Some(&serde_json::json!({
                "type": "budget_approval",
                "limit": 25
            }))
        );
    }

    #[test]
    fn subagent_page_offset_namespaces_group_ids_and_marks_cumulative_only_at_zero() {
        let page0_raw = vec![
            serde_json::json!({
                "type": "user",
                "prompt_id": "p-group",
                "emitted_at": "2026-12-24T10:00:00Z",
                "content": "Check files"
            }),
            serde_json::json!({
                "type": "assistant",
                "prompt_id": "p-group",
                "emitted_at": "2026-12-24T10:00:01Z",
                "blocks": [
                    {
                        "type": "tool_use",
                        "id": "tu-1",
                        "name": "file_read",
                        "input": { "path": "a.rs" }
                    }
                ]
            }),
        ];
        let page1_raw = vec![serde_json::json!({
            "type": "assistant",
            "prompt_id": "p-group",
            "emitted_at": "2026-12-24T10:00:02Z",
            "blocks": [
                {
                    "type": "tool_use",
                    "id": "tu-2",
                    "name": "file_read",
                    "input": { "path": "b.rs" }
                }
            ]
        })];

        let p0 = project_subagent_page("sub-g", &page0_raw, 0, true);
        let p1 = project_subagent_page("sub-g", &page1_raw, 2, false);
        assert!(p0.cumulative);
        assert!(!p1.cumulative);

        let t0 = p0
            .items
            .iter()
            .find_map(|i| match i {
                TranscriptItem::Turn(t) => Some(t),
                _ => None,
            })
            .expect("page 0 turn");
        let t1 = p1
            .items
            .iter()
            .find_map(|i| match i {
                TranscriptItem::Turn(t) => Some(t),
                _ => None,
            })
            .expect("page 1 turn");

        assert_eq!(t0.activity_groups.len(), 1);
        assert_eq!(t1.activity_groups.len(), 1);
        assert_ne!(
            t0.activity_groups[0].group_id, t1.activity_groups[0].group_id,
            "independent page projections at different offsets must not collide on group_id"
        );
        assert!(t1.activity_groups[0].group_id.ends_with("-o2"));
        assert!(t1
            .content_order
            .as_deref()
            .unwrap_or_default()
            .iter()
            .any(|entry| matches!(
                entry,
                TurnContentOrderItem::ActivityGroup { group_id }
                    if group_id == &t1.activity_groups[0].group_id
            )));
    }

    #[test]
    fn apply_state_snapshot_updates_existing_pending_interrogative_payload() {
        let mut reducer = test_reducer();

        // Seed an existing permission interrogative with a registration timestamp and `echo FIRST`.
        let initial_event: DaemonEvent = serde_json::from_value(serde_json::json!({
            "type": "interrogative",
            "interrogative_id": "perm-1",
            "prompt_id": "prompt-1",
            "interrogative_type": "permission",
            "question": "Run shell command?",
            "permission_tool_call": {
                "tool_use_id": "tu-1",
                "tool_name": "Bash",
                "input": { "command": "echo FIRST" }
            },
            "permission_candidate_rule": {
                "candidate_rule_raw": "Bash(echo FIRST)",
                "candidate_rule_resolved_today": "Bash(echo FIRST)",
                "keep_targets": ["session", "project_local"],
                "default_target": "session",
                "floor_context": {}
            }
        }))
        .expect("decode initial permission interrogative");
        let initial_pending =
            pending_interrogative_from_event(&initial_event, Some("2026-12-24T15:00:00Z"))
                .expect("project initial permission interrogative");
        assert!(reducer.upsert_interrogative(initial_pending));

        // State snapshot refresh with the SAME interrogative_id and question,
        // but a different command (`echo SECOND`) and candidate rule.
        let updated_state: SessionStateSnapshot = serde_json::from_value(serde_json::json!({
            "session_id": "sess-turn-tracker",
            "active_facet": "default",
            "pending_interrogatives": [
                {
                    "type": "interrogative",
                    "interrogative_id": "perm-1",
                    "prompt_id": "prompt-1",
                    "interrogative_type": "permission",
                    "question": "Run shell command?",
                    "permission_tool_call": {
                        "tool_use_id": "tu-2",
                        "tool_name": "Bash",
                        "input": { "command": "echo SECOND" }
                    },
                    "permission_candidate_rule": {
                        "candidate_rule_raw": "Bash(echo SECOND)",
                        "candidate_rule_resolved_today": "Bash(echo SECOND)",
                        "keep_targets": ["session"],
                        "default_target": "session",
                        "floor_context": {}
                    }
                }
            ]
        }))
        .expect("decode updated SessionStateSnapshot");

        let events = reducer.apply_state_snapshot(updated_state.clone(), &[]);
        let emitted = events.iter().find_map(|event| match event {
            BridgeEvent::SessionInterrogativesUpdated { interrogatives, .. } => {
                Some(interrogatives)
            }
            _ => None,
        });
        let interrogatives =
            emitted.expect("state snapshot payload change must emit SessionInterrogativesUpdated");
        assert_eq!(interrogatives.len(), 1);
        let updated = &interrogatives[0];
        assert_eq!(updated.id, "perm-1");
        assert_eq!(
            updated.registered_at.as_deref(),
            Some("2026-12-24T15:00:00Z"),
            "existing registered_at should be preserved across snapshot refresh"
        );
        assert_eq!(
            updated
                .payload
                .get("permission_tool_call")
                .and_then(|v| v.get("input"))
                .and_then(|v| v.get("command"))
                .and_then(|v| v.as_str()),
            Some("echo SECOND")
        );
        assert_eq!(
            updated
                .payload
                .get("permission_candidate_rule")
                .and_then(|v| v.get("candidate_rule_raw"))
                .and_then(|v| v.as_str()),
            Some("Bash(echo SECOND)")
        );

        // Re-applying the identical snapshot should not emit a redundant interrogatives update.
        let repeat_events = reducer.apply_state_snapshot(updated_state, &[]);
        assert!(
            !repeat_events
                .iter()
                .any(|event| matches!(event, BridgeEvent::SessionInterrogativesUpdated { .. })),
            "unchanged snapshot refresh should not emit redundant SessionInterrogativesUpdated"
        );

        // A late preview record for the same ID must not clobber the full payload or question.
        let preview = pending_from_preview(
            "perm-1",
            "permission",
            None,
            Some("2026-12-24T15:05:00Z"),
        );
        assert!(
            !reducer.upsert_interrogative(preview),
            "preview arriving after full event with registered_at should be a no-op"
        );
        assert_eq!(
            reducer.interrogatives[0]
                .payload
                .get("permission_tool_call")
                .and_then(|v| v.get("input"))
                .and_then(|v| v.get("command"))
                .and_then(|v| v.as_str()),
            Some("echo SECOND")
        );
    }

    #[test]
    fn subagent_history_images_cross_pages_in_either_order() {
        let user = serde_json::json!({
            "type": "user", "prompt_id": "p", "content": "Look",
            "emitted_at": "2026-12-24T10:00:00Z"
        });
        let image = serde_json::json!({
            "type": "image_reference", "prompt_id": "p", "data": "iVBORw0KGgo=",
            "emitted_at": "2026-12-24T10:00:00Z", "media_type": "image/png",
            "file_size_bytes": 1024, "path": "shot.png"
        });
        for (first, second) in [(&user, &image), (&image, &user)] {
            let mut projector = SubagentHistoryProjector::new("sub");
            projector.apply_page(std::slice::from_ref(first), 0, true);
            let page = projector.apply_page(std::slice::from_ref(second), 1, false);
            let TranscriptItem::Turn(turn) = &page.items[0] else {
                panic!("expected user turn")
            };
            let prompt = turn.user_prompt.as_ref().unwrap();
            assert_eq!(prompt.images_count, Some(1));
            assert_eq!(prompt.attachments.len(), 1);
            assert_eq!(
                prompt.attachments[0].text_fallback.as_deref(),
                Some("shot.png")
            );
            assert!(projector.image_refs_by_prompt.is_empty());
        }
    }

    #[test]
    fn subagent_history_standalone_results_preserve_error_and_richer_output() {
        let message = |result| {
            serde_json::json!({
                "type": "tool_result", "prompt_id": "p", "emitted_at": "2026-12-24T10:00:01Z",
                "results": [result]
            })
        };
        let failure = message(serde_json::json!({
            "tool_use_id": "tu", "content": {"text": "full failure details"}, "is_error": true
        }));
        for is_error in [None, Some(false)] {
            let mut result = serde_json::json!({"tool_use_id": "tu", "content": {"text": "short"}});
            if let Some(flag) = is_error {
                result["is_error"] = serde_json::json!(flag);
            }
            let duplicate = message(result);
            let page = project_subagent_page("sub", std::slice::from_ref(&duplicate), 2, false);
            let update = &page.unmatched_tool_results[0];
            assert_eq!(update.is_error, is_error);
            let wire = serde_json::to_value(update).unwrap();
            assert_eq!(
                wire.get("is_error"),
                is_error.map(serde_json::Value::Bool).as_ref()
            );

            let combined = project_subagent_page("sub", &[failure.clone(), duplicate], 1, false);
            assert_eq!(combined.unmatched_tool_results.len(), 1);
            let resolved = &combined.unmatched_tool_results[0];
            assert_eq!(resolved.is_error, Some(true));
            assert_eq!(
                resolved.output_text.as_deref(),
                Some("full failure details")
            );
        }
    }

    #[test]
    fn subagent_history_counts_retained_cwd_capacity() {
        let mut projector = SubagentHistoryProjector::new("sub");
        projector.reducer.cwd_stack = Vec::new();
        projector.reducer.tracked_cwd = String::new();
        let baseline = projector.approx_bytes();
        let mut stack = Vec::with_capacity(16);
        stack.push(String::with_capacity(4096));
        stack.push(String::with_capacity(8192));
        let stack_bytes = stack.capacity() * std::mem::size_of::<String>()
            + stack.iter().map(String::capacity).sum::<usize>();
        projector.reducer.cwd_stack = stack;
        assert_eq!(projector.approx_bytes(), baseline + stack_bytes);

        projector.reducer.tracked_cwd.reserve(2048);
        assert_eq!(
            projector.approx_bytes(),
            baseline + stack_bytes + projector.reducer.tracked_cwd.capacity()
        );
    }

    #[test]
    fn subagent_history_counts_both_retained_tool_inputs_and_outputs() {
        let mut projector = SubagentHistoryProjector::new("sub");
        let input = "i".repeat(100_000);
        let output = "o".repeat(200_000);
        projector.apply_page(&[
            serde_json::json!({
                "type": "assistant", "prompt_id": "p", "emitted_at": "2026-12-24T10:00:00Z",
                "blocks": [{"type": "tool_use", "id": "tu", "name": "custom", "input": {"data": input}}]
            }),
            serde_json::json!({
                "type": "tool_result", "prompt_id": "p", "emitted_at": "2026-12-24T10:00:01Z",
                "results": [{"tool_use_id": "tu", "content": {"text": output}, "is_error": false}]
            }),
        ], 0, false);
        assert!(projector.approx_bytes() >= 2 * (input.len() + output.len()));
    }

    #[test]
    fn subagent_history_projector_incremental_pages_match_full_projection() {
        let all_raw = vec![
            serde_json::json!({
                "type": "subagent_spawn",
                "emitted_at": "2026-12-24T10:00:00Z",
                "handle": "sub-inc",
                "model": "claude-sonnet-4",
                "subagent_type": "research"
            }),
            serde_json::json!({
                "type": "image_reference",
                "data": "iVBORw0KGgo=",
                "emitted_at": "2026-12-24T10:00:00Z",
                "prompt_id": "p-inc",
                "media_type": "image/png",
                "file_size_bytes": 1024,
                "path": "/tmp/diagram.png"
            }),
            serde_json::json!({
                "type": "user",
                "prompt_id": "p-inc",
                "emitted_at": "2026-12-24T10:00:01Z",
                "content": "Inspect diagram and file"
            }),
            serde_json::json!({
                "type": "assistant",
                "prompt_id": "p-inc",
                "emitted_at": "2026-12-24T10:00:02Z",
                "blocks": [
                    {
                        "type": "tool_use",
                        "id": "tu-1",
                        "name": "file_read",
                        "input": { "path": "src/main.rs" }
                    }
                ]
            }),
            serde_json::json!({
                "type": "tool_result",
                "prompt_id": "p-inc",
                "emitted_at": "2026-12-24T10:00:03Z",
                "results": [
                    {
                        "tool_use_id": "tu-1",
                        "content": { "text": "fn main() {}" },
                        "is_error": false
                    }
                ]
            }),
            serde_json::json!({
                "type": "assistant",
                "prompt_id": "p-inc",
                "emitted_at": "2026-12-24T10:00:05Z",
                "blocks": [
                    { "type": "text", "text": "Looks good." }
                ]
            }),
            serde_json::json!({
                "type": "subagent_complete",
                "emitted_at": "2026-12-24T10:00:06Z",
                "handle": "sub-inc",
                "outcome": { "type": "completed" },
                "result_summary": "Looks good."
            }),
        ];

        let expected = project_subagent_history("sub-inc", &all_raw);

        let mut projector = SubagentHistoryProjector::new("sub-inc");
        let initial_bytes = projector.approx_bytes();
        let p0 = projector.apply_page(&all_raw[0..2], 0, true);
        assert!(p0.cumulative);
        assert!(!p0.unchanged);
        assert_eq!(p0.offset, 0);
        assert_eq!(p0.message_count, 2);
        assert_eq!(projector.next_offset(), 2);
        assert!(projector.approx_bytes() > initial_bytes);

        let bytes_after_p0 = projector.approx_bytes();
        let p1 = projector.apply_page(&all_raw[2..4], 2, true);
        assert!(p1.cumulative);
        assert!(!p1.unchanged);
        assert_eq!(p1.offset, 2);
        assert_eq!(p1.message_count, 2);
        assert_eq!(projector.next_offset(), 4);
        assert!(projector.approx_bytes() > bytes_after_p0);

        let p2 = projector.apply_page(&all_raw[4..], 4, false);
        assert!(p2.cumulative);
        assert!(!p2.unchanged);
        assert_eq!(p2.offset, 4);
        assert_eq!(p2.message_count, 3);
        assert_eq!(projector.next_offset(), 7);

        assert_eq!(p2.items, expected.items);
        assert_eq!(p2.model, expected.model);
        assert_eq!(p2.subagent_type, expected.subagent_type);
        assert_eq!(p2.status, expected.status);

        let unchanged = projector.unchanged_response(7, false);
        assert!(unchanged.cumulative);
        assert!(unchanged.unchanged);
        assert_eq!(unchanged.offset, 7);
        assert_eq!(unchanged.message_count, 0);
        assert!(unchanged.items.is_empty());
        assert_eq!(unchanged.model, expected.model);
        assert_eq!(unchanged.subagent_type, expected.subagent_type);
        assert_eq!(unchanged.status, expected.status);
    }

    #[cfg(unix)]
    #[test]
    fn attached_flags_exclude_escaping_symlinks_and_keep_deleted_in_project_files() {
        use std::os::unix::fs::symlink;

        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let base = std::env::temp_dir().join(format!("pt-flags-containment-{nonce}"));
        let repo = base.join("repo");
        let outside = base.join("outside");
        std::fs::create_dir_all(repo.join("src")).expect("create repo/src");
        std::fs::create_dir_all(&outside).expect("create outside");
        symlink(&outside, repo.join("generated")).expect("symlink generated");
        std::fs::write(outside.join("report.html"), "<h1>ext</h1>").expect("write report");

        let mut reducer = SessionReducer::new(SessionMetadata::local(
            "flags-sym",
            repo.to_string_lossy().to_string(),
        ));
        let abs_ext = repo.join("generated/report.html").to_string_lossy().to_string();
        let abs_deleted = repo.join("src/deleted.rs").to_string_lossy().to_string();
        let state: SessionStateSnapshot = serde_json::from_value(serde_json::json!({
            "session_id": "flags-sym",
            "active_facet": "default",
            "flags": [
                { "path": "generated/report.html", "mode": "read" },
                { "path": abs_ext, "mode": "read" },
                { "path": "src/deleted.rs", "mode": "read" },
                { "path": abs_deleted, "mode": "read" }
            ]
        }))
        .expect("parses SessionStateSnapshot with flags");
        reducer.state = Some(state);

        let attached = reducer.attached();
        let paths: Vec<&str> = attached.flags.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, vec!["src/deleted.rs", "src/deleted.rs"]);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn attached_flags_resolve_symlink_dotdot_to_project_relative_path() {
        use std::os::unix::fs::symlink;

        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let base = std::env::temp_dir().join(format!("pt-flags-symlink-rel-{nonce}"));
        let repo = base.join("repo");
        std::fs::create_dir_all(repo.join("src/sub")).expect("create repo/src/sub");
        symlink(repo.join("src/sub"), repo.join("link")).expect("symlink link -> src/sub");
        std::fs::write(repo.join("src/note.ts"), "export const nested = true;\n")
            .expect("write src/note.ts");
        std::fs::write(repo.join("note.ts"), "export const root = true;\n")
            .expect("write note.ts");

        let repo_str = repo.to_string_lossy().to_string();
        let abs_link_dotdot = repo
            .join("link/../note.ts")
            .to_string_lossy()
            .to_string();

        let mut reducer = SessionReducer::new(SessionMetadata::local("flags-sym-rel", repo_str.clone()));
        let state: SessionStateSnapshot = serde_json::from_value(serde_json::json!({
            "session_id": "flags-sym-rel",
            "active_facet": "default",
            "flags": [
                { "path": "link/../note.ts", "mode": "read" },
                { "path": abs_link_dotdot, "mode": "write" },
                { "path": "note.ts", "mode": "read" }
            ]
        }))
        .expect("parses SessionStateSnapshot with flags");
        reducer.state = Some(state);

        let attached = reducer.attached();
        let paths: Vec<&str> = attached.flags.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, vec!["src/note.ts", "src/note.ts", "note.ts"]);

        // Remote sessions keep lexical handling without local filesystem resolution.
        let mut remote_meta = SessionMetadata::local("flags-sym-remote", repo_str);
        remote_meta.host_id = "ssh:devbox".to_string();
        let mut remote_reducer = SessionReducer::new(remote_meta);
        remote_reducer.state = reducer.state.clone();
        let remote_attached = remote_reducer.attached();
        let remote_paths: Vec<&str> = remote_attached
            .flags
            .iter()
            .map(|f| f.path.as_str())
            .collect();
        assert_eq!(
            remote_paths,
            vec!["link/../note.ts", abs_link_dotdot.as_str(), "note.ts"]
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn evidence_tool_results_resolve_symlink_dotdot_before_lexical_collapse() {
        use std::os::unix::fs::symlink;

        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let base = std::env::temp_dir().join(format!("pt-reducer-symlink-dotdot-{nonce}"));
        let repo = base.join("repo");
        let outside = base.join("outside");
        let outside_subdir = outside.join("subdir");
        std::fs::create_dir_all(repo.join("src")).expect("create repo/src");
        std::fs::create_dir_all(repo.join("lib")).expect("create repo/lib");
        std::fs::create_dir_all(&outside_subdir).expect("create outside/subdir");

        std::fs::write(outside.join("note"), "secret").expect("write outside/note");
        symlink(&outside_subdir, repo.join("link")).expect("symlink link");
        symlink(&outside_subdir, repo.join("other_link")).expect("symlink other_link");
        symlink("other_link/../missing_note", repo.join("dangling_escape"))
            .expect("symlink dangling_escape");

        let deleted_src = repo.join("src/deleted.rs");
        std::fs::write(&deleted_src, "fn gone() {}\n").expect("write src/deleted.rs");
        std::fs::remove_file(&deleted_src).expect("remove src/deleted.rs");
        let deleted_lib = repo.join("lib/deleted.rs");
        std::fs::write(&deleted_lib, "fn gone_lib() {}\n").expect("write lib/deleted.rs");
        std::fs::remove_file(&deleted_lib).expect("remove lib/deleted.rs");

        let repo_str = repo.to_string_lossy().to_string();
        let mut reducer = SessionReducer::new(SessionMetadata::local(
            "ev-sym-dotdot",
            repo_str.clone(),
        ));

        // 1. Existing outside file via link/../note (no canonical write_target) -> excluded.
        reducer.record_pending_evidence_call(
            "call-ext-existing".to_string(),
            "file_read".to_string(),
            serde_json::json!({ "path": "link/../note" }),
            Some("p1".to_string()),
            0,
            None,
        );
        reducer.resolve_evidence_tool_result("call-ext-existing", false, None, None, None);

        // 2. Missing outside file via link/../missing_note -> excluded.
        reducer.record_pending_evidence_call(
            "call-ext-missing".to_string(),
            "file_read".to_string(),
            serde_json::json!({ "path": "link/../missing_note" }),
            Some("p1".to_string()),
            0,
            None,
        );
        reducer.resolve_evidence_tool_result("call-ext-missing", false, None, None, None);

        // 3. Dangling symlink whose target contains other_link/../missing_note -> excluded.
        reducer.record_pending_evidence_call(
            "call-dangling-escape".to_string(),
            "file_read".to_string(),
            serde_json::json!({ "path": "dangling_escape" }),
            Some("p1".to_string()),
            0,
            None,
        );
        reducer.resolve_evidence_tool_result("call-dangling-escape", false, None, None, None);

        // 4. Ordinary deleted in-project file and real-dir src/../lib/deleted.rs -> retained.
        reducer.record_pending_evidence_call(
            "call-deleted-src".to_string(),
            "file_edit_search_replace".to_string(),
            serde_json::json!({ "path": "src/deleted.rs" }),
            Some("p1".to_string()),
            0,
            None,
        );
        reducer.resolve_evidence_tool_result("call-deleted-src", false, None, None, None);

        reducer.record_pending_evidence_call(
            "call-deleted-lib-dotdot".to_string(),
            "file_edit_search_replace".to_string(),
            serde_json::json!({ "path": "src/../lib/deleted.rs" }),
            Some("p1".to_string()),
            0,
            None,
        );
        reducer.resolve_evidence_tool_result("call-deleted-lib-dotdot", false, None, None, None);

        // Existing entry updated with a write_target that escapes via link/../note -> removed.
        reducer.record_pending_evidence_call(
            "call-retargeted-escape".to_string(),
            "file_write".to_string(),
            serde_json::json!({ "path": "src/temp.rs" }),
            Some("p1".to_string()),
            0,
            None,
        );
        reducer.resolve_evidence_tool_result("call-retargeted-escape", false, None, None, None);
        assert_eq!(reducer.evidence.len(), 3);
        reducer.resolve_evidence_tool_result(
            "call-retargeted-escape",
            false,
            Some("link/../note"),
            None,
            None,
        );

        let kept: Vec<(&str, &str)> = reducer
            .evidence
            .iter()
            .map(|e| (e.call_id.as_deref().unwrap_or(""), e.abs_path.as_str()))
            .collect();
        let expected_src = deleted_src.to_string_lossy().into_owned();
        let expected_lib = deleted_lib.to_string_lossy().into_owned();
        assert_eq!(
            kept,
            vec![
                ("call-deleted-src", expected_src.as_str()),
                ("call-deleted-lib-dotdot", expected_lib.as_str()),
            ]
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn harness_type_plumbs_through_header_and_summary() {
        let mut meta = SessionMetadata::local("harness-test", "/tmp/proj");
        meta.harness_type = Some("tui".to_string());
        let reducer = SessionReducer::new(meta);
        assert_eq!(reducer.header().harness_type.as_deref(), Some("tui"));
        assert_eq!(reducer.summary().harness_type.as_deref(), Some("tui"));

        let default_reducer = SessionReducer::new(SessionMetadata::local("default-test", "/tmp/proj"));
        assert_eq!(default_reducer.header().harness_type, None);
        assert_eq!(default_reducer.summary().harness_type, None);
    }

    #[test]
    fn log_jsonl_timestamp_fallbacks_populate_ended_at_ms_for_polytoken_0106() {
        let log_lines = [
            serde_json::json!({
                "index": 0,
                "lineage": "main",
                "committed_at": "2026-12-20T12:00:00Z",
                "prompt_id": "t1",
                "public_payload": {
                    "state": "present",
                    "item": {
                        "raw_index": 0,
                        "lineage": "main",
                        "attribution": { "provenance": "captured", "secret_coverage": "current_inventory" },
                        "prompt_id": "t1",
                        "emitted_at": null,
                        "body": { "type": "user_message", "content": { "text": "hi", "truncated": false } }
                    }
                }
            })
            .to_string(),
            serde_json::json!({
                "index": 1,
                "lineage": "main",
                "committed_at": "2026-12-20T12:00:05Z",
                "prompt_id": "t1",
                "public_payload": {
                    "state": "present",
                    "item": {
                        "raw_index": 1,
                        "lineage": "main",
                        "attribution": { "provenance": "captured", "secret_coverage": "current_inventory" },
                        "prompt_id": "t1",
                        "emitted_at": null,
                        "body": { "type": "assistant_message", "blocks": [{ "type": "text", "text": { "text": "hello", "truncated": false } }] }
                    }
                }
            })
            .to_string(),
            serde_json::json!({
                "index": 2,
                "lineage": "main",
                "committed_at": "2026-12-20T12:00:06Z",
                "prompt_id": "t1",
                "message": {
                    "type": "turn_outcome_v1",
                    "prompt_id": "t1",
                    "outcome": "completed",
                    "ended_at": "2026-12-20T12:00:07Z"
                },
                "public_payload": {
                    "state": "non_public",
                    "reason": "internal_lifecycle"
                }
            })
            .to_string(),
            // Turn 2: no turn_outcome_v1 record at all; must fall back to assistant_message committed_at.
            serde_json::json!({
                "index": 3,
                "lineage": "main",
                "committed_at": "2026-12-20T12:01:00Z",
                "prompt_id": "t2",
                "public_payload": {
                    "state": "present",
                    "item": {
                        "raw_index": 3,
                        "lineage": "main",
                        "attribution": { "provenance": "captured", "secret_coverage": "current_inventory" },
                        "prompt_id": "t2",
                        "emitted_at": null,
                        "body": { "type": "user_message", "content": { "text": "second", "truncated": false } }
                    }
                }
            })
            .to_string(),
            serde_json::json!({
                "index": 4,
                "lineage": "main",
                "committed_at": "2026-12-20T12:01:12Z",
                "prompt_id": "t2",
                "public_payload": {
                    "state": "present",
                    "item": {
                        "raw_index": 4,
                        "lineage": "main",
                        "attribution": { "provenance": "captured", "secret_coverage": "current_inventory" },
                        "prompt_id": "t2",
                        "emitted_at": null,
                        "body": { "type": "assistant_message", "blocks": [{ "type": "text", "text": { "text": "second reply", "truncated": false } }] }
                    }
                }
            })
            .to_string(),
            // Partial trailing line (simulating concurrent daemon write) must be skipped cleanly.
            "{\"index\": 5, \"committed_at\": \"2026-12-20T12:02".to_string(),
        ]
        .join("\n");

        let fallbacks = extract_log_jsonl_timestamps(&log_lines);
        assert_eq!(
            fallbacks.item_committed_at_ms.get(&(1, "main".to_string())),
            parse_rfc3339_ms("2026-12-20T12:00:05Z").as_ref()
        );
        assert_eq!(
            fallbacks.turn_ended_at_ms.get("t1"),
            parse_rfc3339_ms("2026-12-20T12:00:07Z").as_ref()
        );
        assert_eq!(
            fallbacks.item_committed_at_ms.get(&(4, "main".to_string())),
            parse_rfc3339_ms("2026-12-20T12:01:12Z").as_ref()
        );

        let history_items: Vec<PublicHistoryItemV1> = vec![
            serde_json::from_value(serde_json::json!({
                "raw_index": 0,
                "lineage": "main",
                "attribution": { "provenance": "captured", "secret_coverage": "current_inventory" },
                "prompt_id": "t1",
                "emitted_at": null,
                "body": { "type": "user_message", "content": { "text": "hi", "truncated": false } }
            }))
            .unwrap(),
            serde_json::from_value(serde_json::json!({
                "raw_index": 1,
                "lineage": "main",
                "attribution": { "provenance": "captured", "secret_coverage": "current_inventory" },
                "prompt_id": "t1",
                "emitted_at": null,
                "body": { "type": "assistant_message", "blocks": [{ "type": "text", "text": { "text": "hello", "truncated": false } }] }
            }))
            .unwrap(),
            serde_json::from_value(serde_json::json!({
                "raw_index": 3,
                "lineage": "main",
                "attribution": { "provenance": "captured", "secret_coverage": "current_inventory" },
                "prompt_id": "t2",
                "emitted_at": null,
                "body": { "type": "user_message", "content": { "text": "second", "truncated": false } }
            }))
            .unwrap(),
            serde_json::from_value(serde_json::json!({
                "raw_index": 4,
                "lineage": "main",
                "attribution": { "provenance": "captured", "secret_coverage": "current_inventory" },
                "prompt_id": "t2",
                "emitted_at": null,
                "body": { "type": "assistant_message", "blocks": [{ "type": "text", "text": { "text": "second reply", "truncated": false } }] }
            }))
            .unwrap(),
        ];
        assert!(needs_log_timestamp_fallback(&history_items));

        let expected_fps: BTreeMap<u64, u64> = history_items
            .iter()
            .map(|item| (item.raw_index, history_item_fingerprint(item)))
            .collect();

        let mut reducer = SessionReducer::new(SessionMetadata::local("ts-0106", "/tmp/proj"));
        reducer.set_timestamp_fallbacks(fallbacks);
        let mut baseline = make_idle_baseline(0, serde_json::Value::Null);
        baseline.sync.value.history.total_items = history_items.len() as u64;
        baseline.history_items = history_items;
        reducer.replace_baseline(baseline, SnapshotReplaceReason::Initial);

        // Fingerprints must match raw /history items so background tracker handoff never false-rewinds.
        assert_eq!(reducer.history_item_fingerprints(), expected_fps);

        let snap = reducer.snapshot();
        let turns: Vec<&TranscriptTurn> = snap
            .transcript
            .iter()
            .filter_map(|item| match item {
                TranscriptItem::Turn(t) => Some(t),
                _ => None,
            })
            .collect();
        assert_eq!(turns.len(), 2);
        // Turn 1 uses non_public turn_outcome_v1 ended_at (12:00:07Z).
        assert_eq!(turns[0].turn_id, "t1");
        assert_eq!(turns[0].ended_at_ms, parse_rfc3339_ms("2026-12-20T12:00:07Z"));
        assert_eq!(turns[0].started_at_ms, parse_rfc3339_ms("2026-12-20T12:00:00Z"));
        // Turn 2 falls back to final assistant_message committed_at (12:01:12Z).
        assert_eq!(turns[1].turn_id, "t2");
        assert_eq!(turns[1].ended_at_ms, parse_rfc3339_ms("2026-12-20T12:01:12Z"));
        assert_eq!(turns[1].started_at_ms, parse_rfc3339_ms("2026-12-20T12:01:00Z"));
    }

    #[test]
    fn extract_log_jsonl_timestamps_from_path_skips_truncated_multibyte_tail() {
        let dir = std::env::temp_dir().join(format!(
            "pt-log-jsonl-utf8-tail-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("log.jsonl");

        let valid_assistant = serde_json::json!({
            "index": 1,
            "lineage": "main",
            "committed_at": "2026-12-20T12:00:05Z",
            "prompt_id": "t1",
            "public_payload": {
                "state": "present",
                "item": {
                    "raw_index": 1,
                    "lineage": "main",
                    "prompt_id": "t1",
                    "emitted_at": null,
                    "body": { "type": "assistant_message", "blocks": [{ "type": "text", "text": { "text": "hello", "truncated": false } }] }
                }
            }
        })
        .to_string();
        let valid_outcome = serde_json::json!({
            "index": 2,
            "lineage": "main",
            "committed_at": "2026-12-20T12:00:07Z",
            "prompt_id": "t1",
            "message": {
                "type": "turn_outcome_v1",
                "prompt_id": "t1",
                "ended_at": "2026-12-20T12:00:07Z"
            },
            "public_payload": { "state": "non_public" }
        })
        .to_string();

        // Append a trailing line cut off mid-UTF-8 multibyte sequence (first 2 bytes of '€' = E2 82 AC).
        let mut bytes = Vec::new();
        bytes.extend_from_slice(valid_assistant.as_bytes());
        bytes.push(b'\n');
        bytes.extend_from_slice(valid_outcome.as_bytes());
        bytes.push(b'\n');
        bytes.extend_from_slice(br#"{"index": 3, "committed_at": "2026-12-20T12:01:00Z", "text": ""#);
        bytes.extend_from_slice(&[0xe2, 0x82]);
        std::fs::write(&path, &bytes).unwrap();

        // Confirm the file itself is invalid UTF-8 so `read_to_string` would fail.
        assert!(std::fs::read_to_string(&path).is_err());

        let fallbacks = extract_log_jsonl_timestamps_from_path(&path);
        assert_eq!(
            fallbacks.item_committed_at_ms.get(&(1, "main".to_string())),
            parse_rfc3339_ms("2026-12-20T12:00:05Z").as_ref()
        );
        assert_eq!(
            fallbacks.turn_ended_at_ms.get("t1"),
            parse_rfc3339_ms("2026-12-20T12:00:07Z").as_ref()
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn system_notice_markers_classify_known_routine_vs_unknown_lifecycle_and_history_warnings() {
        let mut reducer = SessionReducer::new(SessionMetadata::local("notice-cls", "/tmp/proj"));
        let mut baseline = make_idle_baseline(0, serde_json::Value::Null);
        baseline.history_items = vec![
            PublicHistoryItemV1 {
                raw_index: 0,
                lineage: "main".to_string(),
                prompt_id: None,
                emitted_at: None,
                attribution: subagent_attribution("system"),
                body: PublicHistoryBodyV1::SessionLifecycle(
                    pt_wire::PublicSessionLifecycleBodyV1 {
                        kind: "created".to_string(),
                        text: None,
                        session_id: Some("notice-cls".to_string()),
                        unknown_fields: BTreeMap::new(),
                    },
                ),
                unknown_fields: BTreeMap::new(),
            },
            PublicHistoryItemV1 {
                raw_index: 1,
                lineage: "main".to_string(),
                prompt_id: None,
                emitted_at: None,
                attribution: subagent_attribution("system"),
                body: PublicHistoryBodyV1::SystemReminder(
                    pt_wire::PublicSystemReminderBodyV1 {
                        slug: Some("git-status".to_string()),
                        reason: "git_status".to_string(),
                        display_name: "Repository status".to_string(),
                        body: pt_wire::PublicBoundedTextV1 {
                            text: "Branch: main".to_string(),
                            truncated: false,
                            handle: None,
                            unknown_fields: BTreeMap::new(),
                        },
                        unknown_fields: BTreeMap::new(),
                    },
                ),
                unknown_fields: BTreeMap::new(),
            },
            PublicHistoryItemV1 {
                raw_index: 2,
                lineage: "main".to_string(),
                prompt_id: None,
                emitted_at: None,
                attribution: subagent_attribution("system"),
                body: PublicHistoryBodyV1::SessionLifecycle(
                    pt_wire::PublicSessionLifecycleBodyV1 {
                        kind: "migrated_v2".to_string(),
                        text: Some("Session migrated".to_string()),
                        session_id: Some("notice-cls".to_string()),
                        unknown_fields: BTreeMap::new(),
                    },
                ),
                unknown_fields: BTreeMap::new(),
            },
        ];
        baseline.history_truncation = Some(BaselineHistoryTruncation {
            loaded_items: 3,
            total_items: Some(10),
            max_pages: 1,
            continuation_token: "tok-1".to_string(),
        });
        reducer.replace_baseline(baseline, SnapshotReplaceReason::Initial);

        let snap = reducer.snapshot();
        let markers: Vec<&LifecycleMarkerItem> = snap
            .transcript
            .iter()
            .filter_map(|item| match item {
                TranscriptItem::LifecycleMarker(m) => Some(m),
                _ => None,
            })
            .collect();

        let created = markers.iter().find(|m| m.id == "marker-0").expect("created");
        assert_eq!(created.marker_type, LifecycleMarkerType::SystemNotice);
        assert_eq!(created.notice_kind, Some(SystemNoticeKind::SessionLifecycle));
        assert_eq!(created.label, "created");

        let reminder = markers.iter().find(|m| m.id == "marker-1").expect("reminder");
        assert_eq!(reminder.marker_type, LifecycleMarkerType::SystemNotice);
        assert_eq!(reminder.notice_kind, Some(SystemNoticeKind::SystemReminder));
        assert_eq!(reminder.label, "Repository status");

        let unknown = markers.iter().find(|m| m.id == "marker-2").expect("unknown");
        assert_eq!(unknown.marker_type, LifecycleMarkerType::SystemNotice);
        assert_eq!(unknown.notice_kind, Some(SystemNoticeKind::UnknownLifecycle));
        assert!(unknown.label.contains("Unrecognized session lifecycle notice"));
        assert!(unknown.label.contains("Session migrated"));
        let detail = unknown.detail.as_ref().expect("unknown detail");
        assert_eq!(detail["kind"], "migrated_v2");
        assert_eq!(detail["text"], "Session migrated");

        let truncated = markers
            .iter()
            .find(|m| m.id == "history-truncated")
            .expect("truncated");
        assert_eq!(truncated.marker_type, LifecycleMarkerType::SystemNotice);
        assert_eq!(truncated.notice_kind, Some(SystemNoticeKind::HistoryWarning));
    }

    #[test]
    fn model_error_preserved_across_generic_errored_turn_outcome_and_isolated_per_turn() {
        let mut r = test_reducer();
        r.replace_baseline(
            make_idle_baseline(0, serde_json::Value::Null),
            SnapshotReplaceReason::Initial,
        );

        // Turn 1: ModelError followed by generic TurnOutcomeV1 { outcome: "errored" }.
        send_sync_turn_started(&mut r, "2", 1, "t1");
        send_daemon(
            &mut r,
            DaemonEvent::ModelError(pt_wire::ModelErrorDaemonEvent {
                prompt_id: "t1".into(),
                error: serde_json::json!({
                    "type": "IterationCapReached",
                    "message": "pre_model_turn hook 'guard' blocked 25 times"
                }),
                subagent_handle: None,
                unknown_fields: BTreeMap::new(),
            }),
        );
        assert!(r.activity().turn_in_flight);
        assert_eq!(
            r.activity().error_domains.turn.as_deref(),
            Some("IterationCapReached: pre_model_turn hook 'guard' blocked 25 times")
        );

        send_daemon(
            &mut r,
            DaemonEvent::TurnOutcomeV1(pt_wire::TurnOutcomeV1DaemonEvent {
                prompt_id: "t1".into(),
                outcome: "errored".into(),
                superseded_by: None,
                ended_at: "2026-12-20T12:00:05Z".into(),
                unknown_fields: BTreeMap::new(),
            }),
        );
        assert!(!r.activity().turn_in_flight);
        assert_eq!(
            r.activity().error_domains.turn.as_deref(),
            Some("IterationCapReached: pre_model_turn hook 'guard' blocked 25 times")
        );
        match &get_turn(&r, "t1").completion {
            TurnCompletionState::Failed {
                error_message, raw, ..
            } => {
                assert_eq!(
                    error_message,
                    "IterationCapReached: pre_model_turn hook 'guard' blocked 25 times"
                );
                assert!(raw.is_some());
            }
            other => panic!("expected Failed completion for t1, got {other:?}"),
        }

        // Turn 2: fails with generic TurnOutcomeV1 and NO ModelError; must NOT inherit t1's error.
        send_sync_turn_started(&mut r, "3", 2, "t2");
        assert_eq!(r.activity().error_domains.turn, None);
        send_daemon(
            &mut r,
            DaemonEvent::TurnOutcomeV1(pt_wire::TurnOutcomeV1DaemonEvent {
                prompt_id: "t2".into(),
                outcome: "errored".into(),
                superseded_by: None,
                ended_at: "2026-12-20T12:00:10Z".into(),
                unknown_fields: BTreeMap::new(),
            }),
        );
        assert_eq!(
            r.activity().error_domains.turn.as_deref(),
            Some("Turn errored")
        );
        match &get_turn(&r, "t2").completion {
            TurnCompletionState::Failed {
                error_message, raw, ..
            } => {
                assert_eq!(error_message, "errored");
                assert_eq!(raw, &None);
            }
            other => panic!("expected generic Failed completion for t2, got {other:?}"),
        }

        // Turn 3: HarnessError followed by generic TurnOutcomeV1 preserves HarnessError reason.
        send_sync_turn_started(&mut r, "4", 3, "t3");
        send_daemon(
            &mut r,
            DaemonEvent::HarnessError(pt_wire::HarnessErrorDaemonEvent {
                prompt_id: "t3".into(),
                reason: "hook runner crashed".into(),
                subagent_handle: None,
                unknown_fields: BTreeMap::new(),
            }),
        );
        send_daemon(
            &mut r,
            DaemonEvent::TurnOutcomeV1(pt_wire::TurnOutcomeV1DaemonEvent {
                prompt_id: "t3".into(),
                outcome: "errored".into(),
                superseded_by: None,
                ended_at: "2026-12-20T12:00:15Z".into(),
                unknown_fields: BTreeMap::new(),
            }),
        );
        assert_eq!(
            r.activity().error_domains.turn.as_deref(),
            Some("hook runner crashed")
        );
        match &get_turn(&r, "t3").completion {
            TurnCompletionState::Failed { error_message, .. } => {
                assert_eq!(error_message, "hook runner crashed");
            }
            other => panic!("expected HarnessError Failed completion for t3, got {other:?}"),
        }
    }

    #[test]
    fn model_error_and_raw_payload_survive_consecutive_baseline_replacements_after_later_success() {
        let mut r = test_reducer();
        r.replace_baseline(
            make_idle_baseline(0, serde_json::Value::Null),
            SnapshotReplaceReason::Initial,
        );

        let raw_error = serde_json::json!({
            "type": "IterationCapReached",
            "message": "pre_model_turn hook 'guard' blocked 25 times"
        });

        // Turn 1: ModelError followed by generic TurnOutcomeV1 { outcome: "errored" }.
        send_sync_turn_started(&mut r, "2", 1, "t1");
        send_daemon(
            &mut r,
            DaemonEvent::ModelError(pt_wire::ModelErrorDaemonEvent {
                prompt_id: "t1".into(),
                error: raw_error.clone(),
                subagent_handle: None,
                unknown_fields: BTreeMap::new(),
            }),
        );
        send_daemon(
            &mut r,
            DaemonEvent::TurnOutcomeV1(pt_wire::TurnOutcomeV1DaemonEvent {
                prompt_id: "t1".into(),
                outcome: "errored".into(),
                superseded_by: None,
                ended_at: "2026-12-20T12:00:05Z".into(),
                unknown_fields: BTreeMap::new(),
            }),
        );

        // Turn 2: later successful turn clears the activity error domain.
        send_sync_turn_started(&mut r, "3", 2, "t2");
        send_daemon(
            &mut r,
            DaemonEvent::TurnOutcomeV1(pt_wire::TurnOutcomeV1DaemonEvent {
                prompt_id: "t2".into(),
                outcome: "completed".into(),
                superseded_by: None,
                ended_at: "2026-12-20T12:00:10Z".into(),
                unknown_fields: BTreeMap::new(),
            }),
        );
        assert_eq!(r.activity().error_domains.turn, None);

        let make_outcome_item = |raw_index: u64, prompt_id: &str, outcome: &str, ended_at: &str| {
            PublicHistoryItemV1 {
                raw_index,
                lineage: "main".into(),
                attribution: pt_wire::PublicAttributionV1 {
                    facet: None,
                    model: None,
                    provenance: "assistant".into(),
                    secret_coverage: "none".into(),
                    unknown_fields: BTreeMap::new(),
                },
                prompt_id: Some(prompt_id.into()),
                emitted_at: Some(ended_at.into()),
                body: PublicHistoryBodyV1::TurnOutcomeV1(pt_wire::PublicTurnOutcomeBodyV1 {
                    prompt_id: prompt_id.into(),
                    outcome: outcome.into(),
                    ended_at: ended_at.into(),
                    superseded_by: None,
                    unknown_fields: BTreeMap::new(),
                }),
                unknown_fields: BTreeMap::new(),
            }
        };

        let mut baseline = make_idle_baseline(4, serde_json::Value::Null);
        baseline.sync.value.history.total_items = 4;
        baseline.history_items = vec![
            make_user_history_item(0, "t1", "first", vec![]),
            make_outcome_item(1, "t1", "errored", "2026-12-20T12:00:05Z"),
            make_user_history_item(2, "t2", "second", vec![]),
            make_outcome_item(3, "t2", "completed", "2026-12-20T12:00:10Z"),
        ];

        // First baseline replacement replays generic "errored" for t1.
        r.replace_baseline(baseline.clone(), SnapshotReplaceReason::Resync);
        match &get_turn(&r, "t1").completion {
            TurnCompletionState::Failed {
                error_message, raw, ..
            } => {
                assert_eq!(
                    error_message,
                    "IterationCapReached: pre_model_turn hook 'guard' blocked 25 times"
                );
                assert_eq!(raw.as_ref(), Some(&raw_error));
            }
            other => panic!("expected Failed completion after first resync, got {other:?}"),
        }

        // Second consecutive baseline replacement must still preserve both message and raw payload.
        r.replace_baseline(baseline, SnapshotReplaceReason::Resync);
        match &get_turn(&r, "t1").completion {
            TurnCompletionState::Failed {
                error_message, raw, ..
            } => {
                assert_eq!(
                    error_message,
                    "IterationCapReached: pre_model_turn hook 'guard' blocked 25 times"
                );
                assert_eq!(raw.as_ref(), Some(&raw_error));
            }
            other => panic!("expected Failed completion after second resync, got {other:?}"),
        }
        assert!(matches!(
            get_turn(&r, "t2").completion,
            TurnCompletionState::CompletedCollapsed { .. }
        ));
    }

    #[test]
    fn hook_fired_surfaces_blocking_and_errored_hooks_coalesced_per_turn() {
        let mut r = test_reducer();
        r.replace_baseline(
            make_idle_baseline(0, serde_json::Value::Null),
            SnapshotReplaceReason::Initial,
        );
        send_sync_turn_started(&mut r, "2", 1, "t1");

        // Routine non-blocking hook fire must not spam the transcript.
        send_daemon(
            &mut r,
            DaemonEvent::HookFired(pt_wire::HookFiredDaemonEvent {
                hook_name: "audit".into(),
                event_type: "pre_model_turn".into(),
                outcome: "allow".into(),
                pre_model_block: None,
                additional_context: None,
                subagent_handle: None,
                unknown_fields: BTreeMap::new(),
            }),
        );
        // Subagent-scoped blocking hook fire must be ignored for the main transcript.
        send_daemon(
            &mut r,
            DaemonEvent::HookFired(pt_wire::HookFiredDaemonEvent {
                hook_name: "guard".into(),
                event_type: "pre_model_turn".into(),
                outcome: "blocked".into(),
                pre_model_block: Some(serde_json::json!({ "reason": "subagent blocked" })),
                additional_context: None,
                subagent_handle: Some("sub-1".into()),
                unknown_fields: BTreeMap::new(),
            }),
        );
        let snap = r.snapshot();
        assert!(
            !snap
                .transcript
                .iter()
                .any(|item| matches!(item, TranscriptItem::LifecycleMarker(_))),
            "routine and subagent HookFired events must not emit main transcript markers"
        );

        // Repeated identical pre_model_block events in t1 coalesce into one marker with ×N.
        for _ in 0..5 {
            send_daemon(
                &mut r,
                DaemonEvent::HookFired(pt_wire::HookFiredDaemonEvent {
                    hook_name: "guard".into(),
                    event_type: "pre_model_turn".into(),
                    outcome: "blocked".into(),
                    pre_model_block: Some(serde_json::json!({
                        "reason": "missing required approval token"
                    })),
                    additional_context: None,
                    subagent_handle: None,
                    unknown_fields: BTreeMap::new(),
                }),
            );
        }

        // Distinct errored hook in t1 produces a second marker.
        send_daemon(
            &mut r,
            DaemonEvent::HookFired(pt_wire::HookFiredDaemonEvent {
                hook_name: "lint-hook".into(),
                event_type: "post_tool_use".into(),
                outcome: "error".into(),
                pre_model_block: None,
                additional_context: Some("exit code 1".into()),
                subagent_handle: None,
                unknown_fields: BTreeMap::new(),
            }),
        );

        let snap = r.snapshot();
        let hook_markers: Vec<&LifecycleMarkerItem> = snap
            .transcript
            .iter()
            .filter_map(|item| match item {
                TranscriptItem::LifecycleMarker(m)
                    if m.notice_kind == Some(SystemNoticeKind::HookWarning) =>
                {
                    Some(m)
                }
                _ => None,
            })
            .collect();
        assert_eq!(hook_markers.len(), 2);
        assert_eq!(hook_markers[0].marker_type, LifecycleMarkerType::SystemNotice);
        assert_eq!(hook_markers[0].rewind_target_id.as_deref(), Some("t1"));
        assert_eq!(
            hook_markers[0].label,
            "Hook 'guard' blocked (pre_model_turn): missing required approval token (×5)"
        );
        assert_eq!(hook_markers[0].detail.as_ref().unwrap()["count"], 5);
        assert_eq!(
            hook_markers[1].label,
            "Hook 'lint-hook' error (post_tool_use): exit code 1"
        );
        assert_eq!(hook_markers[1].detail.as_ref().unwrap()["count"], 1);

        // Starting a fresh turn t2 creates a separate marker instead of merging into t1's.
        send_daemon(
            &mut r,
            DaemonEvent::TurnOutcomeV1(pt_wire::TurnOutcomeV1DaemonEvent {
                prompt_id: "t1".into(),
                outcome: "errored".into(),
                superseded_by: None,
                ended_at: "2026-12-20T12:00:05Z".into(),
                unknown_fields: BTreeMap::new(),
            }),
        );
        send_sync_turn_started(&mut r, "3", 2, "t2");
        send_daemon(
            &mut r,
            DaemonEvent::HookFired(pt_wire::HookFiredDaemonEvent {
                hook_name: "guard".into(),
                event_type: "pre_model_turn".into(),
                outcome: "blocked".into(),
                pre_model_block: Some(serde_json::json!({
                    "reason": "missing required approval token"
                })),
                additional_context: None,
                subagent_handle: None,
                unknown_fields: BTreeMap::new(),
            }),
        );
        let snap2 = r.snapshot();
        let hook_markers2: Vec<&LifecycleMarkerItem> = snap2
            .transcript
            .iter()
            .filter_map(|item| match item {
                TranscriptItem::LifecycleMarker(m)
                    if m.notice_kind == Some(SystemNoticeKind::HookWarning) =>
                {
                    Some(m)
                }
                _ => None,
            })
            .collect();
        assert_eq!(hook_markers2.len(), 3);
        assert_eq!(hook_markers2[2].rewind_target_id.as_deref(), Some("t2"));
        assert_eq!(
            hook_markers2[2].label,
            "Hook 'guard' blocked (pre_model_turn): missing required approval token"
        );
        assert_eq!(hook_markers2[2].detail.as_ref().unwrap()["count"], 1);
    }

    #[test]
    fn scan_scratch_artifacts_excludes_top_level_uploads_dir() {
        let root = std::env::temp_dir().join(format!(
            "pt-scratch-uploads-{}",
            std::time::SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let scratch = root.join("scratch");
        let top_uploads = scratch.join("uploads");
        let nested_uploads_in_top = top_uploads.join("nested");
        let sub_dir = scratch.join("sub");
        let nested_uploads_in_sub = sub_dir.join("uploads");
        for dir in [&nested_uploads_in_top, &nested_uploads_in_sub] {
            std::fs::create_dir_all(dir).expect("create scratch test dirs");
        }
        std::fs::write(scratch.join("report.html"), "<h1>ok</h1>").unwrap();
        std::fs::write(sub_dir.join("diagram.svg"), "<svg/>").unwrap();
        std::fs::write(top_uploads.join("attached.png"), [0x89, 0x50, 0x4E, 0x47]).unwrap();
        std::fs::write(nested_uploads_in_top.join("notes.md"), "# uploaded").unwrap();
        std::fs::write(nested_uploads_in_sub.join("kept.html"), "<p>nested</p>").unwrap();

        let entries = scan_scratch_artifacts(&scratch);
        let keys: Vec<&str> = entries.iter().map(|e| e.artifact_key.as_str()).collect();
        assert_eq!(keys, vec!["report.html", "sub/diagram.svg", "sub/uploads/kept.html"]);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn remote_reducer_never_scans_local_session_dir_and_uses_injected_scratch_artifacts() {
        let root = std::env::temp_dir().join(format!(
            "pt-remote-reducer-scratch-{}",
            std::time::SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let scratch = root.join("scratch");
        std::fs::create_dir_all(&scratch).unwrap();
        std::fs::write(scratch.join("local-trap.html"), "<h1>must not be read</h1>").unwrap();

        let mut meta = SessionMetadata::local("sess-remote-1", "/remote/project");
        meta.session_key = "ssh:devbox:sess-remote-1".to_string();
        meta.host_id = "ssh:devbox".to_string();
        meta.remote_host_label = Some("devbox".to_string());

        let mut reducer = SessionReducer::new(meta);
        let mut baseline = make_baseline("p1", Vec::new(), Vec::new());
        baseline.state.value.session_dir = Some(root.to_string_lossy().into_owned());
        reducer.replace_baseline(baseline, SnapshotReplaceReason::Initial);

        // Remote session must never scan local disk even if `state.session_dir` happens to exist locally.
        assert!(
            reducer.attached().artifacts.is_empty(),
            "remote reducer must not scan local session_dir"
        );
        assert_eq!(
            reducer.session_dir().as_deref(),
            Some(root.to_string_lossy().as_ref())
        );

        let remote_artifacts = vec![ArtifactEntry {
            artifact_key: "chart.html".to_string(),
            mentioned: false,
            kind: ArtifactKind::Html,
            title: "chart.html".to_string(),
            path: "/remote/data/sessions-v1/sess-remote-1/scratch/chart.html".to_string(),
            source: ArtifactSource::Scratch,
            updated_at_ms: Some(1_700_000_000_000),
        }];
        let ev = reducer
            .set_remote_scratch_artifacts(remote_artifacts.clone())
            .expect("first remote scratch injection emits SessionAttachedUpdated");
        match ev {
            BridgeEvent::SessionAttachedUpdated {
                session_key,
                attached,
            } => {
                assert_eq!(session_key, "ssh:devbox:sess-remote-1");
                assert_eq!(attached.artifacts.len(), 1);
                assert_eq!(attached.artifacts[0].artifact_key, "chart.html");
            }
            other => panic!("expected SessionAttachedUpdated, got {other:?}"),
        }

        // Re-injecting identical artifacts is a no-op.
        assert!(reducer
            .set_remote_scratch_artifacts(remote_artifacts)
            .is_none());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn idle_baseline_with_inflated_sync_count_does_not_finalize_prompt_arriving_before_history() {
        let make_outcome_item = |raw_index: u64, prompt_id: &str| PublicHistoryItemV1 {
            raw_index,
            lineage: "main".into(),
            attribution: pt_wire::PublicAttributionV1 {
                facet: None,
                model: None,
                provenance: "assistant".into(),
                secret_coverage: "none".into(),
                unknown_fields: BTreeMap::new(),
            },
            prompt_id: Some(prompt_id.into()),
            emitted_at: Some("2026-12-20T12:00:05Z".into()),
            body: PublicHistoryBodyV1::TurnOutcomeV1(pt_wire::PublicTurnOutcomeBodyV1 {
                prompt_id: prompt_id.into(),
                outcome: "completed".into(),
                ended_at: "2026-12-20T12:00:05Z".into(),
                superseded_by: None,
                unknown_fields: BTreeMap::new(),
            }),
            unknown_fields: BTreeMap::new(),
        };

        // Case 1: Post-history /sync advances (running turn or cursor/count bump) while
        // pre-history /sync had inflated history.total_items = 12 for 10 public items.
        // The 11th public item (new prompt "t-new") fails `len > 12`, so only post-history
        // /sync validation prevents seeding it as finalized.
        for reason in [SnapshotReplaceReason::Initial, SnapshotReplaceReason::Resync] {
            let mut r = test_reducer();
            if reason == SnapshotReplaceReason::Resync {
                let mut init = make_idle_baseline(0, serde_json::Value::Null);
                init.sync.value.history.total_items = 12;
                init.post_history_sync = Some(init.sync.value.clone());
                for i in 0..5u64 {
                    let tid = format!("old-{i}");
                    init.history_items
                        .push(make_user_history_item(i * 2, &tid, "old", vec![]));
                    init.history_items.push(make_outcome_item(i * 2 + 1, &tid));
                }
                r.replace_baseline(init, SnapshotReplaceReason::Initial);
            }

            let mut baseline = make_idle_baseline(0, serde_json::Value::Null);
            baseline.sync.value.cursor = "10".into();
            baseline.sync.value.history.total_items = 12;
            for i in 0..5u64 {
                let tid = format!("old-{i}");
                baseline
                    .history_items
                    .push(make_user_history_item(i * 2, &tid, "old", vec![]));
                baseline
                    .history_items
                    .push(make_outcome_item(i * 2 + 1, &tid));
            }
            // 11th public item arrives after idle /sync (11 <= 12!).
            baseline
                .history_items
                .push(make_user_history_item(12, "t-new", "new prompt", vec![]));
            assert!(
                (baseline.history_items.len() as u64) <= baseline.sync.value.history.total_items
            );

            let mut post_sync = baseline.sync.value.clone();
            post_sync.cursor = "11".into();
            post_sync.history.total_items = 13;
            post_sync.turn = Some(pt_wire::PublicTurnStateV1 {
                generation: 6,
                phase: "streaming".into(),
                prompt_id: Some("t-new".into()),
                cancel_requested: false,
                retry: None,
                unknown_fields: BTreeMap::new(),
            });
            baseline.post_history_sync = Some(post_sync);

            r.replace_baseline(baseline, reason);
            assert!(
                !r.activity_machine().is_turn_finalized("t-new"),
                "new prompt arriving between idle /sync and /history must not be finalized ({reason:?})"
            );
            assert!(
                !r.activity().unread_completion,
                "stale idle snapshot must not infer unread completion ({reason:?})"
            );

            // Replayed TurnStarted from sync cursor must be accepted, not ignored.
            send_sync_turn_started(&mut r, "11", 6, "t-new");
            assert!(r.activity().turn_in_flight);
            assert_eq!(r.activity_machine().active_turn_id(), Some("t-new"));

            // Subsequent completion produces a real unread completion.
            send_daemon(&mut r, turn_outcome_ev("t-new", "completed"));
            assert!(!r.activity().turn_in_flight);
            assert!(r.activity().unread_completion);
            assert!(r.activity_machine().is_turn_finalized("t-new"));
        }

        // Case 2: Missing post-history /sync (`None`) or epoch change also blocks premature
        // finalization of an unresolved prompt or idle inference.
        let mut r = test_reducer();
        let mut baseline = make_idle_baseline(0, serde_json::Value::Null);
        baseline.sync.value.history.total_items = 12;
        baseline
            .history_items
            .push(make_user_history_item(12, "t-unverified", "prompt", vec![]));
        baseline.post_history_sync = None;
        r.replace_baseline(baseline, SnapshotReplaceReason::Initial);
        assert!(!r.activity_machine().is_turn_finalized("t-unverified"));
        assert!(!r.activity().unread_completion);
    }
}

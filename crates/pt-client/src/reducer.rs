//! Deterministic projection of daemon wire data into the shared bridge view model.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use pt_bridge::{
    ActivityRowKind, ActivePlanSnapshot, ArchiveRiskSummary, ArtifactEntry, ArtifactKind,
    ArtifactSource, BridgeEvent, CatalogFacetEntry, CatalogMcpServerEntry, CatalogModelEntry,
    CatalogModelGroupEntry, CatalogNamedEntry, CatalogPluginEntry, ContextUsageGauge,
    DeterministicActivityGroup, DiffPreviewLineSummary, DiffPreviewSummary, EvidenceEntry,
    EvidenceKind, FlaggedFileEntry, HeaderGoalSummary, HostId, InterrogativeKindTag,
    JobSummary, LifecycleMarkerItem, LifecycleMarkerType, PendingInterrogative, PluginSurfaceEntry,
    QueuedInputPreview, SessionActivitySummary, SessionAttachedState, SessionCatalogState,
    SessionHeaderState, SessionKey, SessionLifecycleState, SessionReloadPhase, SessionReloadStatus,
    SessionSummary,
    SessionViewSnapshot, SnapshotReplaceReason, TodoEntry, ToolInvocationDetail,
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

use crate::client::Fetched;
use crate::evidence::merge_reopened_evidence;
use crate::reload::{
    parse_reload_response, redact_reload_decode_diagnostic, redact_reload_event_diagnostics,
    reload_status_from_error, reload_status_from_response, reload_status_from_unknown_event,
    reload_status_waiting_for_idle,
};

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
            lifecycle: SessionLifecycleState::Live,
        }
    }
}

/// Per-tool-result metadata extracted from internal projected history (`GET /history`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProjectedToolResultMeta {
    pub write_target: Option<String>,
    pub diff_preview: Option<DiffPreviewSummary>,
}

/// One full baseline fetch used to replace the reducer state.
#[derive(Debug, Clone)]
pub struct BaselineInput {
    pub sync: Fetched<SessionSyncSnapshotV1>,
    pub state: Fetched<SessionStateSnapshot>,
    pub daemon_state: Fetched<DaemonCatalogV1>,
    pub history_items: Vec<PublicHistoryItemV1>,
    pub history_diagnostics: Vec<UnknownWireDiagnostic>,
    pub projected_tool_meta: HashMap<(u64, String), ProjectedToolResultMeta>,
    pub jobs: Vec<JobSummary>,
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DraftEntry {
    Prose(usize),
    Group(usize),
}

#[derive(Debug, Clone)]
struct TurnTracker {
    turn_id: String,
    prompt_id: Option<String>,
    generation: Option<u64>,
    user_prompt: Option<UserPromptSummary>,
    entries: Vec<DraftEntry>,
    prose: Vec<String>,
    prose_steps: Vec<u32>,
    next_message_step: u32,
    live_message_step: Option<u32>,
    groups: Vec<DeterministicActivityGroup>,
    history_prose_originals: HashMap<usize, String>,
    sealed_history_prose: HashSet<usize>,
    adopted_history_prose: HashSet<usize>,
    seen_assistant_raw_indices: HashSet<u64>,
    open_text_blocks: HashMap<u32, usize>,
    speculative_text_blocks: HashMap<u32, (usize, String)>,
    active_thinking: Option<String>,
    active_thinking_block: Option<u32>,
    tool_locations: HashMap<String, (usize, usize)>,
    tool_results: HashMap<String, (Option<String>, bool)>,
    tool_started_ms: HashMap<String, i64>,
    started_at_ms: Option<i64>,
    last_activity_ms: Option<i64>,
    last_assistant_emitted_ms: Option<i64>,
    ended_at_ms: Option<i64>,
    completion: TurnCompletionState,
    has_outcome: bool,
    inferred_outcome: bool,
}

impl TurnTracker {
    fn new(turn_id: String, started_ms: Option<i64>) -> Self {
        let started = started_ms.unwrap_or_else(now_ms);
        Self {
            turn_id,
            prompt_id: None,
            generation: None,
            user_prompt: None,
            entries: Vec::new(),
            prose: Vec::new(),
            prose_steps: Vec::new(),
            next_message_step: 1,
            live_message_step: None,
            groups: Vec::new(),
            history_prose_originals: HashMap::new(),
            sealed_history_prose: HashSet::new(),
            adopted_history_prose: HashSet::new(),
            seen_assistant_raw_indices: HashSet::new(),
            open_text_blocks: HashMap::new(),
            speculative_text_blocks: HashMap::new(),
            active_thinking: None,
            active_thinking_block: None,
            tool_locations: HashMap::new(),
            tool_results: HashMap::new(),
            tool_started_ms: HashMap::new(),
            started_at_ms: started_ms,
            last_activity_ms: None,
            last_assistant_emitted_ms: None,
            ended_at_ms: None,
            completion: TurnCompletionState::InProgress {
                started_at_ms: started,
                phase: None,
            },
            has_outcome: false,
            inferred_outcome: false,
        }
    }

    fn alloc_step(&mut self) -> u32 {
        let step = self.next_message_step;
        self.next_message_step = self.next_message_step.saturating_add(1);
        step
    }

    fn current_or_new_live_step(&mut self) -> u32 {
        if let Some(step) = self.live_message_step {
            step
        } else {
            let step = self.alloc_step();
            self.live_message_step = Some(step);
            step
        }
    }

    fn seal_all_history_prose(&mut self) {
        self.sealed_history_prose
            .extend(self.history_prose_originals.keys().copied());
    }

    fn flush_all_open_text_blocks(&mut self) {
        let spec_keys: Vec<u32> = self.speculative_text_blocks.keys().copied().collect();
        for block_idx in spec_keys {
            self.close_text_block(block_idx);
        }
        let open_keys: Vec<u32> = self.open_text_blocks.keys().copied().collect();
        for block_idx in open_keys {
            self.close_text_block(block_idx);
        }
    }

    fn begin_live_message(&mut self) {
        self.flush_all_open_text_blocks();
        let step = self.alloc_step();
        self.live_message_step = Some(step);
    }

    fn end_live_message(&mut self) {
        self.flush_all_open_text_blocks();
        self.live_message_step = None;
    }

    fn touch_activity(&mut self, at_ms: Option<i64>) {
        if let Some(ms) = at_ms {
            self.last_activity_ms = Some(self.last_activity_ms.map_or(ms, |prev| prev.max(ms)));
        }
    }

    fn clear_active_thinking(&mut self) {
        self.active_thinking = None;
        self.active_thinking_block = None;
    }

    fn set_active_thinking(&mut self, text: &str) {
        if !text.trim().is_empty() {
            self.active_thinking = Some(text.to_string());
            self.active_thinking_block = None;
        }
    }

    fn finalize_inferred_completed(&mut self) -> bool {
        if self.has_outcome || self.inferred_outcome {
            return false;
        }
        self.flush_all_open_text_blocks();
        self.clear_active_thinking();
        let elapsed_end = self.ended_at_ms.or(self.last_activity_ms);
        let duration_ms = self.duration_ms(elapsed_end);
        self.ended_at_ms = self.ended_at_ms.or(self.last_assistant_emitted_ms);
        self.completion = TurnCompletionState::CompletedCollapsed {
            duration_ms,
            superseded_by: None,
        };
        self.inferred_outcome = true;
        true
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

    fn append_text_delta(&mut self, block_index: u32, text: &str) -> bool {
        if !text.is_empty() {
            self.clear_active_thinking();
        }
        if let Some(&prose_index) = self.open_text_blocks.get(&block_index) {
            if let Some(prose) = self.prose.get_mut(prose_index) {
                prose.push_str(text);
            }
            return !text.is_empty();
        }
        if let Some((adopted_idx, mut buf)) = self.speculative_text_blocks.remove(&block_index) {
            buf.push_str(text);
            let still_matches = self
                .history_prose_originals
                .get(&adopted_idx)
                .is_some_and(|orig| orig.starts_with(buf.as_str()));
            if still_matches {
                self.speculative_text_blocks
                    .insert(block_index, (adopted_idx, buf));
                return !text.is_empty();
            }
            // Diverged from the earlier history block: leave the history slot untouched
            // and materialize a brand-new prose slot at the end of the turn!
            self.adopted_history_prose.remove(&adopted_idx);
            let step = self.current_or_new_live_step();
            let prose_index = self.prose.len();
            self.prose.push(buf);
            self.prose_steps.push(step);
            self.entries.push(DraftEntry::Prose(prose_index));
            self.open_text_blocks.insert(block_index, prose_index);
            return true;
        }
        if text.is_empty() {
            return false;
        }
        // Only unsealed history prose slots (not followed by a tool call or MessageStart)
        // may be speculatively matched against delayed daemon_stream replay deltas,
        // without mutating the history slot in place.
        let adopted = (0..self.prose.len()).find(|index| {
            !self.sealed_history_prose.contains(index)
                && !self.adopted_history_prose.contains(index)
                && self
                    .history_prose_originals
                    .get(index)
                    .is_some_and(|original| original.starts_with(text))
        });
        if let Some(prose_index) = adopted {
            self.adopted_history_prose.insert(prose_index);
            self.speculative_text_blocks
                .insert(block_index, (prose_index, text.to_string()));
            return true;
        }
        let step = self.current_or_new_live_step();
        let prose_index = self.prose.len();
        self.prose.push(text.to_string());
        self.prose_steps.push(step);
        self.entries.push(DraftEntry::Prose(prose_index));
        self.open_text_blocks.insert(block_index, prose_index);
        true
    }

    fn close_text_block(&mut self, block_index: u32) {
        if let Some((adopted_idx, buf)) = self.speculative_text_blocks.remove(&block_index) {
            let exact_match = self
                .history_prose_originals
                .get(&adopted_idx)
                .is_some_and(|orig| orig == &buf);
            if !exact_match && !buf.is_empty() {
                self.adopted_history_prose.remove(&adopted_idx);
                let step = self.current_or_new_live_step();
                let prose_index = self.prose.len();
                self.prose.push(buf);
                self.prose_steps.push(step);
                self.entries.push(DraftEntry::Prose(prose_index));
            }
            return;
        }
        let _ = self.open_text_blocks.remove(&block_index);
    }

    fn push_history_prose_with_step(&mut self, text: &str, step: u32) -> Option<usize> {
        if text.is_empty() {
            return None;
        }
        self.clear_active_thinking();
        let prose_index = self.prose.len();
        self.prose.push(text.to_string());
        self.prose_steps.push(step);
        self.entries.push(DraftEntry::Prose(prose_index));
        self.history_prose_originals
            .insert(prose_index, text.to_string());
        Some(prose_index)
    }

    fn push_static_prose(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        self.clear_active_thinking();
        let step = self.current_or_new_live_step();
        let prose_index = self.prose.len();
        self.prose.push(text.to_string());
        self.prose_steps.push(step);
        self.entries.push(DraftEntry::Prose(prose_index));
    }

    fn push_tool_detail(&mut self, mut detail: ToolInvocationDetail) {
        self.clear_active_thinking();
        if let Some((content, is_error)) = self.tool_results.get(&detail.tool_use_id).cloned() {
            apply_result_to_detail(&mut detail, content, is_error);
        }
        if let Some(&(group_index, item_index)) = self.tool_locations.get(&detail.tool_use_id) {
            if let Some(group) = self.groups.get_mut(group_index) {
                if let Some(item) = group.items.get_mut(item_index) {
                    *item = detail;
                }
                refresh_group(group);
            }
            return;
        }
        let call_id = detail.tool_use_id.clone();
        let category = detail.category;
        let trailing_group = self
            .entries
            .iter()
            .rev()
            .find_map(|entry| match *entry {
                DraftEntry::Group(group_index) => Some(Some(group_index)),
                DraftEntry::Prose(prose_index) => {
                    if self.prose.get(prose_index).is_some_and(|s| !s.is_empty()) {
                        Some(None)
                    } else {
                        None
                    }
                }
            })
            .flatten();
        if let Some(group_index) = trailing_group {
            let item_index = self.groups[group_index].items.len();
            self.groups[group_index].items.push(detail);
            refresh_group(&mut self.groups[group_index]);
            self.tool_locations.insert(call_id, (group_index, item_index));
            return;
        }
        let group_index = self.groups.len();
        let mut group = DeterministicActivityGroup {
            group_id: format!("grp-{}-{group_index}", self.turn_id),
            kind: category,
            label: String::new(),
            metric: None,
            in_progress: false,
            items: vec![detail],
        };
        refresh_group(&mut group);
        self.groups.push(group);
        self.entries.push(DraftEntry::Group(group_index));
        self.tool_locations.insert(call_id, (group_index, 0));
    }

    fn apply_tool_result_by_id(
        &mut self,
        call_id: &str,
        content: Option<String>,
        is_error: bool,
    ) -> bool {
        self.clear_active_thinking();
        self.flush_all_open_text_blocks();
        self.seal_all_history_prose();
        self.live_message_step = None;
        self.tool_results
            .insert(call_id.to_string(), (content.clone(), is_error));
        if let Some(&(group_index, item_index)) = self.tool_locations.get(call_id) {
            let started = self.tool_started_ms.get(call_id).copied();
            let duration_ms = started.map(|start| {
                let elapsed = now_ms().saturating_sub(start);
                elapsed.max(0) as u64
            });
            if let Some(group) = self.groups.get_mut(group_index) {
                if let Some(item) = group.items.get_mut(item_index) {
                    item.status = if is_error {
                        ToolInvocationStatus::Error
                    } else {
                        ToolInvocationStatus::Ok
                    };
                    if content.is_some() {
                        item.output_text = content;
                    }
                    if duration_ms.is_some() {
                        item.duration_ms = duration_ms;
                    }
                }
                refresh_group(group);
            }
            return true;
        }
        false
    }

    fn append_thinking_delta(&mut self, block_index: u32, text: &str) -> bool {
        if text.is_empty() {
            return false;
        }
        if self.active_thinking_block == Some(block_index) {
            self.active_thinking
                .get_or_insert_with(String::new)
                .push_str(text);
        } else {
            self.active_thinking = Some(text.to_string());
            self.active_thinking_block = Some(block_index);
        }
        true
    }

    fn close_thinking_block(&mut self, block_index: u32) {
        if self.active_thinking_block == Some(block_index) {
            self.active_thinking_block = None;
        }
    }

    fn apply_history_assistant_blocks(&mut self, raw_index: u64, blocks: &[PublicBlockV1]) {
        if !self.seen_assistant_raw_indices.insert(raw_index) {
            return;
        }
        self.flush_all_open_text_blocks();
        self.active_thinking_block = None;
        self.live_message_step = None;
        let msg_step = self.alloc_step();
        let mut unfinalized_prose: std::collections::VecDeque<usize> = (0..self.prose.len())
            .filter(|idx| !self.history_prose_originals.contains_key(idx))
            .collect();
        let mut msg_prose_indices = Vec::new();

        for block in blocks {
            match block {
                PublicBlockV1::Text(text) => {
                    if text.text.text.is_empty() {
                        continue;
                    }
                    self.clear_active_thinking();
                    if let Some(live_idx) = unfinalized_prose.pop_front() {
                        if let Some(slot) = self.prose.get_mut(live_idx) {
                            *slot = text.text.text.clone();
                        }
                        if let Some(step_slot) = self.prose_steps.get_mut(live_idx) {
                            *step_slot = msg_step;
                        }
                        self.history_prose_originals
                            .insert(live_idx, text.text.text.clone());
                        msg_prose_indices.push(live_idx);
                    } else if let Some(idx) =
                        self.push_history_prose_with_step(&text.text.text, msg_step)
                    {
                        msg_prose_indices.push(idx);
                    }
                }
                PublicBlockV1::Thinking(thinking) => {
                    if thinking.text.text.trim().is_empty() {
                        continue;
                    }
                    self.set_active_thinking(&thinking.text.text);
                }
                PublicBlockV1::ToolUse(tool_use) => {
                    // Any prose emitted before a tool_use cannot be adopted by a post-tool message step.
                    for &idx in &msg_prose_indices {
                        self.sealed_history_prose.insert(idx);
                    }
                    let detail = tool_detail_from_parts(
                        tool_use.id.clone(),
                        tool_use.name.clone(),
                        tool_use.input.value.clone(),
                        None,
                    );
                    self.push_tool_detail(detail);
                }
                PublicBlockV1::ToolResult(result) => {
                    let (text, is_error) = tool_result_block_parts(result);
                    self.apply_tool_result_by_id(&result.tool_use_id, text, is_error);
                }
                PublicBlockV1::Image(_) | PublicBlockV1::Unknown(_) => {}
            }
        }
        for leftover_idx in unfinalized_prose {
            if let Some(slot) = self.prose.get_mut(leftover_idx) {
                slot.clear();
            }
        }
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

    fn materialize(&self) -> TranscriptTurn {
        enum SeqItem<'a> {
            Prose(usize, u32, &'a str),
            Group(usize),
        }
        let mut seq = Vec::new();
        for entry in &self.entries {
            match *entry {
                DraftEntry::Prose(index) => {
                    if let Some(text) = self.prose.get(index) {
                        if !text.is_empty() {
                            let step = self.prose_steps.get(index).copied().unwrap_or(0);
                            seq.push(SeqItem::Prose(index, step, text.as_str()));
                        }
                    }
                }
                DraftEntry::Group(index) => {
                    if let Some(group) = self.groups.get(index) {
                        if !group.items.is_empty() {
                            seq.push(SeqItem::Group(index));
                        }
                    }
                }
            }
        }

        let mut final_answer: Option<String> = None;
        let mut moved_prose: HashSet<usize> = HashSet::new();
        let collapsed = matches!(
            self.completion,
            TurnCompletionState::CompletedCollapsed { .. }
        );
        if collapsed {
            if let Some(&SeqItem::Prose(_, final_step, _)) = seq.last() {
                let mut trailing_rev = Vec::new();
                for item in seq.iter().rev() {
                    match *item {
                        SeqItem::Prose(index, step, _) if step == final_step => {
                            trailing_rev.push(index);
                        }
                        _ => break,
                    }
                }
                trailing_rev.reverse();
                if !trailing_rev.is_empty() {
                    let text = trailing_rev
                        .iter()
                        .filter_map(|index| self.prose.get(*index).map(String::as_str))
                        .collect::<Vec<_>>()
                        .join("\n\n");
                    final_answer = Some(text);
                    moved_prose.extend(trailing_rev);
                }
            }
        }

        let mut pre_answer_prose = Vec::new();
        let mut content_order = Vec::new();
        for item in seq {
            match item {
                SeqItem::Prose(index, _, _) if moved_prose.contains(&index) => {}
                SeqItem::Prose(_, _, text) => {
                    let prose_index = pre_answer_prose.len();
                    pre_answer_prose.push(text.to_string());
                    content_order.push(TurnContentOrderItem::Prose { prose_index });
                }
                SeqItem::Group(group_index) => {
                    if let Some(group) = self.groups.get(group_index) {
                        content_order.push(TurnContentOrderItem::ActivityGroup {
                            group_id: group.group_id.clone(),
                        });
                    }
                }
            }
        }

        let mut activity_groups = self.groups.clone();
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
    live_turn_in_flight: bool,
    last_error: Option<String>,
    slots: Vec<TranscriptSlot>,
    turns: HashMap<String, TurnTracker>,
    markers: HashMap<String, LifecycleMarkerItem>,
    unknown_order: Vec<String>,
    unknown_by_id: HashMap<String, UnknownWireDiagnostic>,
    history_seen: HashSet<u64>,
    history_item_count: usize,
    interrogatives: Vec<PendingInterrogative>,
    pending_resync: Option<(String, SnapshotReplaceReason)>,
    state_refresh_requested: bool,
    jobs_refresh_requested: bool,
    catalog_refresh_requested: bool,
    evidence: Vec<EvidenceEntry>,
    evidence_revision: u64,
    pending_evidence_calls: HashMap<(Option<String>, String), PendingEvidenceCall>,
    projected_tool_meta: HashMap<(u64, String), ProjectedToolResultMeta>,
    tracked_cwd: String,
    cwd_stack: Vec<String>,
    subagent_cwds: HashMap<String, Vec<String>>,
    subagent_parent_turns: HashMap<String, (u64, Option<String>)>,
    removed_queue_item_revisions: HashMap<String, u64>,
    reload_status: Option<SessionReloadStatus>,
    reload_event_seq: u64,
    reload_completed_seq: u64,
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
        "failed" | "error" | "errored" => TurnCompletionState::Failed {
            duration_ms,
            error_message: outcome.to_string(),
            raw: None,
        },
        _ => TurnCompletionState::Failed {
            duration_ms,
            error_message: format!("turn outcome: {outcome}"),
            raw: Some(serde_json::json!({ "outcome": outcome })),
        },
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

fn apply_result_to_detail(
    detail: &mut ToolInvocationDetail,
    content: Option<String>,
    is_error: bool,
) {
    detail.status = if is_error {
        ToolInvocationStatus::Error
    } else {
        ToolInvocationStatus::Ok
    };
    if content.is_some() {
        detail.output_text = content;
    }
}

fn tool_result_block_parts(block: &PublicToolResultBlockV1) -> (Option<String>, bool) {
    let mut text = String::new();
    for content in &block.content {
        if let PublicToolResultContentV1::Text(part) = content {
            if !text.is_empty() {
                text.push('\n');
            }
            text.push_str(&part.text.text);
        }
    }
    (
        if text.is_empty() { None } else { Some(text) },
        block.is_error.unwrap_or(false),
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
    event: &DaemonEvent,
    registered_at: Option<&str>,
) -> Option<PendingInterrogative> {
    match event {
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
    let payload = serde_json::json!({
        "question": display,
        "text": display,
        "preview": preview.and_then(|preview| serde_json::to_value(preview).ok()),
    });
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
        payload,
    }
}

// ============================================================================
// Scratch artifact scanning
// ============================================================================

fn artifact_kind_for_extension(extension: &str) -> Option<ArtifactKind> {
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
        let path = entry.path();
        if path.is_dir() {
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
            live_turn_in_flight: false,
            last_error: None,
            slots: Vec::new(),
            turns: HashMap::new(),
            markers: HashMap::new(),
            unknown_order: Vec::new(),
            unknown_by_id: HashMap::new(),
            history_seen: HashSet::new(),
            history_item_count: 0,
            interrogatives: Vec::new(),
            pending_resync: None,
            state_refresh_requested: false,
            jobs_refresh_requested: false,
            catalog_refresh_requested: false,
            evidence: Vec::new(),
            evidence_revision: 0,
            pending_evidence_calls: HashMap::new(),
            projected_tool_meta: HashMap::new(),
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

    pub fn seed_evidence(&mut self, entries: Vec<EvidenceEntry>) {
        self.evidence = entries;
    }

    pub fn set_evidence(&mut self, entries: Vec<EvidenceEntry>) {
        if self.evidence != entries {
            self.evidence = entries;
            self.evidence_revision = self.evidence_revision.wrapping_add(1);
        }
    }

    pub fn merge_projected_tool_meta(
        &mut self,
        meta: HashMap<(u64, String), ProjectedToolResultMeta>,
    ) {
        self.projected_tool_meta.extend(meta);
    }

    pub fn surviving_turns(&self) -> Vec<(u64, Option<String>)> {
        let mut out = Vec::new();
        let mut idx = 0u64;
        for slot in &self.slots {
            if let TranscriptSlot::Turn(id) = slot {
                let prompt_id = self
                    .turns
                    .get(id)
                    .and_then(|t| t.prompt_id.clone())
                    .or_else(|| Some(id.clone()));
                out.push((idx, prompt_id));
                idx += 1;
            }
        }
        out
    }

    fn turn_index_for(&self, turn_id: &str) -> Option<u64> {
        let mut idx = 0u64;
        for slot in &self.slots {
            if let TranscriptSlot::Turn(id) = slot {
                if id == turn_id {
                    return Some(idx);
                }
                idx += 1;
            }
        }
        None
    }

    fn latest_turn_index(&self) -> u64 {
        let count = self
            .slots
            .iter()
            .filter(|slot| matches!(slot, TranscriptSlot::Turn(_)))
            .count();
        count.saturating_sub(1) as u64
    }

    fn latest_main_turn(&self) -> Option<(u64, Option<String>)> {
        let mut last: Option<(u64, Option<String>)> = None;
        let mut idx = 0u64;
        for slot in &self.slots {
            if let TranscriptSlot::Turn(id) = slot {
                let prompt_id = self
                    .turns
                    .get(id)
                    .and_then(|t| t.prompt_id.clone())
                    .or_else(|| Some(id.clone()));
                last = Some((idx, prompt_id));
                idx += 1;
            }
        }
        last
    }

    fn turn_prompt_id_at(&self, turn_index: u64) -> Option<String> {
        let mut idx = 0u64;
        for slot in &self.slots {
            if let TranscriptSlot::Turn(id) = slot {
                if idx == turn_index {
                    return self
                        .turns
                        .get(id)
                        .and_then(|t| t.prompt_id.clone())
                        .or_else(|| Some(id.clone()));
                }
                idx += 1;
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

        let mut models = daemon_catalog
            .map(|catalog| {
                catalog
                    .models
                    .iter()
                    .filter_map(catalog_model_entry)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        if models.is_empty() {
            if let Some(state) = state {
                models = state
                    .available_models
                    .iter()
                    .filter_map(catalog_model_entry)
                    .collect();
            }
        }

        let model_groups = state
            .and_then(|state| state.model_groups.as_ref())
            .map(catalog_model_groups)
            .unwrap_or_default();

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
        let flags = state
            .map(|state| {
                state
                    .flags
                    .iter()
                    .map(|flag| FlaggedFileEntry {
                        path: flag.path.clone(),
                        mode: Some(flag.mode.clone()),
                        note: None,
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let artifacts = state
            .and_then(|state| state.session_dir.as_ref())
            .map(|session_dir| scan_scratch_artifacts(&PathBuf::from(session_dir).join("scratch")))
            .unwrap_or_default();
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
                    let content = std::fs::read_to_string(plan).unwrap_or_default();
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

    pub fn transcript(&self) -> Vec<TranscriptItem> {
        let mut items = Vec::new();
        for slot in &self.slots {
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

    pub fn snapshot(&self) -> SessionViewSnapshot {
        SessionViewSnapshot {
            session_key: self.metadata.session_key.clone(),
            daemon_epoch: self.daemon_epoch.clone(),
            cursor: self.cursor.clone(),
            has_older_history: false,
            oldest_history_token: None,
            header: self.header(),
            catalog: self.catalog(),
            fyi_updates: self.fyi_updates(),
            queued_inputs: self.queued_inputs(),
            interrogatives: self.interrogatives.clone(),
            transcript: self.transcript(),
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
        let turn_in_flight = self.live_turn_in_flight
            || self
                .state
                .as_ref()
                .map(|state| state.turn_in_flight)
                .unwrap_or(false)
            || self
                .sync
                .as_ref()
                .is_some_and(|sync| sync.turn.as_ref().is_some_and(|t| t.phase != "idle"));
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
        let unread_completion = self
            .sync
            .as_ref()
            .map(|sync| sync.notification_count > 0)
            .unwrap_or(false);
        SessionActivitySummary {
            turn_in_flight,
            active_job_count,
            active_service_count,
            waiting_interrogative,
            unread_completion,
            discreet_error: self.last_error.clone(),
        }
    }

    pub fn summary(&self) -> SessionSummary {
        let header = self.header();
        let activity = self.activity();
        let archive_risk = archive_risk_from_activity(&activity);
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
            latest_fyi: self.latest_fyi(),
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
        let BaselineInput {
            sync,
            state,
            daemon_state,
            history_items,
            history_diagnostics,
            projected_tool_meta,
            jobs,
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
        if epoch_changed
            && matches!(
                self.reload_status.as_ref().map(|status| status.phase),
                Some(SessionReloadPhase::WaitingForIdle | SessionReloadPhase::Reloading)
            )
        {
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
        self.slots.clear();
        self.turns.clear();
        self.markers.clear();
        self.history_seen.clear();
        self.history_item_count = 0;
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
        self.live_turn_in_flight = false;
        self.last_error = None;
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

        for item in &history_items {
            let _ = self.apply_history_item(item, false, false);
        }

        if let Some(state_cwd) = state_value.cwd.as_deref().filter(|p| !p.trim().is_empty()) {
            if let Some(norm) = normalize_abs_path(state_cwd, &self.tracked_cwd) {
                self.tracked_cwd = norm;
            }
        }

        let active_turn_state = sync_value.turn.as_ref().filter(|t| t.phase != "idle");
        let active_turn_id = active_turn_state.map(|turn_state| {
            turn_state
                .prompt_id
                .clone()
                .unwrap_or_else(|| format!("turn-{}", turn_state.generation))
        });

        // Public history omits `non_public` `turn_outcome_v1` records in Polytoken 0.10.3.
        // Any historical turn that is not currently active in `/sync` is completed.
        let _ = self.finalize_inactive_turns(active_turn_id.as_deref());

        if let (Some(turn_state), Some(turn_id)) = (active_turn_state, active_turn_id) {
            let started = parse_uuid_v7_ms(&turn_id).unwrap_or_else(now_ms);
            {
                let turn = self.ensure_turn(&turn_id, Some(started));
                turn.generation = Some(turn_state.generation);
                if turn.prompt_id.is_none() {
                    turn.prompt_id = turn_state.prompt_id.clone();
                }
                turn.set_started(started);
                turn.set_phase(turn_state.phase.clone());
            }
            for block in &sync_value.active_blocks {
                match block {
                    PublicBlockV1::Text(text) => {
                        if let Some(turn) = self.turns.get_mut(&turn_id) {
                            turn.push_static_prose(&text.text.text);
                        }
                    }
                    PublicBlockV1::Thinking(thinking) => {
                        if let Some(turn) = self.turns.get_mut(&turn_id) {
                            turn.set_active_thinking(&thinking.text.text);
                        }
                    }
                    PublicBlockV1::ToolUse(tool_use) => {
                        let detail = tool_detail_from_parts(
                            tool_use.id.clone(),
                            tool_use.name.clone(),
                            tool_use.input.value.clone(),
                            None,
                        );
                        if let Some(turn) = self.turns.get_mut(&turn_id) {
                            turn.push_tool_detail(detail);
                        }
                    }
                    PublicBlockV1::ToolResult(result) => {
                        let (text, is_error) = tool_result_block_parts(result);
                        if let Some(turn) = self.turns.get_mut(&turn_id) {
                            turn.apply_tool_result_by_id(&result.tool_use_id, text, is_error);
                        }
                    }
                    PublicBlockV1::Image(_) | PublicBlockV1::Unknown(_) => {}
                }
            }
            self.live_turn_in_flight = true;
        }

        let surviving_turns = self.surviving_turns();
        let fresh_evidence = std::mem::take(&mut self.evidence);
        self.evidence = merge_reopened_evidence(
            prior_evidence,
            fresh_evidence,
            &surviving_turns,
            reason == SnapshotReplaceReason::Rewind,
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
        let mut events = self.record_unknown_diagnostics(&all_diagnostics);
        let snapshot = self.snapshot();
        events.push(BridgeEvent::SessionSnapshotReplaced {
            session_key: self.metadata.session_key.clone(),
            snapshot: Box::new(snapshot),
            reason,
        });
        events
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

    pub fn finalize_inactive_turns(&mut self, active_turn_id: Option<&str>) -> Vec<String> {
        let mut finalized = Vec::new();
        for slot in &self.slots {
            let TranscriptSlot::Turn(turn_id) = slot else {
                continue;
            };
            if active_turn_id == Some(turn_id.as_str()) {
                continue;
            }
            if let Some(turn) = self.turns.get_mut(turn_id) {
                if turn.finalize_inferred_completed() {
                    finalized.push(turn_id.clone());
                }
            }
        }
        finalized
    }

    fn ensure_turn(&mut self, turn_id: &str, started_ms: Option<i64>) -> &mut TurnTracker {
        if !self.turns.contains_key(turn_id) {
            self.turns.insert(
                turn_id.to_string(),
                TurnTracker::new(turn_id.to_string(), started_ms),
            );
            self.slots
                .push(TranscriptSlot::Turn(turn_id.to_string()));
        }
        self.turns
            .get_mut(turn_id)
            .expect("turn was just inserted")
    }

    fn turn_delta_events(&self, turn_id: &str) -> Vec<BridgeEvent> {
        let Some(turn) = self.turns.get(turn_id) else {
            return Vec::new();
        };
        vec![BridgeEvent::SessionTurnDelta {
            session_key: self.metadata.session_key.clone(),
            turn: turn.materialize(),
            fyi_updates: self.fyi_updates(),
            queued_inputs: self.queued_inputs(),
        }]
    }

    fn queue_updated_events(&self) -> Vec<BridgeEvent> {
        vec![BridgeEvent::SessionQueueUpdated {
            session_key: self.metadata.session_key.clone(),
            queued_inputs: self.queued_inputs(),
        }]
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

    fn header_updated_event(&self) -> Vec<BridgeEvent> {
        vec![BridgeEvent::SessionHeaderUpdated {
            session_key: self.metadata.session_key.clone(),
            header: self.header(),
        }]
    }

    fn attached_updated_event(&self) -> Vec<BridgeEvent> {
        vec![BridgeEvent::SessionAttachedUpdated {
            session_key: self.metadata.session_key.clone(),
            attached: self.attached(),
        }]
    }

    fn catalog_updated_event(&self) -> Vec<BridgeEvent> {
        vec![BridgeEvent::SessionCatalogUpdated {
            session_key: self.metadata.session_key.clone(),
            catalog: self.catalog(),
        }]
    }

    fn interrogatives_updated_event(&self) -> Vec<BridgeEvent> {
        vec![BridgeEvent::SessionInterrogativesUpdated {
            session_key: self.metadata.session_key.clone(),
            interrogatives: self.interrogatives.clone(),
        }]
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
            existing.kind = incoming.kind;
            if incoming.prompt_id.is_some() {
                existing.prompt_id = incoming.prompt_id;
            }
            if incoming.subagent_handle.is_some() {
                existing.subagent_handle = incoming.subagent_handle;
            }
            if existing.registered_at.is_none() {
                existing.registered_at = incoming.registered_at;
            }
            if incoming.question.is_some() {
                existing.question = incoming.question;
            }
            if !(incoming_is_preview && !existing_is_preview) {
                existing.payload = incoming.payload;
            }
            return true;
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
            vec![BridgeEvent::SessionTranscriptAppended {
                session_key: self.metadata.session_key.clone(),
                items: vec![TranscriptItem::LifecycleMarker(marker)],
            }]
        } else {
            Vec::new()
        }
    }

    // ------------------------------------------------------------------
    // History projection
    // ------------------------------------------------------------------

    fn apply_history_item(
        &mut self,
        item: &PublicHistoryItemV1,
        emit: bool,
        mark_warm_on_complete: bool,
    ) -> Vec<BridgeEvent> {
        if !self.history_seen.insert(item.raw_index) {
            return Vec::new();
        }
        self.history_item_count = self.history_seen.len();
        let emitted_ms = item.emitted_at.as_deref().and_then(parse_rfc3339_ms);
        match &item.body {
            PublicHistoryBodyV1::UserMessage(body) => {
                let turn_id = item
                    .prompt_id
                    .clone()
                    .unwrap_or_else(|| format!("turn-{}", item.raw_index));
                let user_ts_ms =
                    emitted_ms.or_else(|| item.prompt_id.as_deref().and_then(parse_uuid_v7_ms));
                let prior_finalized = if emit && !self.turns.contains_key(&turn_id) {
                    self.finalize_inactive_turns(Some(&turn_id))
                } else {
                    Vec::new()
                };
                let attachments = body
                    .attachments
                    .iter()
                    .map(|attachment| UserPromptAttachment {
                        attachment_id: attachment.artifact_id.clone(),
                        media_type: attachment.media_type.clone(),
                        byte_length: Some(attachment.byte_length),
                        availability: Some(attachment.availability.clone()),
                        text_fallback: attachment.text_fallback.clone(),
                    })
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
                    let mut events = Vec::new();
                    for id in prior_finalized {
                        events.extend(self.turn_delta_events(&id));
                    }
                    events.extend(self.turn_delta_events(&turn_id));
                    events
                } else {
                    Vec::new()
                }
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
                    self.turn_delta_events(&turn_id)
                } else {
                    Vec::new()
                }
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
                        let (text, is_error) = tool_result_block_parts(result);
                        turn.apply_tool_result_by_id(&result.tool_use_id, text, is_error);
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
                    self.turn_delta_events(&turn_id)
                } else {
                    Vec::new()
                }
            }
            PublicHistoryBodyV1::TurnOutcomeV1(body) => {
                let turn_id = body.prompt_id.clone();
                let ended_ms = parse_rfc3339_ms(&body.ended_at).or(emitted_ms);
                let start_hint = parse_uuid_v7_ms(&turn_id);
                let completed = is_completed_outcome(&body.outcome);
                let turn = self.ensure_turn(&turn_id, start_hint);
                turn.flush_all_open_text_blocks();
                turn.clear_active_thinking();
                turn.prompt_id = Some(turn_id.clone());
                let duration_ms = turn.duration_ms(ended_ms);
                turn.ended_at_ms = ended_ms;
                turn.completion =
                    completion_from_outcome(&body.outcome, body.superseded_by.clone(), duration_ms);
                turn.inferred_outcome = false;
                turn.has_outcome = true;
                if mark_warm_on_complete && completed {
                    self.mark_warm(None, None, ended_ms.unwrap_or_else(now_ms));
                }
                if emit {
                    self.turn_delta_events(&turn_id)
                } else {
                    Vec::new()
                }
            }
            PublicHistoryBodyV1::FacetSwitch(body) => {
                let marker = LifecycleMarkerItem {
                    id: format!("marker-{}", item.raw_index),
                    marker_type: LifecycleMarkerType::FacetSwitch,
                    rewind_target_id: item.prompt_id.clone(),
                    label: format!("Facet: {} -> {}", body.from, body.to),
                    detail: Some(serde_json::to_value(body).unwrap_or(serde_json::Value::Null)),
                };
                self.add_marker(marker.id.clone(), marker, emit)
            }
            PublicHistoryBodyV1::ModelSwitch(body) => {
                let marker = LifecycleMarkerItem {
                    id: format!("marker-{}", item.raw_index),
                    marker_type: LifecycleMarkerType::ModelSwitch,
                    rewind_target_id: item.prompt_id.clone(),
                    label: format!("Model: {} -> {}", body.from_model, body.to_model),
                    detail: Some(serde_json::to_value(body).unwrap_or(serde_json::Value::Null)),
                };
                self.add_marker(marker.id.clone(), marker, emit)
            }
            PublicHistoryBodyV1::Compaction(body) => {
                let marker = LifecycleMarkerItem {
                    id: format!("marker-{}", item.raw_index),
                    marker_type: LifecycleMarkerType::Compaction,
                    rewind_target_id: item.prompt_id.clone(),
                    label: "Context compacted".to_string(),
                    detail: Some(serde_json::json!({
                        "compaction_id": body.compaction_id,
                        "summary": body.summary.text,
                    })),
                };
                self.add_marker(marker.id.clone(), marker, emit)
            }
            PublicHistoryBodyV1::ContextCleared(body) => {
                let marker = LifecycleMarkerItem {
                    id: format!("marker-{}", item.raw_index),
                    marker_type: LifecycleMarkerType::ContextCleared,
                    rewind_target_id: item.prompt_id.clone(),
                    label: "Context cleared".to_string(),
                    detail: Some(serde_json::to_value(body).unwrap_or(serde_json::Value::Null)),
                };
                self.add_marker(marker.id.clone(), marker, emit)
            }
            PublicHistoryBodyV1::SystemReminder(body) => {
                let marker = LifecycleMarkerItem {
                    id: format!("marker-{}", item.raw_index),
                    marker_type: LifecycleMarkerType::SystemNotice,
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
                let marker = LifecycleMarkerItem {
                    id: format!("marker-{}", item.raw_index),
                    marker_type: LifecycleMarkerType::SystemNotice,
                    rewind_target_id: None,
                    label: body
                        .text
                        .clone()
                        .filter(|text| !text.is_empty())
                        .unwrap_or_else(|| body.kind.clone()),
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
        for item in &page.items {
            events.extend(self.apply_history_item(item, true, true));
        }
        events.extend(self.record_unknown_diagnostics(diagnostics));
        events
    }

    // ------------------------------------------------------------------
    // Live sync records
    // ------------------------------------------------------------------

    pub fn apply_sync_record(
        &mut self,
        record: &SyncRecordV1,
        diagnostics: &[UnknownWireDiagnostic],
    ) -> Vec<BridgeEvent> {
        self.cursor = record.revision.clone();
        let emitted_ms = parse_rfc3339_ms(&record.emitted_at).unwrap_or_else(now_ms);
        let mut events = self.record_unknown_diagnostics(diagnostics);
        if matches!(&record.record, SyncRecordKindV1::Unknown(_)) && diagnostics.is_empty() {
            if let SyncRecordKindV1::Unknown(variant) = &record.record {
                events.extend(self.record_unknown_diagnostics(std::slice::from_ref(&variant.diagnostic)));
            }
        }
        match &record.record {
            SyncRecordKindV1::EpochStarted(body) => {
                if !self.daemon_epoch.is_empty() && body.epoch != self.daemon_epoch {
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
                    events.extend(self.turn_delta_events(&id));
                }
                let turn = self.ensure_turn(&body.prompt_id, Some(emitted_ms));
                turn.prompt_id = Some(body.prompt_id.clone());
                turn.touch_activity(Some(emitted_ms));
                turn.reopen_if_inferred(emitted_ms, None);
                events.extend(self.turn_delta_events(&body.prompt_id));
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
                let reason = if body.reason == "rewind" {
                    SnapshotReplaceReason::Rewind
                } else {
                    SnapshotReplaceReason::Resync
                };
                self.pending_resync = Some((body.reason.clone(), reason));
            }
            SyncRecordKindV1::TurnStarted(body) => {
                for id in self.finalize_inactive_turns(Some(&body.prompt_id)) {
                    events.extend(self.turn_delta_events(&id));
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
                self.live_turn_in_flight = true;
                events.extend(self.turn_delta_events(&body.prompt_id));
            }
            SyncRecordKindV1::TurnPhaseChanged(body) => {
                if let Some(sync) = self.sync.as_mut() {
                    if let Some(sync_turn) = sync.turn.as_mut() {
                        sync_turn.phase = body.phase.clone();
                        sync_turn.generation = body.generation;
                        sync_turn.prompt_id = Some(body.prompt_id.clone());
                    }
                }
                let turn = self.ensure_turn(&body.prompt_id, Some(emitted_ms));
                turn.prompt_id = Some(body.prompt_id.clone());
                turn.generation = Some(body.generation);
                turn.touch_activity(Some(emitted_ms));
                turn.reopen_if_inferred(emitted_ms, None);
                if !turn.has_outcome {
                    turn.set_phase(body.phase.clone());
                }
                events.extend(self.turn_delta_events(&body.prompt_id));
            }
            SyncRecordKindV1::RetryScheduled(body) => {
                if let Some(prompt_id) = &body.prompt_id {
                    let turn = self.ensure_turn(prompt_id, Some(emitted_ms));
                    turn.reopen_if_inferred(emitted_ms, None);
                    if !turn.has_outcome {
                        turn.set_phase(format!("retrying ({}/{})", body.attempt, body.max_retries));
                    }
                    events.extend(self.turn_delta_events(prompt_id));
                }
            }
            SyncRecordKindV1::TurnCancelRequested(body) => {
                if let Some(prompt_id) = &body.prompt_id {
                    let turn = self.ensure_turn(prompt_id, Some(emitted_ms));
                    turn.reopen_if_inferred(emitted_ms, None);
                    if !turn.has_outcome {
                        turn.set_phase("cancelling");
                    }
                    events.extend(self.turn_delta_events(prompt_id));
                }
            }
            SyncRecordKindV1::TurnCompleted(body) => {
                let mut completed_now = false;
                {
                    let turn = self.ensure_turn(&body.prompt_id, Some(emitted_ms));
                    turn.flush_all_open_text_blocks();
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
                    self.mark_warm(None, None, emitted_ms);
                }
                self.live_turn_in_flight = false;
                events.extend(self.turn_delta_events(&body.prompt_id));
            }
            SyncRecordKindV1::TurnFailed(body) => {
                let last_error;
                {
                    let turn = self.ensure_turn(&body.prompt_id, Some(emitted_ms));
                    turn.flush_all_open_text_blocks();
                    turn.clear_active_thinking();
                    turn.prompt_id = Some(body.prompt_id.clone());
                    turn.generation = Some(body.generation);
                    let duration_ms = turn.duration_ms(Some(emitted_ms));
                    turn.ended_at_ms = Some(emitted_ms);
                    turn.completion = TurnCompletionState::Failed {
                        duration_ms,
                        error_message: body.reason.clone(),
                        raw: None,
                    };
                    turn.inferred_outcome = false;
                    turn.has_outcome = true;
                    last_error = body.reason.clone();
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
                self.last_error = Some(last_error);
                self.live_turn_in_flight = false;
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
                    turn.prompt_id = Some(event.prompt_id.clone());
                    turn.set_started(event_ms);
                    turn.begin_live_message();
                    if !turn.has_outcome {
                        turn.set_phase("streaming");
                    }
                    self.live_turn_in_flight = true;
                    events.extend(self.turn_delta_events(&event.prompt_id));
                }
            }
            DaemonEvent::ContentBlockStart(event) => {
                if event.subagent_handle.is_none()
                    && matches!(&event.block_type, ContentBlockKind::Text(_))
                {
                    let turn = self.ensure_turn(&event.prompt_id, Some(event_ms));
                    turn.prompt_id = Some(event.prompt_id.clone());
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
                                events.extend(self.turn_delta_events(&event.prompt_id));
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
                                events.extend(self.turn_delta_events(&event.prompt_id));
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
                    events.extend(self.turn_delta_events(&event.prompt_id));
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
                    events.extend(self.turn_delta_events(&event.prompt_id));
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
                let ended_ms = parse_rfc3339_ms(&event.ended_at).unwrap_or(event_ms);
                let completed = is_completed_outcome(&event.outcome);
                {
                    let turn = self.ensure_turn(&event.prompt_id, Some(event_ms));
                    turn.flush_all_open_text_blocks();
                    turn.clear_active_thinking();
                    turn.prompt_id = Some(event.prompt_id.clone());
                    let duration_ms = turn.duration_ms(Some(ended_ms));
                    turn.ended_at_ms = Some(ended_ms);
                    turn.completion = completion_from_outcome(
                        &event.outcome,
                        event.superseded_by.clone(),
                        duration_ms,
                    );
                    turn.inferred_outcome = false;
                    turn.has_outcome = true;
                }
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
                self.live_turn_in_flight = false;
                events.extend(self.turn_delta_events(&event.prompt_id));
            }
            DaemonEvent::SessionIdle(_) => {
                self.live_turn_in_flight = false;
            }
            DaemonEvent::TurnCancelled(event) => {
                if event.subagent_handle.is_none() {
                    {
                        let turn = self.ensure_turn(&event.prompt_id, Some(event_ms));
                        turn.clear_active_thinking();
                        turn.prompt_id = Some(event.prompt_id.clone());
                        let duration_ms = turn.duration_ms(Some(event_ms));
                        turn.ended_at_ms = Some(event_ms);
                        turn.completion = TurnCompletionState::Cancelled {
                            duration_ms,
                            reason: Some(event.reason.clone()),
                        };
                        turn.inferred_outcome = false;
                        turn.has_outcome = true;
                    }
                    if let Some(sync) = self.sync.as_mut() {
                        if sync
                            .turn
                            .as_ref()
                            .is_some_and(|t| t.prompt_id.as_deref() == Some(event.prompt_id.as_str()))
                        {
                            sync.turn = None;
                        }
                    }
                    self.live_turn_in_flight = false;
                    events.extend(self.turn_delta_events(&event.prompt_id));
                }
            }
            DaemonEvent::HarnessError(event) => {
                if event.subagent_handle.is_none() {
                    {
                        let turn = self.ensure_turn(&event.prompt_id, Some(event_ms));
                        turn.clear_active_thinking();
                        turn.prompt_id = Some(event.prompt_id.clone());
                        let duration_ms = turn.duration_ms(Some(event_ms));
                        turn.ended_at_ms = Some(event_ms);
                        turn.completion = TurnCompletionState::Failed {
                            duration_ms,
                            error_message: event.reason.clone(),
                            raw: serde_json::to_value(event).ok(),
                        };
                        turn.inferred_outcome = false;
                        turn.has_outcome = true;
                    }
                    if let Some(sync) = self.sync.as_mut() {
                        if sync
                            .turn
                            .as_ref()
                            .is_some_and(|t| t.prompt_id.as_deref() == Some(event.prompt_id.as_str()))
                        {
                            sync.turn = None;
                        }
                    }
                    self.last_error = Some(event.reason.clone());
                    self.live_turn_in_flight = false;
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
                    self.last_error = Some(
                        value_to_string(&event.error)
                            .unwrap_or_else(|| event.error.to_string()),
                    );
                }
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
                        marker_type: LifecycleMarkerType::SessionRewound,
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
            DaemonEvent::CompactionComplete(_) => {
                self.state_refresh_requested = true;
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
                        events.push(ev);
                    }
                } else if let Some(ev) = self.set_reload_status(Some(
                    reload_status_waiting_for_idle(
                        "Reload queued; waiting for the current turn or active work to finish.",
                    ),
                )) {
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
                            events.push(ev);
                        }
                    }
                }
            }
            _ => {}
        }
        events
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
        turn.push_tool_detail(detail);
    }

    fn apply_tool_result_event(&mut self, event: &ToolResultDaemonEvent) {
        let turn = self.ensure_turn(&event.prompt_id, None);
        turn.prompt_id = Some(event.prompt_id.clone());
        turn.apply_tool_result_by_id(
            &event.call_id,
            event.content.clone(),
            event.is_error.unwrap_or(false),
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
        if let Some(existing) = self.evidence.iter_mut().find(|e| {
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
            if let Some(norm) = write_target.and_then(|p| normalize_abs_path(p, active_cwd)) {
                if existing.abs_path != norm {
                    existing.abs_path = norm;
                    changed = true;
                }
            }
            if existing.diff_preview.is_none() && diff_preview.is_some() {
                existing.diff_preview = diff_preview;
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
                    .and_then(|p| normalize_abs_path(p, &active_cwd));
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
                .and_then(|p| normalize_abs_path(p, &active_cwd))
        };

        let Some(abs_path) = abs_path else {
            return;
        };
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
        } else if let Some(target_turn) = rewound_to_prompt_id.and_then(|pid| self.turn_index_for(pid)) {
            self.evidence.retain(|entry| entry.turn_index < target_turn);
            self.subagent_parent_turns
                .retain(|_, (turn_idx, _)| *turn_idx < target_turn);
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
        self.state = Some(state);
        let mut events = self.record_unknown_diagnostics(diagnostics);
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
                    if let Some(existing) = self
                        .interrogatives
                        .iter_mut()
                        .find(|existing| existing.id == pending.id)
                    {
                        if existing.registered_at.is_none() {
                            existing.registered_at = pending.registered_at;
                        }
                    } else {
                        self.interrogatives.push(pending);
                    }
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

    pub fn apply_jobs(&mut self, jobs: Vec<JobSummary>) -> Vec<BridgeEvent> {
        self.jobs = jobs;
        self.attached_updated_event()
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

fn catalog_model_entry(value: &serde_json::Value) -> Option<CatalogModelEntry> {
    let locator = value
        .get("locator")
        .or_else(|| value.get("name"))
        .or_else(|| value.get("id"))
        .and_then(serde_json::Value::as_str)?;
    let reasoning_efforts = value
        .get("reasoning_efforts")
        .or_else(|| value.get("reasoningEfforts"))
        .and_then(serde_json::Value::as_array)
        .map(|efforts| {
            efforts
                .iter()
                .filter_map(|effort| {
                    effort
                        .as_str()
                        .map(str::to_string)
                        .or_else(|| effort.get("name").and_then(serde_json::Value::as_str).map(str::to_string))
                        .or_else(|| effort.get("id").and_then(serde_json::Value::as_str).map(str::to_string))
                })
                .collect::<Vec<_>>()
        });
    Some(CatalogModelEntry {
        locator: locator.to_string(),
        provider: value
            .get("provider")
            .or_else(|| value.get("provider_name"))
            .and_then(serde_json::Value::as_str)
            .map(str::to_string),
        family: value
            .get("family")
            .or_else(|| value.get("variant"))
            .and_then(serde_json::Value::as_str)
            .map(str::to_string),
        reasoning_efforts,
        default_reasoning: value
            .get("default_reasoning")
            .or_else(|| value.get("default_reasoning_effort"))
            .or_else(|| value.get("default_effort"))
            .and_then(serde_json::Value::as_str)
            .map(str::to_string),
        request_options: value
            .get("request_options")
            .cloned()
            .filter(|options| !options.is_null()),
    })
}

fn catalog_model_groups(value: &serde_json::Value) -> Vec<CatalogModelGroupEntry> {
    let mut groups = Vec::new();
    if let Some(array) = value.as_array() {
        for item in array {
            let Some(name) = item
                .get("name")
                .or_else(|| item.get("id"))
                .and_then(serde_json::Value::as_str)
            else {
                continue;
            };
            let members = item
                .get("members")
                .or_else(|| item.get("models"))
                .and_then(serde_json::Value::as_array)
                .map(|members| {
                    members
                        .iter()
                        .filter_map(serde_json::Value::as_str)
                        .map(str::to_string)
                        .collect::<Vec<_>>()
                });
            groups.push(CatalogModelGroupEntry {
                name: name.to_string(),
                members,
            });
        }
    } else if let Some(object) = value.as_object() {
        for (name, members_value) in object {
            let members = match members_value {
                serde_json::Value::String(member) => Some(vec![member.clone()]),
                serde_json::Value::Array(items) => Some(
                    items
                        .iter()
                        .filter_map(serde_json::Value::as_str)
                        .map(str::to_string)
                        .collect(),
                ),
                _ => None,
            };
            groups.push(CatalogModelGroupEntry {
                name: name.clone(),
                members,
            });
        }
    }
    groups
}

/// Best-effort projection of subagent history messages into transcript items.
pub fn project_subagent_history(
    handle: &str,
    raw: &[serde_json::Value],
) -> pt_bridge::SubagentHistoryResponse {
    let metadata = SessionMetadata::local(format!("subagent-{handle}"), "");
    let mut reducer = SessionReducer::new(metadata);
    for value in raw {
        if let Ok(item) = serde_json::from_value::<PublicHistoryItemV1>(value.clone()) {
            let _ = reducer.apply_history_item(&item, false, false);
        }
    }
    let _ = reducer.finalize_inactive_turns(None);
    let items = reducer.transcript();
    pt_bridge::SubagentHistoryResponse {
        handle: handle.to_string(),
        model: None,
        subagent_type: None,
        status: "unknown".to_string(),
        items,
    }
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
    fn summary_populates_latest_fyi_from_conversation_updates() {
        let mut reducer = SessionReducer::new(SessionMetadata {
            session_key: "local:fyi-test".to_string(),
            host_id: "local".to_string(),
            remote_host_label: None,
            session_id: "fyi-test".to_string(),
            project_path: "/tmp/proj".to_string(),
            project_name: "proj".to_string(),
            started_at: None,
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

        // Subagent projection should also preserve attachments.
        let raw_items: Vec<serde_json::Value> = items
            .iter()
            .map(|item| serde_json::to_value(item).expect("serialize history item"))
            .collect();
        let subagent = project_subagent_history("sub-1", &raw_items);
        let sub_turn = match &subagent.items[0] {
            TranscriptItem::Turn(turn) => turn,
            other => panic!("expected turn, got {other:?}"),
        };
        assert_eq!(
            sub_turn.user_prompt.as_ref().map(|p| &p.attachments),
            Some(&with_images.attachments)
        );
    }
}

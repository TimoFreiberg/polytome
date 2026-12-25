//! Session baseline loading, dual-stream subscription and automatic resynchronization.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use pt_bridge::{
    BridgeEvent, EvidenceEntry, LoadOlderHistoryResponse, SessionReloadStatus, SessionSummary,
    SessionViewSnapshot, SnapshotReplaceReason, UnknownWireDiagnostic,
};
use pt_wire::{DaemonEventEnvelope, PublicHistoryBodyV1, SyncRecordKindV1, SyncRecordV1};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;

use crate::activity::SessionActivityMachine;
use crate::client::{fetch_history_tail, DaemonClient, Fetched};
use crate::error::ClientError;
use crate::reducer::{
    active_sync_confirmed_after_history, extract_log_jsonl_timestamps_from_path,
    idle_sync_confirmed_after_history, needs_log_timestamp_fallback, parse_diff_preview_value,
    BaselineHistoryTruncation, BaselineInput, HistoryTimestampFallbacks, LoadOlderHistoryError,
    ProjectedToolResultMeta, SessionMetadata, SessionReducer, DEFAULT_MAX_RETAINED_TURNS,
    DEFAULT_OLDER_HISTORY_PAGE_TURNS, DEFAULT_SNAPSHOT_WINDOW_TURNS,
};
use crate::sse::WireFrame;

pub const DEFAULT_MAX_BASELINE_HISTORY_PAGES: usize = 100;
pub const DEFAULT_BASELINE_HISTORY_PAGE_SIZE: u64 = 500;
pub const DEFAULT_INBOUND_SSE_CAPACITY: usize = 512;
pub const DEFAULT_OUTBOUND_EVENT_CAPACITY: usize = 256;
pub const DEFAULT_TURN_DELTA_COALESCE_INTERVAL: Duration = Duration::from_millis(24);

enum ProjectedMetaUpdate {
    Unchanged,
    Merge {
        meta: HashMap<(u64, String), ProjectedToolResultMeta>,
        cursor: u64,
    },
    Replace {
        meta: HashMap<(u64, String), ProjectedToolResultMeta>,
        cursor: u64,
    },
}

/// Atomic snapshot of subscriber state for handing off to background polling on unsubscribe.
#[derive(Debug, Clone)]
pub struct SubscriberHandoffSnapshot {
    pub cursor: String,
    pub daemon_epoch: String,
    pub known_history_count: usize,
    pub history_offset: u64,
    pub last_raw_index: Option<u64>,
    pub history_item_fingerprints: BTreeMap<u64, u64>,
    pub activity_machine: SessionActivityMachine,
}

/// Foreground subscriber: owns the reducer and can load baselines or ingest frames directly.
#[derive(Clone)]
pub struct SessionSubscriber {
    client: Arc<DaemonClient>,
    metadata: SessionMetadata,
    reducer: Arc<Mutex<SessionReducer>>,
    delta_fetch_lock: Arc<tokio::sync::Mutex<()>>,
    delta_fetch_dirty: Arc<AtomicBool>,
    max_baseline_history_pages: usize,
    baseline_history_page_size: u64,
    local_log_path: Option<PathBuf>,
}

impl SessionSubscriber {
    pub fn new(client: Arc<DaemonClient>, metadata: SessionMetadata) -> Self {
        let reducer = SessionReducer::new(metadata.clone());
        Self {
            client,
            metadata,
            reducer: Arc::new(Mutex::new(reducer)),
            delta_fetch_lock: Arc::new(tokio::sync::Mutex::new(())),
            delta_fetch_dirty: Arc::new(AtomicBool::new(false)),
            max_baseline_history_pages: DEFAULT_MAX_BASELINE_HISTORY_PAGES,
            baseline_history_page_size: DEFAULT_BASELINE_HISTORY_PAGE_SIZE,
            local_log_path: None,
        }
    }

    pub fn with_local_log_path(mut self, path: Option<PathBuf>) -> Self {
        self.local_log_path = path;
        self
    }

    pub fn with_baseline_history_limits(mut self, max_pages: usize, page_size: u64) -> Self {
        self.max_baseline_history_pages = max_pages.max(1);
        self.baseline_history_page_size = page_size.max(1);
        self
    }

    pub fn with_snapshot_window_turns(self, turns: usize) -> Self {
        self.lock_reducer().set_snapshot_window_turns(turns);
        self
    }

    pub fn with_older_history_page_turns(self, turns: usize) -> Self {
        self.lock_reducer().set_older_history_page_turns(turns);
        self
    }

    pub fn with_max_retained_turns(self, turns: usize) -> Self {
        self.lock_reducer().set_max_retained_turns(turns);
        self
    }

    pub fn evicted_turn_count(&self) -> usize {
        self.lock_reducer().evicted_turn_count()
    }

    pub fn load_older_history(
        &self,
        before_token: &str,
        max_turns: Option<usize>,
    ) -> Result<LoadOlderHistoryResponse, LoadOlderHistoryError> {
        self.lock_reducer()
            .load_older_history(before_token, max_turns)
    }

    pub fn history_truncation(&self) -> Option<BaselineHistoryTruncation> {
        self.lock_reducer().history_truncation().cloned()
    }

    pub fn metadata(&self) -> &SessionMetadata {
        &self.metadata
    }

    pub fn reload_status(&self) -> Option<SessionReloadStatus> {
        self.lock_reducer().reload_status()
    }

    pub fn reload_event_seq(&self) -> u64 {
        self.lock_reducer().reload_event_seq()
    }

    pub fn reload_completed_seq(&self) -> u64 {
        self.lock_reducer().reload_completed_seq()
    }

    pub fn seed_reload_status(&self, status: Option<SessionReloadStatus>) {
        self.lock_reducer().seed_reload_status(status);
    }

    pub fn set_reload_status(&self, status: Option<SessionReloadStatus>) -> Option<BridgeEvent> {
        self.lock_reducer().set_reload_status(status)
    }

    pub fn client(&self) -> &Arc<DaemonClient> {
        &self.client
    }

    pub fn set_cache_ttl_ms(&self, cache_ttl_ms: i64) {
        self.lock_reducer().set_cache_ttl_ms(cache_ttl_ms);
    }

    fn lock_reducer(&self) -> std::sync::MutexGuard<'_, SessionReducer> {
        self.reducer
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn snapshot(&self) -> SessionViewSnapshot {
        self.lock_reducer().snapshot()
    }

    pub fn summary(&self) -> SessionSummary {
        self.lock_reducer().summary()
    }

    pub fn has_dirty_turns(&self) -> bool {
        self.lock_reducer().has_dirty_turns()
    }

    pub fn flush_dirty_turns(&self) -> Vec<BridgeEvent> {
        self.lock_reducer().flush_dirty_turns()
    }

    pub fn activity_machine(&self) -> SessionActivityMachine {
        self.lock_reducer().activity_machine().clone()
    }

    pub fn seed_activity_machine(&self, machine: SessionActivityMachine) {
        self.lock_reducer().seed_activity_machine(machine);
    }

    pub fn is_outcome_pending(&self) -> bool {
        self.lock_reducer().activity_machine().is_outcome_pending()
    }

    pub fn sync_read_state(&self, activity: &pt_bridge::SessionActivitySummary) {
        self.lock_reducer().sync_read_state(activity);
    }

    pub fn cursor(&self) -> String {
        self.lock_reducer().cursor().to_string()
    }

    pub fn daemon_epoch(&self) -> String {
        self.lock_reducer().daemon_epoch().to_string()
    }

    pub fn known_history_count(&self) -> usize {
        self.lock_reducer().known_history_count()
    }

    pub fn history_item_fingerprints(&self) -> BTreeMap<u64, u64> {
        self.lock_reducer().history_item_fingerprints()
    }

    /// Atomically capture all reducer state needed to seed background tracking on unsubscribe.
    pub fn handoff_snapshot(&self) -> SubscriberHandoffSnapshot {
        let reducer = self.lock_reducer();
        let known_history_count = reducer.known_history_count();
        let history_item_fingerprints = reducer.history_item_fingerprints();
        let last_raw_index = history_item_fingerprints
            .keys()
            .next_back()
            .copied()
            .or_else(|| known_history_count.checked_sub(1).map(|n| n as u64));
        SubscriberHandoffSnapshot {
            cursor: reducer.cursor().to_string(),
            daemon_epoch: reducer.daemon_epoch().to_string(),
            known_history_count,
            history_offset: known_history_count as u64,
            last_raw_index,
            history_item_fingerprints,
            activity_machine: reducer.activity_machine().clone(),
        }
    }

    pub fn projected_history_cursor(&self) -> u64 {
        self.lock_reducer().projected_history_cursor()
    }

    pub fn last_history_delta_error(&self) -> Option<String> {
        self.lock_reducer()
            .last_history_delta_error()
            .map(str::to_string)
    }

    pub fn record_history_delta_error(&self, error: &ClientError) -> Vec<BridgeEvent> {
        self.lock_reducer().record_history_delta_error(error)
    }

    pub fn record_jobs_refresh_error(&self, error: &ClientError) -> Vec<BridgeEvent> {
        self.lock_reducer().record_jobs_refresh_error(error)
    }

    pub fn record_resync_decode_error(&self, error: &ClientError) -> Vec<BridgeEvent> {
        self.lock_reducer().record_resync_decode_error(error)
    }

    pub fn record_resync_decode_error_for(
        &self,
        error: &ClientError,
        reason: SnapshotReplaceReason,
    ) -> Vec<BridgeEvent> {
        self.lock_reducer()
            .record_resync_decode_error_for(error, reason)
    }

    pub fn warm_cache_at(&self, at_ms: i64) -> pt_bridge::WarmCacheStatus {
        self.lock_reducer().warm_cache_at(at_ms)
    }

    pub fn take_resync_request(&self) -> Option<(String, SnapshotReplaceReason)> {
        self.lock_reducer().take_resync_request()
    }

    pub fn take_state_refresh_request(&self) -> bool {
        self.lock_reducer().take_state_refresh_request()
    }

    pub fn take_jobs_refresh_request(&self) -> bool {
        self.lock_reducer().take_jobs_refresh_request()
    }

    pub fn take_catalog_refresh_request(&self) -> bool {
        self.lock_reducer().take_catalog_refresh_request()
    }

    pub fn evidence(&self) -> Vec<EvidenceEntry> {
        self.lock_reducer().evidence()
    }

    pub fn evidence_revision(&self) -> u64 {
        self.lock_reducer().evidence_revision()
    }

    pub fn seed_evidence(&self, entries: Vec<EvidenceEntry>) {
        self.lock_reducer().seed_evidence(entries);
    }

    pub fn set_evidence(&self, entries: Vec<EvidenceEntry>) {
        self.lock_reducer().set_evidence(entries);
    }

    pub fn merge_evidence_with<F>(&self, merge: F) -> Vec<EvidenceEntry>
    where
        F: FnOnce(Vec<EvidenceEntry>, &[(u64, Option<String>)]) -> Vec<EvidenceEntry>,
    {
        self.merge_evidence_with_revision(merge).1
    }

    pub fn merge_evidence_with_revision<F>(&self, merge: F) -> (u64, Vec<EvidenceEntry>)
    where
        F: FnOnce(Vec<EvidenceEntry>, &[(u64, Option<String>)]) -> Vec<EvidenceEntry>,
    {
        let mut reducer = self.lock_reducer();
        let current = reducer.evidence();
        let surviving_turns = reducer.surviving_turns();
        let merged = merge(current, &surviving_turns);
        reducer.set_evidence(merged.clone());
        let rev = reducer.evidence_revision();
        (rev, merged)
    }

    pub fn snapshot_evidence_with_revision(&self) -> (u64, Vec<EvidenceEntry>) {
        let reducer = self.lock_reducer();
        (reducer.evidence_revision(), reducer.evidence())
    }

    pub fn surviving_turns(&self) -> Vec<(u64, Option<String>)> {
        self.lock_reducer().surviving_turns()
    }

    pub fn session_dir(&self) -> Option<String> {
        self.lock_reducer().session_dir()
    }

    pub fn set_remote_scratch_artifacts(
        &self,
        artifacts: Vec<pt_bridge::ArtifactEntry>,
    ) -> Option<BridgeEvent> {
        self.lock_reducer().set_remote_scratch_artifacts(artifacts)
    }

    fn extract_projected_tool_meta(
        items: &[serde_json::Value],
        out: &mut HashMap<(u64, String), ProjectedToolResultMeta>,
    ) {
        for item in items {
            if item.get("type").and_then(serde_json::Value::as_str) != Some("tool_result") {
                continue;
            }
            let Some(raw_idx) = item
                .get("raw_history_index")
                .and_then(serde_json::Value::as_u64)
            else {
                continue;
            };
            let Some(call_id) = item
                .get("call_id")
                .or_else(|| item.get("tool_use_id"))
                .and_then(serde_json::Value::as_str)
            else {
                continue;
            };
            let write_target = item
                .get("write_target")
                .and_then(serde_json::Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(str::to_string);
            let diff_preview = item.get("live_display").and_then(parse_diff_preview_value);
            if write_target.is_some() || diff_preview.is_some() {
                out.insert(
                    (raw_idx, call_id.to_string()),
                    ProjectedToolResultMeta {
                        write_target,
                        diff_preview,
                    },
                );
            }
        }
    }

    async fn fetch_projected_tool_meta_from(
        &self,
        start_offset: u64,
    ) -> (HashMap<(u64, String), ProjectedToolResultMeta>, u64) {
        let mut projected_tool_meta = HashMap::new();
        let mut proj_offset = start_offset;
        for _ in 0..100 {
            let Ok(page) = self
                .client
                .get_projected_history(Some(proj_offset), Some(500))
                .await
            else {
                break;
            };
            let count = page.items.len() as u64;
            Self::extract_projected_tool_meta(&page.items, &mut projected_tool_meta);
            proj_offset = proj_offset.saturating_add(count);
            if count == 0 || proj_offset >= page.total_projected_items {
                break;
            }
        }
        (projected_tool_meta, proj_offset)
    }

    async fn fetch_projected_tool_meta_incremental(&self, start_cursor: u64) -> ProjectedMetaUpdate {
        let first_page = match self
            .client
            .get_projected_history(Some(start_cursor), Some(500))
            .await
        {
            Ok(page) => page,
            Err(ClientError::Http { status: 400, .. }) if start_cursor > 0 => {
                let (meta, cursor) = self.fetch_projected_tool_meta_from(0).await;
                return ProjectedMetaUpdate::Replace { meta, cursor };
            }
            Err(_) => return ProjectedMetaUpdate::Unchanged,
        };

        // Detect projected-history rewind/compaction/discontinuity and rebuild from offset 0.
        if start_cursor > 0
            && (first_page.total_projected_items < start_cursor || first_page.offset < start_cursor)
        {
            let (meta, cursor) = self.fetch_projected_tool_meta_from(0).await;
            return ProjectedMetaUpdate::Replace { meta, cursor };
        }

        let mut projected_tool_meta = HashMap::new();
        let first_count = first_page.items.len() as u64;
        Self::extract_projected_tool_meta(&first_page.items, &mut projected_tool_meta);
        let mut proj_offset = start_cursor.saturating_add(first_count);

        if first_count > 0 && proj_offset < first_page.total_projected_items {
            for _ in 1..100 {
                let Ok(page) = self
                    .client
                    .get_projected_history(Some(proj_offset), Some(500))
                    .await
                else {
                    break;
                };
                if page.total_projected_items < proj_offset || page.offset < proj_offset {
                    let (meta, cursor) = self.fetch_projected_tool_meta_from(0).await;
                    return ProjectedMetaUpdate::Replace { meta, cursor };
                }
                let count = page.items.len() as u64;
                Self::extract_projected_tool_meta(&page.items, &mut projected_tool_meta);
                proj_offset = proj_offset.saturating_add(count);
                if count == 0 || proj_offset >= page.total_projected_items {
                    break;
                }
            }
        }

        ProjectedMetaUpdate::Merge {
            meta: projected_tool_meta,
            cursor: proj_offset,
        }
    }

    pub async fn load_baseline(
        &self,
        reason: SnapshotReplaceReason,
    ) -> Result<Vec<BridgeEvent>, ClientError> {
        const MAX_BASELINE_VALIDATION_ATTEMPTS: usize = 2;
        for attempt in 0..MAX_BASELINE_VALIDATION_ATTEMPTS {
            // Record reducer event sequence numbers before fetching so concurrent live
            // monitor/autodrain events arriving mid-fetch are never overwritten.
            let (monitor_seq_before, autodrain_seq_before) = self.lock_reducer().setting_event_seqs();
            // Read /sync first so any MonitorChanged / autodrain mutation committed AFTER
            // our get_permission_monitor() / get_notification_autodrain() calls is guaranteed
            // to have revision > sync.cursor and be replayed by open_sync_event_stream(&cursor).
            let sync = self.client.get_sync().await?;
            let (state_res, daemon_state_res, jobs_res, permission_monitor, notification_autodrain) = tokio::join!(
                self.client.get_state(),
                self.client.get_daemon_state(),
                self.client.get_jobs_fetched(),
                async { self.client.get_permission_monitor().await.ok() },
                async {
                    self.client
                        .get_notification_autodrain()
                        .await
                        .ok()
                        .map(|r| r.notification_autodrain)
                },
            );
            let state = state_res?;
            let daemon_state = daemon_state_res?;
            let Fetched {
                value: jobs,
                diagnostics: jobs_diagnostics,
            } = jobs_res?;

            // Follow `next_page` all the way to the true tail (retrying HTTP 410
            // `checkpoint_expired` from `checkpoint=fresh` with bounded retries).
            // Memory bounds are enforced on reduced turns in `SessionReducer` while
            // preserving carried CWD and evidence state.
            let tail = fetch_history_tail(&self.client, usize::MAX).await?;
            if !tail.is_complete()
                || tail.pages.last().is_some_and(|page| page.value.truncated)
                || tail.total_items != Some(tail.item_count() as u64)
            {
                return Err(ClientError::Decode("incomplete baseline history".into()));
            }
            let pre_idle = sync
                .value
                .turn
                .as_ref()
                .is_none_or(|t| t.phase == "idle")
                && !state.value.turn_in_flight;
            let post_history_sync = self.client.get_sync().await.ok().map(|f| f.value);
            let sync_confirmed = if pre_idle {
                idle_sync_confirmed_after_history(&sync.value, post_history_sync.as_ref())
            } else {
                active_sync_confirmed_after_history(&sync.value, post_history_sync.as_ref())
            };
            if attempt + 1 < MAX_BASELINE_VALIDATION_ATTEMPTS && !sync_confirmed {
                continue;
            }
            let mut history_items = Vec::with_capacity(tail.item_count());
            let mut history_diagnostics = Vec::new();
            for Fetched { value, diagnostics } in tail.pages {
                history_diagnostics.extend(diagnostics);
                history_items.extend(value.items);
            }
            let history_truncation = None;

            let timestamp_fallbacks = match self.local_log_path.clone() {
                Some(path) if needs_log_timestamp_fallback(&history_items) => {
                    tokio::task::spawn_blocking(move || extract_log_jsonl_timestamps_from_path(&path))
                        .await
                        .unwrap_or_default()
                }
                _ => HistoryTimestampFallbacks::default(),
            };

            let (projected_tool_meta, projected_history_cursor) =
                self.fetch_projected_tool_meta_from(0).await;

            self.client.set_correlation_from_sync(&sync.value);
            let input = BaselineInput {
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
            };
            let mut reducer = self.lock_reducer();
            reducer.set_timestamp_fallbacks(timestamp_fallbacks);
            let events = reducer.replace_baseline(input, reason);
            reducer.set_projected_history_cursor(projected_history_cursor);
            return Ok(events);
        }
        unreachable!("MAX_BASELINE_VALIDATION_ATTEMPTS >= 1")
    }

    pub async fn resync(&self, reason: SnapshotReplaceReason) -> Result<Vec<BridgeEvent>, ClientError> {
        self.load_baseline(reason).await
    }

    pub async fn resync_from_error(
        &self,
        error: &ClientError,
    ) -> Result<Option<Vec<BridgeEvent>>, ClientError> {
        if matches!(error, ClientError::ResyncRequired { .. }) {
            Ok(Some(
                self.load_baseline(SnapshotReplaceReason::Resync).await?,
            ))
        } else {
            Ok(None)
        }
    }

    pub async fn fetch_history_delta(&self) -> Result<Vec<BridgeEvent>, ClientError> {
        // Single-flight delta fetch: concurrent callers mark dirty and wait for the
        // active pass, which runs one trailing pass if new appends arrived mid-fetch.
        self.delta_fetch_dirty.store(true, Ordering::SeqCst);
        let _guard = self.delta_fetch_lock.lock().await;
        let mut all_events = Vec::new();

        while self.delta_fetch_dirty.swap(false, Ordering::SeqCst) {
            let tail = match fetch_history_tail(&self.client, usize::MAX).await {
                Ok(tail) => tail,
                Err(error) => {
                    self.lock_reducer().note_history_delta_error(&error);
                    return Err(error);
                }
            };
            let staged_pages = tail.pages;

            let has_tool_result = staged_pages.iter().any(|page| {
                page.value
                    .items
                    .iter()
                    .any(|item| matches!(item.body, PublicHistoryBodyV1::ToolResult(_)))
            });
            let projected_update = if has_tool_result {
                let start_cursor = self.projected_history_cursor();
                self.fetch_projected_tool_meta_incremental(start_cursor).await
            } else {
                ProjectedMetaUpdate::Unchanged
            };

            let mut reducer = self.lock_reducer();
            match projected_update {
                ProjectedMetaUpdate::Unchanged => {}
                ProjectedMetaUpdate::Merge { meta, cursor } => {
                    if !meta.is_empty() {
                        reducer.merge_projected_tool_meta(meta);
                    }
                    reducer.set_projected_history_cursor(cursor);
                }
                ProjectedMetaUpdate::Replace { meta, cursor } => {
                    reducer.replace_projected_tool_meta(meta, cursor);
                }
            }

            for Fetched { value, diagnostics } in staged_pages {
                all_events.extend(reducer.apply_history_page_incremental(&value, &diagnostics));
            }
        }
        Ok(all_events)
    }

    pub fn ingest_sync_record(
        &self,
        record: &SyncRecordV1,
        diagnostics: &[UnknownWireDiagnostic],
    ) -> Vec<BridgeEvent> {
        self.lock_reducer().apply_sync_record(record, diagnostics)
    }

    pub fn ingest_daemon_event(
        &self,
        envelope: &DaemonEventEnvelope,
        diagnostics: &[UnknownWireDiagnostic],
    ) -> Vec<BridgeEvent> {
        self.lock_reducer()
            .apply_daemon_event(envelope, diagnostics)
    }

    pub fn ingest_unknown_diagnostics(
        &self,
        diagnostics: &[UnknownWireDiagnostic],
    ) -> Vec<BridgeEvent> {
        self.lock_reducer()
            .ingest_unknown_diagnostics(diagnostics)
    }

    pub fn on_daemon_disconnected(&self) -> Vec<BridgeEvent> {
        self.lock_reducer().on_daemon_disconnected()
    }

    pub async fn refresh_state(&self) -> Result<Vec<BridgeEvent>, ClientError> {
        let page = self.client.get_state().await?;
        let Fetched {
            value,
            diagnostics,
        } = page;
        Ok(self
            .lock_reducer()
            .apply_state_snapshot(value, &diagnostics))
    }

    pub async fn refresh_jobs(&self) -> Result<Vec<BridgeEvent>, ClientError> {
        let fetched = self.client.get_jobs_fetched().await?;
        let Fetched {
            value,
            diagnostics,
        } = fetched;
        Ok(self.lock_reducer().apply_jobs(value, &diagnostics))
    }

    pub async fn refresh_catalog(&self) -> Result<Vec<BridgeEvent>, ClientError> {
        let page = self.client.get_daemon_state().await?;
        let Fetched {
            value,
            diagnostics,
        } = page;
        Ok(self.lock_reducer().apply_catalog(value, &diagnostics))
    }
}

/// Tuning for background subscriptions.
#[derive(Debug, Clone)]
pub struct SessionSubscriberConfig {
    pub cache_ttl_ms: i64,
    pub reconnect_delay_ms: u64,
    pub initial_evidence: Vec<EvidenceEntry>,
    pub initial_reload_status: Option<SessionReloadStatus>,
    pub initial_activity: Option<SessionActivityMachine>,
    pub max_baseline_history_pages: usize,
    pub baseline_history_page_size: u64,
    pub snapshot_window_turns: usize,
    pub older_history_page_turns: usize,
    pub max_retained_turns: usize,
    pub outbound_event_capacity: usize,
    pub turn_delta_coalesce_interval: Duration,
    pub local_log_path: Option<PathBuf>,
}

impl Default for SessionSubscriberConfig {
    fn default() -> Self {
        Self {
            cache_ttl_ms: 300_000,
            reconnect_delay_ms: 50,
            initial_evidence: Vec::new(),
            initial_reload_status: None,
            initial_activity: None,
            max_baseline_history_pages: DEFAULT_MAX_BASELINE_HISTORY_PAGES,
            baseline_history_page_size: DEFAULT_BASELINE_HISTORY_PAGE_SIZE,
            snapshot_window_turns: DEFAULT_SNAPSHOT_WINDOW_TURNS,
            older_history_page_turns: DEFAULT_OLDER_HISTORY_PAGE_TURNS,
            max_retained_turns: DEFAULT_MAX_RETAINED_TURNS,
            outbound_event_capacity: DEFAULT_OUTBOUND_EVENT_CAPACITY,
            turn_delta_coalesce_interval: DEFAULT_TURN_DELTA_COALESCE_INTERVAL,
            local_log_path: None,
        }
    }
}

const MAX_CONTROL_DRAIN_PER_PASS: usize = 64;

enum SubscriptionControl {
    Resync(SnapshotReplaceReason),
    RefreshState,
    RefreshCatalog,
}

#[derive(Clone)]
struct StopSignal {
    rx: watch::Receiver<bool>,
}

impl StopSignal {
    fn is_stopped(&self) -> bool {
        *self.rx.borrow() || self.rx.has_changed().is_err()
    }

    async fn cancelled(&mut self) {
        if *self.rx.borrow() {
            return;
        }
        loop {
            match self.rx.changed().await {
                Ok(()) => {
                    if *self.rx.borrow() {
                        return;
                    }
                }
                Err(_) => return,
            }
        }
    }
}

/// Cloneable handle for sending ordered control commands into a running `SessionSubscription`.
#[derive(Clone)]
pub struct SubscriptionControlHandle {
    control: mpsc::UnboundedSender<SubscriptionControl>,
    stop: watch::Sender<bool>,
}

impl SubscriptionControlHandle {
    pub fn request_resync(&self, reason: SnapshotReplaceReason) {
        let _ = self.control.send(SubscriptionControl::Resync(reason));
    }

    pub fn request_refresh_state(&self) {
        let _ = self.control.send(SubscriptionControl::RefreshState);
    }

    pub fn request_refresh_catalog(&self) {
        let _ = self.control.send(SubscriptionControl::RefreshCatalog);
    }

    pub fn request_stop(&self) {
        let _ = self.stop.send(true);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RefreshKind {
    State,
    Jobs,
    Catalog,
}

#[derive(Default)]
struct PendingControl {
    resync: Option<SnapshotReplaceReason>,
    refresh_state: bool,
    refresh_jobs: bool,
    refresh_catalog: bool,
}

impl PendingControl {
    /// Record an incoming control message; returns `false` if the control channel closed.
    fn apply(&mut self, control: Option<SubscriptionControl>) -> bool {
        match control {
            None => false,
            Some(SubscriptionControl::Resync(reason)) => {
                self.merge_resync(reason);
                true
            }
            Some(SubscriptionControl::RefreshState) => {
                self.refresh_state = true;
                true
            }
            Some(SubscriptionControl::RefreshCatalog) => {
                self.refresh_catalog = true;
                true
            }
        }
    }

    fn merge_resync(&mut self, reason: SnapshotReplaceReason) {
        self.resync = Some(match self.resync.take() {
            Some(existing) => merge_resync_reason(existing, reason),
            None => reason,
        });
    }

    fn clear_refreshes(&mut self) {
        self.refresh_state = false;
        self.refresh_jobs = false;
        self.refresh_catalog = false;
    }

    fn has_refreshes(&self) -> bool {
        self.refresh_state || self.refresh_jobs || self.refresh_catalog
    }

    fn take_next_refresh(&mut self, next_slot: &mut usize) -> Option<RefreshKind> {
        const ORDER: [RefreshKind; 3] = [
            RefreshKind::State,
            RefreshKind::Jobs,
            RefreshKind::Catalog,
        ];
        for offset in 0..ORDER.len() {
            let idx = (*next_slot + offset) % ORDER.len();
            let kind = ORDER[idx];
            let flag = match kind {
                RefreshKind::State => &mut self.refresh_state,
                RefreshKind::Jobs => &mut self.refresh_jobs,
                RefreshKind::Catalog => &mut self.refresh_catalog,
            };
            if *flag {
                *flag = false;
                *next_slot = (idx + 1) % ORDER.len();
                return Some(kind);
            }
        }
        None
    }
}

fn drain_ready_control(
    control_rx: &mut mpsc::UnboundedReceiver<SubscriptionControl>,
    stop: &StopSignal,
    pending: &mut PendingControl,
) -> bool {
    if stop.is_stopped() {
        return false;
    }
    for _ in 0..MAX_CONTROL_DRAIN_PER_PASS {
        match control_rx.try_recv() {
            Ok(control) => {
                if !pending.apply(Some(control)) {
                    return false;
                }
            }
            Err(mpsc::error::TryRecvError::Empty) => break,
            Err(mpsc::error::TryRecvError::Disconnected) => return false,
        }
    }
    !stop.is_stopped()
}

fn drain_control_and_reducer_resync(
    subscriber: &SessionSubscriber,
    control_rx: &mut mpsc::UnboundedReceiver<SubscriptionControl>,
    stop: &StopSignal,
    pending: &mut PendingControl,
) -> bool {
    if !drain_ready_control(control_rx, stop, pending) {
        return false;
    }
    if let Some((_, reason)) = subscriber.take_resync_request() {
        pending.merge_resync(reason);
    }
    true
}

enum Inbound {
    SyncFrame(Box<WireFrame<SyncRecordV1>>),
    SyncDisconnected { resync: bool },
    DaemonFrame(Box<WireFrame<DaemonEventEnvelope>>),
    DaemonDisconnected,
}

/// Background dual-stream subscription (`/events?after=` + `/events`) with auto-resync.
pub struct SessionSubscription {
    subscriber: Arc<SessionSubscriber>,
    events: mpsc::Receiver<BridgeEvent>,
    control: SubscriptionControlHandle,
    task: JoinHandle<()>,
}

impl SessionSubscription {
    pub fn subscriber(&self) -> &SessionSubscriber {
        &self.subscriber
    }

    pub fn snapshot(&self) -> SessionViewSnapshot {
        self.subscriber.snapshot()
    }

    pub fn summary(&self) -> SessionSummary {
        self.subscriber.summary()
    }

    pub fn cursor(&self) -> String {
        self.subscriber.cursor()
    }

    pub fn history_truncation(&self) -> Option<BaselineHistoryTruncation> {
        self.subscriber.history_truncation()
    }

    pub fn last_history_delta_error(&self) -> Option<String> {
        self.subscriber.last_history_delta_error()
    }

    pub fn warm_cache_at(&self, at_ms: i64) -> pt_bridge::WarmCacheStatus {
        self.subscriber.warm_cache_at(at_ms)
    }

    pub fn evidence(&self) -> Vec<EvidenceEntry> {
        self.subscriber.evidence()
    }

    pub fn evidence_revision(&self) -> u64 {
        self.subscriber.evidence_revision()
    }

    pub fn snapshot_evidence_with_revision(&self) -> (u64, Vec<EvidenceEntry>) {
        self.subscriber.snapshot_evidence_with_revision()
    }

    pub fn surviving_turns(&self) -> Vec<(u64, Option<String>)> {
        self.subscriber.surviving_turns()
    }

    pub fn try_recv(&mut self) -> Option<BridgeEvent> {
        self.events.try_recv().ok()
    }

    pub async fn next_event(&mut self) -> Option<BridgeEvent> {
        self.events.recv().await
    }

    pub fn drain_events(&mut self) -> Vec<BridgeEvent> {
        let mut events = Vec::new();
        while let Ok(event) = self.events.try_recv() {
            events.push(event);
        }
        events
    }

    pub fn control_handle(&self) -> SubscriptionControlHandle {
        self.control.clone()
    }

    pub fn request_resync(&self, reason: SnapshotReplaceReason) {
        self.control.request_resync(reason);
    }

    pub fn request_refresh_state(&self) {
        self.control.request_refresh_state();
    }

    pub fn request_refresh_catalog(&self) {
        self.control.request_refresh_catalog();
    }

    pub fn request_stop(&self) {
        self.control.request_stop();
    }

    pub async fn shutdown(mut self) {
        self.request_stop();
        let _ = (&mut self.task).await;
    }
}

impl Drop for SessionSubscription {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// Fetch the baseline and start the background dual-stream subscription.
pub async fn start_subscription(
    client: Arc<DaemonClient>,
    metadata: SessionMetadata,
    config: SessionSubscriberConfig,
) -> Result<SessionSubscription, ClientError> {
    let subscriber = Arc::new(
        SessionSubscriber::new(client, metadata)
            .with_baseline_history_limits(
                config.max_baseline_history_pages,
                config.baseline_history_page_size,
            )
            .with_snapshot_window_turns(config.snapshot_window_turns)
            .with_older_history_page_turns(config.older_history_page_turns)
            .with_max_retained_turns(config.max_retained_turns)
            .with_local_log_path(config.local_log_path),
    );
    subscriber.set_cache_ttl_ms(config.cache_ttl_ms);
    if !config.initial_evidence.is_empty() {
        subscriber.seed_evidence(config.initial_evidence);
    }
    if config.initial_reload_status.is_some() {
        subscriber.seed_reload_status(config.initial_reload_status);
    }
    if let Some(initial_activity) = config.initial_activity {
        subscriber.seed_activity_machine(initial_activity);
    }
    let outbound_capacity = config.outbound_event_capacity.max(1);
    let (events_tx, events_rx) = mpsc::channel(outbound_capacity);
    let baseline_events = subscriber
        .load_baseline(SnapshotReplaceReason::Initial)
        .await?;
    let mut initial_events = Vec::new();
    let mut overflow = false;
    for event in baseline_events {
        if overflow {
            initial_events.push(event);
            continue;
        }
        match events_tx.try_send(event) {
            Ok(()) => {}
            Err(mpsc::error::TrySendError::Full(event)) => {
                overflow = true;
                initial_events.push(event);
            }
            Err(mpsc::error::TrySendError::Closed(_)) => break,
        }
    }
    let sync_stream = subscriber
        .client
        .open_sync_event_stream(&subscriber.cursor())
        .await?;
    let daemon_stream = subscriber.client.open_daemon_event_stream().await?;
    let (control_tx, control_rx) = mpsc::unbounded_channel();
    let (stop_tx, stop_rx) = watch::channel(false);
    let control = SubscriptionControlHandle {
        control: control_tx,
        stop: stop_tx,
    };
    let stop = StopSignal { rx: stop_rx };
    let delay = Duration::from_millis(config.reconnect_delay_ms.max(1));
    let coalesce_interval = config.turn_delta_coalesce_interval;
    let task = tokio::spawn(run_subscription(
        subscriber.clone(),
        events_tx,
        control_rx,
        stop,
        delay,
        coalesce_interval,
        initial_events,
        sync_stream,
        daemon_stream,
    ));
    Ok(SessionSubscription {
        subscriber,
        events: events_rx,
        control,
        task,
    })
}

/// Forward events onto the bounded outbound channel with backpressure, never dropping
/// events and never blocking `Stop` cancellation.
async fn forward_events(
    events_tx: &mpsc::Sender<BridgeEvent>,
    control_rx: &mut mpsc::UnboundedReceiver<SubscriptionControl>,
    stop: &mut StopSignal,
    pending: &mut PendingControl,
    events: Vec<BridgeEvent>,
) -> bool {
    for event in events {
        let permit = loop {
            let step = tokio::select! {
                biased;
                _ = stop.cancelled() => return false,
                step = async {
                    tokio::select! {
                        permit = events_tx.reserve() => Ok(permit),
                        control = control_rx.recv() => Err(control),
                    }
                } => step,
            };
            match step {
                Ok(Ok(permit)) => break permit,
                Ok(Err(_)) => return false,
                Err(control) => {
                    if !pending.apply(control) {
                        return false;
                    }
                }
            }
        };
        permit.send(event);
    }
    true
}

enum CancellableStep<T> {
    Control(Option<SubscriptionControl>),
    Flush,
    Output(T),
}

/// Poll an async network operation (or backoff delay) while remaining immediately cancellable
/// by `Stop` / `events_tx.closed()` and continuing to service the coalesced dirty-turn
/// `flush_deadline` fairly alongside non-stop control traffic.
async fn await_cancellable_with_flush<F, T>(
    subscriber: &SessionSubscriber,
    events_tx: &mpsc::Sender<BridgeEvent>,
    control_rx: &mut mpsc::UnboundedReceiver<SubscriptionControl>,
    stop: &mut StopSignal,
    pending: &mut PendingControl,
    flush_deadline: &mut Option<tokio::time::Instant>,
    fut: F,
) -> Option<T>
where
    F: std::future::Future<Output = T>,
{
    tokio::pin!(fut);
    loop {
        let step = tokio::select! {
            biased;
            _ = stop.cancelled() => return None,
            _ = events_tx.closed() => return None,
            step = async {
                tokio::select! {
                    control = control_rx.recv() => CancellableStep::Control(control),
                    _ = async {
                        if let Some(deadline) = *flush_deadline {
                            tokio::time::sleep_until(deadline).await;
                        }
                    }, if flush_deadline.is_some() => CancellableStep::Flush,
                    output = &mut fut => CancellableStep::Output(output),
                }
            } => step,
        };
        match step {
            CancellableStep::Control(control) => {
                if !pending.apply(control) {
                    return None;
                }
            }
            CancellableStep::Flush => {
                *flush_deadline = None;
                let dirty_events = subscriber.flush_dirty_turns();
                if !forward_events(events_tx, control_rx, stop, pending, dirty_events).await {
                    return None;
                }
            }
            CancellableStep::Output(output) => {
                return Some(output);
            }
        }
    }
}

fn arm_flush_deadline(
    subscriber: &SessionSubscriber,
    coalesce_interval: Duration,
    flush_deadline: &mut Option<tokio::time::Instant>,
) {
    if subscriber.has_dirty_turns() {
        if flush_deadline.is_none() {
            *flush_deadline = Some(tokio::time::Instant::now() + coalesce_interval);
        }
    } else {
        *flush_deadline = None;
    }
}

fn flush_dirty_best_effort(
    subscriber: &SessionSubscriber,
    events_tx: &mpsc::Sender<BridgeEvent>,
) {
    for event in subscriber.flush_dirty_turns() {
        if events_tx.try_send(event).is_err() {
            break;
        }
    }
}

fn spawn_readers(
    subscriber: &Arc<SessionSubscriber>,
    inbound_tx: &mpsc::Sender<Inbound>,
    delay: Duration,
) -> (JoinHandle<()>, JoinHandle<()>) {
    let sync_task = tokio::spawn(sync_reader_loop(
        subscriber.clone(),
        inbound_tx.clone(),
        delay,
        None,
    ));
    let daemon_task = tokio::spawn(daemon_reader_loop(
        subscriber.clone(),
        inbound_tx.clone(),
        delay,
        None,
    ));
    (sync_task, daemon_task)
}

async fn sync_reader_loop(
    subscriber: Arc<SessionSubscriber>,
    inbound_tx: mpsc::Sender<Inbound>,
    delay: Duration,
    initial: Option<crate::sse::SyncEventStream>,
) {
    let mut next_stream = initial;
    loop {
        if inbound_tx.is_closed() {
            return;
        }
        let opened = match next_stream.take() {
            Some(stream) => Ok(stream),
            None => {
                let cursor = subscriber.cursor();
                subscriber.client.open_sync_event_stream(&cursor).await
            }
        };
        match opened {
            Ok(mut stream) => loop {
                let next = tokio::select! {
                    _ = inbound_tx.closed() => return,
                    frame = stream.next_frame() => frame,
                };
                match next {
                    Ok(Some(frame)) => {
                        if inbound_tx
                            .send(Inbound::SyncFrame(Box::new(frame)))
                            .await
                            .is_err()
                        {
                            return;
                        }
                    }
                    Ok(None) => {
                        let _ = inbound_tx
                            .send(Inbound::SyncDisconnected { resync: false })
                            .await;
                        return;
                    }
                    Err(error) => {
                        let resync = matches!(error, ClientError::ResyncRequired { .. });
                        let _ = inbound_tx
                            .send(Inbound::SyncDisconnected { resync })
                            .await;
                        return;
                    }
                }
            },
            Err(error) => {
                let resync = matches!(error, ClientError::ResyncRequired { .. });
                if resync {
                    let _ = inbound_tx
                        .send(Inbound::SyncDisconnected { resync: true })
                        .await;
                    return;
                }
                tokio::select! {
                    _ = inbound_tx.closed() => return,
                    _ = tokio::time::sleep(delay) => {}
                }
            }
        }
    }
}

async fn daemon_reader_loop(
    subscriber: Arc<SessionSubscriber>,
    inbound_tx: mpsc::Sender<Inbound>,
    delay: Duration,
    initial: Option<crate::sse::DaemonEventStream>,
) {
    let mut next_stream = initial;
    loop {
        if inbound_tx.is_closed() {
            return;
        }
        let opened = match next_stream.take() {
            Some(stream) => Ok(stream),
            None => subscriber.client.open_daemon_event_stream().await,
        };
        match opened {
            Ok(mut stream) => loop {
                let next = tokio::select! {
                    _ = inbound_tx.closed() => return,
                    frame = stream.next_frame() => frame,
                };
                match next {
                    Ok(Some(frame)) => {
                        if inbound_tx
                            .send(Inbound::DaemonFrame(Box::new(frame)))
                            .await
                            .is_err()
                        {
                            return;
                        }
                    }
                    Ok(None) | Err(_) => {
                        let _ = inbound_tx.send(Inbound::DaemonDisconnected).await;
                        return;
                    }
                }
            },
            Err(_) => {
                tokio::select! {
                    _ = inbound_tx.closed() => return,
                    _ = tokio::time::sleep(delay) => {}
                }
            }
        }
    }
}

const MAX_JOBS_RETRY_ATTEMPTS: u32 = 5;
const MAX_FAST_OUTCOME_RETRY_ATTEMPTS: u32 = 8;

struct JobsRetryState {
    deadline: tokio::time::Instant,
    attempt: u32,
}

struct OutcomeRetryState {
    deadline: tokio::time::Instant,
    attempt: u32,
}

fn outcome_retry_backoff(delay: Duration, attempt: u32) -> Duration {
    let base = delay.max(Duration::from_millis(1));
    if attempt < MAX_FAST_OUTCOME_RETRY_ATTEMPTS {
        let factor = 1u32.checked_shl(attempt.min(5)).unwrap_or(32);
        base.saturating_mul(factor).min(Duration::from_secs(2))
    } else {
        // After the fast backoff window, continue low-frequency polling while an outcome
        // remains pending so a delayed outcome still resolves without another SSE frame.
        base.saturating_mul(64).min(Duration::from_secs(5))
    }
}

fn sync_outcome_retry(
    subscriber: &SessionSubscriber,
    delay: Duration,
    outcome_retry: &mut Option<OutcomeRetryState>,
) {
    if !subscriber.is_outcome_pending() {
        *outcome_retry = None;
        return;
    }
    if outcome_retry.is_none() {
        *outcome_retry = Some(OutcomeRetryState {
            deadline: tokio::time::Instant::now() + outcome_retry_backoff(delay, 0),
            attempt: 0,
        });
    }
}

#[allow(clippy::too_many_arguments)]
async fn handle_pending_outcome_retry(
    subscriber: &Arc<SessionSubscriber>,
    events_tx: &mpsc::Sender<BridgeEvent>,
    control_rx: &mut mpsc::UnboundedReceiver<SubscriptionControl>,
    stop: &mut StopSignal,
    delay: Duration,
    attempt: u32,
    outcome_retry: &mut Option<OutcomeRetryState>,
    pending: &mut PendingControl,
    flush_deadline: &mut Option<tokio::time::Instant>,
) -> bool {
    if !subscriber.is_outcome_pending() {
        *outcome_retry = None;
        return true;
    }
    let Some(result) = await_cancellable_with_flush(
        subscriber,
        events_tx,
        control_rx,
        stop,
        pending,
        flush_deadline,
        async {
            let events = subscriber.fetch_history_delta().await?;
            // A public outcome still wins, even if /sync lags. Otherwise an
            // idle /sync warrants a full, ordered state + history reconciliation.
            let idle = subscriber.is_outcome_pending()
                && subscriber.client.get_sync().await.is_ok_and(|sync| {
                    sync.value.turn.as_ref().is_none_or(|turn| turn.phase == "idle")
                });
            Ok::<_, ClientError>((events, idle))
        },
    )
    .await
    else {
        return false;
    };
    match result {
        Ok((events, idle)) => {
            if idle {
                pending.merge_resync(SnapshotReplaceReason::Resync);
            }
            if !forward_events(events_tx, control_rx, stop, pending, events).await {
                return false;
            }
            if !subscriber.is_outcome_pending() {
                *outcome_retry = None;
            } else {
                let next_attempt = attempt.saturating_add(1);
                *outcome_retry = Some(OutcomeRetryState {
                    deadline: tokio::time::Instant::now()
                        + outcome_retry_backoff(delay, next_attempt),
                    attempt: next_attempt,
                });
            }
            true
        }
        Err(error) => {
            *outcome_retry = None;
            let diag_events = subscriber.record_history_delta_error(&error);
            if !forward_events(events_tx, control_rx, stop, pending, diag_events).await {
                return false;
            }
            pending.merge_resync(SnapshotReplaceReason::Resync);
            true
        }
    }
}

fn is_transient_jobs_error(error: &ClientError) -> bool {
    matches!(error, ClientError::Transport(_))
        || matches!(error, ClientError::Http { status, .. } if *status >= 500)
}

#[allow(clippy::too_many_arguments)]
async fn handle_jobs_refresh(
    subscriber: &Arc<SessionSubscriber>,
    events_tx: &mpsc::Sender<BridgeEvent>,
    control_rx: &mut mpsc::UnboundedReceiver<SubscriptionControl>,
    stop: &mut StopSignal,
    delay: Duration,
    attempt: u32,
    jobs_retry: &mut Option<JobsRetryState>,
    pending: &mut PendingControl,
    flush_deadline: &mut Option<tokio::time::Instant>,
) -> bool {
    let Some(result) = await_cancellable_with_flush(
        subscriber,
        events_tx,
        control_rx,
        stop,
        pending,
        flush_deadline,
        subscriber.refresh_jobs(),
    )
    .await
    else {
        return false;
    };
    match result {
        Ok(events) => {
            *jobs_retry = None;
            forward_events(events_tx, control_rx, stop, pending, events).await
        }
        Err(error) => {
            let diag_events = subscriber.record_jobs_refresh_error(&error);
            if !forward_events(events_tx, control_rx, stop, pending, diag_events).await {
                return false;
            }
            if matches!(error, ClientError::ResyncRequired { .. }) {
                *jobs_retry = None;
                pending.merge_resync(SnapshotReplaceReason::Resync);
            } else if is_transient_jobs_error(&error) && attempt < MAX_JOBS_RETRY_ATTEMPTS {
                let base = delay.max(Duration::from_millis(25));
                let factor = 1u32.checked_shl(attempt.min(5)).unwrap_or(32);
                let backoff = base.saturating_mul(factor).min(Duration::from_secs(2));
                *jobs_retry = Some(JobsRetryState {
                    deadline: tokio::time::Instant::now() + backoff,
                    attempt: attempt + 1,
                });
            } else {
                *jobs_retry = None;
            }
            true
        }
    }
}

fn merge_resync_reason(
    current: SnapshotReplaceReason,
    next: SnapshotReplaceReason,
) -> SnapshotReplaceReason {
    if matches!(current, SnapshotReplaceReason::Rewind)
        || matches!(next, SnapshotReplaceReason::Rewind)
    {
        SnapshotReplaceReason::Rewind
    } else {
        current
    }
}

#[allow(clippy::too_many_arguments)]
async fn wait_resync_backoff(
    events_tx: &mpsc::Sender<BridgeEvent>,
    control_rx: &mut mpsc::UnboundedReceiver<SubscriptionControl>,
    stop: &mut StopSignal,
    pending: &mut PendingControl,
    reason: &mut SnapshotReplaceReason,
    current_delay: &mut Duration,
    base_delay: Duration,
    max_delay: Duration,
) -> bool {
    let sleep = tokio::time::sleep(*current_delay);
    tokio::pin!(sleep);
    loop {
        let step = tokio::select! {
            biased;
            _ = stop.cancelled() => return false,
            _ = events_tx.closed() => return false,
            step = async {
                tokio::select! {
                    control = control_rx.recv() => Err(control),
                    _ = &mut sleep => Ok(()),
                }
            } => step,
        };
        match step {
            Ok(()) => {
                *current_delay = (*current_delay * 2).min(max_delay);
                return true;
            }
            Err(control) => {
                if !pending.apply(control) {
                    return false;
                }
                if let Some(next_reason) = pending.resync.take() {
                    *reason = merge_resync_reason(*reason, next_reason);
                    *current_delay = base_delay;
                    return true;
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn do_resync(
    subscriber: &Arc<SessionSubscriber>,
    events_tx: &mpsc::Sender<BridgeEvent>,
    control_rx: &mut mpsc::UnboundedReceiver<SubscriptionControl>,
    stop: &mut StopSignal,
    inbound_rx: &mut mpsc::Receiver<Inbound>,
    pending: &mut PendingControl,
    mut reason: SnapshotReplaceReason,
    delay: Duration,
) -> bool {
    let base_delay = delay.max(Duration::from_millis(25));
    let max_delay = Duration::from_secs(2);
    let mut current_delay = base_delay;
    let mut last_decode_error: Option<String> = None;
    let mut no_flush_deadline = None;
    loop {
        if events_tx.is_closed() || stop.is_stopped() {
            return false;
        }
        pending.clear_refreshes();
        let Some(result) = await_cancellable_with_flush(
            subscriber,
            events_tx,
            control_rx,
            stop,
            pending,
            &mut no_flush_deadline,
            subscriber.load_baseline(reason),
        )
        .await
        else {
            return false;
        };
        match result {
            Ok(events) => {
                if !forward_events(events_tx, control_rx, stop, pending, events).await {
                    return false;
                }
                if let Some(next_reason) = pending.resync.take() {
                    reason = merge_resync_reason(reason, next_reason);
                    current_delay = base_delay;
                    continue;
                }
                break;
            }
            Err(error @ ClientError::Decode(_)) => {
                let err_text = error.to_string();
                let diag_events = subscriber.record_resync_decode_error_for(&error, reason);
                if last_decode_error.as_deref() != Some(err_text.as_str()) {
                    last_decode_error = Some(err_text);
                    if !forward_events(events_tx, control_rx, stop, pending, diag_events).await {
                        return false;
                    }
                    if let Some(next_reason) = pending.resync.take() {
                        reason = merge_resync_reason(reason, next_reason);
                        current_delay = base_delay;
                    }
                }
                if !wait_resync_backoff(
                    events_tx,
                    control_rx,
                    stop,
                    pending,
                    &mut reason,
                    &mut current_delay,
                    base_delay,
                    max_delay,
                )
                .await
                {
                    return false;
                }
            }
            Err(_) => {
                if !wait_resync_backoff(
                    events_tx,
                    control_rx,
                    stop,
                    pending,
                    &mut reason,
                    &mut current_delay,
                    base_delay,
                    max_delay,
                )
                .await
                {
                    return false;
                }
            }
        }
    }
    while inbound_rx.try_recv().is_ok() {}
    true
}

#[allow(clippy::too_many_arguments)]
async fn handle_inbound_message(
    subscriber: &Arc<SessionSubscriber>,
    events_tx: &mpsc::Sender<BridgeEvent>,
    control_rx: &mut mpsc::UnboundedReceiver<SubscriptionControl>,
    stop: &mut StopSignal,
    inbound_tx: &mpsc::Sender<Inbound>,
    delay: Duration,
    coalesce_interval: Duration,
    pending: &mut PendingControl,
    flush_deadline: &mut Option<tokio::time::Instant>,
    sync_task: &mut JoinHandle<()>,
    daemon_task: &mut JoinHandle<()>,
    inbound_rx: &mut mpsc::Receiver<Inbound>,
    pending_inbound: &mut VecDeque<Inbound>,
    message: Inbound,
) -> bool {
    match message {
        Inbound::SyncFrame(frame) => {
            let mut events = Vec::new();
            let mut history_appended = false;
            match *frame {
                WireFrame::Decoded(decoded) => {
                    history_appended = matches!(
                        &decoded.value.record,
                        SyncRecordKindV1::HistoryAppended(_)
                    );
                    events.extend(
                        subscriber.ingest_sync_record(&decoded.value, &decoded.diagnostics),
                    );
                }
                WireFrame::Diagnostic(diagnostic) => {
                    events.extend(subscriber.ingest_unknown_diagnostics(&[diagnostic]));
                }
            }
            if !drain_control_and_reducer_resync(subscriber, control_rx, stop, pending) {
                return false;
            }
            // Coalesce bursts of already-buffered SyncFrame records (especially
            // multiple consecutive HistoryAppended frames) before issuing one
            // single-flight `fetch_history_delta()` call. Stop immediately at any
            // rewind, epoch change, or other resync-triggering boundary so we never
            // coalesce across invalidations or run a delta fetch ahead of resync.
            if history_appended && pending.resync.is_none() {
                while let Ok(next_msg) = inbound_rx.try_recv() {
                    match next_msg {
                        Inbound::SyncFrame(next_frame) => {
                            match *next_frame {
                                WireFrame::Decoded(decoded) => {
                                    history_appended |= matches!(
                                        &decoded.value.record,
                                        SyncRecordKindV1::HistoryAppended(_)
                                    );
                                    events.extend(subscriber.ingest_sync_record(
                                        &decoded.value,
                                        &decoded.diagnostics,
                                    ));
                                }
                                WireFrame::Diagnostic(diagnostic) => {
                                    events.extend(
                                        subscriber.ingest_unknown_diagnostics(&[diagnostic]),
                                    );
                                }
                            }
                            if !drain_control_and_reducer_resync(
                                subscriber,
                                control_rx,
                                stop,
                                pending,
                            ) {
                                return false;
                            }
                            if pending.resync.is_some() {
                                break;
                            }
                        }
                        Inbound::SyncDisconnected { resync: true } => {
                            pending.merge_resync(SnapshotReplaceReason::Resync);
                            break;
                        }
                        other => {
                            pending_inbound.push_back(other);
                            break;
                        }
                    }
                }
            }
            if !forward_events(events_tx, control_rx, stop, pending, events).await {
                return false;
            }
            if !drain_control_and_reducer_resync(subscriber, control_rx, stop, pending) {
                return false;
            }
            if pending.resync.is_some() {
                return true;
            }
            arm_flush_deadline(subscriber, coalesce_interval, flush_deadline);
            if history_appended {
                let Some(result) = await_cancellable_with_flush(
                    subscriber,
                    events_tx,
                    control_rx,
                    stop,
                    pending,
                    flush_deadline,
                    subscriber.fetch_history_delta(),
                )
                .await
                else {
                    return false;
                };
                if !drain_control_and_reducer_resync(subscriber, control_rx, stop, pending) {
                    return false;
                }
                if pending.resync.is_some() {
                    return true;
                }
                match result {
                    Ok(events) => {
                        if !forward_events(events_tx, control_rx, stop, pending, events).await {
                            return false;
                        }
                    }
                    Err(error) => {
                        let diag_events = subscriber.record_history_delta_error(&error);
                        if !forward_events(events_tx, control_rx, stop, pending, diag_events).await
                        {
                            return false;
                        }
                        pending.merge_resync(SnapshotReplaceReason::Resync);
                    }
                }
            }
            if subscriber.take_state_refresh_request() {
                pending.refresh_state = true;
            }
            if subscriber.take_jobs_refresh_request() {
                pending.refresh_jobs = true;
            }
            if subscriber.take_catalog_refresh_request() {
                pending.refresh_catalog = true;
            }
        }
        Inbound::DaemonFrame(frame) => {
            let events = match *frame {
                WireFrame::Decoded(decoded) => {
                    subscriber.ingest_daemon_event(&decoded.value, &decoded.diagnostics)
                }
                WireFrame::Diagnostic(diagnostic) => {
                    subscriber.ingest_unknown_diagnostics(&[diagnostic])
                }
            };
            if !forward_events(events_tx, control_rx, stop, pending, events).await {
                return false;
            }
            if subscriber.take_state_refresh_request() {
                pending.refresh_state = true;
            }
            if subscriber.take_jobs_refresh_request() {
                pending.refresh_jobs = true;
            }
            if subscriber.take_catalog_refresh_request() {
                pending.refresh_catalog = true;
            }
        }
        Inbound::SyncDisconnected { resync } => {
            sync_task.abort();
            if resync {
                pending.merge_resync(SnapshotReplaceReason::Resync);
            } else {
                if await_cancellable_with_flush(
                    subscriber,
                    events_tx,
                    control_rx,
                    stop,
                    pending,
                    flush_deadline,
                    tokio::time::sleep(delay),
                )
                .await
                .is_none()
                {
                    return false;
                }
                *sync_task = tokio::spawn(sync_reader_loop(
                    subscriber.clone(),
                    inbound_tx.clone(),
                    delay,
                    None,
                ));
            }
        }
        Inbound::DaemonDisconnected => {
            daemon_task.abort();
            let events = subscriber.on_daemon_disconnected();
            if !forward_events(events_tx, control_rx, stop, pending, events).await {
                return false;
            }
            if await_cancellable_with_flush(
                subscriber,
                events_tx,
                control_rx,
                stop,
                pending,
                flush_deadline,
                tokio::time::sleep(delay),
            )
            .await
            .is_none()
            {
                return false;
            }
            *daemon_task = tokio::spawn(daemon_reader_loop(
                subscriber.clone(),
                inbound_tx.clone(),
                delay,
                None,
            ));
        }
    }
    true
}

#[allow(clippy::too_many_arguments)]
async fn handle_refresh_kind(
    kind: RefreshKind,
    subscriber: &Arc<SessionSubscriber>,
    events_tx: &mpsc::Sender<BridgeEvent>,
    control_rx: &mut mpsc::UnboundedReceiver<SubscriptionControl>,
    stop: &mut StopSignal,
    delay: Duration,
    jobs_retry: &mut Option<JobsRetryState>,
    pending: &mut PendingControl,
    flush_deadline: &mut Option<tokio::time::Instant>,
) -> bool {
    match kind {
        RefreshKind::State => {
            let Some(result) = await_cancellable_with_flush(
                subscriber,
                events_tx,
                control_rx,
                stop,
                pending,
                flush_deadline,
                subscriber.refresh_state(),
            )
            .await
            else {
                return false;
            };
            if let Ok(events) = result {
                if !forward_events(events_tx, control_rx, stop, pending, events).await {
                    return false;
                }
            }
            true
        }
        RefreshKind::Jobs => {
            handle_jobs_refresh(
                subscriber,
                events_tx,
                control_rx,
                stop,
                delay,
                0,
                jobs_retry,
                pending,
                flush_deadline,
            )
            .await
        }
        RefreshKind::Catalog => {
            let Some(result) = await_cancellable_with_flush(
                subscriber,
                events_tx,
                control_rx,
                stop,
                pending,
                flush_deadline,
                subscriber.refresh_catalog(),
            )
            .await
            else {
                return false;
            };
            if let Ok(events) = result {
                if !forward_events(events_tx, control_rx, stop, pending, events).await {
                    return false;
                }
            }
            true
        }
    }
}

enum IdleStep {
    Control(Option<SubscriptionControl>),
    Flush,
    JobsRetry,
    OutcomeRetry,
    Inbound(Option<Inbound>),
}

#[allow(clippy::too_many_arguments)]
async fn run_subscription(
    subscriber: Arc<SessionSubscriber>,
    events_tx: mpsc::Sender<BridgeEvent>,
    mut control_rx: mpsc::UnboundedReceiver<SubscriptionControl>,
    mut stop: StopSignal,
    delay: Duration,
    coalesce_interval: Duration,
    initial_events: Vec<BridgeEvent>,
    sync_stream: crate::sse::SyncEventStream,
    daemon_stream: crate::sse::DaemonEventStream,
) {
    let (inbound_tx, mut inbound_rx) = mpsc::channel(DEFAULT_INBOUND_SSE_CAPACITY);
    let mut sync_task = tokio::spawn(sync_reader_loop(
        subscriber.clone(),
        inbound_tx.clone(),
        delay,
        Some(sync_stream),
    ));
    let mut daemon_task = tokio::spawn(daemon_reader_loop(
        subscriber.clone(),
        inbound_tx.clone(),
        delay,
        Some(daemon_stream),
    ));
    let mut jobs_retry: Option<JobsRetryState> = None;
    let mut outcome_retry: Option<OutcomeRetryState> = None;
    let mut flush_deadline: Option<tokio::time::Instant> = None;
    let mut pending = PendingControl::default();
    let mut pending_inbound: VecDeque<Inbound> = VecDeque::new();
    let mut next_refresh_slot: usize = 0;
    sync_outcome_retry(&subscriber, delay, &mut outcome_retry);

    if !initial_events.is_empty()
        && !forward_events(
            &events_tx,
            &mut control_rx,
            &mut stop,
            &mut pending,
            initial_events,
        )
        .await
    {
        sync_task.abort();
        daemon_task.abort();
        return;
    }

    loop {
        if events_tx.is_closed()
            || !drain_control_and_reducer_resync(&subscriber, &mut control_rx, &stop, &mut pending)
        {
            break;
        }

        if pending.resync.is_none() {
            if let Some(message) = pending_inbound.pop_front() {
                if !handle_inbound_message(
                    &subscriber,
                    &events_tx,
                    &mut control_rx,
                    &mut stop,
                    &inbound_tx,
                    delay,
                    coalesce_interval,
                    &mut pending,
                    &mut flush_deadline,
                    &mut sync_task,
                    &mut daemon_task,
                    &mut inbound_rx,
                    &mut pending_inbound,
                    message,
                )
                .await
                {
                    break;
                }
            } else if !pending.has_refreshes() {
                let step = tokio::select! {
                    biased;
                    _ = stop.cancelled() => break,
                    _ = events_tx.closed() => break,
                    step = async {
                        tokio::select! {
                            control = control_rx.recv() => IdleStep::Control(control),
                            _ = async {
                                if let Some(deadline) = flush_deadline {
                                    tokio::time::sleep_until(deadline).await;
                                }
                            }, if flush_deadline.is_some() => IdleStep::Flush,
                            _ = async {
                                if let Some(state) = jobs_retry.as_ref() {
                                    tokio::time::sleep_until(state.deadline).await;
                                }
                            }, if jobs_retry.is_some() => IdleStep::JobsRetry,
                            _ = async {
                                if let Some(state) = outcome_retry.as_ref() {
                                    tokio::time::sleep_until(state.deadline).await;
                                }
                            }, if outcome_retry.is_some() => IdleStep::OutcomeRetry,
                            message = inbound_rx.recv() => IdleStep::Inbound(message),
                        }
                    } => step,
                };
                match step {
                    IdleStep::Control(control) => {
                        if !pending.apply(control)
                            || !drain_ready_control(&mut control_rx, &stop, &mut pending)
                        {
                            break;
                        }
                    }
                    IdleStep::Flush => {
                        flush_deadline = None;
                        let dirty_events = subscriber.flush_dirty_turns();
                        if !forward_events(
                            &events_tx,
                            &mut control_rx,
                            &mut stop,
                            &mut pending,
                            dirty_events,
                        )
                        .await
                        {
                            break;
                        }
                    }
                    IdleStep::JobsRetry => {
                        if let Some(state) = jobs_retry.take() {
                            if !handle_jobs_refresh(
                                &subscriber,
                                &events_tx,
                                &mut control_rx,
                                &mut stop,
                                delay,
                                state.attempt,
                                &mut jobs_retry,
                                &mut pending,
                                &mut flush_deadline,
                            )
                            .await
                            {
                                break;
                            }
                        }
                    }
                    IdleStep::OutcomeRetry => {
                        if let Some(state) = outcome_retry.take() {
                            if !handle_pending_outcome_retry(
                                &subscriber,
                                &events_tx,
                                &mut control_rx,
                                &mut stop,
                                delay,
                                state.attempt,
                                &mut outcome_retry,
                                &mut pending,
                                &mut flush_deadline,
                            )
                            .await
                            {
                                break;
                            }
                        }
                    }
                    IdleStep::Inbound(None) => {
                        break;
                    }
                    IdleStep::Inbound(Some(message)) => {
                        if !handle_inbound_message(
                            &subscriber,
                            &events_tx,
                            &mut control_rx,
                            &mut stop,
                            &inbound_tx,
                            delay,
                            coalesce_interval,
                            &mut pending,
                            &mut flush_deadline,
                            &mut sync_task,
                            &mut daemon_task,
                            &mut inbound_rx,
                            &mut pending_inbound,
                            message,
                        )
                        .await
                        {
                            break;
                        }
                    }
                }
            } else {
                // Pending refreshes are queued: fairly service already-due flush/retry
                // deadlines and one ready inbound SSE frame before running the next bounded
                // refresh step so repeated refreshes cannot starve inbound frames or retries.
                let now = tokio::time::Instant::now();
                if flush_deadline.is_some_and(|deadline| deadline <= now) {
                    flush_deadline = None;
                    let dirty_events = subscriber.flush_dirty_turns();
                    if !forward_events(
                        &events_tx,
                        &mut control_rx,
                        &mut stop,
                        &mut pending,
                        dirty_events,
                    )
                    .await
                    {
                        break;
                    }
                    if !drain_control_and_reducer_resync(
                        &subscriber,
                        &mut control_rx,
                        &stop,
                        &mut pending,
                    ) {
                        break;
                    }
                }
                if pending.resync.is_none()
                    && jobs_retry
                        .as_ref()
                        .is_some_and(|state| state.deadline <= tokio::time::Instant::now())
                {
                    if let Some(state) = jobs_retry.take() {
                        if !handle_jobs_refresh(
                            &subscriber,
                            &events_tx,
                            &mut control_rx,
                            &mut stop,
                            delay,
                            state.attempt,
                            &mut jobs_retry,
                            &mut pending,
                            &mut flush_deadline,
                        )
                        .await
                        {
                            break;
                        }
                    }
                    if !drain_control_and_reducer_resync(
                        &subscriber,
                        &mut control_rx,
                        &stop,
                        &mut pending,
                    ) {
                        break;
                    }
                }
                if pending.resync.is_none()
                    && outcome_retry
                        .as_ref()
                        .is_some_and(|state| state.deadline <= tokio::time::Instant::now())
                {
                    if let Some(state) = outcome_retry.take() {
                        if !handle_pending_outcome_retry(
                            &subscriber,
                            &events_tx,
                            &mut control_rx,
                            &mut stop,
                            delay,
                            state.attempt,
                            &mut outcome_retry,
                            &mut pending,
                            &mut flush_deadline,
                        )
                        .await
                        {
                            break;
                        }
                    }
                    if !drain_control_and_reducer_resync(
                        &subscriber,
                        &mut control_rx,
                        &stop,
                        &mut pending,
                    ) {
                        break;
                    }
                }
                if pending.resync.is_none() {
                    match inbound_rx.try_recv() {
                        Ok(message) => {
                            if !handle_inbound_message(
                                &subscriber,
                                &events_tx,
                                &mut control_rx,
                                &mut stop,
                                &inbound_tx,
                                delay,
                                coalesce_interval,
                                &mut pending,
                                &mut flush_deadline,
                                &mut sync_task,
                                &mut daemon_task,
                                &mut inbound_rx,
                                &mut pending_inbound,
                                message,
                            )
                            .await
                            {
                                break;
                            }
                        }
                        Err(mpsc::error::TryRecvError::Empty) => {}
                        Err(mpsc::error::TryRecvError::Disconnected) => break,
                    }
                }
            }
        }

        arm_flush_deadline(&subscriber, coalesce_interval, &mut flush_deadline);

        if !drain_control_and_reducer_resync(&subscriber, &mut control_rx, &stop, &mut pending) {
            break;
        }

        if let Some(mut reason) = pending.resync.take() {
            flush_deadline = None;
            let pre_resync_events = subscriber.flush_dirty_turns();
            if !forward_events(
                &events_tx,
                &mut control_rx,
                &mut stop,
                &mut pending,
                pre_resync_events,
            )
            .await
            {
                break;
            }
            if !drain_control_and_reducer_resync(&subscriber, &mut control_rx, &stop, &mut pending)
            {
                break;
            }
            if let Some(extra) = pending.resync.take() {
                reason = merge_resync_reason(reason, extra);
            }
            jobs_retry = None;
            outcome_retry = None;
            pending_inbound.clear();
            sync_task.abort();
            daemon_task.abort();
            if !do_resync(
                &subscriber,
                &events_tx,
                &mut control_rx,
                &mut stop,
                &mut inbound_rx,
                &mut pending,
                reason,
                delay,
            )
            .await
            {
                break;
            }
            let (new_sync, new_daemon) = spawn_readers(&subscriber, &inbound_tx, delay);
            sync_task = new_sync;
            daemon_task = new_daemon;
        } else if let Some(kind) = pending.take_next_refresh(&mut next_refresh_slot) {
            if !handle_refresh_kind(
                kind,
                &subscriber,
                &events_tx,
                &mut control_rx,
                &mut stop,
                delay,
                &mut jobs_retry,
                &mut pending,
                &mut flush_deadline,
            )
            .await
            {
                break;
            }
        }

        arm_flush_deadline(&subscriber, coalesce_interval, &mut flush_deadline);
        sync_outcome_retry(&subscriber, delay, &mut outcome_retry);
    }

    sync_task.abort();
    daemon_task.abort();
    flush_dirty_best_effort(&subscriber, &events_tx);
}

#[cfg(test)]
mod tests {
    use super::*;
    use pt_wire::{
        EpochStartedSyncRecord, HistoryAppendedSyncRecord, HistoryRewrittenSyncRecord,
        StrictDecoded, SyncRecordKindV1, SyncRecordV1,
    };
    use std::collections::BTreeMap;

    fn make_sync_frame(revision: &str, record: SyncRecordKindV1) -> Inbound {
        Inbound::SyncFrame(Box::new(WireFrame::Decoded(StrictDecoded {
            value: SyncRecordV1 {
                revision: revision.to_string(),
                emitted_at: "2026-12-24T10:00:00Z".to_string(),
                lineage: "main".to_string(),
                record,
                unknown_fields: BTreeMap::new(),
            },
            diagnostics: Vec::new(),
        })))
    }

    async fn setup_baseline_subscriber() -> (Arc<SessionSubscriber>, pt_sim::SimDaemonHandle) {
        let config = pt_sim::SimConfig::new().with_seeded_turn(
            "turn 1",
            pt_sim::ScriptedTurn::new().with_final_prose("ans 1"),
        );
        let handle = pt_sim::SimDaemon::start(config).await.expect("start sim");
        let client = Arc::new(DaemonClient::new(
            handle.base_url(),
            crate::token::ZeroizingToken::new(handle.token()),
        ));
        let subscriber = Arc::new(SessionSubscriber::new(
            client,
            SessionMetadata::local(handle.session_id(), "/tmp/pt-client-test-project"),
        ));
        subscriber
            .load_baseline(SnapshotReplaceReason::Initial)
            .await
            .expect("load baseline");
        (subscriber, handle)
    }

    #[tokio::test]
    async fn sync_frame_coalescing_stops_at_history_rewritten_and_skips_delta_fetch() {
        let (subscriber, handle) = setup_baseline_subscriber().await;
        // Shut down the daemon so any accidental `fetch_history_delta()` would fail and
        // record a history delta error instead of cleanly deferring to resync.
        handle.shutdown().await;

        let (events_tx, mut events_rx) = mpsc::channel(32);
        let (_control_tx, mut control_rx) = mpsc::unbounded_channel();
        let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
        let mut stop = StopSignal { rx: stop_rx };
        let (inbound_tx, mut inbound_rx) = mpsc::channel(16);
        let mut pending = PendingControl::default();
        let mut flush_deadline = None;
        let mut sync_task = tokio::spawn(async {});
        let mut daemon_task = tokio::spawn(async {});
        let mut pending_inbound = VecDeque::new();

        // Buffer HistoryRewritten followed by a trailing HistoryAppended behind the first frame.
        inbound_tx
            .send(make_sync_frame(
                "r2",
                SyncRecordKindV1::HistoryRewritten(HistoryRewrittenSyncRecord {
                    reason: "rewind".to_string(),
                    unknown_fields: BTreeMap::new(),
                }),
            ))
            .await
            .unwrap();
        inbound_tx
            .send(make_sync_frame(
                "r3",
                SyncRecordKindV1::HistoryAppended(HistoryAppendedSyncRecord {
                    first_raw_index: 2,
                    count: 1,
                    unknown_fields: BTreeMap::new(),
                }),
            ))
            .await
            .unwrap();

        let first = make_sync_frame(
            "r1",
            SyncRecordKindV1::HistoryAppended(HistoryAppendedSyncRecord {
                first_raw_index: 1,
                count: 1,
                unknown_fields: BTreeMap::new(),
            }),
        );
        let keep_running = handle_inbound_message(
            &subscriber,
            &events_tx,
            &mut control_rx,
            &mut stop,
            &inbound_tx,
            Duration::from_millis(25),
            Duration::from_millis(25),
            &mut pending,
            &mut flush_deadline,
            &mut sync_task,
            &mut daemon_task,
            &mut inbound_rx,
            &mut pending_inbound,
            first,
        )
        .await;
        assert!(keep_running);
        assert_eq!(pending.resync, Some(SnapshotReplaceReason::Rewind));
        assert!(
            subscriber.last_history_delta_error().is_none(),
            "fetch_history_delta must not run when HistoryRewritten is buffered"
        );
        assert!(
            events_rx.try_recv().is_err(),
            "no stale turn or error events should be forwarded before rewind resync"
        );
        assert!(
            inbound_rx.try_recv().is_ok(),
            "coalescing must stop at HistoryRewritten without draining trailing frames"
        );
        let _ = stop_tx;
    }

    #[tokio::test]
    async fn sync_frame_coalescing_stops_at_epoch_change_and_skips_delta_fetch() {
        let (subscriber, handle) = setup_baseline_subscriber().await;
        handle.shutdown().await;

        let (events_tx, mut events_rx) = mpsc::channel(32);
        let (_control_tx, mut control_rx) = mpsc::unbounded_channel();
        let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
        let mut stop = StopSignal { rx: stop_rx };
        let (inbound_tx, mut inbound_rx) = mpsc::channel(16);
        let mut pending = PendingControl::default();
        let mut flush_deadline = None;
        let mut sync_task = tokio::spawn(async {});
        let mut daemon_task = tokio::spawn(async {});
        let mut pending_inbound = VecDeque::new();

        inbound_tx
            .send(make_sync_frame(
                "r2",
                SyncRecordKindV1::EpochStarted(EpochStartedSyncRecord {
                    epoch: "new-epoch-after-restart".to_string(),
                    unknown_fields: BTreeMap::new(),
                }),
            ))
            .await
            .unwrap();
        inbound_tx
            .send(make_sync_frame(
                "r3",
                SyncRecordKindV1::HistoryAppended(HistoryAppendedSyncRecord {
                    first_raw_index: 2,
                    count: 1,
                    unknown_fields: BTreeMap::new(),
                }),
            ))
            .await
            .unwrap();

        let first = make_sync_frame(
            "r1",
            SyncRecordKindV1::HistoryAppended(HistoryAppendedSyncRecord {
                first_raw_index: 1,
                count: 1,
                unknown_fields: BTreeMap::new(),
            }),
        );
        let keep_running = handle_inbound_message(
            &subscriber,
            &events_tx,
            &mut control_rx,
            &mut stop,
            &inbound_tx,
            Duration::from_millis(25),
            Duration::from_millis(25),
            &mut pending,
            &mut flush_deadline,
            &mut sync_task,
            &mut daemon_task,
            &mut inbound_rx,
            &mut pending_inbound,
            first,
        )
        .await;
        assert!(keep_running);
        assert_eq!(pending.resync, Some(SnapshotReplaceReason::Resync));
        assert!(
            subscriber.last_history_delta_error().is_none(),
            "fetch_history_delta must not run when EpochStarted invalidates the epoch"
        );
        assert!(
            events_rx.try_recv().is_err(),
            "no stale turn or error events should be forwarded before epoch resync"
        );
        assert!(
            inbound_rx.try_recv().is_ok(),
            "coalescing must stop at EpochStarted without draining trailing frames"
        );
        let _ = stop_tx;
    }

    #[tokio::test]
    async fn session_idle_sse_reconciles_private_outcome_without_turn_completed() {
        let sim = pt_sim::SimDaemon::start(pt_sim::SimConfig::new()).await.unwrap();
        let controller = sim.controller();
        let turn = controller.run_scripted_turn(
            pt_sim::ScriptedTurn::new()
                .with_user_prompt("hello")
                .without_turn_outcome()
                .leave_open(),
        );
        let client = Arc::new(DaemonClient::new(
            sim.base_url(),
            crate::token::ZeroizingToken::new(sim.token()),
        ));
        let subscription = start_subscription(
            client,
            SessionMetadata::local(sim.session_id(), "/tmp/pt-client-private-outcome"),
            SessionSubscriberConfig::default(),
        ).await.unwrap();
        assert!(subscription.summary().activity.turn_in_flight);
        controller.finish_without_public_outcome("hi");
        tokio::time::timeout(Duration::from_secs(5), async {
            while subscription.summary().activity.turn_in_flight {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }).await.expect("SessionIdle should trigger reconciliation");
        let handoff = subscription.subscriber().handoff_snapshot();
        assert!(handoff.activity_machine.is_turn_finalized(&turn.prompt_id));
        assert!(handoff.activity_machine.unread_completion());
        assert_eq!(handoff.history_offset, 2);
        drop(subscription);
        sim.shutdown().await;
    }

    #[tokio::test]
    async fn handoff_snapshot_captures_atomic_consistent_state_across_concurrent_rewinds() {
        let config_a = pt_sim::SimConfig::new()
            .with_seeded_turn(
                "turn 1",
                pt_sim::ScriptedTurn::new().with_final_prose("ans 1"),
            )
            .with_seeded_turn(
                "turn 2",
                pt_sim::ScriptedTurn::new().with_final_prose("ans 2"),
            );
        let sim_a = pt_sim::SimDaemon::start(config_a).await.expect("start sim a");
        let client_a = Arc::new(DaemonClient::new(
            sim_a.base_url(),
            crate::token::ZeroizingToken::new(sim_a.token()),
        ));

        let config_b = pt_sim::SimConfig::new().with_seeded_turn(
            "rewound turn",
            pt_sim::ScriptedTurn::new().with_final_prose("rewound ans"),
        );
        let sim_b = pt_sim::SimDaemon::start(config_b).await.expect("start sim b");
        let client_b = Arc::new(DaemonClient::new(
            sim_b.base_url(),
            crate::token::ZeroizingToken::new(sim_b.token()),
        ));

        let sub_a = SessionSubscriber::new(
            client_a.clone(),
            SessionMetadata::local(sim_a.session_id(), "/tmp/pt-client-handoff-a"),
        );
        sub_a
            .load_baseline(SnapshotReplaceReason::Initial)
            .await
            .expect("load baseline a");
        let snap_a = sub_a.handoff_snapshot();
        assert!(snap_a.known_history_count >= 4);
        assert_eq!(
            snap_a.history_item_fingerprints.len(),
            snap_a.known_history_count
        );
        assert_eq!(snap_a.history_offset, snap_a.known_history_count as u64);
        assert_eq!(
            snap_a.last_raw_index,
            snap_a.history_item_fingerprints.keys().next_back().copied()
        );

        let sub_b = SessionSubscriber::new(
            client_b.clone(),
            SessionMetadata::local(sim_b.session_id(), "/tmp/pt-client-handoff-b"),
        );
        sub_b
            .load_baseline(SnapshotReplaceReason::Initial)
            .await
            .expect("load baseline b");
        let snap_b = sub_b.handoff_snapshot();
        assert!(snap_b.known_history_count < snap_a.known_history_count);
        assert_ne!(snap_a.daemon_epoch, snap_b.daemon_epoch);

        // Fetch raw baseline inputs for both states so a writer thread can rapidly swap the
        // reducer between state A and state B while the reader calls handoff_snapshot().
        let fetch_input = |client: Arc<DaemonClient>| async move {
            let sync = client.get_sync().await.expect("sync");
            let state = client.get_state().await.expect("state");
            let daemon_state = client.get_daemon_state().await.expect("daemon_state");
            let tail = fetch_history_tail(&client, 100).await.expect("history");
            let mut items = Vec::new();
            for page in tail.pages {
                items.extend(page.value.items);
            }
            (sync, state, daemon_state, items)
        };
        let (sync_a, state_a, daemon_state_a, items_a) = fetch_input(client_a.clone()).await;
        let (sync_b, state_b, daemon_state_b, items_b) = fetch_input(client_b.clone()).await;

        let shared = Arc::new(sub_a);
        let writer_sub = shared.clone();
        let done = Arc::new(AtomicBool::new(false));
        let writer_done = done.clone();
        let start_barrier = Arc::new(std::sync::Barrier::new(2));
        let writer_barrier = start_barrier.clone();

        let writer = std::thread::spawn(move || {
            writer_barrier.wait();
            let mut use_b = true;
            while !writer_done.load(Ordering::Relaxed) {
                let (sync, state, daemon_state, items) = if use_b {
                    (
                        sync_b.clone(),
                        state_b.clone(),
                        daemon_state_b.clone(),
                        items_b.clone(),
                    )
                } else {
                    (
                        sync_a.clone(),
                        state_a.clone(),
                        daemon_state_a.clone(),
                        items_a.clone(),
                    )
                };
                use_b = !use_b;
                let post_history_sync = Some(sync.value.clone());
                let input = BaselineInput {
                    sync,
                    post_history_sync,
                    state,
                    daemon_state,
                    history_items: items,
                    history_diagnostics: Vec::new(),
                    history_truncation: None,
                    projected_tool_meta: HashMap::new(),
                    jobs: Vec::new(),
                    jobs_diagnostics: Vec::new(),
                    permission_monitor: None,
                    notification_autodrain: None,
                    monitor_seq_before: 0,
                    autodrain_seq_before: 0,
                };
                let mut reducer = writer_sub.lock_reducer();
                let _ = reducer.replace_baseline(input, SnapshotReplaceReason::Resync);
                drop(reducer);
                std::thread::yield_now();
            }
        });

        start_barrier.wait();
        let mut saw_a = 0usize;
        let mut saw_b = 0usize;
        let mut reads = 0usize;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while reads < 500 || ((saw_a == 0 || saw_b == 0) && std::time::Instant::now() < deadline) {
            reads += 1;
            let snap = shared.handoff_snapshot();
            if snap.daemon_epoch == snap_a.daemon_epoch {
                saw_a += 1;
                assert_eq!(snap.cursor, snap_a.cursor);
                assert_eq!(snap.known_history_count, snap_a.known_history_count);
                assert_eq!(snap.history_offset, snap_a.history_offset);
                assert_eq!(snap.last_raw_index, snap_a.last_raw_index);
                assert_eq!(
                    snap.history_item_fingerprints,
                    snap_a.history_item_fingerprints
                );
            } else if snap.daemon_epoch == snap_b.daemon_epoch {
                saw_b += 1;
                assert_eq!(snap.cursor, snap_b.cursor);
                assert_eq!(snap.known_history_count, snap_b.known_history_count);
                assert_eq!(snap.history_offset, snap_b.history_offset);
                assert_eq!(snap.last_raw_index, snap_b.last_raw_index);
                assert_eq!(
                    snap.history_item_fingerprints,
                    snap_b.history_item_fingerprints
                );
            } else {
                panic!("unexpected daemon_epoch: {}", snap.daemon_epoch);
            }
            if reads >= 500 && (saw_a == 0 || saw_b == 0) {
                std::thread::sleep(std::time::Duration::from_micros(100));
            } else {
                std::thread::yield_now();
            }
        }

        done.store(true, Ordering::Relaxed);
        writer.join().expect("writer thread");
        assert!(
            saw_a > 0 && saw_b > 0,
            "handoff_snapshot must observe both states across concurrent rewinds (saw_a={saw_a}, saw_b={saw_b})"
        );

        sim_a.shutdown().await;
        sim_b.shutdown().await;
    }

    #[tokio::test]
    async fn subscribed_baseline_and_resync_succeed_with_non_public_records_and_finalize_idle_turn() {
        let sim = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::new()
                .with_private_turn_outcomes(true)
                .with_seeded_turn(
                    "seeded prompt",
                    pt_sim::ScriptedTurn::new().with_final_prose("seeded answer"),
                ),
        )
        .await
        .expect("start sim");
        // Append extra non_public records so sync.history.total_items > page.total_items
        // and last_raw_index + 1 > page.total_items even before the next turn.
        sim.controller().append_non_public_records(2);

        let client = Arc::new(DaemonClient::new(
            sim.base_url(),
            crate::ZeroizingToken::new(sim.token().to_string()),
        ));
        let sync_before = client.get_sync().await.expect("sync before");
        let page_before = client
            .get_history(Some("fresh"), None, None)
            .await
            .expect("history before");
        assert!(
            page_before.value.total_items < sync_before.value.history.total_items,
            "precondition: page.total_items ({}) < sync.history.total_items ({})",
            page_before.value.total_items,
            sync_before.value.history.total_items
        );
        assert!(
            !page_before
                .value
                .items
                .iter()
                .any(|item| matches!(item.body, pt_wire::PublicHistoryBodyV1::TurnOutcomeV1(_))),
            "precondition: TurnOutcomeV1 must be absent from public /history"
        );

        let subscriber = SessionSubscriber::new(
            client.clone(),
            SessionMetadata::local("private-outcomes", "/tmp/private-outcomes"),
        );
        subscriber
            .load_baseline(SnapshotReplaceReason::Initial)
            .await
            .expect("initial baseline must not fail with incomplete baseline history");
        assert!(!subscriber.summary().activity.unread_completion);

        // Run a live turn with private (non_public) TurnOutcomeV1 while disconnected from SSE,
        // then resync: must succeed without "incomplete baseline history" and finalize the idle turn.
        let turn_res = sim.controller().run_scripted_turn(
            pt_sim::ScriptedTurn::new().with_final_prose("follow up answer"),
        );
        // Inform the reducer that this turn was observed in flight before disconnecting, so
        // resync must infer completion from idle /sync + complete public /history.
        {
            let mut reducer = subscriber.lock_reducer();
            reducer.apply_activity_transition(crate::activity::ActivityTransition::TurnStarted {
                turn_id: turn_res.prompt_id.clone(),
            });
        }

        let sync_after = client.get_sync().await.expect("sync after");
        let page_after = client
            .get_history(Some("fresh"), None, None)
            .await
            .expect("history after");
        let last_raw_index = page_after
            .value
            .items
            .last()
            .expect("history items")
            .raw_index;
        assert!(last_raw_index + 1 > page_after.value.total_items);
        assert!(sync_after.value.history.total_items > page_after.value.total_items);
        assert!(!page_after
            .value
            .items
            .iter()
            .any(|item| matches!(item.body, pt_wire::PublicHistoryBodyV1::TurnOutcomeV1(_))));

        subscriber
            .resync(SnapshotReplaceReason::Resync)
            .await
            .expect("resync must not fail with incomplete baseline history");
        let activity = subscriber.summary().activity;
        assert!(!activity.turn_in_flight);
        assert!(
            activity.unread_completion,
            "idle resync with non_public turn_outcome_v1 must finalize turn and mark unread_completion"
        );
        assert!(subscriber
            .handoff_snapshot()
            .activity_machine
            .is_turn_finalized(&turn_res.prompt_id));

        sim.shutdown().await;
    }

    #[tokio::test]
    async fn load_baseline_validates_idle_sync_after_history_when_prompt_arrives_mid_fetch() {
        use serde_json::json;
        use std::sync::atomic::AtomicUsize;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        // Build 5 completed turns (10 public items) plus a newly arrived 11th public prompt
        // ("t-new") while pre-history /sync reports 12 items due to 2 non_public records.
        let mut history_items = Vec::new();
        for i in 0..5u64 {
            let tid = format!("old-{i}");
            history_items.push(json!({
                "raw_index": i * 2,
                "lineage": "main",
                "prompt_id": tid,
                "emitted_at": "2026-12-20T12:00:00Z",
                "attribution": { "provenance": "user", "secret_coverage": "none" },
                "body": {
                    "type": "user_message",
                    "content": { "text": "old", "truncated": false },
                    "attachments": []
                }
            }));
            history_items.push(json!({
                "raw_index": i * 2 + 1,
                "lineage": "main",
                "prompt_id": tid,
                "emitted_at": "2026-12-20T12:00:05Z",
                "attribution": { "provenance": "assistant", "secret_coverage": "none" },
                "body": {
                    "type": "turn_outcome_v1",
                    "prompt_id": tid,
                    "outcome": "completed",
                    "ended_at": "2026-12-20T12:00:05Z"
                }
            }));
        }
        history_items.push(json!({
            "raw_index": 12,
            "lineage": "main",
            "prompt_id": "t-new",
            "emitted_at": "2026-12-20T12:01:00Z",
            "attribution": { "provenance": "user", "secret_coverage": "none" },
            "body": {
                "type": "user_message",
                "content": { "text": "new running prompt", "truncated": false },
                "attachments": []
            }
        }));
        let history_page = json!({
            "checkpoint_id": "cp-1",
            "expires_at": "2099-01-01T00:00:00Z",
            "total_items": 11,
            "truncated": false,
            "items": history_items,
            "next_page": null,
        })
        .to_string();

        let sync_calls = Arc::new(AtomicUsize::new(0));
        let sync_calls_srv = Arc::clone(&sync_calls);
        let state_calls = Arc::new(AtomicUsize::new(0));
        let state_calls_srv = Arc::clone(&state_calls);

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock daemon");
        let addr = listener.local_addr().expect("local addr");
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let sync_calls = Arc::clone(&sync_calls_srv);
                let state_calls = Arc::clone(&state_calls_srv);
                let history_page = history_page.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let Ok(n) = socket.read(&mut buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let path = req
                        .lines()
                        .next()
                        .and_then(|line| line.split_whitespace().nth(1))
                        .unwrap_or("/");
                    let path_only = path.split('?').next().unwrap_or(path);
                    let (status, body) = match path_only {
                        "/sync" => {
                            let call = sync_calls.fetch_add(1, Ordering::SeqCst);
                            let json_body = if call == 0 {
                                json!({
                                    "version": 1,
                                    "daemon_epoch": "ep-1",
                                    "cursor": "10",
                                    "catalog_revision": "1",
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
                                    "notification_count": 0,
                                    "history": {
                                        "checkpoint_id": "cp-0",
                                        "lineage": "main",
                                        "total_items": 12,
                                        "expires_at": "2099-01-01T00:00:00Z"
                                    }
                                })
                            } else {
                                json!({
                                    "version": 1,
                                    "daemon_epoch": "ep-1",
                                    "cursor": "11",
                                    "catalog_revision": "1",
                                    "actions": {
                                        "can_submit_prompt": false,
                                        "can_cancel_turn": true,
                                        "can_queue_input": true,
                                        "can_dequeue_newest": false,
                                        "can_switch_selection": false,
                                        "can_compact": false
                                    },
                                    "turn": {
                                        "generation": 6,
                                        "phase": "streaming",
                                        "prompt_id": "t-new",
                                        "cancel_requested": false
                                    },
                                    "active_blocks": [],
                                    "queue": { "revision": "0", "items": [] },
                                    "interrogatives": [],
                                    "selections": { "facet": "default", "model": "test-model" },
                                    "context": {},
                                    "notification_count": 0,
                                    "history": {
                                        "checkpoint_id": "cp-1",
                                        "lineage": "main",
                                        "total_items": 13,
                                        "expires_at": "2099-01-01T00:00:00Z"
                                    }
                                })
                            };
                            ("200 OK", json_body.to_string())
                        }
                        "/state" => {
                            let call = state_calls.fetch_add(1, Ordering::SeqCst);
                            (
                                "200 OK",
                                json!({
                                    "session_id": "sess-race",
                                    "active_facet": "default",
                                    "active_model": "test-model",
                                    "session_title": "Race",
                                    "turn_in_flight": call > 0,
                                    "pending_interrogatives": [],
                                    "queued_inputs": [],
                                    "todos": [],
                                })
                                .to_string(),
                            )
                        }
                        "/daemon-state" => (
                            "200 OK",
                            json!({
                                "version": 1,
                                "daemon_epoch": "ep-1",
                                "catalog_revision": "1",
                            })
                            .to_string(),
                        ),
                        "/jobs" => ("200 OK", json!({ "jobs": [] }).to_string()),
                        "/history" => ("200 OK", history_page),
                        "/history/projected" => (
                            "200 OK",
                            json!({
                                "items": [],
                                "offset": 0,
                                "total_projected_items": 0
                            })
                            .to_string(),
                        ),
                        _ => ("404 Not Found", json!({"error": "not_found"}).to_string()),
                    };
                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                });
            }
        });

        let client = Arc::new(DaemonClient::new(
            format!("http://{addr}"),
            crate::ZeroizingToken::new("test-token"),
        ));
        let subscriber = SessionSubscriber::new(
            client,
            SessionMetadata::local("sess-race", "/tmp/sess-race"),
        );
        subscriber
            .load_baseline(SnapshotReplaceReason::Initial)
            .await
            .expect("load_baseline");

        // Must have performed post-history /sync validation on both attempts and retried cleanly.
        assert_eq!(sync_calls.load(Ordering::SeqCst), 4);
        let summary = subscriber.summary();
        assert!(
            summary.activity.turn_in_flight,
            "newly started prompt must remain in-flight after baseline validation"
        );
        assert!(
            !summary.activity.unread_completion,
            "running prompt must not produce a false unread completion"
        );
        let handoff = subscriber.handoff_snapshot();
        assert!(!handoff.activity_machine.is_turn_finalized("t-new"));
        assert_eq!(handoff.activity_machine.active_turn_id(), Some("t-new"));

        server.abort();
    }

    #[tokio::test]
    async fn load_baseline_active_retry_does_not_finalize_queued_turn_started_before_history() {
        use serde_json::json;
        use std::sync::atomic::AtomicUsize;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        // 5 old completed turns (10 public items).
        let mut base_items = Vec::new();
        for i in 0..5u64 {
            let tid = format!("old-{i}");
            base_items.push(json!({
                "raw_index": i * 2,
                "lineage": "main",
                "prompt_id": tid,
                "emitted_at": "2026-12-20T12:00:00Z",
                "attribution": { "provenance": "user", "secret_coverage": "none" },
                "body": {
                    "type": "user_message",
                    "content": { "text": "old", "truncated": false },
                    "attachments": []
                }
            }));
            base_items.push(json!({
                "raw_index": i * 2 + 1,
                "lineage": "main",
                "prompt_id": tid,
                "emitted_at": "2026-12-20T12:00:05Z",
                "attribution": { "provenance": "assistant", "secret_coverage": "none" },
                "body": {
                    "type": "turn_outcome_v1",
                    "prompt_id": tid,
                    "outcome": "completed",
                    "ended_at": "2026-12-20T12:00:05Z"
                }
            }));
        }

        // Attempt 0 history: turn-A prompt arrived after idle pre-sync.
        let mut attempt0_items = base_items.clone();
        attempt0_items.push(json!({
            "raw_index": 12,
            "lineage": "main",
            "prompt_id": "turn-A",
            "emitted_at": "2026-12-20T12:01:00Z",
            "attribution": { "provenance": "user", "secret_coverage": "none" },
            "body": {
                "type": "user_message",
                "content": { "text": "turn A", "truncated": false },
                "attachments": []
            }
        }));
        let attempt0_history = json!({
            "checkpoint_id": "cp-1",
            "expires_at": "2099-01-01T00:00:00Z",
            "total_items": attempt0_items.len(),
            "truncated": false,
            "items": attempt0_items,
            "next_page": null,
        })
        .to_string();

        // Attempt 1 history: turn-A finished and queued turn-B started before /history.
        // Public count is 13 <= 15 (inflated sync.history.total_items due to private records).
        let mut attempt1_items = base_items;
        attempt1_items.push(json!({
            "raw_index": 12,
            "lineage": "main",
            "prompt_id": "turn-A",
            "emitted_at": "2026-12-20T12:01:00Z",
            "attribution": { "provenance": "user", "secret_coverage": "none" },
            "body": {
                "type": "user_message",
                "content": { "text": "turn A", "truncated": false },
                "attachments": []
            }
        }));
        attempt1_items.push(json!({
            "raw_index": 13,
            "lineage": "main",
            "prompt_id": "turn-A",
            "emitted_at": "2026-12-20T12:01:05Z",
            "attribution": { "provenance": "assistant", "secret_coverage": "none" },
            "body": {
                "type": "turn_outcome_v1",
                "prompt_id": "turn-A",
                "outcome": "completed",
                "ended_at": "2026-12-20T12:01:05Z"
            }
        }));
        attempt1_items.push(json!({
            "raw_index": 14,
            "lineage": "main",
            "prompt_id": "turn-B",
            "emitted_at": "2026-12-20T12:01:06Z",
            "attribution": { "provenance": "user", "secret_coverage": "none" },
            "body": {
                "type": "user_message",
                "content": { "text": "turn B", "truncated": false },
                "attachments": []
            }
        }));
        let attempt1_history = json!({
            "checkpoint_id": "cp-2",
            "expires_at": "2099-01-01T00:00:00Z",
            "total_items": attempt1_items.len(),
            "truncated": false,
            "items": attempt1_items,
            "next_page": null,
        })
        .to_string();

        let sync_calls = Arc::new(AtomicUsize::new(0));
        let sync_calls_srv = Arc::clone(&sync_calls);
        let history_calls = Arc::new(AtomicUsize::new(0));
        let history_calls_srv = Arc::clone(&history_calls);
        let state_calls = Arc::new(AtomicUsize::new(0));
        let state_calls_srv = Arc::clone(&state_calls);

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock daemon");
        let addr = listener.local_addr().expect("local addr");
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let sync_calls = Arc::clone(&sync_calls_srv);
                let history_calls = Arc::clone(&history_calls_srv);
                let state_calls = Arc::clone(&state_calls_srv);
                let attempt0_history = attempt0_history.clone();
                let attempt1_history = attempt1_history.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let Ok(n) = socket.read(&mut buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let path = req
                        .lines()
                        .next()
                        .and_then(|line| line.split_whitespace().nth(1))
                        .unwrap_or("/");
                    let path_only = path.split('?').next().unwrap_or(path);
                    let (status, body) = match path_only {
                        "/sync" => {
                            let call = sync_calls.fetch_add(1, Ordering::SeqCst);
                            let json_body = match call {
                                // Attempt 0 pre-sync: idle (inflated total_items = 14)
                                0 => json!({
                                    "version": 1,
                                    "daemon_epoch": "ep-1",
                                    "cursor": "10",
                                    "catalog_revision": "1",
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
                                    "notification_count": 0,
                                    "history": {
                                        "checkpoint_id": "cp-0",
                                        "lineage": "main",
                                        "total_items": 14,
                                        "expires_at": "2099-01-01T00:00:00Z"
                                    }
                                }),
                                // Attempt 0 post-sync & Attempt 1 pre-sync: turn-A active,
                                // with inflated total_items = 15 (>= 13 public items).
                                1 | 2 => json!({
                                    "version": 1,
                                    "daemon_epoch": "ep-1",
                                    "cursor": "11",
                                    "catalog_revision": "1",
                                    "actions": {
                                        "can_submit_prompt": false,
                                        "can_cancel_turn": true,
                                        "can_queue_input": true,
                                        "can_dequeue_newest": false,
                                        "can_switch_selection": false,
                                        "can_compact": false
                                    },
                                    "turn": {
                                        "generation": 6,
                                        "phase": "streaming",
                                        "prompt_id": "turn-A",
                                        "cancel_requested": false
                                    },
                                    "active_blocks": [],
                                    "queue": { "revision": "1", "items": [] },
                                    "interrogatives": [],
                                    "selections": { "facet": "default", "model": "test-model" },
                                    "context": {},
                                    "notification_count": 0,
                                    "history": {
                                        "checkpoint_id": "cp-1",
                                        "lineage": "main",
                                        "total_items": 15,
                                        "expires_at": "2099-01-01T00:00:00Z"
                                    }
                                }),
                                // Attempt 1 post-sync: turn-A finished, turn-B now active.
                                _ => json!({
                                    "version": 1,
                                    "daemon_epoch": "ep-1",
                                    "cursor": "13",
                                    "catalog_revision": "1",
                                    "actions": {
                                        "can_submit_prompt": false,
                                        "can_cancel_turn": true,
                                        "can_queue_input": true,
                                        "can_dequeue_newest": false,
                                        "can_switch_selection": false,
                                        "can_compact": false
                                    },
                                    "turn": {
                                        "generation": 7,
                                        "phase": "streaming",
                                        "prompt_id": "turn-B",
                                        "cancel_requested": false
                                    },
                                    "active_blocks": [],
                                    "queue": { "revision": "2", "items": [] },
                                    "interrogatives": [],
                                    "selections": { "facet": "default", "model": "test-model" },
                                    "context": {},
                                    "notification_count": 0,
                                    "history": {
                                        "checkpoint_id": "cp-2",
                                        "lineage": "main",
                                        "total_items": 17,
                                        "expires_at": "2099-01-01T00:00:00Z"
                                    }
                                }),
                            };
                            ("200 OK", json_body.to_string())
                        }
                        "/state" => {
                            let call = state_calls.fetch_add(1, Ordering::SeqCst);
                            (
                                "200 OK",
                                json!({
                                    "session_id": "sess-two-turn-race",
                                    "active_facet": "default",
                                    "active_model": "test-model",
                                    "session_title": "Two Turn Race",
                                    "turn_in_flight": call > 0,
                                    "pending_interrogatives": [],
                                    "queued_inputs": [],
                                    "todos": [],
                                })
                                .to_string(),
                            )
                        }
                        "/daemon-state" => (
                            "200 OK",
                            json!({
                                "version": 1,
                                "daemon_epoch": "ep-1",
                                "catalog_revision": "1",
                            })
                            .to_string(),
                        ),
                        "/jobs" => ("200 OK", json!({ "jobs": [] }).to_string()),
                        "/history" => {
                            let call = history_calls.fetch_add(1, Ordering::SeqCst);
                            if call == 0 {
                                ("200 OK", attempt0_history)
                            } else {
                                ("200 OK", attempt1_history)
                            }
                        }
                        "/history/projected" => (
                            "200 OK",
                            json!({
                                "items": [],
                                "offset": 0,
                                "total_projected_items": 0
                            })
                            .to_string(),
                        ),
                        _ => ("404 Not Found", json!({"error": "not_found"}).to_string()),
                    };
                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                });
            }
        });

        let client = Arc::new(DaemonClient::new(
            format!("http://{addr}"),
            crate::ZeroizingToken::new("test-token"),
        ));
        let subscriber = SessionSubscriber::new(
            client,
            SessionMetadata::local("sess-two-turn-race", "/tmp/sess-two-turn-race"),
        );
        subscriber
            .load_baseline(SnapshotReplaceReason::Initial)
            .await
            .expect("load_baseline");

        assert_eq!(sync_calls.load(Ordering::SeqCst), 4);
        let handoff = subscriber.handoff_snapshot();
        assert!(
            handoff.activity_machine.is_turn_finalized("turn-A"),
            "turn-A has a confirmed TurnOutcomeV1 in history and should be finalized"
        );
        assert!(
            !handoff.activity_machine.is_turn_finalized("turn-B"),
            "turn-B started after pre-sync must NOT be seeded as finalized"
        );

        // Replaying TurnStarted for turn-B from the pre-history sync cursor must be accepted.
        let turn_b_started: pt_wire::SyncRecordV1 = serde_json::from_value(json!({
            "revision": "13",
            "lineage": "main",
            "emitted_at": "2026-12-20T12:01:06Z",
            "record": {
                "type": "turn_started",
                "generation": 7,
                "prompt_id": "turn-B",
            }
        }))
        .expect("turn_b_started sync record");
        {
            let mut reducer = subscriber.lock_reducer();
            let _ = reducer.apply_sync_record(&turn_b_started, &[]);
        }
        let summary = subscriber.summary();
        assert!(
            summary.activity.turn_in_flight,
            "replayed TurnStarted for turn-B must not be ignored"
        );
        assert_eq!(
            subscriber.handoff_snapshot().activity_machine.active_turn_id(),
            Some("turn-B")
        );

        // Completing turn-B records a real unread completion.
        let turn_b_done: pt_wire::SyncRecordV1 = serde_json::from_value(json!({
            "revision": "14",
            "lineage": "main",
            "emitted_at": "2026-12-20T12:01:10Z",
            "record": {
                "type": "turn_completed",
                "generation": 7,
                "prompt_id": "turn-B",
            }
        }))
        .expect("turn_b_done sync record");
        {
            let mut reducer = subscriber.lock_reducer();
            let _ = reducer.apply_sync_record(&turn_b_done, &[]);
        }
        let summary = subscriber.summary();
        assert!(!summary.activity.turn_in_flight);
        assert!(summary.activity.unread_completion);
        assert!(subscriber
            .handoff_snapshot()
            .activity_machine
            .is_turn_finalized("turn-B"));

        server.abort();
    }
}

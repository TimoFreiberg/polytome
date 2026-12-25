//! Polytoken daemon client and deterministic session projection (`pt-client`).

mod scratch_mentions;
pub mod activity;
pub mod client;
pub mod error;
pub mod evidence;
pub mod reducer;
pub mod reload;
pub mod sse;
pub mod subscriber;
pub mod token;

pub use activity::{
    apply_activity_transition, classify_turn_outcome, summarize_systemic_failure,
    ActivityTransition, SessionActivityMachine, TurnOutcomeClass,
};
pub use client::{
    fetch_history_from, fetch_history_tail, DaemonClient, Fetched, HistoryTail,
    PluginHttpResponse, DEFAULT_REQUEST_TIMEOUT, DEFAULT_STREAM_CONNECT_TIMEOUT,
    MAX_HISTORY_CHECKPOINT_EXPIRED_RETRIES,
};
pub use error::ClientError;
pub use evidence::{
    filter_contained_evidence, merge_reopened_evidence, resolve_local_canonical_path,
    truncate_evidence_for_turns, ProjectContainment,
};
pub use reducer::{
    active_sync_confirmed_after_history, archive_risk_from_activity, classify_tool_evidence_kind,
    extract_log_jsonl_timestamps, extract_log_jsonl_timestamps_from_path,
    extract_log_jsonl_timestamps_from_reader, history_item_fingerprint,
    idle_sync_confirmed_after_history, needs_log_timestamp_fallback,
    normalize_abs_path, now_ms,
    parse_diff_preview_value, parse_rfc3339_ms, parse_uuid_v7_ms, project_subagent_history,
    project_subagent_page, scan_scratch_artifacts, BaselineHistoryTruncation, BaselineInput,
    HistoryTimestampFallbacks, LoadOlderHistoryError, ProjectedToolResultMeta, SessionMetadata,
    SessionReducer, SubagentHistoryProjector, DEFAULT_MAX_RETAINED_TURNS,
    DEFAULT_OLDER_HISTORY_PAGE_TURNS, DEFAULT_SNAPSHOT_WINDOW_TURNS,
};
pub use reload::{
    parse_reload_response, redact_reload_decode_diagnostic, redact_reload_event_diagnostics,
    redact_reload_wire_json, redact_unknown_reload_event_diagnostic, reload_status_from_error,
    reload_status_from_response, reload_status_from_unknown_event, reload_status_reloading,
    reload_status_waiting_for_idle, sanitize_reload_text, LABEL_NEEDS_ATTENTION, LABEL_RELOADING,
    LABEL_WAITING_FOR_IDLE,
};
pub use sse::{DaemonEventStream, SyncEventStream, WireFrame};
pub use subscriber::{
    start_subscription, SessionSubscriber, SessionSubscriberConfig, SessionSubscription,
    SubscriberHandoffSnapshot, SubscriptionControlHandle, DEFAULT_BASELINE_HISTORY_PAGE_SIZE,
    DEFAULT_INBOUND_SSE_CAPACITY, DEFAULT_MAX_BASELINE_HISTORY_PAGES,
    DEFAULT_OUTBOUND_EVENT_CAPACITY, DEFAULT_TURN_DELTA_COALESCE_INTERVAL,
};
pub use token::ZeroizingToken;

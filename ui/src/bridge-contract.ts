// Shared Rust <-> SolidJS Typed Bridge Contract (v1)
// Single tagged RPC command ("pt_rpc") + single server-push event channel ("pt_event")
// Identical JSON framing over Tauri v2 IPC and pt-headless-host loopback WebSocket.

export type SessionKey = string; // "<host_id>:<session_id>", e.g. "local:0ge5z3-crate" or "ssh:mac-mini:9ab1k0-mini"
export type HostId = string; // "local" or "ssh:<alias>"

export interface RpcError {
  code: string;
  message: string;
  http_status?: number;
  retryable?: boolean;
  raw?: unknown;
}

export type RpcEnvelopeResult<T> =
  { ok: true; data: T } | { ok: false; error: RpcError };

// ============================================================================
// 1. BOOTSTRAP, FLEET & SIDEBAR SUMMARIES
// ============================================================================

export interface ConfigWatcherStatus {
  active: boolean;
  config_path?: string | null;
  error?: string | null;
}

export interface StoreRecoveryWarning {
  affected_data: string;
  message: string;
  quarantine_path: string;
}

export interface StorePersistenceWarning {
  affected_data: string;
  message: string;
}

export interface BootstrapSnapshot {
  app_mode: "desktop" | "headless_dev";
  polytoken_binary_version: string;
  backend_incarnation_id?: string;
  client_epoch?: number;
  hosts: HostSummary[];
  sessions: SessionSummary[];
  archived_recent: ArchivedSessionEntry[];
  themes: ThemeCatalogEntry[];
  configured_theme_id?: string | null;
  configured_theme_variant?: string | null;
  config_watcher_status?: ConfigWatcherStatus | null;
  store_recovery_warnings?: StoreRecoveryWarning[];
  store_persistence_warnings?: StorePersistenceWarning[];
  slash_commands: SlashCommandMeta[];
  tui_actions: TuiActionMeta[];
  tools: ToolMeta[];
  client_store: ClientStoreSnapshot;
}

export type SshHelperStatus =
  | {
      state: "ready";
      protocol_version: number;
      binary_path: string;
    }
  | { state: "missing" }
  | {
      state: "outdated";
      remote_protocol: number;
      required_protocol: number;
    }
  | { state: "installing" }
  | { state: "probe_failed"; reason: string }
  | { state: "unavailable"; reason: string };

export interface HostSummary {
  host_id: HostId;
  label: string;
  is_local: boolean;
  ssh_target?: string;
  connection_state: "connected" | "connecting" | "reconnecting" | "error";
  last_error?: string | null;
  helper_status?: SshHelperStatus | null;
  config_root?: string | null;
}

export type InterrogativeKindTag =
  | "ask_user_question"
  | "permission"
  | "plan_handoff"
  | "goal_proposal"
  | "confirmation"
  | "clarification"
  | "capability"
  | "unknown";

export type WarmCacheStatus =
  | {
      state: "warm";
      /** Monotonic epoch ms (Date.now() compatible) when estimated cache TTL expires. */
      expires_at_ms: number;
      last_refreshed_at_ms: number;
      cached_tokens: number | null;
      model: string;
    }
  | {
      state: "unknown_or_cold";
      pause_reason?: string | null;
    };

export interface ArchiveRiskSummary {
  /** True when turn_in_flight, waiting interrogative, or active job/service exists. */
  requires_double_confirm: boolean;
  /** Human-readable work items at risk, e.g. ["active turn", "2 running jobs", "1 shell service"]. */
  at_risk_items: string[];
}

export interface SessionErrorDomains {
  turn?: string | null;
  history?: string | null;
  jobs?: string | null;
  resync?: string | null;
  systemic?: string | null;
}

export interface SessionActivitySummary {
  turn_in_flight: boolean;
  active_job_count: number;
  active_service_count: number;
  waiting_interrogative: {
    id: string;
    kind: InterrogativeKindTag;
    summary?: string;
  } | null;
  read_state?: "read" | "manual" | "completion" | "error";
  read_revision?: number;
  last_completed_turn_id?: string | null;
  unread_completion: boolean;
  unread_error?: boolean;
  discreet_error: string | null;
  error_domains?: SessionErrorDomains;
}

export interface SessionSummary {
  session_key: SessionKey;
  host_id: HostId;
  /** Null for local sessions; short host alias (e.g. "mac-mini") for remote sessions. */
  remote_host_label: string | null;
  session_id: string;
  project_path: string;
  project_name: string;
  title: string;
  starred: boolean;
  started_at?: string | null;
  last_user_prompt_at_ms?: number | null;
  last_active_at_ms?: number | null;
  latest_fyi?: string | null;
  harness_type?: string | null;
  lifecycle: "live" | "stopping" | "stopped" | "disconnected" | "error";
  activity: SessionActivitySummary;
  warm_cache: WarmCacheStatus;
  archive_risk: ArchiveRiskSummary;
}

export interface ArchivedSessionEntry {
  undo_token: string;
  session_key: SessionKey;
  host_id: HostId;
  session_id: string;
  project_path: string;
  project_name: string;
  title: string;
  archived_at_ms: number;
  stop_outcome:
    | "stopped"
    | "stopping"
    | "stop_uncertain"
    | "stop_failed";
  stop_detail?: string | null;
}

export interface HistoricalSessionEntry {
  host_id: HostId;
  session_id: string;
  project_path: string;
  project_name: string;
  title: string;
  starred: boolean;
  last_active_at?: string | null;
  is_live: boolean;
}

// ============================================================================
// 2. SUBSCRIBED SESSION VIEW, TRANSCRIPT & PROTOCOL STRICTNESS
// ============================================================================

export interface UnknownWireDiagnostic {
  id: string;
  emitted_at?: string | null;
  stream: "sync" | "daemon_event" | "history" | "http_response";
  /** e.g. "unknown_variant" | "unhandled_fields" | "decode_error" */
  reason: "unknown_variant" | "unhandled_fields" | "decode_error";
  wire_type?: string | null;
  unhandled_field_paths: string[];
  raw_json: string;
}

export interface ContextUsageGauge {
  used_tokens: number;
  limit_tokens: number;
  effective_limit_tokens?: number | null;
  fixed_overhead_tokens?: number | null;
  usage_includes_fixed_overhead?: boolean;
  source: string;
}

export type SessionReloadPhase =
  | "reloading"
  | "waiting_for_idle"
  | "needs_attention";

export interface SessionReloadStatus {
  phase: SessionReloadPhase;
  label: string;
  detail: string;
  failed?: string[];
  failed_details?: string[];
  deferred?: boolean;
  unknown_fields?: string[];
  can_retry?: boolean;
}

export interface SessionHeaderState {
  title: string;
  title_is_manual: boolean;
  starred: boolean;
  cwd: string;
  project_cwd: string;
  source_control?: string | null;
  active_facet: string;
  active_model: string;
  served_model?: string | null;
  reasoning_effort?: string | null;
  model_options: Record<string, unknown>;
  permission_monitor: string;
  context_usage?: ContextUsageGauge | null;
  current_goal?: {
    lifecycle: "active" | "paused" | "blocked" | "complete" | string;
    text: string;
    continuations_used?: number;
    continuations_max?: number;
    queued_control?: "resume" | "clear" | null;
  } | null;
  notification_autodrain: boolean;
  notification_autodrain_known?: boolean;
  systemic_failure?: unknown | null;
  reload_status?: SessionReloadStatus | null;
  harness_type?: string | null;
}

export interface CatalogModelEntry {
  locator: string;
  provider?: string;
  family?: string;
  reasoning_efforts?: string[];
  default_reasoning?: string | null;
  request_options?: unknown;
}

export interface SessionCatalogState {
  catalog_revision: string;
  context_clear_disabled: boolean;
  facets: Array<{
    name: string;
    description?: string;
    pinned_model?: string | null;
  }>;
  models: CatalogModelEntry[];
  model_groups: Array<{ name: string; members?: string[] }>;
  skills: Array<{ name: string; description?: string }>;
  subagents: Array<{ name: string; description?: string }>;
  mcp_servers: Array<{
    name: string;
    transport?: string;
    state: string;
    enabled: boolean;
    tool_count?: number;
    oauth_required?: boolean;
  }>;
  plugins: Array<{ name: string; state: string; detail?: unknown }>;
}

export type ActivityRowKind =
  | "read"
  | "search"
  | "edit"
  | "shell"
  | "subagent"
  | "job"
  | "plan"
  | "goal"
  | "mcp"
  | "tool_flow"
  | "decision"
  | "other";

export interface ToolInvocationDetail {
  tool_use_id: string;
  tool_name: string;
  category: ActivityRowKind;
  status: "running" | "ok" | "error" | "interrupted" | "backgrounded";
  summary_label: string;
  duration_ms?: number | null;
  input_json: unknown;
  output_text?: string | null;
  diff_preview?: unknown | null;
  images?: Array<{
    media_type?: string;
    data_base64?: string;
    attachment_id?: string;
  }>;
  promoted_job_handle?: string | null;
}

export interface DeterministicActivityGroup {
  group_id: string;
  kind: ActivityRowKind;
  /** Concise deterministic summary: e.g. "Read sync.rs, replay.rs" or "Read 48 files" */
  label: string;
  /** Optional secondary metric: e.g. "+24 -8", "7 matches", "12s" */
  metric?: string | null;
  in_progress: boolean;
  items: ToolInvocationDetail[];
}

export type TurnCompletionState =
  | { state: "in_progress"; started_at_ms: number; phase?: string | null }
  | {
      /** Confirmed via turn_outcome_v1 / finalized history — collapses to duration + fading rule! */
      state: "completed_collapsed";
      duration_ms: number | null;
      superseded_by?: string | null;
    }
  | { state: "cancelled"; duration_ms?: number | null; reason?: string }
  | {
      state: "failed";
      duration_ms?: number | null;
      error_message: string;
      raw?: unknown;
    };

export interface UserPromptAttachment {
  attachment_id?: string | null;
  media_type: string;
  byte_length?: number | null;
  availability?: string | null;
  text_fallback?: string | null;
}

export type SystemNoticeKind =
  | "system_reminder"
  | "session_lifecycle"
  | "history_warning"
  | "hook_warning"
  | "unknown_lifecycle";

export type CompactionStatus = {
  compaction_id: string | null;
  started_at_ms: number | null;
  elapsed_ms: number | null;
  before_pct: number | null;
} & (
  | { state: "queued" }
  | { state: "running"; reason: string | null }
  | { state: "retrying"; attempt: number; max_attempts: number; reason: string }
  | { state: "completed"; preserved_files_count: number | null; todos_count: number | null; after_pct: number | null }
  | { state: "cancelled" | "discarded"; reason: string }
  | { state: "failed"; reason: string; auto_retry: boolean }
);

export type TranscriptItem =
    | {
      kind: "turn";
      turn_id: string;
      turn_index?: number | null;
      prompt_id?: string | null;
      generation?: number | null;
      rewind_target_id?: string | null;
      user_prompt?: {
        text: string;
        submitted_at?: string | null;
        images_count?: number;
        attachments?: UserPromptAttachment[];
      } | null;
      started_at_ms?: number | null;
      ended_at_ms?: number | null;
      pre_answer_prose: string[];
      content_order?: Array<{ prose_index: number } | { group_id: string }>;
      activity_groups: DeterministicActivityGroup[];
      final_answer_markdown: string | null;
      completion: TurnCompletionState;
    }
  | {
      kind: "lifecycle_marker";
      id: string;
      marker_type:
        | "facet_switch"
        | "model_switch"
        | "compaction"
        | "context_cleared"
        | "session_rewound"
        | "goal_update"
        | "system_notice";
      compaction?: CompactionStatus;
      notice_kind?: SystemNoticeKind | null;
      rewind_target_id?: string | null;
      label: string;
      detail?: unknown;
    }
  | {
      kind: "unknown_wire";
      diagnostic: UnknownWireDiagnostic;
    };

export interface AskUserQuestionOptionWire {
  id: string;
  label: string;
  description: string;
  justification?: string | null;
}

export interface AskUserQuestionItemWire {
  id: string;
  question: string;
  mode: "single_select" | "multi_select" | "text";
  allow_free_text?: boolean;
  context?: string | null;
  options?: AskUserQuestionOptionWire[];
}

export interface PlanHandoffContextWire {
  plan_path: string;
  display_path: string;
  plan_text: string;
  target_facet: string;
  title: string;
  action_labels: {
    implement_new_context: string;
    implement_current_context: string;
    cancel: string;
    refuse?: string;
  };
}

export interface GoalProposalContextWire {
  title: string;
  proposed_summary: string;
  proposed_file_path?: string | null;
  action_labels: { accept: string; reject: string };
}

/**
 * Exact Polytoken 0.10.3 `InterrogativeResponse` body for `respond_interrogative.response`:
 * - `{ kind: "ask_user_question_answers", answers: Array<{ question_id: string; selected_option_ids?: string[]; free_text?: string | null }> }`
 * - `{ kind: "plan_handoff_answer", decision: "implement_new_context" | "implement_current_context" | "cancel" | { refuse: { feedback: string } } }`
 * - `{ kind: "permission_answer", granted: boolean, persistence_target?: "session" | "project_local" | "project" | "user_local" | "user" | null }`
 * - `{ kind: "goal_proposal_answer", accepted: boolean }`
 * - `{ kind: "confirmation_answer", confirmed: boolean }`
 * - `{ kind: "clarification_choice", choice: string }` | `{ kind: "clarification_text", text: string }`
 * - `{ kind: "capability_answer", granted: boolean }`
 * - `{ kind: "cancel" }`
 */
export interface PendingInterrogative {
  id: string;
  kind: InterrogativeKindTag;
  prompt_id?: string | null;
  subagent_handle?: string | null;
  registered_at?: string | null;
  /** Human-readable prompt text on non-ask_user_question interrogatives (`DaemonEvent.interrogative.question`). */
  question?: string | null;
  /**
   * Typed payload straight from Polytoken 0.10.3:
   * - when `kind === "ask_user_question"`: `{ questions: AskUserQuestionItemWire[] }`
   * - when `kind === "plan_handoff"`: `PlanHandoffContextWire`
   * - when `kind === "goal_proposal"`: `GoalProposalContextWire`
   * - when `kind === "permission"`: `{ question: string, permission_tool_call?: unknown, permission_candidate_rule?: unknown, permission_classifier_unsure_report?: unknown }`
   * - when `kind === "clarification" | "confirmation" | "capability"`: `{ question: string, clarification_options?: unknown, extension_context?: unknown }`
   */
  payload: unknown;
}

export interface JobSummary {
  handle: string;
  parent_handle?: string | null;
  job_kind: "subagent" | "shell" | "service" | "tool_flow" | string;
  status:
    | "queued"
    | "running"
    | "completed"
    | "failed"
    | "cancelled"
    | "salvaged"
    | string;
  label: string;
  command_or_model?: string | null;
  started_at?: string | null;
  duration_ms?: number | null;
}

export interface FlaggedFileEntry {
  path: string;
  mode?: string;
  note?: string | null;
}

export interface ArtifactEntry {
  artifact_key: string;
  mentioned?: boolean;
  kind: "html" | "markdown" | "mermaid" | "plan" | "image" | "other";
  title: string;
  path: string;
  source: "scratch" | "flagged" | "plan" | "tool_output";
  updated_at_ms?: number;
}

export interface PluginSurfaceEntry {
  plugin: string;
  surface_id: string;
  generation: string;
  revision: string;
  http_path: string;
}

export interface TodoEntry {
  id: string;
  title: string;
  status: "pending" | "in_progress" | "done" | "blocked" | string;
  depends_on: string[];
}

export interface QueuedInputPreview {
  id: string;
  preview: string;
  image_count?: number;
  queue_revision?: number | null;
}

export interface SessionViewSnapshot {
  session_key: SessionKey;
  daemon_epoch: string;
  cursor: string;
  has_older_history: boolean;
  oldest_history_token?: string | null;
  header: SessionHeaderState;
  catalog: SessionCatalogState;
  fyi_updates: string[];
  queued_inputs: QueuedInputPreview[];
  interrogatives: PendingInterrogative[];
  transcript: TranscriptItem[];
  attached: {
    jobs: JobSummary[];
    flags: FlaggedFileEntry[];
    artifacts: ArtifactEntry[];
    surfaces: PluginSurfaceEntry[];
    todos: TodoEntry[];
    active_plan?: { path?: string; content: string } | null;
  };
}

// ============================================================================
// 3. VCS DIFFS, ISOLATED ARTIFACT SANDBOX & DURABLE CLIENT STORE
// ============================================================================

export type VcsDiffSpec =
  | { kind: "branch" }
  | { kind: "working_copy" }
  | { kind: "revision"; rev: string }
  | { kind: "range"; from: string; to: string };

export interface VcsSnapshot {
  operation_id?: string | null;
  live_tree?: string | null;
  live_side?: VcsDiffSide | null;
  resolved_from_commit?: string | null;
  resolved_to_commit?: string | null;
}

export interface VcsCommitSummary {
  commit_id: string;
  change_id?: string | null;
  short_id: string;
  author?: string | null;
  subject: string;
  body?: string | null;
}

export type VcsFileStatus =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "copied"
  | "untracked";

export interface VcsStatusEntry {
  path: string;
  status: VcsFileStatus;
}

export interface VcsStatusResponse {
  files: VcsStatusEntry[];
}

export interface VcsDiffDocument extends VcsSnapshot {
  spec_label: string;
  snapshot_only?: boolean;
  truncated_reason?: string | null;
  commits?: VcsCommitSummary[];
  files: Array<{
    path: string;
    old_path?: string | null;
    status: "added" | "modified" | "deleted" | "renamed" | "copied";
    mode_changed: boolean;
    truncated_reason?: string | null;
    additions: number;
    deletions: number;
    is_binary?: boolean;
    hunks: Array<{
      header: string;
      lines: Array<{
        kind: "context" | "add" | "del";
        old_line: number | null;
        new_line: number | null;
        text: string;
      }>;
    }>;
  }>;
}

export type VcsDiffSide = "old" | "new";

export interface VcsFileLinesResponse {
  path: string;
  start_line: number;
  end_line: number;
  lines: string[];
  total_lines: number;
  truncated: boolean;
  has_more: boolean;
}

export interface ArtifactSandboxTicket {
  /** Separate untrusted origin/protocol URL with strict CSP and zero IPC access. */
  sandbox_url: string;
  /** Ephemeral per-frame nonce validating optional read-only postMessage point-and-refer hits. */
  frame_nonce: string;
  content_kind: "html" | "plugin_surface" | "markdown" | "image";
  raw_text?: string | null;
  /** Canonical resolved filesystem path on the target host, when backed by a file. */
  resolved_path?: string | null;
  /** Project-relative path when the resolved file lives inside the project root (not scratch). */
  project_rel_path?: string | null;
  /** True when the resolved file lives in the session's scratch directory. */
  is_scratch?: boolean;
}

export interface RecentProjectEntry {
  host_id: HostId;
  project_path: string;
  project_name: string;
  last_used_at_ms?: number;
}

export interface ProjectCandidateEntry {
  host_id: HostId;
  remote_host_label?: string | null;
  project_path: string;
  project_name: string;
  source: "active" | "recent" | "archived" | "discovered" | string;
  last_used_at_ms: number;
}

export type WorkbenchTabKind =
  | "job"
  | "subagent"
  | "diff"
  | "artifact"
  | "plan"
  | "todos"
  | "file"
  | "terminal"
  | "session_info";

export interface WorkbenchTabState {
  id: string;
  kind: WorkbenchTabKind;
  title: string;
  scroll_top: number;
  preview?: boolean;
  closed_index?: number;
}

export type WorkbenchLayout = "hidden" | "split" | "full";

export interface SessionWorkbenchState {
  open: boolean;
  layout?: WorkbenchLayout;
  split_width?: number;
  active_tab_id?: string | null;
  tabs: WorkbenchTabState[];
  closed_tabs?: WorkbenchTabState[];
}

export type EvidenceKind = "write" | "edit" | "delete" | "read" | "cwd";

export type DiffPreviewLineSummary =
  | { kind: "added"; text: string }
  | { kind: "removed"; text: string }
  | { kind: "context"; text: string }
  | {
      kind: "hunk";
      old_start: number;
      old_len: number;
      new_start: number;
      new_len: number;
    };

export interface DiffPreviewSummary {
  summary: string;
  old_path?: string | null;
  new_path: string;
  added_lines: number;
  removed_lines: number;
  omitted_line_count: number;
  lines: DiffPreviewLineSummary[];
}

export interface EvidenceEntry {
  call_id?: string | null;
  prompt_id?: string | null;
  turn_index: number;
  kind: EvidenceKind;
  abs_path: string;
  diff_preview?: DiffPreviewSummary | null;
  subagent_id?: string | null;
}

export interface SessionEvidenceResponse {
  session_key: SessionKey;
  entries: EvidenceEntry[];
}

export type FileLinkSource =
  | "explicit"
  | "turn_write_target"
  | "session_evidence"
  | "catalog"
  | "workspace_fallback"
  | "deleted_diff_preview";

export interface ResolvedFileTarget {
  rel_path: string;
  abs_path: string;
  line?: number | null;
  col?: number | null;
  source: FileLinkSource;
  workspace?: string | null;
}

export interface ResolvedTranscriptPath {
  candidate: string;
  best?: ResolvedFileTarget | null;
  alternatives: ResolvedFileTarget[];
  rel_path?: string | null;
  fallback_banner?: string | null;
  deleted_workspace?: string | null;
  retained_diff_preview?: DiffPreviewSummary | null;
}

export interface ResolveTranscriptPathsResponse {
  matches: ResolvedTranscriptPath[];
}

export type NotificationTurnMode = "off" | "unfocused" | "always";
export type NotificationSound =
  | "default"
  | "none"
  | "Glass"
  | "Ping"
  | "Pop"
  | "Purr"
  | "Tink"
  | "Basso";

export interface ClientStoreSnapshot {
  /** Keyed by session_key -> serialized composer text + ReferencePill snapshots */
  prompt_drafts: Record<string, unknown>;
  /** Keyed by "<session_key>:<interrogative_id>" -> partial interview answers */
  interview_drafts: Record<string, unknown>;
  /** Keyed by "<session_key>\0<pane_id>" -> dirty editor buffer recovery snapshots */
  dirty_buffers?: Record<string, unknown>;
  /** Keyed by comment draft key -> in-progress point-and-refer / diff comment text */
  comment_drafts?: Record<string, unknown>;
  /** Keyed by session_key -> open horizontal view strip descriptors & scroll anchors */
  view_strips: Record<string, unknown>;
  /** Keyed by session_key -> right-sidebar tabbed workbench state & scroll anchors */
  workbench_tabs?: Record<string, unknown>;
  preferences: {
    theme_id?: string;
    theme_variant?: string;
    keymap_overrides: Record<string, string[]>;
    ssh_hosts: Array<{
      alias: string;
      polytoken_bin?: string;
      data_path?: string;
    }>;
    project_roots?: string[];
    recent_projects?: RecentProjectEntry[];
    pinned_session_order?: string[];
    pinned_projects?: string[];
    font_size_px?: number;
    notifications_turn_mode?: NotificationTurnMode;
    notifications_permissions_enabled?: boolean;
    notifications_questions_enabled?: boolean;
    notifications_sound?: NotificationSound;
    prevent_sleep_while_running?: boolean;
    bundle_polytome_skills?: boolean;
  };
}

export interface ThemeCatalogEntry {
  id: string;
  title: string;
  source: "gui_preset" | "polytoken_builtin" | "polytoken_user";
  tokens: Record<string, string>;
  dark_tokens?: Record<string, string>;
  light_tokens?: Record<string, string>;
}

export interface SlashCommandMeta {
  canonical: string;
  aliases: string[];
  category: "immediate" | "choice" | "free-text" | string;
  description: string;
}

export interface TuiActionMeta {
  id: string;
  label: string;
  description: string;
  scopes: string[];
  default_chords: string[];
  configurable: boolean;
}

export interface ToolMeta {
  names: string[];
  category: string;
  description: string;
}

// ============================================================================
// 4. TAGGED BRIDGE REQUESTS & SERVER-PUSH EVENTS
// ============================================================================

export type ExportSessionFormat = "html" | "tar";

export type BridgeRequest =
  | { type: "get_bootstrap" }
  | {
      type: "configure_ssh_hosts";
      hosts: Array<{
        alias: string;
        polytoken_bin?: string;
        data_path?: string;
      }>;
    }
  | {
      type: "install_ssh_helper";
      host_id: HostId;
    }
  | {
      type: "recheck_ssh_helper";
      host_id: HostId;
    }
  | {
      type: "create_session";
      host_id: HostId;
      project_path: string;
      model?: string;
      reasoning_effort?: string | null;
      facet?: string;
      title?: string | null;
      initial_prompt?: string;
    }
  | { type: "resume_session"; host_id: HostId; session_id: string }
  | {
      type: "archive_session";
      session_key: SessionKey;
      confirmed_active_work: boolean;
    }
  | { type: "undo_archive_session"; undo_token: string }
  | {
      type: "list_historical_sessions";
      host_id?: HostId;
      query?: string;
      limit?: number;
    }
  | { type: "list_projects" }
  | { type: "pick_project_folder" }
  | { type: "check_local_path"; path: string }
  | { type: "reveal_in_finder"; path: string }
  | {
      type: "search_project_files";
      host_id: HostId;
      project_path: string;
      query: string;
      include_ignored?: boolean;
      limit?: number;
    }
  | {
      type: "subscribe_session";
      session_key: SessionKey;
      client_epoch?: number;
      generation?: number;
    }
  | {
      type: "unsubscribe_session";
      session_key: SessionKey;
      client_epoch?: number;
      generation?: number;
    }
  | {
      type: "load_older_history";
      session_key: SessionKey;
      before_token: string;
    }
  | {
      type: "send_prompt";
      session_key: SessionKey;
      client_draft_id: string;
      text: string;
      images?: Array<{ media_type: string; data_base64: string }>;
    }
  | {
      type: "dequeue_newest_prompt";
      session_key: SessionKey;
      expected_item_id: string;
      expected_queue_revision?: number | null;
    }
  | {
      type: "cancel_turn";
      session_key: SessionKey;
      generation?: number | null;
      prompt_id?: string | null;
    }
  | { type: "open_external_url"; url: string }
  | {
      type: "open_in_editor";
      host_id: HostId;
      root: string;
      rel_path: string;
      line?: number;
      editor?: string;
    }
  | {
      type: "open_in_terminal";
      host_id: HostId;
      root: string;
      rel_path?: string;
    }
  | { type: "background_current_tool"; session_key: SessionKey }
  | {
      type: "respond_interrogative";
      session_key: SessionKey;
      interrogative_id: string;
      response: unknown;
    }
  | { type: "set_facet"; session_key: SessionKey; facet: string }
  | {
      type: "set_model";
      session_key: SessionKey;
      model: string;
      reasoning_effort?: string | null;
    }
  | {
      type: "set_model_option";
      session_key: SessionKey;
      key: string;
      value: unknown;
    }
  | { type: "set_permission_monitor"; session_key: SessionKey; mode: string }
  | { type: "set_title"; session_key: SessionKey; title: string | null }
  | { type: "toggle_star"; session_key: SessionKey }
  | { type: "set_session_unread"; session_key: SessionKey; unread: boolean; expected_revision?: number }
  | { type: "clear_context"; session_key: SessionKey }
  | {
      type: "compact_context";
      session_key: SessionKey;
      instructions?: string | null;
    }
  | { type: "cancel_compact"; session_key: SessionKey; compaction_id: string }
  | {
      type: "rewind_session";
      session_key: SessionKey;
      target_id?: string;
      to_message_index?: number;
      domains?: string[];
      reask_question_call_id?: string;
    }
  | { type: "lsp_status"; session_key: SessionKey }
  | { type: "get_effective_tools"; session_key: SessionKey; facet?: string }
  | {
      type: "goal_control";
      session_key: SessionKey;
      action:
        | { kind: "set"; text: string }
        | { kind: "pause" }
        | { kind: "resume" }
        | { kind: "clear" };
    }
  | { type: "set_autodrain"; session_key: SessionKey; enabled: boolean }
  | { type: "reload_daemon"; session_key: SessionKey }
  | { type: "reset_shell"; session_key: SessionKey }
  | { type: "run_local_shell"; session_key: SessionKey; command: string }
  | {
      type: "mcp_control";
      session_key: SessionKey;
      server_name: string;
      action:
        | "enable"
        | "disable"
        | "reconnect"
        | "disconnect"
        | "oauth_start"
        | "oauth_callback";
      callback_url?: string;
    }
  | { type: "delete_todo"; session_key: SessionKey; todo_id: string }
  | {
      type: "export_session";
      session_key: SessionKey;
      format: ExportSessionFormat;
    }
  | { type: "get_job_detail"; session_key: SessionKey; handle: string }
  | {
      type: "get_job_output";
      session_key: SessionKey;
      handle: string;
      stream: "stdout" | "stderr";
      page_token?: string;
    }
  | { type: "get_job_result"; session_key: SessionKey; handle: string }
  | { type: "cancel_job"; session_key: SessionKey; handle: string }
  | {
      type: "get_subagent_history";
      session_key: SessionKey;
      handle: string;
      offset?: number;
      limit?: number;
    }
  | {
      type: "search_session_files";
      session_key: SessionKey;
      query: string;
      include_ignored?: boolean;
      limit?: number;
    }
  | { type: "read_vfs"; session_key?: SessionKey; path: string }
  | { type: "read_local_image"; session_key: SessionKey; path: string }
  | {
      type: "read_attachment";
      session_key: SessionKey;
      artifact_id: string;
      offset?: number;
    }
  | {
      type: "attachment_upload_start";
      session_key: SessionKey;
      filename: string;
      expected_bytes?: number;
    }
  | {
      type: "attachment_upload_chunk";
      upload_id: string;
      data_base64: string;
    }
  | {
      type: "attachment_upload_finish";
      upload_id: string;
    }
  | {
      type: "attachment_upload_abort";
      upload_id: string;
    }
  | {
      type: "open_artifact_ticket";
      session_key: SessionKey;
      target:
        | { kind: "file"; path: string }
        | {
            kind: "plugin_surface";
            plugin: string;
            surface_id: string;
            http_path: string;
          };
      enable_pointing_overlay?: boolean;
      inline_embed?: boolean;
    }
  | {
      type: "revoke_artifact_ticket";
      sandbox_url: string;
    }
  | { type: "list_vcs_workspaces"; session_key: SessionKey }
  | {
      type: "get_vcs_status";
      session_key: SessionKey;
      workspace?: string;
    }
  | {
      type: "get_vcs_diff";
      session_key: SessionKey;
      spec: VcsDiffSpec;
      paths?: string[];
      workspace?: string;
    }
  | (VcsSnapshot & {
      type: "get_vcs_file_lines";
      session_key: SessionKey;
      side?: VcsDiffSide;
      path: string;
      start_line: number;
      end_line: number;
      workspace?: string;
    })
  | { type: "list_feedback_artifacts"; session_key: SessionKey }
  | {
      type: "submit_feedback_report";
      session_key: SessionKey;
      message: string;
      artifact_ids: string[];
      images?: Array<{ media_type: string; data_base64: string }>;
    }
  | {
      type: "put_client_store_entry";
      namespace:
        | "prompt_drafts"
        | "interview_drafts"
        | "dirty_buffers"
        | "comment_drafts"
        | "view_strips"
        | "workbench_tabs";
      key: string;
      value: unknown | null;
    }
  | {
      type: "save_preferences";
      preferences: Partial<ClientStoreSnapshot["preferences"]>;
    }
  | {
      type: "fs_list";
      session_key?: SessionKey;
      host_id?: HostId;
      project_root?: string;
      rel_path?: string;
    }
  | {
      type: "fs_read";
      session_key?: SessionKey;
      host_id?: HostId;
      project_root?: string;
      rel_path: string;
      max_bytes?: number;
    }
  | {
      type: "fs_write";
      session_key?: SessionKey;
      host_id?: HostId;
      project_root?: string;
      rel_path: string;
      content: string;
      expected_sha256?: string | null;
    }
  | {
      type: "fs_read_image";
      session_key?: SessionKey;
      host_id?: HostId;
      project_root?: string;
      rel_path: string;
      max_bytes?: number;
    }
  | {
      type: "fs_catalog";
      session_key?: SessionKey;
      host_id?: HostId;
      project_root?: string;
      max_entries?: number;
    }
  | {
      type: "fs_watch_start";
      session_key?: SessionKey;
      host_id?: HostId;
      project_root?: string;
      paths: string[];
    }
  | {
      type: "fs_watch_update";
      watch_id: string;
      paths: string[];
    }
  | {
      type: "fs_watch_stop";
      watch_id: string;
    }
  | {
      type: "terminal_create";
      session_key: SessionKey;
      host_id?: HostId;
      project_root?: string;
      cwd?: string;
      cols?: number;
      rows?: number;
    }
  | {
      type: "terminal_write";
      terminal_id: string;
      data?: string;
      data_base64?: string;
    }
  | {
      type: "terminal_resize";
      terminal_id: string;
      cols: number;
      rows: number;
    }
  | {
      type: "terminal_close";
      terminal_id: string;
    }
  | {
      type: "terminal_list";
      session_key: SessionKey;
    }
  | {
      type: "terminal_attach";
      terminal_id: string;
    }
  | {
      type: "session_evidence";
      session_key: SessionKey;
    }
  | {
      type: "resolve_transcript_paths";
      session_key?: SessionKey;
      host_id?: HostId;
      project_root?: string;
      turn_index?: number;
      prompt_id?: string;
      candidates: string[];
      literal?: boolean;
    }
  | {
      type: "search_conversations";
      query: string;
      limit?: number;
      request_stream?: string;
    }
  | {
      type: "get_prompt_history";
      project_path: string;
      host_id?: HostId;
    }
  | {
      type: "append_prompt_history";
      project_path: string;
      text: string;
      host_id?: HostId;
    }
  | {
      type: "show_desktop_notification";
      title: string;
      subtitle?: string;
      body: string;
      session_key?: SessionKey;
      sound?: string;
      require_interaction?: boolean;
    }
  | {
      type: "clear_session_notifications";
      session_key: SessionKey;
    }
  | {
      type: "preview_notification_sound";
      sound: string;
    }
  | {
      type: "set_dirty_buffer_count";
      count: number;
    }
  | {
      type: "ack_quit_probe";
      probe_gen?: number;
    }
  | {
      type: "confirm_quit";
      probe_gen?: number;
    }
  | {
      type: "hide_window";
    }
  | {
      type: "sync_menu_accelerators";
      accelerators: Record<string, string>;
      epoch?: number;
      generation?: number;
    }
  | {
      type: "get_update_state";
    }
  | {
      type: "check_for_update";
    }
  | {
      type: "install_update";
    }
  | {
      type: "commit_update_install";
    }
  | {
      type: "abort_update_install";
      reason?: string | null;
    };

export type UpdateStatus =
  | "disabled"
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "ready_to_install"
  | "installing"
  | "error";

export interface UpdateStateSnapshot {
  state_revision?: number;
  current_version: string;
  commit_sha?: string | null;
  status: UpdateStatus;
  disabled_reason?: string | null;
  target_version?: string | null;
  progress_percent?: number | null;
  downloaded_bytes?: number | null;
  total_bytes?: number | null;
  error?: string | null;
}

export type BridgeEvent =
  | { type: "hosts_updated"; hosts: HostSummary[] }
  | {
      type: "sessions_updated";
      sessions: SessionSummary[];
      archived_recent: ArchivedSessionEntry[];
    }
  | {
      type: "session_snapshot_replaced";
      session_key: SessionKey;
      snapshot: SessionViewSnapshot;
      reason: "initial" | "resync" | "rewind" | "clear" | "compaction";
    }
  | {
      type: "session_header_updated";
      session_key: SessionKey;
      header: SessionHeaderState;
    }
  | {
      type: "session_catalog_updated";
      session_key: SessionKey;
      catalog: SessionCatalogState;
    }
  | {
      type: "session_turn_delta";
      session_key: SessionKey;
      turn: Extract<TranscriptItem, { kind: "turn" }>;
      fyi_updates: string[];
      queued_inputs: QueuedInputPreview[];
    }
  | {
      type: "session_queue_updated";
      session_key: SessionKey;
      queued_inputs: QueuedInputPreview[];
    }
  | {
      type: "session_compaction_updated";
      session_key: SessionKey;
      marker_id: string;
      marker: Omit<Extract<TranscriptItem, { kind: "lifecycle_marker" }>, "kind"> | null;
    }
  | {
      type: "session_transcript_appended";
      session_key: SessionKey;
      items: TranscriptItem[];
    }
  | {
      type: "session_interrogatives_updated";
      session_key: SessionKey;
      interrogatives: PendingInterrogative[];
    }
  | {
      type: "session_attached_updated";
      session_key: SessionKey;
      attached: SessionViewSnapshot["attached"];
    }
  | {
      type: "session_unknown_wire";
      session_key: SessionKey;
      diagnostic: UnknownWireDiagnostic;
    }
  | {
      type: "prompt_acknowledged";
      session_key: SessionKey;
      client_draft_id: string;
      disposition: "accepted" | "queued";
    }
  | {
      type: "notification_activated";
      session_key: SessionKey;
    }
  | {
      type: "menu_action";
      action: string;
      probe_gen?: number;
    }
  | {
      type: "config_watcher_status";
      active: boolean;
      config_path?: string | null;
      error?: string | null;
    }
  | {
      type: "store_persistence_warning";
      affected_data: string;
      message?: string | null;
    }
  | {
      type: "update_state_changed";
      state: UpdateStateSnapshot;
    }
  | { type: "bridge_lagged" };

export type StreamFrame =
  | { kind: "bytes"; seq: number; data_base64: string }
  | { kind: "json"; seq: number; data: unknown }
  | { kind: "overflow"; seq: number; dropped: number }
  | { kind: "closed"; seq: number; reason?: string | null };

export type FsWatchEventKind = "changed" | "created" | "removed" | "rescan";

export interface FsWatchEvent {
  kind: FsWatchEventKind;
  paths: string[];
}

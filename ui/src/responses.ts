// Exact Response Type Map for BridgeRequest (`artifacts/responses.ts`)
// Maps every `BridgeRequest["type"]` to its `RpcEnvelopeResult<T>` data payload `T`.

import type {
  ArchivedSessionEntry,
  ArchiveRiskSummary,
  ArtifactSandboxTicket,
  BootstrapSnapshot,
  ExportSessionFormat,
  HistoricalSessionEntry,
  HostId,
  HostSummary,
  SshHelperStatus,
  VcsDiffDocument,
  VcsFileLinesResponse,
  VcsStatusResponse,
  JobSummary,
  ProjectCandidateEntry,
  ResolveTranscriptPathsResponse,
  SessionCatalogState,
  SessionEvidenceResponse,
  SessionHeaderState,
  SessionKey,
  SessionSummary,
  SessionViewSnapshot,
  TranscriptItem,
  UpdateStateSnapshot,
} from "./bridge-contract";

export type TurnContentOrderItem =
  { prose_index: number } | { group_id: string };

/**
 * Addendum to `Extract<TranscriptItem, { kind: "turn" }>`:
 * Preserves exact interleaved order of `pre_answer_prose[prose_index]` and `activity_groups` (`group_id`).
 */
export interface InterleavedTurnExtension {
  content_order?: TurnContentOrderItem[];
}

export interface CreateOrResumeSessionResponse {
  session: SessionSummary;
  config_error?: string | null;
}

export type ArchiveSessionResponse =
  | {
      accepted: true;
      archived: ArchivedSessionEntry;
      /** Current full working-set sessions after removal. */
      sessions: SessionSummary[];
      archived_recent: ArchivedSessionEntry[];
    }
  | {
      /**
       * Returned (or surfaced via RpcError code="archive_active_work_unconfirmed")
       * when `confirmed_active_work: false` and live daemon recheck finds active turn/interrogative/job/service.
       */
      accepted: false;
      reason: "active_work_unconfirmed";
      archive_risk: ArchiveRiskSummary;
      session: SessionSummary;
    };

export interface UndoArchiveSessionResponse {
  restored_session: SessionSummary;
  sessions: SessionSummary[];
  archived_recent: ArchivedSessionEntry[];
}

export interface ListHistoricalSessionsResponse {
  entries: HistoricalSessionEntry[];
}

export interface ListProjectsResponse {
  projects: ProjectCandidateEntry[];
  roots: string[];
}

export interface PickProjectFolderResponse {
  path?: string | null;
}

export interface CheckLocalPathResponse {
  exists: boolean;
  is_dir: boolean;
  canonical_path?: string | null;
}

export interface LoadOlderHistoryResponse {
  session_key: SessionKey;
  prepended_items: TranscriptItem[];
  has_older_history: boolean;
  oldest_history_token: string | null;
}

export interface SendPromptResponse {
  client_draft_id: string;
  disposition: "accepted" | "queued";
  prompt_id?: string | null;
  queue_item_id?: string | null;
}

export interface DequeueNewestPromptResponse {
  applied: true;
  dequeued_item?: {
    id: string;
    content: string;
    images: Array<{ media_type: string; data_base64: string }>;
  } | null;
}

export interface AckResponse {
  applied: true;
  queued_for_turn_boundary?: boolean;
  header?: SessionHeaderState;
}

export interface ReloadDaemonResponse {
  queued: boolean;
  facets_changed: boolean;
  hooks_changed: boolean;
  permissions_changed: boolean;
  context_files_reloaded: boolean;
  extensions_changed?: boolean;
  subagents_changed?: boolean;
  skills_changed?: boolean;
  mcp_servers_changed?: boolean;
  permission_monitor_changed?: boolean;
  plugins_changed?: boolean;
  plugins_deferred?: boolean;
  failed?: string[];
  failed_details?: string[];
  resulting_cursor?: string | null;
  target_revision?: string | null;
  unknown_fields?: string[];
}

export interface LocalShellResponse {
  command: string;
  exit_code: number | null;
  stdout: string;
  stderr: string;
  timed_out?: boolean;
}

export interface McpControlResponse {
  server_name: string;
  state: string;
  enabled: boolean;
  /** Present on `oauth_start` when user needs to open or paste an OAuth URL. */
  authorization_url?: string | null;
  requires_manual_callback_paste?: boolean;
  catalog?: SessionCatalogState;
}

export interface ExportSessionResponse {
  saved_path: string;
  format: ExportSessionFormat;
}

export interface JobDetailResponse {
  job: JobSummary;
  cwd?: string | null;
  exit_code?: number | null;
  outcome?: string | null;
  error?: string | null;
  children: JobSummary[];
  raw?: unknown;
}

export interface JobOutputResponse {
  handle: string;
  stream: "stdout" | "stderr";
  content: string;
  next_page_token?: string | null;
  prev_page_token?: string | null;
  is_complete: boolean;
}

export interface JobResultResponse {
  handle: string;
  status: string;
  output_text?: string | null;
  structured_result?: unknown;
}

export interface SubagentToolResult {
  prompt_id: string;
  tool_use_id: string;
  is_error?: boolean;
  output_text: string | null;
}

export interface SubagentHistoryResponse {
  unmatched_tool_results?: SubagentToolResult[];
  truncated?: boolean;
  offset?: number;
  message_count?: number;
  cumulative?: boolean;
  unchanged?: boolean;
  handle: string;
  model?: string | null;
  subagent_type?: string | null;
  status: string;
  items: TranscriptItem[];
}

export interface SearchSessionFilesResponse {
  entries: Array<{
    path: string;
    kind: "file" | "dir" | "skill" | "subagent";
  }>;
  truncated?: boolean;
  unavailable?: boolean;
  unavailable_reason?: string;
}

export interface ReadVfsResponse {
  path: string;
  kind: "directory" | "file";
  entries?: Array<{ name: string; path: string; is_dir: boolean }>;
  content?: string | null;
}

export interface ReadLocalImageResponse {
  path: string;
  media_type: string;
  data_base64: string;
}

export interface ReadAttachmentResponse {
  artifact_id: string;
  offset: number;
  total_bytes?: number | null;
  media_type?: string | null;
  data_base64: string;
}

export interface AttachmentUploadStartResponse {
  upload_id: string;
  chunk_bytes: number;
  max_bytes: number;
}

export interface AttachmentUploadChunkResponse {
  upload_id: string;
  bytes_received: number;
}

export interface AttachmentUploadFinishResponse {
  rel_path: string;
  bytes_written: number;
  sha256: string;
}

export interface FeedbackArtifactListResponse {
  catalog_version: string;
  artifacts: Array<{
    id: string;
    label: string;
    size_bytes?: number | null;
    available: boolean;
  }>;
}

export interface LspStatusBridgeResponse {
  active: unknown[];
  installed: unknown[];
  missing: unknown[];
  failure_history?: unknown[];
}

export interface EffectiveToolsBridgeResponse {
  facet: string;
  model: string;
  model_selection?: string | null;
  plan: unknown;
}

export type FsEntryKind = "file" | "dir" | "symlink";

export interface FsEntry {
  name: string;
  rel_path: string;
  kind: FsEntryKind;
  size: number;
  mtime_ms?: number | null;
}

export interface FsListResponse {
  rel_path: string;
  entries: FsEntry[];
}

export interface FsReadResponse {
  rel_path: string;
  content: string;
  sha256: string;
  size: number;
  truncated: boolean;
  read_only?: boolean;
}

export interface FsWriteResponse {
  rel_path: string;
  sha256: string;
  size: number;
}

export interface FsReadImageResponse {
  rel_path: string;
  mime: string;
  data_base64: string;
  sha256: string;
  size: number;
}

export interface FsCatalogEntry {
  rel_path: string;
  workspace?: string | null;
}

export interface FsCatalogResponse {
  entries: FsCatalogEntry[];
  truncated: boolean;
}

export interface FsWatchResponse {
  watch_id: string;
  stream_name: string;
}

export interface TerminalInfo {
  terminal_id: string;
  stream_name: string;
  cwd: string;
  cols: number;
  rows: number;
  alive: boolean;
}

export interface TerminalListResponse {
  terminals: TerminalInfo[];
}

export interface TerminalAttachResponse {
  terminal: TerminalInfo;
  scrollback_base64: string;
  scrollback_seq: number;
}

export interface ConversationSearchHit {
  session_id: string;
  session_key: SessionKey;
  title: string;
  project_cwd: string;
  turn_index: number;
  prompt_id?: string | null;
  role: string;
  snippet: string;
  matched_text: string;
  highlight_ranges?: [number, number][];
}

export interface SearchConversationsResponse {
  hits: ConversationSearchHit[];
  warnings: string[];
}

export interface PromptHistoryResponse {
  entries: string[];
  read_only: boolean;
  notice?: string | null;
}

export interface AppendPromptHistoryResponse {
  appended: boolean;
  read_only: boolean;
  notice?: string | null;
}

export interface InstallSshHelperResponse {
  host_id: HostId;
  helper_status: SshHelperStatus;
}

export interface RecheckSshHelperResponse {
  host_id: HostId;
  helper_status: SshHelperStatus;
}

export interface BridgeResponseMap {
  get_bootstrap: BootstrapSnapshot;
  configure_ssh_hosts: { hosts: HostSummary[] };
  install_ssh_helper: InstallSshHelperResponse;
  recheck_ssh_helper: RecheckSshHelperResponse;
  create_session: CreateOrResumeSessionResponse;
  resume_session: CreateOrResumeSessionResponse;
  archive_session: ArchiveSessionResponse;
  undo_archive_session: UndoArchiveSessionResponse;
  list_historical_sessions: ListHistoricalSessionsResponse;
  list_projects: ListProjectsResponse;
  pick_project_folder: PickProjectFolderResponse;
  check_local_path: CheckLocalPathResponse;
  reveal_in_finder: AckResponse;
  search_project_files: SearchSessionFilesResponse;
  subscribe_session: SessionViewSnapshot;
  unsubscribe_session: { unsubscribed: true };
  load_older_history: LoadOlderHistoryResponse;
  send_prompt: SendPromptResponse;
  dequeue_newest_prompt: DequeueNewestPromptResponse;
  cancel_turn: AckResponse;
  open_external_url: AckResponse;
  open_in_editor: AckResponse;
  open_in_terminal: AckResponse;
  background_current_tool: { promoted_job_handle?: string | null };
  respond_interrogative: AckResponse;
  set_facet: AckResponse;
  set_model: AckResponse;
  set_model_option: AckResponse;
  set_permission_monitor: AckResponse;
  set_title: AckResponse;
  toggle_star: { starred: boolean };
  set_session_unread: { applied: boolean; unread?: boolean; revision?: number };
  clear_context: AckResponse;
  compact_context: {
    compaction_id?: string | null;
    queued?: boolean;
    queued_compaction_id?: string | null;
  };
  cancel_compact: AckResponse;
  rewind_session: SessionViewSnapshot;
  lsp_status: LspStatusBridgeResponse;
  get_effective_tools: EffectiveToolsBridgeResponse;
  goal_control: AckResponse;
  set_autodrain: { notification_autodrain: boolean };
  reload_daemon: ReloadDaemonResponse;
  reset_shell: AckResponse;
  run_local_shell: LocalShellResponse;
  mcp_control: McpControlResponse;
  delete_todo: AckResponse;
  export_session: ExportSessionResponse;
  get_job_detail: JobDetailResponse;
  get_job_output: JobOutputResponse;
  get_job_result: JobResultResponse;
  cancel_job: AckResponse;
  get_subagent_history: SubagentHistoryResponse;
  search_session_files: SearchSessionFilesResponse;
  read_vfs: ReadVfsResponse;
  read_local_image: ReadLocalImageResponse;
  read_attachment: ReadAttachmentResponse;
  attachment_upload_start: AttachmentUploadStartResponse;
  attachment_upload_chunk: AttachmentUploadChunkResponse;
  attachment_upload_finish: AttachmentUploadFinishResponse;
  attachment_upload_abort: AckResponse;
  open_artifact_ticket: ArtifactSandboxTicket;
  revoke_artifact_ticket: AckResponse;
  list_vcs_workspaces: string[];
  get_vcs_status: VcsStatusResponse;
  get_vcs_diff: VcsDiffDocument;
  get_vcs_file_lines: VcsFileLinesResponse;
  list_feedback_artifacts: FeedbackArtifactListResponse;
  submit_feedback_report: { submitted: true };
  put_client_store_entry: { saved: true };
  save_preferences: { saved: true };
  fs_list: FsListResponse;
  fs_read: FsReadResponse;
  fs_write: FsWriteResponse;
  fs_read_image: FsReadImageResponse;
  fs_catalog: FsCatalogResponse;
  fs_watch_start: FsWatchResponse;
  fs_watch_update: AckResponse;
  fs_watch_stop: AckResponse;
  terminal_create: TerminalInfo;
  terminal_write: AckResponse;
  terminal_resize: AckResponse;
  terminal_close: AckResponse;
  terminal_list: TerminalListResponse;
  terminal_attach: TerminalAttachResponse;
  session_evidence: SessionEvidenceResponse;
  resolve_transcript_paths: ResolveTranscriptPathsResponse;
  search_conversations: SearchConversationsResponse;
  get_prompt_history: PromptHistoryResponse;
  append_prompt_history: AppendPromptHistoryResponse;
  show_desktop_notification: { delivered_native: boolean };
  clear_session_notifications: { cleared: boolean };
  preview_notification_sound: { played: boolean };
  set_dirty_buffer_count: AckResponse;
  ack_quit_probe: { acknowledged: boolean; probe_gen: number };
  confirm_quit: AckResponse;
  hide_window: { hidden: boolean };
  sync_menu_accelerators: AckResponse;
  get_update_state: UpdateStateSnapshot;
  check_for_update: UpdateStateSnapshot;
  install_update: UpdateStateSnapshot;
  commit_update_install: UpdateStateSnapshot;
  abort_update_install: UpdateStateSnapshot;
}

export type BridgeResponseFor<R extends { type: keyof BridgeResponseMap }> =
  BridgeResponseMap[R["type"]];
